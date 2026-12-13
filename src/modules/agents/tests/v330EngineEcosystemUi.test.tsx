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

    // 2. Second open on `node-mac` hits cache -> engines, model dropdown & submit are IMMEDIATELY enabled (zero `检测中…`),
    // while background silent refresh is still pending!
    const second = render(<AgentSwitchProviderModal open agent={agentMac} onClose={vi.fn()} />);
    expect(macCallCount).toBe(2);
    expect(screen.getByTestId('switch-provider-option-claude').getAttribute('aria-pressed')).toBe('true');
    expect((screen.getByTestId('switch-provider-model-select') as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('switch-provider-model-select').textContent).not.toContain('检测中…');
    expect((screen.getByTestId('switch-provider-submit') as HTMLButtonElement).disabled).toBe(false);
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
});
