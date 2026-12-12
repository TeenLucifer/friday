import { useMemo, useState } from 'react';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import PokemonEvolutionModal from '@/modules/agents/PokemonEvolutionModal';
import type { AgentRecord } from '@/modules/agents/types';
import {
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
      const score = scoreAnyFuzzyField(
        [
          entry.zhName,
          entry.enName,
          entry.dexLabel,
          entry.paddedId,
          String(entry.id),
          dexMeta?.genus,
          ...(dexMeta?.types ?? []),
          ...(dexMeta?.abilities ?? []),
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

  const ownerAgentByPokemonId = useMemo(() => {
    const map = new Map<number, AgentRecord>();
    const agents = agentsCtx?.agents ?? [];
    for (const agent of agents) {
      if (agent.status === 'archived') continue;
      const rawId = agent.avatarPokemonId;
      if (typeof rawId !== 'number' || !Number.isInteger(rawId)) continue;
      if (!map.has(rawId)) {
        map.set(rawId, agent);
      }
    }
    return map;
  }, [agentsCtx?.agents]);

  const visibleEntries = filteredEntries.slice(0, visibleCount);
  const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);
  const selectedEntry = selectedId !== null ? (getPokedexEntryById().get(selectedId) ?? null) : null;
  const selectedDexMeta = selectedEntry ? getPokemonDexMeta(selectedEntry.id) : null;
  const selectedCollected = selectedEntry ? collectedIds.has(selectedEntry.id) : false;
  const selectedOwnerAgent = selectedEntry ? (ownerAgentByPokemonId.get(selectedEntry.id) ?? null) : null;
  const selectedChain = selectedEntry ? formatPokedexEvolutionChain(selectedEntry.id) : '';
  const selectedEvolutions = selectedEntry ? (POKEMON_EVOLUTIONS[selectedEntry.id] ?? []) : [];
  const previewAgent: AgentRecord | null =
    selectedEntry && selectedEvolutions.length > 0
      ? {
          id: `pokedex-preview-${selectedEntry.id}`,
          nodeId: getCurrentSelfPeerId(),
          name: '图鉴',
          role: '图鉴预览',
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
        {/* Single-row top toolbar aligned with QuotaBoardPanel / TeamBoard */}
        <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-4 py-2.5">
          <h1 className="text-sm font-semibold tracking-tight text-foreground">精灵图鉴</h1>

          <div className="flex flex-wrap items-center gap-3">
            <div
              role="tablist"
              aria-label="图鉴筛选"
              className="inline-flex shrink-0 items-center gap-4"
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
                className={`relative py-1 text-xs font-medium transition-colors ${
                  filterMode === 'all'
                    ? 'text-foreground after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[2px] after:bg-primary'
                    : 'text-muted-foreground hover:text-foreground'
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
                className={`relative py-1 text-xs font-medium transition-colors ${
                  filterMode === 'collected'
                    ? 'text-foreground after:absolute after:bottom-0 after:left-0 after:right-0 after:h-[2px] after:bg-primary'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                已收录（{collectedIds.size}）
              </button>
            </div>

            <div className="relative w-52 sm:w-64">
              <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                data-testid="pokedex-search"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setVisibleCount(PAGE_SIZE);
                }}
                placeholder="搜索图鉴…"
                className="friday-gba-input h-7 w-full pl-8 pr-2.5 text-xs text-foreground placeholder:text-muted-foreground/60"
              />
            </div>
          </div>
        </header>

        {/* Responsive 1..1025 Paginated Grid */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="mx-auto max-w-[1360px]">
            {visibleEntries.length === 0 ? (
              <div className="flex h-44 items-center justify-center text-xs text-muted-foreground">
                {filterMode === 'collected' && !query.trim()
                  ? '暂无收录'
                  : '无匹配结果'}
              </div>
            ) : (
              <>
                <div
                  data-testid="pokedex-grid"
                  className="grid grid-cols-3 gap-2.5 sm:grid-cols-5 md:grid-cols-6 lg:grid-cols-8 xl:grid-cols-10"
                >
                  {visibleEntries.map((entry) => {
                    const isCollected = collectedIds.has(entry.id);
                    const isSelected = selectedId === entry.id;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        data-testid={`pokedex-entry-${entry.id}`}
                        data-collected={isCollected ? 'true' : 'false'}
                        data-selected={isSelected ? 'true' : undefined}
                        aria-pressed={isSelected}
                        onClick={() => {
                          setSelectedId(entry.id);
                          setPreviewOpen(false);
                        }}
                        className={`friday-gba-card flex flex-col items-center gap-1 px-1.5 py-2.5 text-center transition-colors ${
                          isSelected
                            ? ''
                            : isCollected
                              ? 'hover:bg-[var(--surface-hover)]'
                              : 'bg-[var(--surface-sidebar)] hover:bg-[var(--surface-hover)]'
                        }`}
                      >
                        <img
                          src={entry.src}
                          alt={entry.zhName}
                          loading="lazy"
                          decoding="async"
                          style={{ imageRendering: 'pixelated' }}
                          className={`h-10 w-10 select-none object-contain [image-rendering:pixelated] ${
                            isCollected
                              ? 'drop-shadow-[0_1px_2px_rgba(0,0,0,0.22)]'
                              : 'opacity-25 brightness-0 dark:opacity-20 dark:invert'
                          }`}
                        />
                        <span className="font-pixel text-[9px] leading-none text-muted-foreground/75">
                          {entry.dexLabel}
                        </span>
                        <span
                          className={`w-full truncate text-[11px] leading-tight ${
                            isCollected ? 'font-medium text-foreground' : 'text-muted-foreground/65'
                          }`}
                        >
                          {entry.zhName}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {remainingCount > 0 && (
                  <div className="mt-4 flex justify-center pb-1">
                    <button
                      type="button"
                      data-testid="pokedex-load-more"
                      onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                      className="friday-gba-btn-secondary px-4 py-1.5 text-xs font-medium"
                    >
                      加载更多 ({remainingCount})
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        </div>

        {/* Lightweight Selected Entry Detail Bar */}
        {selectedEntry && (
          <div
            data-testid="pokedex-detail-panel"
            className="friday-gba-step-enter shrink-0 border-t border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3"
          >
            <div className="mx-auto flex max-w-[1360px] items-center gap-3">
              <img
                src={selectedEntry.src}
                alt={selectedEntry.zhName}
                style={{ imageRendering: 'pixelated' }}
                className={`h-12 w-12 shrink-0 select-none object-contain [image-rendering:pixelated] ${
                  selectedCollected
                    ? 'drop-shadow-[0_2px_3px_rgba(0,0,0,0.25)]'
                    : 'opacity-25 brightness-0 dark:opacity-20 dark:invert'
                }`}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-pixel text-[10px] text-muted-foreground">
                    {selectedEntry.dexLabel}
                  </span>
                  <span className="text-xs font-semibold text-foreground">
                    {selectedEntry.zhName}
                  </span>
                  {selectedCollected && (
                    <span className="rounded-sm bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
                      已收录
                    </span>
                  )}
                  {selectedDexMeta?.genus && (
                    <span
                      data-testid="pokedex-detail-genus"
                      className="text-[11px] text-muted-foreground"
                    >
                      {selectedDexMeta.genus}
                    </span>
                  )}
                  {selectedDexMeta && selectedDexMeta.types.length > 0 && (
                    <span
                      data-testid="pokedex-detail-types"
                      className="inline-flex items-center gap-1"
                    >
                      {selectedDexMeta.types.map((type) => (
                        <PokemonTypeBadge key={type} type={type} />
                      ))}
                    </span>
                  )}
                  {selectedDexMeta && selectedDexMeta.abilities.length > 0 && (
                    <span
                      data-testid="pokedex-detail-abilities"
                      className="text-[11px] text-muted-foreground"
                    >
                      特性：{selectedDexMeta.abilities.join(' / ')}
                    </span>
                  )}
                </div>
                {selectedDexMeta?.flavorText && (
                  <p
                    data-testid="pokedex-detail-flavor"
                    title={selectedDexMeta.flavorText}
                    className="line-clamp-2 text-[11px] leading-snug text-foreground/85"
                  >
                    {selectedDexMeta.flavorText}
                  </p>
                )}
                <div
                  data-testid="pokedex-detail-evolution"
                  className="truncate text-[11px] text-muted-foreground"
                  title={selectedChain}
                >
                  {selectedChain}
                </div>
              </div>
              {selectedOwnerAgent && (
                <button
                  type="button"
                  data-testid="pokedex-open-agent-detail-btn"
                  onClick={() => {
                    window.dispatchEvent(
                      new CustomEvent('friday:open-workbench-detail', {
                        detail: {
                          kind: 'agent',
                          id: selectedOwnerAgent.id,
                          nodeId: selectedOwnerAgent.nodeId,
                          returnTo: { panel: 'pokedex-board' },
                        },
                      }),
                    );
                  }}
                  className="friday-gba-btn-primary shrink-0 px-3 py-1.5 text-xs"
                >
                  查看员工
                </button>
              )}
              {selectedEvolutions.length > 0 && (
                <button
                  type="button"
                  data-testid="pokedex-preview-evolve-btn"
                  onClick={() => setPreviewOpen(true)}
                  className="friday-gba-btn-secondary shrink-0 px-2.5 py-1.5 text-xs font-medium"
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
                }}
                className="shrink-0 p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                <PixelCloseIcon className="h-3 w-3" />
              </button>
            </div>
          </div>
        )}
      </div>

      {previewOpen && previewAgent && (
        <PokemonEvolutionModal
          open
          previewOnly
          agent={previewAgent}
          evolutions={selectedEvolutions}
          onClose={() => setPreviewOpen(false)}
        />
      )}
    </>
  );
}
