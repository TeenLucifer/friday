import { useState } from 'react';

import {
  isArchivedAgentTarget,
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  resolveChannelDisplay,
  resolveParticipantStatus,
  resolveProjectChannelBadgeSeed,
  type ParticipantLiveStatus,
} from '@/modules/group-chat/channelDisplay';
import {
  GYM_BADGE_BY_VALUE,
  GYM_BADGE_OPTIONS,
  GYM_BADGE_REGIONS,
  getGymBadgeRegionForValue,
  isKantoGymBadgeKey,
  KANTO_GYM_BADGE_OPTIONS,
  LEAGUE_BADGE_OPTION,
  type GymBadgeKey,
  type GymBadgeOption,
  type GymBadgeRegionGroup,
  type GymBadgeRegionKey,
  type KantoGymBadgeKey,
  type ProjectBadgeId,
  type ProjectBadgeKey,
} from '@/modules/group-chat/gymBadges';
import {
  getAvatarFallbackInitial,
  getPokemonAvatarById,
  getPokemonAvatarForTask,
  POKEDEX_MAX_ID,
  POKEDEX_MIN_ID,
  USER_AVATAR_SRC,
  type PokemonAvatarSpec,
} from '@/modules/group-chat/pokemonAvatars';
import { getPokemonChineseName } from '@/modules/group-chat/pokemonChineseNames';
import { COORDINATOR_TASK_ID, isRemoteNodeId, normalizeNodeId } from '@/shared/nodeRouting';
import type { GroupChannelParticipant, GroupChannelSummary, GroupMemberRecord } from '@/shared/types';

export type AvatarSize = 'xs' | 'sm' | 'md' | 'lg' | 'xl';

export {
  getGymBadgeRegionForValue,
  GYM_BADGE_OPTIONS,
  GYM_BADGE_REGIONS,
  KANTO_GYM_BADGE_OPTIONS,
  LEAGUE_BADGE_OPTION,
  type GymBadgeKey,
  type GymBadgeOption,
  type GymBadgeRegionGroup,
  type GymBadgeRegionKey,
  type ProjectBadgeId,
  type ProjectBadgeKey,
};

export type PixelBallId = 'ball:master' | 'ball:poke' | 'ball:great' | 'ball:ultra' | 'ball:premier';

export type PixelBallKey = 'master' | 'poke' | 'great' | 'ultra' | 'premier';

export type PixelBallOption = {
  value: PixelBallId;
  key: PixelBallKey;
  label: string;
};

/** 5 legacy 16x16 crispEdges pixel Poké Ball emblems retained for backward compatibility. */
export const PIXEL_BALL_OPTIONS: readonly PixelBallOption[] = [
  { value: 'ball:master', key: 'master', label: '大师球' },
  { value: 'ball:poke', key: 'poke', label: '精灵球' },
  { value: 'ball:great', key: 'great', label: '超级球' },
  { value: 'ball:ultra', key: 'ultra', label: '高级球' },
  { value: 'ball:premier', key: 'premier', label: '纪念球' },
] as const;

export type ParsedProjectAvatar =
  | { kind: 'badge'; value: ProjectBadgeId; badgeKey: ProjectBadgeKey; label: string }
  | { kind: 'ball'; value: PixelBallId; ballKey: PixelBallKey; label: string }
  | { kind: 'pokemon'; value: `pokemon:${number}`; pokemonId: number; label: string };

function normalizeProjectBadgeSeed(seed?: string | null): string {
  const trimmed = seed?.trim() || '';
  if (!trimmed) return '';
  if (trimmed === 'group') return 'group';
  const projectMatch = /^project:[^:]+:(.+)$/.exec(trimmed);
  return projectMatch ? projectMatch[1].trim() : trimmed;
}

function pickDeterministicGymBadge(seed?: string | null): GymBadgeOption {
  const normalized = normalizeProjectBadgeSeed(seed);
  if (!normalized) return KANTO_GYM_BADGE_OPTIONS[0];
  let hash = 2166136261;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % KANTO_GYM_BADGE_OPTIONS.length;
  return KANTO_GYM_BADGE_OPTIONS[index] ?? KANTO_GYM_BADGE_OPTIONS[0];
}

/**
 * Parses a persisted project/channel `avatar` string (`null` | `'badge:*'` | `'ball:*'` | `'pokemon:<1..1025>'`).
 * When unset/invalid: returns the golden League Emblem (`badge:league`) for `'group'`, or deterministically
 * picks one of the 8 classic Kanto Gym Badges from `seed` (project ID / channel ID) so projects stay stable.
 */
export function parseProjectAvatar(avatar?: string | null, seed?: string | null): ParsedProjectAvatar {
  const trimmed = avatar?.trim() || '';
  if (trimmed) {
    if (trimmed === LEAGUE_BADGE_OPTION.value) {
      return {
        kind: 'badge',
        value: LEAGUE_BADGE_OPTION.value,
        badgeKey: LEAGUE_BADGE_OPTION.key,
        label: LEAGUE_BADGE_OPTION.label,
      };
    }
    const matchedBadge = GYM_BADGE_BY_VALUE.get(trimmed);
    if (matchedBadge) {
      return {
        kind: 'badge',
        value: matchedBadge.value,
        badgeKey: matchedBadge.key,
        label: matchedBadge.label,
      };
    }
    const matchedBall = PIXEL_BALL_OPTIONS.find((opt) => opt.value === trimmed);
    if (matchedBall) {
      return {
        kind: 'ball',
        value: matchedBall.value,
        ballKey: matchedBall.key,
        label: matchedBall.label,
      };
    }
    const pokemonMatch = /^pokemon:(\d+)$/.exec(trimmed);
    if (pokemonMatch) {
      const id = Number.parseInt(pokemonMatch[1], 10);
      if (Number.isInteger(id) && id >= POKEDEX_MIN_ID && id <= POKEDEX_MAX_ID) {
        return {
          kind: 'pokemon',
          value: `pokemon:${id}`,
          pokemonId: id,
          label: getPokemonChineseName(id),
        };
      }
    }
  }
  if (normalizeProjectBadgeSeed(seed) === 'group') {
    return {
      kind: 'badge',
      value: LEAGUE_BADGE_OPTION.value,
      badgeKey: LEAGUE_BADGE_OPTION.key,
      label: LEAGUE_BADGE_OPTION.label,
    };
  }
  const fallbackBadge = pickDeterministicGymBadge(seed);
  return {
    kind: 'badge',
    value: fallbackBadge.value,
    badgeKey: fallbackBadge.key,
    label: fallbackBadge.label,
  };
}

