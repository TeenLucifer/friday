import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentRecord, ProviderInstallProbe } from '@/modules/agents/types';
import { setCurrentSelfPeerId, toSupportedProvider } from '@/shared/nodeRouting';
import { getProviderDisplayLabel, LLMProviderLogo, MANAGED_AGENT_PROVIDER_ORDER } from '@/shared/ui';

const mockAgentsList = vi.fn();
const mockAgentsCreate = vi.fn();
const mockAgentsUpdate = vi.fn();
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
        update: (...args: unknown[]) => mockAgentsUpdate(...args),
        switchProvider: (...args: unknown[]) => mockAgentsSwitchProvider(...args),
        sessionHistory: (...args: unknown[]) => mockAgentsSessionHistory(...args),
      },
    },
  };
});

const {
  __resetAvailableProvidersCacheForTests,
  AgentCreateModal,
  AgentDetailDrawer,
  AgentRuntimeControlCard,
  AgentsProvider,
} = await import('@/modules/agents');

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-eng-1',
    nodeId: 'node-mac',
    nodeName: 'MacBook',
    name: '工程 2 号',
    isCoordinator: false,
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
  __resetAvailableProvidersCacheForTests();
  setCurrentSelfPeerId('node-mac');
  mockNodesState = [
    { id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'online', platform: 'win32' },
  ];
  mockAgentsList.mockReset();
  mockAgentsCreate.mockReset();
  mockAgentsUpdate.mockReset();
  mockAgentsSwitchProvider.mockReset();
  mockAgentsSessionHistory.mockReset();
  mockProvidersAvailable.mockReset();
  mockAuthenticatedFetch.mockReset();

  mockAgentsList.mockImplementation(async () => jsonResponse({ agents: [makeAgent()] }));
  mockAgentsUpdate.mockImplementation(async (_id: string, patch: Record<string, unknown>) =>
    jsonResponse({ agent: makeAgent(patch as Partial<AgentRecord>) }),
  );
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

