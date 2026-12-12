import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Shuffle } from 'lucide-react';

import { getPokemonDexMeta } from '@shared/pokemonDexData';
import {
  getGymBadgeRegionForValue,
  GYM_BADGE_OPTIONS,
  GYM_BADGE_REGIONS,
  LEAGUE_BADGE_OPTION,
  parseProjectAvatar,
  PIXEL_BALL_OPTIONS,
  PIXEL_ITEM_OPTIONS,
  PIXEL_STONE_OPTIONS,
  PIXEL_TYPE_OPTIONS,
  ProjectAvatar,
  type GymBadgeRegionKey,
} from '@/modules/group-chat/GroupChatAvatar';
import {
  getPokemonEasterEggTitle,
  POKEDEX_MAX_ID,
  POKEDEX_MIN_ID,
} from '@/modules/group-chat/pokemonAvatars';
import { POKEMON_CHINESE_NAMES } from '@/modules/group-chat/pokemonChineseNames';
import { POKEMON_ENGLISH_NAMES } from '@/modules/group-chat/pokemonEnglishNames';
import { matchesAnyFuzzyField, scoreAnyFuzzyField } from '@/shared/fuzzySearch';
import { PixelBusyMatrix, PixelCloseIcon, PixelSearchIcon, PokemonTypeBadge } from '@/shared/ui';

export type PokemonAvatarPickerModalProps = {
  open: boolean;
  title?: string;
  mode: 'pokemon-only' | 'project';
  /** Legacy optional prop retained for caller compatibility; pokemon-only mode always displays the full 1,025 Pokédex. */
  defaultBaseFormOnly?: boolean;
  /** When true, hides the random blind-box button (e.g. mandatory hand-picked starter partner on agent creation). */
  hideRandom?: boolean;
  currentPokemonId?: number | null;
  currentProjectAvatar?: string | null;
  /** Optional project ID / channel ID seed for deterministic default Gym Badge highlight. */
  projectSeed?: string | null;
  onSelectPokemon?: (pokemonId: number) => void | Promise<void>;
  onSelectProjectAvatar?: (avatar: string) => void | Promise<void>;
  onClose: () => void;
};

type ProjectPickerTabKey = 'badges' | 'balls' | 'stones' | 'types' | 'items';

type ProjectEmblemEntry = {
  value: string;
  key: string;
  label: string;
  englishName: string;
  category: ProjectPickerTabKey;
  categoryLabel: string;
  testId: string;
  searchFields: readonly (string | null | undefined)[];
};

type PokedexEntry = {
  id: number;
  dexLabel: string;
  paddedId: string;
  zhName: string;
  enName: string;
  easterEggTitle: string | null;
  src: string;
};

const PAGE_SIZE = 80;

const ALL_POKEDEX_ENTRIES: readonly PokedexEntry[] = Array.from(
  { length: POKEDEX_MAX_ID - POKEDEX_MIN_ID + 1 },
  (_, index) => {
    const id = POKEDEX_MIN_ID + index;
    const paddedId = String(id).padStart(4, '0');
    const dexLabel = `#${paddedId}`;
    const zhName = POKEMON_CHINESE_NAMES[index] ?? dexLabel;
    const enName = POKEMON_ENGLISH_NAMES[index] ?? dexLabel;
    const easterEggTitle = getPokemonEasterEggTitle(id);
    return {
      id,
      dexLabel,
      paddedId,
      zhName,
      enName,
      easterEggTitle,
      src: `/avatars/pokemon/${id}.png`,
    };
  },
);

const POKEDEX_ENTRY_BY_ID: ReadonlyMap<number, PokedexEntry> = new Map(
  ALL_POKEDEX_ENTRIES.map((entry) => [entry.id, entry]),
);

const PROJECT_ITEM_AND_RELIC_ENTRIES: readonly ProjectEmblemEntry[] = [
  ...PIXEL_ITEM_OPTIONS.map((opt) => ({
    value: opt.value,
    key: opt.key,
    label: opt.label,
    englishName: opt.englishName,
    category: 'items' as const,
    categoryLabel: '冒险道具',
    testId: `pokemon-picker-item-emblem-${opt.key}`,
    searchFields: [opt.label, opt.englishName, opt.key, opt.keywords, '冒险道具', '道具', '树果'],
  })),
  {
    value: LEAGUE_BADGE_OPTION.value,
    key: LEAGUE_BADGE_OPTION.key,
    label: LEAGUE_BADGE_OPTION.label,
    englishName: 'League Emblem',
    category: 'items' as const,
    categoryLabel: '冒险道具',
    testId: 'pokemon-picker-badge-league',
    searchFields: [LEAGUE_BADGE_OPTION.label, 'league', '联盟', '冠军', '徽记'],
  },
];