/** Safely reads an optional `avatar` field from a channel summary before/after shared type updates. */
export function readChannelAvatar(channel?: (GroupChannelSummary & { avatar?: string | null }) | null): string | null {
  const raw = channel?.avatar;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

/** Safely reads a valid 1..1025 `avatarPokemonId` from a participant, member, or message record. */
export function readAvatarPokemonId(record?: { avatarPokemonId?: number | null } | null): number | null {
  const id = record?.avatarPokemonId;
  return typeof id === 'number' && Number.isInteger(id) && id >= POKEDEX_MIN_ID && id <= POKEDEX_MAX_ID
    ? id
    : null;
}

/** Resolves an explicit custom `avatarPokemonId` for a channel participant (preferring authoritative full-network `agentAvatarIndex`, then participant, then live `members`). */
export function resolveParticipantAvatarPokemonId(
  participant: GroupChannelParticipant | null | undefined,
  members?: readonly GroupMemberRecord[],
  agentAvatarIndex?: AgentAvatarIndex | null,
): number | null {
  if (!participant) return null;
  const participantWithMeta = participant as GroupChannelParticipant & {
    agentId?: string | null;
    avatarPokemonId?: number | null;
  };
  const authoritative = lookupAuthoritativeAvatarPokemonId(
    {
      nodeId: participant.nodeId,
      agentId: participantWithMeta.agentId,
      taskId: participant.taskId,
      sessionId: participant.sessionId,
    },
    agentAvatarIndex,
  );
  if (authoritative !== null) return authoritative;

  const direct = readAvatarPokemonId(participantWithMeta);
  if (direct !== null) return direct;
  if (!members || members.length === 0) return null;

  const targetTaskId = participant.taskId?.trim() || '';
  if (!targetTaskId) return null;
  const normalizedTargetNode = normalizeNodeId(participant.nodeId);
  const targetSessionId = participant.sessionId?.trim() || '';

  if (targetSessionId) {
    const bySession = members.find((m) => {
      const normMNode = normalizeNodeId(m.nodeId);
      return normMNode === normalizedTargetNode && (m.sessionId?.trim() || '') === targetSessionId;
    });
    const sessionAvatar = readAvatarPokemonId(bySession as (GroupMemberRecord & { avatarPokemonId?: number | null }) | undefined);
    if (sessionAvatar !== null) return sessionAvatar;
  }

  const byTask = members.find((m) => {
    const normMNode = normalizeNodeId(m.nodeId);
    return normMNode === normalizedTargetNode && m.taskId === targetTaskId;
  });
  return readAvatarPokemonId(byTask as (GroupMemberRecord & { avatarPokemonId?: number | null }) | undefined);
}

const SIZE_CLASSES: Record<
  AvatarSize,
  { box: string; text: string; dot: string; spinnerBox: string; spinnerIcon: string }
> = {
  xs: { box: 'h-5 w-5', text: 'text-[9px]', dot: 'h-1.5 w-1.5', spinnerBox: 'h-2.5 w-2.5', spinnerIcon: 'h-2 w-2' },
  sm: { box: 'h-6 w-6', text: 'text-[10px]', dot: 'h-2 w-2', spinnerBox: 'h-3 w-3', spinnerIcon: 'h-2 w-2' },
  md: { box: 'h-7 w-7', text: 'text-[11px]', dot: 'h-2 w-2', spinnerBox: 'h-3.5 w-3.5', spinnerIcon: 'h-2.5 w-2.5' },
  lg: { box: 'h-8 w-8', text: 'text-xs', dot: 'h-2.5 w-2.5', spinnerBox: 'h-3.5 w-3.5', spinnerIcon: 'h-2.5 w-2.5' },
  xl: { box: 'h-9 w-9', text: 'text-xs', dot: 'h-2.5 w-2.5', spinnerBox: 'h-4 w-4', spinnerIcon: 'h-3 w-3' },
};

/** Boss (`user`) frameless avatar displaying `/avatars/user-pikachu.jpg` with graceful Poké Ball SVG fallback. */
export function PokeBallAvatar({ size = 'md', className = '' }: { size?: AvatarSize; className?: string }) {
  const [imgFailed, setImgFailed] = useState(false);
  const dims = SIZE_CLASSES[size];

  return (
    <span
      aria-hidden="true"
      data-avatar-kind="user-pikachu"
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-md ${dims.box} ${className}`}
    >
      {imgFailed ? (
        <svg viewBox="0 0 36 36" className="h-full w-full" role="presentation">
          <defs>
            <clipPath id="pokeball-fallback-clip">
              <circle cx="18" cy="18" r="17" />
            </clipPath>
          </defs>
          <g clipPath="url(#pokeball-fallback-clip)">
            <rect x="0" y="0" width="36" height="18" fill="#ef4444" />
            <rect x="0" y="18" width="36" height="18" fill="#f8fafc" />
            <rect x="0" y="16" width="36" height="4" fill="#1e293b" />
            <circle cx="18" cy="18" r="6" fill="#1e293b" />
            <circle cx="18" cy="18" r="3.6" fill="#f8fafc" />
            <circle cx="18" cy="18" r="1.6" fill="#e2e8f0" />
          </g>
        </svg>
      ) : (
        <img
          src={USER_AVATAR_SRC}
          alt="老板"
          loading="lazy"
          decoding="async"
          onError={() => setImgFailed(true)}
          className="h-full w-full select-none object-cover"
        />
      )}
    </span>
  );
}

/** Alias for the boss user avatar component. */
export const UserAvatar = PokeBallAvatar;

export type PokemonAvatarBadgePosition = 'bottom-right' | 'bottom-left';

export type PokemonAvatarProps = {
  taskId?: string | null;
  nodeId?: string | null;
  sessionId?: string | null;
  /** Optional explicit 1..1025 Pokédex ID overriding the deterministic hash fallback. */
  avatarPokemonId?: number | null;
  label?: string | null;
  spec?: PokemonAvatarSpec;
  size?: AvatarSize;
  /** Optional custom width/height classes replacing the default `size` box dimensions. */
  boxClassName?: string;
  status?: ParticipantLiveStatus | null;
  /** Corner for the live presence badge (`bottom-right` default, `bottom-left` for left sprite in dual DM avatars). */
  badgePosition?: PokemonAvatarBadgePosition;
  /** Optional `data-project-avatar` attribute value when rendered via `ProjectAvatar`. */
  projectAvatarValue?: string;
  className?: string;
};

/** Nothing OS style 2x2 clockwise-chasing pixel matrix indicator for active/busy agents. */
export function PixelBusyMatrix({ className = 'h-2 w-2' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 6 6"
      shapeRendering="crispEdges"
      aria-hidden="true"
      data-pixel-busy-matrix="true"
      className={className}
    >
      <rect x="0" y="0" width="2" height="2" className="friday-pixel-dot-0 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="4" y="0" width="2" height="2" className="friday-pixel-dot-1 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="4" y="4" width="2" height="2" className="friday-pixel-dot-2 fill-[#16A34A] dark:fill-[#34D399]" />
      <rect x="0" y="4" width="2" height="2" className="friday-pixel-dot-3 fill-[#16A34A] dark:fill-[#34D399]" />
    </svg>
  );
}

/** Frameless transparent pixel Pokémon sprite avatar with crisp nearest-neighbor rendering, circular monogram fallback on error, and pixel presence badge (`idle` square green pixel / `busy` 2x2 chasing pixel matrix / `offline` subtle grayscale without badge). */
export function PokemonAvatar({
  taskId,
  nodeId,
  sessionId,
  avatarPokemonId,
  label,
  spec,
  size = 'md',
  boxClassName,
  status = null,
  badgePosition = 'bottom-right',
  projectAvatarValue,
  className = '',
}: PokemonAvatarProps) {
  const resolved =
    spec
    ?? getPokemonAvatarById(avatarPokemonId)
    ?? getPokemonAvatarForTask(taskId, nodeId, label, sessionId);
  const [imgFailed, setImgFailed] = useState(false);
  const dims = SIZE_CLASSES[size];
  const cornerClass = badgePosition === 'bottom-left' ? 'bottom-0 left-0' : 'bottom-0 right-0';

  return (
    <span
      data-avatar-kind="pokemon"
      data-pokemon-id={resolved.id}
      data-project-avatar={projectAvatarValue}
      data-avatar-status={status ?? ''}
      data-avatar-offline={status === 'offline' ? 'true' : 'false'}
      title={label ? `${label} · ${resolved.name}` : resolved.name}
      className={`relative inline-flex shrink-0 items-center justify-center transition-[filter,opacity] ${
        imgFailed ? `rounded-md ${resolved.bgClass}` : ''
      } ${boxClassName ?? dims.box} ${
        status === 'offline' ? 'opacity-60 grayscale' : ''
      } ${className}`}
    >
      {imgFailed ? (
        <span className={`font-semibold leading-none ${resolved.fallbackTextClass} ${dims.text}`}>
          {getAvatarFallbackInitial(label || taskId)}
        </span>
      ) : (
        <img
          src={resolved.src}
          alt={resolved.name}
          loading="lazy"
          decoding="async"
          onError={() => setImgFailed(true)}
          style={{ imageRendering: 'pixelated' }}
          className="h-full w-full select-none object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.28)] [image-rendering:pixelated]"
        />
      )}

      {status === 'idle' && (
        <span
          aria-hidden="true"
          data-avatar-status-badge="idle"
          data-badge-position={badgePosition}
          className={`pointer-events-none absolute z-10 rounded-[1px] bg-[#16A34A] ring-1 ring-background dark:bg-[#34D399] ${cornerClass} ${dims.dot}`}
        />
      )}

      {status === 'busy' && (
        <span
          aria-hidden="true"
          data-avatar-status-badge="busy"
          data-badge-position={badgePosition}
          className={`pointer-events-none absolute z-10 inline-flex items-center justify-center rounded-[2px] bg-background/95 ring-1 ring-emerald-500/40 ${cornerClass} ${dims.spinnerBox}`}
        >
          <PixelBusyMatrix className={dims.spinnerIcon} />
        </span>
      )}
    </span>
  );
}

