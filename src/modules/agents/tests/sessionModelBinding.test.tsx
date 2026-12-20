import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  normalizeSessionHistoryList,
  type AgentRecord,
  type AvailableProviderInfo,
} from '@/modules/agents/types';
import {
  formatHistoryModelSummary,
  matchesHistoryEntrySearch,
  parseSessionHistoryForSwitch,
} from '@/modules/agents/utils/sessionHistoryHelpers';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import { clearAvailableProvidersCache } from '@/shared/providerProbesStore';

const mockProvidersAvailable = vi.fn();
const mockAgentsSessionHistory = vi.fn();
const mockAgentsSwitchProvider = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const proxiedApi = createApi(vi.fn());
  const proxiedAgents = proxiedApi.agents as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...proxiedApi,
      providers: {
        available: (...args: unknown[]) => mockProvidersAvailable(...args),
      },
      agents: {
        ...proxiedAgents,
        switchProvider: (...args: unknown[]) => mockAgentsSwitchProvider(...args),
        sessionHistory: (...args: unknown[]) => mockAgentsSessionHistory(...args),
      },
    },
  };
});

const {
  __resetAvailableProvidersCacheForTests,
  AgentRuntimeControlCard,
} = await import('@/modules/agents');

const PROBES: AvailableProviderInfo[] = [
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
      {
        id: 'claude-sonnet-4-6',
        label: 'Claude Sonnet 4.6',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
      },
      {
        id: 'claude-haiku-4-5',
        label: 'Claude Haiku 4.5',
      },
    ],
  },
  {
    provider: 'codex',
    installed: true,
    binaryPath: '/usr/local/bin/codex',
    version: '0.179.0',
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
      {
        id: 'gpt-5-mini',
        label: 'GPT-5 Mini',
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
    id: 'agent-charizard',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '工程 2 号',
    isCoordinator: false,
    provider: 'codex',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    sessionId: 'sess-live-42f178',
    avatarPokemonId: 6,
    workspaceDir: '/Users/dev/workbench/agents/agent-charizard',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    alive: true,
    busy: false,
    expTokens: 12_000_000,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  __resetAvailableProvidersCacheForTests();
  clearAvailableProvidersCache();
  mockProvidersAvailable.mockReset();
  mockAgentsSessionHistory.mockReset();
  mockAgentsSwitchProvider.mockReset();

  mockProvidersAvailable.mockImplementation(async () =>
    jsonResponse({ success: true, data: { providers: PROBES } }),
  );
  mockAgentsSwitchProvider.mockImplementation(async (_id: string, payload: Record<string, unknown>) =>
    jsonResponse({
      ok: true,
      agent: makeAgent({
        provider: String(payload.targetProvider),
        model: (payload.model as string | null | undefined) ?? null,
        reasoningEffort: (payload.reasoningEffort as string | null | undefined) ?? null,
        sessionId: payload.createNewSession ? 'sess-new-999999' : 'sess-resumed-888888',
      }),
    }),
  );
});

afterEach(() => {
  cleanup();
});

