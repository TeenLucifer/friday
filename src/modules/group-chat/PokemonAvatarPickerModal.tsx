import { useEffect, useMemo, useState } from 'react';
import { Check, LayoutGrid, Shuffle } from 'lucide-react';

import {
  getGymBadgeRegionForValue,
  GYM_BADGE_REGIONS,
  parseProjectAvatar,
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
import { PixelBusyMatrix, PixelCloseIcon, PixelSearchIcon } from '@/shared/ui';

export type PokemonAvatarPickerModalProps = {
  open: boolean;
  title?: string;
  mode: 'pokemon-only' | 'project';
  /** Legacy optional prop retained for caller compatibility; picker always displays the full 1,025 Pokédex. */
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

type PokedexEntry = {
  id: number;
  dexLabel: string;
  paddedId: string;
  zhName: string;
  enName: string;
  easterEggTitle: string | null;
  src: string;
  searchLower: string;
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
      searchLower: `${zhName} ${enName} ${easterEggTitle ?? ''} ${dexLabel} ${paddedId} ${id}`.toLowerCase(),
    };
  },
);

/** Universal pixel avatar picker supporting 82 all-generation Gym Badges (in `project` mode) and all 1,025 Pokémon with instant zh-Hans / EN / #ID search. */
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

  const activePokemonId =
    mode === 'project'
      ? (parsedCurrentProject?.kind === 'pokemon' ? parsedCurrentProject.pokemonId : null)
      : currentPokemonId;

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

  const trimmedQuery = query.trim();

  const displayedBadges = useMemo(() => {
    if (mode !== 'project') return [];
    if (!trimmedQuery) return currentRegionGroup.badges;
    return GYM_BADGE_REGIONS.flatMap((region) =>
      region.badges.filter((opt) =>
        matchesAnyFuzzyField(
          [opt.label, opt.key, region.label, region.generation],
          trimmedQuery,
        ),
      ),
    );
  }, [currentRegionGroup.badges, mode, trimmedQuery]);

  const filteredEntries = useMemo(() => {
    if (!trimmedQuery) return ALL_POKEDEX_ENTRIES;
    const strippedHash = trimmedQuery.startsWith('#') ? trimmedQuery.slice(1) : trimmedQuery;
    const numericId = /^\d+$/.test(strippedHash) ? Number.parseInt(strippedHash, 10) : null;

    const scored: Array<{ entry: PokedexEntry; score: number }> = [];
    for (const entry of ALL_POKEDEX_ENTRIES) {
      if (numericId !== null && entry.id === numericId) {
        scored.push({ entry, score: 1100 });
        continue;
      }
      const score = scoreAnyFuzzyField(
        [entry.zhName, entry.enName, entry.easterEggTitle, entry.dexLabel, entry.paddedId, String(entry.id)],
        trimmedQuery,
      );
      if (score > 0) {
        scored.push({ entry, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.entry.id - b.entry.id);
    return scored.map((item) => item.entry);
  }, [trimmedQuery]);

  if (!open) return null;

  const visibleEntries = filteredEntries.slice(0, visibleCount);
  const remainingCount = Math.max(0, filteredEntries.length - visibleEntries.length);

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

  const commitBall = async (ballValue: string) => {
    if (savingKey) return;
    setSavingKey(ballValue);
    setErrorMessage(null);
    try {
      await onSelectProjectAvatar?.(ballValue);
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
      if (mode === 'project') {
        await onSelectProjectAvatar?.(key);
      } else {
        await onSelectPokemon?.(pokemonId);
      }
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '保存头像失败，请重试');
    } finally {
      setSavingKey(null);
    }
  };

  const handleRandomPick = () => {
    if (savingKey) return;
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

  return (
    <div
      data-testid="pokemon-avatar-picker-modal"
      role="dialog"
      aria-modal="true"
      aria-label={resolvedTitle}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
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
                  <LayoutGrid className="h-3.5 w-3.5" />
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
              {ALL_POKEDEX_ENTRIES.length} DEX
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
          {/* Default member collage option (project/group mode only) */}
          {mode === 'project' && (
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
                      <LayoutGrid className="h-3.5 w-3.5" />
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
          )}

          {/* All-Generations Gym Badges (Gen 1 Kanto ～ Gen 9 Paldea) with 9-region switcher (project mode only) */}
          {mode === 'project' && (
            <section data-testid="pokemon-picker-badges-section" className="mb-3 shrink-0 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs font-medium text-foreground">
                    {trimmedQuery ? '匹配道馆徽章' : `${currentRegionGroup.label}道馆徽章`}
                  </span>
                  <span className="font-pixel rounded bg-muted px-1.5 py-0.5 text-[9px] text-muted-foreground">
                    {trimmedQuery
                      ? `${displayedBadges.length} / 82`
                      : `${currentRegionGroup.generation} · ${currentRegionGroup.badges.length}`}
                  </span>
                </div>
                <span className="text-[11px] text-muted-foreground">按项目自动分配道馆徽章</span>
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

              {displayedBadges.length === 0 ? (
                <div className="rounded-md border border-dashed border-border/60 py-3 text-center text-[11px] text-muted-foreground">
                  没有匹配的道馆徽章
                </div>
              ) : (
                <div className="grid max-h-[164px] grid-cols-4 gap-1.5 overflow-y-auto pr-0.5">
                  {displayedBadges.map((opt) => {
                    const isSelected = activeBadgeValue === opt.value;
                    const isSavingThis = savingKey === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        data-testid={`pokemon-picker-badge-${opt.key}`}
                        aria-pressed={isSelected}
                        disabled={Boolean(savingKey)}
                        onClick={() => void commitBall(opt.value)}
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
                          <div className="flex h-6 w-6 items-center justify-center">
                            <PixelBusyMatrix className="h-3.5 w-3.5" />
                          </div>
                        ) : (
                          <ProjectAvatar avatar={opt.value} size="sm" boxClassName="h-6 w-6" />
                        )}
                        <span className="font-pixel-zh w-full truncate text-[11px] leading-none">{opt.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {/* Search & Random toolbar */}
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
                placeholder="搜索中文名（如 杰尼龟 / 皮卡丘）、英文名或编号 #0007…"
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
                  className="grid grid-cols-4 gap-2 sm:grid-cols-5 md:grid-cols-6"
                >
                  {visibleEntries.map((entry) => {
                    const isSelected = activePokemonId === entry.id;
                    const isSavingThis = savingKey === `pokemon:${entry.id}`;
                    return (
                      <button
                        key={entry.id}
                        type="button"
                        data-testid={`pokemon-picker-item-${entry.id}`}
                        aria-pressed={isSelected}
                        disabled={Boolean(savingKey)}
                        title={
                          entry.easterEggTitle
                            ? `${entry.zhName} · ${entry.easterEggTitle} (${entry.enName}) ${entry.dexLabel}`
                            : `${entry.zhName} (${entry.enName}) ${entry.dexLabel}`
                        }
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
        </div>
      </div>
    </div>
  );
}

export default PokemonAvatarPickerModal;
