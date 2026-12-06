import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import type { AgentRecord } from '@/modules/agents/types';

const SAMPLE_TEAM_AGENTS: AgentRecord[] = [
  {
    id: 'task-management-ae6060',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '工程 1 号',
    role: '工程全栈',
    provider: 'agy',
    sessionId: 'sess-eng1',
    avatarPokemonId: 8, // 卡咪龟 (should also light up pre-evolution #7 杰尼龟)
    workspaceDir: '/workbench/agents/eng1',
    launchCwd: '/workbench/agents/eng1',
    status: 'active',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    id: 'win-alg-1',
    nodeId: 'node-win',
    nodeName: 'DESKTOP-TAC2FP7',
    name: 'Win 算法 1 号',
    role: '算法全栈',
    provider: 'codex',
    sessionId: 'sess-win-alg1',
    avatarPokemonId: 26, // 雷丘 (should also light up #25 皮卡丘 and #172 皮丘)
    workspaceDir: 'D:\\workbench\\agents\\win-alg-1',
    launchCwd: 'D:\\workbench\\agents\\win-alg-1',
    status: 'active',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
  {
    id: 'friday-high',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '星期五 · high',
    role: '总控',
    provider: 'agy',
    sessionId: 'sess-friday',
    avatarPokemonId: 493, // 阿尔宙斯 (single-stage, no evolution)
    workspaceDir: '/workbench/tasks/_friday',
    launchCwd: '/workbench/tasks/_friday',
    status: 'active',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  },
];

vi.mock('@/modules/agents/AgentsContext', () => ({
  useAgentsOptional: () => ({
    agents: SAMPLE_TEAM_AGENTS,
    activeAgents: SAMPLE_TEAM_AGENTS,
    archivedAgents: [],
    loading: false,
    error: null,
    globalTemplate: null,
    roleTemplates: [],
    refreshAgents: vi.fn(),
    refreshTemplates: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
    toggleEverstone: vi.fn(),
    evolveAgent: vi.fn(),
    updateTemplate: vi.fn(),
    createRoleTemplate: vi.fn(),
    deleteRoleTemplate: vi.fn(),
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      totalUnreadCount: 0,
    }),
  };
});

vi.mock('@/modules/nodes', () => ({
  NodeManagerModal: () => null,
  useNodes: () => ({
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    ],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    isActiveNodeOffline: false,
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
}));

const { SidebarActivityRail } = await import('@/modules/sidebar');
const { formatPokedexEvolutionChain } = await import('@/modules/agents');

afterEach(() => {
  cleanup();
});

test('SidebarActivityRail opens lightweight PokedexModal, lights up owned Mac+Win Pokémon and pre-evolutions, filters collected, searches, and shows evolution chain', () => {
  assert.equal(formatPokedexEvolutionChain(8), '杰尼龟 → Lv.16 卡咪龟 → Lv.36 水箭龟');
  assert.equal(formatPokedexEvolutionChain(493), '无进化形态');

  render(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible={false}
      onSelectMode={() => {}}
      onNewTerminal={() => {}}
      onToggleSidebar={() => {}}
    />,
  );

  // Pokédex icon sits directly in Activity Rail with crisp 16x16 pixel icon.
  const pokedexBtn = screen.getByTestId('rail-open-pokedex');
  assert.equal(pokedexBtn.getAttribute('title'), '精灵图鉴');
  const iconSvg = pokedexBtn.querySelector('svg[data-pixel-icon="pokedex"]');
  assert.equal(iconSvg?.getAttribute('viewBox'), '0 0 16 16');
  assert.equal(iconSvg?.getAttribute('shape-rendering'), 'crispEdges');

  // Modal is closed initially, opens on click.
  assert.equal(Boolean(screen.queryByTestId('pokedex-modal')), false);
  fireEvent.click(pokedexBtn);

  const modal = screen.getByTestId('pokedex-modal');
  // 6 collected: #7 杰尼龟 + #8 卡咪龟 + #172 皮丘 + #25 皮卡丘 + #26 雷丘 + #493 阿尔宙斯.
  assert.equal(within(modal).getByTestId('pokedex-collected-count').textContent, '已收录 6 / 1,025');

  // Pre-evolution #7 杰尼龟 and owned #8 卡咪龟 are lit (pure species view without agent names); #4 小火龙 stays silhouetted.
  assert.equal(within(modal).getByTestId('pokedex-entry-7').getAttribute('data-collected'), 'true');
  assert.equal(within(modal).getByTestId('pokedex-entry-8').getAttribute('data-collected'), 'true');
  assert.equal(Boolean(within(modal).queryByTestId('pokedex-entry-owners-8')), false);
  assert.equal(within(modal).getByTestId('pokedex-entry-4').getAttribute('data-collected'), 'false');

  // Switch to 「已收录」 filter: only the 6 collected entries appear.
  fireEvent.click(within(modal).getByTestId('pokedex-filter-collected'));
  assert.equal(within(modal).getByTestId('pokedex-filter-collected').getAttribute('aria-selected'), 'true');
  assert.equal(within(modal).getByTestId('pokedex-grid').children.length, 6);
  assert.ok(within(modal).getByTestId('pokedex-entry-7'));
  assert.ok(within(modal).getByTestId('pokedex-entry-8'));
  assert.ok(within(modal).getByTestId('pokedex-entry-25'));
  assert.ok(within(modal).getByTestId('pokedex-entry-26'));
  assert.ok(within(modal).getByTestId('pokedex-entry-172'));
  assert.ok(within(modal).getByTestId('pokedex-entry-493'));

  // Clicking #8 卡咪龟 opens the lightweight detail panel with full evolution chain and preview button (no agent owner binding).
  fireEvent.click(within(modal).getByTestId('pokedex-entry-8'));
  const detail = within(modal).getByTestId('pokedex-detail-panel');
  assert.equal(Boolean(within(detail).queryByTestId('pokedex-detail-owners')), false);
  assert.equal(
    within(detail).getByTestId('pokedex-detail-evolution').textContent,
    '杰尼龟 → Lv.16 卡咪龟 → Lv.36 水箭龟',
  );
  assert.ok(within(detail).getByTestId('pokedex-preview-evolve-btn'));

  // Clicking #7 杰尼龟 and hitting 「预览进化动画」 launches preview-only PokemonEvolutionModal without closing Pokédex on Escape.
  fireEvent.click(within(modal).getByTestId('pokedex-entry-7'));
  const previewBtn = within(detail).getByTestId('pokedex-preview-evolve-btn');
  fireEvent.click(previewBtn);
  const evoModal = screen.getByTestId('pokemon-evolution-modal');
  assert.ok(within(evoModal).getByTestId('pokemon-evolution-preview-badge'));
  // Pressing Escape while preview is open must NOT dismiss the underlying Pokédex modal.
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.ok(screen.getByTestId('pokedex-modal'));
  // Close preview modal cleanly via its dedicated close button (if still open after Escape).
  const closePreviewBtn = screen.queryByTestId('pokemon-evolution-close-btn');
  if (closePreviewBtn) {
    fireEvent.click(closePreviewBtn);
  }
  assert.equal(Boolean(screen.queryByTestId('pokemon-evolution-modal')), false);
  assert.ok(screen.getByTestId('pokedex-modal'));

  // Clicking #493 阿尔宙斯 (single-stage) shows 无进化形态 and hides preview evolution button.
  fireEvent.click(within(modal).getByTestId('pokedex-entry-493'));
  assert.equal(within(detail).getByTestId('pokedex-detail-evolution').textContent, '无进化形态');
  assert.equal(Boolean(within(detail).queryByTestId('pokedex-detail-owners')), false);
  assert.equal(Boolean(within(detail).queryByTestId('pokedex-preview-evolve-btn')), false);

  // Search by Chinese name & #ID across all 1,025 species.
  fireEvent.click(within(modal).getByTestId('pokedex-filter-all'));
  const searchInput = within(modal).getByTestId('pokedex-search');
  fireEvent.change(searchInput, { target: { value: '#0493' } });
  assert.equal(within(modal).getByTestId('pokedex-grid').children.length, 1);
  assert.ok(within(modal).getByTestId('pokedex-entry-493'));

  fireEvent.change(searchInput, { target: { value: '雷丘' } });
  assert.ok(within(modal).getByTestId('pokedex-entry-26'));
  assert.equal(within(modal).getByTestId('pokedex-entry-26').getAttribute('data-collected'), 'true');
  assert.equal(Boolean(within(modal).queryByTestId('pokedex-entry-owners-26')), false);

  // Escape closes the modal cleanly.
  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(Boolean(screen.queryByTestId('pokedex-modal')), false);
});
