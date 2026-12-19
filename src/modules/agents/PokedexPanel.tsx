import { useMemo, useState } from 'react';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import {
  getPokemonMegaForms,
  hasPokemonShinyForm,
  resolvePokemonShinyForm,
  type PokemonMegaForm,
} from '@shared/pokemonMega';
import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  HERO_MEGA_THEME_STYLES,
  resolveHeroCardMegaTheme,
  type HeroCardMegaTheme,
} from '@/modules/agents/components/heroMegaTheme';
import PokemonEvolutionModal from '@/modules/agents/PokemonEvolutionModal';
import type { AgentRecord } from '@/modules/agents/types';
import {
  getPokemonEasterEggTitle,
  POKEDEX_TOTAL_COUNT,
  POKEMON_CHINESE_NAMES,
  POKEMON_ENGLISH_NAMES,
} from '@/modules/group-chat';
import { scoreAnyFuzzyField } from '@/shared/fuzzySearch';
import { getCurrentSelfPeerId } from '@/shared/nodeRouting';
import { POKEMON_EVOLUTIONS, type PokemonEvolutionEdge } from '@/shared/pokemonEvolution';
import { PixelCloseIcon, PixelSearchIcon, PokemonTypeBadge } from '@/shared/ui';

const POKEDEX_MIN_ID = 1;
const PAGE_SIZE = 80;

type PokedexEntry = {
  id: number;
  dexLabel: string;
  paddedId: string;
  zhName: string;
  enName: string;
  src: string;
};

type PokedexFilterMode = 'all' | 'collected';

function formatPokemonEnglishTitleCase(raw: string): string {
  return raw.toLowerCase().replace(/(^|[\s-])[a-z]/g, (match) => match.toUpperCase());
}

function getMegaFormToggleLabel(form: PokemonMegaForm): string {
  if (form.kind === 'primal') return '原始回归';
  if (form.variant === 'x') return 'Mega X';
  if (form.variant === 'y') return 'Mega Y';
  return 'Mega';
}

function getMegaFormOptionTestId(form: PokemonMegaForm): string {
  if (form.kind === 'primal') return 'pokedex-form-option-primal';
  if (form.variant === 'x') return 'pokedex-form-option-mega-x';
  if (form.variant === 'y') return 'pokedex-form-option-mega-y';
  return 'pokedex-form-option-mega';
}

function getMegaFormActiveButtonClass(form: PokemonMegaForm): string {
  if (form.kind === 'primal') {
    return form.formId === 10077 ? 'bg-cyan-600 text-white' : 'bg-amber-600 text-white';
  }
  return form.variant === 'y' ? 'bg-rose-500 text-white' : 'bg-sky-600 text-white';
}

const DETAIL_PANEL_ACCENT_RING: Record<HeroCardMegaTheme, string> = {
  normal: '',
  'mega-x': 'ring-1 ring-sky-400/60 dark:ring-sky-400/50',
  'mega-y': 'ring-1 ring-rose-400/60 dark:ring-rose-400/50',
  'primal-groudon': 'ring-1 ring-amber-500/65 dark:ring-amber-400/55',
  'primal-kyogre': 'ring-1 ring-cyan-400/65 dark:ring-cyan-400/55',
  'shiny-obsidian': 'ring-1 ring-amber-500/65 dark:ring-amber-400/60',
  'mega-shiny-obsidian': 'ring-1 ring-amber-400/80 dark:ring-amber-300/70',
  'shiny-starlight': 'ring-1 ring-amber-400/65 dark:ring-amber-300/55',
  'mega-shiny-starlight': 'ring-1 ring-fuchsia-400/65 dark:ring-amber-300/65',
};

let cachedPokedexEntries: readonly PokedexEntry[] | null = null;
let cachedEntryById: ReadonlyMap<number, PokedexEntry> | null = null;

function getPokedexMaxId(): number {
  return typeof POKEDEX_TOTAL_COUNT === 'number' && POKEDEX_TOTAL_COUNT > 0 ? POKEDEX_TOTAL_COUNT : 1025;
}

