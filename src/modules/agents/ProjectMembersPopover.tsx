import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Crown } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  resolveAgentLiveStatus,
  resolveAgentPokemonSpec,
  type AgentRecord,
  type ProjectMemberRole,
} from '@/modules/agents/types';
import { PokemonAvatar } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import { matchesAnyFuzzyField } from '@/shared/fuzzySearch';
import { formatPlatformBadge, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import { PixelPlusIcon, PixelSearchIcon } from '@/shared/ui';

export type ProjectMembersPopoverProps = {
  projectId: string;
  projectTitle: string;
  projectNodeId?: string;
  open: boolean;
  onClose: () => void;
  /** Opens AgentCreateModal pre-bound to this project. */
  onOpenCreateAgent?: (projectId: string, projectNodeId?: string) => void;
};

/** Compact floating L2 popover attached to a project row for binding/unbinding team Agents and toggling PM role. */
export default function ProjectMembersPopover({
  projectId,
  projectTitle,
  projectNodeId,
  open,
  onClose,
  onOpenCreateAgent,
}: ProjectMembersPopoverProps) {
  const agentsCtx = useAgentsOptional();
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
        [agent.name, agent.isCoordinator ? '总控' : '', agent.nodeName, resolveAgentPokemonSpec(agent).name],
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

  const showSearch = activeAgents.length > 5 || filterQuery.length > 0;

  return (
    <div
      ref={containerRef}
      data-testid={`project-members-popover-${projectId}`}
      role="dialog"
      aria-label={`管理「${projectTitle}」项目成员`}
      onClick={(event) => event.stopPropagation()}
      className="friday-gba-menu friday-gba-step-enter absolute left-1 right-1 top-full z-40 mt-1 overflow-hidden bg-[var(--surface-sidebar)] shadow-2xl"
    >
      <div className="border-b border-[var(--surface-hairline)] p-2.5">
        <div className="flex items-center justify-between gap-1 px-0.5">
          <span className="truncate text-[11px] font-semibold text-foreground">
            项目成员 ({boundMembers.length})
          </span>
        </div>
        {showSearch && (
          <div className="relative mt-1.5">
            <PixelSearchIcon className="pointer-events-none absolute left-2 top-1/2 h-3 w-3 -translate-y-1/2 text-muted-foreground/70" />
            <input
              type="text"
              aria-label="筛选团队人员"
              value={filterQuery}
              onChange={(event) => setFilterQuery(event.target.value)}
              placeholder="搜索成员…"
              className="friday-gba-input h-7 w-full border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] pl-6 pr-2 text-[11px] text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
            />
          </div>
        )}
      </div>

      <div className="max-h-52 space-y-0.5 overflow-y-auto p-1.5">
        {filteredAgents.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-muted-foreground">
            {activeAgents.length === 0 ? '暂无团队人员' : '无匹配人员'}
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
                className="group flex items-center gap-1.5 px-2 py-1.5 transition-colors hover:bg-[var(--surface-hover)]"
              >
                <span
                  aria-hidden="true"
                  className="friday-gba-cursor w-2.5 shrink-0 text-[9px] text-[var(--gba-gold-cursor)] opacity-0 transition-opacity group-hover:opacity-100"
                >
                  ▶
                </span>
                <button
                  type="button"
                  disabled={busyAgentId === agent.id}
                  onClick={() => void handleToggleMember(agent)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left disabled:opacity-50"
                >
                  <span
                    aria-hidden="true"
                    className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center border ${
                      isBound
                        ? 'border-primary bg-primary text-primary-foreground'
                        : 'border-[var(--surface-hairline)] bg-[var(--surface-bubble)]'
                    }`}
                  >
                    {isBound && <Check className="h-2.5 w-2.5" />}
                  </span>
                  <span
                    data-offline-sprite={isAgentOffline ? 'true' : 'false'}
                    className={isAgentOffline ? 'shrink-0 opacity-75 saturate-[0.35]' : 'shrink-0'}
                  >
                    <PokemonAvatar
                      spec={spec}
                      label={agent.name}
                      size="xs"
                      status={!isAgentOffline && liveStatus === 'busy' ? 'busy' : null}
                    />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1">
                      <span className="truncate text-xs font-medium text-foreground">{agent.name}</span>
                      {isRemote && (
                        <span className="font-pixel shrink-0 bg-[var(--surface-bubble)] px-1 text-[10px] text-muted-foreground">
                          {formatPlatformBadge(
                            nodes.find((n) => normalizePeerId(n.id, selfPeerId) === normalizedAgentNode)?.platform,
                            isRemote,
                          )}
                        </span>
                      )}
                      {isAgentOffline && (
                        <span
                          data-testid={`project-member-offline-${agent.id}`}
                          className="shrink-0 rounded-sm bg-[var(--surface-bubble)] px-1 text-[10px] font-medium leading-none text-muted-foreground"
                        >
                          离线
                        </span>
                      )}
                    </div>
                    {agent.isCoordinator && <div className="text-[10px] text-muted-foreground">总控</div>}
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
                    className={`inline-flex h-5 shrink-0 items-center gap-0.5 px-1.5 text-[10px] font-medium transition-opacity ${
                      isPm
                        ? 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                        : 'bg-[var(--surface-bubble)] text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100'
                    }`}
                  >
                    <Crown className="h-2.5 w-2.5" />
                    <span className="font-pixel text-[10px]">PM</span>
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>

      {actionError && (
        <div className="border-t border-[var(--surface-hairline)] bg-destructive/10 px-2.5 py-1 text-[10px] text-destructive">
          {actionError}
        </div>
      )}

      {onOpenCreateAgent && (
        <div className="border-t border-[var(--surface-hairline)] p-1.5">
          <button
            type="button"
            data-testid={`project-members-create-agent-${projectId}`}
            onClick={() => {
              onClose();
              onOpenCreateAgent(projectId, projectNodeId);
            }}
            className="flex w-full items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
          >
            <PixelPlusIcon className="h-3 w-3" />
            <span>新建人员</span>
          </button>
        </div>
      )}
    </div>
  );
}
