import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AgentRecord, EvolveAgentResult } from '@/modules/agents/types';

const mockAuthenticatedFetch = vi.fn();
const mockRefreshAgents = vi.fn(async () => [] as AgentRecord[]);
const mockRefreshTemplates = vi.fn(async () => null);
const mockUpdateAgent = vi.fn();
const mockToggleEverstone = vi.fn();
const mockEvolveAgent = vi.fn();
const mockOpenTaskSession = vi.fn();
const mockLaunchTaskTerminal = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockOpenKanban = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockOpenRepoDrawer = vi.fn();

let mockAgentsList: AgentRecord[] = [];
const mockBusySessionIds = new Set<string>();

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true }],
    activeNodeId: 'local',
    activeNode: { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    availableRepos: [],
    openRepoDrawer: mockOpenRepoDrawer,
    setFocusedTask: mockSetFocusedTask,
    workspaceActions: {
      openTaskSession: mockOpenTaskSession,
      launchTaskTerminal: mockLaunchTaskTerminal,
      openTaskFile: mockOpenTaskFile,
      openKanban: mockOpenKanban,
    },
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const wrappedFetch = (...args: unknown[]) => mockAuthenticatedFetch(...args);
  return {
    ...actual,
    authenticatedFetch: wrappedFetch,
    api: createApi(wrappedFetch),
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => mockBusySessionIds,
  useBusySessionIdSetOptional: () => mockBusySessionIds,
}));

vi.mock('@/modules/agents/AgentsContext', () => ({
  useAgentsOptional: () => ({
    agents: mockAgentsList,
    isLoading: false,
    error: null,
    globalTemplate: null,

    isLoadingTemplates: false,
    refreshTemplates: mockRefreshTemplates,
    membersByProjectKey: {},
    getProjectMembers: () => [],
    refreshAgents: mockRefreshAgents,
    createAgent: vi.fn(),
    updateAgent: mockUpdateAgent,
    toggleEverstone: mockToggleEverstone,
    evolveAgent: mockEvolveAgent,

    refreshProjectMembers: vi.fn(),
    addProjectMember: vi.fn(),
    removeProjectMember: vi.fn(),
    closeTask: vi.fn(),
  }),
}));

const { default: PokemonEvolutionModal, EVOLUTION_STAGE_TIMINGS_MS } = await import(
  '@/modules/agents/PokemonEvolutionModal'
);
const {
  default: GlobalAutoEvolutionWatcher,
  buildAutoEvolutionDismissKey,
  DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY,
} = await import('@/modules/agents/GlobalAutoEvolutionWatcher');
const { default: TeamBoard } = await import('@/modules/agents/TeamBoard');
const { default: AgentDetailDrawer } = await import('@/modules/agents/AgentDetailDrawer');
const {
  __resetMegaVariantStoreForTests,
  setPreferredShinyVariant,
} = await import('@/shared/megaVariantStore');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeAgent(overrides: Partial<AgentRecord> = {}): AgentRecord {
  return {
    id: 'agent-1',
    nodeId: 'local',
    nodeName: 'MacBook',
    name: '工程 1 号',
    isCoordinator: false,
    provider: 'agy',
    sessionId: 'sess-1',
    avatarPokemonId: 7, // 杰尼龟 -> #8 卡咪龟 @ Lv.16
    workspaceDir: '/tmp/agent-1',
    launchCwd: '/tmp/agent-1',
    status: 'active',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    projects: [],
    archivedProjects: [],
    assignedTasks: [],
    alive: true,
    busy: false,
    expTokens: 9_800_000, // 4,900 EXP -> Lv.16 (18 * 16^2 = 4,608, 18 * 17^2 = 5,202)
    exp: 4900,
    level: 16,
    currentLevelExp: 4608,
    nextLevelExp: 5202,
    levelProgressPct: 49,
    isMaxLevel: false,
    everstone: false,
    availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
    ...overrides,
  };
}

