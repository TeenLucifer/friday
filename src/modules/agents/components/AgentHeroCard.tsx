import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FolderOpen, MessageSquare, Pencil, Zap } from 'lucide-react';

import type { PokemonDexMeta } from '@shared/pokemonDexData';
import {
  hasDualMegaForms,
  hasPokemonShinyForm,
  resolvePokemonShinyForm,
  type PokemonShinyVariant,
} from '@shared/pokemonMega';
import {
  HERO_MEGA_THEME_STYLES,
  resolveHeroCardMegaTheme,
} from '@/modules/agents/components/heroMegaTheme';
import {
  formatCompactTokens,
  type AgentHeroMegaForm,
  type AvailableProviderInfo,
  type ResolvedAgentProgression,
} from '@/modules/agents/types';
import { getPokemonEasterEggTitle, type PokemonAvatarSpec } from '@/modules/group-chat';
import { resolveActiveAgentMegaForm } from '@/shared/megaVariantStore';
import { PixelBusyMatrix, PixelExpBar } from '@/shared/ui';

export const HERO_CARD_CUT_CLIP =
  'polygon(0 8px,4px 8px,4px 4px,8px 4px,8px 0,calc(100% - 8px) 0,calc(100% - 8px) 4px,calc(100% - 4px) 4px,calc(100% - 4px) 8px,100% 8px,100% calc(100% - 8px),calc(100% - 4px) calc(100% - 8px),calc(100% - 4px) calc(100% - 4px),calc(100% - 8px) calc(100% - 4px),calc(100% - 8px) 100%,8px 100%,8px calc(100% - 4px),4px calc(100% - 4px),4px calc(100% - 8px),0 calc(100% - 8px))';

export type SpriteOpaqueBounds = {
  width: number;
  height: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  opaqueWidth: number;
  opaqueHeight: number;
};

export type HeroSpriteLayout = {
  cardHeight: number;
  stageHeight: number;
  imgWidth: number;
  imgHeight: number;
  imgBottom: number;
  imgOffsetX: number;
  visibleWidth: number;
  visibleHeight: number;
  heightRatio: number;
  isCompact: boolean;
};

const DEFAULT_STAGE_INNER_WIDTH = 464;
export const MAX_HERO_CARD_HEIGHT = 678; // Giratina #0487 reference cap (62px bottom breathing room at 1470×842)
const MIN_HERO_CARD_HEIGHT = 420; // Allows compact short viewports (e.g. 1280×600 + expanded RuntimeControlCard) while keeping non-sprite <= 38%
const STANDARD_INFO_HEIGHT = 184;
const TIGHT_INFO_HEIGHT = 172;
const ULTRA_COMPACT_INFO_HEIGHT = 154; // Fits 5 rows (24+18+18+18px EXP+32px actions = 110px) + 44px breathing room
const CARD_FRAME_PADDING = 4; // p-[2px] top + bottom
const HORIZONTAL_SAFE_INSET = 12; // 6px breathing room on each side so tails/ears never clip

const spriteBoundsCache = new Map<string, SpriteOpaqueBounds>();

/**
 * Computes aspect-preserving, zero-clip Hero Card dimensions from a sprite's opaque pixel bounds
 * (alpha >= 128) and the available scroll viewport height. Caps height at `678px` (Giratina
 * reference) and scales non-sprite vertical space (<= 40% of card height) down to compact
 * viewports (including `1280×600`) so all 4 bottom actions stay reachable on the first screen
 * while keeping visible sprite height >= 60%.
 */
