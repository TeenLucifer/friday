import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents';
import {
  buildOfflineRemoteNodeIdSet,
  isArchivedAgentTarget,
  isRemoteNodeOffline,
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  PokemonAvatar,
  useGroupChat,
  type StartDmTarget,
  PixelBusyMatrix,
} from '@/modules/group-chat';
import { MobileBottomSheet } from '@/modules/mobile-chat/MobileBottomSheet';
import { useNodes } from '@/modules/nodes';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import {
  resolveActiveAgentDisplayAvatarId,
  useMegaVariantMap,
  useShinyVariantMap,
} from '@/shared/megaVariantStore';
import { COORDINATOR_TASK_ID, normalizePeerId } from '@/shared/nodeRouting';
import { useProviderProbesVersion } from '@/shared/providerProbesStore';

export type MobileNewDmDrawerProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStartedDm: (channelId: string) => void;
};

type NewDmCandidate = {
  key: string;
  name: string;
  avatarPokemonId: number | null;
  nodeId: string;
  taskId: string;
  sessionId: string | null;
  target: StartDmTarget;
};

/** Vaul bottom sheet triggered by the `+` button on Screen 1 to start a 1v1 DM with any online employee. */
export function MobileNewDmDrawer({
  open,
  onOpenChange,
  onStartedDm,
}: MobileNewDmDrawerProps) {
  const { members, memberNodes, agentAvatarIndex, startDmChannel } = useGroupChat();
  const agentsCtx = useAgentsOptional();
  const { nodes: workbenchNodes, selfPeerId } = useNodes();
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  const probesVersion = useProviderProbesVersion();
  const [query, setQuery] = useState('');
  const [startingKey, setStartingKey] = useState<string | null>(null);

  const offlineNodeIds = useMemo(
    () => buildOfflineRemoteNodeIdSet(memberNodes, workbenchNodes),
    [memberNodes, workbenchNodes],
  );

  const candidates = useMemo<NewDmCandidate[]>(() => {
    void probesVersion;
    const list: NewDmCandidate[] = [];
    const seen = new Set<string>();

    // Prefer authoritative persistent agents from AgentsContext first (covers idle/dormant online agents too).
    for (const agent of agentsCtx?.agents ?? []) {
      if (agent.status === 'archived') continue;
      const nodeId = normalizePeerId(agent.nodeId, selfPeerId);
      if (isRemoteNodeOffline(nodeId, offlineNodeIds)) continue;
      const dedupeKey = `agent:${nodeId}:${agent.id}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const taskId = agent.isCoordinator ? COORDINATOR_TASK_ID : agent.id;
      const liveAvatarId =
        lookupAuthoritativeAvatarPokemonId(
          {
            nodeId,
            agentId: agent.id,
            taskId,
            sessionId: agent.sessionId,
          },
          agentAvatarIndex,
        )
        ?? resolveActiveAgentDisplayAvatarId(agent, { megaVariantMap, shinyVariantMap, selfPeerId })
        ?? agent.avatarPokemonId
        ?? null;
      list.push({
        key: dedupeKey,
        name: agent.name?.trim() || agent.id,
        avatarPokemonId: liveAvatarId,
        nodeId,
        taskId,
        sessionId: agent.sessionId ?? null,
        target: {
          toAgentId: agent.id,
          toNodeId: nodeId,
          ...(agent.sessionId ? { toSessionId: agent.sessionId } : {}),
        },
      });
    }

    // Supplement any live group members not yet present in AgentsContext.
    for (const member of members) {
      const nodeId = normalizePeerId(member.nodeId, selfPeerId);
      if (isRemoteNodeOffline(nodeId, offlineNodeIds)) continue;
      if (
        isArchivedAgentTarget(
          {
            nodeId,
            agentId: member.agentId,
            taskId: member.taskId,
            sessionId: member.sessionId,
            memberId: member.memberId,
          },
          agentAvatarIndex,
        )
      ) {
        continue;
      }
      const authMeta = lookupAuthoritativeAgentMeta(
        {
          nodeId,
          agentId: member.agentId,
          taskId: member.taskId,
          sessionId: member.sessionId,
        },
        agentAvatarIndex,
      );
      const canonicalAgentId = member.agentId?.trim() || authMeta?.id?.trim() || null;
      const dedupeKey = canonicalAgentId
        ? `agent:${nodeId}:${canonicalAgentId}`
        : `member:${nodeId}:${member.taskId}:${member.sessionId || ''}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      list.push({
        key: dedupeKey,
        name: authMeta?.name?.trim() || member.sessionLabel?.trim() || member.taskTitle?.trim() || member.taskId,
        avatarPokemonId: authMeta?.avatarPokemonId ?? member.avatarPokemonId ?? null,
        nodeId,
        taskId: member.role === 'owner' ? COORDINATOR_TASK_ID : member.taskId,
        sessionId: member.sessionId ?? null,
        target: canonicalAgentId
          ? {
              toAgentId: canonicalAgentId,
              toNodeId: nodeId,
              ...(member.sessionId ? { toSessionId: member.sessionId } : {}),
            }
          : {
              toTaskId: member.taskId,
              toNodeId: nodeId,
              ...(member.sessionId ? { toSessionId: member.sessionId } : {}),
              ...(member.memberId ? { toMemberId: member.memberId } : {}),
            },
      });
    }

    return list;
  }, [agentAvatarIndex, agentsCtx?.agents, megaVariantMap, members, offlineNodeIds, probesVersion, selfPeerId, shinyVariantMap]);

  const filteredCandidates = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) return candidates;
    return candidates.filter((item) => matchesAnyFuzzyField([item.name], trimmed));
  }, [candidates, query]);

  const handleSelectCandidate = async (candidate: NewDmCandidate) => {
    if (startingKey) return;
    setStartingKey(candidate.key);
    try {
      const channel = await startDmChannel(candidate.target);
      if (channel?.id) {
        setQuery('');
        onStartedDm(channel.id);
      }
    } finally {
      setStartingKey(null);
    }
  };

  return (
    <MobileBottomSheet
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setQuery('');
        onOpenChange(nextOpen);
      }}
      title="发起私聊"
      testId="mobile-new-dm-drawer"
    >
      {/* 16px search input so iOS Safari never auto-zooms */}
      <div className="relative mb-3">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground/75" />
        <input
          type="text"
          data-testid="mobile-new-dm-search"
          aria-label="搜索成员"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="搜索在线成员…"
          className="friday-gba-input h-10 w-full pl-9 pr-3 text-base text-foreground placeholder:text-[var(--text-placeholder)] focus:outline-none dark:bg-[var(--surface-chat)]"
        />
      </div>

      {filteredCandidates.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">
          {query.trim() ? '无匹配成员' : '暂无在线成员'}
        </div>
      ) : (
        <ul className="divide-y divide-black/[0.05] dark:divide-white/[0.06]">
          {filteredCandidates.map((item) => {
            const isStarting = startingKey === item.key;
            return (
              <li key={item.key}>
                <button
                  type="button"
                  data-testid={`mobile-new-dm-item-${item.key}`}
                  disabled={Boolean(startingKey)}
                  onClick={() => void handleSelectCandidate(item)}
                  className="flex min-h-[56px] w-full items-center gap-3 py-2 text-left transition-colors active:bg-black/[0.04] disabled:opacity-55 dark:active:bg-white/[0.05]"
                >
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center bg-[var(--surface-hover)] [clip-path:var(--gba-cut)] dark:bg-[var(--surface-chat)]">
                    <PokemonAvatar
                      taskId={item.taskId}
                      nodeId={item.nodeId}
                      sessionId={item.sessionId}
                      avatarPokemonId={item.avatarPokemonId}
                      label={item.name}
                      size="lg"
                    />
                  </div>
                  <span className="min-w-0 flex-1 truncate text-[15px] font-medium text-foreground">
                    {item.name}
                  </span>
                  {isStarting && <PixelBusyMatrix className="h-4 w-4 shrink-0 text-muted-foreground" />}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </MobileBottomSheet>
  );
}
