import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  normalizeProviderProbeList,
  normalizeSessionHistoryList,
  resolveEffectiveAgentRuntime,
  type AgentRecord,
  type AvailableProviderInfo,
} from '@/modules/agents/types';
import { matchesHistoryEntrySearch } from '@/modules/agents/utils/sessionHistoryHelpers';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import {
  clearAvailableProvidersCache,
  parseSharedProviderProbes,
} from '@/shared/providerProbesStore';

const mockProvidersAvailable = vi.fn();
const mockAgentsSessionHistory = vi.fn();
const mockAgentsSwitchProvider = vi.fn();
const mockAgentsUpdate = vi.fn();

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
        update: (...args: unknown[]) => mockAgentsUpdate(...args),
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

const SPEED_PROBES: AvailableProviderInfo[] = [
  {
    provider: 'codex',
    installed: true,
    binaryPath: '/usr/local/bin/codex',
    version: '0.179.0',
    supportsManagedAgent: true,
    defaultModel: 'gpt-6.3-astra',
    defaultReasoningEffort: 'high',
    defaultServiceTier: null,
    quotaAccountKind: 'official',
    models: [
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: ['medium', 'high', 'xhigh'],
        supportedServiceTiers: [
          { id: 'priority', label: 'Fast', description: '2x speed, increased usage' },
        ],
      },
      {
        id: 'gpt-6-sol',
        label: 'GPT-6-Sol',
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: ['medium', 'high'],
        defaultServiceTier: 'priority',
        supportedServiceTiers: [
          { id: 'priority', label: 'Fast', description: '2x speed, increased usage' },
        ],
      },
      {
        id: 'gpt-5-mini',
        label: 'GPT-5-Mini',
      },
    ],
  },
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
    provider: 'agy',
    installed: true,
    binaryPath: '/usr/local/bin/agy',
    version: '1.5.32',
    supportsManagedAgent: true,
    defaultModel: 'gemini-4-neon',
    defaultReasoningEffort: null,
    models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
  },
];

function makeCodexAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-kyogre',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '盖欧卡',
    isCoordinator: false,
    provider: 'codex',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    serviceTier: null,
    sessionId: 'sess-codex-069ed2',
    avatarPokemonId: 382,
    workspaceDir: '/Users/dev/workbench/agents/agent-kyogre',
    launchCwd: '/Users/dev/workbench',
    status: 'active',
    alive: true,
    busy: false,
    expTokens: 8_500_000,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-20T10:00:00.000Z',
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
  mockAgentsUpdate.mockReset();

  mockProvidersAvailable.mockImplementation(async () =>
    jsonResponse({ success: true, data: { providers: SPEED_PROBES } }),
  );
  mockAgentsSessionHistory.mockImplementation(async () => jsonResponse({ history: [] }));
  mockAgentsSwitchProvider.mockImplementation(async (_id: string, payload: Record<string, unknown>) =>
    jsonResponse({
      ok: true,
      agent: makeCodexAgent({
        provider: String(payload.targetProvider),
        model: (payload.model as string | null | undefined) ?? null,
        reasoningEffort: (payload.reasoningEffort as string | null | undefined) ?? null,
        serviceTier: (payload.serviceTier as string | null | undefined) ?? null,
        sessionId: payload.createNewSession ? 'sess-new-777777' : 'sess-resumed-666666',
      }),
    }),
  );
});

afterEach(() => {
  cleanup();
});