// Shared 16x16 integer-grid pixel Poké Ball geometry (0..15 x 0..15).
const BALL_OUTLINE_PATH =
  'M5 0h6v1H5zM3 1h2v1H3zM11 1h2v1h-2zM2 2h1v1H2zM13 2h1v1h-1z'
  + 'M1 3h1v2H1zM14 3h1v2h-1zM0 5h1v6H0zM15 5h1v6h-1z'
  + 'M1 11h1v2H1zM14 11h1v2h-1zM2 13h1v1H2zM13 13h1v1h-1z'
  + 'M3 14h2v1H3zM11 14h2v1h-2zM5 15h6v1H5z';

const BALL_UPPER_DOME_PATH =
  'M5 1h6v1H5zM3 2h10v1H3zM2 3h12v2H2zM1 5h14v2H1z';

const BALL_DOME_HIGHLIGHT_PATH = 'M6 1h3v1H6zM7 2h2v1H7z';

const BALL_BELT_PATH =
  'M1 7h14v2H1zM7 6h2v1H7zM7 9h2v1H7z';

const BALL_LOWER_BASE_PATH =
  'M1 9h14v2H1zM2 11h12v2H2zM3 13h10v1H3zM5 14h6v1H5z';

const BALL_LOWER_SHADE_PATH =
  'M13 11h1v1h-1zM12 12h2v1h-2zM9 13h4v1H9zM5 14h6v1H5z';

// Master Ball accents: twin magenta side spots + symmetrical white pixel M.
const MASTER_BALL_SPOTS_PATH =
  'M3 2h2v1H3zM11 2h2v1h-2zM2 3h3v1H2zM11 3h3v1h-3zM2 4h2v1H2zM12 4h2v1h-2z';
const MASTER_BALL_SPOTS_HIGHLIGHT_PATH = 'M3 2h1v1H3zM12 2h1v1h-1z';
const MASTER_BALL_M_EMBLEM_PATH =
  'M5 2h1v4H5zM10 2h1v4h-1zM6 3h1v1H6zM9 3h1v1H9zM7 4h2v1H7z';

// Poké Ball accent: crisp specular shine on upper-left red dome.
const POKE_BALL_GLINT_PATH = 'M4 2h2v1H4zM3 3h2v1H3zM3 4h1v1H3z';

// Great Ball accents: twin iconic crimson shoulder stripes on blue dome.
const GREAT_BALL_STRIPES_PATH =
  'M3 2h2v1H3zM11 2h2v1h-2zM2 3h3v1H2zM11 3h3v1h-3zM2 4h2v2H2zM12 4h2v2h-2z';
const GREAT_BALL_STRIPES_HIGHLIGHT_PATH = 'M3 2h1v1H3zM12 2h1v1h-1z';

// Ultra Ball accents: iconic golden-yellow pixel H/U band across obsidian dome.
const ULTRA_BALL_GOLD_BAND_PATH =
  'M5 1h6v1H5zM4 2h2v5H4zM10 2h2v5h-2z';
const ULTRA_BALL_GOLD_HIGHLIGHT_PATH = 'M6 1h4v1H6zM4 2h1v2H4z';

// Premier Ball accent: subtle cool-white upper shading to keep the pure white dome crisp against light cards.
const PREMIER_BALL_UPPER_SHADE_PATH = 'M13 5h2v2h-2zM12 3h2v2h-2z';