beforeEach(() => {
  mockAgentsList = [];
  mockAuthenticatedFetch.mockReset();
  mockRefreshAgents.mockClear();
  mockRefreshTemplates.mockClear();
  mockUpdateAgent.mockReset();
  mockToggleEverstone.mockReset();
  mockEvolveAgent.mockReset();
  __resetMegaVariantStoreForTests();
  try {
    window.localStorage?.removeItem('friday.pokemonEvolutionMuted');
  } catch {
    // ignore
  }
  try {
    window.sessionStorage?.removeItem(DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY);
  } catch {
    // ignore
  }
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

test('TeamBoard renders Lv badges (including Lv.100 gold), EXP bars, and evolve trigger button', async () => {
  const readySquirtle = makeAgent({
    id: 'eng-1',
    name: '工程 1 号',
    avatarPokemonId: 7,
    level: 16,
    levelProgressPct: 50,
    isMaxLevel: false,
    availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
  });
  const maxLevelArceus = makeAgent({
    id: '_friday',
    name: '星期五',
    isCoordinator: true,
    avatarPokemonId: 493,
    expTokens: 400_000_000,
    exp: 180_000,
    level: 100,
    currentLevelExp: 180_000,
    nextLevelExp: 180_000,
    levelProgressPct: 100,
    isMaxLevel: true,
    availableEvolutions: [],
  });
  mockAgentsList = [readySquirtle, maxLevelArceus];

  mockEvolveAgent.mockResolvedValue({
    ok: true,
    agent: { ...readySquirtle, avatarPokemonId: 8, availableEvolutions: [] },
    fromPokemonId: 7,
    toPokemonId: 8,
  } satisfies EvolveAgentResult);

  // 1) TeamBoard cards
  const { unmount } = render(<TeamBoard />);

  const lv16Badge = screen.getByTestId('team-card-level-eng-1');
  assert.equal(lv16Badge.textContent, 'LV.16');
  assert.equal(lv16Badge.getAttribute('data-max-level'), 'false');

  const lv100Badge = screen.getByTestId('team-card-level-_friday');
  assert.equal(lv100Badge.textContent, 'LV.100');
  assert.equal(lv100Badge.getAttribute('data-max-level'), 'true');

  const expBar = screen.getByTestId('team-card-exp-bar-eng-1');
  assert.equal(expBar.getAttribute('aria-valuenow'), '50');

  // Ready agent shows ✨ 进化 button; max-level non-evolving agent does not.
  const evolveBtn = screen.getByTestId('team-card-evolve-eng-1');
  assert.ok(evolveBtn.textContent?.includes('进化'));
  assert.equal(screen.queryByTestId('team-card-evolve-_friday'), null);

  // Clicking ✨ 进化 opens PokemonEvolutionModal directly without opening the detail drawer.
  fireEvent.click(evolveBtn);
  assert.ok(screen.getByTestId('pokemon-evolution-modal'));
  assert.equal(screen.queryByTestId('agent-detail-drawer'), null);
  await waitFor(() => {
    assert.equal(mockEvolveAgent.mock.calls.length, 1);
    assert.deepEqual(mockEvolveAgent.mock.calls[0], ['eng-1', 8, 'local']);
  });

  unmount();
});

test('AgentDetailDrawer locks partner avatar, hides evolution previews when below threshold, and shows live evolve button only when eligible', async () => {
  const lowLevelSquirtle = makeAgent({
    id: 'agent-low',
    name: '新手杰尼',
    avatarPokemonId: 7,
    expTokens: 1_000_000, // 500 EXP -> Lv.5 (18 * 5^2 = 450, 18 * 6^2 = 648)
    exp: 500,
    level: 5,
    currentLevelExp: 450,
    nextLevelExp: 648,
    levelProgressPct: 25,
    everstone: false,
    availableEvolutions: [],
  });

  mockAuthenticatedFetch.mockImplementation(async () => jsonResponse({ agent: lowLevelSquirtle }));

  const { unmount } = render(
    <AgentDetailDrawer
      agent={lowLevelSquirtle}
      open
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenWorkspace={vi.fn()}
    />,
  );

  // Manual avatar picker button is gone (lifetime-bound partner).
  assert.equal(screen.queryByTestId('agent-detail-change-avatar'), null);
  assert.ok(screen.getByTestId('agent-detail-avatar'));

  // Partner progression block shows partner name, level, EXP bar, and tokens — no evolution preview or everstone.
  const progressionCard = screen.getByTestId('agent-drawer-progression');
  assert.equal(screen.getByTestId('agent-drawer-partner-name').textContent, '杰尼龟');
  assert.equal(progressionCard.textContent?.includes('伙伴养成'), false);
  assert.equal(screen.getByTestId('agent-drawer-level').textContent, 'LV.5');
  assert.equal(screen.getByTestId('agent-drawer-exp-bar').getAttribute('aria-valuenow'), '25');
  assert.ok(screen.getByTestId('agent-drawer-exp-summary').textContent?.includes('500 / 648 EXP'));
  assert.ok(screen.getByTestId('agent-drawer-exp-tokens').textContent?.includes('1.00M'));
  assert.equal(screen.queryByTestId('agent-drawer-evo-preview-8'), null);
  assert.equal(screen.queryByTestId('agent-drawer-preview-evolve-btn'), null);
  assert.equal(screen.queryByTestId('agent-drawer-everstone-toggle'), null);
  assert.equal(screen.queryByTestId('agent-drawer-evolve-btn'), null);

  unmount();

  // Eligible partner (Lv.16 Squirtle) shows the live "立即进化" button and launches real evolution modal.
  const readySquirtle = makeAgent({
    id: 'agent-ready',
    name: '达标杰尼',
    avatarPokemonId: 7,
    level: 16,
    availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
  });
  mockAuthenticatedFetch.mockImplementation(async () => jsonResponse({ agent: readySquirtle }));
  mockEvolveAgent.mockResolvedValue({
    ok: true,
    agent: { ...readySquirtle, avatarPokemonId: 8, availableEvolutions: [] },
    fromPokemonId: 7,
    toPokemonId: 8,
  } satisfies EvolveAgentResult);

  render(
    <AgentDetailDrawer
      agent={readySquirtle}
      open
      onClose={vi.fn()}
      onOpenTerminal={vi.fn()}
      onOpenWorkspace={vi.fn()}
    />,
  );

  const evolveBtn = screen.getByTestId('agent-drawer-evolve-btn');
  fireEvent.click(evolveBtn);
  const modal = screen.getByTestId('pokemon-evolution-modal');
  assert.equal(modal.getAttribute('data-preview-only'), 'false');
  await waitFor(() => {
    assert.equal(mockEvolveAgent.mock.calls.length, 1);
    assert.deepEqual(mockEvolveAgent.mock.calls[0], ['agent-ready', 8, 'local']);
  });
});

test('PokemonEvolutionModal plays full 4-stage GBA pixel animation timeline and invokes evolveAgent once', async () => {
  vi.useFakeTimers();

  const squirtle = makeAgent({
    id: 'eng-1',
    name: '工程 1 号',
    avatarPokemonId: 7,
    level: 16,
    availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
  });

  const onConfirmEvolve = vi.fn(async (targetPokemonId: number): Promise<EvolveAgentResult> => ({
    ok: true,
    agent: { ...squirtle, avatarPokemonId: targetPokemonId, availableEvolutions: [] },
    fromPokemonId: 7,
    toPokemonId: targetPokemonId,
  }));
  const onClose = vi.fn();
  const onEvolved = vi.fn();

  render(
    <PokemonEvolutionModal
      open
      agent={squirtle}
      evolutions={squirtle.availableEvolutions!}
      onConfirmEvolve={onConfirmEvolve}
      onClose={onClose}
      onEvolved={onEvolved}
    />,
  );

  // Stage 1 (0 ~ 1.2s): RPG dialog typing + original sprite (#7 杰尼龟).
  const modal = screen.getByTestId('pokemon-evolution-modal');
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage1');
  assert.equal(screen.getByTestId('pokemon-evolution-sprite').getAttribute('data-pokemon-id'), '7');
  assert.equal(onConfirmEvolve.mock.calls.length, 1);
  assert.deepEqual(onConfirmEvolve.mock.calls[0], [8]);

  // Let typewriter finish Stage 1 line (< 1200ms).
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage1');
  assert.equal(
    screen.getByTestId('pokemon-evolution-dialog-text').textContent,
    '什么！？ 工程 1 号 的 杰尼龟 的样子……！',
  );

  // Stage 2 (1.2s ~ 4.3s): white silhouette alternation + converging pixel light orbs.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(EVOLUTION_STAGE_TIMINGS_MS.stage1End - 900 + 50);
  });
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage2');
  assert.ok(screen.getByTestId('pokemon-evolution-converge-particles'));
  const stage2Sprite = screen.getByTestId('pokemon-evolution-sprite') as HTMLImageElement;
  assert.ok(stage2Sprite.style.filter.includes('brightness(0) invert(1)'));

  // Advance further inside Stage 2 and verify sprite alternates between #7 and #8.
  const seenIds = new Set<string | null>([stage2Sprite.getAttribute('data-pokemon-id')]);
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(160);
    });
    seenIds.add(screen.getByTestId('pokemon-evolution-sprite').getAttribute('data-pokemon-id'));
  }
  assert.ok(seenIds.has('7') && seenIds.has('8'), 'Stage 2 should alternate between original and evolved silhouettes');

  // Stage 3 (4.3s ~ 4.9s): full white flash + pixel starburst explosion.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(EVOLUTION_STAGE_TIMINGS_MS.stage2End - (1250 + 960) + 50);
  });
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage3');
  assert.ok(screen.getByTestId('pokemon-evolution-flash-overlay'));
  assert.ok(screen.getByTestId('pokemon-evolution-burst-particles'));

  // Stage 4 (4.9s+): enter Stage 4, then let typewriter reveal the full congratulatory dialog.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(EVOLUTION_STAGE_TIMINGS_MS.stage3End - 4350 + 50);
  });
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage4');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  assert.equal(screen.getByTestId('pokemon-evolution-sprite').getAttribute('data-pokemon-id'), '8');
  assert.ok(screen.getByTestId('pokemon-evolution-celebration-stars'));
  assert.equal(
    screen.getByTestId('pokemon-evolution-dialog-text').textContent,
    '恭喜！工程 1 号 的 杰尼龟 进化成了 卡咪龟！',
  );
  assert.equal(onEvolved.mock.calls.length, 1);
  assert.deepEqual(onEvolved.mock.calls[0], [{ fromPokemonId: 7, toPokemonId: 8 }]);

  // Confirm button closes modal cleanly.
  fireEvent.click(screen.getByTestId('pokemon-evolution-confirm-btn'));
  assert.equal(onClose.mock.calls.length, 1);
});