describe('v3.5.22: serviceTier probe parsing, runtime resolution & history search', () => {
  test('parseSharedProviderProbes and normalizeProviderProbeList parse service_tiers / defaultServiceTier and strip them for API-locked accounts', () => {
    const rawPayload = {
      success: true,
      data: {
        providers: [
          {
            provider: 'codex',
            installed: true,
            binaryPath: '/usr/local/bin/codex',
            version: '0.179.0',
            supportsManagedAgent: true,
            default_model: 'gpt-6.3-astra',
            default_service_tier: 'priority',
            quota_account_kind: 'official',
            models: [
              {
                id: 'gpt-6.3-astra',
                label: 'GPT-6.3-Astra',
                service_tiers: [
                  { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
                ],
                default_service_tier: 'priority',
              },
            ],
          },
          {
            provider: 'claude',
            installed: true,
            binaryPath: '/usr/local/bin/claude',
            version: '2.1.0',
            supportsManagedAgent: true,
            quota_account_kind: 'api',
            default_service_tier: 'priority',
            models: [
              {
                id: 'claude-opus-4-6',
                service_tiers: [{ id: 'priority', name: 'Fast' }],
              },
            ],
          },
        ],
      },
    };

    const sharedProbes = parseSharedProviderProbes(rawPayload);
    expect(sharedProbes[0]?.defaultServiceTier).toBe('priority');
    expect(sharedProbes[0]?.models?.[0]?.supportedServiceTiers).toEqual([
      { id: 'priority', label: 'Fast', description: '2x speed, increased usage' },
    ]);
    expect(sharedProbes[0]?.models?.[0]?.defaultServiceTier).toBe('priority');
    expect(sharedProbes[1]?.defaultServiceTier).toBeNull();
    expect(sharedProbes[1]?.models?.[0]?.supportedServiceTiers).toBeUndefined();

    const { probes } = normalizeProviderProbeList(rawPayload);
    expect(probes[0]?.defaultServiceTier).toBe('priority');
    expect(probes[0]?.models?.[0]?.supportedServiceTiers).toEqual([
      { id: 'priority', label: 'Fast', description: '2x speed, increased usage' },
    ]);
    expect(probes[1]?.defaultServiceTier).toBeNull();
    expect(probes[1]?.models?.[0]?.supportedServiceTiers).toBeUndefined();
  });

  test('resolveEffectiveAgentRuntime honors strict serviceTier priority: agent -> probe -> model -> standard_fallback -> unsupported', () => {
    const codexProbe = SPEED_PROBES[0]!;
    const claudeProbe = SPEED_PROBES[1]!;

    // 1. agent.serviceTier wins
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high', serviceTier: 'priority' },
        codexProbe,
      ),
    ).toMatchObject({ effectiveServiceTier: 'priority', serviceTierSource: 'agent' });

    // 2. probe.defaultServiceTier wins over model default when agent.serviceTier is null
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: 'gpt-6-sol', reasoningEffort: 'high', serviceTier: null },
        { ...codexProbe, defaultServiceTier: 'default' },
      ),
    ).toMatchObject({ effectiveServiceTier: 'default', serviceTierSource: 'probe_default' });

    // 3. model.defaultServiceTier wins when agent and probe default are null
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: 'gpt-6-sol', reasoningEffort: 'high', serviceTier: null },
        codexProbe,
      ),
    ).toMatchObject({ effectiveServiceTier: 'priority', serviceTierSource: 'model_default' });

    // 4. standard_fallback ('default') when model supports service tiers but no explicit default is set
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high', serviceTier: null },
        codexProbe,
      ),
    ).toMatchObject({ effectiveServiceTier: 'default', serviceTierSource: 'standard_fallback' });

    // 5. unsupported (null) for models/engines without supportedServiceTiers or API-locked accounts
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: 'gpt-5-mini', reasoningEffort: null, serviceTier: 'priority' },
        codexProbe,
      ),
    ).toMatchObject({ effectiveServiceTier: null, serviceTierSource: 'unsupported' });
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'claude', model: 'claude-opus-4-6', reasoningEffort: 'high', serviceTier: 'priority' },
        claudeProbe,
      ),
    ).toMatchObject({ effectiveServiceTier: null, serviceTierSource: 'unsupported' });
    expect(
      resolveEffectiveAgentRuntime(
        { provider: 'codex', model: 'gpt-6.3-astra', reasoningEffort: 'high', serviceTier: 'priority' },
        { ...codexProbe, quotaAccountKind: 'api', quotaLockedModel: 'deepseek-r1' },
      ),
    ).toMatchObject({ effectiveServiceTier: null, serviceTierSource: 'unsupported' });
  });

  test('normalizeSessionHistoryList parses serviceTier/service_tier and matchesHistoryEntrySearch finds Fast sessions by keyword', () => {
    const entries = normalizeSessionHistoryList({
      history: [
        {
          id: 'h-fast',
          agentId: 'a1',
          provider: 'codex',
          sessionId: 'sess-fast01',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'xhigh',
          service_tier: 'priority',
          canResume: true,
          endedAt: '2026-12-20T09:00:00.000Z',
        },
        {
          id: 'h-std',
          agentId: 'a1',
          provider: 'codex',
          sessionId: 'sess-std002',
          model: 'gpt-6.3-astra',
          reasoningEffort: 'high',
          serviceTier: 'default',
          canResume: true,
          endedAt: '2026-12-20T08:00:00.000Z',
        },
      ],
    });
    expect(entries[0]?.serviceTier).toBe('priority');
    expect(entries[1]?.serviceTier).toBe('default');
    expect(matchesHistoryEntrySearch(entries[0]!, 'fast')).toBe(true);
    expect(matchesHistoryEntrySearch(entries[0]!, 'priority')).toBe(true);
    expect(matchesHistoryEntrySearch(entries[1]!, 'fast')).toBe(false);
  });
});

