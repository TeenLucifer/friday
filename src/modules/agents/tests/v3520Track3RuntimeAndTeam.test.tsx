import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { AgentRecord, AvailableProviderInfo } from '@/modules/agents/types';
import {
  __resetMegaVariantStoreForTests,
  setPreferredShinyVariant,
} from '@/shared/megaVariantStore';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import { clearAvailableProvidersCache, setNodeProviderProbes } from '@/shared/providerProbesStore';

const mockProvidersAvailable = vi.fn();
const mockAgentsSessionHistory = vi.fn();
const mockAgentsSwitchProvider = vi.fn();
const mockAgentsList = vi.fn();
const mockAgentsUpdate = vi.fn();
const mockAuthenticatedFetch = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockOpenKanban = vi.fn();

let mockBusySessionIds = new Set<string>();
let mockAgentsState: AgentRecord[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    user: { id: 'u1', username: 'owner' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    ],
    setActiveNodeId: vi.fn(),
    isLoading: false,
    isNodeOffline: () => false,
    refreshNodes: vi.fn(),
  }),
  isNodeOnline: () => true,
  NodeManagerModal: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockBusySessionIds,
  useBusySessionIdSetOptional: () => mockBusySessionIds,
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    availableRepos: [],
    getNodeSnapshot: () => ({ tasks: [] }),
    setFocusedTask: mockSetFocusedTask,
    workspaceActions: {
      openKanban: mockOpenKanban,
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      channels: [],
      totalUnreadCount: 0,
      startDmChannel: vi.fn(),
      openGroupChat: vi.fn(),
    }),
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
        update: (...args: unknown[]) => mockAgentsUpdate(...args),
        switchProvider: (...args: unknown[]) => mockAgentsSwitchProvider(...args),
        sessionHistory: (...args: unknown[]) => mockAgentsSessionHistory(...args),
      },
    },
  };
});

const {
  __resetAvailableProvidersCacheForTests,
  AgentDetailDrawer,
  AgentRuntimeControlCard,
  AgentsProvider,
  PokedexPanel,
  TeamBoard,
} = await import('@/modules/agents');

const SAMPLE_PROBES: AvailableProviderInfo[] = [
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
    version: '0.177.4',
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
    ],
  },
  {
    provider: 'agy',
    installed: true,
    binaryPath: '/usr/local/bin/agy',
    version: '1.5.30',
    supportsManagedAgent: true,
    defaultModel: 'gemini-4-neon',
    defaultReasoningEffort: null,
    models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
  },
];

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-bulbasaur',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '工程 3 号',
    isCoordinator: false,
    provider: 'claude',
    model: 'claude-opus-4-6',
    reasoningEffort: 'high',
    sessionId: 'sess-current-250a47',
    avatarPokemonId: 3,
    workspaceDir: '/Users/dev/workbench/agents/agent-bulbasaur',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    alive: true,
    busy: false,
    expTokens: 52_000_000,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    projects: [
      {
        projectId: 'proj-v3520',
        projectNodeId: 'local',
        projectTitle: 'Agent 任务管理系统',
        projectStatus: 'in_progress',
        memberRole: 'dev',
        joinedAt: '2026-12-10T00:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  __resetAvailableProvidersCacheForTests();
  __resetMegaVariantStoreForTests();
  clearAvailableProvidersCache();
  mockBusySessionIds = new Set();
  mockAgentsState = [];
  mockProvidersAvailable.mockReset();
  mockAgentsSessionHistory.mockReset();
  mockAgentsSwitchProvider.mockReset();
  mockAgentsList.mockReset();
  mockAgentsUpdate.mockReset();
  mockAuthenticatedFetch.mockReset();
  mockSetFocusedTask.mockReset();
  mockOpenKanban.mockReset();

  mockProvidersAvailable.mockImplementation(async () =>
    jsonResponse({ success: true, data: { providers: SAMPLE_PROBES } }),
  );
  mockAgentsList.mockImplementation(async () => jsonResponse({ agents: mockAgentsState }));
  mockAuthenticatedFetch.mockImplementation(async (url: string) => {
    if (url.includes('/api/agents/templates')) return jsonResponse({ globalTemplate: null });
    if (url.includes('/files/')) return jsonResponse({ content: '' });
    return jsonResponse({ agent: mockAgentsState[0] ?? makeAgent() });
  });
});