test('PokemonEvolutionModal supports multi-branch selection (Eevee), skip animation, and mute toggle', async () => {
  const eevee = makeAgent({
    id: 'agent-eevee',
    name: '伊布特工',
    avatarPokemonId: 133, // 伊布
    level: 32,
    availableEvolutions: [
      { to: 134, minLevel: 32, trigger: 'item' }, // 水伊布
      { to: 135, minLevel: 32, trigger: 'item' }, // 雷伊布
      { to: 136, minLevel: 32, trigger: 'item' }, // 火伊布
    ],
  });

  const onConfirmEvolve = vi.fn(async () => undefined);

  render(
    <PokemonEvolutionModal
      open
      agent={eevee}
      evolutions={eevee.availableEvolutions!}
      onConfirmEvolve={onConfirmEvolve}
      onClose={vi.fn()}
    />,
  );

  // Multi-branch starts on the branch selection screen before invoking any API.
  const modal = screen.getByTestId('pokemon-evolution-modal');
  assert.equal(modal.getAttribute('data-evolution-stage'), 'select');
  assert.equal(onConfirmEvolve.mock.calls.length, 0);
  // v3.4.4 `087` light-mode shell: unified scrim + light card shell, zero hardcoded navy/slate-800 chrome.
  assert.ok(screen.getByTestId('pokemon-evolution-modal-backdrop').className.includes('bg-[var(--surface-scrim)]'));
  assert.ok(modal.className.includes('bg-[var(--surface-card)]'));
  assert.equal(modal.className.includes('bg-[#141a33]'), false);

  const selector = screen.getByTestId('pokemon-evolution-branch-selector');
  const vaporeonBranch = within(selector).getByTestId('pokemon-evolution-branch-134');
  assert.ok(vaporeonBranch.className.includes('bg-[var(--surface-card)]'));
  assert.ok(vaporeonBranch.innerHTML.includes('text-[var(--gba-gold-text)]'));
  assert.ok(within(selector).getByTestId('pokemon-evolution-branch-135'));
  assert.ok(within(selector).getByTestId('pokemon-evolution-branch-136'));

  // Picking 水伊布 (#134) starts Stage 1 and keeps the deep starry 230px cutscene stage dark.
  fireEvent.click(vaporeonBranch);
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage1');
  assert.ok(screen.getByTestId('pokemon-evolution-stage-canvas').className.includes('#090e26'));
  await waitFor(() => {
    assert.equal(onConfirmEvolve.mock.calls.length, 1);
    assert.deepEqual(onConfirmEvolve.mock.calls[0], [134]);
  });

  // Mute toggle switches aria-label cleanly even when localStorage is unavailable.
  const muteBtn = screen.getByTestId('pokemon-evolution-mute-btn');
  assert.equal(muteBtn.getAttribute('aria-label'), '静音 8-bit 音效');
  fireEvent.click(muteBtn);
  assert.equal(muteBtn.getAttribute('aria-label'), '开启 8-bit 音效');
  fireEvent.click(muteBtn);
  assert.equal(muteBtn.getAttribute('aria-label'), '静音 8-bit 音效');

  // Skip button jumps directly to Stage 4 with the full congratulatory line.
  fireEvent.click(screen.getByTestId('pokemon-evolution-skip-btn'));
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage4');
  assert.equal(screen.getByTestId('pokemon-evolution-sprite').getAttribute('data-pokemon-id'), '134');
  assert.equal(
    screen.getByTestId('pokemon-evolution-dialog-text').textContent,
    '恭喜！伊布特工 的 伊布 进化成了 水伊布！',
  );
});

