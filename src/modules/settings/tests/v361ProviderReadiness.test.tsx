import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import Settings from '@/modules/settings/Settings';
import SettingsSidebar from '@/modules/settings/SettingsSidebar';
import type {
  ProvidersReadinessRepairResponse,
  ProvidersReadinessResponse,
} from '@/modules/settings/components/ProviderReadinessCard';
import { ThemeProvider } from '@/shared/context/ThemeContext';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import { __resetOverlayStackForTests } from '@/shared/ui/overlayStack';

const LOCAL_NODE_ID = 'node-local-mac';
const REMOTE_NODE_ID = 'node-remote-linux';

let selectedNodeId = LOCAL_NODE_ID;
let remoteOnline = true;

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    activeNodeId: selectedNodeId,
    selfPeerId: LOCAL_NODE_ID,
    nodes: [
      { id: LOCAL_NODE_ID, isLocal: true, displayName: '工作 Mac', status: 'online' },
      {
        id: REMOTE_NODE_ID,
        isLocal: false,
        displayName: '小新 Linux',
        status: remoteOnline ? 'online' : 'offline',
      },
    ],
  }),
  isNodeOnline: (node?: { isLocal?: boolean; status?: string }) =>
    Boolean(node?.isLocal || node?.status === 'online'),
  NodeManagerContent: () => <div data-testid="mock-node-manager" />,
}));

vi.mock('@/modules/settings/tabs/ImBridgeSettingsTab', () => ({
  default: () => <div data-testid="mock-im-tab" />,
}));

function makeCliSkillReadinessPayload(
  nodeId: string,
  overrides?: Partial<ProvidersReadinessResponse>,
): ProvidersReadinessResponse {
  return {
    ok: true,
    nodeId,
    nodeName: nodeId === LOCAL_NODE_ID ? '工作 Mac' : '小新 Linux',
    platform: nodeId === LOCAL_NODE_ID ? 'darwin' : 'linux',
    checkedAt: new Date().toISOString(),
    integrationMode: 'cli_skill',
    providers: [
      {
        provider: 'claude',
        displayName: 'Claude Code',
        installed: true,
        mode: 'cli_skill',
        cliStatus: 'ready',
        mcpStatus: 'ready',
        missingMcps: [],
        skillStatus: 'ready',
        missingSkills: [],
        repairable: false,
        detail: null,
      },
      {
        provider: 'codex',
        displayName: 'Codex',
        installed: true,
        mode: 'cli_skill',
        cliStatus: 'ready',
        mcpStatus: 'ready',
        missingMcps: [],
        skillStatus: 'partial',
        missingSkills: ['friday-cli'],
        repairable: true,
        detail: '缺失技能：friday-cli',
      },
      {
        provider: 'agy',
        displayName: 'AGY',
        installed: true,
        mode: 'cli_skill',
        cliStatus: 'missing',
        mcpStatus: 'ready',
        missingMcps: [],
        skillStatus: 'missing',
        missingSkills: ['friday-pm', 'friday-dev', 'friday-qa', 'friday-cli'],
        repairable: true,
        detail: '协作命令行尚未就绪；缺失技能：friday-pm、friday-dev、friday-qa、friday-cli',
      },
    ],
    ...overrides,
  };
}