afterEach(() => {
  cleanup();
});

describe('v3.5.20 Track 3: AgentRuntimeControlCard all-engine history, linked preview & mandatory confirm', () => {
  test('opens searchable all-engine history directly while idle, shows current 使用中 ✓ & 已失效 🔒, links Row 1 engine on pick, and supports cross-engine, same-engine history, and same-engine new session confirm/cancel', async () => {
    mockAgentsSessionHistory.mockImplementation(async () =>
      jsonResponse({
        history: [
          {
            id: 'hist-codex-1',
            agentId: 'agent-bulbasaur',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-aa11bb',
            preview: '排查 Codex 串号隔离',
            canResume: true,
            endedAt: '2026-12-19T12:10:00.000Z',
          },
          {
            id: 'hist-claude-old',
            agentId: 'agent-bulbasaur',
            nodeId: 'local',
            provider: 'claude',
            sessionId: 'sess-claude-cc22dd',
            preview: '重构工作台导航体验',
            canResume: true,
            endedAt: '2026-12-18T18:30:00.000Z',
          },
          {
            id: 'hist-expired-1',
            agentId: 'agent-bulbasaur',
            nodeId: 'local',
            provider: 'agy',
            sessionId: 'sess-agy-dead99',
            preview: '已删除的旧会话',
            canResume: false,
            unavailableReason: '底层会话文件已不存在',
            endedAt: '2026-12-15T09:00:00.000Z',
          },
        ],
      }),
    );

    mockAgentsSwitchProvider.mockImplementation(async (_id: string, payload: Record<string, unknown>) =>
      jsonResponse({
        ok: true,
        agent: makeAgent({
          provider: String(payload.targetProvider),
          sessionId: payload.createNewSession ? 'sess-brand-new' : 'sess-resumed-1',
        }),
      }),
    );

    const onSwitched = vi.fn();
    const { rerender } = render(
      <AgentRuntimeControlCard
        agent={makeAgent()}
        availableProviders={SAMPLE_PROBES}
        liveStatus="idle"
        onSwitched={onSwitched}
      />,
    );

    // Visual hygiene: solid card without gradient border, duplicate MEGA badge, or flex-1 100px gap on model wrapper.
    const card = screen.getByTestId('agent-drawer-runtime-control-card');
    expect(card.className).not.toContain('bg-gradient');
    expect(screen.queryByTestId('agent-drawer-mega-badge')).toBeNull();
    expect(screen.getByTestId('agent-drawer-runtime-model').parentElement?.className).not.toContain('flex-1');

    // Row 1 shows current session on left and always-clickable `历史会话` + `+ 新建会话` buttons on right.
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('当前会话 250a47');
    const historyBtn = screen.getByTestId('agent-drawer-runtime-history') as HTMLButtonElement;
    expect(historyBtn.disabled).toBe(false);
    expect(historyBtn.textContent).toContain('历史会话');
    expect(screen.getByTestId('agent-drawer-runtime-new-session-btn').textContent).toContain('新建会话');

    // Open all-engine history popover (must omit provider filter so backend returns all engines; duplicate new-session footer removed).
    fireEvent.click(historyBtn);
    await waitFor(() => {
      expect(mockAgentsSessionHistory).toHaveBeenCalledWith('agent-bulbasaur', undefined);
    });

    const menu = await screen.findByTestId('agent-drawer-runtime-history-menu');
    expect(menu.getAttribute('data-escape-layer')).toBe('friday-select');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-current').textContent).toContain('使用中');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-codex-1').textContent).toContain('排查 Codex 串号隔离');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-claude-old').textContent).toContain('重构工作台导航体验');
    const invalidRow = within(menu).getByTestId('agent-drawer-runtime-history-invalid-hist-expired-1');
    expect(invalidRow.textContent).toContain('已失效');
    expect(invalidRow.textContent).toContain('底层会话文件已不存在');
    expect(within(menu).queryByTestId('agent-drawer-runtime-history-new-session')).toBeNull();

    // Search filters by preview / session ID / engine.
    const searchInput = within(menu).getByTestId('agent-drawer-runtime-history-search');
    fireEvent.change(searchInput, { target: { value: 'aa11bb' } });
    expect(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-codex-1')).toBeTruthy();
    expect(within(menu).queryByTestId('agent-drawer-runtime-history-option-hist-claude-old')).toBeNull();

    // Pick cross-engine Codex history -> auto-links engine to Codex + default model/effort, opens Confirm Strip without mutating yet.
    fireEvent.click(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-codex-1'));
    expect(screen.queryByTestId('agent-drawer-runtime-history-menu')).toBeNull();
    expect(card.getAttribute('data-switch-pending')).toBe('true');
    expect(screen.getByTestId('agent-drawer-runtime-engine').getAttribute('data-value')).toBe('codex');
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-6.3-astra');
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('待切换 aa11bb');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toContain('排查 Codex 串号隔离');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-current').textContent).toContain('仍在使用 Claude Code · 250a47');
    expect(mockAgentsSwitchProvider).not.toHaveBeenCalled();

    // Clicking Cancel reverts cleanly with zero side effects.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-cancel'));
    expect(card.getAttribute('data-switch-pending')).toBe('false');
    expect(screen.getByTestId('agent-drawer-runtime-engine').getAttribute('data-value')).toBe('claude');
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('当前会话 250a47');
    expect(mockAgentsSwitchProvider).not.toHaveBeenCalled();

    // Re-open history -> pick same-engine Claude history -> Confirm sends resumeHistoryId with targetProvider='claude'
    // and omits cross-engine generateHandoff/wakeForHandoff.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu2 = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu2).getByTestId('agent-drawer-runtime-history-option-hist-claude-old'));
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('待切换 cc22dd');
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'claude',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
      resumeHistoryId: 'hist-claude-old',
    });

    // Click Row 1 `+ 新建会话` -> enters new-session draft mode (`新建会话` + `仍在使用 250a47` + `原会话保留在历史里` + `新建并切换`)
    // -> Confirm sends createNewSession: true without cross-engine handoff.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-new-session-btn'));
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('新建会话');
    expect(screen.getByTestId('agent-drawer-runtime-new-session-current').textContent).toBe('仍在使用 250a47');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toContain('原会话保留在历史里');
    expect(screen.getByTestId('agent-drawer-runtime-switch-confirm').textContent).toBe('新建并切换');
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(2);
    });
    expect(mockAgentsSwitchProvider.mock.calls[1]?.[1]).toEqual({
      targetProvider: 'claude',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
      createNewSession: true,
    });

    // Busy lock uses solid card surface (NO opacity-75 bleed-through) and displays clear copy `本轮结束后可切换`.
    rerender(
      <AgentRuntimeControlCard
        agent={makeAgent()}
        availableProviders={SAMPLE_PROBES}
        liveStatus="busy"
        onSwitched={onSwitched}
      />,
    );
    const innerCard = card.firstElementChild as HTMLElement;
    expect(innerCard.className).not.toContain('opacity-75');
    expect(screen.getByTestId('agent-drawer-runtime-lock-hint').textContent).toBe('本轮结束后可切换');
  });

  test('fail-closes missing canResume/sessionId as 已失效, preserves target-engine expired/account_scoped rows after Row 1 switch, and hides dangling empty model select when probe has no models', async () => {
    mockAgentsSessionHistory.mockImplementation(async (_id: string, _node?: string, opts?: { provider?: string }) => {
      if (opts?.provider === 'codex') {
        // Real backend `?provider=codex` returns only resumable candidates (empty when all codex rows are account_scoped).
        return jsonResponse({ history: [] });
      }
      return jsonResponse({
        history: [
          {
            id: 'hist-undef-resume',
            agentId: 'agent-bulbasaur',
            nodeId: 'local',
            provider: 'agy',
            sessionId: 'sess-agy-undef1',
            preview: '旧字段缺少 canResume',
            // canResume omitted -> MUST fail-closed as 已失效!
            endedAt: '2026-12-18T10:00:00.000Z',
          },
          {
            id: 'hist-empty-sid',
            agentId: 'agent-bulbasaur',
            nodeId: 'local',
            provider: 'agy',
            sessionId: '',
            preview: '空 sessionId 记录',
            canResume: true,
            endedAt: '2026-12-18T09:00:00.000Z',
          },
          {
            id: 'hist-codex-scoped',
            agentId: 'agent-bulbasaur',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-acctb',
            preview: '另一账号的 Codex 会话',
            canResume: false,
            unavailableReason: '该会话归属其他账号（account_scoped），无法跨账号续接',
            endedAt: '2026-12-17T08:00:00.000Z',
          },
        ],
      });
    });

    const probesWithoutClaudeModels: typeof SAMPLE_PROBES = [
      {
        provider: 'claude',
        installed: true,
        binaryPath: '/usr/local/bin/claude',
        version: '2.1.100',
        supportsManagedAgent: true,
        defaultModel: null,
        defaultReasoningEffort: null,
        models: [],
      },
      SAMPLE_PROBES[1]!,
      SAMPLE_PROBES[2]!,
    ];

    render(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'claude', model: null, reasoningEffort: null })}
        availableProviders={probesWithoutClaudeModels}
        liveStatus="idle"
      />,
    );

    // Visual detail: probe finished with no models and no configured model -> hide dangling `· — ▾` model control.
    expect(screen.queryByTestId('agent-drawer-runtime-model')).toBeNull();
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();

    // Fail-closed check: opening history treats omitted `canResume` and empty `sessionId` as disabled `已失效`.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const allMenu = await screen.findByTestId('agent-drawer-runtime-history-menu');
    expect(within(allMenu).getByTestId('agent-drawer-runtime-history-invalid-hist-undef-resume').textContent).toContain('已失效');
    expect(within(allMenu).getByTestId('agent-drawer-runtime-history-invalid-hist-empty-sid').textContent).toContain('已失效');
    expect(within(allMenu).queryByTestId('agent-drawer-runtime-history-option-hist-undef-resume')).toBeNull();
    expect(within(allMenu).queryByTestId('agent-drawer-runtime-history-option-hist-empty-sid')).toBeNull();
    fireEvent.click(within(allMenu).getByTestId('agent-drawer-runtime-history-invalid-hist-undef-resume'));
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-switch-pending')).toBe('false');

    // Close popover, then switch Row 1 engine to Codex first, then open `历史会话 ▾`.
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));
    await waitFor(() => {
      expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('待切换 · 新建会话');
    });

    // Opening history popover while Row 1 is on Codex MUST still display the account_scoped `已失效` entry & reason!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const codexMenu = await screen.findByTestId('agent-drawer-runtime-history-menu');
    const scopedRow = await within(codexMenu).findByTestId('agent-drawer-runtime-history-invalid-hist-codex-scoped');
    expect(scopedRow.textContent).toContain('已失效');
    expect(scopedRow.textContent).toContain('account_scoped');
    expect(within(codexMenu).queryByTestId('agent-drawer-runtime-history-option-hist-codex-scoped')).toBeNull();
  });
});