export function computeHeroSpriteLayout(
  bounds: SpriteOpaqueBounds | null,
  stageInnerWidth = DEFAULT_STAGE_INNER_WIDTH,
  maxCardHeight = MAX_HERO_CARD_HEIGHT,
): HeroSpriteLayout {
  const safeStageWidth =
    Number.isFinite(stageInnerWidth) && stageInnerWidth > 0
      ? stageInnerWidth
      : DEFAULT_STAGE_INNER_WIDTH;
  const safeCardCap =
    Number.isFinite(maxCardHeight) && maxCardHeight > 0
      ? Math.min(MAX_HERO_CARD_HEIGHT, Math.max(MIN_HERO_CARD_HEIGHT, Math.round(maxCardHeight)))
      : MAX_HERO_CARD_HEIGHT;
  const isUltraCompact = safeCardCap < 560;
  const isTightViewport = !isUltraCompact && safeCardCap < 620;
  const infoHeight = isUltraCompact
    ? ULTRA_COMPACT_INFO_HEIGHT
    : isTightViewport
      ? TIGHT_INFO_HEIGHT
      : STANDARD_INFO_HEIGHT;
  const topPad = isUltraCompact ? 26 : isTightViewport ? 30 : 34; // clears top NO.xxxx / LV.N header
  const bottomPad = isUltraCompact ? 12 : isTightViewport ? 16 : 20;
  const maxStageHeight = Math.max(240, safeCardCap - infoHeight - CARD_FRAME_PADDING);
  const maxVisibleHeight = Math.max(180, maxStageHeight - topPad - bottomPad);
  const maxVisibleWidth = Math.max(220, safeStageWidth - HORIZONTAL_SAFE_INSET);

  if (!bounds || bounds.opaqueWidth <= 0 || bounds.opaqueHeight <= 0) {
    const fallbackSize = Math.min(maxVisibleWidth, maxVisibleHeight);
    return {
      cardHeight: safeCardCap,
      stageHeight: maxStageHeight,
      imgWidth: fallbackSize,
      imgHeight: fallbackSize,
      imgBottom: bottomPad,
      imgOffsetX: 0,
      visibleWidth: fallbackSize,
      visibleHeight: fallbackSize,
      heightRatio: fallbackSize / safeCardCap,
      isCompact: isUltraCompact || isTightViewport,
    };
  }

  const scale = Math.min(
    maxVisibleWidth / bounds.opaqueWidth,
    maxVisibleHeight / bounds.opaqueHeight,
  );
  const visibleWidth = bounds.opaqueWidth * scale;
  const visibleHeight = bounds.opaqueHeight * scale;
  const imgWidth = Math.round(bounds.width * scale);
  const imgHeight = Math.round(bounds.height * scale);

  // Lock stageHeight and cardHeight to the viewport cap so all Pokémon cards
  // share identical dimensions (no height shrink/jump on wide or short sprites).
  const stageHeight = maxStageHeight;
  const cardHeight = safeCardCap;

  // Lift short/wide sprites slightly inside the fixed stage so they rest centered-low
  // on the ground ring without leaving an awkward empty band overhead.
  const extraV = Math.max(0, maxVisibleHeight - visibleHeight);
  const effectiveBottomPad = bottomPad + Math.round(extraV * 0.35);
  const transparentBottomPx = (bounds.height - 1 - bounds.maxY) * scale;
  const imgBottom = Math.round(effectiveBottomPad - transparentBottomPx);
  const opaqueCenterX = (bounds.minX + bounds.maxX + 1) / 2;
  const imgOffsetX = Math.round((bounds.width / 2 - opaqueCenterX) * scale);

  return {
    cardHeight,
    stageHeight,
    imgWidth,
    imgHeight,
    imgBottom,
    imgOffsetX,
    visibleWidth: Math.round(visibleWidth),
    visibleHeight: Math.round(visibleHeight),
    heightRatio: visibleHeight / cardHeight,
    isCompact: isUltraCompact || isTightViewport,
  };
}

function measureSpriteOpaqueBounds(
  img: HTMLImageElement,
  cacheKey: string,
): SpriteOpaqueBounds | null {
  const cached = spriteBoundsCache.get(cacheKey);
  if (cached) return cached;

  const width = img.naturalWidth;
  const height = img.naturalHeight;
  if (!width || !height || typeof document === 'undefined') return null;

  try {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    const { data } = ctx.getImageData(0, 0, width, height);

    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y += 1) {
      const rowOffset = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        if (data[rowOffset + x * 4 + 3] >= 128) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return null;

    const bounds: SpriteOpaqueBounds = {
      width,
      height,
      minX,
      minY,
      maxX,
      maxY,
      opaqueWidth: maxX - minX + 1,
      opaqueHeight: maxY - minY + 1,
    };
    spriteBoundsCache.set(cacheKey, bounds);
    return bounds;
  } catch {
    return null;
  }
}

export type AgentHeroCardProps = {
  agent: {
    id: string;
    name: string;
    isCoordinator: boolean;
    provider: string;
    model?: string | null;
    reasoningEffort?: string | null;
    avatarPokemonId: number | null;
    workspaceDir?: string | null;
    launchCwd?: string | null;
    status?: 'active' | 'archived';
  };
  pokemonSpec: PokemonAvatarSpec;
  partnerName: string;
  partnerDexMeta: PokemonDexMeta | null;
  progression: ResolvedAgentProgression;
  liveStatus: 'busy' | 'idle' | 'offline';
  isNodeOffline: boolean;
  isPm?: boolean;
  /** Available CLI provider probes for the agent's host node, used to resolve legacy `null` model/effort into real defaults. */
  availableProviders?: readonly AvailableProviderInfo[] | null;
  /** Optional active Mega / Primal form descriptor (reserved for seamless Mega transformation wiring). */
  megaForm?: AgentHeroMegaForm | null;
  /** True when the base Pokémon supports dual Mega forms (e.g. Charizard X/Y, Mewtwo X/Y). */
  hasDualMega?: boolean;
  /** Callback invoked when toggling between Mega X and Mega Y variants. */
  onToggleMegaVariant?: (variant: 'x' | 'y') => void;
  /** True when curated official shiny form is currently active (e.g. Shiny Black Rayquaza / Shiny Mega Rayquaza). */
  isShiny?: boolean;
  /** True when the base Pokémon supports interactive shiny form toggling (e.g. Rayquaza `#384`). */
  hasShinyVariant?: boolean;
  /** Callback invoked when toggling between normal and shiny forms. */
  onToggleShinyVariant?: (variant: PokemonShinyVariant) => void;
  /** Available viewport height cap passed from AgentDetailDrawer scroll container (defaults to 678px). */
  maxCardHeight?: number;
  /** Prefix for data-testid attributes (`agent-drawer` in 043 detail, `team-hero` in 028 list). */
  testIdPrefix: 'agent-drawer' | 'team-hero';
  canPickInitialPokemon?: boolean;
  onPickInitialPokemon?: () => void;
  onEvolve?: () => void;
  onOpenProfile?: () => void;
  onOpenDm?: () => void;
  onOpenTerminal?: () => void;
  onOpenWorkspace?: () => void;
  onEditAgent?: () => void;
};