describe('v3.5.22: AgentRuntimeControlCard 2x2 grid, Fast speed tier, unified diff confirm & new session flow', () => {
  test('shows Speed only for models with supportedServiceTiers, highlights dirty fields & Fast gold badge, batches edits into one PATCH on Apply, and reverts cleanly on Cancel', async () => {
    const onUpdateRuntime = vi.fn().mockResolvedValue(true);
    const { rerender } = render(
      <AgentRuntimeControlCard
        agent={makeCodexAgent({ serviceTier: null })}
        availableProviders={SPEED_PROBES}
        liveStatus="idle"
        onUpdateRuntime={onUpdateRuntime}
      />,
    );

    // 1. Codex gpt-6.3-astra shows all 4 labeled controls in 2x2 grid; default speed is 标准.
    const grid = screen.getByTestId('agent-drawer-runtime-params-grid');
    expect(grid.className).toContain('grid-cols-2');
    expect(screen.getByTestId('agent-drawer-runtime-speed').getAttribute('data-value')).toBe('default');
    expect(screen.getByTestId('agent-drawer-runtime-speed').textContent).toBe('标准');
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-accelerated')).toBe('false');
    expect(screen.queryByTestId('agent-drawer-runtime-confirm-strip')).toBeNull();

    // 2. Select Fast (`priority`) -> 0 eager requests, warm-gold ⚡ highlight, blue dirty state, diff shows `速度 标准 → ⚡ Fast`.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-speed'));
    const speedMenu = screen.getByTestId('agent-drawer-runtime-speed-menu');
    expect(speedMenu.textContent).toContain('标准');
    expect(speedMenu.textContent).toContain('Fast');
    expect(speedMenu.textContent).toContain('2x speed');
    fireEvent.click(within(speedMenu).getByRole('option', { name: /Fast/ }));

    expect(onUpdateRuntime).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-changed')).toBe('true');
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-accelerated')).toBe('true');
    expect(screen.getByTestId('agent-drawer-runtime-field-effort').getAttribute('data-changed')).toBe('false');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toContain('速度');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toContain('⚡ Fast');
    expect(screen.getByTestId('agent-drawer-runtime-switch-confirm').textContent).toBe('应用更改');

    // 3. Also adjust effort to xhigh in the same draft -> both effort & speed marked dirty, still 0 requests.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-effort'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-effort-menu')).getByText('xhigh'));
    expect(onUpdateRuntime).not.toHaveBeenCalled();
    expect(screen.getByTestId('agent-drawer-runtime-field-effort').getAttribute('data-changed')).toBe('true');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toContain('推理强度');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toContain('xhigh');

    // 4. Cancel reverts all draft changes with 0 network calls.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-cancel'));
    expect(onUpdateRuntime).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agent-drawer-runtime-confirm-strip')).toBeNull();
    expect(screen.getByTestId('agent-drawer-runtime-speed').getAttribute('data-value')).toBe('default');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');

    // 5. Re-pick Fast + xhigh, then click `应用更改` -> sends single atomic PATCH!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-speed'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-speed-menu')).getByRole('option', { name: /Fast/ }));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-effort'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-effort-menu')).getByText('xhigh'));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));

    await waitFor(() => {
      expect(onUpdateRuntime).toHaveBeenCalledTimes(1);
    });
    expect(onUpdateRuntime).toHaveBeenCalledWith({
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      serviceTier: 'priority',
    });

    // 6. When live agent already has Fast (`serviceTier: 'priority'`), changing ONLY effort preserves Fast & omits serviceTier override.
    onUpdateRuntime.mockClear();
    rerender(
      <AgentRuntimeControlCard
        agent={makeCodexAgent({ reasoningEffort: 'xhigh', serviceTier: 'priority' })}
        availableProviders={SPEED_PROBES}
        liveStatus="idle"
        onUpdateRuntime={onUpdateRuntime}
      />,
    );
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-accelerated')).toBe('true');
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-effort'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-effort-menu')).getByText('high'));
    expect(screen.getByTestId('agent-drawer-runtime-field-effort').getAttribute('data-changed')).toBe('true');
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-changed')).toBe('false');
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(onUpdateRuntime).toHaveBeenCalledWith({
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
      });
    });

    // 7. Switching to a model without supportedServiceTiers (`gpt-5-mini`) hides Speed and explicitly sends `serviceTier: null`.
    onUpdateRuntime.mockClear();
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-model'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-model-menu')).getByText('GPT-5-Mini'));
    expect(screen.queryByTestId('agent-drawer-runtime-speed')).toBeNull();
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(onUpdateRuntime).toHaveBeenCalledWith({
        model: 'gpt-5-mini',
        reasoningEffort: null,
        serviceTier: null,
      });
    });

    // 8. Claude / AGY / Codex API-locked NEVER render Speed.
    rerender(
      <AgentRuntimeControlCard
        agent={makeCodexAgent({ provider: 'claude', model: 'claude-opus-4-6', reasoningEffort: 'high', serviceTier: 'priority' })}
        availableProviders={SPEED_PROBES}
        liveStatus="idle"
        onUpdateRuntime={onUpdateRuntime}
      />,
    );
    expect(screen.queryByTestId('agent-drawer-runtime-speed')).toBeNull();

    rerender(
      <AgentRuntimeControlCard
        agent={makeCodexAgent({ provider: 'codex', model: 'gpt-6.3-astra', serviceTier: 'priority' })}
        availableProviders={[
          { ...SPEED_PROBES[0]!, quotaAccountKind: 'api', quotaLockedModel: 'custom-api-model' },
          SPEED_PROBES[1]!,
          SPEED_PROBES[2]!,
        ]}
        liveStatus="idle"
        onUpdateRuntime={onUpdateRuntime}
      />,
    );
    expect(screen.queryByTestId('agent-drawer-runtime-speed')).toBeNull();
  });

  test('new-session draft flow (+ 新建会话) matches mockup 04, keeps new intent across engine change, and submits serviceTier', async () => {
    render(
      <AgentRuntimeControlCard
        agent={makeCodexAgent({ reasoningEffort: 'xhigh', serviceTier: 'priority' })}
        availableProviders={SPEED_PROBES}
        liveStatus="idle"
      />,
    );

    // Click `+ 新建会话` -> header switches to `新建会话` + `仍在使用 069ed2`; defaults reset to Codex defaults (`high` / `标准`).
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-new-session-btn'));
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('新建会话');
    expect(screen.getByTestId('agent-drawer-runtime-new-session-current').textContent).toBe('仍在使用 069ed2');
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('high');
    expect(screen.getByTestId('agent-drawer-runtime-speed').getAttribute('data-value')).toBe('default');
    expect(screen.getByTestId('agent-drawer-runtime-confirm-target').textContent).toBe('原会话保留在历史里');
    expect(screen.getByTestId('agent-drawer-runtime-switch-confirm').textContent).toBe('新建并切换');
    // Fresh new-session defaults start with neutral borders (0 dirty fields).
    expect(screen.getByTestId('agent-drawer-runtime-field-effort').getAttribute('data-changed')).toBe('false');
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-changed')).toBe('false');

    // Pick Fast on the new Codex session and confirm -> sends createNewSession: true + serviceTier: 'priority'.
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-speed'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-speed-menu')).getByRole('option', { name: /Fast/ }));
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-changed')).toBe('true');

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'high',
      serviceTier: 'priority',
      createNewSession: true,
    });

    // Enter `+ 新建会话` again, change engine to Claude -> stays in `new` mode (does NOT auto-lock Claude history), hides Speed!
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-new-session-btn'));
    fireEvent.click(screen.getByTestId('agent-drawer-runtime-engine'));
    fireEvent.click(within(screen.getByTestId('agent-drawer-runtime-engine-menu')).getByRole('option', { name: /Claude Code/ }));
    expect(screen.getByTestId('agent-drawer-runtime-session-label').textContent).toBe('新建会话');
    expect(screen.getByTestId('agent-drawer-runtime-switch-confirm').textContent).toBe('新建并切换');
    expect(screen.queryByTestId('agent-drawer-runtime-speed')).toBeNull();

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(2);
    });
    expect(mockAgentsSwitchProvider.mock.calls[1]?.[1]).toEqual({
      targetProvider: 'claude',
      model: 'claude-opus-4-6',
      reasoningEffort: 'high',
      serviceTier: null,
      generateHandoff: true,
      wakeForHandoff: true,
      createNewSession: true,
    });
  });

  test('history popover displays ⚡ Fast badges, omits duplicate new-session footer, searches by fast, and backfills serviceTier on pick', async () => {
    mockAgentsSessionHistory.mockImplementation(async () =>
      jsonResponse({
        history: [
          {
            id: 'hist-fast-1',
            agentId: 'agent-kyogre',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-fast-1a2b3c',
            preview: '高速排查线上延迟',
            model: 'gpt-6.3-astra',
            reasoningEffort: 'xhigh',
            serviceTier: 'priority',
            canResume: true,
            endedAt: '2026-12-20T09:30:00.000Z',
          },
          {
            id: 'hist-std-2',
            agentId: 'agent-kyogre',
            nodeId: 'local',
            provider: 'codex',
            sessionId: 'sess-std-4d5e6f',
            preview: '普通文档整理',
            model: 'gpt-6.3-astra',
            reasoningEffort: 'medium',
            serviceTier: 'default',
            canResume: true,
            endedAt: '2026-12-20T08:00:00.000Z',
          },
        ],
      }),
    );

    render(
      <AgentRuntimeControlCard
        agent={makeCodexAgent({ reasoningEffort: 'high', serviceTier: 'default' })}
        availableProviders={SPEED_PROBES}
        liveStatus="idle"
      />,
    );

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-history'));
    const menu = await screen.findByTestId('agent-drawer-runtime-history-menu');
    expect(within(menu).queryByTestId('agent-drawer-runtime-history-new-session')).toBeNull();
    expect(within(menu).getByTestId('agent-drawer-runtime-history-speed-hist-fast-1').textContent).toContain('Fast');
    expect(within(menu).queryByTestId('agent-drawer-runtime-history-speed-hist-std-2')).toBeNull();

    // Searching `fast` filters down to the Fast session only.
    fireEvent.change(within(menu).getByTestId('agent-drawer-runtime-history-search'), {
      target: { value: 'fast' },
    });
    expect(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-fast-1')).toBeTruthy();
    expect(within(menu).queryByTestId('agent-drawer-runtime-history-option-hist-std-2')).toBeNull();

    // Picking `hist-fast-1` backfills `xhigh` + `priority` (Fast) and submits them on `应用更改`.
    fireEvent.click(within(menu).getByTestId('agent-drawer-runtime-history-option-hist-fast-1'));
    expect(screen.getByTestId('agent-drawer-runtime-effort').getAttribute('data-value')).toBe('xhigh');
    expect(screen.getByTestId('agent-drawer-runtime-speed').getAttribute('data-value')).toBe('priority');
    expect(screen.getByTestId('agent-drawer-runtime-field-speed').getAttribute('data-accelerated')).toBe('true');

    fireEvent.click(screen.getByTestId('agent-drawer-runtime-switch-confirm'));
    await waitFor(() => {
      expect(mockAgentsSwitchProvider).toHaveBeenCalledTimes(1);
    });
    expect(mockAgentsSwitchProvider.mock.calls[0]?.[1]).toEqual({
      targetProvider: 'codex',
      model: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
      serviceTier: 'priority',
      resumeHistoryId: 'hist-fast-1',
    });
  });
});
