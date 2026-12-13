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
  __resetAvailableProvidersCacheForTests,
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

  test('AgentSwitchProviderModal renders 5 equal tiles (uninstalled disabled with tooltip), omits handoff controls, always submits auto silent handoff, and handles 409 busy forceInterrupt retry', async () => {
    const offlineAgent = makeAgent({ alive: false, busy: false, ptyState: 'exited', sessionId: null });
    const firstRender = render(
      <AgentSwitchProviderModal open agent={offlineAgent} onClose={vi.fn()} />,
    );

    const list = await screen.findByTestId('switch-provider-installed-list');
    // 5 equal tiles in a single row; header only displays current engine (no duplicate target badge).
    expect(list.className).toContain('grid-cols-5');
    expect(screen.queryByTestId('switch-provider-target-badge')).toBeNull();
    expect(screen.getByTestId('switch-provider-current-badge').textContent).toContain('Claude Code');

    // Handoff dropdown/checkboxes & collapsible unavailable drawer are completely removed in v3.5.1.
    expect(screen.queryByTestId('switch-provider-handoff-group')).toBeNull();
    expect(screen.queryByTestId('switch-provider-handoff-panel')).toBeNull();
    expect(screen.queryByTestId('switch-provider-handoff-checkbox')).toBeNull();
    expect(screen.queryByTestId('switch-provider-wake-checkbox')).toBeNull();
    expect(screen.queryByTestId('switch-provider-unavailable-group')).toBeNull();

    // Current provider ('claude') is excluded; installed peers are enabled; uninstalled 'pi' is disabled with reason tooltip.
    expect(screen.queryByTestId('switch-provider-option-claude')).toBeNull();
    expect((screen.getByTestId('switch-provider-option-codex') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('switch-provider-option-opencode') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('switch-provider-option-gemini') as HTMLButtonElement).disabled).toBe(false);
    const piTile = screen.getByTestId('switch-provider-option-pi') as HTMLButtonElement;
    expect(piTile.disabled).toBe(true);
    expect(piTile.getAttribute('title')).toContain('未安装');
    firstRender.unmount();

    // Online/busy agent supports 409 AGENT_BUSY_CONFIRM_REQUIRED retry and always submits generateHandoff=true, wakeForHandoff=true.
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
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });

    // Select Codex and submit -> triggers 409 busy confirmation banner.
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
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
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-option-opencode') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-option-opencode'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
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
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-refresh-btn') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledWith('node-win', { refresh: true });
    });

    // Submit switch to Gemini CLI -> forwards remote nodeId to switchProvider API (v3.5.1 always wakeForHandoff: true).
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-option-gemini') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-option-gemini'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledWith(
        'agent-win-remote',
        {
          targetProvider: 'gemini',
          generateHandoff: true,
          wakeForHandoff: true,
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

    // 1. Default target is codex -> pick gpt-5.4 and raw `xhigh` (no Chinese translation).
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-gpt-5.4'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    expect(screen.getByTestId('switch-provider-reasoning-select-option-xhigh').textContent).toBe('xhigh');
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select-option-xhigh'));
    expect(screen.getByTestId('switch-provider-model-select').getAttribute('data-value')).toBe('gpt-5.4');
    expect(screen.getByTestId('switch-provider-reasoning-select').getAttribute('data-value')).toBe('xhigh');

    // 2. Switch target engine to claude -> old model & reasoningEffort MUST be cleared immediately.
    fireEvent.click(screen.getByTestId('switch-provider-option-claude'));
    expect(screen.getByTestId('switch-provider-model-select').getAttribute('data-value')).toBe('');
    expect(screen.getByTestId('switch-provider-reasoning-select').getAttribute('data-value')).toBe('');
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });

    // 3. Pick claude-opus-4-6 + raw `high` and submit (v3.5.1 always sends wakeForHandoff: true).
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-claude-opus-4-6'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    expect(screen.getByTestId('switch-provider-reasoning-select-option-high').textContent).toBe('high');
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
          wakeForHandoff: true,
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
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });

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

  test('v3.5.1 AgentSwitchProviderModal: 5 equal GBA chamfered tiles, raw verbatim model/effort labels, zero fabrication, rapid-switch race guard, and offline/cancel flows', async () => {
    // 1. Single custom model (no label, no efforts), multi-model with raw efforts, empty models provider, and rapid switch race protection.
    const slowProbeHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
    let probeCall = 0;

    const baseProvidersPayload = {
      success: true,
      data: {
        probedAt: '2026-12-13T14:50:00.000Z',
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
          {
            provider: 'agy',
            installed: true,
            supportsManagedAgent: true,
            models: [{ id: 'custom-raw-id' }],
          },
          {
            provider: 'opencode',
            installed: true,
            supportsManagedAgent: true,
            models: [],
          },
          { provider: 'pi', installed: false, supportsManagedAgent: true, models: [] },
          { provider: 'gemini', installed: false, supportsManagedAgent: true, models: [] },
        ],
      },
    };

    mockProvidersAvailable.mockImplementation(async () => {
      probeCall += 1;
      // 2nd call (clicking `agy`) is intentionally delayed so clicking `opencode` (3rd call) beats it!
      if (probeCall === 2) {
        return new Promise<Response>((resolve) => {
          slowProbeHolder.resolve = resolve;
        });
      }
      return jsonResponse(baseProvidersPayload);
    });

    const onClose = vi.fn();
    const first = render(
      <AgentSwitchProviderModal
        open
        agent={makeAgent({ name: '骑拉帝纳', provider: 'claude', alive: false, busy: false })}
        onClose={onClose}
      />,
    );

    const list = await screen.findByTestId('switch-provider-installed-list');
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });

    // 5 equal tiles, GBA chamfered controls with zero rounded-xl/lg/md classes, equal Cancel/Switch CTA.
    expect(list.className).toContain('grid-cols-5');
    expect(screen.queryByTestId('switch-provider-target-badge')).toBeNull();
    const modal = screen.getByTestId('agent-switch-provider-modal');
    expect(modal.innerHTML).not.toMatch(/\brounded-(?:xl|lg|md)\b/);
    expect(screen.getByTestId('switch-provider-option-codex').className).toContain('friday-gba-card');
    expect(screen.getByTestId('switch-provider-cancel').className).toContain('friday-gba-btn-secondary');
    expect(screen.getByTestId('switch-provider-submit').className).toContain('friday-gba-btn-primary');
    expect(screen.getByTestId('switch-provider-submit').textContent).toBe('切换');

    // Model dropdown displays engine-returned label verbatim & raw efforts without Chinese translation.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    expect(screen.getByTestId('switch-provider-model-select-option-').textContent).toBe('引擎默认');
    expect(screen.getByTestId('switch-provider-model-select-option-gpt-5.4').textContent).toBe('GPT-5.4');
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-gpt-5.4'));

    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    expect(screen.getByTestId('switch-provider-reasoning-select-option-').textContent).toBe('引擎默认');
    expect(screen.getByTestId('switch-provider-reasoning-select-option-high').textContent).toBe('high');
    expect(screen.queryByText('高')).toBeNull();
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select-option-high'));

    // Rapid switch race: click `agy` (slow probe -> shows `检测中…`), then immediately click `opencode` (fast, empty models).
    fireEvent.click(screen.getByTestId('switch-provider-option-agy'));
    expect(screen.getByTestId('switch-provider-model-select').textContent).toContain('检测中…');
    expect(screen.getByTestId('switch-provider-reasoning-select').textContent).toContain('检测中…');

    fireEvent.click(screen.getByTestId('switch-provider-option-opencode'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });

    // Resolve stale `agy` probe late -> MUST be dropped so `opencode` stays active with empty models!
    slowProbeHolder.resolve?.(jsonResponse(baseProvidersPayload));
    await waitFor(() => {
      expect(screen.getByTestId('switch-provider-option-opencode').getAttribute('aria-pressed')).toBe('true');
    });

    // Empty models provider (`opencode`): both dropdowns have ONLY `引擎默认`.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    const emptyModelMenu = screen.getByTestId('switch-provider-model-select-menu');
    expect(within(emptyModelMenu).getAllByRole('option').map((el) => el.textContent)).toEqual(['引擎默认']);
    fireEvent.keyDown(window, { key: 'Escape' });

    // Switch to `agy` (single custom model without label or efforts) -> raw `custom-raw-id` only, effort dropdown ONLY `引擎默认`.
    fireEvent.click(screen.getByTestId('switch-provider-option-agy'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    const agyModelMenu = screen.getByTestId('switch-provider-model-select-menu');
    expect(within(agyModelMenu).getAllByRole('option').map((el) => el.textContent)).toEqual([
      '引擎默认',
      'custom-raw-id',
    ]);
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-custom-raw-id'));

    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    const agyEffortMenu = screen.getByTestId('switch-provider-reasoning-select-menu');
    expect(within(agyEffortMenu).getAllByRole('option').map((el) => el.textContent)).toEqual(['引擎默认']);
    fireEvent.keyDown(window, { key: 'Escape' });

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

  test('v3.5.1 QA blocker regression: disables submit during probe, invalidates 409 busy confirm on refresh/model-change/fallback, and keeps default model effort strictly on 引擎默认', async () => {
    const delayedProbeHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
    let probeCallCount = 0;

    const fullPayload = {
      success: true,
      data: {
        probedAt: '2026-12-13T15:14:00.000Z',
        cached: false,
        providers: [
          { provider: 'agy', installed: true, supportsManagedAgent: true, models: [] },
          {
            provider: 'claude',
            installed: true,
            supportsManagedAgent: true,
            models: [
              { id: 'model-a', label: 'Model A', supportedReasoningEfforts: ['low'] },
              { id: 'model-b', label: 'Model B', supportedReasoningEfforts: ['high'] },
            ],
          },
          {
            provider: 'codex',
            installed: true,
            supportsManagedAgent: true,
            models: [{ id: 'gpt-5.4', label: 'GPT-5.4', supportedReasoningEfforts: ['medium'] }],
          },
          { provider: 'opencode', installed: false, supportsManagedAgent: true, models: [] },
          { provider: 'pi', installed: false, supportsManagedAgent: true, models: [] },
          { provider: 'gemini', installed: false, supportsManagedAgent: true, models: [] },
        ],
      },
    };

    const claudeGonePayload = {
      success: true,
      data: {
        probedAt: '2026-12-13T15:14:05.000Z',
        cached: false,
        providers: fullPayload.data.providers.map((p) =>
          p.provider === 'claude' ? { ...p, installed: false } : p,
        ),
      },
    };

    mockProvidersAvailable.mockImplementation(async () => {
      probeCallCount += 1;
      if (probeCallCount === 2) {
        return new Promise<Response>((resolve) => {
          delayedProbeHolder.resolve = resolve;
        });
      }
      if (probeCallCount === 3) {
        return jsonResponse(claudeGonePayload);
      }
      return jsonResponse(fullPayload);
    });

    mockAgentsSwitchProvider.mockImplementation(async () =>
      jsonResponse(
        {
          error: {
            code: 'AGENT_BUSY_CONFIRM_REQUIRED',
            message: '忙碌，再次确认',
          },
        },
        409,
      ),
    );

    render(
      <AgentSwitchProviderModal
        open
        agent={makeAgent({ id: 'agent-race', provider: 'agy', alive: true, busy: true })}
        onClose={vi.fn()}
      />,
    );

    // 1. Initial load finishes with `claude` selected (models A=[low], B=[high]).
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });

    // Default model (`引擎默认`) MUST NOT mix model-a (`low`) & model-b (`high`) into reasoning dropdown!
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    expect(
      within(screen.getByTestId('switch-provider-reasoning-select-menu'))
        .getAllByRole('option')
        .map((el) => el.textContent),
    ).toEqual(['引擎默认']);
    fireEvent.keyDown(window, { key: 'Escape' });

    // Select `model-a` -> reasoning dropdown exposes ONLY `['引擎默认', 'low']`.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-model-a'));
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    expect(
      within(screen.getByTestId('switch-provider-reasoning-select-menu'))
        .getAllByRole('option')
        .map((el) => el.textContent),
    ).toEqual(['引擎默认', 'low']);
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select-option-low'));

    // 2. Submit -> 409 busy confirm banner appears bound to (claude, model-a, low).
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await screen.findByTestId('switch-provider-busy-confirm');
    expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);

    // Changing model to `model-b` MUST immediately invalidate & dismiss the stale 409 banner.
    fireEvent.click(screen.getByTestId('switch-provider-model-select'));
    fireEvent.click(screen.getByTestId('switch-provider-model-select-option-model-b'));
    expect(screen.queryByTestId('switch-provider-busy-confirm')).toBeNull();
    // Selecting model-b updates reasoning dropdown to `['引擎默认', 'high']`.
    fireEvent.click(screen.getByTestId('switch-provider-reasoning-select'));
    expect(
      within(screen.getByTestId('switch-provider-reasoning-select-menu'))
        .getAllByRole('option')
        .map((el) => el.textContent),
    ).toEqual(['引擎默认', 'high']);
    fireEvent.keyDown(window, { key: 'Escape' });

    // 3. Click `codex` (probe #2 is delayed) -> submit MUST be disabled during `检测中…`, clicking triggers 0 POSTs.
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);

    // Resolve probe #2 -> switch back to `claude`, trigger 409, then click manual refresh (probe #3 reports claude gone -> falls back to codex).
    delayedProbeHolder.resolve?.(jsonResponse(fullPayload));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    // Manually submit on codex to produce a 409 banner, then click refresh (#3) -> banner MUST clear immediately!
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await screen.findByTestId('switch-provider-busy-confirm');
    expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    expect(screen.queryByTestId('switch-provider-busy-confirm')).toBeNull();
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.queryByTestId('switch-provider-busy-confirm')).toBeNull();
    expect((screen.getByTestId('switch-provider-option-claude') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('switch-provider-option-codex').getAttribute('aria-pressed')).toBe('true');
  });

  test('v3.5.2 AgentSwitchProviderModal: per-node cache renders engines & dropdowns immediately on reopen while silently refreshing in background, isolates nodes, and keeps manual refresh explicit guard', async () => {
    const bgRefreshHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
    const manualRefreshHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
    let macCallCount = 0;

    const initialMacPayload = {
      success: true,
      data: {
        probedAt: '2026-12-13T15:50:00.000Z',
        cached: false,
        providers: [
          { provider: 'agy', installed: true, supportsManagedAgent: true, models: [] },
          {
            provider: 'claude',
            installed: true,
            supportsManagedAgent: true,
            models: [{ id: 'claude-sonnet', label: 'Claude Sonnet', supportedReasoningEfforts: ['high'] }],
          },
          {
            provider: 'codex',
            installed: true,
            supportsManagedAgent: true,
            models: [{ id: 'gpt-5.4', label: 'GPT-5.4', supportedReasoningEfforts: ['medium'] }],
          },
          { provider: 'opencode', installed: false, supportsManagedAgent: true, models: [] },
          { provider: 'pi', installed: false, supportsManagedAgent: true, models: [] },
          { provider: 'gemini', installed: false, supportsManagedAgent: true, models: [] },
        ],
      },
    };

    const refreshedMacPayload = {
      success: true,
      data: {
        probedAt: '2026-12-13T15:51:00.000Z',
        cached: false,
        providers: initialMacPayload.data.providers.map((p) =>
          p.provider === 'opencode' ? { ...p, installed: true } : p,
        ),
      },
    };

    mockProvidersAvailable.mockImplementation(async (nodeId?: string, opts?: { refresh?: boolean }) => {
      if (nodeId === 'node-win') {
        // Never resolves immediately so we can assert node-win does NOT inherit node-mac cache!
        return new Promise<Response>(() => {});
      }
      macCallCount += 1;
      if (macCallCount === 1) {
        return jsonResponse(initialMacPayload);
      }
      if (macCallCount === 2 && !opts?.refresh) {
        return new Promise<Response>((resolve) => {
          bgRefreshHolder.resolve = resolve;
        });
      }
      return new Promise<Response>((resolve) => {
        manualRefreshHolder.resolve = resolve;
      });
    });

    const agentMac = makeAgent({ id: 'agent-cache', nodeId: 'node-mac', provider: 'agy' });
    const first = render(<AgentSwitchProviderModal open agent={agentMac} onClose={vi.fn()} />);

    // 1. First open populates cache on `node-mac`.
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(macCallCount).toBe(1);
    first.unmount();

    // 2. Second open on `node-mac` hits cache -> engines & model dropdown render IMMEDIATELY (zero `检测中…`),
    // while `submit` waits only for the fast background `session-history` refresh (NOT the slow provider probe `bgRefreshHolder`)!
    const second = render(<AgentSwitchProviderModal open agent={agentMac} onClose={vi.fn()} />);
    expect(macCallCount).toBe(2);
    expect(screen.getByTestId('switch-provider-option-claude').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('switch-provider-model-select').textContent).not.toContain('检测中…');
    expect(screen.getByTestId('switch-provider-history-select').textContent).not.toContain('检测中…');
    // Submit is briefly blocked while silent session-history refresh is in flight, then unlocks while `bgRefreshHolder` is still pending.
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect((screen.getByTestId('switch-provider-option-opencode') as HTMLButtonElement).disabled).toBe(true);

    // Background silent refresh resolves -> newly installed `opencode` becomes enabled without disrupting selection.
    bgRefreshHolder.resolve?.(jsonResponse(refreshedMacPayload));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-option-opencode') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.getByTestId('switch-provider-option-claude').getAttribute('aria-pressed')).toBe('true');

    // 3. Clicking manual refresh icon STILL enforces explicit probe guard (disables submit + shows `检测中…`)!
    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('switch-provider-model-select').textContent).toContain('检测中…');
    manualRefreshHolder.resolve?.(jsonResponse(refreshedMacPayload));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    second.unmount();

    // 4. Opening on a DIFFERENT node (`node-win`) MUST NOT reuse `node-mac`'s cache.
    render(
      <AgentSwitchProviderModal
        open
        agent={makeAgent({ id: 'agent-win', nodeId: 'node-win', provider: 'agy' })}
        onClose={vi.fn()}
      />,
    );
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId('switch-provider-model-select').textContent).toContain('检测中…');
  });

  test('switch-history-dropdown: replaces 2-button toggle with 历史会话 FridaySelect showing topic & datetime collapsed/expanded, disambiguating missing/duplicate topics, supporting earlier selection & explicit 新建会话, and never silently downgrading on failure', async () => {
    const agent = makeAgent({
      id: 'agent-hist-dd-1',
      nodeId: 'node-mac',
      provider: 'claude',
      alive: false,
      busy: false,
    });

    mockAgentsSessionHistory.mockImplementation(
      async (_agentId: string, _nodeId?: string, params?: { provider?: string }) => {
        if (params?.provider === 'agy') {
          return jsonResponse({
            agentId: 'agent-hist-dd-1',
            history: [
              {
                id: '301',
                agentId: 'agent-hist-dd-1',
                nodeId: 'node-mac',
                provider: 'agy',
                sessionId: '01a26f6a-af30-79b0-aa88-15512ce6ca88',
                preview: '重构文件预览 Neovim 主区域',
                hasHandoff: true,
                canResume: true,
                expTokens: 8_000,
                switchReason: 'engine_switch',
                endedAt: '2026-12-13T12:15:30.000Z',
              },
            ],
          });
        }
        if (params?.provider === 'codex') {
          return jsonResponse({
            agentId: 'agent-hist-dd-1',
            history: [
              {
                id: '405',
                agentId: 'agent-hist-dd-1',
                nodeId: 'node-mac',
                provider: 'codex',
                sessionId: '01a26f6a-af30-79b0-aa88-111111aaaaaa',
                preview: '排查构建失败',
                hasHandoff: true,
                canResume: true,
                expTokens: 12_000,
                switchReason: 'engine_switch',
                endedAt: '2026-12-13T12:15:45.000Z',
              },
              {
                id: '404',
                agentId: 'agent-hist-dd-1',
                nodeId: 'node-mac',
                provider: 'codex',
                sessionId: '01a26f6a-af30-79b0-aa88-222222bbbbbb',
                preview: '排查构建失败',
                hasHandoff: true,
                canResume: true,
                expTokens: 6_000,
                switchReason: 'engine_switch',
                endedAt: '2026-12-13T12:15:10.000Z',
              },
              {
                id: '403',
                agentId: 'agent-hist-dd-1',
                nodeId: 'node-mac',
                provider: 'codex',
                sessionId: '01a26f6a-af30-79b0-aa88-333333cccccc',
                preview: null,
                hasHandoff: true,
                canResume: true,
                expTokens: 4_000,
                switchReason: 'engine_switch',
                endedAt: '2026-12-13T11:30:00.000Z',
              },
              {
                id: '402',
                agentId: 'agent-hist-dd-1',
                nodeId: 'node-mac',
                provider: 'codex',
                sessionId: '01a26f6a-af30-79b0-aa88-444444dddddd',
                preview: '早期主题：移动端多行粘贴',
                hasHandoff: true,
                canResume: true,
                expTokens: 2_000,
                switchReason: 'engine_switch',
                endedAt: '2026-12-12T08:05:00.000Z',
              },
            ],
          });
        }
        // opencode / gemini: empty resumable list
        return jsonResponse({ agentId: 'agent-hist-dd-1', history: [] });
      },
    );

    mockAgentsSwitchProvider
      .mockImplementationOnce(async () =>
        jsonResponse(
          {
            error: {
              code: 'AGENT_RESUME_UNAVAILABLE',
              message: '所选历史会话已失效或无法恢复，请重新选择或明确选择新建会话',
            },
          },
          422,
        ),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({
          ok: true,
          agent: makeAgent({ id: 'agent-hist-dd-1', provider: 'codex', sessionId: 'sess-codex-new' }),
        }),
      );

    const onSwitched = vi.fn();
    const onClose = vi.fn();
    render(
      <AgentSwitchProviderModal
        open
        agent={agent}
        onSwitched={onSwitched}
        onClose={onClose}
      />,
    );

    // 1. Default target is `agy` -> queries ?provider=agy, old 2-button toggle is removed, 历史会话 FridaySelect defaults to latest concrete session (`301`).
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(mockAgentsSessionHistory).toHaveBeenCalledWith('agent-hist-dd-1', undefined, { provider: 'agy' });
    expect(screen.queryByTestId('switch-provider-mode-resume')).toBeNull();
    expect(screen.queryByTestId('switch-provider-mode-new')).toBeNull();
    const historyTrigger = screen.getByTestId('switch-provider-history-select');
    expect(historyTrigger.getAttribute('data-value')).toBe('301');
    // Collapsed trigger shows BOTH date/time AND topic!
    expect(historyTrigger.textContent).toMatch(/\d{2}-\d{2} \d{2}:\d{2}/);
    expect(historyTrigger.textContent).toContain('重构文件预览 Neovim 主区域');
    // Keeps GBA chamfered style (zero rounded-xl/lg/md) & clean `切换` CTA.
    expect(screen.getByTestId('agent-switch-provider-modal').innerHTML).not.toMatch(/\brounded-(?:xl|lg|md)\b/);
    expect(screen.getByTestId('switch-provider-submit').textContent).toBe('切换');

    // Escape closes open 历史会话 dropdown first without closing the modal.
    fireEvent.click(historyTrigger);
    expect(screen.getByTestId('switch-provider-history-select-menu')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('switch-provider-history-select-menu')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Pick `新建会话` on `agy`, then switch to `codex` -> MUST query ?provider=codex and reset to latest codex session (`405`).
    fireEvent.click(historyTrigger);
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-'));
    expect(historyTrigger.getAttribute('data-value')).toBe('');
    expect(historyTrigger.textContent).toBe('新建会话');

    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(mockAgentsSessionHistory).toHaveBeenCalledWith('agent-hist-dd-1', undefined, { provider: 'codex' });
    expect(historyTrigger.getAttribute('data-value')).toBe('405');

    // Open dropdown on `codex` -> duplicate topics in same minute show seconds + trailing session tag; missing preview shows 未命名会话 + tag; earlier topic selectable!
    fireEvent.click(historyTrigger);
    const codexMenu = screen.getByTestId('switch-provider-history-select-menu');
    expect(codexMenu.className).toContain('overflow-y-auto');
    const optionTexts = within(codexMenu).getAllByRole('option').map((el) => el.textContent ?? '');
    expect(optionTexts[0]).toBe('新建会话');
    expect(optionTexts[1]).toContain('排查构建失败');
    expect(optionTexts[1]).toContain('aaaaaa');
    expect(optionTexts[2]).toContain('排查构建失败');
    expect(optionTexts[2]).toContain('bbbbbb');
    expect(optionTexts[1]).not.toBe(optionTexts[2]);
    expect(optionTexts[3]).toContain('未命名会话');
    expect(optionTexts[3]).toContain('cccccc');
    expect(optionTexts[4]).toContain('早期主题：移动端多行粘贴');

    // Pick the earlier session (`402`) -> collapsed trigger shows earlier topic & date/time!
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-402'));
    expect(historyTrigger.getAttribute('data-value')).toBe('402');
    expect(historyTrigger.textContent).toContain('早期主题：移动端多行粘贴');
    expect(historyTrigger.textContent).toMatch(/\d{2}-\d{2} \d{2}:\d{2}/);

    // 2. Submit earlier session `402` -> server returns 422 AGENT_RESUME_UNAVAILABLE -> MUST stay open, preserve `402` (never silently switch to `405` or `新建会话`)!
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    const errBanner = await screen.findByTestId('switch-provider-error');
    expect(errBanner.textContent).toContain('所选历史会话已失效或无法恢复');
    expect(screen.getByTestId('switch-provider-resume-failed-hint').textContent).toContain('未自动切换其他会话或新建会话');
    expect(historyTrigger.getAttribute('data-value')).toBe('402');
    expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'codex',
      generateHandoff: true,
      wakeForHandoff: true,
      resumeHistoryId: '402',
    });
    expect(onClose).not.toHaveBeenCalled();

    // 3. Target with 0 history (`opencode`) shows ONLY `新建会话`!
    fireEvent.click(screen.getByTestId('switch-provider-option-opencode'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('');
    expect(historyTrigger.textContent).toBe('新建会话');
    fireEvent.click(historyTrigger);
    expect(
      within(screen.getByTestId('switch-provider-history-select-menu'))
        .getAllByRole('option')
        .map((el) => el.textContent),
    ).toEqual(['新建会话']);
    fireEvent.keyDown(window, { key: 'Escape' });

    // 4. Switch back to `codex`, explicitly select `新建会话` -> error clears -> submit sends WITHOUT `resumeHistoryId`.
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(historyTrigger);
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-'));
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(2);
    });
    expect(mockAgentsSwitchProvider.mock.calls[1]?.[1]).toEqual({
      targetProvider: 'codex',
      generateHandoff: true,
      wakeForHandoff: true,
    });
    expect(onSwitched).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('switch-history-dropdown: strictly binds 409 busy confirmation to chosen historyId, invalidates on dropdown switch or silent refresh revocation, and drops delayed per-engine responses on rapid switch', async () => {
    const slowCodexHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
    const silentRefreshHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
    let codex409Calls = 0;

    mockAgentsSessionHistory.mockImplementation(
      async (agentId: string, _nodeId?: string, params?: { provider?: string }) => {
        if (agentId === 'agent-rapid') {
          if (params?.provider === 'codex') {
            return new Promise<Response>((resolve) => {
              slowCodexHolder.resolve = resolve;
            });
          }
          if (params?.provider === 'opencode') {
            return jsonResponse({
              agentId: 'agent-rapid',
              history: [
                {
                  id: '901',
                  agentId: 'agent-rapid',
                  nodeId: 'node-mac',
                  provider: 'opencode',
                  sessionId: 'sess-oc-901',
                  preview: 'OpenCode 目标话题',
                  hasHandoff: true,
                  canResume: true,
                  expTokens: 1_000,
                  switchReason: 'engine_switch',
                  endedAt: '2026-12-13T12:00:00.000Z',
                },
              ],
            });
          }
          return jsonResponse({ agentId: 'agent-rapid', history: [] });
        }
        if (agentId === 'agent-409-dd' && params?.provider === 'codex') {
          codex409Calls += 1;
          if (codex409Calls === 1) {
            return jsonResponse({
              agentId: 'agent-409-dd',
              history: [
                {
                  id: '502',
                  agentId: 'agent-409-dd',
                  nodeId: 'node-mac',
                  provider: 'codex',
                  sessionId: 'sess-codex-502',
                  preview: '最新 Codex 会话',
                  hasHandoff: true,
                  canResume: true,
                  expTokens: 5_000,
                  switchReason: 'engine_switch',
                  endedAt: '2026-12-13T12:10:00.000Z',
                },
                {
                  id: '501',
                  agentId: 'agent-409-dd',
                  nodeId: 'node-mac',
                  provider: 'codex',
                  sessionId: 'sess-codex-501',
                  preview: '较早 Codex 会话',
                  hasHandoff: true,
                  canResume: true,
                  expTokens: 3_000,
                  switchReason: 'engine_switch',
                  endedAt: '2026-12-13T11:10:00.000Z',
                },
              ],
            });
          }
          return new Promise<Response>((resolve) => {
            silentRefreshHolder.resolve = resolve;
          });
        }
        return jsonResponse({ history: [] });
      },
    );

    mockAgentsSwitchProvider
      .mockImplementationOnce(async () =>
        jsonResponse({ error: { code: 'AGENT_BUSY_CONFIRM_REQUIRED', message: '忙碌中，确认继续 501' } }, 409),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({ error: { code: 'AGENT_BUSY_CONFIRM_REQUIRED', message: '忙碌中，确认继续 502' } }, 409),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({
          ok: true,
          agent: makeAgent({ id: 'agent-409-dd', provider: 'codex', sessionId: 'sess-codex-502' }),
        }),
      );

    // 1. Select older session `501` -> trigger 409 -> switching dropdown to `502` MUST invalidate old 409!
    const busyAgent = makeAgent({ id: 'agent-409-dd', provider: 'claude', alive: true, busy: true });
    const first = render(<AgentSwitchProviderModal open agent={busyAgent} onClose={vi.fn()} />);
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-history-select'));
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-501'));
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await screen.findByTestId('switch-provider-busy-confirm');

    // Change dropdown to `502` -> old 409 clears immediately!
    fireEvent.click(screen.getByTestId('switch-provider-history-select'));
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-502'));
    expect(screen.queryByTestId('switch-provider-busy-confirm')).toBeNull();

    // Submit `502` -> fresh 409 -> confirm sends `resumeHistoryId: '502', forceInterrupt: true`.
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await screen.findByTestId('switch-provider-busy-confirm');
    fireEvent.click(screen.getByTestId('switch-provider-force-confirm'));

    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(3);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'codex',
      generateHandoff: true,
      wakeForHandoff: true,
      resumeHistoryId: '501',
    });
    expect(mockAgentsSwitchProvider.mock.calls[2]?.[1]).toEqual({
      targetProvider: 'codex',
      generateHandoff: true,
      wakeForHandoff: true,
      resumeHistoryId: '502',
      forceInterrupt: true,
    });
    first.unmount();

    // 2. Warm cache on `codex` with `[502, 501]`, reopen: cached dropdown renders immediately (zero `检测中…`),
    // submit stays DISABLED while silent refresh is in flight, user selects `501`, then silent refresh revokes `501` while `502` stays:
    // MUST show history-error, render placeholder (`请重新选择历史会话`), keep submit disabled (never silently switch to `502`!),
    // and recover when user explicitly picks `502`!
    codex409Calls = 0;
    mockAgentsSwitchProvider.mockReset();
    mockAgentsSwitchProvider.mockImplementation(async () =>
      jsonResponse({ error: { code: 'AGENT_BUSY_CONFIRM_REQUIRED', message: '忙碌中' } }, 409),
    );
    const warm = render(<AgentSwitchProviderModal open agent={busyAgent} onClose={vi.fn()} />);
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    warm.unmount();

    const reopened = render(<AgentSwitchProviderModal open agent={busyAgent} onClose={vi.fn()} />);
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    // Wait for provider probe microtask; warm history cache renders `502` immediately without `检测中…`,
    // while `submit` stays blocked until `silentRefreshHolder` resolves!
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });
    const reopenedHistorySelect = screen.getByTestId('switch-provider-history-select');
    expect(reopenedHistorySelect.getAttribute('data-value')).toBe('502');
    expect(reopenedHistorySelect.textContent).not.toContain('检测中…');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    // User picks `501` from cached dropdown while silent refresh is still in flight -> submit remains blocked.
    fireEvent.click(reopenedHistorySelect);
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-501'));
    expect(reopenedHistorySelect.getAttribute('data-value')).toBe('501');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    silentRefreshHolder.resolve?.(
      jsonResponse({
        agentId: 'agent-409-dd',
        history: [
          {
            id: '502',
            agentId: 'agent-409-dd',
            nodeId: 'node-mac',
            provider: 'codex',
            sessionId: 'sess-codex-502',
            preview: '最新 Codex 会话',
            hasHandoff: true,
            canResume: true,
            expTokens: 5_000,
            switchReason: 'engine_switch',
            endedAt: '2026-12-13T12:10:00.000Z',
          },
        ],
      }),
    );
    await screen.findByTestId('switch-provider-history-error');
    expect(reopenedHistorySelect.getAttribute('data-value')).toBe('__stale__');
    expect(reopenedHistorySelect.textContent).toContain('请重新选择历史会话');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    // Explicitly choosing `502` from the dropdown clears the revocation error and re-enables submit!
    fireEvent.click(reopenedHistorySelect);
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-502'));
    expect(screen.queryByTestId('switch-provider-history-error')).toBeNull();
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    reopened.unmount();

    // 3. Rapid engine switch: click `codex` (slow history), immediately click `opencode` (fast history `901`),
    // then resolve late `codex` -> MUST be dropped so `opencode` keeps `901`!
    mockAgentsSwitchProvider.mockReset();
    mockAgentsSwitchProvider.mockImplementationOnce(async () =>
      jsonResponse({ ok: true, agent: makeAgent({ id: 'agent-rapid', provider: 'opencode', sessionId: 'sess-oc-901' }) }),
    );
    render(
      <AgentSwitchProviderModal
        open
        agent={makeAgent({ id: 'agent-rapid', provider: 'claude', alive: false, busy: false })}
        onClose={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('switch-provider-option-opencode'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.getByTestId('switch-provider-history-select').getAttribute('data-value')).toBe('901');

    slowCodexHolder.resolve?.(
      jsonResponse({
        agentId: 'agent-rapid',
        history: [
          {
            id: '777',
            agentId: 'agent-rapid',
            nodeId: 'node-mac',
            provider: 'codex',
            sessionId: 'sess-codex-777',
            preview: '迟到的 Codex 响应',
            hasHandoff: true,
            canResume: true,
            expTokens: 1_000,
            switchReason: 'engine_switch',
            endedAt: '2026-12-13T12:00:00.000Z',
          },
        ],
      }),
    );
    await waitFor(() => {
      expect(screen.getByTestId('switch-provider-history-select').getAttribute('data-value')).toBe('901');
    });
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'opencode',
      generateHandoff: true,
      wakeForHandoff: true,
      resumeHistoryId: '901',
    });
  });

  test('switch-history-dropdown: forwards remote nodeId + provider query, supports long scrollable list (>20 entries), and skips session-history when offline', async () => {
    const remoteAgent = makeAgent({
      id: 'agent-win-dd',
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      provider: 'claude',
      alive: true,
      busy: true,
    });

    mockAgentsSessionHistory.mockImplementation(
      async (_agentId: string, _nodeId?: string, params?: { provider?: string }) => {
        if (params?.provider === 'gemini') {
          return jsonResponse({
            agentId: 'agent-win-dd',
            history: Array.from({ length: 24 }, (_, idx) => ({
              id: String(240 - idx),
              agentId: 'agent-win-dd',
              nodeId: 'node-win',
              provider: 'gemini',
              sessionId: `sess-win-gemini-${240 - idx}`,
              preview: `远端长列表主题 #${24 - idx}`,
              hasHandoff: true,
              canResume: true,
              expTokens: 1_000,
              switchReason: 'engine_switch',
              endedAt: new Date(Date.UTC(2026, 11, 13, 12, 0 - idx * 5)).toISOString(),
            })),
          });
        }
        return jsonResponse({ agentId: 'agent-win-dd', history: [] });
      },
    );

    mockAgentsSwitchProvider
      .mockImplementationOnce(async () =>
        jsonResponse({ error: { code: 'AGENT_BUSY_CONFIRM_REQUIRED', message: '远端忙碌' } }, 409),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({
          ok: true,
          agent: { ...remoteAgent, provider: 'gemini', sessionId: 'sess-win-gemini-217' },
        }),
      );

    const onlineRender = render(
      <AgentSwitchProviderModal open agent={remoteAgent} onClose={vi.fn()} />,
    );
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(mockAgentsSessionHistory).toHaveBeenCalledWith('agent-win-dd', 'node-win', { provider: 'agy' });

    fireEvent.click(screen.getByTestId('switch-provider-option-gemini'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(mockAgentsSessionHistory).toHaveBeenCalledWith('agent-win-dd', 'node-win', { provider: 'gemini' });

    // Open long list (24 entries + 新建会话 = 25 options) and select the 24th (oldest) session `217`.
    fireEvent.click(screen.getByTestId('switch-provider-history-select'));
    const longMenu = screen.getByTestId('switch-provider-history-select-menu');
    expect(longMenu.className).toContain('overflow-y-auto');
    expect(within(longMenu).getAllByRole('option')).toHaveLength(25);
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-217'));
    expect(screen.getByTestId('switch-provider-history-select').textContent).toContain('远端长列表主题 #1');

    // Trigger 409 and confirm force retry -> MUST preserve `resumeHistoryId: '217'` and `node-win`.
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await screen.findByTestId('switch-provider-busy-confirm');
    fireEvent.click(screen.getByTestId('switch-provider-force-confirm'));

    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(2);
    });
    expect(mockAgentsSwitchProvider.mock.calls[1]).toEqual([
      'agent-win-dd',
      {
        targetProvider: 'gemini',
        generateHandoff: true,
        wakeForHandoff: true,
        resumeHistoryId: '217',
        forceInterrupt: true,
      },
      'node-win',
    ]);
    onlineRender.unmount();

    // Offline remote node skips sessionHistory completely.
    mockNodesState = [
      { id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', isLocal: false, status: 'offline', platform: 'win32' },
    ];
    mockAgentsSessionHistory.mockClear();
    render(<AgentSwitchProviderModal open agent={remoteAgent} onClose={vi.fn()} />);
    expect(screen.getByTestId('switch-provider-node-offline')).toBeTruthy();
    expect(mockAgentsSessionHistory).not.toHaveBeenCalled();
  });

  test('switch-history-dropdown: blocks silent new-session submit on HTTP 500 / malformed HTTP 200 JSON / non-array history, supports retry recovery & explicit new-session override, and handles 422/non-busy 409 codes', async () => {
    const agent = makeAgent({
      id: 'agent-hist-err-dd',
      nodeId: 'node-mac',
      provider: 'claude',
      alive: false,
      busy: false,
    });

    // 1. Initial session-history fails with HTTP 500 -> blocks submit!
    mockAgentsSessionHistory
      .mockImplementationOnce(async () => jsonResponse({ error: { message: 'db read error' } }, 500))
      .mockImplementationOnce(
        async () => new Response('<html>502 proxy error</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      )
      .mockImplementationOnce(async () => jsonResponse({ ok: true, history: 'not-an-array' }, 200))
      .mockImplementationOnce(async () =>
        jsonResponse({
          agentId: 'agent-hist-err-dd',
          history: [
            {
              id: '42',
              agentId: 'agent-hist-err-dd',
              nodeId: 'node-mac',
              provider: 'agy',
              sessionId: 'sess-agy-42',
              preview: '恢复成功的 AGY 话题',
              hasHandoff: true,
              canResume: true,
              expTokens: 9_000,
              switchReason: 'engine_switch',
              endedAt: '2026-12-13T12:15:00.000Z',
            },
          ],
        }),
      );

    const first = render(<AgentSwitchProviderModal open agent={agent} onClose={vi.fn()} />);
    await screen.findByTestId('switch-provider-history-error');
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.getByTestId('switch-provider-history-error').textContent).toContain('HTTP 500');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    // Retry #1 -> HTTP 200 invalid JSON -> still blocked!
    fireEvent.click(screen.getByTestId('switch-provider-history-retry'));
    await waitFor(() => {
      expect(screen.getByTestId('switch-provider-history-error').textContent).toContain('解析历史会话响应失败');
    });
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    // Retry #2 -> HTTP 200 non-array `history` -> still blocked!
    fireEvent.click(screen.getByTestId('switch-provider-history-retry'));
    await waitFor(() => {
      expect(screen.getByTestId('switch-provider-history-error').textContent).toContain('格式异常');
    });
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    // Explicit `明确新建会话` enables submit; retrying clears error and restores default session `42`!
    fireEvent.click(screen.getByTestId('switch-provider-history-confirm-new'));
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTestId('switch-provider-history-retry'));
    await waitFor(() => {
      expect(screen.queryByTestId('switch-provider-history-error')).toBeNull();
    });
    expect(screen.getByTestId('switch-provider-history-select').getAttribute('data-value')).toBe('42');
    expect(screen.getByTestId('switch-provider-history-select').textContent).toContain('恢复成功的 AGY 话题');

    // 2. Backend 422 AGENT_HANDOFF_SOURCE_UNREADABLE & non-busy 409 AGENT_SESSION_CHANGED -> regular error only, zero busy confirm!
    mockAgentsSwitchProvider
      .mockImplementationOnce(async () =>
        jsonResponse(
          { error: { code: 'AGENT_HANDOFF_SOURCE_UNREADABLE', message: '无法读取刚切出的会话正文，已保留原会话。请恢复原文后重试。' } },
          422,
        ),
      )
      .mockImplementationOnce(async () =>
        jsonResponse({ error: { code: 'AGENT_SESSION_CHANGED', message: '会话已变更，请刷新后重试' } }, 409),
      );

    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    const unreadableErr = await screen.findByTestId('switch-provider-error');
    expect(unreadableErr.textContent).toContain('无法读取刚切出的会话正文');
    expect(screen.queryByTestId('switch-provider-busy-confirm')).toBeNull();
    expect(screen.queryByTestId('switch-provider-resume-failed-hint')).toBeNull();

    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('switch-provider-error').textContent).toContain('会话已变更');
    });
    expect(screen.queryByTestId('switch-provider-busy-confirm')).toBeNull();
    first.unmount();

    // 3. Persistent history error -> explicit `明确新建会话` submits WITHOUT `resumeHistoryId`.
    mockAgentsSessionHistory.mockImplementation(async () => jsonResponse({ error: { message: 'timeout' } }, 503));
    mockAgentsSwitchProvider.mockReset();
    mockAgentsSwitchProvider.mockImplementationOnce(async () =>
      jsonResponse({ ok: true, agent: makeAgent({ id: 'agent-hist-err-dd-2', provider: 'agy', sessionId: null }) }),
    );
    const onClose = vi.fn();
    render(
      <AgentSwitchProviderModal
        open
        agent={makeAgent({ id: 'agent-hist-err-dd-2', provider: 'claude', alive: false, busy: false })}
        onClose={onClose}
      />,
    );
    await screen.findByTestId('switch-provider-history-error');
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('switch-provider-history-confirm-new'));
    fireEvent.click(screen.getByTestId('switch-provider-submit'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'agy',
      generateHandoff: true,
      wakeForHandoff: true,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('switch-history-dropdown review fixes: preserves selected ID & explicit 新建会话 across same-target refresh/retry, blocks submit on empty-cache silent refresh & malformed array items, locks concrete IDs, and places duplicate-topic disambiguators before topic', async () => {
    const longDupTopic = '这是一个非常长的同名中文会话主题用来验证收起态也能区分不同历史记录';
    const makeRow = (
      id: string,
      provider: string,
      sessionId: string,
      preview: string | null,
      endedAt: string,
    ) => ({
      id,
      agentId: 'agent-review-fixes',
      nodeId: 'node-mac',
      provider,
      sessionId,
      preview,
      hasHandoff: true,
      canResume: true,
      expTokens: 4_000,
      switchReason: 'engine_switch',
      endedAt,
    });

    const rowLatest = makeRow('601', 'codex', '01a26f6a-af30-79b0-aa88-1111117467da', longDupTopic, '2026-12-13T12:15:30.000Z');
    const rowSecond = makeRow('602', 'codex', '01a26f6a-af30-79b0-aa88-222222bdae1a', longDupTopic, '2026-12-13T12:15:30.000Z');
    const rowCollision = makeRow('603', 'codex', '01a26f6a-af30-79b0-aa88-9999997467da', longDupTopic, '2026-12-13T12:15:30.000Z');
    const rowNewer = makeRow('604', 'codex', '01a26f6a-af30-79b0-aa88-444444eeeeee', '刚产生的新会话', '2026-12-13T12:20:00.000Z');
    const rowAgy = makeRow('701', 'agy', '01a26f6a-af30-79b0-aa88-777777ffffff', 'AGY 独立会话', '2026-12-13T12:00:00.000Z');

    let codexCalls = 0;
    let emptyCacheSilentHolder: { resolve: ((res: Response) => void) | null } = { resolve: null };
    let opencodeCalls = 0;

    mockAgentsSessionHistory.mockImplementation(
      async (_agentId: string, _nodeId?: string, params?: { provider?: string }) => {
        if (params?.provider === 'agy') {
          return jsonResponse({ agentId: 'agent-review-fixes', history: [rowAgy] });
        }
        if (params?.provider === 'opencode') {
          opencodeCalls += 1;
          if (opencodeCalls === 1) {
            return jsonResponse({ agentId: 'agent-review-fixes', history: [] });
          }
          return new Promise<Response>((resolve) => {
            emptyCacheSilentHolder.resolve = resolve;
          });
        }
        if (params?.provider === 'codex') {
          codexCalls += 1;
          if (codexCalls === 1) {
            // Initial load: duplicate long Chinese topic + same-tag collision.
            return jsonResponse({ agentId: 'agent-review-fixes', history: [rowLatest, rowSecond, rowCollision] });
          }
          if (codexCalls === 2) {
            // Manual refresh #1 (prepends rowNewer while keeping rowSecond) -> MUST preserve rowSecond (`602`)!
            return jsonResponse({ agentId: 'agent-review-fixes', history: [rowNewer, rowLatest, rowSecond] });
          }
          if (codexCalls === 3) {
            // Manual refresh #2 while explicit 新建会话 is selected -> MUST preserve `''`!
            return jsonResponse({ agentId: 'agent-review-fixes', history: [rowNewer, rowLatest, rowSecond] });
          }
          if (codexCalls === 4) {
            // Manual refresh #3 fails with malformed `[null]` -> MUST reject as format error!
            return jsonResponse({ agentId: 'agent-review-fixes', history: [null] });
          }
          if (codexCalls === 5) {
            // Retry #1 fails with malformed `[{}]` -> MUST reject as format error!
            return jsonResponse({ agentId: 'agent-review-fixes', history: [{}] });
          }
          if (codexCalls === 6) {
            // Retry #2 fails with missing `provider` -> MUST reject as format error!
            return jsonResponse({ agentId: 'agent-review-fixes', history: [{ id: '999' }] });
          }
          if (codexCalls === 7) {
            // Retry #3 succeeds with rowSecond still present -> MUST STILL preserve `602`!
            return jsonResponse({ agentId: 'agent-review-fixes', history: [rowNewer, rowLatest, rowSecond] });
          }
          if (codexCalls === 8) {
            // Manual refresh #4 revokes `602` -> MUST show placeholder + historyError & disable submit (never fall back to `604`)!
            return jsonResponse({ agentId: 'agent-review-fixes', history: [rowNewer, rowLatest] });
          }
          // Subsequent silent refresh on locked default `604` prepends nothing -> keeps locked selection.
          return jsonResponse({ agentId: 'agent-review-fixes', history: [rowNewer, rowLatest] });
        }
        return jsonResponse({ agentId: 'agent-review-fixes', history: [] });
      },
    );

    const agent = makeAgent({ id: 'agent-review-fixes', nodeId: 'node-mac', provider: 'claude', alive: false, busy: false });
    const view = render(<AgentSwitchProviderModal open agent={agent} onClose={vi.fn()} />);

    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });

    // 1. Switch to `codex`: verify duplicate long Chinese topic & collision disambiguators appear BEFORE the topic in BOTH collapsed trigger & menu.
    fireEvent.click(screen.getByTestId('switch-provider-option-codex'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    const historyTrigger = screen.getByTestId('switch-provider-history-select');
    expect(historyTrigger.getAttribute('data-value')).toBe('601');
    const collapsed601 = historyTrigger.textContent ?? '';
    expect(collapsed601).toContain('(7467da/#601)');
    expect(collapsed601.indexOf('(7467da/#601)')).toBeGreaterThan(-1);
    expect(collapsed601.indexOf('(7467da/#601)')).toBeLessThan(collapsed601.indexOf('这是一个非常长'));

    fireEvent.click(historyTrigger);
    const menuOpts = within(screen.getByTestId('switch-provider-history-select-menu'))
      .getAllByRole('option')
      .map((el) => el.textContent ?? '');
    expect(menuOpts[1]).toContain('(7467da/#601)');
    expect(menuOpts[2]).toContain('(bdae1a)');
    expect(menuOpts[3]).toContain('(7467da/#603)');
    expect(menuOpts[2]!.indexOf('(bdae1a)')).toBeLessThan(menuOpts[2]!.indexOf('这是一个非常长'));
    expect(menuOpts[3]!.indexOf('(7467da/#603)')).toBeLessThan(menuOpts[3]!.indexOf('这是一个非常长'));

    // Select 2nd item `602` -> collapsed trigger ALSO shows `(bdae1a)` before the long topic.
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-602'));
    expect(historyTrigger.getAttribute('data-value')).toBe('602');
    const collapsed602 = historyTrigger.textContent ?? '';
    expect(collapsed602.indexOf('(bdae1a)')).toBeGreaterThan(-1);
    expect(collapsed602.indexOf('(bdae1a)')).toBeLessThan(collapsed602.indexOf('这是一个非常长'));

    // 2. Click top-right manual refresh (prepends `604`) -> MUST preserve user-selected `602`!
    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('602');

    // 3. Explicitly select `新建会话`, then click manual refresh -> MUST preserve `新建会话` (`''`)!
    fireEvent.click(historyTrigger);
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-'));
    expect(historyTrigger.getAttribute('data-value')).toBe('');
    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('');

    // 4. Re-select `602`, then manual refresh returns `[null]`, retry returns `[{}]`, retry returns `[{ id: '999' }]`:
    // all 3 malformed payloads MUST show format error & disable submit (never treated as empty `[]`)!
    fireEvent.click(historyTrigger);
    fireEvent.click(screen.getByTestId('switch-provider-history-select-option-602'));
    expect(historyTrigger.getAttribute('data-value')).toBe('602');

    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    await screen.findByTestId('switch-provider-history-error');
    expect(screen.getByTestId('switch-provider-history-error').textContent).toContain('格式异常');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('switch-provider-history-retry'));
    await waitFor(() => {
      expect(codexCalls).toBe(5);
      expect(screen.getByTestId('switch-provider-history-error').textContent).toContain('格式异常');
    });
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId('switch-provider-history-retry'));
    await waitFor(() => {
      expect(codexCalls).toBe(6);
      expect(screen.getByTestId('switch-provider-history-error').textContent).toContain('格式异常');
    });
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    // Retry #3 succeeds with `602` still present -> MUST restore & preserve `602`!
    fireEvent.click(screen.getByTestId('switch-provider-history-retry'));
    await waitFor(() => {
      expect(screen.queryByTestId('switch-provider-history-error')).toBeNull();
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('602');

    // 5. Manual refresh #4 revokes `602` while `604` & `601` remain -> MUST show placeholder & block submit (NEVER fall back to `604`)!
    fireEvent.click(screen.getByTestId('switch-provider-refresh-btn'));
    await screen.findByTestId('switch-provider-history-error');
    expect(historyTrigger.getAttribute('data-value')).toBe('__stale__');
    expect(historyTrigger.textContent).toContain('请重新选择历史会话');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    // 6. Switching to a DIFFERENT target engine (`agy`) resets selection to `agy`'s latest (`701`).
    fireEvent.click(screen.getByTestId('switch-provider-option-agy'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('701');

    // 7. Empty-cache silent refresh protection (`opencode`): first open caches `[]`; switching away & back hits empty cache
    // -> renders `新建会话` immediately (no flicker), keeps submit DISABLED while silent refresh is pending,
    // and locks onto newly discovered session `801` when silent refresh resolves!
    fireEvent.click(screen.getByTestId('switch-provider-option-opencode'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('');

    fireEvent.click(screen.getByTestId('switch-provider-option-agy'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(screen.getByTestId('switch-provider-option-opencode'));
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('');
    expect(historyTrigger.textContent).toBe('新建会话');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(true);

    emptyCacheSilentHolder.resolve?.(
      jsonResponse({
        agentId: 'agent-review-fixes',
        history: [makeRow('801', 'opencode', 'sess-oc-801', '磁盘新恢复会话', '2026-12-13T12:25:00.000Z')],
      }),
    );
    await waitFor(() => {
      expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(historyTrigger.getAttribute('data-value')).toBe('801');
    expect(historyTrigger.textContent).toContain('磁盘新恢复会话');
    view.unmount();
  });
});