/**
 * Shared 468×750px GBA Agent Hero Card (`028` TeamBoard left preview & `043` AgentDetailDrawer left stage).
 * Visible sprite height >= 60% of card height (`474px` pixel-crisp sprite inside `530px` scanline stage),
 * compact 2-row facts, unchanged segmented `PixelExpBar`, and single-row 4 × 32px bottom actions.
 */
export function AgentHeroCard({
  agent,
  pokemonSpec,
  partnerName,
  partnerDexMeta,
  progression,
  liveStatus,
  isNodeOffline,
  isPm = false,
  availableProviders,
  megaForm: megaFormProp,
  hasDualMega: hasDualMegaProp,
  onToggleMegaVariant,
  isShiny: isShinyProp = false,
  hasShinyVariant: hasShinyVariantProp,
  onToggleShinyVariant,
  maxCardHeight = MAX_HERO_CARD_HEIGHT,
  testIdPrefix,
  canPickInitialPokemon = false,
  onPickInitialPokemon,
  onEvolve,
  onOpenProfile,
  onOpenDm,
  onOpenWorkspace,
  onEditAgent,
}: AgentHeroCardProps) {
  const isArchived = agent.status === 'archived';
  const megaForm =
    megaFormProp !== undefined
      ? megaFormProp
      : isArchived
        ? null
        : resolveActiveAgentMegaForm(agent, availableProviders);
  const hasDualMega =
    hasDualMegaProp !== undefined
      ? hasDualMegaProp
      : agent.avatarPokemonId != null && hasDualMegaForms(agent.avatarPokemonId);
  const hasShinyVariant =
    hasShinyVariantProp !== undefined
      ? hasShinyVariantProp
      : agent.avatarPokemonId != null && hasPokemonShinyForm(agent.avatarPokemonId);
  const activeShinyForm =
    !isArchived && isShinyProp
      ? resolvePokemonShinyForm(agent.avatarPokemonId, megaForm?.formId ?? null)
      : null;
  const isShinyActive = Boolean(activeShinyForm);
  const paddedDexNo =
    agent.avatarPokemonId != null
      ? String(Math.max(0, Math.floor(agent.avatarPokemonId))).padStart(4, '0')
      : '----';
  const easterEggTitle = getPokemonEasterEggTitle(agent.avatarPokemonId);
  const effectivePartnerName =
    activeShinyForm?.chineseName || megaForm?.chineseName?.trim() || partnerName;
  const effectiveSpriteSrc = activeShinyForm
    ? `/avatars/pokemon/${activeShinyForm.spriteFile}`
    : megaForm
      ? (('src' in megaForm && typeof megaForm.src === 'string' && megaForm.src.trim())
          || `/avatars/pokemon/${megaForm.formId}.png`)
      : pokemonSpec.src;
  const effectiveTypes =
    megaForm && megaForm.types.length > 0
      ? megaForm.types
      : (partnerDexMeta?.types ?? []);
  const effectiveAbilities =
    megaForm && megaForm.ability.trim()
      ? [megaForm.ability.trim()]
      : (partnerDexMeta?.abilities ?? []);
  const partnerDiffersFromName =
    agent.avatarPokemonId != null && effectivePartnerName.trim() !== agent.name.trim();
  const isDimmedSprite = isNodeOffline || isArchived;
  const megaTheme = resolveHeroCardMegaTheme(megaForm, isShinyActive, agent.avatarPokemonId);
  const themeStyles = HERO_MEGA_THEME_STYLES[megaTheme];
  const megaPillLabel = megaForm
    ? megaForm.kind === 'primal'
      ? isShinyActive
        ? '原始回归 ★'
        : '原始回归'
      : megaForm.variant === 'x'
        ? isShinyActive
          ? 'MEGA X ★'
          : 'MEGA X'
        : megaForm.variant === 'y'
          ? isShinyActive
            ? 'MEGA Y ★'
            : 'MEGA Y'
          : isShinyActive
            ? 'MEGA ★'
            : 'MEGA'
    : isShinyActive
      ? '闪光 ★'
      : null;
  const shinyToggleLabel = agent.avatarPokemonId === 384 ? '黑色' : '闪光';
  const showDualMegaToggle = Boolean(megaForm && hasDualMega && onToggleMegaVariant);
  const showShinyToggle = Boolean(!isArchived && hasShinyVariant && onToggleShinyVariant);
  const stagePillClassName =
    isShinyActive && megaForm
      ? 'font-pixel inline-flex items-center bg-gradient-to-r from-amber-400 via-yellow-300 to-rose-500 px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wider text-zinc-950 shadow-sm [clip-path:var(--gba-cut-sm)]'
      : isShinyActive
        ? 'font-pixel inline-flex items-center bg-gradient-to-r from-zinc-900 via-zinc-800 to-amber-600 px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wider text-amber-200 ring-1 ring-amber-400/55 shadow-sm [clip-path:var(--gba-cut-sm)]'
        : 'font-pixel inline-flex items-center bg-gradient-to-r from-cyan-500 via-fuchsia-500 to-amber-400 px-1.5 py-0.5 text-[10px] font-bold leading-none tracking-wider text-white shadow-sm [clip-path:var(--gba-cut-sm)]';

  const expTooltipText = progression.isMaxLevel
    ? `LV.${progression.level} MAX · 累计 ${progression.exp.toLocaleString('en-US')} EXP (${formatCompactTokens(progression.expTokens)} Token)`
    : `LV.${progression.level} · ${progression.exp.toLocaleString('en-US')} / ${progression.nextLevelExp.toLocaleString('en-US')} EXP (${progression.levelProgressPct}% · ${formatCompactTokens(progression.expTokens)} Token)`;

  const statusLabel = isNodeOffline
    ? '节点离线'
    : liveStatus === 'busy'
      ? '工作中'
      : isArchived
        ? '已归档'
        : liveStatus === 'idle'
          ? '待命'
          : '未启动';

  const stageRef = useRef<HTMLDivElement | null>(null);
  const spriteImgRef = useRef<HTMLImageElement | null>(null);
  const [stageInnerWidth, setStageInnerWidth] = useState<number>(DEFAULT_STAGE_INNER_WIDTH);
  const [spriteBounds, setSpriteBounds] = useState<SpriteOpaqueBounds | null>(
    () => spriteBoundsCache.get(effectiveSpriteSrc) ?? null,
  );

  useLayoutEffect(() => {
    const stageEl = stageRef.current;
    if (!stageEl) return;
    const syncWidth = () => {
      const measured = stageEl.clientWidth;
      if (measured > 0) {
        setStageInnerWidth((prev) => (prev === measured ? prev : measured));
      }
    };
    syncWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(syncWidth);
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const cached = spriteBoundsCache.get(effectiveSpriteSrc) ?? null;
    setSpriteBounds(cached);
    if (!cached && spriteImgRef.current?.complete && spriteImgRef.current.naturalWidth > 0) {
      const measured = measureSpriteOpaqueBounds(spriteImgRef.current, effectiveSpriteSrc);
      if (measured) setSpriteBounds(measured);
    }
  }, [effectiveSpriteSrc]);

  const heroLayout = computeHeroSpriteLayout(spriteBounds, stageInnerWidth, maxCardHeight);
  const isUltraCompact = heroLayout.cardHeight < 560;
  const showEvolveBtn = Boolean(!isNodeOffline && progression.availableEvolutions.length > 0 && onEvolve);
  const hasStageRightActions = Boolean((canPickInitialPokemon && onPickInitialPokemon) || showEvolveBtn);
  const hasStageBottomBar = Boolean(showDualMegaToggle || showShinyToggle || hasStageRightActions);
  const isCompactPills =
    isUltraCompact
    || stageInnerWidth < 360
    || Boolean(showDualMegaToggle && showShinyToggle && hasStageRightActions && stageInnerWidth < 430);
  const isDarkObsidianStage = megaTheme === 'shiny-obsidian' || megaTheme === 'mega-shiny-obsidian';

  const spriteImageEl = (
    <img
      ref={spriteImgRef}
      src={effectiveSpriteSrc}
      alt={effectivePartnerName}
      draggable={false}
      onLoad={(event) => {
        const measured = measureSpriteOpaqueBounds(event.currentTarget, effectiveSpriteSrc);
        if (measured) setSpriteBounds(measured);
      }}
      style={{
        imageRendering: 'pixelated',
        width: `${heroLayout.imgWidth}px`,
        height: `${heroLayout.imgHeight}px`,
        bottom: `${heroLayout.imgBottom}px`,
        transform: `translateX(calc(-50% + ${heroLayout.imgOffsetX}px))`,
      }}
      data-offline-sprite={isDimmedSprite ? 'true' : 'false'}
      data-sprite-height-ratio={heroLayout.heightRatio.toFixed(3)}
      className={`pointer-events-none absolute left-1/2 z-[1] block max-w-none select-none object-contain [image-rendering:pixelated] ${
        isShinyActive && megaForm
          ? '[filter:drop-shadow(0_0_16px_rgba(251,191,36,0.42))_drop-shadow(0_5px_0_rgba(0,0,0,0.48))]'
          : isShinyActive
            ? '[filter:drop-shadow(0_0_12px_rgba(251,191,36,0.28))_drop-shadow(0_5px_0_rgba(0,0,0,0.42))]'
            : 'drop-shadow-[0_5px_0_rgba(20,36,67,0.16)]'
      } ${
        isDimmedSprite ? 'opacity-75 saturate-[0.35]' : ''
      }`}
    />
  );

  return (
      <aside
        data-testid={testIdPrefix === 'agent-drawer' ? 'agent-drawer-progression' : 'team-hero-card'}
        data-hero-compact={heroLayout.isCompact ? 'true' : 'false'}
        data-mega-active={megaForm ? 'true' : 'false'}
        data-shiny-active={isShinyActive ? 'true' : 'false'}
        data-mega-theme={megaTheme}
        className={`h-[678px] w-full p-[2px] transition-colors ${themeStyles.outerShell}`}
        style={{
          clipPath: HERO_CARD_CUT_CLIP,
          height: `${heroLayout.cardHeight}px`,
        }}
      >
      <div
        className="flex h-full flex-col bg-[var(--surface-card)]"
        style={{ clipPath: HERO_CARD_CUT_CLIP }}
      >
        {/* Upper GBA Scanline Sprite Stage (fixed viewport-adaptive height, zero card jump across Pokémon) */}
        <div
          ref={stageRef}
          data-testid={`${testIdPrefix}-sprite-stage`}
          data-mega-theme={megaTheme}
          className={`relative isolate h-[490px] flex-none overflow-hidden ${themeStyles.stage}`}
          style={{
            height: `${heroLayout.stageHeight}px`,
            backgroundImage:
              'repeating-linear-gradient(0deg, transparent 0px, transparent 3px, var(--hero-scan) 3px, var(--hero-scan) 5px), radial-gradient(ellipse at 50% 60%, var(--hero-s1) 25%, var(--hero-s2) 100%)',
          }}
        >
          {/* Elliptical GBA ground platform ring */}
          <span
            aria-hidden="true"
            data-testid={`${testIdPrefix}-stage-platform`}
            className={`pointer-events-none absolute -bottom-[127px] left-1/2 h-[198px] w-[740px] -translate-x-1/2 rounded-[50%] border-4 ${themeStyles.platform}`}
          />
          {/* Soft elliptical ground drop shadow */}
          <span
            aria-hidden="true"
            data-testid={`${testIdPrefix}-stage-shadow`}
            className={`pointer-events-none absolute left-1/2 h-[29px] w-[286px] -translate-x-1/2 rounded-[50%] bg-[#152d53]/15 dark:bg-[#091224]/45 ${
              heroLayout.isCompact ? 'bottom-[10px]' : 'bottom-[14px]'
            }`}
          />

          {/* Top-corner NO.xxxx (+ optional Mega badge) & LV.N pixel readout */}
          <div
            className={`pointer-events-none absolute left-[18px] right-[18px] z-[2] flex items-center justify-between gap-2 ${
              isUltraCompact ? 'top-[8px]' : 'top-[14px]'
            }`}
          >
            <div className="flex items-center gap-2">
              <span
                className={`font-pixel leading-none tracking-wide ${themeStyles.stageHeader} ${
                  isUltraCompact ? 'text-[14px]' : 'text-[17px]'
                }`}
              >
                {agent.avatarPokemonId == null ? 'NO.----' : `NO.${paddedDexNo}`}
              </span>
              {megaPillLabel && (
                <span
                  data-testid={`${testIdPrefix}-stage-mega-pill`}
                  className={stagePillClassName}
                >
                  {megaPillLabel}
                </span>
              )}
            </div>
            <span
              data-testid={`${testIdPrefix}-level`}
              data-max-level={progression.isMaxLevel ? 'true' : 'false'}
              className={`font-pixel leading-none tabular-nums ${
                isUltraCompact ? 'text-[14px]' : 'text-[17px]'
              } ${
                progression.isMaxLevel
                  ? isDarkObsidianStage
                    ? 'text-[#FDE047] dark:text-[#FEF08A]'
                    : 'text-[var(--gba-gold-text)]'
                  : themeStyles.stageHeader
              }`}
            >
              LV.{progression.level}
              {progression.isMaxLevel ? ' MAX' : ''}
            </span>
          </div>

          {/* Giant crisp sprite (clickable for initial pick in 043, or profile jump in 028) */}
          {canPickInitialPokemon && onPickInitialPokemon ? (
            <button
              type="button"
              data-testid={testIdPrefix === 'agent-drawer' ? 'agent-detail-avatar' : 'team-hero-avatar'}
              aria-label="选择伙伴宝可梦"
              title="点击选择伙伴宝可梦"
              onClick={onPickInitialPokemon}
              className="absolute inset-0 z-[1] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              {spriteImageEl}
            </button>
          ) : onOpenProfile ? (
            <button
              type="button"
              data-testid="team-hero-avatar"
              aria-label={`查看「${agent.name}」完整档案`}
              title={`点击查看「${agent.name}」完整档案`}
              onClick={onOpenProfile}
              className="group/stage absolute inset-0 z-[1] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
            >
              {spriteImageEl}
              {!hasStageRightActions && (
                <span className="pointer-events-none absolute bottom-3 right-3 z-[2] rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-2 py-0.5 text-[11px] font-medium text-foreground opacity-0 shadow-sm transition-opacity group-hover/stage:opacity-100">
                  查看档案 ›
                </span>
              )}
            </button>
          ) : (
            <div
              data-testid={testIdPrefix === 'agent-drawer' ? 'agent-detail-avatar' : 'team-hero-avatar'}
              title={effectivePartnerName}
              className="absolute inset-0 z-[1]"
            >
              {spriteImageEl}
            </div>
          )}

          {/* Unified bottom stage bar: left dual-Mega X/Y + Shiny capsules & right evolution/pick actions never overlap */}
          {hasStageBottomBar && (
            <div
              data-testid={`${testIdPrefix}-stage-bottom-bar`}
              data-compact-pills={isCompactPills ? 'true' : 'false'}
              className={`pointer-events-none absolute z-[3] flex flex-wrap items-end justify-between gap-1.5 ${
                isUltraCompact ? 'bottom-2 left-2.5 right-2.5' : 'bottom-3 left-3 right-3'
              }`}
            >
              {(showDualMegaToggle || showShinyToggle) && (
                <div
                  data-testid={`${testIdPrefix}-stage-variant-controls`}
                  className="pointer-events-auto flex min-w-0 flex-wrap items-center gap-1"
                >
                  {showDualMegaToggle && megaForm && onToggleMegaVariant && (
                    <div
                      role="group"
                      aria-label="切换 Mega 形态"
                      data-testid={`${testIdPrefix}-mega-variant-toggle`}
                      className="friday-gba-card inline-flex shrink-0 items-center gap-0.5 bg-[color-mix(in_srgb,var(--surface-card)_95%,transparent)] p-0.5 shadow-sm backdrop-blur-[2px]"
                    >
                      {(['x', 'y'] as const).map((variant) => {
                        const active = megaForm.variant === variant;
                        return (
                          <button
                            key={variant}
                            type="button"
                            data-testid={`${testIdPrefix}-mega-variant-${variant}`}
                            aria-pressed={active}
                            onClick={(event) => {
                              event.stopPropagation();
                              onToggleMegaVariant(variant);
                            }}
                            className={`font-pixel inline-flex items-center justify-center font-bold uppercase leading-none transition-colors ${
                              isCompactPills
                                ? 'h-[22px] min-w-[24px] px-1.5 text-[10px]'
                                : 'h-6 min-w-[28px] px-2 text-[11px]'
                            } ${
                              active
                                ? variant === 'x'
                                  ? 'bg-sky-600 text-white'
                                  : 'bg-rose-500 text-white'
                                : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                            }`}
                          >
                            {variant.toUpperCase()}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {showShinyToggle && onToggleShinyVariant && (
                    <div
                      role="group"
                      aria-label="切换闪光形态"
                      data-testid={`${testIdPrefix}-shiny-variant-toggle`}
                      className="friday-gba-card inline-flex shrink-0 items-center gap-0.5 bg-[color-mix(in_srgb,var(--surface-card)_95%,transparent)] p-0.5 shadow-sm backdrop-blur-[2px]"
                    >
                      <button
                        type="button"
                        data-testid={`${testIdPrefix}-shiny-variant-normal`}
                        aria-pressed={!isShinyActive}
                        onClick={(event) => {
                          event.stopPropagation();
                          onToggleShinyVariant('normal');
                        }}
                        className={`inline-flex items-center justify-center font-bold leading-none transition-colors ${
                          isCompactPills
                            ? 'h-[22px] min-w-[32px] px-1.5 text-[10px]'
                            : 'h-6 min-w-[38px] px-2 text-[11px]'
                        } ${
                          !isShinyActive
                            ? 'bg-zinc-800 text-white dark:bg-zinc-200 dark:text-zinc-950'
                            : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                        }`}
                      >
                        通常
                      </button>
                      <button
                        type="button"
                        data-testid={`${testIdPrefix}-shiny-variant-shiny`}
                        aria-pressed={isShinyActive}
                        onClick={(event) => {
                          event.stopPropagation();
                          onToggleShinyVariant('shiny');
                        }}
                        className={`inline-flex items-center justify-center gap-0.5 font-bold leading-none transition-colors ${
                          isCompactPills
                            ? 'h-[22px] min-w-[40px] px-1.5 text-[10px]'
                            : 'h-6 min-w-[46px] px-2 text-[11px]'
                        } ${
                          isShinyActive
                            ? 'bg-gradient-to-r from-zinc-900 via-zinc-800 to-amber-600 text-amber-200'
                            : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                        }`}
                      >
                        <span>{shinyToggleLabel}</span>
                        <span
                          aria-hidden="true"
                          className={`text-[10px] ${
                            isShinyActive ? 'text-amber-300' : 'text-amber-600 dark:text-amber-400'
                          }`}
                        >
                          ★
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {hasStageRightActions && (
                <div
                  data-testid={`${testIdPrefix}-stage-action-controls`}
                  className="pointer-events-auto ml-auto flex shrink-0 items-center gap-1.5"
                >
                  {canPickInitialPokemon && onPickInitialPokemon && (
                    <button
                      type="button"
                      data-testid={`${testIdPrefix}-pick-pokemon-btn`}
                      onClick={onPickInitialPokemon}
                      className={`friday-gba-btn-secondary inline-flex items-center font-medium text-primary ${
                        isCompactPills ? 'h-[26px] px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
                      }`}
                    >
                      选择伙伴宝可梦
                    </button>
                  )}
                  {showEvolveBtn && onEvolve && (
                    <button
                      type="button"
                      data-testid={`${testIdPrefix}-evolve-btn`}
                      onClick={onEvolve}
                      className={`animate-pulse inline-flex items-center gap-1 rounded-sm bg-[var(--gba-gold-fill)] font-bold text-[#152842] shadow-sm transition-opacity hover:opacity-90 ${
                        isCompactPills ? 'h-[26px] px-2 text-[11px]' : 'h-7 px-2.5 text-[12px]'
                      }`}
                    >
                      <Zap className={isCompactPills ? 'h-3 w-3' : 'h-3.5 w-3.5'} />
                      <span>立即进化</span>
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Lower Compact Info Stack (184px standard, 172px tight, 154px ultra-compact; 18px PixelExpBar & 32px buttons untouched) */}
        <div
          className={`flex flex-1 flex-col justify-between px-5 ${
            isUltraCompact
              ? 'py-[8px]'
              : heroLayout.isCompact
                ? 'pb-[10px] pt-[8px]'
                : 'pb-[12px] pt-[10px]'
          }`}
        >
          {/* Row 1: Name + PM + Gold Easter-egg + Genus | Status */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-baseline gap-2">
              {onOpenProfile ? (
                <button
                  type="button"
                  data-testid="team-hero-open-profile-btn"
                  onClick={onOpenProfile}
                  className={`truncate text-left font-semibold text-foreground transition-colors hover:text-primary ${
                    isUltraCompact ? 'text-[18px] leading-[24px]' : 'text-[21px] leading-[29px]'
                  }`}
                >
                  {agent.name}
                </button>
              ) : (
                <h2
                  className={`truncate font-semibold text-foreground ${
                    isUltraCompact ? 'text-[18px] leading-[24px]' : 'text-[21px] leading-[29px]'
                  }`}
                >
                  {agent.name}
                </h2>
              )}
              {agent.isCoordinator && (
                <span
                  data-testid={`${testIdPrefix}-coordinator-badge`}
                  className="shrink-0 bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] px-1.5 py-0.5 text-[11px] font-medium leading-none text-primary dark:text-[var(--gba-blue)] [clip-path:var(--gba-cut-sm)]"
                >
                  总控
                </span>
              )}
              {isPm && (
                <span className="font-pixel shrink-0 text-[11px] leading-none text-[var(--gba-gold-text)]">
                  PM
                </span>
              )}
              {easterEggTitle && (
                <span
                  data-testid={`${testIdPrefix}-easter-egg`}
                  className="shrink-0 text-[14px] font-medium leading-none text-[var(--gba-gold-text)]"
                >
                  {easterEggTitle}
                </span>
              )}
              {agent.avatarPokemonId == null ? (
                <span
                  data-testid={`${testIdPrefix}-partner-name`}
                  className="truncate text-[12px] text-muted-foreground"
                >
                  未选定伙伴
                </span>
              ) : partnerDiffersFromName ? (
                <span
                  data-testid={`${testIdPrefix}-partner-name`}
                  className="truncate text-[12px] text-muted-foreground"
                >
                  {effectivePartnerName}
                </span>
              ) : (
                <span data-testid={`${testIdPrefix}-partner-name`} className="sr-only">
                  {effectivePartnerName}
                </span>
              )}
              {partnerDexMeta?.genus && (
                <span
                  data-testid={`${testIdPrefix}-pokemon-genus`}
                  className="truncate text-[12px] text-muted-foreground"
                >
                  {partnerDexMeta.genus}
                </span>
              )}
            </div>

            <span
              data-testid={`${testIdPrefix}-live-status`}
              className={`inline-flex shrink-0 items-center gap-[7px] text-[14px] font-medium ${
                liveStatus === 'busy' && !isNodeOffline
                  ? 'text-[var(--gba-green)]'
                  : 'text-muted-foreground'
              }`}
            >
              {liveStatus === 'busy' && !isNodeOffline && (
                <PixelBusyMatrix className="h-[14px] w-[14px] shrink-0" />
              )}
              <span>{statusLabel}</span>
            </span>
          </div>

          {/* Row 2: Compact 2-col Facts (属性 | 特性) */}
          <div
            className={`grid grid-cols-[1fr_45%] items-center gap-3 ${
              isUltraCompact ? 'text-[13px] leading-[18px]' : 'text-[14px]'
            }`}
          >
            <div className="flex min-w-0 items-center">
              <span className="mr-3 shrink-0 text-muted-foreground">属性</span>
              <span
                data-testid={`${testIdPrefix}-pokemon-types`}
                className={`truncate font-medium ${
                  megaForm ? 'text-fuchsia-600 dark:text-fuchsia-400' : 'text-foreground'
                }`}
              >
                {effectiveTypes.length > 0 ? effectiveTypes.join(' / ') : '—'}
              </span>
            </div>

            <div className="flex min-w-0 items-center">
              <span className="mr-3 shrink-0 text-muted-foreground">特性</span>
              <span
                data-testid={`${testIdPrefix}-pokemon-abilities`}
                title={effectiveAbilities.join(' / ') || undefined}
                className={`truncate font-medium ${
                  megaForm ? 'text-fuchsia-600 dark:text-fuchsia-400' : 'text-foreground'
                }`}
              >
                {effectiveAbilities.length > 0 ? effectiveAbilities.join(' / ') : '—'}
              </span>
            </div>
          </div>

          {/* Row 4: Unchanged Segmented GBA PixelExpBar */}
          <div
            data-testid={`${testIdPrefix}-exp-bar`}
            aria-label="伙伴经验进度"
            aria-valuenow={progression.levelProgressPct}
            title={expTooltipText}
            className="w-full"
          >
            <PixelExpBar
              progress={progression.levelProgressPct}
              isMaxLevel={progression.isMaxLevel}
            />
            <span data-testid={`${testIdPrefix}-exp-summary`} className="sr-only">
              {progression.isMaxLevel
                ? `MAX · ${progression.exp.toLocaleString('en-US')} EXP`
                : `${progression.exp.toLocaleString('en-US')} / ${progression.nextLevelExp.toLocaleString('en-US')} EXP`}
            </span>
            <span data-testid={`${testIdPrefix}-exp-tokens`} className="sr-only">
              累计非缓存 Token：{formatCompactTokens(progression.expTokens)}
            </span>
          </div>

          {/* Row 5: Single-row 3 × 32px Compact Actions (单聊 / 目录 / 编辑) */}
          <div className="grid grid-cols-3 gap-2">
            {onOpenDm && (
              <button
                type="button"
                data-testid={`${testIdPrefix}-action-dm`}
                title={isNodeOffline ? '查看历史单聊记录（离线只读）' : '发起单聊'}
                onClick={onOpenDm}
                className="friday-gba-btn-primary inline-flex h-8 items-center justify-center gap-1.5 px-2 text-[13px] font-medium"
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                <span>{isNodeOffline ? '历史' : '单聊'}</span>
              </button>
            )}
            {onOpenWorkspace && (
              <button
                type="button"
                data-testid={`${testIdPrefix}-action-workspace`}
                disabled={isNodeOffline}
                title={isNodeOffline ? '所属节点离线，无法访问远端目录' : (agent.workspaceDir || '打开工作目录')}
                onClick={onOpenWorkspace}
                className="friday-gba-btn-secondary inline-flex h-8 items-center justify-center gap-1.5 px-2 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
              >
                <FolderOpen className="h-3.5 w-3.5 shrink-0" />
                <span>目录</span>
              </button>
            )}
            {onEditAgent && (
              <button
                type="button"
                data-testid={`${testIdPrefix}-action-edit`}
                disabled={isNodeOffline}
                title={isNodeOffline ? '所属节点离线，暂不支持编辑' : '编辑人员'}
                onClick={onEditAgent}
                className="friday-gba-btn-secondary inline-flex h-8 items-center justify-center gap-1.5 px-2 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Pencil className="h-3.5 w-3.5 shrink-0" />
                <span>编辑</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </aside>
  );
}
