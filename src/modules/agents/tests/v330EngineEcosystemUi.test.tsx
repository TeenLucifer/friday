import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentRecord, ProviderInstallProbe } from '@/modules/agents/types';
import { setCurrentSelfPeerId, toSupportedProvider } from '@/shared/nodeRouting';
import { getProviderDisplayLabel, LLMProviderLogo, MANAGED_AGENT_PROVIDER_ORDER } from '@/shared/ui';

const mockAgentsList = vi.fn();
const mockAgentsCreate = vi.fn();
const mockAgentsSwitchProvider = vi.fn();
const mockAgentsSessionHistory = vi.fn();
const mockProvidersAvailable = vi.fn();
const mockAuthenticatedFetch = vi.fn();

type MockNode = {
  id: string;
  displayName: string;
  isLocal: boolean;
  status: 'online' | 'offline';
  platform: string;
};

let mockNodesState: MockNode[] = [
  { id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
  { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    user: { id: 'user-1', username: 'owner' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodesState,
    onlineNodes: mockNodesState.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: 'node-mac',
    selfPeerId: 'node-mac',
    isLoading: false,
    isNodeOffline: (nodeId?: string | null) => {
      const target = (nodeId ?? '').trim() || 'node-mac';
      const matched = mockNodesState.find((n) => n.id === target);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => ({ tasks: [] }),
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    PokemonAvatarPickerModal: (props: {
      open: boolean;
      onSelectPokemon?: (id: number) => void;
      onClose: () => void;
    }) => {
      if (!props.open) return null;
      return (
        <div data-testid="mock-starter-picker">
          <button
            type="button"
            data-testid="mock-pick-bulbasaur"
            onClick={() => props.onSelectPokemon?.(1)}
          >
            妙蛙种子
          </button>
          <button type="button" onClick={props.onClose}>
            关闭
          </button>
        </div>
      );
    },
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const wrappedFetch = (...args: unknown[]) => mockAuthenticatedFetch(...args);
  const proxiedApi = createApi(wrappedFetch);
  const proxiedAgents = proxiedApi.agents as Record<string, unknown>;
  return {
    ...actual,
    authenticatedFetch: wrappedFetch,
    api: {
      ...proxiedApi,
      providers: {
        available: (...args: unknown[]) => mockProvidersAvailable(...args),
      },
      agents: {
        ...proxiedAgents,
        list: (...args: unknown[]) => mockAgentsList(...args),
        create: (...args: unknown[]) => mockAgentsCreate(...args),
        switchProvider: (...args: unknown[]) => mockAgentsSwitchProvider(...args),
        sessionHistory: (...args: unknown[]) => mockAgentsSessionHistory(...args),
      },
    },
  };
});

const {
  AgentCreateModal,
  AgentDetailDrawer,
  AgentsProvider,
  AgentSwitchProviderModal,
} = await import('@/modules/agents');

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-eng-1',
    nodeId: 'node-mac',
    nodeName: 'MacBook',
    name: '工程 2 号',
    role: '工程全栈',
    provider: 'claude',
    avatarPokemonId: 4,
    workspaceDir: '/Users/dev/workbench/agents/agent-eng-1',
    launchCwd: '/Users/dev/workbench',
    sessionId: 'sess-claude-1',
    status: 'active',
    alive: true,
    busy: false,
    ptyState: 'idle',
    expTokens: 41_280_000,
    exp: 41_280_000,
    level: 24,
    projects: [],
    archivedProjects: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    ...overrides,
  };
}

const FULL_PROBES: ProviderInstallProbe[] = [
  { provider: 'agy', installed: true, binaryPath: '/usr/local/bin/agy', version: '1.2.0', supportsManagedAgent: true },
  { provider: 'claude', installed: true, binaryPath: '/usr/local/bin/claude', version: '2.1.0', supportsManagedAgent: true },
  { provider: 'codex', installed: true, binaryPath: '/usr/local/bin/codex', version: '0.44.0', supportsManagedAgent: true },
  { provider: 'opencode', installed: true, binaryPath: '/usr/local/bin/opencode', version: '0.8.1', supportsManagedAgent: true },
  { provider: 'pi', installed: false, binaryPath: null, version: null, supportsManagedAgent: true, diagnostics: 'pi CLI not found in PATH' },
  { provider: 'gemini', installed: true, binaryPath: '/usr/local/bin/gemini', version: '0.5.0', supportsManagedAgent: true },
];

beforeEach(() => {
  setCurrentSelfPeerId('node-mac');
  mockNodesState = [
    { id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
  ];
  mockAgentsList.mockReset();
  mockAgentsCreate.mockReset();
  mockAgentsSwitchProvider.mockReset();
  mockAgentsSessionHistory.mockReset();
  mockProvidersAvailable.mockReset();
  mockAuthenticatedFetch.mockReset();

  mockAgentsList.mockImplementation(async () => jsonResponse({ agents: [makeAgent()] }));
  mockProvidersAvailable.mockImplementation(async () =>
    jsonResponse({
      success: true,
      data: {
        providers: FULL_PROBES,
        probedAt: '2026-12-12T10:00:00.000Z',
        cached: false,
      },
    }),
  );
  mockAgentsSessionHistory.mockImplementation(async () => jsonResponse({ history: [] }));
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url.includes('/api/agents/templates')) {
      return jsonResponse({ global: null, roles: [] });
    }
    if (url.includes('/api/agents/agent-eng-1')) {
      return jsonResponse({ agent: makeAgent() });
    }
    return jsonResponse({});
  });
});