function makeLegacyReadinessPayload(
  nodeId: string,
  overrides?: Partial<ProvidersReadinessResponse>,
): ProvidersReadinessResponse {
  return {
    ok: true,
    nodeId,
    nodeName: nodeId === LOCAL_NODE_ID ? '工作 Mac' : '小新 Linux',
    platform: nodeId === LOCAL_NODE_ID ? 'darwin' : 'linux',
    checkedAt: new Date().toISOString(),
    providers: [
      {
        provider: 'claude',
        displayName: 'Claude Code',
        installed: true,
        mcpStatus: 'ready',
        missingMcps: [],
        skillStatus: 'ready',
        missingSkills: [],
        repairable: true,
        detail: null,
      },
      {
        provider: 'codex',
        displayName: 'Codex CLI',
        installed: true,
        mcpStatus: 'partial',
        missingMcps: ['friday-tasks'],
        skillStatus: 'partial',
        missingSkills: ['friday-dev'],
        repairable: true,
        detail: '缺少部分项目 MCP 项',
      },
      {
        provider: 'agy',
        displayName: 'Antigravity (AGY)',
        installed: true,
        mcpStatus: 'missing',
        missingMcps: ['friday-group', 'friday-tasks'],
        skillStatus: 'missing',
        missingSkills: ['friday-qa'],
        repairable: true,
        detail: null,
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('v3.7.0 & v3.6.1: Settings ProviderReadinessCard & readiness tab', () => {
  const fetchCalls: Array<{ url: string; method: string; headers?: Record<string, string>; body?: string }> = [];
  let readinessData: ProvidersReadinessResponse;
  let repairResponder: (reqBody: Record<string, unknown>) => ProvidersReadinessRepairResponse;

  beforeEach(() => {
    selectedNodeId = LOCAL_NODE_ID;
    remoteOnline = true;
    setCurrentSelfPeerId(LOCAL_NODE_ID);
    __resetOverlayStackForTests();
    fetchCalls.length = 0;

    readinessData = makeCliSkillReadinessPayload(LOCAL_NODE_ID);
    repairResponder = (reqBody) => {
      const target = typeof reqBody.provider === 'string' ? reqBody.provider : null;
      const repairedProviders = target ? [target] : ['codex', 'agy'];
      readinessData = {
        ...readinessData,
        nodeId: selectedNodeId,
        providers: readinessData.providers.map((entry) =>
          repairedProviders.includes(entry.provider)
            ? {
                ...entry,
                ...(entry.cliStatus !== undefined ? { cliStatus: 'ready' as const } : {}),
                mcpStatus: 'ready',
                missingMcps: [],
                skillStatus: 'ready',
                missingSkills: [],
                repairable: false,
                detail: null,
              }
            : entry,
        ),
      };
      return {
        ok: true,
        nodeId: selectedNodeId,
        repairedProviders,
        errors: [],
        readiness: readinessData,
      };
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      fetchCalls.push({
        url,
        method,
        headers: init?.headers as Record<string, string> | undefined,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (url.includes('/api/providers/readiness/repair') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse(repairResponder(parsed));
      }
      if (url.includes('/api/providers/readiness')) {
        return jsonResponse(readinessData);
      }
      return jsonResponse({ ok: false, error: 'Not found' }, 404);
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    __resetOverlayStackForTests();
    setCurrentSelfPeerId('');
  });

  test('SettingsSidebar exposes 引擎就绪 tab alongside existing tabs without reintroducing About tab', () => {
    const onChange = vi.fn();
    render(<SettingsSidebar activeTab="appearance" onChange={onChange} />);

    expect(screen.getByTestId('settings-tab-appearance')).toBeTruthy();
    expect(screen.getByTestId('settings-tab-readiness')).toBeTruthy();
    expect(screen.getByTestId('settings-tab-nodes')).toBeTruthy();
    expect(screen.getByTestId('settings-tab-im')).toBeTruthy();
    expect(screen.queryByTestId('settings-tab-about')).toBeNull();

    fireEvent.click(screen.getByTestId('settings-tab-readiness'));
    expect(onChange).toHaveBeenCalledWith('readiness');
  });

  test('v3.7.0 cli_skill mode renders 协作命令/协作技能 without any MCP warnings and supports single & all repair', async () => {
    render(
      <ThemeProvider>
        <Settings isOpen onClose={vi.fn()} initialTab="appearance" />
      </ThemeProvider>,
    );

    // Staying on appearance tab does NOT fetch readiness prematurely.
    expect(fetchCalls.filter((c) => c.url.includes('/api/providers/readiness'))).toHaveLength(0);

    // Switch to 引擎就绪 tab -> fetches readiness matrix for active node.
    fireEvent.click(screen.getByTestId('settings-tab-readiness'));

    const claudeCap = await screen.findByTestId('provider-readiness-capsule-claude');
    expect(claudeCap.textContent).toContain('Claude');
    expect(claudeCap.textContent).toContain('就绪');
    expect(claudeCap.getAttribute('data-status')).toBe('ready');

    const codexCap = screen.getByTestId('provider-readiness-capsule-codex');
    expect(codexCap.textContent).toContain('Codex');
    expect(codexCap.textContent).toContain('缺项');
    expect(codexCap.getAttribute('data-status')).toBe('partial');

    const agyCap = screen.getByTestId('provider-readiness-capsule-agy');
    expect(agyCap.textContent).toContain('AGY');
    expect(agyCap.textContent).toContain('缺失');
    expect(agyCap.getAttribute('data-status')).toBe('missing');

    // Displays 协作命令 & 协作技能 labels and zero MCP text or legacy badges!
    const card = screen.getByTestId('provider-readiness-card');
    expect(card.textContent).not.toMatch(/MCP/i);
    expect(screen.getByTestId('provider-readiness-cli-status-claude').textContent).toContain('协作命令：就绪');
    expect(screen.getByTestId('provider-readiness-skill-status-codex').textContent).toContain('协作技能：部分缺失');
    expect(screen.getByTestId('provider-readiness-missing-skills-codex').textContent).toContain('friday-cli');
    expect(screen.getByTestId('provider-readiness-missing-cli-agy').textContent).toContain('friday');
    expect(screen.queryByTestId('provider-readiness-missing-mcps-codex')).toBeNull();
    expect(screen.queryByTestId('provider-readiness-missing-mcps-agy')).toBeNull();
    // Zero secondary node switcher.
    expect(screen.queryByTestId('quota-board-node-switcher')).toBeNull();

    // Single-provider one-click repair for Codex.
    fireEvent.click(screen.getByTestId('provider-readiness-repair-codex'));
    await waitFor(() =>
      expect(screen.getByTestId('provider-readiness-capsule-codex').getAttribute('data-status')).toBe('ready'),
    );
    const feedback = screen.getByTestId('provider-readiness-feedback');
    expect(feedback.textContent).toContain('已修复：Codex');
    expect(feedback.textContent).not.toMatch(/MCP/i);
    const codexRepairCall = fetchCalls.find((c) => c.url.includes('/readiness/repair'));
    expect(JSON.parse(codexRepairCall?.body ?? '{}')).toEqual({ provider: 'codex' });
    expect(codexRepairCall?.headers?.['X-Friday-Target-Node']).toBe(LOCAL_NODE_ID);

    // Repair-all surfaces partial error cleanly if one provider fails.
    repairResponder = () => ({
      ok: true,
      nodeId: LOCAL_NODE_ID,
      repairedProviders: [],
      errors: [{ provider: 'agy', message: '目录只读' }],
      readiness: readinessData,
    });
    fireEvent.click(screen.getByTestId('provider-readiness-repair-all-btn'));
    const warnFeedback = await screen.findByTestId('provider-readiness-feedback');
    expect(warnFeedback.textContent).toContain('AGY（目录只读）');
  });

  test('remains backward-compatible with legacy_mcp nodes and older v3.6.x peers omitting cliStatus/mode', async () => {
    readinessData = makeLegacyReadinessPayload(LOCAL_NODE_ID);

    render(
      <ThemeProvider>
        <Settings isOpen onClose={vi.fn()} initialTab="readiness" />
      </ThemeProvider>,
    );

    const codexCap = await screen.findByTestId('provider-readiness-capsule-codex');
    expect(codexCap.getAttribute('data-status')).toBe('partial');
    expect(screen.getByTestId('provider-readiness-missing-mcps-codex').textContent).toContain('friday-tasks');
    expect(screen.getByTestId('provider-readiness-missing-skills-codex').textContent).toContain('friday-dev');

    fireEvent.click(screen.getByTestId('provider-readiness-repair-codex'));
    await waitFor(() =>
      expect(screen.getByTestId('provider-readiness-capsule-codex').getAttribute('data-status')).toBe('ready'),
    );
    expect(screen.getByTestId('provider-readiness-feedback').textContent).toContain('Codex');
  });

  test('routes readiness API through remote node proxy, handles offline state, and integrates Settings Escape with overlayStack', async () => {
    selectedNodeId = REMOTE_NODE_ID;
    readinessData = makeCliSkillReadinessPayload(REMOTE_NODE_ID);
    const onClose = vi.fn();

    const view = render(
      <ThemeProvider>
        <div data-escape-layer="" data-testid="underlying-drawer" />
        <Settings isOpen onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );

    await screen.findByTestId('provider-readiness-capsule-claude');
    expect(
      fetchCalls.some(
        (c) =>
          c.url === `/api/nodes/${REMOTE_NODE_ID}/proxy/api/providers/readiness`
          && c.headers?.['X-Friday-Target-Node'] === REMOTE_NODE_ID,
      ),
    ).toBe(true);

    // Escape closes Settings via overlayStack even when a bare data-escape-layer drawer exists underneath.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Offline node displays clean offline message and fires zero requests.
    remoteOnline = false;
    fetchCalls.length = 0;
    view.rerender(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('provider-readiness-offline')).toBeTruthy();
    expect(fetchCalls).toHaveLength(0);
  });

  test('R2: reopening Settings with the same initialTab resets previous readiness tab override, and aborting in-flight repair across A -> B -> A never sticks disabled', async () => {
    const onClose = vi.fn();
    const view = render(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="appearance" />
      </ThemeProvider>,
    );

    // 1) Open on appearance -> switch to readiness -> close -> reopen with same initialTab="appearance" -> must restore appearance!
    fireEvent.click(screen.getByTestId('settings-tab-readiness'));
    await screen.findByTestId('provider-readiness-capsule-codex');

    view.rerender(
      <ThemeProvider>
        <Settings isOpen={false} onClose={onClose} initialTab="appearance" />
      </ThemeProvider>,
    );
    expect(screen.queryByTestId('settings-modal-dialog')).toBeNull();

    view.rerender(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="appearance" />
      </ThemeProvider>,
    );
    expect(screen.getByTestId('settings-tab-appearance').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('provider-readiness-card')).toBeNull();

    // 2) Reverse: open on readiness -> switch to appearance -> close -> reopen with initialTab="readiness" -> must land on readiness!
    view.rerender(
      <ThemeProvider>
        <Settings isOpen={false} onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );
    view.rerender(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );
    await screen.findByTestId('provider-readiness-capsule-codex');
    fireEvent.click(screen.getByTestId('settings-tab-appearance'));
    expect(screen.queryByTestId('provider-readiness-card')).toBeNull();

    view.rerender(
      <ThemeProvider>
        <Settings isOpen={false} onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );
    view.rerender(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );
    await screen.findByTestId('provider-readiness-capsule-codex');

    // 3) Abort an in-flight repair on A -> B -> A -> repair button must NOT stay stuck disabled!
    let repairAborted = false;
    let blockFirstRepair = true;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/readiness/repair') && method === 'POST' && blockFirstRepair) {
        blockFirstRepair = false;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            repairAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return baseFetch(input, init);
    }));

    const repairBtn = screen.getByTestId('provider-readiness-repair-codex') as HTMLButtonElement;
    fireEvent.click(repairBtn);
    await waitFor(() => expect(repairBtn.disabled).toBe(true));

    selectedNodeId = REMOTE_NODE_ID;
    readinessData = makeCliSkillReadinessPayload(REMOTE_NODE_ID);
    view.rerender(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );
    await waitFor(() => expect(repairAborted).toBe(true));

    selectedNodeId = LOCAL_NODE_ID;
    readinessData = makeCliSkillReadinessPayload(LOCAL_NODE_ID);
    view.rerender(
      <ThemeProvider>
        <Settings isOpen onClose={onClose} initialTab="readiness" />
      </ThemeProvider>,
    );
    const repairBtnAfterReturn = (await screen.findByTestId('provider-readiness-repair-codex')) as HTMLButtonElement;
    await waitFor(() => expect(repairBtnAfterReturn.disabled).toBe(false));
    fireEvent.click(repairBtnAfterReturn);
    await waitFor(() =>
      expect(screen.getByTestId('provider-readiness-capsule-codex').getAttribute('data-status')).toBe('ready'),
    );
  });
});
