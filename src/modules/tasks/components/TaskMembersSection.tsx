import { Crown, MessageCircle, UserMinus, UserPlus } from 'lucide-react';

import {
  PokemonAvatar,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import { resolveTaskAgentDisplaySpec } from '@/modules/tasks/utils/taskAgentAvatars';
import {
  makeMemberCompositeKey,
  type TaskAgentRecord,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { useMegaVariantMap, useShinyVariantMap } from '@/shared/megaVariantStore';
import { isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import { useProviderProbesVersion } from '@/shared/providerProbesStore';
import {
  FridaySelect,
  PixelBusyMatrix,
  PixelTerminalIcon,
  type FridaySelectOption,
} from '@/shared/ui';

function resolveMemberLiveStatus(
  agent: Pick<TaskAgentRecord, 'sessionId' | 'busy' | 'alive' | 'status'> | NonNullable<TaskProjectMemberRecord['agent']> | undefined,
  memberNodeId: string,
  busySessionIds: ReadonlySet<string>,
  selfPeerId?: string,
  isOfflineOrArchived = false,
): ParticipantLiveStatus | null {
  if (isOfflineOrArchived) return 'offline';
  const sessionId = agent?.sessionId;
  if (isLocalNode(memberNodeId, selfPeerId) && sessionId && busySessionIds.has(sessionId)) return 'busy';
  if (agent?.busy) return 'busy';
  if (agent?.alive) return 'idle';
  return 'offline';
}

export type TaskMembersSectionProps = {
  activeMembers: readonly TaskProjectMemberRecord[];
  loadingMembers: boolean;
  addMemberOpen: boolean;
  memberActionBusy: boolean;
  unboundAgentsCount: number;
  unboundAgentOptions: FridaySelectOption[];
  agentByCompositeKey: ReadonlyMap<string, TaskAgentRecord>;
  agentById: ReadonlyMap<string, TaskAgentRecord>;
  nodeNameById?: ReadonlyMap<string, string>;
  selfPeerId?: string;
  isNodeOffline?: (nodeId?: string | null) => boolean;
  busySessionIds: ReadonlySet<string>;
  canStartDm: boolean;
  readOnly?: boolean;
  onToggleAddMember: () => void;
  onBindMember: (selectionKey: string) => void;
  onToggleMemberPm: (member: TaskProjectMemberRecord) => void;
  onOpenMemberTerminal: (member: TaskProjectMemberRecord) => void;
  onStartMemberDm: (member: TaskProjectMemberRecord) => void;
  onUnbindMember: (member: TaskProjectMemberRecord) => void;
};

/** Project members binding section inside TaskDetailDrawer: add/unbind, PM crown toggle, terminal & DM actions. */
export function TaskMembersSection({
  activeMembers,
  loadingMembers,
  addMemberOpen,
  memberActionBusy,
  unboundAgentsCount,
  unboundAgentOptions,
  agentByCompositeKey,
  agentById,
  nodeNameById,
  selfPeerId,
  isNodeOffline,
  busySessionIds,
  canStartDm,
  readOnly = false,
  onToggleAddMember,
  onBindMember,
  onToggleMemberPm,
  onOpenMemberTerminal,
  onStartMemberDm,
  onUnbindMember,
}: TaskMembersSectionProps) {
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  useProviderProbesVersion();
  return (
    <section data-testid="drawer-members-section" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            项目成员
          </h4>
          <span className="text-[11px] tabular-nums text-muted-foreground/70">
            {activeMembers.length}
          </span>
          {loadingMembers && <PixelBusyMatrix className="h-2.5 w-2.5" />}
        </div>
        {!readOnly && (
          <button
            type="button"
            data-testid="drawer-add-member-toggle"
            disabled={unboundAgentsCount === 0 && !addMemberOpen && activeMembers.length > 0 && agentById.size > 0}
            title={
              unboundAgentsCount === 0 && !addMemberOpen && activeMembers.length > 0 && agentById.size > 0
                ? '所有活跃成员均已加入'
                : '添加成员'
            }
            onClick={onToggleAddMember}
            className="friday-gba-btn-secondary inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-45"
          >
            <UserPlus className="h-3 w-3" />
            <span>添加成员</span>
          </button>
        )}
      </div>

      {addMemberOpen && !readOnly && (
        <div
          data-testid="drawer-add-member-form"
          className="friday-gba-card p-2.5"
        >
          {unboundAgentsCount === 0 ? (
            <span className="text-[11px] text-muted-foreground">所有活跃成员均已加入该项目</span>
          ) : (
            <FridaySelect
              ariaLabel="选择要添加的成员"
              data-testid="drawer-add-member-agent-select"
              size="sm"
              value=""
              placeholder="选择成员…"
              defaultOpen
              disabled={memberActionBusy}
              options={unboundAgentOptions}
              onChange={onBindMember}
              className="w-full"
            />
          )}
        </div>
      )}

      {activeMembers.length === 0 ? (
        <p className="py-2 text-center text-[11px] text-muted-foreground/75">
          暂无项目成员
        </p>
      ) : (
        <div className="space-y-1.5">
          {(() => {
            const memberNameCounts = new Map<string, number>();
            const memberIdCounts = new Map<string, number>();
            const resolveSameNodeEmbedded = (
              member: TaskProjectMemberRecord,
              normalizedNode: string,
            ) => {
              if (!member.agent) return undefined;
              const embeddedNode = normalizePeerId(member.agent.nodeId ?? member.agentNodeId, selfPeerId);
              return embeddedNode === normalizedNode ? member.agent : undefined;
            };
            for (const member of activeMembers) {
              const normalizedNode = normalizePeerId(member.agentNodeId, selfPeerId);
              const memberKey = makeMemberCompositeKey(normalizedNode, member.agentId);
              const agent =
                agentByCompositeKey.get(memberKey) ?? resolveSameNodeEmbedded(member, normalizedNode);
              const memberName = agent?.name ?? member.agentId;
              memberNameCounts.set(memberName, (memberNameCounts.get(memberName) ?? 0) + 1);
              memberIdCounts.set(member.agentId, (memberIdCounts.get(member.agentId) ?? 0) + 1);
            }

            return activeMembers.map((member) => {
            const normalizedMemberNode = normalizePeerId(member.agentNodeId, selfPeerId);
            const memberKey = makeMemberCompositeKey(normalizedMemberNode, member.agentId);
            const poolAgent = agentByCompositeKey.get(memberKey);
            const agent = poolAgent ?? resolveSameNodeEmbedded(member, normalizedMemberNode);
            const memberName = agent?.name ?? member.agentId;
            const isPm = member.memberRole.toLowerCase() === 'pm';
            const isMemberNodeOffline = Boolean(isNodeOffline?.(normalizedMemberNode));
            const isMemberArchived = (poolAgent?.status ?? agent?.status) === 'archived';
            const isOfflineVisual = isMemberNodeOffline || isMemberArchived;
            const liveStatus = resolveMemberLiveStatus(
              agent,
              normalizedMemberNode,
              busySessionIds,
              selfPeerId,
              isOfflineVisual,
            );
            const hasSession = Boolean(agent?.sessionId);
            const isDuplicate =
              (memberNameCounts.get(memberName) ?? 0) > 1
              || (memberIdCounts.get(member.agentId) ?? 0) > 1;
            const showNodeBadge = isDuplicate || isRemoteNode(normalizedMemberNode, selfPeerId);
            const nodeLabel =
              poolAgent?.nodeName?.trim()
              || nodeNameById?.get(normalizedMemberNode)
              || (isRemoteNode(normalizedMemberNode, selfPeerId) ? normalizedMemberNode : '本机');
            return (
              <div
                key={`${member.agentNodeId}:${member.agentId}`}
                data-testid={`drawer-member-row-${member.agentId}`}
                data-member-node-id={normalizedMemberNode}
                data-member-offline={isMemberNodeOffline ? 'true' : 'false'}
                className="friday-gba-card group flex items-center justify-between gap-2 px-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    data-offline-sprite={isOfflineVisual ? 'true' : 'false'}
                    className={isOfflineVisual ? 'shrink-0 opacity-75 saturate-[0.35]' : 'shrink-0'}
                  >
                    <PokemonAvatar
                      taskId={member.agentId}
                      nodeId={member.agentNodeId}
                      sessionId={agent?.sessionId}
                      label={memberName}
                      spec={resolveTaskAgentDisplaySpec(agent, { megaVariantMap, shinyVariantMap, selfPeerId })}
                      size="sm"
                      boxClassName="h-5 w-5"
                      status={
                        isOfflineVisual
                          ? null
                          : liveStatus === 'busy'
                            ? 'busy'
                            : liveStatus === 'idle'
                              ? 'idle'
                              : null
                      }
                    />
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">{memberName}</span>
                      {showNodeBadge && (
                        <span
                          data-testid={`drawer-member-node-badge-${normalizedMemberNode}-${member.agentId}`}
                          className="max-w-[110px] truncate rounded-sm bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                          title={nodeLabel}
                        >
                          {nodeLabel}
                        </span>
                      )}
                      {isMemberNodeOffline && (
                        <span
                          data-testid={`drawer-member-offline-badge-${member.agentId}`}
                          title="所属节点当前离线"
                          className="shrink-0 rounded-sm bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                        >
                          离线
                        </span>
                      )}
                      {!isMemberNodeOffline && isMemberArchived && (
                        <span
                          data-testid={`drawer-member-archived-badge-${member.agentId}`}
                          className="shrink-0 rounded-sm bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground"
                        >
                          已归档
                        </span>
                      )}
                      {isPm && (
                        <span
                          data-testid={`drawer-member-pm-badge-${member.agentId}`}
                          className="font-pixel rounded-sm bg-[var(--gba-warm)] px-1.5 py-0.5 text-[9px] uppercase leading-none text-[var(--gba-gold-text)]"
                        >
                          PM
                        </span>
                      )}
                      {agent?.isCoordinator && (
                        <span className="shrink-0 rounded-[2px] bg-[color-mix(in_srgb,var(--gba-blue)_15%,transparent)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-primary dark:text-[var(--gba-blue)]">
                          总控
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    data-testid={`drawer-toggle-pm-${member.agentId}`}
                    aria-pressed={isPm}
                    disabled={memberActionBusy || readOnly}
                    title={readOnly ? '离线只读' : (isPm ? '当前项目 PM（点击取消）' : '设为项目 PM')}
                    aria-label={isPm ? `取消「${memberName}」的 PM 身份` : `将「${memberName}」设为项目 PM`}
                    onClick={() => onToggleMemberPm(member)}
                    className={`rounded-sm p-1 transition-all disabled:cursor-not-allowed disabled:opacity-40 ${
                      isPm
                        ? 'opacity-0 text-[var(--gba-gold-text)] hover:bg-[var(--gba-warm)] group-hover:opacity-100 group-focus-within:opacity-100'
                        : 'opacity-0 text-muted-foreground hover:bg-[var(--gba-warm)] hover:text-[var(--gba-gold-text)] group-hover:opacity-100 group-focus-within:opacity-100'
                    }`}
                  >
                    <Crown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={!hasSession || readOnly}
                    title={readOnly ? '离线只读' : (hasSession ? `打开 ${memberName} 终端` : '请先启动该人员终端')}
                    aria-label={`打开「${memberName}」终端`}
                    onClick={() => onOpenMemberTerminal(member)}
                    className="rounded-sm p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
                  >
                    <PixelTerminalIcon className="h-3.5 w-3.5" />
                  </button>
                  {canStartDm && (
                    <button
                      type="button"
                      title={`单聊 ${memberName}`}
                      aria-label={`单聊「${memberName}」`}
                      onClick={() => onStartMemberDm(member)}
                      className="rounded-sm p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <MessageCircle className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={memberActionBusy || readOnly}
                    title={readOnly ? '离线只读' : `解绑 ${memberName}`}
                    aria-label={`解绑「${memberName}」`}
                    onClick={() => onUnbindMember(member)}
                    className="rounded-sm p-1 text-muted-foreground opacity-0 transition-all hover:bg-destructive/15 hover:text-destructive group-hover:opacity-100 group-focus-within:opacity-100 disabled:opacity-40"
                  >
                    <UserMinus className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          });
          })()}
        </div>
      )}
    </section>
  );
}