test('v3.4.4 4-state sprites: online dormant agents stay vivid full color (no grayscale), archived agents gently desaturate, and TeamBoard keeps segmented PixelExpBar', () => {
  const dormantSquirtle = makeAgent({
    id: 'offline-1',
    name: '待命杰尼',
    avatarPokemonId: 7,
    alive: false,
    busy: false,
    level: 13,
    levelProgressPct: 80,
    availableEvolutions: [],
  });
  const archivedCharmander = makeAgent({
    id: 'archived-1',
    name: '归档小火龙',
    avatarPokemonId: 4,
    status: 'archived',
    alive: false,
    busy: false,
    level: 8,
    levelProgressPct: 40,
    availableEvolutions: [],
  });
  mockAgentsList = [dormantSquirtle, archivedCharmander];

  const { unmount } = render(<TeamBoard />);
  const card = screen.getByTestId('team-agent-card-offline-1');
  assert.equal(card.getAttribute('data-agent-status'), 'offline');
  // v3.4.4 4-state sprite rule: online dormant (`!alive` on online node) stays 100% full color, never grayscaled.
  assert.equal(card.querySelector('.grayscale'), null);
  assert.equal(card.querySelector('[data-offline-sprite="false"]') !== null, true);
  assert.ok(screen.getByTestId('team-card-pokeball-offline-1'));
  const expBar = screen.getByTestId('team-card-exp-bar-offline-1');
  assert.equal(expBar.className.includes('absolute'), false);
  assert.ok(expBar.querySelector('[data-pixel-exp-bar="true"]'));

  // Archived agent gets gentle desaturation (`data-offline-sprite="true"`, never monochrome grayscale).
  fireEvent.click(screen.getByTestId('team-archived-toggle'));
  const archivedCard = screen.getByTestId('team-agent-card-archived-1');
  assert.equal(archivedCard.querySelector('.grayscale'), null);
  assert.equal(archivedCard.querySelector('[data-offline-sprite="true"]') !== null, true);
  unmount();
});