function getAllPokedexEntries(): readonly PokedexEntry[] {
  if (!cachedPokedexEntries) {
    const maxId = getPokedexMaxId();
    cachedPokedexEntries = Array.from({ length: maxId - POKEDEX_MIN_ID + 1 }, (_, index) => {
      const id = POKEDEX_MIN_ID + index;
      const paddedId = String(id).padStart(4, '0');
      const dexLabel = `#${paddedId}`;
      const zhName = POKEMON_CHINESE_NAMES?.[index] ?? dexLabel;
      const enName = POKEMON_ENGLISH_NAMES?.[index] ?? dexLabel;
      return {
        id,
        dexLabel,
        paddedId,
        zhName,
        enName,
        src: `/avatars/pokemon/${id}.png`,
      };
    });
  }
  return cachedPokedexEntries;
}

function getPokedexEntryById(): ReadonlyMap<number, PokedexEntry> {
  if (!cachedEntryById) {
    cachedEntryById = new Map(getAllPokedexEntries().map((entry) => [entry.id, entry]));
  }
  return cachedEntryById;
}

/** Reverse evolution map (`to -> from[]`) precomputed once from `POKEMON_EVOLUTIONS`. */
const PRE_EVOLUTIONS_BY_ID: ReadonlyMap<number, readonly number[]> = (() => {
  const map = new Map<number, number[]>();
  for (const [fromRaw, edges] of Object.entries(POKEMON_EVOLUTIONS)) {
    const fromId = Number.parseInt(fromRaw, 10);
    if (!Number.isInteger(fromId)) continue;
    for (const edge of edges) {
      const existing = map.get(edge.to);
      if (existing) {
        if (!existing.includes(fromId)) existing.push(fromId);
      } else {
        map.set(edge.to, [fromId]);
      }
    }
  }
  return map;
})();

function getZhName(id: number): string {
  return getPokedexEntryById().get(id)?.zhName ?? `#${String(id).padStart(4, '0')}`;
}

/** Collects a Pokémon ID together with all of its pre-evolution ancestor IDs. */
export function collectPreEvolutionAncestors(pokemonId: number, target: Set<number>): void {
  const stack = [pokemonId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (target.has(current)) continue;
    target.add(current);
    const parents = PRE_EVOLUTIONS_BY_ID.get(current);
    if (parents) {
      for (const parentId of parents) {
        if (!target.has(parentId)) {
          stack.push(parentId);
        }
      }
    }
  }
}

/** Formats a concise single-line full evolution chain for any Pokédex ID (e.g. `杰尼龟 → Lv.16 卡咪龟 → Lv.36 水箭龟` or `无进化形态`). */
export function formatPokedexEvolutionChain(pokemonId: number): string {
  // Walk back to the root base form(s) of this species' evolution family.
  const roots: number[] = [];
  const visitedUp = new Set<number>();
  const upStack = [pokemonId];
  while (upStack.length > 0) {
    const cur = upStack.pop()!;
    if (visitedUp.has(cur)) continue;
    visitedUp.add(cur);
    const parents = PRE_EVOLUTIONS_BY_ID.get(cur);
    if (!parents || parents.length === 0) {
      roots.push(cur);
    } else {
      for (const p of parents) upStack.push(p);
    }
  }
  const rootId = roots[0] ?? pokemonId;
  const rootEdges = POKEMON_EVOLUTIONS[rootId] ?? [];
  if (rootEdges.length === 0) {
    return '无进化形态';
  }

  // Build stage-by-stage text from root forward (handles linear 2/3-stage and branching chains cleanly).
  const stages: string[] = [getZhName(rootId)];
  let frontier: number[] = [rootId];
  const visitedDown = new Set<number>([rootId]);

  for (let depth = 0; depth < 3; depth += 1) {
    const nextEdges: PokemonEvolutionEdge[] = [];
    for (const id of frontier) {
      for (const edge of POKEMON_EVOLUTIONS[id] ?? []) {
        if (!visitedDown.has(edge.to)) {
          visitedDown.add(edge.to);
          nextEdges.push(edge);
        }
      }
    }
    if (nextEdges.length === 0) break;

    if (nextEdges.length === 1) {
      const only = nextEdges[0];
      stages.push(`Lv.${only.minLevel} ${getZhName(only.to)}`);
    } else {
      const sorted = [...nextEdges].sort((a, b) => a.minLevel - b.minLevel || a.to - b.to);
      stages.push(
        sorted.map((edge) => `Lv.${edge.minLevel} ${getZhName(edge.to)}`).join(' / '),
      );
    }
    frontier = nextEdges.map((edge) => edge.to);
  }

  return stages.join(' → ');
}