function renderPixelBallSvg(ballKey: PixelBallKey) {
  if (ballKey === 'master') {
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path d={BALL_UPPER_DOME_PATH} fill="#7e22ce" />
        <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#a855f7" />
        <path d={MASTER_BALL_SPOTS_PATH} fill="#e11d8a" />
        <path d={MASTER_BALL_SPOTS_HIGHLIGHT_PATH} fill="#f472b6" />
        <path data-testid="master-ball-m-emblem" d={MASTER_BALL_M_EMBLEM_PATH} fill="#ffffff" />
        <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
        <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
        <path d={BALL_BELT_PATH} fill="#181826" />
        <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
        <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
      </svg>
    );
  }

  if (ballKey === 'poke') {
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path d={BALL_UPPER_DOME_PATH} fill="#dc2626" />
        <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#ef4444" />
        <path d={POKE_BALL_GLINT_PATH} fill="#fca5a5" />
        <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
        <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
        <path d={BALL_BELT_PATH} fill="#181826" />
        <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
        <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
      </svg>
    );
  }

  if (ballKey === 'great') {
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path d={BALL_UPPER_DOME_PATH} fill="#2563eb" />
        <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#60a5fa" />
        <path data-testid="great-ball-stripes" d={GREAT_BALL_STRIPES_PATH} fill="#dc2626" />
        <path d={GREAT_BALL_STRIPES_HIGHLIGHT_PATH} fill="#f87171" />
        <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
        <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
        <path d={BALL_BELT_PATH} fill="#181826" />
        <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
        <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
      </svg>
    );
  }

  if (ballKey === 'ultra') {
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path d={BALL_UPPER_DOME_PATH} fill="#27273a" />
        <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#3f3f5c" />
        <path data-testid="ultra-ball-gold-band" d={ULTRA_BALL_GOLD_BAND_PATH} fill="#eab308" />
        <path d={ULTRA_BALL_GOLD_HIGHLIGHT_PATH} fill="#fde047" />
        <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
        <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
        <path d={BALL_BELT_PATH} fill="#181826" />
        <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
        <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
      </svg>
    );
  }

  // Premier Ball: pure white hemispheres + crisp red equatorial belt.
  return (
    <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
      <path d={BALL_UPPER_DOME_PATH} fill="#ffffff" />
      <path d={PREMIER_BALL_UPPER_SHADE_PATH} fill="#e2e8f0" />
      <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
      <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
      <path d={BALL_BELT_PATH} fill="#dc2626" />
      <rect x="7" y="7" width="2" height="2" fill="#ffffff" />
      <path d={BALL_OUTLINE_PATH} fill="#334155" />
    </svg>
  );
}