test('GlobalAutoEvolutionWatcher opens explicit confirmation without 4.3s auto-commit, supports B/cancel/Everstone/confirm, and writes sessionStorage dedup key', async () => {
  vi.useFakeTimers();

  const store = new Map<string, string>();
  const mockSessionStorage = {
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn((key: string) => {
      store.delete(key);
    }),
    clear: vi.fn(() => store.clear()),
    key: vi.fn((index: number) => Array.from(store.keys())[index] ?? null),
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(window, 'sessionStorage', {
    value: mockSessionStorage,
    configurable: true,
  });

  const everstoneLocked = makeAgent({
    id: 'locked-1',
    name: '戴石杰尼',
    avatarPokemonId: 7,
    level: 18,
    everstone: true,
    availableEvolutions: [],
  });
  const eligibleSquirtle = makeAgent({
    id: 'auto-1',
    name: '自动进化号',
    avatarPokemonId: 7,
    level: 16,
    everstone: false,
    availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
  });
  mockAgentsList = [everstoneLocked, eligibleSquirtle];

  const { rerender } = render(
    <div>
      <input data-testid="typing-input" />
      <GlobalAutoEvolutionWatcher />
    </div>,
  );

  // Modal opens in explicit confirmation stage (never auto-runs stage1 or auto-commits on a timer).
  const modal = screen.getByTestId('pokemon-evolution-modal');
  assert.equal(modal.getAttribute('data-auto-trigger'), 'true');
  assert.equal(modal.getAttribute('data-evolution-stage'), 'confirm');
  assert.ok(screen.getByTestId('pokemon-evolution-start-btn'));
  assert.ok(screen.getByTestId('pokemon-evolution-cancel-btn'));
  assert.ok(screen.getByTestId('pokemon-evolution-everstone-btn'));
  assert.equal(mockEvolveAgent.mock.calls.length, 0);

  // Pressing 'b' while focused inside an input must NOT dismiss the prompt.
  const input = screen.getByTestId('typing-input');
  fireEvent.keyDown(input, { key: 'b' });
  assert.ok(screen.getByTestId('pokemon-evolution-modal'));

  // Waiting well past the legacy 4.3s window MUST NOT auto-commit permanent evolution!
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000);
  });
  assert.equal(modal.getAttribute('data-evolution-stage'), 'confirm');
  assert.equal(mockEvolveAgent.mock.calls.length, 0);

  // Pressing 'B' on window dismisses cleanly without calling evolveAgent.
  fireEvent.keyDown(window, { key: 'B' });
  assert.equal(screen.queryByTestId('pokemon-evolution-modal'), null);
  assert.equal(mockEvolveAgent.mock.calls.length, 0);

  // sessionStorage records the exact dedup key so same level does not re-pop on re-render.
  const expectedKey = buildAutoEvolutionDismissKey(eligibleSquirtle);
  assert.equal(expectedKey, 'local:auto-1:7:16');
  const saved = JSON.parse(store.get(DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY) ?? '[]') as string[];
  assert.ok(saved.includes(expectedKey));

  rerender(
    <div>
      <input data-testid="typing-input" />
      <GlobalAutoEvolutionWatcher />
    </div>,
  );
  assert.equal(screen.queryByTestId('pokemon-evolution-modal'), null);
});