/** Wide-screen Dockview panel displaying the National Pokédex (#0001-#1025) across all Mac + Win agents and pre-evolution lineage. */
export default function PokedexPanel() {
  const agentsCtx = useAgentsOptional();
  const [filterMode, setFilterMode] = useState<PokedexFilterMode>('all');
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [selectedMegaFormId, setSelectedMegaFormId] = useState<number | null>(null);
  const [gridShinyPreview, setGridShinyPreview] = useState(false);
  const [detailShiny, setDetailShiny] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const collectedIds = useMemo(() => {
    const collected = new Set<number>();
    const agents = agentsCtx?.agents ?? [];

    for (const agent of agents) {
      const rawId = agent.avatarPokemonId;
      if (
        typeof rawId !== 'number'
        || !Number.isInteger(rawId)
        || rawId < POKEDEX_MIN_ID
        || rawId > getPokedexMaxId()
      ) {
        continue;
      }
      collectPreEvolutionAncestors(rawId, collected);
    }

    return collected;
  }, [agentsCtx?.agents]);

  const filteredEntries = useMemo(() => {
    const baseList =
      filterMode === 'collected'
        ? getAllPokedexEntries().filter((entry) => collectedIds.has(entry.id))
        : getAllPokedexEntries();
    const trimmed = query.trim();
    if (!trimmed) return baseList;
    const strippedHash = trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
    const numericId = /^\d+$/.test(strippedHash) ? Number.parseInt(strippedHash, 10) : null;

    const scored: Array<{ entry: PokedexEntry; score: number }> = [];
    for (const entry of baseList) {
      if (numericId !== null && entry.id === numericId) {
        scored.push({ entry, score: 1100 });
        continue;
      }
      const dexMeta = getPokemonDexMeta(entry.id);
      const easterEggTitle = getPokemonEasterEggTitle(entry.id);
      const megaForms = getPokemonMegaForms(entry.id);
      const score = scoreAnyFuzzyField(
        [
          entry.zhName,
          entry.enName,
          entry.dexLabel,
          `NO.${entry.paddedId}`,
          entry.paddedId,
          String(entry.id),
          easterEggTitle,
          dexMeta?.genus,
          ...(dexMeta?.types ?? []),
          ...(dexMeta?.abilities ?? []),
          ...megaForms.flatMap((form) => [form.chineseName, form.englishName]),
        ],
        trimmed,
      );
      if (score > 0) {
        scored.push({ entry, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.entry.id - b.entry.id);
    return scored.map((item) => item.entry);
  }, [collectedIds, filterMode, query]);

  const visibleEntries = filteredEntries.slice(0, visibleCount);
  const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);
  const selectedEntry = selectedId !== null ? (getPokedexEntryById().get(selectedId) ?? null) : null;
  const selectedDexMeta = selectedEntry ? getPokemonDexMeta(selectedEntry.id) : null;
  const selectedCollected = selectedEntry ? collectedIds.has(selectedEntry.id) : false;
  const selectedEasterEggTitle = selectedEntry ? getPokemonEasterEggTitle(selectedEntry.id) : null;
  const selectedChain = selectedEntry ? formatPokedexEvolutionChain(selectedEntry.id) : '';
  const selectedEvolutions = selectedEntry ? (POKEMON_EVOLUTIONS[selectedEntry.id] ?? []) : [];
  const selectedMegaForms = selectedEntry ? getPokemonMegaForms(selectedEntry.id) : [];
  const activeMegaForm =
    selectedMegaFormId !== null
      ? (selectedMegaForms.find((form) => form.formId === selectedMegaFormId) ?? null)
      : null;
  const selectedSupportsShiny = selectedEntry ? hasPokemonShinyForm(selectedEntry.id) : false;
  const activeShinyForm =
    selectedEntry && detailShiny && selectedSupportsShiny
      ? resolvePokemonShinyForm(selectedEntry.id, activeMegaForm?.formId ?? null)
      : null;
  const isDetailShiny = Boolean(activeShinyForm);
  const detailTheme = resolveHeroCardMegaTheme(
    activeMegaForm,
    isDetailShiny,
    selectedEntry?.id ?? null,
  );
  const detailThemeStyles = HERO_MEGA_THEME_STYLES[detailTheme];
  const detailSpriteSrc = activeShinyForm
    ? `/avatars/pokemon/${activeShinyForm.spriteFile}`
    : activeMegaForm
      ? `/avatars/pokemon/${activeMegaForm.formId}.png`
      : (selectedEntry?.src ?? '');
  const detailZhName = activeShinyForm
    ? activeShinyForm.chineseName
    : activeMegaForm
      ? activeMegaForm.chineseName
      : (selectedEntry?.zhName ?? '');
  const detailEnName = selectedEntry
    ? activeMegaForm
      ? isDetailShiny
        ? `Shiny ${activeMegaForm.englishName}`
        : activeMegaForm.englishName
      : isDetailShiny
        ? `Shiny ${formatPokemonEnglishTitleCase(selectedEntry.enName)}`
        : formatPokemonEnglishTitleCase(selectedEntry.enName)
    : '';
  const detailTypes =
    activeMegaForm && activeMegaForm.types.length > 0
      ? activeMegaForm.types
      : (selectedDexMeta?.types ?? []);
  const detailAbilities =
    activeMegaForm && activeMegaForm.ability.trim()
      ? [activeMegaForm.ability.trim()]
      : (selectedDexMeta?.abilities ?? []);
  const detailShinyToggleLabel = selectedEntry?.id === 384 ? '黑色' : '闪光';
  const detailFormBadgeLabel = activeMegaForm
    ? activeMegaForm.kind === 'primal'
      ? isDetailShiny
        ? '原始回归 ★'
        : '原始回归'
      : activeMegaForm.variant === 'x'
        ? isDetailShiny
          ? 'MEGA X ★'
          : 'MEGA X'
        : activeMegaForm.variant === 'y'
          ? isDetailShiny
            ? 'MEGA Y ★'
            : 'MEGA Y'
          : isDetailShiny
            ? 'MEGA ★'
            : 'MEGA'
    : isDetailShiny
      ? selectedEntry?.id === 384
        ? '黑色 ★'
        : '闪光 ★'
      : null;
  const detailFormBadgeClassName =
    isDetailShiny && activeMegaForm
      ? 'font-pixel inline-flex shrink-0 items-center bg-gradient-to-r from-amber-400 via-yellow-300 to-rose-500 px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wider text-zinc-950 shadow-sm [clip-path:var(--gba-cut-sm)]'
      : isDetailShiny
        ? 'font-pixel inline-flex shrink-0 items-center bg-gradient-to-r from-zinc-900 via-zinc-800 to-amber-600 px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wider text-amber-200 ring-1 ring-amber-400/55 shadow-sm [clip-path:var(--gba-cut-sm)]'
        : 'font-pixel inline-flex shrink-0 items-center bg-gradient-to-r from-cyan-500 via-fuchsia-500 to-amber-400 px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wider text-white shadow-sm [clip-path:var(--gba-cut-sm)]';
  const previewAgent: AgentRecord | null =
    selectedEntry && selectedEvolutions.length > 0
      ? {
          id: `pokedex-preview-${selectedEntry.id}`,
          nodeId: getCurrentSelfPeerId(),
          name: '图鉴',
          isCoordinator: false,
          provider: 'agy',
          sessionId: null,
          avatarPokemonId: selectedEntry.id,
          workspaceDir: '',
          launchCwd: '',
          status: 'active',
          createdAt: '',
          updatedAt: '',
        }
      : null;

  return (
    <>
      <div
        data-testid="pokedex-board-panel"
        className="friday-gba-page-enter flex h-full min-h-0 flex-col overflow-hidden bg-[var(--surface-chat)]"
      >
        {/* Single-row 66px top toolbar aligned with 062-dex-dark.png */}
        <header className="flex h-[66px] shrink-0 items-center justify-between gap-4 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-[26px]">
          <h1 className="shrink-0 text-[18px] font-semibold tracking-tight text-foreground">精灵图鉴</h1>

          <div className="flex min-w-0 items-center gap-3 sm:gap-5">
            <div
              role="tablist"
              aria-label="图鉴筛选"
              className="inline-flex h-[66px] shrink-0 items-center gap-4 sm:gap-[26px]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === 'all'}
                data-testid="pokedex-filter-all"
                onClick={() => {
                  setFilterMode('all');
                  setVisibleCount(PAGE_SIZE);
                }}
                className={`relative inline-flex h-full items-center text-[15px] transition-colors ${
                  filterMode === 'all'
                    ? 'font-semibold text-foreground after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[3px] after:bg-primary'
                    : 'font-normal text-muted-foreground hover:text-foreground'
                }`}
              >
                全部
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={filterMode === 'collected'}
                data-testid="pokedex-filter-collected"
                onClick={() => {
                  setFilterMode('collected');
                  setVisibleCount(PAGE_SIZE);
                }}
                className={`relative inline-flex h-full items-center text-[15px] transition-colors ${
                  filterMode === 'collected'
                    ? 'font-semibold text-foreground after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[3px] after:bg-primary'
                    : 'font-normal text-muted-foreground hover:text-foreground'
                }`}
              >
                已收录（{collectedIds.size}）
              </button>
            </div>

            <button
              type="button"
              data-testid="pokedex-grid-shiny-toggle"
              aria-pressed={gridShinyPreview}
              title={
                gridShinyPreview
                  ? '当前正在浏览全图鉴闪光形态，点击切回通常形态'
                  : '一键切换全图鉴网格为闪光形态预览'
              }
              onClick={() => {
                const next = !gridShinyPreview;
                setGridShinyPreview(next);
                setDetailShiny(next);
              }}
              className={`inline-flex h-9 shrink-0 items-center gap-1 px-3 text-[13px] transition-colors ${
                gridShinyPreview
                  ? 'friday-gba-card bg-[var(--gba-warm)] font-semibold text-[var(--gba-gold-text)] shadow-sm ring-1 ring-[color:color-mix(in_srgb,var(--gba-gold-fill)_70%,transparent)] dark:bg-gradient-to-r dark:from-zinc-900 dark:via-zinc-800 dark:to-amber-600 dark:text-amber-200 dark:ring-amber-400/70'
                  : 'friday-gba-btn-secondary font-medium text-foreground/80 hover:text-foreground'
              }`}
            >
              <span>闪光</span>
              <span
                aria-hidden="true"
                className={`text-[12px] leading-none ${
                  gridShinyPreview
                    ? 'text-[var(--gba-gold-text)] dark:text-amber-300'
                    : 'text-amber-600 dark:text-amber-400'
                }`}
              >
                ★
              </span>
            </button>

            <div className="relative w-44 sm:w-[244px]">
              <PixelSearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                data-testid="pokedex-search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                placeholder="搜索图鉴…"
                className="friday-gba-input h-10 w-full pl-9 pr-3 text-[14px] text-foreground placeholder:text-muted-foreground/60"
              />
            </div>
          </div>
        </header>

        {/* Centered 1240px 8-Column Grid (145×130px tiles) */}
        <div
          data-testid="pokedex-scroll-container"
          className="min-h-0 flex-1 overflow-y-auto px-6 py-6"
        >
          <div className="mx-auto w-full max-w-[1240px]">
            {visibleEntries.length === 0 ? (
              <div className="flex h-44 items-center justify-center text-sm text-muted-foreground">
                {filterMode === 'collected' && !query.trim()
                  ? '暂无收录'
                  : '无匹配结果'}
              </div>
            ) : (
              <>
                <div
                  data-testid="pokedex-grid"
                  data-shiny-preview={gridShinyPreview ? 'true' : 'false'}
                  className="grid grid-cols-3 gap-[11px] sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-8"
                >
                  {visibleEntries.map((entry) => {
                    const isCollected = collectedIds.has(entry.id);
                    const isSelected = selectedId === entry.id;
                    const tileSpriteSrc = gridShinyPreview
                      ? `/avatars/pokemon/${entry.id}-shiny.png`
                      : entry.src;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        data-testid={`pokedex-entry-${entry.id}`}
                        data-collected={isCollected ? 'true' : 'false'}
                        data-shiny-preview={gridShinyPreview ? 'true' : 'false'}
                        data-selected={isSelected ? 'true' : undefined}
                        aria-pressed={isSelected}
                        onClick={() => {
                          if (entry.id !== selectedId) {
                            setSelectedId(entry.id);
                            setSelectedMegaFormId(null);
                            setDetailShiny(gridShinyPreview);
                            setPreviewOpen(false);
                          }
                        }}
                        className={`friday-gba-card flex min-h-[130px] flex-col items-center justify-center gap-1.5 px-2.5 py-3 text-center transition-colors ${
                          isSelected
                            ? ''
                            : isCollected
                              ? 'bg-[var(--surface-card)] hover:bg-[var(--surface-hover)]'
                              : 'bg-[var(--surface-rail)] hover:bg-[var(--surface-hover)] dark:bg-[var(--surface-sidebar)]'
                        }`}
                      >
                        <span className="font-pixel text-[13px] leading-none text-muted-foreground">
                          NO.{entry.paddedId}
                        </span>
                        <img
                          src={tileSpriteSrc}
                          alt={entry.zhName}
                          loading="lazy"
                          decoding="async"
                          style={{ imageRendering: 'pixelated' }}
                          className={`h-[60px] w-[60px] select-none object-contain [image-rendering:pixelated] ${
                            gridShinyPreview
                              ? isCollected
                                ? 'drop-shadow-[0_1px_3px_rgba(251,191,36,0.45)]'
                                : 'opacity-85 drop-shadow-[0_1px_2px_rgba(251,191,36,0.28)]'
                              : isCollected
                                ? 'drop-shadow-[0_1px_2px_rgba(0,0,0,0.22)]'
                                : 'opacity-25 brightness-0 dark:opacity-20 dark:invert'
                          }`}
                        />
                        <span
                          className={`w-full truncate text-[14px] leading-tight ${
                            isCollected ? 'font-semibold text-foreground' : 'font-normal text-muted-foreground/65'
                          }`}
                        >
                          {entry.zhName}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {remainingCount > 0 && (
                  <div className="mt-5 flex justify-center pb-1">
                    <button
                      type="button"
                      data-testid="pokedex-load-more"
                      onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                      className="friday-gba-btn-secondary h-9 px-4 text-[13px] font-medium"
                    >
                      加载更多 ({remainingCount})
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* Selected Entry Summary Card pinned outside scroll container with full-form + shiny GBA stage */}
        {selectedEntry && (
          <div className="shrink-0 px-6 pb-5 pt-3">
            <div className="mx-auto w-full max-w-[1240px]">
              <div
                data-testid="pokedex-detail-panel"
                data-mega-theme={detailTheme}
                data-mega-active={activeMegaForm ? 'true' : 'false'}
                data-shiny-active={isDetailShiny ? 'true' : 'false'}
                className={`friday-gba-card friday-gba-step-enter flex flex-col gap-4 px-5 py-4 transition-shadow sm:flex-row sm:items-center sm:gap-5 sm:px-[22px] sm:py-[18px] ${DETAIL_PANEL_ACCENT_RING[detailTheme]}`}
              >
                {/* Themed GBA Scanline Form Preview Stage */}
                <div
                  className={`h-[116px] w-[116px] shrink-0 p-[2px] transition-colors [clip-path:var(--gba-cut-sm)] sm:h-[124px] sm:w-[124px] ${detailThemeStyles.outerShell}`}
                >
                  <div
                    data-testid="pokedex-detail-stage"
                    data-mega-theme={detailTheme}
                    data-shiny-active={isDetailShiny ? 'true' : 'false'}
                    className={`relative isolate flex h-full w-full items-center justify-center overflow-hidden [clip-path:var(--gba-cut-sm)] ${detailThemeStyles.stage}`}
                    style={{
                      backgroundImage:
                        'repeating-linear-gradient(0deg, transparent 0px, transparent 3px, var(--hero-scan) 3px, var(--hero-scan) 5px), radial-gradient(ellipse at 50% 60%, var(--hero-s1) 25%, var(--hero-s2) 100%)',
                    }}
                  >
                    <span
                      aria-hidden="true"
                      className={`pointer-events-none absolute -bottom-[36px] left-1/2 h-[56px] w-[170px] -translate-x-1/2 rounded-[50%] border-2 ${detailThemeStyles.platform}`}
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute bottom-[8px] left-1/2 h-[10px] w-[72px] -translate-x-1/2 rounded-[50%] bg-[#152d53]/20 dark:bg-[#091224]/45"
                    />
                    <img
                      data-testid="pokedex-detail-sprite"
                      src={detailSpriteSrc}
                      alt={detailZhName}
                      draggable={false}
                      style={{ imageRendering: 'pixelated' }}
                      className={`relative z-[1] h-[90px] w-[90px] select-none object-contain [image-rendering:pixelated] sm:h-[96px] sm:w-[96px] ${
                        isDetailShiny && activeMegaForm
                          ? '[filter:drop-shadow(0_0_10px_rgba(251,191,36,0.52))_drop-shadow(0_3px_0_rgba(0,0,0,0.45))]'
                          : isDetailShiny
                            ? '[filter:drop-shadow(0_0_8px_rgba(251,191,36,0.38))_drop-shadow(0_3px_0_rgba(0,0,0,0.38))]'
                            : 'drop-shadow-[0_3px_0_rgba(20,36,67,0.2)]'
                      }`}
                    />
                  </div>
                </div>

                <div className="min-w-0 flex-1 space-y-2">
                  {/* Layer 1A: Identity row — NO + Form Name (zh/en) + Mega/Shiny Badge + Easter-egg Gold Title + Collected */}
                  <div className="space-y-1">
                    <div
                      data-testid="pokedex-detail-header-identity"
                      className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1"
                    >
                      <span className="font-pixel text-[13px] text-muted-foreground">
                        NO.{selectedEntry.paddedId}
                      </span>
                      <span
                        data-testid="pokedex-detail-name"
                        className="text-[16px] font-semibold text-foreground"
                      >
                        {detailZhName}
                      </span>
                      {detailEnName && (
                        <span
                          data-testid="pokedex-detail-en-name"
                          className="text-[12px] font-medium text-muted-foreground"
                        >
                          {detailEnName}
                        </span>
                      )}
                      {detailFormBadgeLabel && (
                        <span
                          data-testid="pokedex-detail-form-badge"
                          className={detailFormBadgeClassName}
                        >
                          {detailFormBadgeLabel}
                        </span>
                      )}
                      {selectedEasterEggTitle && (
                        <span
                          data-testid="pokedex-detail-easter-egg"
                          className="shrink-0 text-[14px] font-medium leading-none text-[var(--gba-gold-text)]"
                        >
                          {selectedEasterEggTitle}
                        </span>
                      )}
                      {selectedCollected && (
                        <span className="rounded-sm bg-emerald-500/15 px-1.5 py-0.5 text-[11px] font-medium text-[var(--gba-green)]">
                          已收录
                        </span>
                      )}
                    </div>

                    {/* Layer 1B: Species metadata row — Types + Genus + Abilities */}
                    {(detailTypes.length > 0 || selectedDexMeta?.genus || detailAbilities.length > 0) && (
                      <div
                        data-testid="pokedex-detail-header-meta"
                        className="flex flex-wrap items-center gap-x-2.5 gap-y-1"
                      >
                        {detailTypes.length > 0 && (
                          <span
                            data-testid="pokedex-detail-types"
                            className="inline-flex items-center gap-1"
                          >
                            {detailTypes.map((type) => (
                              <PokemonTypeBadge key={type} type={type} />
                            ))}
                          </span>
                        )}
                        {selectedDexMeta?.genus && (
                          <span
                            data-testid="pokedex-detail-genus"
                            className="text-[13px] text-muted-foreground"
                          >
                            {selectedDexMeta.genus}
                          </span>
                        )}
                        {detailAbilities.length > 0 && (
                          <span
                            data-testid="pokedex-detail-abilities"
                            className="text-[13px] text-muted-foreground"
                          >
                            特性：{detailAbilities.join(' / ')}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Form & Shiny Switcher Controls */}
                  {(selectedMegaForms.length > 0 || selectedSupportsShiny) && (
                    <div
                      data-testid="pokedex-detail-form-controls"
                      className="flex flex-wrap items-center gap-2"
                    >
                      {selectedMegaForms.length > 0 && (
                        <div
                          role="group"
                          aria-label="切换宝可梦形态"
                          data-testid="pokedex-form-toggle"
                          className="friday-gba-card inline-flex shrink-0 items-center gap-0.5 bg-[var(--surface-rail)] p-0.5 dark:bg-[var(--surface-sidebar)]"
                        >
                          <button
                            type="button"
                            data-testid="pokedex-form-option-normal"
                            aria-pressed={activeMegaForm === null}
                            onClick={() => setSelectedMegaFormId(null)}
                            className={`inline-flex h-6 items-center justify-center px-2 text-[11px] font-bold leading-none transition-colors ${
                              activeMegaForm === null
                                ? 'bg-zinc-800 text-white dark:bg-zinc-200 dark:text-zinc-950'
                                : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                            }`}
                          >
                            普通
                          </button>
                          {selectedMegaForms.map((form) => {
                            const active = activeMegaForm?.formId === form.formId;
                            return (
                              <button
                                key={form.formId}
                                type="button"
                                data-testid={getMegaFormOptionTestId(form)}
                                data-form-id={form.formId}
                                aria-pressed={active}
                                onClick={() => setSelectedMegaFormId(form.formId)}
                                className={`inline-flex h-6 items-center justify-center px-2 text-[11px] font-bold leading-none transition-colors ${
                                  active
                                    ? getMegaFormActiveButtonClass(form)
                                    : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                                }`}
                              >
                                {getMegaFormToggleLabel(form)}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      {selectedSupportsShiny && (
                        <div
                          role="group"
                          aria-label="切换闪光形态"
                          data-testid="pokedex-shiny-toggle"
                          className="friday-gba-card inline-flex shrink-0 items-center gap-0.5 bg-[var(--surface-rail)] p-0.5 dark:bg-[var(--surface-sidebar)]"
                        >
                          <button
                            type="button"
                            data-testid="pokedex-shiny-option-normal"
                            aria-pressed={!isDetailShiny}
                            onClick={() => setDetailShiny(false)}
                            className={`inline-flex h-6 min-w-[38px] items-center justify-center px-2 text-[11px] font-bold leading-none transition-colors ${
                              !isDetailShiny
                                ? 'bg-zinc-800 text-white dark:bg-zinc-200 dark:text-zinc-950'
                                : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                            }`}
                          >
                            通常
                          </button>
                          <button
                            type="button"
                            data-testid="pokedex-shiny-option-shiny"
                            aria-pressed={isDetailShiny}
                            onClick={() => setDetailShiny(true)}
                            className={`inline-flex h-6 min-w-[46px] items-center justify-center gap-0.5 px-2 text-[11px] font-bold leading-none transition-colors ${
                              isDetailShiny
                                ? 'bg-gradient-to-r from-zinc-900 via-zinc-800 to-amber-600 text-amber-200'
                                : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                            }`}
                          >
                            <span>{detailShinyToggleLabel}</span>
                            <span
                              aria-hidden="true"
                              className={`text-[10px] ${
                                isDetailShiny ? 'text-amber-300' : 'text-amber-600 dark:text-amber-400'
                              }`}
                            >
                              ★
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Second layer: flavor description + evolution chain */}
                  {selectedDexMeta?.flavorText && (
                    <p
                      data-testid="pokedex-detail-flavor"
                      title={selectedDexMeta.flavorText}
                      className="line-clamp-2 text-[13px] leading-snug text-foreground/80"
                    >
                      {selectedDexMeta.flavorText}
                    </p>
                  )}
                  <div
                    data-testid="pokedex-detail-evolution"
                    className="truncate text-[12px] text-muted-foreground"
                    title={selectedChain}
                  >
                    {selectedChain}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-2.5 self-end sm:self-center">
                  {selectedEvolutions.length > 0 && (
                    <button
                      type="button"
                      data-testid="pokedex-preview-evolve-btn"
                      onClick={() => setPreviewOpen(true)}
                      className="friday-gba-btn-secondary inline-flex h-10 shrink-0 items-center justify-center px-3.5 text-[14px] font-medium"
                    >
                      进化预览
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="收起详情"
                    onClick={() => {
                      setPreviewOpen(false);
                      setSelectedId(null);
                      setSelectedMegaFormId(null);
                      setDetailShiny(gridShinyPreview);
                    }}
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <PixelCloseIcon className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {previewOpen && previewAgent && (
        <PokemonEvolutionModal
          open
          previewOnly
          isShiny={isDetailShiny}
          agent={previewAgent}
          evolutions={selectedEvolutions}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  );
}
