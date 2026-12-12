import {
  buildCanonicalAgentKey,
  parseCanonicalAgentKey,
  parseCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import {
  isProjectGroupChannelId,
  MAIN_GROUP_CHANNEL_ID,
} from '@/modules/group-chat/channel-addressing.js';
import { isAgentToAgentDmParticipants } from '@/modules/group-chat/dm-routing-policy.js';
import type { GroupChannelRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type ChannelAccessAction = 'read' | 'write';

export type ChannelAclErrorCode =
  | 'CHANNEL_ACCESS_DENIED'
  | 'CHANNEL_READ_ONLY_OVERSIGHT'
  | 'AGENT_ARCHIVED';

export type ChannelAclResult =
  | { allowed: true }
  | { allowed: false; statusCode: 403; code: ChannelAclErrorCode; message: string };

export type ChannelAclChannelInput = Pick<GroupChannelRecord, 'id' | 'kind' | 'participants'>;

export function isUserActorKey(actorKey: string | null | undefined): boolean {
  return typeof actorKey === 'string' && actorKey.trim() === USER_GLOBAL_ID;
}

export function isAgentToAgentDmChannel(channel: ChannelAclChannelInput): boolean {
  if (channel.kind !== 'dm') return false;
  return isAgentToAgentDmParticipants(channel.participants ?? [], channel.id);
}

/**
 * Returns true when `actorKey` (`user:global` or `agent:<peerId>:<agentId>`) is a direct
 * participant of `channel` (matching `participants[].key`, `(nodeId, agentId)`, or canonical DM ID).
 */
export function isActorChannelParticipant(
  channel: ChannelAclChannelInput,
  actorKey: string,
): boolean {
  const cleanActor = actorKey.trim();
  if (!cleanActor) return false;

  const isUser = cleanActor === USER_GLOBAL_ID;
  const parsedActor = isUser ? null : parseCanonicalAgentKey(cleanActor);

  for (const p of channel.participants ?? []) {
    const pKey = p.key?.trim() || '';
    if (pKey === cleanActor) return true;
    if (isUser && (p.kind === 'user' || pKey === USER_GLOBAL_ID)) {
      return true;
    }
    if (parsedActor) {
      if (p.agentId?.trim() && p.nodeId?.trim()) {
        const canonical = buildCanonicalAgentKey(p.nodeId.trim(), p.agentId.trim());
        if (canonical === cleanActor) return true;
      }
      const parsedP = parseCanonicalAgentKey(pKey);
      if (parsedP && parsedP.peerId === parsedActor.peerId && parsedP.agentId === parsedActor.agentId) {
        return true;
      }
    }
  }

  if (channel.kind === 'dm') {
    const dmKeys = parseCanonicalDmChannelId(channel.id);
    if (dmKeys && dmKeys.includes(cleanActor)) {
      return true;
    }
  }

  return false;
}

/**
 * Evaluates FRIDAY v3.1.0's unified 4x3 Channel ACL Matrix (zero coordinator backdoors):
 * - Main Group (`group`): Boss + all agents can read & write.
 * - Project Group (`project:<uuid>`): Boss + bound members can read & write; non-members (including unbound coordinators) -> 403 `CHANNEL_ACCESS_DENIED`.
 * - Boss 1v1 DM (`dm:agent:X__user:global`): ONLY Boss + party X can read & write; all other agents (including coordinators) -> 403 `CHANNEL_ACCESS_DENIED`.
 * - Agent-to-Agent DM (`dm:agent:A__agent:B`): ONLY A & B can read & write; Boss has global read-only oversight (write -> 403 `CHANNEL_READ_ONLY_OVERSIGHT`); all other agents -> 403 `CHANNEL_ACCESS_DENIED`.
 */
export function evaluateChannelAccess(input: {
  actorKey: string;
  channel: ChannelAclChannelInput;
  action: ChannelAccessAction;
}): ChannelAclResult {
  const actorKey = input.actorKey.trim();
  const { channel, action } = input;

  if (!actorKey) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'CHANNEL_ACCESS_DENIED',
      message: 'Caller identity is required to access chat channels.',
    };
  }

  // 1. Main Group (`group`): open to boss and all agents.
  if (channel.id === MAIN_GROUP_CHANNEL_ID) {
    return { allowed: true };
  }

  const isBoss = isUserActorKey(actorKey);

  // 2. Project Group (`project:<uuid>`): boss + explicitly bound members only.
  if (isProjectGroupChannelId(channel.id)) {
    if (isBoss || isActorChannelParticipant(channel, actorKey)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 403,
      code: 'CHANNEL_ACCESS_DENIED',
      message: `Actor "${actorKey}" is not a bound member of project group "${channel.id}".`,
    };
  }

  // 3 & 4. Direct Messages (`dm:...`).
  if (channel.kind === 'dm') {
    if (isAgentToAgentDmChannel(channel)) {
      if (isBoss) {
        if (action === 'read') {
          return { allowed: true };
        }
        return {
          allowed: false,
          statusCode: 403,
          code: 'CHANNEL_READ_ONLY_OVERSIGHT',
          message: `Agent-to-agent DM "${channel.id}" is read-only for boss oversight.`,
        };
      }
      if (isActorChannelParticipant(channel, actorKey)) {
        return { allowed: true };
      }
      return {
        allowed: false,
        statusCode: 403,
        code: 'CHANNEL_ACCESS_DENIED',
        message: `Actor "${actorKey}" cannot access third-party agent DM "${channel.id}".`,
      };
    }

    // Boss 1v1 DM (`dm:agent:X__user:global`).
    if (isBoss || isActorChannelParticipant(channel, actorKey)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 403,
      code: 'CHANNEL_ACCESS_DENIED',
      message: `Actor "${actorKey}" cannot access private 1v1 DM "${channel.id}".`,
    };
  }

  // Default deny for any unrecognized channel kind when non-boss.
  if (isBoss || isActorChannelParticipant(channel, actorKey)) {
    return { allowed: true };
  }
  return {
    allowed: false,
    statusCode: 403,
    code: 'CHANNEL_ACCESS_DENIED',
    message: `Actor "${actorKey}" does not have ${action} permission for channel "${channel.id}".`,
  };
}

/** Asserts channel access per FRIDAY v3.1.0 ACL matrix, throwing `AppError(403)` on denial. */
export function assertChannelAccess(input: {
  actorKey: string;
  channel: ChannelAclChannelInput;
  action: ChannelAccessAction;
}): void {
  const verdict = evaluateChannelAccess(input);
  if (!verdict.allowed) {
    throw new AppError(verdict.message, {
      code: verdict.code,
      statusCode: verdict.statusCode,
    });
  }
}

/** Returns true when `actorKey` is allowed to read `channel` (used by `list_my_channels`). */
export function canReadChannel(actorKey: string, channel: ChannelAclChannelInput): boolean {
  return evaluateChannelAccess({ actorKey, channel, action: 'read' }).allowed;
}

/**
 * Hard-blocks opening or sending a DM to an archived/retired agent (local or replicated),
 * throwing `403 AGENT_ARCHIVED` to prevent wasted wakeups and token burn.
 */
export function assertTargetAgentNotArchived(
  status: string | null | undefined,
  targetLabel?: string | null,
): void {
  if (typeof status === 'string' && status.trim().toLowerCase() === 'archived') {
    const label = targetLabel?.trim() || 'target agent';
    throw new AppError(
      `Cannot open or send a direct message to archived agent "${label}".`,
      {
        code: 'AGENT_ARCHIVED',
        statusCode: 403,
      },
    );
  }
}