test('GlobalAutoEvolutionWatcher commits evolveAgent ONLY after explicit click on 立即进化, and supports shiny sprites & Everstone', async () => {
  vi.useFakeTimers();

  const store = new Map<string, string>();
  Object.defineProperty(window, 'sessionStorage', {
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size;
      },
    },
    configurable: true,
  });

  const eligible = makeAgent({
    id: 'auto-commit-1',
    name: '闪光进化号',
    avatarPokemonId: 7,
    level: 16,
    everstone: false,
    availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
  });
  setPreferredShinyVariant('local', 'auto-commit-1', 'shiny');
  mockAgentsList = [eligible];
  mockEvolveAgent.mockResolvedValue({
    ok: true,
    agent: { ...eligible, avatarPokemonId: 8, availableEvolutions: [] },
    fromPokemonId: 7,
    toPokemonId: 8,
  } satisfies EvolveAgentResult);

  render(<GlobalAutoEvolutionWatcher />);

  const modal = screen.getByTestId('pokemon-evolution-modal');
  assert.equal(modal.getAttribute('data-evolution-stage'), 'confirm');
  assert.equal(modal.getAttribute('data-shiny'), 'true');
  assert.ok(screen.getByTestId('pokemon-evolution-shiny-badge'));
  assert.equal(
    (screen.getByTestId('pokemon-evolution-confirm-from-sprite') as HTMLImageElement).getAttribute('src'),
    '/avatars/pokemon/7-shiny.png',
  );
  assert.equal(
    (screen.getByTestId('pokemon-evolution-confirm-to-sprite') as HTMLImageElement).getAttribute('src'),
    '/avatars/pokemon/8-shiny.png',
  );
  assert.equal(mockEvolveAgent.mock.calls.length, 0);

  // Explicit click on 立即进化 starts the 4-stage cutscene and commits evolveAgent once.
  fireEvent.click(screen.getByTestId('pokemon-evolution-start-btn'));
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage1');
  assert.equal(mockEvolveAgent.mock.calls.length, 1);
  assert.deepEqual(mockEvolveAgent.mock.calls[0], ['auto-commit-1', 8, 'local']);
  assert.equal(
    (screen.getByTestId('pokemon-evolution-sprite') as HTMLImageElement).getAttribute('src'),
    '/avatars/pokemon/7-shiny.png',
  );

  // Stage 4 reveals shiny evolved sprite (#8-shiny.png) with congratulatory message.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(EVOLUTION_STAGE_TIMINGS_MS.stage3End + 50);
  });
  assert.equal(modal.getAttribute('data-evolution-stage'), 'stage4');
  await act(async () => {
    await vi.advanceTimersByTimeAsync(900);
  });
  assert.equal(screen.getByTestId('pokemon-evolution-sprite').getAttribute('data-pokemon-id'), '8');
  assert.equal(
    (screen.getByTestId('pokemon-evolution-sprite') as HTMLImageElement).getAttribute('src'),
    '/avatars/pokemon/8-shiny.png',
  );
  assert.equal(
    screen.getByTestId('pokemon-evolution-dialog-text').textContent,
    '恭喜！闪光进化号 的 杰尼龟 进化成了 卡咪龟！',
  );
});

