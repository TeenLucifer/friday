import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronsUpDown, FolderOpen, MessageSquare, Pencil, Terminal, Zap } from 'lucide-react';
import type { PokemonDexMeta } from '@shared/pokemonDexData';
import { getPokemonEasterEggTitle, type PokemonAvatarSpec } from '@/modules/group-chat';
import { PixelBusyMatrix, PixelExpBar } from '@/shared/ui';
import { formatCompactTokens, type ResolvedAgentProgression } from '@/modules/agents/types';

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
const MIN_HERO_CARD_HEIGHT = 490; // Guarantees non-sprite budget (<= 196px) never exceeds 40% of card height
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

  const stageHeight = Math.min(
    maxStageHeight,
    Math.max(240, Math.round(visibleHeight + topPad + bottomPad)),
  );
  const cardHeight = stageHeight + infoHeight + CARD_FRAME_PADDING;

  const transparentBottomPx = (bounds.height - 1 - bounds.maxY) * scale;
  const imgBottom = Math.round(bottomPad - transparentBottomPx);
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
    role: string;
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
  /** Available viewport height cap passed from AgentDetailDrawer scroll container (defaults to 678px). */
  maxCardHeight?: number;
  /** Prefix for data-testid attributes (`agent-drawer` in 043 detail, `team-hero` in 028 list). */
  testIdPrefix: 'agent-drawer' | 'team-hero';
  canPickInitialPokemon?: boolean;
  onPickInitialPokemon?: () => void;
  onEvolve?: () => void;
  onSwitchProvider?: () => void;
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
  maxCardHeight = MAX_HERO_CARD_HEIGHT,
  testIdPrefix,
  canPickInitialPokemon = false,
  onPickInitialPokemon,
  onEvolve,
  onSwitchProvider,
  onOpenProfile,
  onOpenDm,
  onOpenTerminal,
  onOpenWorkspace,
  onEditAgent,
}: AgentHeroCardProps) {
  const paddedDexNo =
    agent.avatarPokemonId != null
      ? String(Math.max(0, Math.floor(agent.avatarPokemonId))).padStart(4, '0')
      : '----';
  const easterEggTitle = getPokemonEasterEggTitle(agent.avatarPokemonId);
  const partnerDiffersFromName =
    agent.avatarPokemonId != null && partnerName.trim() !== agent.name.trim();
  const isArchived = agent.status === 'archived';
  const isDimmedSprite = isNodeOffline || isArchived;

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
    () => spriteBoundsCache.get(pokemonSpec.src) ?? null,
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
    const cached = spriteBoundsCache.get(pokemonSpec.src) ?? null;
    setSpriteBounds(cached);
    if (!cached && spriteImgRef.current?.complete && spriteImgRef.current.naturalWidth > 0) {
      const measured = measureSpriteOpaqueBounds(spriteImgRef.current, pokemonSpec.src);
      if (measured) setSpriteBounds(measured);
    }
  }, [pokemonSpec.src]);

  const heroLayout = computeHeroSpriteLayout(spriteBounds, stageInnerWidth, maxCardHeight);
  const isUltraCompact = heroLayout.cardHeight < 560;
  const modelSummary = [agent.model, agent.reasoningEffort].filter(Boolean).join(' · ');

  const spriteImageEl = (
    <img
      ref={spriteImgRef}
      src={pokemonSpec.src}
      alt={partnerName}
      draggable={false}
      onLoad={(event) => {
        const measured = measureSpriteOpaqueBounds(event.currentTarget, pokemonSpec.src);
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
      className={`pointer-events-none absolute left-1/2 z-[1] block max-w-none select-none object-contain [image-rendering:pixelated] drop-shadow-[0_5px_0_rgba(20,36,67,0.16)] ${
        isDimmedSprite ? 'opacity-75 saturate-[0.35]' : ''
      }`}
    />
  );

  return (
    <aside
      data-testid={testIdPrefix === 'agent-drawer' ? 'agent-drawer-progression' : 'team-hero-card'}
      data-hero-compact={heroLayout.isCompact ? 'true' : 'false'}
      className="h-[678px] w-full self-start bg-[var(--surface-hairline)] p-[2px] dark:bg-[#3c4553]"
      style={{
        clipPath: HERO_CARD_CUT_CLIP,
        height: `${heroLayout.cardHeight}px`,
      }}
    >
      <div
        className="flex h-full flex-col bg-[var(--surface-card)]"
        style={{ clipPath: HERO_CARD_CUT_CLIP }}
      >
        {/* Upper GBA Scanline Sprite Stage (auto-fits opaque sprite bounds & viewport cap, >= 60% visible height) */}
        <div
          ref={stageRef}
          data-testid={`${testIdPrefix}-sprite-stage`}
          className="relative isolate h-[490px] flex-none overflow-hidden [--hero-s1:var(--gba-stage-base,#EAF4FF)] [--hero-s2:#C2E1FF] [--hero-scan:rgba(111,171,228,0.15)] dark:[--hero-s1:#172641] dark:[--hero-s2:#204479] dark:[--hero-scan:rgba(124,185,255,0.06)]"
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
            className="pointer-events-none absolute -bottom-[127px] left-1/2 h-[198px] w-[740px] -translate-x-1/2 rounded-[50%] border-4 border-white/60 bg-[#a9c7e7]/25 shadow-[inset_0_6px_#8ebdea,inset_0_12px_rgba(255,255,255,0.6)] dark:border-[#6faaff]/25 dark:bg-[#233955] dark:shadow-[inset_0_6px_#2b5589,inset_0_12px_rgba(111,170,255,0.23)]"
          />
          {/* Soft elliptical ground drop shadow */}
          <span
            aria-hidden="true"
            data-testid={`${testIdPrefix}-stage-shadow`}
            className={`pointer-events-none absolute left-1/2 h-[29px] w-[286px] -translate-x-1/2 rounded-[50%] bg-[#152d53]/15 dark:bg-[#091224]/45 ${
              heroLayout.isCompact ? 'bottom-[10px]' : 'bottom-[14px]'
            }`}
          />

          {/* Top-corner NO.xxxx & LV.N pixel readout */}
          <div
            className={`pointer-events-none absolute left-[18px] right-[18px] z-[2] flex items-center justify-between gap-2 ${
              isUltraCompact ? 'top-[8px]' : 'top-[14px]'
            }`}
          >
            <span
              className={`font-pixel leading-none tracking-wide text-[#2055AC] dark:text-[#9CCFFF] ${
                isUltraCompact ? 'text-[14px]' : 'text-[17px]'
              }`}
            >
              {agent.avatarPokemonId == null ? 'NO.----' : `NO.${paddedDexNo}`}
            </span>
            <span
              data-testid={`${testIdPrefix}-level`}
              data-max-level={progression.isMaxLevel ? 'true' : 'false'}
              className={`font-pixel leading-none tabular-nums ${
                isUltraCompact ? 'text-[14px]' : 'text-[17px]'
              } ${
                progression.isMaxLevel
                  ? 'text-[var(--gba-gold-text)]'
                  : 'text-[#2055AC] dark:text-[#9CCFFF]'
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
              <span className="pointer-events-none absolute bottom-3 right-3 z-[2] rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-2 py-0.5 text-[11px] font-medium text-foreground opacity-0 shadow-sm transition-opacity group-hover/stage:opacity-100">
                查看档案 ›
              </span>
            </button>
          ) : (
            <div
              data-testid={testIdPrefix === 'agent-drawer' ? 'agent-detail-avatar' : 'team-hero-avatar'}
              title={partnerName}
              className="absolute inset-0 z-[1]"
            >
              {spriteImageEl}
            </div>
          )}

          {/* Optional floating action pills inside stage bottom-right (keeps 750px card height locked) */}
          {(canPickInitialPokemon || (!isNodeOffline && progression.availableEvolutions.length > 0 && onEvolve)) && (
            <div className="absolute bottom-3 right-3 z-[3] flex items-center gap-2">
              {canPickInitialPokemon && onPickInitialPokemon && (
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-pick-pokemon-btn`}
                  onClick={onPickInitialPokemon}
                  className="friday-gba-btn-secondary inline-flex h-7 items-center px-2.5 text-[12px] font-medium text-primary"
                >
                  选择伙伴宝可梦
                </button>
              )}
              {!isNodeOffline && progression.availableEvolutions.length > 0 && onEvolve && (
                <button
                  type="button"
                  data-testid={`${testIdPrefix}-evolve-btn`}
                  onClick={onEvolve}
                  className="animate-pulse inline-flex h-7 items-center gap-1 rounded-sm bg-[var(--gba-gold-fill)] px-2.5 text-[12px] font-bold text-[#152842] shadow-sm transition-opacity hover:opacity-90"
                >
                  <Zap className="h-3.5 w-3.5" />
                  <span>立即进化</span>
                </button>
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
                  {partnerName}
                </span>
              ) : (
                <span data-testid={`${testIdPrefix}-partner-name`} className="sr-only">
                  {partnerName}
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

          {/* Row 2: Compact 2-col Facts (职能 | 引擎) */}
          <div
            className={`grid grid-cols-[1fr_45%] items-center gap-3 ${
              isUltraCompact ? 'text-[13px] leading-[18px]' : 'text-[14px]'
            }`}
          >
            <div className="flex min-w-0 items-center">
              <span className="mr-3 shrink-0 text-muted-foreground">职能</span>
              <span
                data-testid={`${testIdPrefix}-role-badge`}
                className="truncate font-medium text-foreground"
              >
                {agent.role || '成员'}
              </span>
            </div>

            <div className="flex min-w-0 items-center">
              <span className="mr-3 shrink-0 text-muted-foreground">引擎</span>
              <div className="flex min-w-0 items-center gap-1">
                <span
                  data-testid={`${testIdPrefix}-provider-badge`}
                  title={modelSummary ? `${agent.provider || 'agy'} · ${modelSummary}` : (agent.provider || 'agy')}
                  className="truncate font-medium text-foreground"
                >
                  {agent.provider || 'agy'}
                </span>
                {modelSummary && (
                  <span
                    data-testid={`${testIdPrefix}-model-badge`}
                    title={modelSummary}
                    className="sr-only"
                  >
                    {modelSummary}
                  </span>
                )}
                {!isArchived && onSwitchProvider && (
                  <button
                    type="button"
                    data-testid={`${testIdPrefix}-switch-provider-btn`}
                    disabled={isNodeOffline}
                    aria-label="切换底层引擎"
                    title={isNodeOffline ? '节点离线不可切换' : '切换底层 CLI 引擎'}
                    onClick={onSwitchProvider}
                    className="inline-flex shrink-0 items-center text-muted-foreground transition-colors hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <ChevronsUpDown className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Row 3: Compact 2-col Facts (属性 | 特性) */}
          <div
            className={`grid grid-cols-[1fr_45%] items-center gap-3 ${
              isUltraCompact ? 'text-[13px] leading-[18px]' : 'text-[14px]'
            }`}
          >
            <div className="flex min-w-0 items-center">
              <span className="mr-3 shrink-0 text-muted-foreground">属性</span>
              <span
                data-testid={`${testIdPrefix}-pokemon-types`}
                className="truncate font-medium text-foreground"
              >
                {partnerDexMeta && partnerDexMeta.types.length > 0
                  ? partnerDexMeta.types.join(' / ')
                  : '—'}
              </span>
            </div>

            <div className="flex min-w-0 items-center">
              <span className="mr-3 shrink-0 text-muted-foreground">特性</span>
              <span
                data-testid={`${testIdPrefix}-pokemon-abilities`}
                title={partnerDexMeta?.abilities.join(' / ') || undefined}
                className="truncate font-medium text-foreground"
              >
                {partnerDexMeta && partnerDexMeta.abilities.length > 0
                  ? partnerDexMeta.abilities.join(' / ')
                  : '—'}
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

          {/* Row 5: Single-row 4 × 32px Compact Actions (单聊 / 终端 / 目录 / 编辑) */}
          <div className="grid grid-cols-4 gap-2">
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
            {onOpenTerminal && (
              <button
                type="button"
                data-testid={`${testIdPrefix}-action-terminal`}
                disabled={isNodeOffline}
                title={isNodeOffline ? '所属节点离线，无法打开终端' : '打开终端'}
                onClick={onOpenTerminal}
                className={`${
                  onOpenDm ? 'friday-gba-btn-secondary' : 'friday-gba-btn-primary'
                } inline-flex h-8 items-center justify-center gap-1.5 px-2 text-[13px] font-medium disabled:cursor-not-allowed disabled:opacity-45`}
              >
                <Terminal className="h-3.5 w-3.5 shrink-0" />
                <span>终端</span>
              </button>
            )}
            {onOpenWorkspace && (
              <button
                type="button"
                data-testid={`${testIdPrefix}-action-workspace`}
                disabled={isNodeOffline}
                title={isNodeOffline ? '所属节点离线，无法访问远端目录' : (agent.workspaceDir || agent.launchCwd || '打开工作目录')}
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
