import {
  parseCanonicalAgentKey,
  parseCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import { parseParticipantKey } from '@/modules/group-chat/channel-addressing.js';

export type DmPolicyParticipant = {
  key: string;
  kind?: string | null;
  nodeId?: string | null;
};

function extractParticipantPeerId(participant: DmPolicyParticipant): string | null {
  const key = typeof participant.key === 'string' ? participant.key.trim() : '';
  if (key === USER_GLOBAL_ID || participant.kind === 'user') {
    return null;
  }
  const explicitNodeId = typeof participant.nodeId === 'string' ? participant.nodeId.trim() : '';
  if (explicitNodeId) {
    return explicitNodeId;
  }
  const parsedAgent = parseCanonicalAgentKey(key);
  if (parsedAgent?.peerId) {
    return parsedAgent.peerId;
  }
  const parsedLegacy = parseParticipantKey(key);
  if (parsedLegacy?.nodeId) {
    return parsedLegacy.nodeId;
  }
  return null;
}

function isSameActorKey(participant: DmPolicyParticipant, callerActorKey: string): boolean {
  const participantKey = typeof participant.key === 'string' ? participant.key.trim() : '';
  if (!participantKey || !callerActorKey) return false;
  if (participantKey === callerActorKey) return true;
  if (callerActorKey === USER_GLOBAL_ID) {
    return participant.kind === 'user' || participantKey === USER_GLOBAL_ID;
  }
  const callerAgent = parseCanonicalAgentKey(callerActorKey);
  if (!callerAgent) return false;
  const participantAgent = parseCanonicalAgentKey(participantKey);
  if (participantAgent) {
    return participantAgent.peerId === callerAgent.peerId && participantAgent.agentId === callerAgent.agentId;
  }
  return false;
}

/**
 * Returns true when a DM channel (or its participant list) represents an agent-to-agent
 * direct message (i.e. `user:global` is NOT a participant).
 */
export function isAgentToAgentDmParticipants(
  participants: ReadonlyArray<DmPolicyParticipant>,
  channelId?: string | null,
): boolean {
  if (participants.some((p) => p.kind === 'user' || p.key?.trim() === USER_GLOBAL_ID)) {
    return false;
  }
  if (typeof channelId === 'string' && channelId.trim()) {
    const parsedDm = parseCanonicalDmChannelId(channelId.trim());
    if (parsedDm) {
      return !parsedDm.includes(USER_GLOBAL_ID);
    }
  }
  return participants.length >= 2;
}

/**
 * Resolves the peerId of the counterpart participant from `callerActorKey`'s perspective in a DM.
 *
 * Rules (FRIDAY v3.1.0):
 * - If `callerActorKey` is NOT a participant in `participants` (e.g. a 3rd-party node or boss
 *   observing an `A <-> B` DM in read-only oversight), returns `null` so read-only observation
 *   never raises an offline error.
 * - If `callerActorKey` is an agent messaging `user:global` (Boss 1v1 DM), returns `null`
 *   (the human boss is global and never tied to one offline peer).
 * - If `callerActorKey` is `user:global` messaging agent X (Boss 1v1 DM), returns X's `peerId`.
 * - If `callerActorKey` is agent A (`nodeA`) messaging agent B (`nodeB`), returns `nodeB`.
 */
export function resolveDmCounterpartPeerId(
  participants: ReadonlyArray<DmPolicyParticipant>,
  callerActorKey: string,
): string | null {
  const cleanCaller = typeof callerActorKey === 'string' ? callerActorKey.trim() : '';
  if (!cleanCaller || !Array.isArray(participants) || participants.length === 0) {
    return null;
  }

  const callerIsParticipant = participants.some((p) => isSameActorKey(p, cleanCaller));
  if (!callerIsParticipant) {
    return null;
  }

  for (const participant of participants) {
    if (isSameActorKey(participant, cleanCaller)) continue;
    return extractParticipantPeerId(participant);
  }

  return null;
}

/**
 * Evaluates whether a DM write by `callerActorKey` on `selfPeerId` should be rejected with
 * `403 OWNER_NODE_OFFLINE` based on the counterpart participant's owning node reachability
 * (supporting both 1-hop direct and active 2-hop relayed peers).
 *
 * Third-party nodes / read-only observers are never blocked here (`false`).
 */
export function isDmWriteBlockedByOfflinePeer(input: {
  participants: ReadonlyArray<DmPolicyParticipant>;
  callerActorKey: string;
  selfPeerId: string;
  isPeerReachable: (peerId: string) => boolean;
}): boolean {
  const counterpartPeerId = resolveDmCounterpartPeerId(input.participants, input.callerActorKey);
  if (!counterpartPeerId) {
    return false;
  }
  const cleanSelfPeerId = typeof input.selfPeerId === 'string' ? input.selfPeerId.trim() : '';
  if (cleanSelfPeerId && counterpartPeerId === cleanSelfPeerId) {
    return false;
  }
  return !input.isPeerReachable(counterpartPeerId);
}