test('GlobalAutoEvolutionWatcher defers popup while document is hidden or a modal/Settings dialog is open, then pops once unblocked', async () => {
  vi.useFakeTimers();

  const store = new Map<string, string>();
  Object.defineProperty(window, 'sessionStorage', {
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
      removeItem: (key: string) => store.delete(key),
      clear: () => store.clear(),
      key: (index: number) => Array.from(store.keys())[index] ?? null,
      get length() {
        return store.size;
      },
    },
    configurable: true,
  });

  const eligible = makeAgent({
    id: 'defer-1',
    name: '延迟提示号',
    avatarPokemonId: 7,
    level: 16,
    everstone: false,
    availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
  });
  mockAgentsList = [eligible];

  // 1) Deferred while document.hidden === true.
  let hidden = true;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (hidden ? 'hidden' : 'visible') });

  const blocker = document.createElement('div');
  blocker.setAttribute('data-testid', 'settings-modal-dialog');
  document.body.appendChild(blocker);

  try {
    render(<GlobalAutoEvolutionWatcher />);
    assert.equal(screen.queryByTestId('pokemon-evolution-modal'), null);

    // Tab becomes visible, but Settings dialog is still open -> still deferred.
    hidden = false;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1000);
    });
    assert.equal(screen.queryByTestId('pokemon-evolution-modal'), null);

    // Close Settings dialog -> watcher wakes up and opens the confirmation modal!
    blocker.remove();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });
    assert.ok(screen.getByTestId('pokemon-evolution-modal'));
    assert.equal(screen.getByTestId('pokemon-evolution-modal').getAttribute('data-evolution-stage'), 'confirm');
  } finally {
    blocker.remove();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  }
});