afterEach(() => {
  cleanup();
});

describe('v3.3.0 Engine Ecosystem UI (Track C)', () => {
  test('renders dedicated SVG logos, display names, and provider normalization for all 6 managed engines', () => {
    expect(MANAGED_AGENT_PROVIDER_ORDER).toEqual(['agy', 'claude', 'codex', 'opencode', 'pi', 'gemini']);
    expect(toSupportedProvider('pi')).toBe('pi');
    expect(toSupportedProvider('gemini')).toBe('gemini');
    expect(toSupportedProvider('opencode')).toBe('opencode');

    render(
      <div>
        {MANAGED_AGENT_PROVIDER_ORDER.map((provider) => (
          <div key={provider} data-testid={`logo-row-${provider}`}>
            <LLMProviderLogo provider={provider} className="h-4 w-4" />
            <span>{getProviderDisplayLabel(provider)}</span>
          </div>
        ))}
      </div>,
    );

    expect(within(screen.getByTestId('logo-row-opencode')).getByRole('img', { name: 'OpenCode' })).toBeTruthy();
    expect(within(screen.getByTestId('logo-row-pi')).getByRole('img', { name: 'Pi' })).toBeTruthy();
    expect(within(screen.getByTestId('logo-row-gemini')).getByRole('img', { name: 'Gemini CLI' })).toBeTruthy();
    expect(screen.getByTestId('logo-row-gemini').textContent).toBe('Gemini CLI');
    expect(screen.getByTestId('logo-row-pi').textContent).toBe('Pi');
    expect(screen.getByTestId('logo-row-opencode').textContent).toBe('OpenCode');

    // P1-12: Multiple GeminiLogo instances generate distinct SVG <linearGradient id> values.
    cleanup();
    const { container } = render(
      <div>
        <LLMProviderLogo provider="gemini" className="h-4 w-4" />
        <LLMProviderLogo provider="gemini" className="h-5 w-5" />
      </div>,
    );
    const gradientIds = Array.from(container.querySelectorAll('linearGradient')).map((el) => el.id);
    expect(gradientIds.length).toBe(2);
    expect(gradientIds[0]).toBeTruthy();
    expect(gradientIds[0]).not.toBe(gradientIds[1]);
  });

  test('AgentCreateModal lists all 6 engines from /api/providers/available ({ success, data }), disables uninstalled/unsupported, blocks submit on 0 usable engines, and creates with gemini', async () => {
    mockProvidersAvailable.mockImplementation(async () =>
      jsonResponse({
        success: true,
        data: {
          probedAt: '2026-12-12T10:00:00.000Z',
          cached: false,
          providers: [
            { provider: 'agy', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'claude', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'codex', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'opencode', installed: true, binaryPath: '/usr/bin/opencode', version: '0.8.1', supportsManagedAgent: true },
            { provider: 'pi', installed: true, binaryPath: '/usr/bin/pi', version: '0.1.0', supportsManagedAgent: false, diagnostics: 'pi adapter disabled' },
            { provider: 'gemini', installed: true, binaryPath: '/usr/bin/gemini', version: '0.5.0', supportsManagedAgent: true },
          ],
        },
      }),
    );

    mockAgentsCreate.mockImplementation(async (payload: Record<string, unknown>) =>
      jsonResponse({
        agent: makeAgent({
          id: 'agent-gemini-1',
          name: String(payload.name),
          provider: String(payload.provider),
        }),
      }),
    );

    render(
      <AgentsProvider>
        <AgentCreateModal open onClose={vi.fn()} />
      </AgentsProvider>,
    );

    await screen.findByTestId('agent-create-provider-grid');

    // Auto-selects first installed & supportsManagedAgent engine ('opencode').
    await waitFor(() => {
      expect(screen.getByTestId('agent-create-provider-opencode').getAttribute('aria-pressed')).toBe('true');
    });

    // Uninstalled engines disabled with 未安装; installed but unsupported marked 暂不支持.
    expect((screen.getByTestId('agent-create-provider-agy') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('agent-create-provider-uninstalled-agy').textContent).toBe('未安装');
    expect((screen.getByTestId('agent-create-provider-pi') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('agent-create-provider-uninstalled-pi').textContent).toBe('暂不支持');
    expect((screen.getByTestId('agent-create-provider-gemini') as HTMLButtonElement).disabled).toBe(false);

    // Pick Gemini CLI, starter Pokémon, name, and submit.
    fireEvent.click(screen.getByTestId('agent-create-provider-gemini'));
    expect(screen.getByTestId('agent-create-provider-gemini').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
    fireEvent.click(await screen.findByTestId('mock-pick-bulbasaur'));
    fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '双子星工程' } });
    fireEvent.click(screen.getByTestId('agent-create-submit'));

    await waitFor(() => {
      expect(mockAgentsCreate).toHaveBeenCalledTimes(1);
    });
    // P1-11: local host node calls api.providers.available(undefined) instead of passing selfPeerId.
    expect(mockProvidersAvailable).toHaveBeenCalledWith(undefined);
    expect((mockAgentsCreate.mock.calls[0]?.[0] as Record<string, unknown>)?.provider).toBe('gemini');

    // P1-11: when 0 usable engines exist on target node, submit is disabled with guidance alert.
    cleanup();
    mockProvidersAvailable.mockImplementationOnce(async () =>
      jsonResponse({
        success: true,
        data: {
          probedAt: '2026-12-12T10:00:00.000Z',
          cached: false,
          providers: FULL_PROBES.map((probe) => ({ ...probe, installed: false })),
        },
      }),
    );
    render(
      <AgentsProvider>
        <AgentCreateModal open onClose={vi.fn()} />
      </AgentsProvider>,
    );
    await screen.findByTestId('agent-create-no-providers');
    fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
    fireEvent.click(await screen.findByTestId('mock-pick-bulbasaur'));
    fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '无引擎测试' } });
    expect((screen.getByTestId('agent-create-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  test('AgentSwitchProviderModal handles online/offline wake defaults, 409 busy forceInterrupt retry, and unavailable collapse', async () => {
    const offlineAgent = makeAgent({ alive: false, busy: false, ptyState: 'exited', sessionId: null });
    const firstRender = render(
      <AgentSwitchProviderModal open agent={offlineAgent} onClose={vi.fn()} />,
    );

    await screen.findByTestId('switch-provider-installed-list');
    // Header only displays current engine (never duplicates target engine in header).
    expect(screen.queryByTestId('switch-provider-target-badge')).toBeNull();
    expect(screen.getByTestId('switch-provider-current-badge').textContent).toContain('Claude Code');

    // Offline agent keeps handoff panel collapsed by default with clear summary (archiving + zero wake cost).
    expect(screen.queryByTestId('switch-provider-handoff-panel')).toBeNull();
    expect(screen.getByTestId('switch-provider-handoff-summary').textContent).toContain('归档并生成交接单');
    expect(screen.getByTestId('switch-provider-handoff-summary').textContent).toContain('省额度');

    // Expanding handoff panel reveals checkboxes with offline defaults (generateHandoff=true, wakeForHandoff=false).
    fireEvent.click(screen.getByTestId('switch-provider-handoff-toggle'));
    expect((screen.getByTestId('switch-provider-handoff-checkbox') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByTestId('switch-provider-wake-checkbox') as HTMLInputElement).checked).toBe(false);

    // Current provider ('claude') is excluded; installed peers are selectable; uninstalled 'pi' is collapsed.
    expect(screen.queryByTestId('switch-provider-option-claude')).toBeNull();
    expect(screen.getByTestId('switch-provider-option-codex')).toBeTruthy();
    expect(screen.getByTestId('switch-provider-option-opencode')).toBeTruthy();
    expect(screen.getByTestId('switch-provider-option-gemini')).toBeTruthy();
    expect(screen.queryByTestId('switch-provider-unavailable-pi')).toBeNull();

    fireEvent.click(screen.getByTestId('switch-provider-unavailable-toggle'));
    expect(screen.getByTestId('switch-provider-unavailable-pi').textContent).toContain('未安装');
    firstRender.unmount();

    // Online/busy agent defaults wakeForHandoff to true and supports 409 AGENT_BUSY_CONFIRM_REQUIRED retry.
    const busyAgent = makeAgent({ alive: true, busy: true, ptyState: 'running' });
    const onSwitched = vi.fn();
    const onClose = vi.fn();

    mockAgentsSwitchProvider
      .mockImplementationOnce(async () =>
        jsonResponse(
          {
            error: {
              code: 'AGENT_BUSY_CONFIRM_REQUIRED',
              message: 'Agent 当前正在执行任务，需要确认强制中断',
            },
          },
          409,
        ),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({
          ok: true,
          agent: makeAgent({ provider: 'codex', sessionId: null, alive: false, busy: false }),
          switchResult: {
            fromProvider: 'claude',
            toProvider: 'codex',
            archivedSessionId: 'sess-claude-1',
            flushedExpTokens: 41_280_000,
            handoffGenerated: true,
            handoffBytes: 4096,
            handoffTurnCount: 8,
            wakeDispatched: true,
            historyId: 'hist-1',
          },
        }),
      );

    const { rerender } = render(
      <AgentSwitchProviderModal
        open
        agent={busyAgent}
        isOnlineOrBusy
        onSwitched={onSwitched}
        onClose={onClose}
      />,
    );

    await screen.findByTestId('switch-provider-installed-list');
    // Online/busy agent summary communicates silent wake cost by default while collapsed.
    expect(screen.queryByTestId('switch-provider-handoff-panel')).toBeNull();
    expect(screen.getByTestId('switch-provider-handoff-summary').textContent).toContain('消耗 1 次唤醒');
    fireEvent.click(screen.getByTestId('switch-provider-handoff-toggle'));
    expect((screen.getByTestId('switch-provider-wake-checkbox') as HTMLInputElement).checked).toBe(true);

    // P2-2: unchecking generateHandoff unchecks and disables wakeForHandoff; re-checking re-enables it.
    fireEvent.click(screen.getByTestId('switch-provider-handoff-checkbox'));
    expect((screen.getByTestId('switch-provider-wake-checkbox') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByTestId('switch-provider-wake-checkbox') as HTMLInputElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('switch-provider-handoff-checkbox'));
    fireEvent.click(screen.getByTestId('switch-provider-wake-checkbox'));
    expect((screen.getByTestId('switch-provider-wake-checkbox') as HTMLInputElement).checked).toBe(true);

    // Select Codex and submit -> triggers 409 busy confirmation banner.
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    fireEvent.click(screen.getByTestId('switch-provider-submit'));

    const busyBanner = await screen.findByTestId('switch-provider-busy-confirm');
    expect(busyBanner.textContent).toContain('Agent 当前正在执行任务，需要确认强制中断');

    // P1-10: background live status flip (isOnlineOrBusy/busy change) while modal stays open MUST NOT reset targetProvider or 409 confirm state.
    rerender(
      <AgentSwitchProviderModal
        open
        agent={{ ...busyAgent, busy: false, alive: false }}
        isOnlineOrBusy={false}
        onSwitched={onSwitched}
        onClose={onClose}
      />,
    );
    expect(screen.getByTestId('switch-provider-busy-confirm')).toBeTruthy();
    expect(screen.getByTestId('switch-provider-option-codex').getAttribute('aria-pressed')).toBe('true');

    expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'codex',
      generateHandoff: true,
      wakeForHandoff: true,
    });

    // Click red force confirm -> retries with forceInterrupt: true and completes switch.
    fireEvent.click(screen.getByTestId('switch-provider-force-confirm'));

    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(2);
    });
    expect(mockAgentsSwitchProvider.mock.calls[1]?.[1]).toEqual({
      targetProvider: 'codex',
      generateHandoff: true,
      wakeForHandoff: true,
      forceInterrupt: true,
    });
    expect(onSwitched).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('AgentDetailDrawer renders switch button (disabled offline), updates provider after switch, and shows collapsible session history without raw paths', async () => {
    let currentAgent = makeAgent({ provider: 'claude' });
    let historyItems = [
      {
        id: 'hist-001',
        agentId: 'agent-eng-1',
        provider: 'agy',
        sessionId: 'sess-old-agy',
        hasHandoff: true,
        handoffFilename: 'handoff-20261212.md',
        expTokens: 41_280_000,
        switchReason: 'engine_switch',
        endedAt: '2026-12-12T10:30:00.000Z',
      },
    ];

    mockAgentsList.mockImplementation(async () => jsonResponse({ agents: [currentAgent] }));
    mockAuthenticatedFetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/agents/templates')) return jsonResponse({ global: null, roles: [] });
      if (url.includes('/api/agents/agent-eng-1')) return jsonResponse({ agent: currentAgent });
      return jsonResponse({});
    });
    mockAgentsSessionHistory.mockImplementation(async () => jsonResponse({ history: historyItems }));
    mockAgentsSwitchProvider.mockImplementation(async () => {
      currentAgent = makeAgent({ provider: 'opencode', sessionId: null, alive: false, busy: false });
      historyItems = [
        {
          id: 'hist-002',
          agentId: 'agent-eng-1',
          provider: 'claude',
          sessionId: 'sess-claude-1',
          hasHandoff: true,
          handoffFilename: 'handoff-20261212-2.md',
          expTokens: 5_200_000,
          switchReason: 'engine_switch',
          endedAt: '2026-12-12T11:45:00.000Z',
        },
        ...historyItems,
      ];
      return jsonResponse({
        ok: true,
        agent: currentAgent,
      });
    });

    const onClose = vi.fn();
    const drawerRender = render(
      <AgentsProvider>
        <AgentDetailDrawer
          open
          agent={currentAgent}
          onClose={onClose}
          onOpenTerminal={vi.fn()}
          onOpenWorkspace={vi.fn()}
        />
      </AgentsProvider>,
    );

    // Header badge preserves raw provider text while rendering icon, and switch button is enabled online.
    expect(screen.getByTestId('agent-drawer-provider-badge').textContent).toBe('claude');
    const switchBtn = screen.getByTestId('agent-drawer-switch-provider-btn') as HTMLButtonElement;
    expect(switchBtn.disabled).toBe(false);

    // History tab is not active initially and does not call session-history yet.
    expect(mockAgentsSessionHistory).not.toHaveBeenCalled();

    // Switch to 记录 tab -> loads entries and formats raw expTokens as Token (never EXP).
    fireEvent.click(screen.getByTestId('agent-summary-tab-history'));
    const histItem = await screen.findByTestId('agent-drawer-history-item-hist-001');
    expect(histItem.textContent).toContain('AGY');
    expect(histItem.textContent).toContain('切换引擎');
    expect(histItem.textContent).toContain('41.28M Token');
    expect(histItem.textContent).not.toContain('41.28M EXP');
    expect(screen.getByTestId('agent-drawer-history-handoff-hist-001').textContent).toBe('含交接单');
    expect(histItem.textContent).not.toContain('/Users/secret/');

    // Open Switch Provider modal, verify Escape closes modal only (not drawer).
    fireEvent.click(switchBtn);
    await screen.findByTestId('agent-switch-provider-modal');
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByTestId('agent-switch-provider-modal')).toBeNull();
    });
    expect(onClose).not.toHaveBeenCalled();

    // Re-open modal, switch from claude -> opencode, verify header & history refresh.
    fireEvent.click(switchBtn);
    await screen.findByTestId('switch-provider-installed-list');
    fireEvent.click(screen.getByTestId('switch-provider-option-opencode'));
    fireEvent.click(screen.getByTestId('switch-provider-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('agent-drawer-provider-badge').textContent).toBe('opencode');
    });
    await screen.findByTestId('agent-drawer-history-item-hist-002');
    drawerRender.unmount();

    // Verify offline remote node disables switch button with offline tooltip.
    mockNodesState = [
      { id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline', platform: 'win32' },
    ];
    const offlineRemoteAgent = makeAgent({
      id: 'agent-win-1',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      provider: 'codex',
    });

    render(
      <AgentDetailDrawer
        open
        agent={offlineRemoteAgent}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    const offlineSwitchBtn = screen.getByTestId('agent-drawer-switch-provider-btn') as HTMLButtonElement;
    expect(offlineSwitchBtn.disabled).toBe(true);
    expect(offlineSwitchBtn.title).toBe('节点离线不可切换');

    // P1-10: AgentSwitchProviderModal itself also enforces isNodeOffline(targetNode) guard.
    cleanup();
    mockProvidersAvailable.mockClear();
    render(
      <AgentSwitchProviderModal open agent={offlineRemoteAgent} onClose={vi.fn()} />,
    );
    expect(screen.getByTestId('switch-provider-node-offline')).toBeTruthy();
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(mockProvidersAvailable).not.toHaveBeenCalled();
  });

  test('AgentSwitchProviderModal and AgentDetailDrawer forward remote nodeId for proxy calls and support refresh=1 probe', async () => {
    const remoteAgent = makeAgent({
      id: 'agent-win-remote',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      provider: 'claude',
      alive: false,
      busy: false,
    });
    mockAgentsSwitchProvider.mockImplementation(async () =>
      jsonResponse({
        ok: true,
        agent: { ...remoteAgent, provider: 'gemini', sessionId: null },
      }),
    );

    render(
      <AgentSwitchProviderModal open agent={remoteAgent} onClose={vi.fn()} />,
    );

    await screen.findByTestId('switch-provider-installed-list');
    expect(mockProvidersAvailable).toHaveBeenCalledWith('node-win', undefined);

    // Click 重新检测 -> passes refresh: true on the remote nodeId.
    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledWith('node-win', { refresh: true });
    });

    // Submit switch to Gemini CLI -> forwards remote nodeId to switchProvider API.
    fireEvent.click(screen.getByTestId('switch-provider-option-gemini'));
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledWith(
        'agent-win-remote',
        {
          targetProvider: 'gemini',
          generateHandoff: true,
          wakeForHandoff: false,
        },
        'node-win',
      );
    });
  });

  test('AgentSwitchProviderModal dynamically lists models/reasoning efforts, clears old selections on engine switch, submits model+reasoningEffort, and AgentDetailDrawer displays them', async () => {
    const startAgent = makeAgent({
      id: 'agent-model-switch',
      provider: 'agy',
      model: null,
      reasoningEffort: null,
      alive: false,
      busy: false,
    });

    mockProvidersAvailable.mockImplementation(async () =>
      jsonResponse({
        success: true,
        data: {
          probedAt: '2026-12-12T18:45:00.000Z',
          cached: false,
          providers: [
            { provider: 'agy', installed: true, binaryPath: '/usr/local/bin/agy', version: '1.0.0', supportsManagedAgent: true, models: [] },
            {
              provider: 'codex',
              installed: true,
              binaryPath: '/usr/local/bin/codex',
              version: '0.118.0',
              supportsManagedAgent: true,
              models: [
                {
                  id: 'gpt-5.4',
                  label: 'GPT-5.4',
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
                },
              ],
            },
            {
              provider: 'claude',
              installed: true,
              binaryPath: '/usr/local/bin/claude',
              version: '2.1.0',
              supportsManagedAgent: true,
              models: [
                {
                  id: 'claude-opus-4-6',
                  label: 'Claude Opus 4.6',
                  defaultReasoningEffort: 'high',
                  supportedReasoningEfforts: ['medium', 'high'],
                },
              ],
            },
          ],
        },
      }),
    );

    mockAgentsSwitchProvider.mockImplementation(async () =>
      jsonResponse({
        ok: true,
        agent: {
          ...startAgent,
          provider: 'claude',
          model: 'claude-opus-4-6',
          reasoningEffort: 'high',
          sessionId: null,
        },
      }),
    );

    const onSwitched = vi.fn();
    const modalRender = render(
      <AgentSwitchProviderModal
        open
        agent={startAgent}
        isOnlineOrBusy={false}
        onSwitched={onSwitched}
        onClose={vi.fn()}
      />,
    );

    // 1. Default target is codex -> pick gpt-5.4 and xhigh.
    await screen.findByTestId('switch-provider-model-select');
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-gpt-5.4'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select-option-xhigh'));
    expect(screen.getByTestId('switch-provider-model-select').getAttribute('data-value')).toBe('gpt-5.4');
    expect(screen.getByTestId('switch-provider-reasoning-select').getAttribute('data-value')).toBe('xhigh');

    // 2. Switch target engine to claude -> old model & reasoningEffort MUST be cleared immediately.
    fireEvent.click(screen.getByTestId('switch-provider-option-claude'));
    expect(screen.getByTestId('switch-provider-model-select').getAttribute('data-value')).toBe('');
    expect(screen.queryByTestId('switch-provider-reasoning-select')).toBeNull();

    // 3. Pick claude-opus-4-6 + high and submit.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-claude-opus-4-6'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select-option-high'));
    fireEvent.click(screen.getByTestId('switch-provider-submit'));

    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledWith(
        'agent-model-switch',
        {
          targetProvider: 'claude',
          model: 'claude-opus-4-6',
          reasoningEffort: 'high',
          generateHandoff: true,
          wakeForHandoff: false,
        },
        undefined,
      );
    });
    modalRender.unmount();

    // 4. AgentDetailDrawer displays model & reasoningEffort lightly under the engine badge.
    const updatedAgent = makeAgent({
      id: 'agent-model-switch',
      provider: 'claude',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
    });
    mockAuthenticatedFetch.mockImplementation(async () => jsonResponse({ agent: updatedAgent }));
    render(
      <AgentDetailDrawer
        open
        agent={updatedAgent}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );
    expect(screen.getByTestId('agent-drawer-model-badge').textContent).toBe('claude-opus-4-6 · high');
  });

  test('AgentSwitchProviderModal yields first Escape to open FridaySelect model/reasoning menus and closes modal on second Escape (even when bare data-escape-layer exists)', async () => {
    mockProvidersAvailable.mockResolvedValue(
      jsonResponse({
        success: true,
        data: {
          probedAt: '2026-12-13T04:15:00.000Z',
          cached: false,
          providers: [
            { provider: 'agy', installed: true, supportsManagedAgent: true, models: [] },
            {
              provider: 'codex',
              installed: true,
              supportsManagedAgent: true,
              models: [
                {
                  id: 'gpt-5.4',
                  label: 'GPT-5.4',
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
                },
              ],
            },
          ],
        },
      }),
    );

    const onClose = vi.fn();
    render(
      <div data-escape-layer>
        <AgentSwitchProviderModal
          open
          agent={makeAgent({ id: 'agent-esc', provider: 'agy', alive: false, busy: false })}
          onClose={onClose}
        />
      </div>,
    );

    await screen.findByTestId('switch-provider-option-codex');
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));

    // Open model dropdown -> 1st Escape MUST close only the dropdown, NOT the modal.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    expect(screen.getByTestId('switch-provider-model-select-menu')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('switch-provider-model-select-menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Select gpt-5.4, open reasoning effort dropdown -> 1st Escape closes only the dropdown.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-gpt-5.4'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    expect(screen.getByTestId('switch-provider-reasoning-select-menu')).toBeTruthy();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('switch-provider-reasoning-select-menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // 2nd Escape (with no friday-select menu open, despite bare data-escape-layer backdrop/ancestor) MUST close the modal!
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('v3.4.5 #1: AgentSwitchProviderModal removes duplicate header badge, uses chamfered GBA controls with zero rounded-*, and covers single-engine, multi-model, offline, and cancel flows', async () => {
    // 1. Single usable engine ('codex') + multi-model + reasoning effort: Codex appears only on option card & submit CTA (not duplicated in header).
    mockProvidersAvailable.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        data: {
          probedAt: '2026-12-13T11:30:00.000Z',
          cached: false,
          providers: [
            { provider: 'claude', installed: true, supportsManagedAgent: true, models: [] },
            {
              provider: 'codex',
              installed: true,
              version: '0.45.0',
              supportsManagedAgent: true,
              models: [
                {
                  id: 'gpt-5.4',
                  label: 'GPT-5.4',
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: ['low', 'medium', 'high'],
                },
                {
                  id: 'gpt-5.3-codex',
                  label: 'GPT-5.3 Codex',
                  supportedReasoningEfforts: [],
                },
              ],
            },
            { provider: 'agy', installed: false, supportsManagedAgent: true, models: [] },
            { provider: 'opencode', installed: false, supportsManagedAgent: true, models: [] },
            { provider: 'pi', installed: false, supportsManagedAgent: true, models: [] },
            { provider: 'gemini', installed: false, supportsManagedAgent: true, models: [] },
          ],
        },
      }),
    );

    const onClose = vi.fn();
    const first = render(
      <AgentSwitchProviderModal
        open
        agent={makeAgent({ name: '骑拉帝纳', provider: 'claude', alive: false, busy: false })}
        onClose={onClose}
      />,
    );

    const list = await screen.findByTestId('switch-provider-installed-list');
    // Single target engine renders cleanly as 1-column full-width card instead of half-empty 2-column grid.
    expect(list.className).toContain('grid-cols-1');
    expect(screen.queryByTestId('switch-provider-target-badge')).toBeNull();

    // Verify modal contains zero legacy rounded-xl / rounded-lg / rounded-md classes & uses GBA chamfered controls.
    const modal = screen.getByTestId('agent-switch-provider-modal');
    expect(modal.innerHTML).not.toMatch(/\brounded-(?:xl|lg|md)\b/);
    expect(screen.getByTestId('switch-provider-option-codex').className).toContain('friday-gba-card');
    expect(screen.getByTestId('switch-provider-cancel').className).toContain('friday-gba-btn-secondary');
    expect(screen.getByTestId('switch-provider-submit').className).toContain('friday-gba-btn-primary');

    // Count exact occurrences of "Codex" inside modal text: option card + submit CTA = 2 (no 3rd duplicate in header).
    const codexMatches = (modal.textContent ?? '').match(/Codex/g) ?? [];
    expect(codexMatches.length).toBe(2);

    // Multi-model + reasoning effort selection & cancel does not submit.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-gpt-5.4'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select-option-high'));

    fireEvent.click(screen.getByTestId('switch-provider-cancel'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockAgentsSwitchProvider).not.toHaveBeenCalled();
    first.unmount();

    // 2. Offline remote node shows chamfered offline alert, skips probe, and disables submit.
    mockNodesState = [
      { id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline', platform: 'win32' },
    ];
    mockProvidersAvailable.mockClear();
    render(
      <AgentSwitchProviderModal
        open
        agent={makeAgent({ nodeId: 'node-win', provider: 'claude', alive: false, busy: false })}
        onClose={vi.fn()}
      />,
    );
    const offlineAlert = screen.getByTestId('switch-provider-node-offline');
    expect(offlineAlert.className).toContain('friday-gba-card');
    expect(offlineAlert.className).not.toMatch(/\brounded-(?:xl|lg|md)\b/);
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(mockProvidersAvailable).not.toHaveBeenCalled();
  });
});
