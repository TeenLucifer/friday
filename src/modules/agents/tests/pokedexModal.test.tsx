import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import type { AgentRecord } from '@/modules/agents/types';

const SAMPLE_TEAM_AGENTS: AgentRecord[] = [
  {
    id: 'task-management-ae6060',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '工程 1 号',
    isCoordinator: false,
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
    isCoordinator: false,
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
    isCoordinator: true,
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

    refreshAgents: vi.fn(),
    refreshTemplates: vi.fn(),
    createAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(),
    toggleEverstone: vi.fn(),
    evolveAgent: vi.fn(),
    updateTemplate: vi.fn(),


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
const { PokedexPanel, formatPokedexEvolutionChain } = await import('@/modules/agents');

afterEach(() => {
  cleanup();
});

test('PokedexPanel renders full-height workspace panel without modal backdrop, lights up owned Mac+Win Pokémon and pre-evolutions, filters, searches, and previews evolutions', () => {
  assert.equal(formatPokedexEvolutionChain(8), '杰尼龟 → Lv.16 卡咪龟 → Lv.36 水箭龟');
  assert.equal(formatPokedexEvolutionChain(493), '无进化形态');

  render(<PokedexPanel />);

  const panel = screen.getByTestId('pokedex-board-panel');
  // Must render as a standalone panel (no modal dialog / overlay / modal close button).
  assert.equal(panel.getAttribute('role'), null);
  assert.equal(screen.queryByTestId('pokedex-modal'), null);
  assert.equal(screen.queryByRole('button', { name: '关闭精灵图鉴' }), null);

  // 6 collected: #7 杰尼龟 + #8 卡咪龟 + #172 皮丘 + #25 皮卡丘 + #26 雷丘 + #493 阿尔宙斯 (redundant title badge removed; count lives on the 已收录 tab).
  assert.equal(within(panel).queryByTestId('pokedex-collected-count'), null);
  assert.equal(within(panel).getByTestId('pokedex-filter-collected').textContent, '已收录（6）');

  // Pre-evolution #7 杰尼龟 and owned #8 卡咪龟 are lit (pure species view without agent names); #4 小火龙 stays silhouetted.
  assert.equal(within(panel).getByTestId('pokedex-entry-7').getAttribute('data-collected'), 'true');
  assert.equal(within(panel).getByTestId('pokedex-entry-8').getAttribute('data-collected'), 'true');
  assert.equal(Boolean(within(panel).queryByTestId('pokedex-entry-owners-8')), false);
  assert.equal(within(panel).getByTestId('pokedex-entry-4').getAttribute('data-collected'), 'false');

  // Switch to 「已收录」 filter: only the 6 collected entries appear.
  fireEvent.click(within(panel).getByTestId('pokedex-filter-collected'));
  assert.equal(within(panel).getByTestId('pokedex-filter-collected').getAttribute('aria-selected'), 'true');
  assert.equal(within(panel).getByTestId('pokedex-grid').children.length, 6);
  assert.ok(within(panel).getByTestId('pokedex-entry-7'));
  assert.ok(within(panel).getByTestId('pokedex-entry-8'));
  assert.ok(within(panel).getByTestId('pokedex-entry-25'));
  assert.ok(within(panel).getByTestId('pokedex-entry-26'));
  assert.ok(within(panel).getByTestId('pokedex-entry-172'));
  assert.ok(within(panel).getByTestId('pokedex-entry-493'));

  // v3.4.5 #6: Clicking #8 卡咪龟 opens the detail bar with evolution preview & stats, decoupled from employee「查看员工」button.
  fireEvent.click(within(panel).getByTestId('pokedex-entry-8'));
  const detail = within(panel).getByTestId('pokedex-detail-panel');
  assert.equal(Boolean(within(detail).queryByTestId('pokedex-detail-owners')), false);
  assert.equal(within(detail).queryByTestId('pokedex-open-agent-detail-btn'), null);
  assert.equal(within(detail).queryByText('查看员工'), null);
  assert.equal(
    within(detail).getByTestId('pokedex-detail-evolution').textContent,
    '杰尼龟 → Lv.16 卡咪龟 → Lv.36 水箭龟',
  );
  assert.ok(within(detail).getByTestId('pokedex-preview-evolve-btn'));

  // Uncollected Pokémon (#4 小火龙) must NOT show redundant「未收录」text badge.
  fireEvent.click(within(panel).getByTestId('pokedex-filter-all'));
  fireEvent.click(within(panel).getByTestId('pokedex-entry-4'));
  assert.equal(within(detail).queryByText('未收录'), null);
  assert.equal(within(detail).queryByTestId('pokedex-open-agent-detail-btn'), null);
  fireEvent.click(within(panel).getByTestId('pokedex-filter-collected'));

  // Clicking #7 杰尼龟 and hitting 「预览进化动画」 launches preview-only PokemonEvolutionModal cleanly.
  fireEvent.click(within(panel).getByTestId('pokedex-entry-7'));
  const previewBtn = within(detail).getByTestId('pokedex-preview-evolve-btn');
  fireEvent.click(previewBtn);
  const evoModal = screen.getByTestId('pokemon-evolution-modal');
  assert.ok(within(evoModal).getByTestId('pokemon-evolution-preview-badge'));
  const closePreviewBtn = screen.queryByTestId('pokemon-evolution-close-btn');
  if (closePreviewBtn) {
    fireEvent.click(closePreviewBtn);
  }
  assert.equal(Boolean(screen.queryByTestId('pokemon-evolution-modal')), false);
  assert.ok(screen.getByTestId('pokedex-board-panel'));

  // Clicking #493 阿尔宙斯 (single-stage) shows 无进化形态 and hides preview evolution button.
  fireEvent.click(within(panel).getByTestId('pokedex-entry-493'));
  assert.equal(within(detail).getByTestId('pokedex-detail-evolution').textContent, '无进化形态');
  assert.equal(Boolean(within(detail).queryByTestId('pokedex-detail-owners')), false);
  assert.equal(Boolean(within(detail).queryByTestId('pokedex-preview-evolve-btn')), false);

  // Search by Chinese name & #ID across all 1,025 species.
  fireEvent.click(within(panel).getByTestId('pokedex-filter-all'));
  const searchInput = within(panel).getByTestId('pokedex-search');
  fireEvent.change(searchInput, { target: { value: '#0493' } });
  assert.equal(within(panel).getByTestId('pokedex-grid').children.length, 1);
  assert.ok(within(panel).getByTestId('pokedex-entry-493'));

  fireEvent.change(searchInput, { target: { value: '雷丘' } });
  assert.ok(within(panel).getByTestId('pokedex-entry-26'));
  assert.equal(within(panel).getByTestId('pokedex-entry-26').getAttribute('data-collected'), 'true');
  assert.equal(Boolean(within(panel).queryByTestId('pokedex-entry-owners-26')), false);
});

test('SidebarActivityRail opens standalone pokedex-board tab via onOpenPokedexBoard and highlights exclusively when activeDockPanel=pokedex-board', () => {
  const onOpenPokedexBoard = vi.fn();
  const onSelectMode = vi.fn();
  const noop = () => undefined;

  const { rerender } = render(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      activeDockPanel="kanban"
      onSelectMode={onSelectMode}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );

  // Pokédex icon sits directly in Activity Rail with crisp 24x24 pixel rail glyph (v3.4.2).
  const pokedexBtn = screen.getByTestId('rail-open-pokedex');
  assert.equal(pokedexBtn.getAttribute('title'), '精灵图鉴');
  const iconSvg = pokedexBtn.querySelector('svg[data-rail-glyph="true"]');
  assert.equal(iconSvg?.getAttribute('viewBox'), '0 0 24 24');
  assert.equal(iconSvg?.getAttribute('shape-rendering'), 'crispEdges');
  assert.equal(pokedexBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByTestId('rail-active-bar-pokedex'), null);

  // Clicking opens standalone tab via callback without rendering any modal overlay.
  fireEvent.click(pokedexBtn);
  assert.equal(onOpenPokedexBoard.mock.calls.length, 1);
  assert.equal(onSelectMode.mock.calls.length, 0);
  assert.equal(screen.queryByTestId('pokedex-modal'), null);

  // When Dockview activates pokedex-board, ONLY rail-open-pokedex is highlighted.
  rerender(
    <SidebarActivityRail
      activeMode="tasks"
      sidebarVisible
      activeDockPanel="pokedex-board"
      onSelectMode={onSelectMode}
      onOpenPokedexBoard={onOpenPokedexBoard}
      onNewTerminal={noop}
      onToggleSidebar={noop}
    />,
  );
  assert.equal(screen.getByTestId('rail-open-pokedex').getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByTestId('rail-active-bar-pokedex'));
  assert.equal(screen.getByTestId('rail-mode-tasks').getAttribute('aria-pressed'), 'false');
  assert.equal(screen.queryByTestId('rail-active-bar-tasks'), null);
});

test('PokedexPanel displays official genus/types/abilities/flavorText in detail bar and supports searching by type, genus, and ability', () => {
  const arceusMeta = getPokemonDexMeta(493);
  const wartortleMeta = getPokemonDexMeta(8);
  assert.ok(arceusMeta);
  assert.ok(wartortleMeta);

  render(<PokedexPanel />);

  const panel = screen.getByTestId('pokedex-board-panel');
  const searchInput = within(panel).getByTestId('pokedex-search');

  // 1. Search by official ability ("多属性") locates #493 阿尔宙斯 and displays full dex details.
  fireEvent.change(searchInput, { target: { value: '多属性' } });
  const arceusCard = within(panel).getByTestId('pokedex-entry-493');
  fireEvent.click(arceusCard);

  const detail = within(panel).getByTestId('pokedex-detail-panel');
  assert.equal(within(detail).getByTestId('pokedex-detail-genus').textContent, arceusMeta.genus);
  assert.equal(within(detail).getByTestId('pokedex-detail-types').textContent, arceusMeta.types.join(''));
  assert.equal(
    within(detail).getByTestId('pokedex-detail-abilities').textContent,
    `特性：${arceusMeta.abilities.join(' / ')}`,
  );
  const arceusFlavor = within(detail).getByTestId('pokedex-detail-flavor');
  assert.equal(arceusFlavor.textContent, arceusMeta.flavorText);
  assert.equal(arceusFlavor.getAttribute('title'), arceusMeta.flavorText);
  assert.equal(within(detail).getByTestId('pokedex-detail-evolution').textContent, '无进化形态');

  // 2. Search by official genus ("创造宝可梦") matches #493.
  fireEvent.change(searchInput, { target: { value: '创造宝可梦' } });
  assert.ok(within(panel).getByTestId('pokedex-entry-493'));

  // 3. Search by official type ("火" and "龙") matches Fire / Dragon species.
  fireEvent.change(searchInput, { target: { value: '火' } });
  assert.ok(within(panel).getByTestId('pokedex-entry-4'));

  fireEvent.change(searchInput, { target: { value: '龙' } });
  assert.ok(within(panel).getByTestId('pokedex-entry-147'));

  // 4. Clicking #8 卡咪龟 preserves evolution chain + preview button alongside official dex fields.
  fireEvent.change(searchInput, { target: { value: '卡咪龟' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-8'));
  assert.equal(within(detail).getByTestId('pokedex-detail-genus').textContent, wartortleMeta.genus);
  assert.equal(within(detail).getByTestId('pokedex-detail-flavor').textContent, wartortleMeta.flavorText);
  assert.equal(
    within(detail).getByTestId('pokedex-detail-evolution').textContent,
    '杰尼龟 → Lv.16 卡咪龟 → Lv.36 水箭龟',
  );
  assert.ok(within(detail).getByTestId('pokedex-preview-evolve-btn'));
});

test('PokedexPanel C12 + C14: renders 8-col NO.xxxx tiles, shows gold Easter-egg titles in selected summary by ID (493 创世神 / 386 外星人), and preserves search query', () => {
  render(<PokedexPanel />);
  const panel = screen.getByTestId('pokedex-board-panel');
  const grid = within(panel).getByTestId('pokedex-grid');
  assert.ok(grid.className.includes('lg:grid-cols-8'));
  assert.ok(within(panel).getByTestId('pokedex-entry-1').textContent?.includes('NO.0001'));

  const searchInput = within(panel).getByTestId('pokedex-search') as HTMLInputElement;
  fireEvent.change(searchInput, { target: { value: '代欧奇希斯' } });
  const deoxysTile = within(panel).getByTestId('pokedex-entry-386');
  assert.equal(deoxysTile.textContent?.includes('外星人'), false);
  fireEvent.click(deoxysTile);

  const detail = within(panel).getByTestId('pokedex-detail-panel');
  const scrollContainer = within(panel).getByTestId('pokedex-scroll-container');
  assert.equal(scrollContainer.contains(detail), false);
  assert.equal(within(detail).getByTestId('pokedex-detail-easter-egg').textContent, '外星人');
  assert.equal(searchInput.value, '代欧奇希斯');

  fireEvent.change(searchInput, { target: { value: '493' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-493'));
  assert.equal(within(detail).getByTestId('pokedex-detail-easter-egg').textContent, '创世神');

  fireEvent.change(searchInput, { target: { value: '8' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-8'));
  assert.equal(within(detail).queryByTestId('pokedex-detail-easter-egg'), null);

  // v3.4.4 `062` light-mode separation: collected tiles use white `--surface-card`, uncollected tiles use recessed `--surface-rail` (#EAF0F7).
  fireEvent.change(searchInput, { target: { value: '' } });
  const collectedTile = within(panel).getByTestId('pokedex-entry-7');
  const uncollectedTile = within(panel).getByTestId('pokedex-entry-1');
  assert.equal(collectedTile.getAttribute('data-collected'), 'true');
  assert.equal(uncollectedTile.getAttribute('data-collected'), 'false');
  assert.ok(collectedTile.className.includes('bg-[var(--surface-card)]'));
  assert.ok(uncollectedTile.className.includes('bg-[var(--surface-rail)]'));
});

test('PokedexPanel full-form preview: Charizard 6 forms, Mewtwo 6 forms, Rayquaza 4 forms with 黑色 ★, Primal Groudon/Kyogre & Gardevoir, non-Mega Mew, and auto-reset on species switch', () => {
  render(<PokedexPanel />);
  const panel = screen.getByTestId('pokedex-board-panel');
  const searchInput = within(panel).getByTestId('pokedex-search');

  const getDetailSprite = (detail: HTMLElement) =>
    within(detail).getByTestId('pokedex-detail-sprite') as HTMLImageElement;

  // 1. Charizard (#6): full 6-form matrix (Normal / Shiny / Mega X / Shiny Mega X / Mega Y / Shiny Mega Y).
  fireEvent.click(within(panel).getByTestId('pokedex-entry-6'));
  const detail = within(panel).getByTestId('pokedex-detail-panel');

  // 1a. Normal base
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/6.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('喷火龙');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Charizard');
  expect(within(detail).getByTestId('pokedex-detail-types').textContent).toBe('火飞行');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toContain('猛火');
  expect(within(detail).queryByTestId('pokedex-detail-form-badge')).toBeNull();
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('normal');
  expect(within(detail).getByTestId('pokedex-form-option-normal').getAttribute('aria-pressed')).toBe('true');
  expect(within(detail).getByTestId('pokedex-form-option-mega-x').textContent).toBe('Mega X');
  expect(within(detail).getByTestId('pokedex-form-option-mega-y').textContent).toBe('Mega Y');
  expect(within(detail).getByTestId('pokedex-shiny-option-shiny').textContent).toContain('闪光');

  // 1b. Shiny base (obsidian theme)
  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-shiny'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/6-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('闪光喷火龙');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Shiny Charizard');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('闪光 ★');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('shiny-obsidian');

  // 1c. Shiny Mega X (types -> 火龙, ability -> 硬爪, starlight mega shiny theme)
  fireEvent.click(within(detail).getByTestId('pokedex-form-option-mega-x'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10034-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('闪光超级喷火龙 X');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Shiny Mega Charizard X');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('MEGA X ★');
  expect(within(detail).getByTestId('pokedex-detail-types').textContent).toBe('火龙');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：硬爪');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-shiny-starlight');

  // 1d. Normal Mega X
  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-normal'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10034.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('超级喷火龙 X');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Mega Charizard X');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('MEGA X');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-x');

  // 1e. Normal Mega Y (types -> 火飞行, ability -> 日照, mega-y theme)
  fireEvent.click(within(detail).getByTestId('pokedex-form-option-mega-y'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10035.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('超级喷火龙 Y');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Mega Charizard Y');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('MEGA Y');
  expect(within(detail).getByTestId('pokedex-detail-types').textContent).toBe('火飞行');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：日照');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-y');

  // 1f. Shiny Mega Y (obsidian mega shiny theme)
  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-shiny'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10035-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('闪光超级喷火龙 Y');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Shiny Mega Charizard Y');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('MEGA Y ★');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-shiny-obsidian');

  // 2. Switching to Mewtwo (#150) auto-resets Mega form & shiny state (no stale #6 form leak).
  fireEvent.change(searchInput, { target: { value: '#0150' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-150'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/150.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('超梦');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Mewtwo');
  expect(detail.getAttribute('data-mega-active')).toBe('false');
  expect(detail.getAttribute('data-shiny-active')).toBe('false');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('normal');

  fireEvent.click(within(detail).getByTestId('pokedex-form-option-mega-x'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10043.png');
  expect(within(detail).getByTestId('pokedex-detail-types').textContent).toBe('超能力格斗');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：不屈之心');

  fireEvent.click(within(detail).getByTestId('pokedex-form-option-mega-y'));
  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-shiny'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10044-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('闪光超级超梦 Y');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Shiny Mega Mewtwo Y');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：不眠');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-shiny-starlight');

  // 3. Rayquaza (#384): 4 forms with iconic 黑色 ★ label and Obsidian Black & Gold themes.
  fireEvent.change(searchInput, { target: { value: '#0384' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-384'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/384.png');
  expect(within(detail).getByTestId('pokedex-shiny-option-shiny').textContent).toContain('黑色');
  expect(within(detail).queryByTestId('pokedex-form-option-mega-x')).toBeNull();
  expect(within(detail).getByTestId('pokedex-form-option-mega').textContent).toBe('Mega');

  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-shiny'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/384-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('黑色烈空坐');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Shiny Rayquaza');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('黑色 ★');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('shiny-obsidian');

  fireEvent.click(within(detail).getByTestId('pokedex-form-option-mega'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10079-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('黑色超级烈空坐');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Shiny Mega Rayquaza');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('MEGA ★');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：德尔塔气流');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-shiny-obsidian');

  // 4. Primal Reversion: Groudon (#383) & Kyogre (#382), plus Mega Gardevoir (#282).
  fireEvent.change(searchInput, { target: { value: '#0383' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-383'));
  expect(within(detail).getByTestId('pokedex-form-option-primal').textContent).toBe('原始回归');
  fireEvent.click(within(detail).getByTestId('pokedex-form-option-primal'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10078.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('原始固拉多');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Primal Groudon');
  expect(within(detail).getByTestId('pokedex-detail-types').textContent).toBe('地面火');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：终结之地');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('原始回归');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('primal-groudon');

  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-shiny'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10078-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('原始回归 ★');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-shiny-obsidian');

  fireEvent.change(searchInput, { target: { value: '#0382' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-382'));
  fireEvent.click(within(detail).getByTestId('pokedex-form-option-primal'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10077.png');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：始源之海');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('primal-kyogre');

  fireEvent.change(searchInput, { target: { value: '#0282' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-282'));
  fireEvent.click(within(detail).getByTestId('pokedex-form-option-mega'));
  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-shiny'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/10051-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('闪光超级沙奈朵');
  expect(within(detail).getByTestId('pokedex-detail-abilities').textContent).toBe('特性：妖精皮肤');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('mega-shiny-obsidian');

  // 5. Non-Mega species (#151 梦幻): hides Mega toggle, supports Shiny toggle with starlight theme.
  fireEvent.change(searchInput, { target: { value: '#0151' } });
  fireEvent.click(within(panel).getByTestId('pokedex-entry-151'));
  expect(within(detail).queryByTestId('pokedex-form-toggle')).toBeNull();
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/151.png');
  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-shiny'));
  expect(getDetailSprite(detail).getAttribute('src')).toBe('/avatars/pokemon/151-shiny.png');
  expect(within(detail).getByTestId('pokedex-detail-name').textContent).toBe('闪光梦幻');
  expect(within(detail).getByTestId('pokedex-detail-en-name').textContent).toBe('Shiny Mew');
  expect(within(detail).getByTestId('pokedex-detail-form-badge').textContent).toBe('闪光 ★');
  expect(within(detail).getByTestId('pokedex-detail-stage').getAttribute('data-mega-theme')).toBe('shiny-starlight');
});

test('PokedexPanel toolbar 闪光 ★ toggle switches full grid to shiny sprites without disrupting collected filter or search, and syncs newly selected detail previews', () => {
  render(<PokedexPanel />);
  const panel = screen.getByTestId('pokedex-board-panel');
  const shinyToggle = within(panel).getByTestId('pokedex-grid-shiny-toggle');
  const grid = within(panel).getByTestId('pokedex-grid');

  const getTileImg = (id: number) =>
    within(panel).getByTestId(`pokedex-entry-${id}`).querySelector('img') as HTMLImageElement;

  // Baseline: normal mode keeps uncollected #1 silhouetted and uses normal sprites.
  expect(shinyToggle.getAttribute('aria-pressed')).toBe('false');
  expect(grid.getAttribute('data-shiny-preview')).toBe('false');
  expect(getTileImg(7).getAttribute('src')).toBe('/avatars/pokemon/7.png');
  expect(getTileImg(1).getAttribute('src')).toBe('/avatars/pokemon/1.png');
  expect(getTileImg(1).className).toContain('brightness-0');

  // Toggle toolbar 闪光 ★ ON: grid switches to shiny sprites and lifts uncollected silhouette so shiny colors are visible.
  fireEvent.click(shinyToggle);
  expect(shinyToggle.getAttribute('aria-pressed')).toBe('true');
  expect(grid.getAttribute('data-shiny-preview')).toBe('true');
  expect(getTileImg(7).getAttribute('src')).toBe('/avatars/pokemon/7-shiny.png');
  expect(getTileImg(1).getAttribute('src')).toBe('/avatars/pokemon/1-shiny.png');
  expect(getTileImg(1).className).not.toContain('brightness-0');
  expect(within(panel).getByTestId('pokedex-entry-1').getAttribute('data-collected')).toBe('false');

  // Collected filter still works accurately in shiny grid mode (6 collected entries, all rendered with shiny sprites).
  fireEvent.click(within(panel).getByTestId('pokedex-filter-collected'));
  expect(within(panel).getByTestId('pokedex-grid').children.length).toBe(6);
  expect(getTileImg(493).getAttribute('src')).toBe('/avatars/pokemon/493-shiny.png');

  // Clicking an entry while grid shiny preview is ON opens detail already in shiny mode.
  fireEvent.click(within(panel).getByTestId('pokedex-entry-493'));
  const detail = within(panel).getByTestId('pokedex-detail-panel');
  expect(detail.getAttribute('data-shiny-active')).toBe('true');
  expect(within(detail).getByTestId('pokedex-detail-sprite').getAttribute('src')).toBe('/avatars/pokemon/493-shiny.png');

  // Toggling detail back to 通常 does NOT turn off the global shiny grid preview.
  fireEvent.click(within(detail).getByTestId('pokedex-shiny-option-normal'));
  expect(detail.getAttribute('data-shiny-active')).toBe('false');
  expect(within(detail).getByTestId('pokedex-detail-sprite').getAttribute('src')).toBe('/avatars/pokemon/493.png');
  expect(shinyToggle.getAttribute('aria-pressed')).toBe('true');
  expect(getTileImg(493).getAttribute('src')).toBe('/avatars/pokemon/493-shiny.png');

  // Search works seamlessly in shiny grid mode (including searching Mega form names).
  fireEvent.click(within(panel).getByTestId('pokedex-filter-all'));
  const searchInput = within(panel).getByTestId('pokedex-search');
  fireEvent.change(searchInput, { target: { value: '超级喷火龙' } });
  expect(getTileImg(6).getAttribute('src')).toBe('/avatars/pokemon/6-shiny.png');

  // Toggling toolbar 闪光 ★ OFF restores normal grid & detail sprites.
  fireEvent.click(shinyToggle);
  expect(shinyToggle.getAttribute('aria-pressed')).toBe('false');
  expect(getTileImg(6).getAttribute('src')).toBe('/avatars/pokemon/6.png');
  expect(detail.getAttribute('data-shiny-active')).toBe('false');
});
