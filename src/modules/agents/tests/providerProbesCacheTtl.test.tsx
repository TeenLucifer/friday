import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import AgentDetailDrawer from '@/modules/agents/AgentDetailDrawer';
import {
  availableProvidersCacheByNode,
  clearAvailableProvidersCache,
  ensureNodeProviderProbes,
  fetchAndCacheNodeProviderProbes,
  getNodeProviderProbesTtlMs,
  hasInstalledProviderWithEmptyModels,
  isNodeProviderProbesExpired,
  PROVIDER_PROBES_CACHE_TTL_MS,
  PROVIDER_PROBES_EMPTY_MODELS_TTL_MS,
  setNodeProviderProbes,
  type SharedProviderProbeInfo,
} from '@/shared/providerProbesStore';
import type { AgentRecord } from '@/shared/types';

const mockProvidersAvailable = vi.fn();
const mockAgentsGet = vi.fn();
const mockAgentsSessionHistory = vi.fn();

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...(actual.api as Record<string, unknown>),
      providers: {
        available: (...args: unknown[]) => mockProvidersAvailable(...args),
      },
      agents: {
        get: (...args: unknown[]) => mockAgentsGet(...args),
        sessionHistory: (...args: unknown[]) => mockAgentsSessionHistory(...args),
        readDocument: vi.fn().mockResolvedValue(new Response(JSON.stringify({ content: '' }), { status: 200 })),
      },
    },
  };
});

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win 主机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    isNodeOffline: () => false,
  }),
  isNodeOnline: () => true,
}));

