import {
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import {
  resolveChannelDisplay,
  resolveParticipantStatus,
  resolveProjectChannelBadgeSeed,
} from '@/modules/group-chat/channelDisplay';
import {
  LEAGUE_BADGE_OPTION,
  parseProjectAvatar,
  PixelBusyMatrix,
  PokemonAvatar,
  ProjectAvatar,
  readChannelAvatar,
  resolveParticipantAvatarPokemonId,
} from '@/modules/group-chat/GroupChatAvatar';
import { getPokemonAvatarForTask } from '@/modules/group-chat/pokemonAvatars';
import type { GroupChannelSummary, GroupMemberRecord } from '@/shared/types';

export type ComposerBusyActor = {
  key: string;
  taskId: string;
  nodeId: string;
  sessionId: string | null;
  avatarPokemonId?: number | null;
  isOwner: boolean;
  displayName: string;
};

export type ComposerBusyStatus = {
  items: ComposerBusyActor[];
  label: string;
};

export type GroupChatComposerNameplateProps = {
  channel: GroupChannelSummary;
  members?: readonly GroupMemberRecord[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  busyChannelByMember?: ReadonlyMap<string, string>;
  busyStatus?: ComposerBusyStatus | null;
};

const NAMEPLATE_BORDER_CUTOUT_STYLE = {
  background:
    'linear-gradient(to bottom, hsl(var(--background)) 0%, hsl(var(--background)) 71%, hsl(var(--card)) 71%, hsl(var(--card)) 100%)',
};

/**
 * Heroic 1.5x Pokémon dialogue-frame pixel nameplate perched on the top border of the chat composer,
 * unifying target identity and live busy/processing status into a single crisp row:
 * - Single DM (User ↔ Agent): perched 28px pixel sprite + 14px pixel zh-Hans name + 11px Silkscreen Pokédex #ID (+ inline busy status when active).
 * - Dual DM (Agent ↔ Agent / Friday ↔ Agent): twin perched 28px pixel sprites + `A ↔ B` (+ inline busy status when active).
 * - Main Group: 24px 16x16 pixel Master Ball + `大师球` (+ inline busy actor sprites & status when active, or faint `ALL` when idle).
 * - Project Group: 24px pixel Poké Ball + `项目群` (+ inline busy actor sprites & status when active, or faint `TEAM` when idle).
 */
export function GroupChatComposerNameplate({
  channel,
  members,
  agentAvatarIndex,
  busyChannelByMember,
  busyStatus = null,
}: GroupChatComposerNameplateProps) {
  const display = resolveChannelDisplay(channel);
  const statusOptions = busyChannelByMember
    ? { channelId: channel.id, busyChannelByMember }
    : undefined;

  if (display.avatarMode === 'group') {
    const isMainGroup = channel.id === 'group';
    const channelAvatar = isMainGroup
      ? LEAGUE_BADGE_OPTION.value
      : readChannelAvatar(channel as GroupChannelSummary & { avatar?: string | null });
    const badgeSeed = resolveProjectChannelBadgeSeed(channel);
    const parsedAvatar = parseProjectAvatar(channelAvatar, badgeSeed);
    const isPokemonAvatar = parsedAvatar.kind === 'pokemon';
    const nameplateTitle = display.title.trim() || channel.title || '工作群';

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="group"
        style={NAMEPLATE_BORDER_CUTOUT_STYLE}
        className={`pointer-events-none absolute ${isPokemonAvatar ? '-top-[20px]' : '-top-[18px]'} left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-2 px-2 leading-none`}
      >
        <ProjectAvatar
          avatar={channelAvatar}
          seed={badgeSeed}
          label={nameplateTitle}
          size={isPokemonAvatar ? 'md' : 'sm'}
          boxClassName={isPokemonAvatar ? 'h-7 w-7' : 'h-6 w-6'}
        />
        <div className="flex min-w-0 items-center gap-1.5 pb-[4px]">
          <span className="truncate text-[13px] font-semibold leading-none text-foreground/90">
            {nameplateTitle}
          </span>
          {busyStatus && (
            <span
              data-testid="group-chat-typing-indicator"
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 items-center gap-1.5 text-[11px] leading-none text-emerald-600 dark:text-emerald-400"
            >
              <span aria-hidden="true" className="text-muted-foreground/45">·</span>
              <span aria-hidden="true" className="inline-flex shrink-0 -space-x-1">
                {busyStatus.items.slice(0, 3).map((item) => (
                  <PokemonAvatar
                    key={item.key}
                    taskId={item.taskId}
                    nodeId={item.nodeId}
                    sessionId={item.sessionId}
                    avatarPokemonId={
                      lookupAuthoritativeAvatarPokemonId(
                        { nodeId: item.nodeId, taskId: item.taskId, sessionId: item.sessionId },
                        agentAvatarIndex,
                      ) ?? item.avatarPokemonId
                    }
                    label={item.displayName}
                    size="xs"
                    boxClassName="h-4 w-4"
                  />
                ))}
              </span>
              <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{busyStatus.label}</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  if (display.avatarMode === 'dual' && display.primaryAgent && display.secondaryAgent) {
    const first = display.primaryAgent;
    const second = display.secondaryAgent;
    const firstSpec = getPokemonAvatarForTask(
      first.taskId,
      first.nodeId,
      first.label,
      first.sessionId,
      resolveParticipantAvatarPokemonId(first, members, agentAvatarIndex),
    );
    const secondSpec = getPokemonAvatarForTask(
      second.taskId,
      second.nodeId,
      second.label,
      second.sessionId,
      resolveParticipantAvatarPokemonId(second, members, agentAvatarIndex),
    );
    const firstStatus = resolveParticipantStatus(first, members, statusOptions);
    const secondStatus = resolveParticipantStatus(second, members, statusOptions);
    const isAnyBusy = firstStatus === 'busy' || secondStatus === 'busy' || Boolean(busyStatus);

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="dual"
        style={NAMEPLATE_BORDER_CUTOUT_STYLE}
        className="pointer-events-none absolute -top-[20px] left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-2 px-2 leading-none"
      >
        <span aria-hidden="true" className="inline-flex shrink-0 items-end -space-x-1">
          <img
            src={firstSpec.src}
            alt={firstSpec.name}
            data-testid="chat-composer-nameplate-sprite"
            data-pokemon-id={firstSpec.id}
            data-perch-busy={firstStatus === 'busy' ? 'true' : 'false'}
            style={{ imageRendering: 'pixelated' }}
            className={`h-7 w-7 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated] ${
              firstStatus === 'busy'
                ? 'friday-pixel-perch-busy'
                : firstStatus === 'offline'
                  ? 'opacity-60 grayscale'
                  : ''
            }`}
          />
          <img
            src={secondSpec.src}
            alt={secondSpec.name}
            data-testid="chat-composer-nameplate-sprite"
            data-pokemon-id={secondSpec.id}
            data-perch-busy={secondStatus === 'busy' ? 'true' : 'false'}
            style={{ imageRendering: 'pixelated' }}
            className={`h-7 w-7 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated] ${
              secondStatus === 'busy'
                ? 'friday-pixel-perch-busy'
                : secondStatus === 'offline'
                  ? 'opacity-60 grayscale'
                  : ''
            }`}
          />
        </span>
        <div className="flex min-w-0 items-center gap-1.5 pb-[4px]">
          <span className="font-pixel-zh shrink-0 text-[14px] leading-none text-foreground/90">
            {firstSpec.name}
          </span>
          <span className="font-pixel shrink-0 text-[11px] leading-none text-muted-foreground/55">
            ↔
          </span>
          <span className="font-pixel-zh shrink-0 text-[14px] leading-none text-foreground/90">
            {secondSpec.name}
          </span>
          {isAnyBusy && (
            <span
              data-testid="group-chat-typing-indicator"
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 items-center gap-1.5 pl-1 text-[11px] leading-none text-emerald-600 dark:text-emerald-400"
            >
              <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{busyStatus?.label || '正在处理中…'}</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  if (display.primaryAgent) {
    const target = display.primaryAgent;
    const spec = getPokemonAvatarForTask(
      target.taskId,
      target.nodeId,
      target.label,
      target.sessionId,
      resolveParticipantAvatarPokemonId(target, members, agentAvatarIndex),
    );
    const status = resolveParticipantStatus(target, members, statusOptions);
    const isBusy = status === 'busy' || Boolean(busyStatus);
    const dexLabel = `#${String(spec.id).padStart(4, '0')}`;

    return (
      <div
        data-testid="chat-composer-nameplate"
        data-nameplate-mode="single"
        style={NAMEPLATE_BORDER_CUTOUT_STYLE}
        className="pointer-events-none absolute -top-[20px] left-3 z-10 inline-flex max-w-[calc(100%-24px)] select-none items-end gap-2 px-2 leading-none"
      >
        <img
          src={spec.src}
          alt={spec.name}
          aria-hidden="true"
          data-testid="chat-composer-nameplate-sprite"
          data-pokemon-id={spec.id}
          data-perch-busy={isBusy ? 'true' : 'false'}
          style={{ imageRendering: 'pixelated' }}
          className={`h-7 w-7 shrink-0 object-contain drop-shadow-[0_1px_2px_rgba(0,0,0,0.32)] [image-rendering:pixelated] ${
            isBusy
              ? 'friday-pixel-perch-busy'
              : status === 'offline'
                ? 'opacity-60 grayscale'
                : ''
          }`}
        />
        <div className="flex min-w-0 items-center gap-1.5 pb-[4px]">
          <span className="font-pixel-zh shrink-0 text-[14px] leading-none text-foreground/90">
            {spec.name}
          </span>
          <span className="font-pixel shrink-0 text-[11px] leading-none text-muted-foreground/55">
            {dexLabel}
          </span>
          {isBusy && (
            <span
              data-testid="group-chat-typing-indicator"
              role="status"
              aria-live="polite"
              className="inline-flex min-w-0 items-center gap-1.5 pl-1 text-[11px] leading-none text-emerald-600 dark:text-emerald-400"
            >
              <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
              <span className="truncate">{busyStatus?.label || '对方正在处理中…'}</span>
            </span>
          )}
        </div>
      </div>
    );
  }

  return null;
}

/** Crisp 4px L-shaped pixel corner brackets that illuminate subtly when the chat composer is focused. */
export function GroupChatComposerCornerBrackets() {
  return (
    <>
      <span
        aria-hidden="true"
        data-composer-corner="tl"
        className="pointer-events-none absolute -left-[1px] -top-[1px] h-1.5 w-1.5 border-l-2 border-t-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
      <span
        aria-hidden="true"
        data-composer-corner="tr"
        className="pointer-events-none absolute -right-[1px] -top-[1px] h-1.5 w-1.5 border-r-2 border-t-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
      <span
        aria-hidden="true"
        data-composer-corner="bl"
        className="pointer-events-none absolute -bottom-[1px] -left-[1px] h-1.5 w-1.5 border-b-2 border-l-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
      <span
        aria-hidden="true"
        data-composer-corner="br"
        className="pointer-events-none absolute -bottom-[1px] -right-[1px] h-1.5 w-1.5 border-b-2 border-r-2 border-primary/85 opacity-0 transition-opacity group-focus-within/composer:opacity-100"
      />
    </>
  );
}