function renderGenericPixelBadgeFallbackSvg(badgeKey: GymBadgeKey) {
  let hash = 2166136261;
  for (let i = 0; i < badgeKey.length; i += 1) {
    hash ^= badgeKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const palettes = [
    ['#38bdf8', '#0284c7', '#bae6fd'],
    ['#a78bfa', '#6d28d9', '#ede9fe'],
    ['#fb923c', '#c2410c', '#ffedd5'],
    ['#34d399', '#047857', '#d1fae5'],
    ['#f472b6', '#be185d', '#fce7f3'],
    ['#facc15', '#a16207', '#fef9c3'],
  ] as const;
  const [fill, shade, glint] = palettes[(hash >>> 0) % palettes.length] ?? palettes[0];
  return (
    <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
      <path
        d="M6 1h4v1H6zM4 2h2v1H4zM10 2h2v1h-2zM2 3h2v2H2zM12 3h2v2h-2zM1 5h1v6H1zM14 5h1v6h-1zM2 11h2v2H2zM12 11h2v2h-2zM4 13h2v1H4zM10 13h2v1h-2zM6 14h4v1H6z"
        fill="#1e1b2e"
      />
      <path d="M6 2h4v1H6zM4 3h8v2H4zM2 5h12v6H2zM4 11h8v2H4zM6 13h4v1H6z" fill={fill} />
      <path d="M9 6h5v5H9zM6 12h6v1H6z" fill={shade} />
      <path d="M5 4h2v2H5zM4 6h1v2H4z" fill={glint} />
    </svg>
  );
}

function GymBadgeArtwork({ badgeKey, label }: { badgeKey: GymBadgeKey; label: string }) {
  const [imgFailed, setImgFailed] = useState(false);

  if (imgFailed) {
    return isKantoGymBadgeKey(badgeKey)
      ? renderPixelBadgeSvg(badgeKey)
      : renderGenericPixelBadgeFallbackSvg(badgeKey);
  }

  return (
    <img
      src={`/avatars/badges/${badgeKey}.png`}
      alt={label}
      loading="lazy"
      decoding="async"
      onError={() => setImgFailed(true)}
      style={{ imageRendering: 'pixelated' }}
      className="h-full w-full select-none object-contain drop-shadow-[0_1px_1px_rgba(0,0,0,0.22)] [image-rendering:pixelated]"
    />
  );
}

/** 16x16 crispEdges pixel-art Kanto Gym Badges (8) + Main Group Golden League Emblem. */
function renderPixelBadgeSvg(badgeKey: KantoGymBadgeKey | 'league') {
  if (badgeKey === 'league') {
    // Golden Champion Crown-Shield crest for Main Work Group.
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M7 0h2v1H7zM2 1h2v1H2zM6 1h4v1H6zM12 1h2v1h-2zM1 2h1v4H1zM4 2h2v1H4zM10 2h2v1h-2zM14 2h1v4h-1zM2 6h1v5H2zM13 6h1v5h-1zM3 11h1v2H3zM12 11h1v2h-1zM4 13h2v1H4zM10 13h2v1h-2zM6 14h4v1H6z"
          fill="#1e1b2e"
        />
        <path
          d="M2 2h2v3H2zM6 2h4v3H6zM12 2h2v3h-2zM4 3h2v2H4zM10 3h2v2h-2zM2 5h12v1H2z"
          fill="#eab308"
        />
        <path d="M7 1h2v2H7zM3 2h1v2H3zM12 2h1v2h-1zM3 5h10v1H3z" fill="#fef08a" />
        <rect x="7" y="3" width="2" height="2" fill="#ef4444" />
        <path
          d="M3 6h10v5H3zM4 11h8v2H4zM6 13h4v1H6z"
          fill="#facc15"
        />
        <path
          d="M4 7h8v4H4zM5 11h6v1H5zM7 12h2v1H7z"
          fill="#312e81"
        />
        <path d="M5 7h3v3H5z" fill="#4338ca" />
        <path d="M7 8h2v2H7zM8 7h1v1H8zM6 9h1v1H6zM9 9h1v1H9zM7 10h2v1H7z" fill="#fef08a" />
      </svg>
    );
  }

  if (badgeKey === 'boulder') {
    // Gray faceted octagon (Boulder Badge).
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M5 1h6v1H5zM3 2h2v1H3zM11 2h2v1h-2zM2 3h1v2H2zM13 3h1v2h-1zM1 5h1v6H1zM14 5h1v6h-1zM2 11h1v2H2zM13 11h1v2h-1zM3 13h2v1H3zM11 13h2v1h-2zM5 14h6v1H5z"
          fill="#0f172a"
        />
        <path d="M5 2h6v1H5zM3 3h10v2H3zM2 5h12v6H2zM3 11h10v2H3zM5 13h6v1H5z" fill="#94a3b8" />
        <path d="M5 2h5v1H5zM3 3h4v2H3zM2 5h3v4H2z" fill="#e2e8f0" />
        <path d="M5 5h6v6H5z" fill="#cbd5e1" />
        <path d="M11 5h3v6h-3zM10 11h3v2h-3zM5 13h6v1H5zM8 11h3v2H8z" fill="#475569" />
      </svg>
    );
  }

  if (badgeKey === 'cascade') {
    // Azure teardrop (Cascade Badge).
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M7 1h2v1H7zM6 2h1v2H6zM9 2h1v2H9zM5 4h1v2H5zM10 4h1v2h-1zM4 6h1v2H4zM11 6h1v2h-1zM3 8h1v4H3zM12 8h1v4h-1zM4 12h1v1H4zM11 12h1v1h-1zM5 13h1v1H5zM10 13h1v1h-1zM6 14h4v1H6z"
          fill="#0c4a6e"
        />
        <path d="M7 2h2v2H7zM6 4h4v2H6zM5 6h6v2H5zM4 8h8v4H4zM5 12h6v1H5zM6 13h4v1H6z" fill="#0284c7" />
        <path d="M7 3h1v3H7zM6 6h2v4H6zM5 8h2v3H5z" fill="#38bdf8" />
        <path d="M6 7h1v3H6zM5 9h1v1H5z" fill="#e0f2fe" />
        <path d="M10 8h2v4h-2zM9 12h2v1H9zM6 13h4v1H6z" fill="#0369a1" />
      </svg>
    );
  }

  if (badgeKey === 'thunder') {
    // 8-point blazing amber-orange sun-star (Thunder Badge).
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M7 0h2v2H7zM7 14h2v2H7zM0 7h2v2H0zM14 7h2v2h-2zM2 2h2v2H2zM12 2h2v2h-2zM2 12h2v2H2zM12 12h2v2h-2zM5 2h2v2H5zM9 2h2v2H9zM2 5h2v2H2zM12 5h2v2h-2zM2 9h2v2H2zM12 9h2v2h-2zM5 12h2v2H5zM9 12h2v2H9z"
          fill="#431407"
        />
        <path
          d="M7 1h2v14H7zM1 7h14v2H1zM3 3h10v10H3z"
          fill="#f97316"
        />
        <path d="M5 4h6v8H5zM4 5h8v6H4z" fill="#facc15" />
        <path d="M6 6h4v4H6z" fill="#fef08a" />
        <path d="M10 10h2v2h-2zM7 12h2v2H7zM12 7h2v2h-2z" fill="#c2410c" />
      </svg>
    );
  }

  if (badgeKey === 'rainbow') {
    // 8-petal vibrant rainbow blossom (Rainbow Badge).
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M6 1h4v1H6zM3 2h3v1H3zM10 2h3v1h-3zM2 3h1v3H2zM13 3h1v3h-1zM1 6h1v4H1zM14 6h1v4h-1zM2 10h1v3H2zM13 10h1v3h-1zM3 13h3v1H3zM10 13h3v1h-3zM6 14h4v1H6z"
          fill="#1e1b4b"
        />
        <rect x="6" y="2" width="4" height="3" fill="#ef4444" />
        <rect x="10" y="3" width="3" height="3" fill="#f97316" />
        <rect x="11" y="6" width="3" height="4" fill="#facc15" />
        <rect x="10" y="10" width="3" height="3" fill="#22c55e" />
        <rect x="6" y="11" width="4" height="3" fill="#06b6d4" />
        <rect x="3" y="10" width="3" height="3" fill="#3b82f6" />
        <rect x="2" y="6" width="3" height="4" fill="#8b5cf6" />
        <rect x="3" y="3" width="3" height="3" fill="#ec4899" />
        <rect x="5" y="5" width="6" height="6" fill="#eab308" />
        <rect x="6" y="6" width="4" height="4" fill="#fef08a" />
      </svg>
    );
  }

  if (badgeKey === 'soul') {
    // Fuchsia faceted heart (Soul Badge).
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M3 2h4v1H3zM9 2h4v1H9zM2 3h1v2H2zM7 3h2v2H7zM13 3h1v2h-1zM1 5h1v3H1zM14 5h1v3h-1zM2 8h1v2H2zM13 8h1v2h-1zM3 10h1v1H3zM12 10h1v1h-1zM4 11h1v1H4zM11 11h1v1h-1zM5 12h1v1H5zM10 12h1v1h-1zM6 13h4v1H6z"
          fill="#4c0519"
        />
        <path
          d="M3 3h4v2H3zM9 3h4v2H9zM2 5h12v3H2zM3 8h10v2H3zM4 10h8v1H4zM5 11h6v1H5zM6 12h4v1H6z"
          fill="#ec4899"
        />
        <path d="M3 4h3v2H3zM4 6h2v1H4z" fill="#f9a8d4" />
        <rect x="4" y="4" width="1" height="1" fill="#fdf2f8" />
        <path d="M11 6h3v2h-3zM10 8h3v2h-3zM9 10h3v1H9zM7 11h4v1H7zM6 12h4v1H6z" fill="#be185d" />
      </svg>
    );
  }

  if (badgeKey === 'marsh') {
    // Concentric double golden rings (Marsh Badge).
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M5 1h6v1H5zM3 2h2v1H3zM11 2h2v1h-2zM2 3h1v2H2zM13 3h1v2h-1zM1 5h1v6H1zM14 5h1v6h-1zM2 11h1v2H2zM13 11h1v2h-1zM3 13h2v1H3zM11 13h2v1h-2zM5 14h6v1H5z"
          fill="#422006"
        />
        <path d="M5 2h6v1H5zM3 3h10v2H3zM2 5h12v6H2zM3 11h10v2H3zM5 13h6v1H5z" fill="#eab308" />
        <path d="M5 2h4v1H5zM3 3h3v2H3zM2 5h2v4H2z" fill="#fef08a" />
        <path d="M5 4h6v1H5zM4 5h1v6H4zM11 5h1v6h-1zM5 11h6v1H5z" fill="#713f12" />
        <path d="M5 5h6v6H5z" fill="#facc15" />
        <path d="M6 6h2v2H6z" fill="#fef9c3" />
        <path d="M9 8h2v3H9zM7 10h2v1H7z" fill="#ca8a04" />
      </svg>
    );
  }

  if (badgeKey === 'volcano') {
    // Crimson blazing flame (Volcano Badge).
    return (
      <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
        <path
          d="M7 1h2v1H7zM6 2h1v2H6zM9 2h1v2H9zM4 4h2v1H4zM10 4h2v1h-2zM3 5h1v2H3zM12 5h1v2h-1zM2 7h1v4H2zM13 7h1v4h-1zM3 11h1v2H3zM12 11h1v2h-1zM4 13h2v1H4zM10 13h2v1h-2zM6 14h4v1H6z"
          fill="#450a0a"
        />
        <path d="M7 2h2v3H7zM6 4h4v3H6zM4 5h8v2H4zM3 7h10v4H3zM4 11h8v2H4zM6 13h4v1H6z" fill="#dc2626" />
        <path d="M7 5h2v3H7zM5 8h6v3H5zM6 11h4v2H6z" fill="#f97316" />
        <path d="M7 9h2v3H7zM6 10h1v2H6zM9 10h1v1H9z" fill="#fde047" />
        <path d="M11 8h2v3h-2zM10 11h2v2h-2z" fill="#991b1b" />
      </svg>
    );
  }

  // Earth Badge: emerald twin-leaf sprout crest.
  return (
    <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
      <path
        d="M7 1h2v1H7zM5 2h2v1H5zM9 2h2v1H9zM2 4h3v1H2zM11 4h3v1h-3zM1 5h1v3H1zM14 5h1v3h-1zM2 8h2v1H2zM12 8h2v1h-2zM4 9h2v1H4zM10 9h2v1h-2zM6 10h1v4H6zM9 10h1v4H9zM7 14h2v1H7z"
        fill="#052e16"
      />
      <path
        d="M7 2h2v8H7zM5 3h6v3H5zM2 5h12v3H2zM4 8h8v1H4zM6 9h4v1H6zM7 10h2v4H7z"
        fill="#16a34a"
      />
      <path d="M7 2h1v4H7zM3 5h4v2H3zM10 5h3v1h-3z" fill="#4ade80" />
      <rect x="4" y="5" width="2" height="1" fill="#bbf7d0" />
      <path d="M8 7h5v1H8zM8 8h3v1H8zM8 10h1v4H8z" fill="#15803d" />
    </svg>
  );
}