describe('v3.5.20 Track 3: TeamBoard UX-16/17, NAV-03/04, AgentDetailDrawer 1040px, Pokedex & Quota polish', () => {
  test('TeamBoard keeps card order stable on busy/idle flips (UX-17), searches Easter-egg aliases (UX-16), polishes card geometry/LV/shiny, and dispatches project open on NAV-03/04', async () => {
    const coordinator = makeAgent({
      id: 'agent-coord',
      name: '阿尔宙斯',
      isCoordinator: true,
      avatarPokemonId: 493,
      sessionId: 'sess-coord',
      busy: false,
    });
    const kyogre = makeAgent({
      id: 'agent-kyogre',
      name: '盖欧卡',
      isCoordinator: false,
      avatarPokemonId: 382,
      sessionId: 'sess-kyogre',
      busy: false,
    });
    const rayquaza = makeAgent({
      id: 'agent-rayquaza',
      name: '裂空座',
      isCoordinator: false,
      avatarPokemonId: 384,
      sessionId: 'sess-rayquaza',
      busy: false,
    });
    mockAgentsState = [rayquaza, kyogre, coordinator];
    setNodeProviderProbes('local', SAMPLE_PROBES);
    setPreferredShinyVariant('local', 'agent-rayquaza', 'shiny');

    const { rerender } = render(
      <AgentsProvider>
        <TeamBoard embedded externalSearchQuery="" />
      </AgentsProvider>,
    );

    const readCardOrder = () =>
      Array.from(document.querySelectorAll('[data-testid^="team-agent-card-"]')).map((el) =>
        el.getAttribute('data-testid'),
      );

    await waitFor(() => {
      expect(readCardOrder()).toHaveLength(3);
    });
    const initialOrder = readCardOrder();
    expect(initialOrder[0]).toBe('team-agent-card-agent-coord');

    // UX-17: Flipping the last card to busy must NOT reorder the cards!
    mockBusySessionIds = new Set(['sess-rayquaza']);
    rerender(
      <AgentsProvider>
        <TeamBoard embedded externalSearchQuery="" />
      </AgentsProvider>,
    );
    expect(readCardOrder()).toEqual(initialOrder);
    expect(screen.getByTestId('team-card-status-text-agent-rayquaza').textContent).toBe('工作中');

    // Visual polish: clipped GBA surface layer + LV inline on bottom row with EXP bar + --gba-warm light shiny pill.
    expect(screen.getByTestId('team-card-surface-agent-rayquaza').className).toContain('friday-gba-card');
    expect(screen.getByTestId('team-card-mega-agent-rayquaza').className).toContain('bg-[var(--gba-warm)]');
    const expRow = screen.getByTestId('team-card-exp-bar-agent-rayquaza').parentElement;
    expect(expRow?.contains(screen.getByTestId('team-card-level-agent-rayquaza'))).toBe(true);

    // UX-16: Searching Easter-egg title `胖头鱼` matches Kyogre (#382).
    rerender(
      <AgentsProvider>
        <TeamBoard embedded externalSearchQuery="胖头鱼" />
      </AgentsProvider>,
    );
    expect(readCardOrder()).toEqual(['team-agent-card-agent-kyogre']);

    // NAV-03: Clicking a project name on a TeamBoard card dispatches friday:open-workbench-detail { kind: 'project' }.
    const navEvents: unknown[] = [];
    const onNav = (event: Event) => navEvents.push((event as CustomEvent).detail);
    window.addEventListener('friday:open-workbench-detail', onNav);
    try {
      fireEvent.click(screen.getByTestId('team-card-project-agent-kyogre-proj-v3520'));
      expect(mockSetFocusedTask).toHaveBeenCalledWith('proj-v3520', 'local');
      expect(mockOpenKanban).toHaveBeenCalled();
      expect(navEvents).toEqual([
        { kind: 'project', id: 'proj-v3520', nodeId: 'local' },
      ]);
    } finally {
      window.removeEventListener('friday:open-workbench-detail', onNav);
    }
  });

  test('AgentDetailDrawer uses narrowed max-w-[1040px] container and fixed ← 人员列表 back button', async () => {
    const agent = makeAgent({ isCoordinator: true });
    mockAgentsState = [agent];
    const onClose = vi.fn();

    render(
      <AgentsProvider>
        <AgentDetailDrawer
          agent={agent}
          open
          onClose={onClose}
          onOpenTerminal={vi.fn()}
          onOpenWorkspace={vi.fn()}
        />
      </AgentsProvider>,
    );

    const drawer = screen.getByTestId('agent-detail-drawer');
    expect(drawer.innerHTML).toContain('max-w-[1040px]');
    expect(drawer.innerHTML).not.toContain('max-w-[1240px]');
    expect(screen.getByTestId('agent-detail-back-btn').textContent).toContain('人员列表');
    expect(screen.getByTestId('agent-drawer-coordinator-badge').className).toContain('dark:text-[var(--gba-blue)]');

    fireEvent.click(screen.getByTestId('agent-detail-back-btn'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('PokedexPanel uses neutral 通常 button, --gba-warm light shiny toggle, and two-layer detail header', async () => {
    render(<PokedexPanel />);
    const shinyToggle = screen.getByTestId('pokedex-grid-shiny-toggle');
    fireEvent.click(shinyToggle);
    expect(shinyToggle.className).toContain('bg-[var(--gba-warm)]');

    fireEvent.click(screen.getByTestId('pokedex-entry-6'));
    const detail = screen.getByTestId('pokedex-detail-panel');
    expect(within(detail).getByTestId('pokedex-detail-header-identity')).toBeTruthy();
    expect(within(detail).getByTestId('pokedex-detail-header-meta')).toBeTruthy();

    fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-normal'));
    const normalBtn = within(detail).getByTestId('pokedex-shiny-option-normal');
    expect(normalBtn.className).not.toContain('bg-emerald-600');
    expect(normalBtn.className).toContain('bg-zinc-800');
  });
});