describe('v3.3.0 Engine Ecosystem UI & Two-Row AgentRuntimeControlCard', () => {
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

    await waitFor(() => {
      expect(screen.getByTestId('agent-create-provider-opencode').getAttribute('aria-pressed')).toBe('true');
    });

    expect((screen.getByTestId('agent-create-provider-agy') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('agent-create-provider-uninstalled-agy').textContent).toBe('未安装');
    expect((screen.getByTestId('agent-create-provider-pi') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('agent-create-provider-uninstalled-pi').textContent).toBe('暂不支持');
    expect((screen.getByTestId('agent-create-provider-gemini') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('agent-create-provider-gemini'));
    expect(screen.getByTestId('agent-create-provider-gemini').getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(screen.getByTestId('agent-create-pick-starter'));
    fireEvent.click(await screen.findByTestId('mock-pick-bulbasaur'));
    fireEvent.change(screen.getByTestId('agent-create-name-input'), { target: { value: '双子星工程' } });
    fireEvent.click(screen.getByTestId('agent-create-submit'));

    await waitFor(() => {
      expect(mockAgentsCreate).toHaveBeenCalledTimes(1);
    });
    expect(mockProvidersAvailable).toHaveBeenCalledWith(undefined);
    expect((mockAgentsCreate.mock.calls[0]?.[0] as Record<string, unknown>)?.provider).toBe('gemini');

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

  test('AgentRuntimeControlCard disables uninstalled engines with 未安装 badge, enters inline pending confirm on cross-engine selection, supports Cancel and Confirm with auto silent handoff, and shows inline error on 409 AGENT_BUSY', async () => {
    mockProvidersAvailable.mockImplementation(async () =>
      jsonResponse({
        success: true,
        data: {
          providers: [
            {
              provider: 'claude',
              installed: true,
              binaryPath: '/usr/local/bin/claude',
              version: '2.1.0',
              supportsManagedAgent: true,
              defaultModel: 'claude-opus-4-6',
              defaultReasoningEffort: 'high',
              models: [
                {
                  id: 'claude-opus-4-6',
                  label: 'Claude Opus 4.6',
                  defaultReasoningEffort: 'high',
                  supportedReasoningEfforts: ['low', 'medium', 'high', 'max'],
                },
              ],
            },
            {
              provider: 'codex',
              installed: true,
              binaryPath: '/usr/local/bin/codex',
              version: '0.118.0',
              supportsManagedAgent: true,
              defaultModel: 'gpt-6.3-astra',
              defaultReasoningEffort: 'high',
              models: [
                {
                  id: 'gpt-6.3-astra',
                  label: 'GPT-6.3 Astra',
                  defaultReasoningEffort: 'high',
                  supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
                },
                {
                  id: 'gpt-5.4',
                  label: 'GPT-5.4',
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
                },
              ],
            },
            { provider: 'pi', installed: false, binaryPath: null, version: null, supportsManagedAgent: true },
            { provider: 'agy', installed: true, binaryPath: '/usr/local/bin/agy', version: '1.0.0', supportsManagedAgent: true },
            { provider: 'opencode', installed: true, binaryPath: '/usr/local/bin/opencode', version: '0.8.0', supportsManagedAgent: true },
            { provider: 'gemini', installed: true, binaryPath: '/usr/local/bin/gemini', version: '0.5.0', supportsManagedAgent: true },
          ],
        },
      }),
    );

    const onSwitched = vi.fn();
    mockAgentsSwitchProvider
      .mockImplementationOnce(async () =>
        jsonResponse({ error: { code: 'AGENT_BUSY', message: '该成员正在处理任务，完成后可切换' } }, 409),
      )
      .mockImplementationOnce(async (_id: string, payload: Record<string, unknown>) =>
        jsonResponse({
          ok: true,
          agent: makeAgent({
            provider: String(payload.targetProvider),
            model: String(payload.model),
            reasoningEffort: String(payload.reasoningEffort),
            sessionId: 'sess-codex-new',
          }),
          switchResult: {
            previousProvider: 'claude',
            targetProvider: String(payload.targetProvider),
            archivedSessionId: 'sess-claude-1',
            newSessionId: 'sess-codex-new',
          },
        }),
      );

    render(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'claude', model: 'claude-opus-4-6', reasoningEffort: 'high' })}
        liveStatus="idle"
        onSwitched={onSwitched}
      />,
    );

    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledTimes(1);
    });

    // Open Engine dropdown -> Pi is disabled with `未安装` badge.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    const engineMenu = screen.getByTestId('agent-drawer-runtime-engine-menu');
    const piOpt = within(engineMenu).getByRole('option', { name: /Pi/ }) as HTMLButtonElement;
    expect(piOpt.disabled).toBe(true);
    expect(piOpt.textContent).toContain('未安装');

    // Pick Codex -> enters cross-engine pending state with default model/effort + [取消]/[确认切换].
    fireEvent.click(within(engineMenu).getByRole('option', { name: /Codex/ }));
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-switch-pending')).toBe('true');
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-6.3-astra');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });

    // Clicking Cancel reverts back to live Claude state without calling switchProvider.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-cancel'));
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-switch-pending')).toBe('false');
    expect(screen.queryByTestId('agent-drawer-runtime-switch-confirm')).toBeNull();
    expect(mockAgentsSwitchProvider).not.toHaveBeenCalled();

    // Re-select Codex -> change effort to xhigh -> submit -> first call returns 409 AGENT_BUSY inline alert.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));
    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-effort'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-effort-menu')).getByText('xhigh'));

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    const errStrip = await screen.findByTestId('agent-drawer-runtime-error');
    expect(errStrip.textContent).toContain('正在处理任务');

    // Retry submit -> succeeds with generateHandoff/wakeForHandoff (and NO forceInterrupt).
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(onSwitched).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[1]?.[1]).toEqual({
      targetProvider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      generateHandoff: true,
      wakeForHandoff: true,
    });
  });

  test('AgentDetailDrawer mounts AgentRuntimeControlCard inline (no modal, no 换引擎 button/menu), switches engine inline, renders session history without raw paths, and locks when offline', async () => {
    let currentAgent = makeAgent({ provider: 'claude', sessionId: 'sess-claude-1' });
    mockAgentsList.mockImplementation(async () => jsonResponse({ agents: [currentAgent] }));
    mockAuthenticatedFetch.mockImplementation(async (url: string) => {
      if (url.includes('/api/agents/agent-eng-1/files/')) {
        return jsonResponse({ content: '' });
      }
      if (url.includes('/api/agents/agent-eng-1')) {
        return jsonResponse({ agent: currentAgent });
      }
      return jsonResponse({});
    });
    mockAgentsSessionHistory.mockImplementation(async (_id: string, _nodeId?: string, opts?: { provider?: string }) => {
      if (opts?.provider === 'opencode') {
        return jsonResponse({ history: [] });
      }
      return jsonResponse({
        history: [
          {
            id: 'hist-001',
            provider: 'agy',
            sessionId: 'sess-agy-old',
            switchReason: 'engine_switch',
            expTokens: 41_280_000,
            handoffDigestPath: '/Users/secret/handoff.md',
            endedAt: '2026-12-12T08:00:00.000Z',
          },
        ],
      });
    });
    mockAgentsSwitchProvider.mockImplementation(async () => {
      currentAgent = makeAgent({ provider: 'opencode', sessionId: 'sess-oc-2' });
      return jsonResponse({ ok: true, agent: currentAgent });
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

    // No switch button on HeroCard, no switch-engine menu item in overflow menu, no switch modal.
    expect(screen.queryByTestId('agent-drawer-switch-provider-btn')).toBeNull();
    expect(screen.queryByTestId('agent-switch-provider-modal')).toBeNull();
    expect(screen.getByTestId('agent-drawer-runtime-control-card')).toBeTruthy();
    expect(screen.getByTestId('agent-drawer-provider-badge').textContent).toBe('claude');

    // More menu no longer contains 切换引擎.
    fireEvent.click(screen.getByTestId('agent-detail-more-btn'));
    const moreMenu = screen.getByTestId('agent-detail-more-menu');
    expect(within(moreMenu).queryByText('切换引擎')).toBeNull();

    // History tab loads entries & hides raw paths.
    fireEvent.click(screen.getByTestId('agent-summary-tab-history'));
    const histItem = await screen.findByTestId('agent-drawer-history-item-hist-001');
    expect(histItem.textContent).toContain('AGY');
    expect(histItem.textContent).toContain('切换引擎');
    expect(histItem.textContent).toContain('41.28M Token');
    expect(histItem.textContent).not.toContain('/Users/secret/');

    // Switch engine inline via two-row control card: claude -> opencode.
    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalled();
    });
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /OpenCode/ }));
    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });
    // Pressing Escape while FridaySelect is open closes dropdown only, NOT AgentDetailDrawer.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    expect(screen.getByTestId('agent-drawer-runtime-history-menu')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('agent-drawer-runtime-history-menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(screen.getByTestId('agent-drawer-provider-badge').textContent).toBe('opencode');
    });

    // Offline remote node locks the entire two-row control card and skips session-history/probe requests.
    drawerRender.unmount();
    mockProvidersAvailable.mockClear();
    mockAgentsSessionHistory.mockClear();
    mockNodesState = [
      { id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline', platform: 'win32' },
    ];
    const offlineRemoteAgent = makeAgent({ id: 'agent-win-off', nodeId: 'node-win', nodeName: 'Win工作机' });
    render(
      <AgentRuntimeControlCard
        agent={offlineRemoteAgent}
        liveStatus="offline"
        isNodeOffline
      />,
    );
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-runtime-locked')).toBe('true');
    expect((screen.getByTestId('agent-drawer-runtime-engine') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('agent-drawer-runtime-refresh-btn') as HTMLButtonElement).disabled).toBe(true);
    expect(mockProvidersAvailable).not.toHaveBeenCalled();
    expect(mockAgentsSessionHistory).not.toHaveBeenCalled();
  });

  test('AgentRuntimeControlCard forwards remote nodeId for probes/history/switch and supports manual ?refresh=1 probe', async () => {
    const remoteAgent = makeAgent({ id: 'agent-win-1', nodeId: 'node-win', nodeName: 'Win工作机', provider: 'claude' });
    mockAgentsSwitchProvider.mockImplementation(async () =>
      jsonResponse({ ok: true, agent: { ...remoteAgent, provider: 'codex' } }),
    );

    render(<AgentRuntimeControlCard agent={remoteAgent} liveStatus="idle" />);

    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledWith('node-win', undefined);
    });

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-refresh-btn'));
    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledWith('node-win', { refresh: true });
    });

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));
    await waitFor(() => {
      expect(mockAgentsSessionHistory).toHaveBeenCalledWith('agent-win-1', 'node-win', { provider: 'codex' });
    });

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledWith(
        'agent-win-1',
        expect.objectContaining({ targetProvider: 'codex', generateHandoff: true, wakeForHandoff: true }),
        'node-win',
      );
    });
  });

  test('AgentRuntimeControlCard disambiguates duplicate/missing history topics, supports earlier selection & explicit 新建会话, blocks silent fallback on HTTP 500 / malformed JSON / disappeared session, and drops stale delayed history responses on rapid switch', async () => {
    const makeRow = (id: string, provider: string, sessionId: string, preview: string | null, endedAt: string) => ({
      id,
      agentId: 'agent-eng-1',
      nodeId: 'node-mac',
      provider,
      sessionId,
      preview,
      canResume: true,
      switchReason: 'engine_switch',
      endedAt,
    });

    const slowCodexHolder: { resolve?: (res: Response) => void } = {};
    mockAgentsSessionHistory.mockImplementation(async (_id: string, _node?: string, opts?: { provider?: string }) => {
      if (opts?.provider === 'codex') {
        return new Promise<Response>((resolve) => {
          slowCodexHolder.resolve = resolve;
        });
      }
      if (opts?.provider === 'opencode') {
        return jsonResponse({
          history: [
            makeRow('h-1', 'opencode', 'sess-aaaa111111', '相同主题任务排查', '2026-12-13T12:00:00.000Z'),
            makeRow('h-2', 'opencode', 'sess-bbbb222222', '相同主题任务排查', '2026-12-13T12:00:30.000Z'),
            makeRow('h-3', 'opencode', 'sess-cccc333333', null, '2026-12-13T11:30:00.000Z'),
          ],
        });
      }
      if (opts?.provider === 'gemini') {
        return jsonResponse({ error: 'internal error' }, 500);
      }
      return jsonResponse({ history: [{}] }); // malformed item on agy
    });

    const onSwitched = vi.fn();
    mockAgentsSwitchProvider.mockImplementation(async (_id: string, payload: Record<string, unknown>) =>
      jsonResponse({
        ok: true,
        agent: makeAgent({ provider: String(payload.targetProvider), sessionId: 'sess-switched' }),
      }),
    );

    render(<AgentRuntimeControlCard agent={makeAgent({ provider: 'claude' })} liveStatus="idle" onSwitched={onSwitched} />);
    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledTimes(1);
    });

    // Rapid switch: Claude -> Codex (slow) -> OpenCode (fast). Delayed Codex response must NOT overwrite OpenCode history!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /OpenCode/ }));

    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });

    // Resolve slow Codex response late -> OpenCode history stays intact.
    slowCodexHolder.resolve?.(
      jsonResponse({
        history: [makeRow('h-codex-late', 'codex', 'sess-late999', '迟到的 Codex 会话', '2026-12-13T12:10:00.000Z')],
      }),
    );
    await Promise.resolve();

    const historyTrigger = screen.getByTestId('agent-drawer-runtime-history');
    // Auto-selects latest OpenCode entry `h-1` with disambiguator code shown in Confirmation Strip.
    expect(historyTrigger.getAttribute('data-value')).toBe('h-1');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toContain('(111111) · 相同主题任务排查');

    // Open dropdown -> verify earlier entry `h-2`, unnamed entry `h-3`, and explicit 新建会话.
    fireEvent.click(historyTrigger);
    const historyMenu = screen.getByTestId('agent-drawer-runtime-history-menu');
    expect(historyMenu.textContent).toContain('(222222) · 相同主题任务排查');
    expect(historyMenu.textContent).toContain('(333333) · 未命名会话');
    fireEvent.click(within(historyMenu).getByRole('option', { name: /\(222222\)/ }));
    expect(historyTrigger.getAttribute('data-value')).toBe('h-2');

    // Switch to Gemini (HTTP 500) -> blocks submit until explicit opt-in checkbox is checked!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Gemini CLI/ }));
    await screen.findByTestId('agent-drawer-runtime-history-error');
    expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(true);

    // Checking explicit override unlocks confirm and submits WITHOUT resumeHistoryId.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history-confirm-new'));
    expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);

    // Switch to AGY (malformed array item `[{}]`) -> also fail-closed!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /AGY/ }));
    const malformedAlert = await screen.findByTestId('agent-drawer-runtime-history-error');
    expect(malformedAlert.textContent).toContain('格式异常');
    expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(true);

    // Switch back to OpenCode (uses warm cache + silent refresh), pick `h-2`, and confirm switch!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /OpenCode/ }));
    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-history-menu')).getByRole('option', { name: /\(222222\)/ }));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));

    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledWith(
        'agent-eng-1',
        expect.objectContaining({
          targetProvider: 'opencode',
          resumeHistoryId: 'h-2',
          generateHandoff: true,
          wakeForHandoff: true,
        }),
        undefined,
      );
    });
    expect(onSwitched).toHaveBeenCalledTimes(1);
  });

  test('AgentRuntimeControlCard surfaces AGENT_RESUME_UNAVAILABLE with resumeFailedHint and AGENT_HANDOFF_SOURCE_UNREADABLE without resumeFailedHint', async () => {
    mockAgentsSessionHistory.mockImplementation(async () =>
      jsonResponse({
        history: [
          {
            id: 'hist-r1',
            agentId: 'agent-eng-1',
            nodeId: 'node-mac',
            provider: 'codex',
            sessionId: 'sess-codex-r1',
            preview: '上次 Codex 会话',
            canResume: true,
            endedAt: '2026-12-13T12:00:00.000Z',
          },
        ],
      }),
    );

    mockAgentsSwitchProvider
      .mockImplementationOnce(async () =>
        jsonResponse({ error: { code: 'AGENT_RESUME_UNAVAILABLE', message: '目标会话文件已丢失' } }, 409),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({ error: { code: 'AGENT_HANDOFF_SOURCE_UNREADABLE', message: '原会话日志不可读' } }, 422),
      );

    render(<AgentRuntimeControlCard agent={makeAgent({ provider: 'claude' })} liveStatus="idle" />);
    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));
    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });

    // 1. AGENT_RESUME_UNAVAILABLE -> shows inline error + resumeFailedHint (never silently creates new session).
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    expect((await screen.findByTestId('agent-drawer-runtime-error')).textContent).toContain('目标会话文件已丢失');
    expect(screen.getByTestId('agent-drawer-runtime-resume-hint')).toBeTruthy();

    // 2. AGENT_HANDOFF_SOURCE_UNREADABLE -> shows inline error WITHOUT resumeFailedHint.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(screen.getByTestId('agent-drawer-runtime-error').textContent).toContain('原会话日志不可读');
    });
    expect(screen.queryByTestId('agent-drawer-runtime-resume-hint')).toBeNull();
  });
});