test('v3.4.4 P1-1 & P1-2: PokemonEvolutionModal marks data-friday-scrim and jumps straight to static Stage 4 under reduced motion', async () => {
  const prevMatchMedia = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  });

  try {
    const onConfirmEvolve = vi.fn(async (_targetId: number) => undefined);
    const agent = makeAgent({
      id: 'rm-evo-1',
      name: '静帧测试号',
      avatarPokemonId: 7,
      level: 16,
      availableEvolutions: [{ to: 8, minLevel: 16, trigger: 'level-up' }],
    });

    render(
      <PokemonEvolutionModal
        open
        agent={agent}
        evolutions={[{ to: 8, minLevel: 16, trigger: 'level-up' }]}
        onConfirmEvolve={onConfirmEvolve}
        onClose={vi.fn()}
      />,
    );

    const backdrop = screen.getByTestId('pokemon-evolution-modal-backdrop');
    assert.equal(backdrop.getAttribute('data-friday-scrim'), 'true');
    assert.equal(backdrop.getAttribute('data-reduced-motion'), 'true');

    // Immediately enters calm static Stage 4 without 28Hz strobe or typewriter delay.
    const modal = screen.getByTestId('pokemon-evolution-modal');
    assert.equal(modal.getAttribute('data-evolution-stage'), 'stage4');
    assert.equal(screen.getByTestId('pokemon-evolution-sprite').getAttribute('data-pokemon-id'), '8');
    assert.equal(
      screen.getByTestId('pokemon-evolution-dialog-text').textContent,
      '恭喜！静帧测试号 的 杰尼龟 进化成了 卡咪龟！',
    );
    assert.equal(onConfirmEvolve.mock.calls.length, 1);
    assert.equal(onConfirmEvolve.mock.calls[0]?.[0], 8);
    cleanup();

    // Preview mode under reduced motion also lands directly in static Stage 4 with 0 backend commits.
    const onPreviewConfirm = vi.fn(async (_targetId: number) => undefined);
    render(
      <PokemonEvolutionModal
        open
        previewOnly
        agent={agent}
        evolutions={[{ to: 8, minLevel: 16, trigger: 'level-up' }]}
        onConfirmEvolve={onPreviewConfirm}
        onClose={vi.fn()}
      />,
    );
    assert.equal(screen.getByTestId('pokemon-evolution-modal').getAttribute('data-evolution-stage'), 'stage4');
    assert.equal(onPreviewConfirm.mock.calls.length, 0);
    cleanup();

    // Auto-trigger under reduced motion opens explicit confirmation (0 auto-commits even after waiting),
    // and clicking 立即进化 jumps straight to calm static Stage 4.
    vi.useFakeTimers();
    const onAutoCancelCommit = vi.fn(async (_targetId: number) => undefined);
    const onAutoCancel = vi.fn();
    const onAutoClose = vi.fn();
    render(
      <PokemonEvolutionModal
        open
        autoTrigger
        agent={agent}
        evolutions={[{ to: 8, minLevel: 16, trigger: 'level-up' }]}
        onConfirmEvolve={onAutoCancelCommit}
        onCancel={onAutoCancel}
        onClose={onAutoClose}
      />,
    );
    assert.equal(screen.getByTestId('pokemon-evolution-modal').getAttribute('data-evolution-stage'), 'confirm');
    assert.ok(screen.getByTestId('pokemon-evolution-cancel-btn'));
    assert.equal(onAutoCancelCommit.mock.calls.length, 0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    assert.equal(screen.getByTestId('pokemon-evolution-modal').getAttribute('data-evolution-stage'), 'confirm');
    assert.equal(onAutoCancelCommit.mock.calls.length, 0);

    // Pressing B dismisses cleanly with 0 commits.
    fireEvent.keyDown(window, { key: 'b' });
    assert.equal(onAutoCancel.mock.calls.length, 1);
    assert.equal(onAutoClose.mock.calls.length, 1);
    assert.equal(onAutoCancelCommit.mock.calls.length, 0);
    cleanup();

    // Auto-trigger under reduced motion commits immediately upon explicit 立即进化 click and shows calm static Stage 4.
    const onAutoConfirmCommit = vi.fn(async (_targetId: number) => undefined);
    render(
      <PokemonEvolutionModal
        open
        autoTrigger
        agent={agent}
        evolutions={[{ to: 8, minLevel: 16, trigger: 'level-up' }]}
        onConfirmEvolve={onAutoConfirmCommit}
        onClose={vi.fn()}
      />,
    );
    assert.equal(screen.getByTestId('pokemon-evolution-modal').getAttribute('data-evolution-stage'), 'confirm');
    assert.equal(onAutoConfirmCommit.mock.calls.length, 0);

    fireEvent.click(screen.getByTestId('pokemon-evolution-start-btn'));
    assert.equal(screen.getByTestId('pokemon-evolution-modal').getAttribute('data-evolution-stage'), 'stage4');
    assert.equal(screen.getByTestId('pokemon-evolution-sprite').getAttribute('data-pokemon-id'), '8');
    assert.equal(
      screen.getByTestId('pokemon-evolution-dialog-text').textContent,
      '恭喜！静帧测试号 的 杰尼龟 进化成了 卡咪龟！',
    );
    assert.equal(onAutoConfirmCommit.mock.calls.length, 1);
    assert.equal(onAutoConfirmCommit.mock.calls[0]?.[0], 8);
  } finally {
    vi.useRealTimers();
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: prevMatchMedia,
    });
  }
});