/** Crisp 16x16 pixel-art Master Ball SVG emblem used as the dedicated Main Work Group avatar. */
export function MasterBallAvatar({
  size = 'md',
  boxClassName,
  className = '',
}: {
  size?: AvatarSize;
  boxClassName?: string;
  className?: string;
}) {
  const dims = SIZE_CLASSES[size];

  return (
    <span
      aria-hidden="true"
      data-avatar-kind="group"
      data-group-emblem="master-ball"
      className={`inline-flex shrink-0 items-center justify-center ${boxClassName ?? dims.box} ${className}`}
    >
      {renderPixelBallSvg('master')}
    </span>
  );
}

/** Crisp 16x16 pixel-art Ultra Ball SVG emblem exported for avatar pickers & project badges. */
export function ProjectBallAvatar({
  size = 'md',
  boxClassName,
  className = '',
}: {
  size?: AvatarSize;
  boxClassName?: string;
  className?: string;
}) {
  const dims = SIZE_CLASSES[size];

  return (
    <span
      aria-hidden="true"
      data-avatar-kind="project-group"
      data-group-emblem="ultra-ball"
      className={`inline-flex shrink-0 items-center justify-center ${boxClassName ?? dims.box} ${className}`}
    >
      {renderPixelBallSvg('ultra')}
    </span>
  );
}

export type ProjectAvatarProps = {
  /** Persisted project/channel avatar: `null` | `'badge:*'` | legacy `'ball:*'` | `'pokemon:<1..1025>'`. */
  avatar?: string | null;
  /** Stable project ID or channel ID used to deterministically assign one of the 8 Kanto Gym Badges (or `badge:league` for `'group'`) when `avatar` is unset. */
  seed?: string | null;
  size?: AvatarSize;
  boxClassName?: string;
  className?: string;
  label?: string;
  /** Lightly desaturates the emblem for archived/closed projects. */
  dimmed?: boolean;
};

/** Universal project & group avatar supporting 8 Kanto pixel Gym Badges, Main Group League Emblem, legacy Poké Balls, and all 1,025 Pokémon sprites. */
export function ProjectAvatar({
  avatar,
  seed,
  size = 'md',
  boxClassName,
  className = '',
  label,
  dimmed = false,
}: ProjectAvatarProps) {
  const dimmedClass = dimmed ? 'opacity-65 grayscale' : '';
  const parsed = parseProjectAvatar(avatar, seed);
  if (parsed.kind === 'pokemon') {
    const spec = getPokemonAvatarById(parsed.pokemonId);
    if (spec) {
      return (
        <PokemonAvatar
          spec={spec}
          label={label ?? spec.name}
          size={size}
          boxClassName={boxClassName}
          projectAvatarValue={parsed.value}
          className={`${dimmedClass} ${className}`.trim()}
        />
      );
    }
  }

  const dims = SIZE_CLASSES[size];
  if (parsed.kind === 'badge') {
    const emblemName = `${parsed.badgeKey}-badge`;
    return (
      <span
        aria-hidden="true"
        data-avatar-kind={parsed.badgeKey === 'league' ? 'group' : 'project-badge'}
        data-group-emblem={emblemName}
        data-project-avatar={parsed.value}
        data-avatar-archived={dimmed ? 'true' : 'false'}
        title={label ? `${label} · ${parsed.label}` : parsed.label}
        className={`inline-flex shrink-0 items-center justify-center transition-[filter,opacity] ${boxClassName ?? dims.box} ${dimmedClass} ${className}`}
      >
        {parsed.badgeKey === 'league' ? (
          renderPixelBadgeSvg('league')
        ) : (
          <GymBadgeArtwork key={parsed.badgeKey} badgeKey={parsed.badgeKey} label={parsed.label} />
        )}
      </span>
    );
  }

  const ballKey = parsed.kind === 'ball' ? parsed.ballKey : 'great';
  const emblemName = `${ballKey}-ball`;

  return (
    <span
      aria-hidden="true"
      data-avatar-kind={ballKey === 'great' ? 'group' : 'project-ball'}
      data-group-emblem={emblemName}
      data-project-avatar={parsed.value}
      data-avatar-archived={dimmed ? 'true' : 'false'}
      title={label ? `${label} · ${parsed.label}` : parsed.label}
      className={`inline-flex shrink-0 items-center justify-center transition-[filter,opacity] ${boxClassName ?? dims.box} ${dimmedClass} ${className}`}
    >
      {renderPixelBallSvg(ballKey)}
    </span>
  );
}

type GroupMosaicTile = {
  key: string;
  src: string;
  alt: string;
  isPokemon: boolean;
};

function rankMemberActivity(member: GroupMemberRecord): number {
  if (member.busy || member.state === 'running') return 0;
  if (member.alive || member.state === 'idle') return 1;
  if (member.state === 'external_locked') return 2;
  return 3;
}