describe('session-model-binding: types & search helpers', () => {
  test('normalizeSessionHistoryList parses camelCase and snake_case model/reasoningEffort and keeps legacy nulls intact', () => {
    const entries = normalizeSessionHistoryList({
      history: [
        {
          id: 'h-camel',
          agentId: 'a1',
          provider: 'codex',
          sessionId: 's1',
          model: ' gpt-5.4 ',
          reasoningEffort: ' xhigh ',
          canResume: true,
          endedAt: '2026-12-20T01:00:00.000Z',
        },
        {
          id: 'h-snake',
          agentId: 'a1',
          provider: 'claude',
          sessionId: 's2',
          model: 'claude-sonnet-4-6',
          reasoning_effort: 'medium',
          canResume: true,
          endedAt: '2026-12-19T12:00:00.000Z',
        },
        {
          id: 'h-legacy',
          agentId: 'a1',
          provider: 'codex',
          sessionId: 's3',
          model: null,
          reasoningEffort: null,
          canResume: true,
          endedAt: '2026-12-18T12:00:00.000Z',
        },
        {
          id: 'h-blank',
          agentId: 'a1',
          provider: 'agy',
          sessionId: 's4',
          model: '   ',
          reasoning_effort: '',
          canResume: true,
          endedAt: '2026-12-17T12:00:00.000Z',
        },
      ],
    });

    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ id: 'h-camel', model: 'gpt-5.4', reasoningEffort: 'xhigh' });
    expect(entries[1]).toMatchObject({ id: 'h-snake', model: 'claude-sonnet-4-6', reasoningEffort: 'medium' });
    expect(entries[2]).toMatchObject({ id: 'h-legacy', model: null, reasoningEffort: null });
    expect(entries[3]).toMatchObject({ id: 'h-blank', model: null, reasoningEffort: null });

    const parsed = parseSessionHistoryForSwitch({
      history: [{ id: 'h-s', provider: 'codex', sessionId: 's1', model: 'gpt-5.4', reasoning_effort: 'low', canResume: true, endedAt: '' }],
    });
    expect(parsed?.[0]).toMatchObject({ model: 'gpt-5.4', reasoningEffort: 'low' });
  });

  test('formatHistoryModelSummary and matchesHistoryEntrySearch handle model & reasoningEffort keywords', () => {
    expect(formatHistoryModelSummary('gpt-5.4', 'high')).toBe('gpt-5.4 · high');
    expect(formatHistoryModelSummary('gemini-4-neon', null)).toBe('gemini-4-neon');
    expect(formatHistoryModelSummary(null, null)).toBe('');

    const entry = {
      id: 'h-1',
      provider: 'codex',
      sessionId: 'sess-abcdef',
      preview: '日常重构',
      model: 'gpt-5.4',
      reasoningEffort: 'xhigh',
      unavailableReason: null,
    };
    expect(matchesHistoryEntrySearch(entry, 'gpt-5.4')).toBe(true);
    expect(matchesHistoryEntrySearch(entry, 'xhigh')).toBe(true);
    expect(matchesHistoryEntrySearch(entry, 'gpt-5.4 xhigh')).toBe(true);
    expect(matchesHistoryEntrySearch(entry, 'claude-opus')).toBe(false);
  });
});

