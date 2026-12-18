import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { resolveAgentPokemonSpec } from '@/modules/agents';
import { buildAgentAvatarIndex, type AgentAvatarIndex } from '@/modules/group-chat';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { Project, WorkbenchNodeInfo } from '@/shared/types';

const TEST_SELF_PEER_ID = 'peer-mac-local';

const mockState = vi.hoisted(() => ({
  activeNodeId: 'peer-mac-local',
  agentAvatarIndex: null as AgentAvatarIndex | null,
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
      activeNodeId: mockState.activeNodeId,
      activeNode: nodes[0],
      setActiveNodeId: vi.fn(),
      isLocalNodeId: (id?: string | null) => !id || id === TEST_SELF_PEER_ID,
      isNodeOffline: () => false,
    };
  },
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useGroupChatOptional: () => ({
      isOpen: false,
      activeChannelId: 'group',
      channels: [],
      members: [],
      unassignedTasks: [],
      totalUnreadCount: 0,
      agentAvatarIndex: mockState.agentAvatarIndex,
      openGroupChat: vi.fn(),
    }),
  };
});

vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => ({
  default: () => <div data-testid="mock-workspace-terminal" />,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

const {
  default: CompanionTerminalDockHost,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
} = await import('@/modules/project-workspace/CompanionTerminalDockHost');

describe('v3.5.19 P0 Terminal Shiny Avatar 404 & Live Sync', () => {
  beforeEach(() => {
    setCurrentSelfPeerId(TEST_SELF_PEER_ID);
    mockState.activeNodeId = TEST_SELF_PEER_ID;
    mockState.agentAvatarIndex = null;
  });

  afterEach(() => {
    cleanup();
    setCurrentSelfPeerId('');
  });

  test('CompanionTerminalDockHost resolves synthetic shiny Mega ID (30079) to 10079-shiny.png and overrides stale tab.avatarPokemonId live', () => {
    const project: Project = {
      projectId: 'p-friday',
      name: 'friday',
      displayName: 'friday',
      path: '/Users/dev/workbench/friday',
      fullPath: '/Users/dev/workbench/friday',
    };

    mockState.agentAvatarIndex = buildAgentAvatarIndex([
      {
        id: 'agent-ray',
        nodeId: TEST_SELF_PEER_ID,
        name: '烈空坐',
        sessionId: 'sess-ray-1',
        avatarPokemonId: 384,
      },
    ]);

    const { rerender } = render(
      <CompanionTerminalDockHost
        projects={[project]}
        selectedProject={project}
        open
        dockMode="bottom"
        bottomHeightPct={36}
        rightWidthPx={480}
        onOpenChange={vi.fn()}
        onDockModeChange={vi.fn()}
        onBottomHeightPctChange={vi.fn()}
        onRightWidthPxChange={vi.fn()}
      />,
    );

    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: TEST_SELF_PEER_ID,
            taskId: 'agent-ray',
            agentId: 'agent-ray',
            sessionId: 'sess-ray-1',
            provider: 'codex',
            label: '烈空坐',
            avatarPokemonId: 384,
          },
        }),
      );
    });

    const tabEl = document.querySelector<HTMLElement>('[data-testid^="companion-tab-"]');
    expect(tabEl).not.toBeNull();
    const beforeImg = tabEl?.querySelector<HTMLImageElement>('img') ?? null;
    expect(beforeImg).not.toBeNull();
    expect(beforeImg?.getAttribute('src')).toBe('/avatars/pokemon/384.png');

    mockState.agentAvatarIndex = buildAgentAvatarIndex([
      {
        id: 'agent-ray',
        nodeId: TEST_SELF_PEER_ID,
        name: '烈空坐',
        sessionId: 'sess-ray-1',
        avatarPokemonId: 30079,
      },
    ]);

    rerender(
      <CompanionTerminalDockHost
        projects={[project]}
        selectedProject={project}
        open
        dockMode="bottom"
        bottomHeightPct={36}
        rightWidthPx={480}
        onOpenChange={vi.fn()}
        onDockModeChange={vi.fn()}
        onBottomHeightPctChange={vi.fn()}
        onRightWidthPxChange={vi.fn()}
      />,
    );

    const afterImg = document.querySelector<HTMLElement>('[data-testid^="companion-tab-"]')?.querySelector<HTMLImageElement>('img') ?? null;
    expect(afterImg).not.toBeNull();
    expect(afterImg?.getAttribute('src')).toBe('/avatars/pokemon/10079-shiny.png');
    expect(afterImg?.getAttribute('src')).not.toContain('30079.png');
  });

  test('resolveAgentPokemonSpec resolves synthetic shiny Mega IDs via getPokemonAvatarById without broken raw-ID src', () => {
    const spec = resolveAgentPokemonSpec({
      id: 'agent-ray',
      nodeId: TEST_SELF_PEER_ID,
      name: '烈空坐',
      avatarPokemonId: 30079,
    });
    expect(spec.src).toBe('/avatars/pokemon/10079-shiny.png');
  });
});
