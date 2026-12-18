import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { buildAgentAvatarIndex } from '@/modules/group-chat';
import {
  __resetMegaVariantStoreForTests,
  setPreferredShinyVariant,
} from '@/shared/megaVariantStore';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import {
  clearAvailableProvidersCache,
  setNodeProviderProbes,
} from '@/shared/providerProbesStore';
import type { WorkbenchNodeInfo } from '@/shared/types';

const TEST_SELF_PEER_ID = 'peer-mac-local';

const mockMobileState = vi.hoisted(() => ({
  agents: [] as Array<Record<string, unknown>>,
  agentAvatarIndex: null as ReturnType<typeof buildAgentAvatarIndex> | null,
  startDmChannel: vi.fn(async () => ({ id: 'dm:test' })),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => {
    const nodes: WorkbenchNodeInfo[] = [
      { id: TEST_SELF_PEER_ID, displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
    ];
    return {
      selfPeerId: TEST_SELF_PEER_ID,
      nodes,
      onlineNodes: nodes,
      activeNodeId: TEST_SELF_PEER_ID,
      activeNode: nodes[0],
      isLocalNodeId: (id?: string | null) => !id || id === TEST_SELF_PEER_ID,
      isNodeOffline: () => false,
    };
  },
}));

vi.mock('@/modules/agents', () => ({
  useAgentsOptional: () => ({
    agents: mockMobileState.agents,
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useGroupChat: () => ({
      members: [],
      memberNodes: [],
      agentAvatarIndex: mockMobileState.agentAvatarIndex ?? buildAgentAvatarIndex([]),
      startDmChannel: mockMobileState.startDmChannel,
    }),
  };
});

vi.mock('@/modules/mobile-chat/MobileBottomSheet', () => ({
  MobileBottomSheet: ({ open, children }: { open: boolean; children: React.ReactNode }) =>
    open ? <div data-testid="mock-mobile-sheet">{children}</div> : null,
}));

const { MobileNewDmDrawer } = await import('@/modules/mobile-chat/MobileNewDmDrawer');

describe('v3.5.19 MobileNewDmDrawer Live Shiny+Mega Avatar', () => {
  beforeEach(() => {
    setCurrentSelfPeerId(TEST_SELF_PEER_ID);
    __resetMegaVariantStoreForTests();
    clearAvailableProvidersCache();
    mockMobileState.agents = [];
    mockMobileState.agentAvatarIndex = null;
  });

  afterEach(() => {
    cleanup();
    __resetMegaVariantStoreForTests();
    clearAvailableProvidersCache();
    setCurrentSelfPeerId('');
  });

  test('resolves live Shiny+Mega avatar instead of raw base agent.avatarPokemonId', () => {
    setNodeProviderProbes(TEST_SELF_PEER_ID, [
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
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          },
        ],
      },
    ]);
    setPreferredShinyVariant(TEST_SELF_PEER_ID, 'agent-ray', 'shiny');

    mockMobileState.agents = [
      {
        id: 'agent-ray',
        nodeId: TEST_SELF_PEER_ID,
        name: '黑色裂空坐',
        isCoordinator: false,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        sessionId: 'sess-ray',
        avatarPokemonId: 384,
        status: 'active',
      },
    ];
    mockMobileState.agentAvatarIndex = buildAgentAvatarIndex([]);

    render(
      <MobileNewDmDrawer
        open
        onOpenChange={vi.fn()}
        onStartedDm={vi.fn()}
      />,
    );

    const item = screen.getByTestId(`mobile-new-dm-item-agent:${TEST_SELF_PEER_ID}:agent-ray`);
    const img = item.querySelector<HTMLImageElement>('img');
    expect(img).not.toBeNull();
    expect(img?.getAttribute('src')).toBe('/avatars/pokemon/10079-shiny.png');
  });
});