const ALL_PROJECT_EMBLEM_ENTRIES: readonly ProjectEmblemEntry[] = [
  ...GYM_BADGE_REGIONS.flatMap((region) =>
    region.badges.map((opt) => ({
      value: opt.value,
      key: opt.key,
      label: opt.label,
      englishName: opt.key,
      category: 'badges' as const,
      categoryLabel: `${region.label}道馆`,
      testId: `pokemon-picker-badge-${opt.key}`,
      searchFields: [opt.label, opt.key, region.label, region.generation, '道馆徽章'],
    })),
  ),
  ...PIXEL_BALL_OPTIONS.map((opt) => ({
    value: opt.value,
    key: opt.key,
    label: opt.label,
    englishName: opt.englishName,
    category: 'balls' as const,
    categoryLabel: '特色精灵球',
    testId: `pokemon-picker-ball-${opt.key}`,
    searchFields: [opt.label, opt.englishName, opt.key, opt.keywords, '精灵球', '精灵球库'],
  })),
  ...PIXEL_STONE_OPTIONS.map((opt) => ({
    value: opt.value,
    key: opt.key,
    label: opt.label,
    englishName: opt.englishName,
    category: 'stones' as const,
    categoryLabel: '进化石',
    testId: `pokemon-picker-stone-${opt.key}`,
    searchFields: [opt.label, opt.englishName, opt.key, opt.keywords, '进化石', '能量石'],
  })),
  ...PIXEL_TYPE_OPTIONS.map((opt) => ({
    value: opt.value,
    key: opt.key,
    label: opt.label,
    englishName: opt.englishName,
    category: 'types' as const,
    categoryLabel: '属性图标',
    testId: `pokemon-picker-type-${opt.key}`,
    searchFields: [opt.label, opt.englishName, opt.key, opt.keywords, '属性'],
  })),
  ...PROJECT_ITEM_AND_RELIC_ENTRIES,
];

const PROJECT_PICKER_TABS: ReadonlyArray<{
  key: ProjectPickerTabKey;
  label: string;
  count: number;
}> = [
  { key: 'badges', label: '道馆徽章', count: GYM_BADGE_OPTIONS.length },
  { key: 'balls', label: '特色精灵球', count: PIXEL_BALL_OPTIONS.length },
  { key: 'stones', label: '进化石', count: PIXEL_STONE_OPTIONS.length },
  { key: 'types', label: '18 属性', count: PIXEL_TYPE_OPTIONS.length },
  { key: 'items', label: '冒险道具', count: PROJECT_ITEM_AND_RELIC_ENTRIES.length },
];

/** Crisp 16x16 pixel 2x2 collage grid icon for the default group member mosaic option. */
function PixelCollageIcon({ className = 'h-3.5 w-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 12 12"
      shapeRendering="crispEdges"
      aria-hidden="true"
      className={className}
    >
      <rect x="1" y="1" width="4" height="4" fill="currentColor" />
      <rect x="7" y="1" width="4" height="4" fill="currentColor" opacity="0.72" />
      <rect x="1" y="7" width="4" height="4" fill="currentColor" opacity="0.72" />
      <rect x="7" y="7" width="4" height="4" fill="currentColor" />
    </svg>
  );
}

function resolveInitialProjectTab(avatar?: string | null): ProjectPickerTabKey {
  const trimmed = avatar?.trim() || '';
  if (trimmed.startsWith('ball:')) return 'balls';
  if (trimmed.startsWith('stone:')) return 'stones';
  if (trimmed.startsWith('type:')) return 'types';
  if (trimmed.startsWith('item:') || trimmed === LEAGUE_BADGE_OPTION.value) return 'items';
  return 'badges';
}

