import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PokedexPanel } from '@/modules/agents';
import { buildAgentAvatarIndex } from '@/modules/group-chat/agentAvatarIndex';
import { buildMentionCandidates } from '@/modules/group-chat/GroupChatMentionMenu';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary } from '@/shared/types';

const TEST_SELF_PEER_ID = 'peer-mac-local';

vi.mock('@/modules/agents', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useAgentsOptional: () => ({ agents: [] }),
  };
});

describe('v3.5.19 MentionMenu Owner Priority & Pokédex Shiny Evolution Preview', () => {
  beforeEach(() => {
    setCurrentSelfPeerId(TEST_SELF_PEER_ID);
  });

  afterEach(() => {
    cleanup();
    setCurrentSelfPeerId('');
  });

  test('GroupChatMentionMenu fallback owner candidate prioritizes authoritative shiny/Mega avatar over stale participantAvatarId', () => {
    const agentAvatarIndex = buildAgentAvatarIndex([
      {
        id: 'friday-high',
        nodeId: TEST_SELF_PEER_ID,
        name: '阿尔宙斯',
        isCoordinator: true,
        sessionId: 'sess-friday',
        avatarPokemonId: 30079,
      },
    ]);

    const projectChannel: GroupChannelSummary = {
      id: 'project:demo',
      kind: 'group',
      title: '演示项目',
      participants: [
        {
          key: `owner:${TEST_SELF_PEER_ID}:_friday`,
          kind: 'owner',
          nodeId: TEST_SELF_PEER_ID,
          taskId: '_friday',
          agentId: 'friday-high',
          sessionId: 'sess-friday',
          label: '阿尔宙斯',
          avatarPokemonId: 493,
        } as GroupChannelSummary['participants'][number],
      ],
      unreadCount: 0,
      lastMessageSortKey: null,
      lastMessageAt: null,
      lastMessagePreview: null,
      lastSenderName: null,
      createdAt: '2026-12-18T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
    };

    const candidates = buildMentionCandidates({
      activeChannel: projectChannel,
      members: [],
      unassignedTasks: [],
      nodes: [{ nodeId: TEST_SELF_PEER_ID, nodeName: 'MacBook', reachable: true, isLocal: true }],
      agentAvatarIndex,
    });

    const ownerCandidate = candidates.find((c) => c.isOwner);
    expect(ownerCandidate).toBeTruthy();
    expect(ownerCandidate?.avatarPokemonId).toBe(30079);
  });

  test('PokedexPanel passes active shiny state into PokemonEvolutionModal preview so cutscene uses shiny sprites', () => {
    render(<PokedexPanel />);

    fireEvent.click(screen.getByTestId('pokedex-entry-4'));
    act(() => {
      fireEvent.click(screen.getByTestId('pokedex-shiny-option-shiny'));
    });

    fireEvent.click(screen.getByTestId('pokedex-preview-evolve-btn'));
    const evoModal = screen.getByTestId('pokemon-evolution-modal');
    expect(evoModal.getAttribute('data-shiny')).toBe('true');
    const sprite = screen.getByTestId('pokemon-evolution-sprite') as HTMLImageElement;
    expect(sprite.getAttribute('src')).toBe('/avatars/pokemon/4-shiny.png');
  });
});