function collectGroupMosaicTiles(
  channel: GroupChannelSummary,
  members?: readonly GroupMemberRecord[],
  agentAvatarIndex?: AgentAvatarIndex | null,
): GroupMosaicTile[] {
  const isMainGroup = channel.id === 'group';
  const tiles: GroupMosaicTile[] = [];
  const seenKeys = new Set<string>();

  const pushUniqueTile = (tile: GroupMosaicTile) => {
    if (tiles.length >= 4 || seenKeys.has(tile.key)) return;
    seenKeys.add(tile.key);
    tiles.push(tile);
  };

  if (isMainGroup) {
    const rawMembers = Array.isArray(members) ? [...members] : [];
    const activeMembers = rawMembers.filter((m) => {
      const mWithMeta = m as GroupMemberRecord & { agentId?: string | null };
      return !isArchivedAgentTarget(
        {
          nodeId: m.nodeId,
          agentId: mWithMeta.agentId,
          taskId: m.taskId,
          sessionId: m.sessionId,
          key: m.memberId,
        },
        agentAvatarIndex,
      );
    });
    const candidateMembers = activeMembers.length > 0 ? activeMembers : rawMembers;
    candidateMembers.sort((a, b) => {
      const aOwner = a.role === 'owner' || a.taskId === COORDINATOR_TASK_ID ? 0 : 1;
      const bOwner = b.role === 'owner' || b.taskId === COORDINATOR_TASK_ID ? 0 : 1;
      if (aOwner !== bOwner) return aOwner - bOwner;
      if (aOwner === 0 && bOwner === 0) {
        const aRemote = isRemoteNodeId(a.nodeId) ? 1 : 0;
        const bRemote = isRemoteNodeId(b.nodeId) ? 1 : 0;
        if (aRemote !== bRemote) return aRemote - bRemote;
      }
      const aRank = rankMemberActivity(a);
      const bRank = rankMemberActivity(b);
      if (aRank !== bRank) return aRank - bRank;
      const msgDiff = (b.messageCount ?? 0) - (a.messageCount ?? 0);
      if (msgDiff !== 0) return msgDiff;
      return (a.sessionLabel || a.taskTitle || a.memberId).localeCompare(
        b.sessionLabel || b.taskTitle || b.memberId,
        'zh-CN',
      );
    });

    for (const member of candidateMembers) {
      if (tiles.length >= 4) break;
      const mWithMeta = member as GroupMemberRecord & {
        agentId?: string | null;
        avatarPokemonId?: number | null;
      };
      const normNode = normalizeNodeId(member.nodeId);
      const dedupeKey = mWithMeta.agentId?.trim()
        ? `agent:${normNode}:${mWithMeta.agentId.trim()}`
        : `member:${normNode}:${member.taskId}:${member.sessionId || member.memberId}`;
      const authoritativeId = lookupAuthoritativeAvatarPokemonId(
        {
          nodeId: member.nodeId,
          agentId: mWithMeta.agentId,
          taskId: member.taskId,
          sessionId: member.sessionId,
        },
        agentAvatarIndex,
      );
      const pokemonId = authoritativeId ?? readAvatarPokemonId(mWithMeta);
      const label = member.sessionLabel || member.taskTitle || member.memberId;
      const spec =
        getPokemonAvatarById(pokemonId)
        ?? getPokemonAvatarForTask(member.taskId, member.nodeId, label, member.sessionId);
      pushUniqueTile({
        key: dedupeKey,
        src: spec.src,
        alt: label || spec.name,
        isPokemon: true,
      });
    }

    if (tiles.length > 0) {
      return tiles;
    }
  }

  // Project group (or main group fallback when `members` was omitted): build from channel.participants.
  const allAiParticipants = channel.participants.filter((p) => p.kind !== 'user');
  const activeAiParticipants = allAiParticipants.filter((p) => {
    const pWithMeta = p as GroupChannelParticipant & { agentId?: string | null };
    return !isArchivedAgentTarget(
      {
        nodeId: p.nodeId,
        agentId: pWithMeta.agentId,
        taskId: p.taskId,
        sessionId: p.sessionId,
        key: p.key,
      },
      agentAvatarIndex,
    );
  });
  const aiParticipants = activeAiParticipants.length > 0 ? activeAiParticipants : allAiParticipants;
  const sortedAi = [...aiParticipants].sort((a, b) => {
    const aPm = (a as GroupChannelParticipant & { memberRole?: string | null }).memberRole === 'pm' ? 0 : 1;
    const bPm = (b as GroupChannelParticipant & { memberRole?: string | null }).memberRole === 'pm' ? 0 : 1;
    return aPm - bPm;
  });

  for (const participant of sortedAi) {
    if (tiles.length >= 4) break;
    const pWithMeta = participant as GroupChannelParticipant & { agentId?: string | null };
    const normNode = normalizeNodeId(participant.nodeId);
    const dedupeKey = pWithMeta.agentId?.trim()
      ? `agent:${normNode}:${pWithMeta.agentId.trim()}`
      : `participant:${normNode}:${participant.taskId || ''}:${participant.sessionId || participant.key}`;
    const pokemonId = resolveParticipantAvatarPokemonId(participant, members, agentAvatarIndex);
    const label = participant.sessionLabel || participant.label || participant.taskTitle || '';
    const spec =
      getPokemonAvatarById(pokemonId)
      ?? getPokemonAvatarForTask(participant.taskId, participant.nodeId, label, participant.sessionId);
    pushUniqueTile({
      key: dedupeKey,
      src: spec.src,
      alt: label || spec.name,
      isPokemon: true,
    });
  }

  // Ensure a 1-AI project group with a user participant renders as a 2-tile mosaic (never confused with 1v1 DM).
  if (!isMainGroup && tiles.length === 1) {
    const userParticipant = channel.participants.find((p) => p.kind === 'user');
    if (userParticipant) {
      pushUniqueTile({
        key: 'user:local',
        src: USER_AVATAR_SRC,
        alt: userParticipant.label || '老板',
        isPokemon: false,
      });
    }
  }

  return tiles;
}