/**
 * Universal pixel avatar picker:
 * - `project` mode: non-Pokémon pixel emblem library (Default member mosaic + 82 Gen 1-9 Gym Badges +
 *   22 Poké Balls + 14 Evolution/Power Stones + 18 Type Icons + 13 Classic Adventure Items & Relics).
 *   Pokémon sprites are reserved exclusively for digital agents.
 * - `pokemon-only` mode: full 1,025 National Pokédex with instant zh-Hans / EN / Easter-egg / #ID search.
 */
export function PokemonAvatarPickerModal({
  open,
  title,
  mode,
  hideRandom = false,
  currentPokemonId = null,
  currentProjectAvatar = null,
  projectSeed = null,
  onSelectPokemon,
  onSelectProjectAvatar,
  onClose,
}: PokemonAvatarPickerModalProps) {
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [selectedRegion, setSelectedRegion] = useState<GymBadgeRegionKey | null>(null);
  const [selectedProjectTab, setSelectedProjectTab] = useState<ProjectPickerTabKey | null>(null);
  const [hoveredPokemonId, setHoveredPokemonId] = useState<number | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !savingKey) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, open, savingKey]);

  const hasCustomProjectAvatar = mode === 'project' && Boolean(currentProjectAvatar?.trim());
  const isDefaultCollageSelected = mode === 'project' && !hasCustomProjectAvatar;

  const parsedCurrentProject = useMemo(
    () => (hasCustomProjectAvatar ? parseProjectAvatar(currentProjectAvatar, projectSeed) : null),
    [currentProjectAvatar, hasCustomProjectAvatar, projectSeed],
  );

  const activeProjectAvatarValue = hasCustomProjectAvatar
    ? (parsedCurrentProject?.value ?? currentProjectAvatar?.trim() ?? null)
    : null;

  const activePokemonId = mode === 'pokemon-only' ? currentPokemonId : null;

  const activeBadgeValue =
    mode === 'project' && parsedCurrentProject?.kind === 'badge'
      ? parsedCurrentProject.value
      : null;

  const activeBadgeRegion = useMemo(
    () => getGymBadgeRegionForValue(activeBadgeValue),
    [activeBadgeValue],
  );
  const currentRegionKey = selectedRegion ?? activeBadgeRegion;
  const currentRegionGroup = useMemo(
    () => GYM_BADGE_REGIONS.find((region) => region.key === currentRegionKey) ?? GYM_BADGE_REGIONS[0],
    [currentRegionKey],
  );

  const inferredProjectTab = useMemo(
    () => resolveInitialProjectTab(activeProjectAvatarValue),
    [activeProjectAvatarValue],
  );
  const currentProjectTab = selectedProjectTab ?? inferredProjectTab;

  const trimmedQuery = query.trim();

  const matchedProjectEmblems = useMemo(() => {
    if (mode !== 'project' || !trimmedQuery) return [];
    return ALL_PROJECT_EMBLEM_ENTRIES.filter((entry) =>
      matchesAnyFuzzyField(entry.searchFields, trimmedQuery),
    );
  }, [mode, trimmedQuery]);

  const filteredEntries = useMemo(() => {
    if (mode !== 'pokemon-only') return [];
    if (!trimmedQuery) return ALL_POKEDEX_ENTRIES;
    const strippedHash = trimmedQuery.startsWith('#') ? trimmedQuery.slice(1) : trimmedQuery;
    const numericId = /^\d+$/.test(strippedHash) ? Number.parseInt(strippedHash, 10) : null;

    const scored: Array<{ entry: PokedexEntry; score: number }> = [];
    for (const entry of ALL_POKEDEX_ENTRIES) {
      if (numericId !== null && entry.id === numericId) {
        scored.push({ entry, score: 1100 });
        continue;
      }
      const dexMeta = getPokemonDexMeta(entry.id);
      const score = scoreAnyFuzzyField(
        [
          entry.zhName,
          entry.enName,
          entry.easterEggTitle,
          entry.dexLabel,
          entry.paddedId,
          String(entry.id),
          dexMeta?.genus,
          ...(dexMeta?.types ?? []),
          ...(dexMeta?.abilities ?? []),
        ],
        trimmedQuery,
      );
      if (score > 0) {
        scored.push({ entry, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.entry.id - b.entry.id);
    return scored.map((item) => item.entry);
  }, [mode, trimmedQuery]);

  if (!open) return null;

  const visibleEntries = filteredEntries.slice(0, visibleCount);
  const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);
  const previewPokemonId =
    mode === 'pokemon-only'
      ? (hoveredPokemonId ?? activePokemonId ?? visibleEntries[0]?.id ?? null)
      : null;
  const previewEntry =
    previewPokemonId !== null ? (POKEDEX_ENTRY_BY_ID.get(previewPokemonId) ?? null) : null;
  const previewDexMeta = previewEntry ? getPokemonDexMeta(previewEntry.id) : null;

  const commitDefaultCollage = async () => {
    if (savingKey) return;
    setSavingKey('__default_collage__');
    setErrorMessage(null);
    try {
      await onSelectProjectAvatar?.('');
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '保存头像失败，请重试');
    } finally {
      setSavingKey(null);
    }
  };

  const commitProjectEmblem = async (emblemValue: string) => {
    if (savingKey) return;
    setSavingKey(emblemValue);
    setErrorMessage(null);
    try {
      await onSelectProjectAvatar?.(emblemValue);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '保存头像失败，请重试');
    } finally {
      setSavingKey(null);
    }
  };

  const commitPokemon = async (pokemonId: number) => {
    if (savingKey) return;
    const key = `pokemon:${pokemonId}`;
    setSavingKey(key);
    setErrorMessage(null);
    try {
      await onSelectPokemon?.(pokemonId);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '保存头像失败，请重试');
    } finally {
      setSavingKey(null);
    }
  };

  const handleRandomPick = () => {
    if (savingKey || mode !== 'pokemon-only') return;
    const pool = filteredEntries.length > 0 ? filteredEntries : ALL_POKEDEX_ENTRIES;
    const candidates = pool.length > 1
      ? pool.filter((entry) => entry.id !== activePokemonId)
      : pool;
    const picked = candidates[Math.floor(Math.random() * candidates.length)] ?? pool[0];
    if (picked) {
      void commitPokemon(picked.id);
    }
  };

  const resolvedTitle = title || (mode === 'project' ? '更换项目头像' : '选择宝可梦头像');

  const renderProjectEmblemButton = (
    item: {
      value: string;
      label: string;
      testId: string;
      subtitle?: string;
    },
  ) => {
    const isSelected = activeProjectAvatarValue === item.value;
    const isSavingThis = savingKey === item.value;
    return (
      <button
        key={item.value}
        type="button"
        data-testid={item.testId}
        aria-pressed={isSelected}
        disabled={Boolean(savingKey)}
        onClick={() => void commitProjectEmblem(item.value)}
        className={`relative flex flex-col items-center justify-center gap-1 rounded-lg border px-2 py-2 text-center transition-all ${
          isSelected
            ? 'border-primary bg-primary/10 text-foreground ring-1 ring-primary/40'
            : 'border-border/75 bg-background/80 text-muted-foreground hover:border-primary/45 hover:bg-accent/60 hover:text-foreground'
        } disabled:opacity-50`}
      >
        {isSelected && (
          <span
            aria-hidden="true"
            className="absolute right-1.5 top-1.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-primary text-primary-foreground"
          >
            <Check className="h-2.5 w-2.5" />
          </span>
        )}
        {isSavingThis ? (
          <div className="flex h-7 w-7 items-center justify-center">
            <PixelBusyMatrix className="h-3.5 w-3.5" />
          </div>
        ) : (
          <ProjectAvatar avatar={item.value} size="md" boxClassName="h-7 w-7" />
        )}
        <span className="font-pixel-zh w-full truncate text-[11px] leading-tight">{item.label}</span>
        {item.subtitle && (
          <span className="w-full truncate text-[9px] leading-none text-muted-foreground/75">
            {item.subtitle}
          </span>
        )}
      </button>
    );
  };

  const modalContent = (
    <div
      data-testid="pokemon-avatar-picker-modal"
      role="dialog"
      aria-modal="true"
      aria-label={resolvedTitle}
      className="fixed inset-0 z-[9950] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
      onClick={() => {
        if (!savingKey) onClose();
      }}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border/80 bg-card shadow-xl"
        onClick={(event) => event.stopPropagation()}
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-border/70 px-4 py-3">
          <div className="flex items-center gap-2">
            {mode === 'project' ? (
              isDefaultCollageSelected ? (
                <span
                  aria-hidden="true"
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border/75 bg-muted/60 text-muted-foreground"
                >
                  <PixelCollageIcon className="h-3.5 w-3.5" />
                </span>
              ) : (
                <ProjectAvatar avatar={currentProjectAvatar} seed={projectSeed} size="sm" />
              )
            ) : activePokemonId ? (
              <img
                src={`/avatars/pokemon/${activePokemonId}.png`}
                alt=""
                style={{ imageRendering: 'pixelated' }}
                className="h-6 w-6 object-contain [image-rendering:pixelated]"
              />
            ) : null}
            <h2 className="text-sm font-semibold text-foreground">{resolvedTitle}</h2>
            <span className="font-pixel rounded bg-muted px-1.5 py-0.5 text-[9px] text-muted-foreground">
              {mode === 'project'
                ? `${ALL_PROJECT_EMBLEM_ENTRIES.length} PIXEL`
                : `${ALL_POKEDEX_ENTRIES.length} DEX`}
            </span>
          </div>

          <button
            type="button"
            aria-label="关闭头像选择器"
            disabled={Boolean(savingKey)}
            onClick={onClose}
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-4">
          {mode === 'project' ? (
            <>
              {/* Default member collage option */}
              <div className="mb-3 shrink-0">
                <button
                  type="button"
                  data-testid="pokemon-picker-default-collage"
                  aria-pressed={isDefaultCollageSelected}
                  disabled={Boolean(savingKey)}
                  onClick={() => void commitDefaultCollage()}
                  className={`relative flex w-full items-center justify-between gap-2.5 rounded-lg border px-3 py-2 text-left transition-all ${
                    isDefaultCollageSelected
                      ? 'border-primary bg-primary/10 text-foreground ring-1 ring-primary/40'
                      : 'border-border/75 bg-background/80 text-foreground hover:border-primary/45 hover:bg-accent/60'
                  } disabled:opacity-50`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md border ${
                        isDefaultCollageSelected
                          ? 'border-primary/40 bg-primary/15 text-primary'
                          : 'border-border/70 bg-muted/60 text-muted-foreground'
                      }`}
                    >
                      {savingKey === '__default_collage__' ? (
                        <PixelBusyMatrix className="h-3.5 w-3.5" />
                      ) : (
                        <PixelCollageIcon className="h-3.5 w-3.5" />
                      )}
                    </span>
                    <div className="min-w-0">
                      <div className="text-xs font-medium leading-tight">默认 · 成员宫格</div>
                      <div className="truncate text-[11px] text-muted-foreground">
                        自动拼合群内成员宝可梦 2/3/4 宫格头像
                      </div>
                    </div>
                  </div>
                  {isDefaultCollageSelected && (
                    <span
                      aria-hidden="true"
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground"
                    >
                      <Check className="h-2.5 w-2.5" />
                    </span>
                  )}
                </button>
              </div>

              {/* Search toolbar across all non-Pokémon pixel emblem libraries */}
              <div className="mb-3 flex shrink-0 items-center gap-2">
                <div className="relative flex-1">
                  <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    data-testid="pokemon-picker-search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜索徽章、精灵球、进化石、属性或道具（如 大师球 / 火之石 / 龙 / 神奇糖果）…"
                    className="h-8 w-full rounded-md border border-border/75 bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary/60 focus:outline-none"
                  />
                </div>
              </div>

              {errorMessage && (
                <p data-testid="pokemon-picker-error" className="mb-2 shrink-0 text-xs text-destructive">
                  {errorMessage}
                </p>
              )}

              {/* Category Tabs (strictly non-Pokémon pixel sets; Pokémon reserved for digital agents) */}
              {!trimmedQuery && (
                <div
                  data-testid="project-picker-category-tabs"
                  role="tablist"
                  aria-label="选择像素图标分类"
                  className="mb-3 flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 pb-2.5"
                >
                  {PROJECT_PICKER_TABS.map((tab) => {
                    const isActiveTab = currentProjectTab === tab.key;
                    const containsSelected = Boolean(activeProjectAvatarValue) && inferredProjectTab === tab.key;
                    return (
                      <button
                        key={tab.key}
                        type="button"
                        role="tab"
                        aria-selected={isActiveTab}
                        data-testid={`project-picker-tab-${tab.key}`}
                        onClick={() => setSelectedProjectTab(tab.key)}
                        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors ${
                          isActiveTab
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border/70 bg-background/70 text-muted-foreground hover:border-primary/40 hover:bg-accent/60 hover:text-foreground'
                        }`}
                      >
                        <span>{tab.label}</span>
                        <span className="font-pixel text-[9px] opacity-75">{tab.count}</span>
                        {containsSelected && (
                          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-primary" />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Project Emblem Grid Area */}
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                {trimmedQuery ? (
                  matchedProjectEmblems.length === 0 ? (
                    <div className="flex h-36 items-center justify-center text-xs text-muted-foreground">
                      没有匹配的像素图标，换个关键词试试
                    </div>
                  ) : (
                    <div
                      data-testid="project-picker-search-results"
                      className="grid grid-cols-4 gap-2 sm:grid-cols-5"
                    >
                      {matchedProjectEmblems.map((entry) =>
                        renderProjectEmblemButton({
                          value: entry.value,
                          label: entry.label,
                          testId: entry.testId,
                          subtitle: entry.categoryLabel,
                        }),
                      )}
                    </div>
                  )
                ) : currentProjectTab === 'badges' ? (
                  <section data-testid="pokemon-picker-badges-section" className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-medium text-foreground">
                          {currentRegionGroup.label}道馆徽章
                        </span>
                        <span className="font-pixel rounded bg-muted px-1.5 py-0.5 text-[9px] text-muted-foreground">
                          {currentRegionGroup.generation} · {currentRegionGroup.badges.length}
                        </span>
                      </div>
                      <span className="text-[11px] text-muted-foreground">九大地区 82 枚官方道馆徽章</span>
                    </div>

                    <div
                      data-testid="pokemon-picker-badge-regions"
                      role="tablist"
                      aria-label="选择道馆徽章地区"
                      className="flex flex-wrap items-center gap-1"
                    >
                      {GYM_BADGE_REGIONS.map((region) => {
                        const isActiveRegion = region.key === currentRegionGroup.key;
                        const containsSelectedBadge = Boolean(activeBadgeValue) && activeBadgeRegion === region.key;
                        return (
                          <button
                            key={region.key}
                            type="button"
                            role="tab"
                            aria-selected={isActiveRegion}
                            data-testid={`pokemon-picker-region-${region.key}`}
                            onClick={() => setSelectedRegion(region.key)}
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
                              isActiveRegion
                                ? 'border-primary bg-primary/10 text-primary'
                                : 'border-border/70 bg-background/70 text-muted-foreground hover:border-primary/40 hover:bg-accent/60 hover:text-foreground'
                            }`}
                          >
                            <span>{region.label}</span>
                            {containsSelectedBadge && (
                              <span
                                aria-hidden="true"
                                className="h-1.5 w-1.5 rounded-full bg-primary"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>

                    <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
                      {currentRegionGroup.badges.map((opt) =>
                        renderProjectEmblemButton({
                          value: opt.value,
                          label: opt.label,
                          testId: `pokemon-picker-badge-${opt.key}`,
                        }),
                      )}
                    </div>
                  </section>
                ) : currentProjectTab === 'balls' ? (
                  <section data-testid="project-picker-balls-section" className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">特色精灵球</span>
                      <span className="text-[11px] text-muted-foreground">经典、柑果与特殊精灵球像素库</span>
                    </div>
                    <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
                      {PIXEL_BALL_OPTIONS.map((opt) =>
                        renderProjectEmblemButton({
                          value: opt.value,
                          label: opt.label,
                          testId: `pokemon-picker-ball-${opt.key}`,
                        }),
                      )}
                    </div>
                  </section>
                ) : currentProjectTab === 'stones' ? (
                  <section data-testid="project-picker-stones-section" className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">进化石 & 能量石</span>
                      <span className="text-[11px] text-muted-foreground">进化原石、超级钥石与太晶珠</span>
                    </div>
                    <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
                      {PIXEL_STONE_OPTIONS.map((opt) =>
                        renderProjectEmblemButton({
                          value: opt.value,
                          label: opt.label,
                          testId: `pokemon-picker-stone-${opt.key}`,
                        }),
                      )}
                    </div>
                  </section>
                ) : currentProjectTab === 'types' ? (
                  <section data-testid="project-picker-types-section" className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">18 属性像素图标</span>
                      <span className="text-[11px] text-muted-foreground">全系宝可梦属性徽标</span>
                    </div>
                    <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
                      {PIXEL_TYPE_OPTIONS.map((opt) =>
                        renderProjectEmblemButton({
                          value: opt.value,
                          label: opt.label.replace(/属性$/, ''),
                          testId: `pokemon-picker-type-${opt.key}`,
                        }),
                      )}
                    </div>
                  </section>
                ) : (
                  <section data-testid="project-picker-items-section" className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">经典冒险道具 & 徽记</span>
                      <span className="text-[11px] text-muted-foreground">糖果、图鉴、树果与联盟徽记</span>
                    </div>
                    <div className="grid grid-cols-4 gap-2 sm:grid-cols-5">
                      {PROJECT_ITEM_AND_RELIC_ENTRIES.map((entry) =>
                        renderProjectEmblemButton({
                          value: entry.value,
                          label: entry.label,
                          testId: entry.testId,
                        }),
                      )}
                    </div>
                  </section>
                )}
              </div>
            </>
          ) : (
            <>
              {/* Search & Random toolbar (pokemon-only mode for digital agents) */}
              <div className="mb-3 flex shrink-0 items-center gap-2">
                <div className="relative flex-1">
                  <PixelSearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="text"
                    data-testid="pokemon-picker-search"
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setVisibleCount(PAGE_SIZE);
                    }}
                    placeholder="搜索中文名、属性（如 火 / 超能力）、分类、英文名或编号 #0007…"
                    className="h-8 w-full rounded-md border border-border/75 bg-background pl-8 pr-3 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary/60 focus:outline-none"
                  />
                </div>

                {!hideRandom && (
                  <button
                    type="button"
                    data-testid="pokemon-picker-random"
                    disabled={Boolean(savingKey)}
                    onClick={handleRandomPick}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border/75 bg-background px-3 text-xs font-medium text-foreground transition-colors hover:border-primary/50 hover:bg-accent disabled:opacity-50"
                  >
                    {savingKey ? <PixelBusyMatrix className="h-3 w-3 shrink-0" /> : <Shuffle className="h-3.5 w-3.5 text-primary" />}
                    <span>随机一只</span>
                  </button>
                )}
              </div>

              {errorMessage && (
                <p data-testid="pokemon-picker-error" className="mb-2 shrink-0 text-xs text-destructive">
                  {errorMessage}
                </p>
              )}

              {/* 1,025 Pokédex Grid */}
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                {visibleEntries.length === 0 ? (
                  <div className="flex h-36 items-center justify-center text-xs text-muted-foreground">
                    没有匹配的宝可梦，换个关键词试试
                  </div>
                ) : (
                  <>
                    <div
                      data-testid="pokemon-picker-grid"
                      onMouseLeave={() => setHoveredPokemonId(null)}
                      className="grid grid-cols-4 gap-2 sm:grid-cols-5 md:grid-cols-6"
                    >
                      {visibleEntries.map((entry) => {
                        const isSelected = activePokemonId === entry.id;
                        const isSavingThis = savingKey === `pokemon:${entry.id}`;
                        const dexMeta = getPokemonDexMeta(entry.id);
                        const baseTitle = entry.easterEggTitle
                          ? `${entry.zhName} · ${entry.easterEggTitle} (${entry.enName}) ${entry.dexLabel}`
                          : `${entry.zhName} (${entry.enName}) ${entry.dexLabel}`;
                        const dexTitleLine = dexMeta
                          ? [
                              [dexMeta.genus, dexMeta.types.join('/')].filter(Boolean).join(' · '),
                              dexMeta.flavorText,
                            ]
                              .filter(Boolean)
                              .join(' — ')
                          : '';
                        const cardTitle = dexTitleLine ? `${baseTitle}\n${dexTitleLine}` : baseTitle;
                        return (
                          <button
                            key={entry.id}
                            type="button"
                            data-testid={`pokemon-picker-item-${entry.id}`}
                            aria-pressed={isSelected}
                            disabled={Boolean(savingKey)}
                            title={cardTitle}
                            onMouseEnter={() => setHoveredPokemonId(entry.id)}
                            onFocus={() => setHoveredPokemonId(entry.id)}
                            onClick={() => void commitPokemon(entry.id)}
                            className={`relative flex flex-col items-center gap-1 rounded-lg border px-1.5 py-2 text-center transition-all ${
                              isSelected
                                ? 'border-primary bg-primary/10 text-foreground ring-1 ring-primary/40'
                                : 'border-border/65 bg-background/70 text-foreground/90 hover:border-primary/45 hover:bg-accent/60'
                            } disabled:opacity-50`}
                          >
                            {isSelected && (
                              <span
                                aria-hidden="true"
                                className="absolute right-1 top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-primary text-primary-foreground"
                              >
                                <Check className="h-2.5 w-2.5" />
                              </span>
                            )}
                            {isSavingThis ? (
                              <div className="flex h-9 w-9 items-center justify-center">
                                <PixelBusyMatrix className="h-3.5 w-3.5" />
                              </div>
                            ) : (
                              <img
                                src={entry.src}
                                alt={entry.zhName}
                                loading="lazy"
                                decoding="async"
                                style={{ imageRendering: 'pixelated' }}
                                className="h-9 w-9 select-none object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.22)] [image-rendering:pixelated]"
                              />
                            )}
                            <span className="w-full truncate text-[11px] font-medium leading-tight">
                              {entry.zhName}
                            </span>
                            <span className="font-pixel text-[9px] leading-none text-muted-foreground/75">
                              {entry.dexLabel}
                            </span>
                            {entry.easterEggTitle && (
                              <span
                                data-testid={`pokemon-picker-easter-egg-${entry.id}`}
                                className="max-w-full truncate rounded-sm border border-amber-500/30 bg-amber-500/15 px-1 py-0.5 text-[9px] font-semibold leading-none text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
                              >
                                {entry.easterEggTitle}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {remainingCount > 0 && (
                      <div className="mt-3 flex justify-center pb-1">
                        <button
                          type="button"
                          data-testid="pokemon-picker-load-more"
                          onClick={() => setVisibleCount((prev) => prev + PAGE_SIZE)}
                          className="rounded-md border border-border/75 bg-background px-4 py-1.5 text-xs font-medium text-foreground transition-colors hover:border-primary/45 hover:bg-accent"
                        >
                          加载更多（剩余 {remainingCount} 只）
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Compact Pokédex Preview Bar (follows hover/focus, defaults to selected partner) */}
              {previewEntry && previewDexMeta && (
                <div
                  data-testid="pokemon-picker-dex-preview"
                  className="mt-3 flex shrink-0 items-center gap-2.5 rounded-md border border-border/75 bg-muted/30 px-3 py-2"
                >
                  <img
                    src={previewEntry.src}
                    alt={previewEntry.zhName}
                    style={{ imageRendering: 'pixelated' }}
                    className="h-8 w-8 shrink-0 select-none object-contain [image-rendering:pixelated]"
                  />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-pixel text-[9px] text-muted-foreground">
                        {previewEntry.dexLabel}
                      </span>
                      <span className="text-xs font-semibold text-foreground">
                        {previewEntry.zhName}
                      </span>
                      {previewDexMeta.genus && (
                        <span className="text-[11px] text-muted-foreground">
                          {previewDexMeta.genus}
                        </span>
                      )}
                      {previewDexMeta.types.length > 0 && (
                        <span className="inline-flex items-center gap-1">
                          {previewDexMeta.types.map((type) => (
                            <PokemonTypeBadge key={type} type={type} />
                          ))}
                        </span>
                      )}
                      {previewDexMeta.abilities.length > 0 && (
                        <span className="text-[11px] text-muted-foreground">
                          特性：{previewDexMeta.abilities.join(' / ')}
                        </span>
                      )}
                    </div>
                    {previewDexMeta.flavorText && (
                      <p
                        title={previewDexMeta.flavorText}
                        className="line-clamp-2 text-[11px] leading-snug text-muted-foreground"
                      >
                        {previewDexMeta.flavorText}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}

export default PokemonAvatarPickerModal;