vi.mock('@/modules/agents/context/AgentsContext', () => ({
  useAgentsOptional: () => null,
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useBusySessionIdSetOptional: () => new Set<string>(),
    useGroupChatOptional: () => null,
  };
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const FULL_PROBES: SharedProviderProbeInfo[] = [
  {
    provider: 'agy',
    installed: true,
    binaryPath: 'C:\\bin\\agy.exe',
    version: '1.6.2',
    supportsManagedAgent: true,
    defaultModel: 'gemini-4-carbon',
    models: [
      { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    ],
  },
  {
    provider: 'codex',
    installed: true,
    binaryPath: 'C:\\bin\\codex.exe',
    version: '0.179.0',
    supportsManagedAgent: true,
    defaultModel: 'gpt-6-astra',
    models: [{ id: 'gpt-6-astra', label: 'GPT-6 Astra' }],
  },
];

const EMPTY_AGY_PROBES: SharedProviderProbeInfo[] = [
  {
    provider: 'agy',
    installed: true,
    binaryPath: 'C:\\bin\\agy.exe',
    version: '1.6.2',
    supportsManagedAgent: true,
    defaultModel: null,
    models: [],
  },
  FULL_PROBES[1]!,
];

function makeAgyAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-groudon',
    name: '固拉多',
    role: 'member',
    provider: 'agy',
    nodeId: 'node-win',
    nodeName: 'Win 主机',
    status: 'active',
    avatarPokemonId: 383,
    model: 'gemini-4-carbon',
    reasoningEffort: null,
    serviceTier: null,
    sessionId: 'sess-agy-1',
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  } as AgentRecord;
}

describe('v3.6.0 Wave 1 providerProbesStore cache TTL and empty-model background self-healing', () => {
  beforeEach(() => {
    clearAvailableProvidersCache();
    mockProvidersAvailable.mockReset();
    mockAgentsGet.mockReset();
    mockAgentsSessionHistory.mockReset();
    mockAgentsGet.mockResolvedValue(jsonResponse({ agent: makeAgyAgent() }));
    mockAgentsSessionHistory.mockResolvedValue(jsonResponse({ history: [] }));
  });

  afterEach(() => {
    cleanup();
    clearAvailableProvidersCache();
    vi.useRealTimers();
  });

  test('enforces 5-minute TTL for healthy probes and 15-second short TTL when an installed managed provider has empty models', async () => {
    const baseMs = 1_700_000_000_000;
    expect(PROVIDER_PROBES_CACHE_TTL_MS).toBe(300_000);
    expect(PROVIDER_PROBES_EMPTY_MODELS_TTL_MS).toBe(15_000);

    expect(getNodeProviderProbesTtlMs(FULL_PROBES)).toBe(PROVIDER_PROBES_CACHE_TTL_MS);
    expect(getNodeProviderProbesTtlMs(EMPTY_AGY_PROBES)).toBe(PROVIDER_PROBES_EMPTY_MODELS_TTL_MS);
    expect(hasInstalledProviderWithEmptyModels(EMPTY_AGY_PROBES, 'agy')).toBe(true);
    expect(hasInstalledProviderWithEmptyModels(EMPTY_AGY_PROBES, 'codex')).toBe(false);

    // API-locked accounts with a locked model are NOT misclassified as empty-model timeouts.
    const apiLockedProbes: SharedProviderProbeInfo[] = [
      {
        provider: 'agy',
        installed: true,
        binaryPath: '/usr/local/bin/agy',
        version: '1.6.2',
        supportsManagedAgent: true,
        quotaAccountKind: 'api',
        quotaLockedModel: 'deepseek-chat',
        models: [],
      },
    ];
    expect(hasInstalledProviderWithEmptyModels(apiLockedProbes, 'agy')).toBe(false);
    expect(getNodeProviderProbesTtlMs(apiLockedProbes)).toBe(PROVIDER_PROBES_CACHE_TTL_MS);

    // Healthy cache stays warm for 5 min, then reloads.
    availableProvidersCacheByNode.set('node-win', { probes: FULL_PROBES, cachedAt: baseMs });
    expect(isNodeProviderProbesExpired(availableProvidersCacheByNode.get('node-win'), baseMs + 299_999)).toBe(false);
    expect(isNodeProviderProbesExpired(availableProvidersCacheByNode.get('node-win'), baseMs + 300_000)).toBe(true);

    const fetcher = vi.fn().mockResolvedValue(FULL_PROBES);
    await ensureNodeProviderProbes('node-win', fetcher, { nowMs: baseMs + 299_999 });
    expect(fetcher).not.toHaveBeenCalled();
    await ensureNodeProviderProbes('node-win', fetcher, { nowMs: baseMs + 300_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Empty-model cache expires in 15s and busts server cache with `{ refresh: true }`.
    availableProvidersCacheByNode.set('node-win', { probes: EMPTY_AGY_PROBES, cachedAt: baseMs });
    mockProvidersAvailable.mockResolvedValueOnce(jsonResponse({ providers: FULL_PROBES }));
    await fetchAndCacheNodeProviderProbes('node-win', 'local', { nowMs: baseMs + 14_999 });
    expect(mockProvidersAvailable).not.toHaveBeenCalled();

    await fetchAndCacheNodeProviderProbes('node-win', 'local', { nowMs: baseMs + 15_000 });
    expect(mockProvidersAvailable).toHaveBeenCalledTimes(1);
    expect(mockProvidersAvailable).toHaveBeenCalledWith('node-win', { refresh: true });
    expect(availableProvidersCacheByNode.get('node-win')?.probes[0]?.models?.length).toBe(2);
  });

  test('opening AgentDetailDrawer silently retries in background when cached installed provider has empty models and throttles repeated retries within 15s', async () => {
    setNodeProviderProbes('node-win', EMPTY_AGY_PROBES);
    mockProvidersAvailable.mockResolvedValueOnce(jsonResponse({ providers: FULL_PROBES }));

    render(
      <AgentDetailDrawer
        open
        agent={makeAgyAgent()}
        onClose={vi.fn()}
        onOpenTerminal={vi.fn()}
        onOpenWorkspace={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(mockProvidersAvailable).toHaveBeenCalledTimes(1);
      expect(mockProvidersAvailable).toHaveBeenCalledWith('node-win', { refresh: true });
    });

    // Once background retry succeeds, cached models update reactively and the runtime model selector becomes available.
    await waitFor(() => {
      const updated = availableProvidersCacheByNode.get('node-win')?.probes.find((p) => p.provider === 'agy');
      expect(updated?.models?.map((m) => m.id)).toEqual(['gemini-4-carbon', 'gemini-4-neon']);
    });
    await waitFor(() => {
      expect(screen.getByTestId('agent-drawer-runtime-model')).toBeTruthy();
    });

    // Reopening when models are already cached healthy makes zero extra requests.
    cleanup();
    mockProvidersAvailable.mockClear();
    render(
      <AgentDetailDrawer
        open
        agent={makeAgyAgent()}
        onClose={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onOpenTerminal={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('agent-detail-drawer')).toBeTruthy());
    expect(mockProvidersAvailable).not.toHaveBeenCalled();

    // If a background retry still gets empty models, rapid reopen inside 15s is throttled (no request storm).
    cleanup();
    clearAvailableProvidersCache();
    setNodeProviderProbes('node-win', EMPTY_AGY_PROBES);
    mockProvidersAvailable.mockResolvedValue(jsonResponse({ providers: EMPTY_AGY_PROBES }));

    const first = render(
      <AgentDetailDrawer
        open
        agent={makeAgyAgent()}
        onClose={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onOpenTerminal={vi.fn()}
      />,
    );
    await waitFor(() => expect(mockProvidersAvailable).toHaveBeenCalledTimes(1));
    first.unmount();

    render(
      <AgentDetailDrawer
        open
        agent={makeAgyAgent()}
        onClose={vi.fn()}
        onOpenWorkspace={vi.fn()}
        onOpenTerminal={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('agent-detail-drawer')).toBeTruthy());
    expect(mockProvidersAvailable).toHaveBeenCalledTimes(1);
  });
});