function GroupMosaicAvatar({
  tiles,
  label,
  size = 'md',
  dimmed = false,
}: {
  tiles: readonly GroupMosaicTile[];
  label?: string;
  size?: AvatarSize;
  dimmed?: boolean;
}) {
  const dims = SIZE_CLASSES[size];
  const dimmedClass = dimmed ? 'opacity-65 grayscale' : '';

  const renderTile = (tile: GroupMosaicTile, tileBoxClass: string) => (
    <span
      key={tile.key}
      data-mosaic-tile={tile.key}
      className={`inline-flex items-center justify-center overflow-hidden ${tileBoxClass}`}
    >
      <img
        src={tile.src}
        alt={tile.alt}
        loading="lazy"
        decoding="async"
        style={tile.isPokemon ? { imageRendering: 'pixelated' } : undefined}
        className={
          tile.isPokemon
            ? 'h-full w-full select-none object-contain'
            : 'h-full w-full select-none rounded-[2px] object-cover'
        }
      />
    </span>
  );

  return (
    <span
      aria-hidden="true"
      data-avatar-kind="group-mosaic"
      data-mosaic-count={tiles.length}
      data-avatar-archived={dimmed ? 'true' : 'false'}
      title={label}
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-[6px] border border-border/70 bg-muted/65 p-[2px] transition-[filter,opacity] ${dims.box} ${dimmedClass}`}
    >
      {tiles.length === 1 ? (
        <span className="flex h-full w-full items-center justify-center">
          {renderTile(tiles[0], 'h-full w-full')}
        </span>
      ) : tiles.length === 2 ? (
        <span className="grid h-full w-full grid-cols-2 place-items-center gap-px">
          {renderTile(tiles[0], 'h-full w-full')}
          {renderTile(tiles[1], 'h-full w-full')}
        </span>
      ) : tiles.length === 3 ? (
        <span className="flex h-full w-full flex-col items-center justify-center gap-px">
          <span className="flex h-[48%] w-full items-center justify-center">
            {renderTile(tiles[0], 'h-full w-1/2')}
          </span>
          <span className="grid h-[48%] w-full grid-cols-2 place-items-center gap-px">
            {renderTile(tiles[1], 'h-full w-full')}
            {renderTile(tiles[2], 'h-full w-full')}
          </span>
        </span>
      ) : (
        <span className="grid h-full w-full grid-cols-2 grid-rows-2 place-items-center gap-px">
          {tiles.slice(0, 4).map((tile) => renderTile(tile, 'h-full w-full'))}
        </span>
      )}
    </span>
  );
}

/** Renders the avatar for a channel row or header: IM-style member mosaic (1–4 tiles) for groups with ProjectAvatar fallback, single Pokémon (User ↔ Agent), or staggered dual-Pokémon for any 2-Agent DM, with custom `avatarPokemonId` priority and live presence badges. */
export function GroupChannelAvatar({
  channel,
  members,
  agentAvatarIndex,
  busyChannelByMember,
  groupBusyTooltip,
  size = 'md',
  dimmed = false,
}: {
  channel: GroupChannelSummary;
  members?: readonly GroupMemberRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  busyChannelByMember?: ReadonlyMap<string, string>;
  /** When set on a group/project-group channel, overlays the DM-style 2x2 PixelBusyMatrix badge at bottom-right. */
  groupBusyTooltip?: string | null;
  size?: AvatarSize;
  /** Lightly desaturates project group emblems for archived/closed projects. */
  dimmed?: boolean;
}) {
  const display = resolveChannelDisplay(channel);
  const dims = SIZE_CLASSES[size];
  if (display.avatarMode === 'group') {
    const isMainGroup = channel.id === 'group';
    const customAvatar = readChannelAvatar(channel as GroupChannelSummary & { avatar?: string | null });
    const mosaicTiles = customAvatar ? [] : collectGroupMosaicTiles(channel, members, agentAvatarIndex);
    const groupEmblem = customAvatar ? (
      <ProjectAvatar
        avatar={customAvatar}
        seed={resolveProjectChannelBadgeSeed(channel)}
        label={display.title}
        size={size}
        dimmed={dimmed}
      />
    ) : mosaicTiles.length > 0 ? (
      <GroupMosaicAvatar
        tiles={mosaicTiles}
        label={display.title}
        size={size}
        dimmed={dimmed}
      />
    ) : (
      <ProjectAvatar
        avatar={isMainGroup ? LEAGUE_BADGE_OPTION.value : null}
        seed={resolveProjectChannelBadgeSeed(channel)}
        label={display.title}
        size={size}
        dimmed={dimmed}
      />
    );
    const trimmedBusyTooltip = groupBusyTooltip?.trim() || '';
    if (!trimmedBusyTooltip) {
      return groupEmblem;
    }
    return (
      <span
        data-testid={`chat-channel-busy-badge-${channel.id}`}
        title={trimmedBusyTooltip}
        aria-label={trimmedBusyTooltip}
        className={`relative inline-flex shrink-0 items-center justify-center ${dims.box}`}
      >
        {groupEmblem}
        <span
          aria-hidden="true"
          data-avatar-status-badge="busy"
          data-badge-position="bottom-right"
          className={`pointer-events-none absolute bottom-0 right-0 z-10 inline-flex items-center justify-center rounded-[2px] bg-background/95 ring-1 ring-emerald-500/40 ${dims.spinnerBox}`}
        >
          <PixelBusyMatrix className={dims.spinnerIcon} />
        </span>
      </span>
    );
  }

  const statusOptions = busyChannelByMember
    ? { channelId: channel.id, busyChannelByMember }
    : undefined;

  // Two distinct agents: render clean staggered frameless dual Pokémon sprites with opposing outer corner status badges.
  if (display.avatarMode === 'dual' && display.primaryAgent && display.secondaryAgent) {
    const first = display.primaryAgent;
    const second = display.secondaryAgent;
    const firstStatus = resolveParticipantStatus(first, members, statusOptions);
    const secondStatus = resolveParticipantStatus(second, members, statusOptions);
    const firstAvatarId = resolveParticipantAvatarPokemonId(first, members, agentAvatarIndex);
    const secondAvatarId = resolveParticipantAvatarPokemonId(second, members, agentAvatarIndex);
    const dualSpriteBox = size === 'sm' ? 'h-4 w-4' : 'h-[18px] w-[18px]';
    return (
      <span
        data-avatar-kind="dual-pokemon"
        className={`relative inline-flex shrink-0 items-center justify-center ${dims.box}`}
      >
        <span className="absolute left-0 top-0.5 inline-flex">
          <PokemonAvatar
            taskId={first.taskId}
            nodeId={first.nodeId}
            sessionId={first.sessionId}
            avatarPokemonId={firstAvatarId}
            label={first.sessionLabel || first.label}
            size="xs"
            boxClassName={dualSpriteBox}
            status={firstStatus}
            badgePosition="bottom-left"
          />
        </span>
        <span className="absolute bottom-0 right-0 inline-flex">
          <PokemonAvatar
            taskId={second.taskId}
            nodeId={second.nodeId}
            sessionId={second.sessionId}
            avatarPokemonId={secondAvatarId}
            label={second.sessionLabel || second.label}
            size="xs"
            boxClassName={dualSpriteBox}
            status={secondStatus}
            badgePosition="bottom-right"
          />
        </span>
      </span>
    );
  }

  if (display.primaryAgent) {
    const target = display.primaryAgent;
    const targetStatus = resolveParticipantStatus(target, members, statusOptions);
    const targetAvatarId = resolveParticipantAvatarPokemonId(target, members, agentAvatarIndex);
    return (
      <PokemonAvatar
        taskId={target.taskId}
        nodeId={target.nodeId}
        sessionId={target.sessionId}
        avatarPokemonId={targetAvatarId}
        label={target.sessionLabel || target.label}
        size={size}
        status={targetStatus}
        badgePosition="bottom-right"
      />
    );
  }

  return <PokeBallAvatar size={size} />;
}
