import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Crown } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  type AgentRecord,
  type ProjectMemberRole,
} from '@/modules/agents/types';
import { PokemonAvatar, useGroupChatOptional } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { api, readApiJson } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import { formatPlatformBadge, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type { GroupChannelSummary } from '@/shared/types';
import { PixelChatIcon, PixelCloseIcon, PixelPlusIcon, PixelSearchIcon } from '@/shared/ui';

export type ProjectMembersPopoverProps = {
  projectId: string;
  projectTitle: string;
  projectNodeId?: string;
  open: boolean;
  onClose: () => void;
  /** Opens AgentCreateModal pre-bound to this project. */
  onOpenCreateAgent?: (projectId: string, projectNodeId?: string) => void;
};

/** Compact floating popover attached to a project row for binding/unbinding team Agents and toggling PM role. */
export default function ProjectMembersPopover({
  projectId,
  projectTitle,
  projectNodeId,
  open,
  onClose,
  onOpenCreateAgent,
}: ProjectMembersPopoverProps) {
  const agentsCtx = useAgentsOptional();
  const groupChat = useGroupChatOptional();
  const { nodes, selfPeerId, isNodeOffline: contextIsNodeOffline } = useNodes();
  const isNodeOffline = useCallback(
    (targetId?: string | null): boolean => {
      if (typeof contextIsNodeOffline === 'function') return contextIsNodeOffline(targetId);
      const norm = normalizePeerId(targetId, selfPeerId);
      const matched = nodes.find((n) => normalizePeerId(n.id, selfPeerId) === norm);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    [contextIsNodeOffline, nodes, selfPeerId],
  );
  const busySessionIds = useBusySessionIdSetOptional();
  const [filterQuery, setFilterQuery] = useState('');
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);
  const [openingGroupChat, setOpeningGroupChat] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target
        && typeof target.closest === 'function'
        && target.closest(`[data-testid="project-members-trigger-${projectId}"]`)
      ) {
        return;
      }
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [onClose, open, projectId]);

  const boundMembers = useMemo(
    () => agentsCtx?.getProjectMembers(projectId, projectNodeId) ?? [],
    [agentsCtx, projectId, projectNodeId],
  );
  const boundByAgentKey = useMemo(() => {
    const map = new Map<string, ProjectMemberRole>();
    for (const member of boundMembers) {
      map.set(`${normalizePeerId(member.agentNodeId, selfPeerId)}:${member.agentId}`, member.memberRole);
    }
    return map;
  }, [boundMembers, selfPeerId]);

  const activeAgents = useMemo(
    () => (agentsCtx?.agents ?? []).filter((agent) => agent.status !== 'archived'),
    [agentsCtx?.agents],
  );

  const filteredAgents = useMemo(() => {
    if (!filterQuery.trim()) return activeAgents;
    return activeAgents.filter((agent) =>
      matchesAnyFuzzyField(
        [agent.name, agent.role, agent.nodeName, resolveAgentPokemonSpec(agent).name],
        filterQuery,
      ),
    );
  }, [activeAgents, filterQuery]);

  if (!open) return null;

  const handleToggleMember = async (agent: AgentRecord) => {
    if (!agentsCtx || busyAgentId) return;
    const normalizedAgentNode = normalizePeerId(agent.nodeId, selfPeerId);
    const key = `${normalizedAgentNode}:${agent.id}`;
    const isBound = boundByAgentKey.has(key);
    setBusyAgentId(agent.id);
    setActionError(null);
    try {
      if (isBound) {
        await agentsCtx.removeProjectMember(projectId, agent.id, projectNodeId);
      } else {
        await agentsCtx.addProjectMember(
          projectId,
          { agentId: agent.id, agentNodeId: normalizedAgentNode, memberRole: 'member' },
          projectNodeId,
        );
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '更新成员失败');
    } finally {
      setBusyAgentId(null);
    }
  };

  const handleTogglePm = async (agent: AgentRecord, currentRole: ProjectMemberRole) => {
    if (!agentsCtx || busyAgentId) return;
    const nextRole: ProjectMemberRole = currentRole === 'pm' ? 'member' : 'pm';
    setBusyAgentId(agent.id);
    setActionError(null);
    try {
      await agentsCtx.addProjectMember(
        projectId,
        { agentId: agent.id, agentNodeId: normalizePeerId(agent.nodeId, selfPeerId), memberRole: nextRole },
        projectNodeId,
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '设置角色失败');
    } finally {
      setBusyAgentId(null);
    }
  };

  const handleOpenProjectGroupChat = async () => {
    if (!groupChat || openingGroupChat) return;
    setOpeningGroupChat(true);
    setActionError(null);
    try {
      const normalizedNode = normalizePeerId(projectNodeId, selfPeerId);
      const response = await api.tasks.openProjectGroupChat(
        projectId,
        isRemoteNode(normalizedNode, selfPeerId) ? normalizedNode : undefined,
      );
      const payload = await readApiJson<{ ok?: boolean; channel?: GroupChannelSummary }>(response);
      const channelId = payload.channel?.id?.trim();
      await groupChat.refreshChannels();
      if (channelId) {
        groupChat.openGroupChat(channelId);
      } else {
        groupChat.openGroupChat();
      }
      onClose();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : '打开项目群失败');
    } finally {
      setOpeningGroupChat(false);
    }
  };

  return (
    <div
      ref={containerRef}
      data-testid={`project-members-popover-${projectId}`}
      role="dialog"
      aria-label={`管理「${projectTitle}」项目成员`}
      onClick={(event) => event.stopPropagation()}
      className="absolute left-1 right-1 top-full z-40 mt-1 overflow-hidden rounded-lg border border-border/80 bg-popover/95 shadow-xl backdrop-blur-md"
    >
      <div className="border-b border-border/60 p-2">
        <div className="mb-1.5 flex items-center justify-between gap-1 px-0.5">
          <span className="truncate text-[11px] font-semibold text-foreground">
            项目成员 ({boundMembers.length})
          </span>
          <button
            type="button"
            aria-label="关闭成员面板"
            onClick={onClose}
            className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <PixelCloseIcon className="h-3 w-3" />
          </button>
        </div>
        <div className="relative">
          <PixelSearchIcon className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground/70" />
          <input
            type="text"
            aria-label="筛选团队人员"
            value={filterQuery}
            onChange={(event) => setFilterQuery(event.target.value)}
            placeholder="筛选人员或职能…"
            className="h-6 w-full rounded-md border border-border/60 bg-background pl-6 pr-2 text-[11px] text-foreground placeholder:text-muted-foreground/60 focus:border-primary/50 focus:outline-none"
          />
        </div>
      </div>

      <div className="max-h-52 space-y-0.5 overflow-y-auto p-1.5">
        {filteredAgents.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-muted-foreground">
            {activeAgents.length === 0 ? '暂无团队人员，点击下方新建' : '无匹配人员'}
          </div>
        ) : (
          filteredAgents.map((agent) => {
            const normalizedAgentNode = normalizePeerId(agent.nodeId, selfPeerId);
            const key = `${normalizedAgentNode}:${agent.id}`;
            const currentRole = boundByAgentKey.get(key);
            const isBound = currentRole !== undefined;
            const isPm = currentRole === 'pm';
            const spec = resolveAgentPokemonSpec(agent);
            const isAgentOffline = isNodeOffline(normalizedAgentNode);
            const liveStatus = isAgentOffline ? 'offline' : resolveAgentLiveStatus(agent, busySessionIds);
            const isRemote = isRemoteNode(normalizedAgentNode, selfPeerId);

            return (
              <div
                key={key}
                data-testid={`project-member-option-${agent.id}`}
                data-bound={isBound ? 'true' : 'false'}
                className="flex items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-accent/65"
              >
                <button
                  type="button"
                  disabled={busyAgentId === agent.id}
                  onClick={() => void handleToggleMember(agent)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left disabled:opacity-50"
                >
                  <span
                    aria-hidden="true"
                    className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[2px] border ${
                      isBound
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-border/80 bg-background'
                    }`}
                  >
                    {isBound && <Check className="h-2.5 w-2.5" />}
                  </span>
                  <span className={isAgentOffline ? 'shrink-0 grayscale opacity-65' : 'shrink-0'}>
                    <PokemonAvatar
                      spec={spec}
                      label={agent.name}
                      size="xs"
                      status={liveStatus}
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-xs font-medium text-foreground">{agent.name}</span>
                      {isRemote && (
                        <span className="font-pixel shrink-0 rounded-[2px] border border-border/60 bg-muted/60 px-1 text-[8px] text-muted-foreground">
                          {formatPlatformBadge(
                            nodes.find((n) => normalizePeerId(n.id, selfPeerId) === normalizedAgentNode)?.platform,
                            isRemote,
                          )}
                        </span>
                      )}
                      {isAgentOffline && (
                        <span className="shrink-0 rounded-[2px] border border-border/60 bg-muted/60 px-1 text-[9px] text-muted-foreground">
                          离线
                        </span>
                      )}
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">{agent.role}</div>
                  </div>
                </button>

                {isBound && (
                  <button
                    type="button"
                    data-testid={`project-member-pm-toggle-${agent.id}`}
                    aria-pressed={isPm}
                    title={isPm ? '取消 PM 标识' : '设为项目 PM'}
                    disabled={busyAgentId === agent.id}
                    onClick={() => void handleTogglePm(agent, currentRole)}
                    className={`font-pixel inline-flex h-5 shrink-0 items-center gap-0.5 rounded-[2px] border px-1 text-[9px] transition-colors ${
                      isPm
                        ? 'border-amber-500/60 bg-amber-500/15 text-amber-600 dark:text-amber-400'
                        : 'border-border/60 bg-background/70 text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <Crown className="h-2.5 w-2.5" />
                    <span>PM</span>
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {actionError && (
        <div className="border-t border-destructive/25 bg-destructive/10 px-2.5 py-1 text-[10px] text-destructive">
          {actionError}
        </div>
      )}

      {(onOpenCreateAgent || groupChat) && (
        <div className="flex items-center gap-1 border-t border-border/60 p-1.5">
          {groupChat && (
            <button
              type="button"
              data-testid={`project-members-group-chat-${projectId}`}
              disabled={openingGroupChat}
              onClick={() => void handleOpenProjectGroupChat()}
              className="flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
            >
              <PixelChatIcon className="h-3 w-3" />
              <span>项目群</span>
            </button>
          )}
          {onOpenCreateAgent && (
            <button
              type="button"
              data-testid={`project-members-create-agent-${projectId}`}
              onClick={() => {
                onClose();
                onOpenCreateAgent(projectId, projectNodeId);
              }}
              className="flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
            >
              <PixelPlusIcon className="h-3 w-3" />
              <span>新建人员</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