describe('session-model-binding: AgentRuntimeControlCard layout, backfill, search & guards', () => {
  test('places model and reasoning effort inside runtime-row-history (indented session sub-row) and keeps runtime-row-primary engine + refresh only', () => {
    const { rerender } = render(
      <AgentRuntimeControlCard
        agent={makeAgent()}
        availableProviders={PROBES}
        liveStatus="idle"
      />,
    );

    const rowPrimary = screen.getByTestId('agent-drawer-runtime-row-primary');
    const rowHistory = screen.getByTestId('agent-drawer-runtime-row-history');
    const sessionModelRow = screen.getByTestId('agent-drawer-runtime-session-model-row');

    // Row 1 holds Engine + Refresh only; Model & Effort MUST NOT live inside Row 1.
    expect(within(rowPrimary).getByTestId('agent-drawer-runtime-engine')).toBeTruthy();
    expect(within(rowPrimary).getByTestId('agent-drawer-runtime-refresh-btn')).toBeTruthy();
    expect(within(rowPrimary).queryByTestId('agent-drawer-runtime-model')).toBeNull();
    expect(within(rowPrimary).queryByTestId('agent-drawer-runtime-effort')).toBeNull();
    expect(within(rowPrimary).queryByTestId('agent-drawer-runtime-session-model-row')).toBeNull();

    // Row 2 holds session readout + history button on top, and indented flex-wrap model/effort sub-row below.
    expect(within(rowHistory).getByTestId('agent-drawer-runtime-session-label').textContent).toBe('当前会话 · 42f178');
    expect(within(rowHistory).getByTestId('agent-drawer-runtime-history')).toBeTruthy();
    expect(rowHistory.contains(sessionModelRow)).toBe(true);
    expect(sessionModelRow.className).toContain('pl-5');
    expect(sessionModelRow.className).toContain('flex-wrap');
    expect(within(sessionModelRow).getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-6.3-astra');
    expect(within(sessionModelRow).getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    // When active engine has no models and no configured model, the indented model sub-row is not rendered.
    const emptyModelProbes: AvailableProviderInfo[] = [
      {
        provider: 'codex',
        installed: true,
        binaryPath: '/usr/local/bin/codex',
        version: '0.179.0',
        supportsManagedAgent: true,
        defaultModel: null,
        defaultReasoningEffort: null,
        models: [],
      },
    ];
    rerender(
      <AgentRuntimeControlCard
        agent={makeAgent({ model: null, reasoningEffort: null })}
        availableProviders={emptyModelProbes}
        liveStatus="idle"
      />,
    );
    expect(screen.queryByTestId('agent-drawer-runtime-session-model-row')).toBeNull();
  });

  test('displays model · reasoningEffort in history popover, searches by model/effort, backfills on history pick, preserves unprobed models, and resets to engine default on new session', async () => {
    mockAgentsSessionHistory.mockImplementation(async () =>
      jsonResponse({
        history: [
          {
            id: 'hist-codex-54',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-111111',
            preview: '低强度快速排查',
            model: 'gpt-5.4',
            reasoningEffort: 'low',
            canResume: true,
            endedAt: '2026-12-20T01:00:00.000Z',
          },
          {
            id: 'hist-claude-custom',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'claude',
            sessionId: 'sess-claude-222222',
            preview: '旧版自定义模型归档',
            model: 'claude-3-7-sonnet-archived',
            reasoning_effort: 'max',
            canResume: true,
            endedAt: '2026-12-19T22:00:00.000Z',
          },
          {
            id: 'hist-codex-mini',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-333333',
            preview: '无推理强度轻量会话',
            model: 'gpt-5-mini',
            reasoningEffort: null,
            canResume: true,
            endedAt: '2026-12-19T20:00:00.000Z',
          },
          {
            id: 'hist-expired-model',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-dead00',
            preview: '已失效记录',
            model: 'gpt-5.4',
            reasoningEffort: 'xhigh',
            canResume: false,
            unavailableReason: '底层文件已移除',
            endedAt: '2026-12-18T10:00:00.000Z',
          },
        ],
      }),
    );

    render(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high' })}
        availableProviders={PROBES}
        liveStatus="idle"
      />,
    );

    // 1. Open popover -> current row + history rows (including expired) display model · reasoningEffort.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu = await screen.findByTestId('agent-drawer-runtime-history-menu');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-current-model').textContent).toBe('gpt-6.3-astra · high');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-model-hist-codex-54').textContent).toBe('gpt-5.4 · low');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-model-hist-claude-custom').textContent).toBe('claude-3-7-sonnet-archived · max');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-model-hist-codex-mini').textContent).toBe('gpt-5-mini');
    expect(within(menu).getByTestId('agent-drawer-runtime-history-model-hist-expired-model').textContent).toBe('gpt-5.4 · xhigh');

    // 2. Search by model + effort filters precisely.
    const searchInput = within(menu).getByTestId('agent-drawer-runtime-history-search');
    fireEvent.change(searchInput, { target: { value: 'gpt-5.4 low' } });
    expect(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-codex-54')).toBeTruthy();
    expect(within(menu).queryByTestId('agent-drawer-runtime-history-option-hist-claude-custom')).toBeNull();
    expect(within(menu).queryByTestId('agent-drawer-runtime-history-option-hist-codex-mini')).toBeNull();

    // 3. Pick same-engine history `hist-codex-54` -> backfills gpt-5.4 · low & submits them on confirm.
    fireEvent.click(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-codex-54'));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-5.4');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('low');

    // 4. Before confirming, pick `+ 用 Codex 新建会话` -> MUST reset back to Codex default (gpt-6.3-astra · high), not leak gpt-5.4 · low!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu2 = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu2).getByTestId('agent-drawer-runtime-history-new-session'));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-6.3-astra');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    // 5. Pick cross-engine history with an unprobed archived model (`claude-3-7-sonnet-archived` + `max`) -> kept visible & forwarded on confirm!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu3 = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu3).getByTestId('agent-drawer-runtime-history-option-hist-claude-custom'));
    expect(screen.getByTestId('agent-drawer-runtime-engine').getAttribute('data-value')).toBe('claude');
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('claude-3-7-sonnet-archived');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('max');

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'claude',
      model: 'claude-3-7-sonnet-archived',
      reasoningEffort: 'max',
      generateHandoff: true,
      wakeForHandoff: true,
      resumeHistoryId: 'hist-claude-custom',
    });

    // 6. Pick same-engine history whose model (`gpt-5-mini`) has NO reasoning efforts -> effort hides and confirm sends explicit `reasoningEffort: null`!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu4 = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu4).getByTestId('agent-drawer-runtime-history-option-hist-codex-mini'));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-5-mini');
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(2);
    });
    expect(mockAgentsSwitchProvider.mock.calls[1]?.[1]).toEqual({
      targetProvider: 'codex',
      model: 'gpt-5-mini',
      reasoningEffort: null,
      resumeHistoryId: 'hist-codex-mini',
    });
  });

  test('auto-backfills remembered model/effort when engine switch locks latest history, but NEVER overwrites user manual draft edits', async () => {
    let resolveHistory!: (res: Response) => void;
    mockAgentsSessionHistory.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveHistory = resolve;
        }),
    );

    const { rerender } = render(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'claude', model: 'claude-opus-4-6', reasoningEffort: 'high' })}
        availableProviders={PROBES}
        liveStatus="idle"
      />,
    );

    // Case A: Switch Claude -> Codex without touching model/effort -> async history auto-backfills gpt-5.4 · low.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-6.3-astra');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    resolveHistory(
      jsonResponse({
        history: [
          {
            id: 'hist-codex-auto',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-auto99',
            preview: '上次 Codex 会话',
            model: 'gpt-5.4',
            reasoningEffort: 'low',
            canResume: true,
            endedAt: '2026-12-20T02:00:00.000Z',
          },
        ],
      }),
    );

    await waitFor(() => {
      expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-5.4');
      expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('low');
    });

    // Cancel & reset cache for Case B: User manually edits Model BEFORE async history finishes.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-cancel'));
    __resetAvailableProvidersCacheForTests();
    let resolveHistoryB!: (res: Response) => void;
    mockAgentsSessionHistory.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveHistoryB = resolve;
        }),
    );

    rerender(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'claude', model: 'claude-opus-4-6', reasoningEffort: 'high' })}
        availableProviders={PROBES}
        liveStatus="idle"
      />,
    );

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));

    // User immediately changes model to GPT-5 Mini (no effort) while history is still loading!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-model'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-model-menu')).getByText('GPT-5 Mini'));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-5-mini');
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();

    // Now history resolves with gpt-5.4 · low -> MUST NOT clobber user's manual gpt-5-mini choice!
    resolveHistoryB(
      jsonResponse({
        history: [
          {
            id: 'hist-codex-auto-2',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-auto88',
            preview: '上次 Codex 会话',
            model: 'gpt-5.4',
            reasoningEffort: 'low',
            canResume: true,
            endedAt: '2026-12-20T02:30:00.000Z',
          },
        ],
      }),
    );

    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-5-mini');
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();

    // Confirm sends user's manual model + explicit reasoningEffort: null alongside auto-locked resumeHistoryId!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'codex',
      model: 'gpt-5-mini',
      reasoningEffort: null,
      generateHandoff: true,
      wakeForHandoff: true,
      resumeHistoryId: 'hist-codex-auto-2',
    });
  });

  test('smoothly falls back on legacy null history rows and keeps Quota API lock authoritative over stored history model', async () => {
    const apiLockedProbes: AvailableProviderInfo[] = [
      PROBES[0]!,
      {
        ...PROBES[1]!,
        quotaAccountKind: 'api',
        quotaLockedModel: 'deepseek-r1-api',
      },
      PROBES[2]!,
    ];

    mockAgentsSessionHistory.mockImplementation(async () =>
      jsonResponse({
        history: [
          {
            id: 'hist-claude-legacy',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'claude',
            sessionId: 'sess-claude-leg01',
            preview: '老版本无模型记录',
            model: null,
            reasoningEffort: null,
            canResume: true,
            endedAt: '2026-12-15T00:00:00.000Z',
          },
          {
            id: 'hist-codex-locked',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-codex-lock1',
            preview: '曾用官方 gpt-5.4 的会话',
            model: 'gpt-5.4',
            reasoningEffort: 'xhigh',
            canResume: true,
            endedAt: '2026-12-19T15:00:00.000Z',
          },
        ],
      }),
    );

    render(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'claude', model: 'claude-sonnet-4-6', reasoningEffort: 'low' })}
        availableProviders={apiLockedProbes}
        liveStatus="idle"
      />,
    );

    // 1. Pick legacy Claude entry (model: null, reasoningEffort: null) -> falls back to Claude engine default (claude-opus-4-6 · high).
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-claude-legacy'));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('claude-opus-4-6');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    // 2. Pick Codex history (stored gpt-5.4 · xhigh) while Codex is API-locked -> API lock wins!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu2 = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu2).getByTestId('agent-drawer-runtime-history-option-hist-codex-locked'));
    expect(screen.getByTestId('agent-drawer-runtime-control-card').getAttribute('data-quota-api-locked')).toBe('true');
    const lockedModelBtn = screen.getByTestId('agent-drawer-runtime-model') as HTMLButtonElement;
    expect(lockedModelBtn.getAttribute('data-value')).toBe('deepseek-r1-api');
    expect(lockedModelBtn.disabled).toBe(true);
    expect(screen.queryByTestId('agent-drawer-runtime-effort')).toBeNull();
    expect(screen.getByTestId('agent-drawer-runtime-quota-lock').textContent).toContain('deepseek-r1-api');

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'codex',
      model: 'deepseek-r1-api',
      reasoningEffort: null,
      generateHandoff: true,
      wakeForHandoff: true,
      resumeHistoryId: 'hist-codex-locked',
    });
  });

  test('preserves manual effort-only draft edits across async history resolution, normalizes incompatible stored efforts, and resets custom live session to engine default on new session', async () => {
    // 1. Live session runs non-default gpt-5.4 · low -> picking `+ 用 Codex 新建会话` resets to engine default (gpt-6.3-astra · high).
    mockAgentsSessionHistory.mockImplementation(async () => jsonResponse({ history: [] }));
    const { rerender } = render(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'codex', model: 'gpt-5.4', reasoningEffort: 'low' })}
        availableProviders={PROBES}
        liveStatus="idle"
      />,
    );
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu).getByTestId('agent-drawer-runtime-history-new-session'));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-6.3-astra');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    // 2. Incompatible stored effort (`bogus-tier`) falls back to valid model/provider default effort.
    __resetAvailableProvidersCacheForTests();
    mockAgentsSessionHistory.mockImplementation(async () =>
      jsonResponse({
        history: [
          {
            id: 'hist-bad-effort',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-bad-eff1',
            preview: '异常强度回退测试',
            model: 'gpt-5.4',
            reasoningEffort: 'bogus-tier',
            canResume: true,
            endedAt: '2026-12-20T03:00:00.000Z',
          },
        ],
      }),
    );
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-cancel'));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu2 = await screen.findByTestId('agent-drawer-runtime-history-menu');
    fireEvent.click(within(menu2).getByTestId('agent-drawer-runtime-history-option-hist-bad-effort'));
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-5.4');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    // 3. Effort-only manual edit before async engine-switch history resolves preserves user effort while backfilling compatible model.
    __resetAvailableProvidersCacheForTests();
    let resolveSlowHistory!: (res: Response) => void;
    mockAgentsSessionHistory.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveSlowHistory = resolve;
        }),
    );
    rerender(
      <AgentRuntimeControlCard
        agent={makeAgent({ provider: 'claude', model: 'claude-opus-4-6', reasoningEffort: 'high' })}
        availableProviders={PROBES}
        liveStatus="idle"
      />,
    );
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Codex/ }));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-effort'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-effort-menu')).getByText('xhigh'));
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('xhigh');

    resolveSlowHistory(
      jsonResponse({
        history: [
          {
            id: 'hist-codex-effort-keep',
            agentId: 'agent-charizard',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-keep-eff',
            preview: '兼容模型回填测试',
            model: 'gpt-5.4',
            reasoningEffort: 'low',
            canResume: true,
            endedAt: '2026-12-20T03:30:00.000Z',
          },
        ],
      }),
    );

    await waitFor(() => {
      expect((screen.getByTestId('agent-drawer-runtime-switch-confirm') as HTMLButtonElement).disabled).toBe(false);
    });
    expect(screen.getByTestId('agent-drawer-runtime-model').getAttribute('data-value')).toBe('gpt-5.4');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('xhigh');
  });
});
