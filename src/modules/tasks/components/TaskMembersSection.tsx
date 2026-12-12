import { Crown, MessageCircle, UserMinus, UserPlus } from 'lucide-react';

import {
  PokemonAvatar,
  type ParticipantLiveStatus,
} from '@/modules/group-chat';
import {
  makeMemberCompositeKey,
  resolvePokemonSpecById,
  type TaskAgentRecord,
  type TaskProjectMemberRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import {
  FridaySelect,
  PixelBusyMatrix,
  PixelTerminalIcon,
  type FridaySelectOption,
} from '@/shared/ui';

function resolveMemberLiveStatus(
  agent: Pick<TaskAgentRecord, 'sessionId' | 'busy' | 'alive'> | NonNullable<TaskProjectMemberRecord['agent']> | undefined,
  memberNodeId: string,
  busySessionIds: ReadonlySet<string>,
  selfPeerId?: string,
): ParticipantLiveStatus | null {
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
  return (
    <section data-testid="drawer-members-section" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h4 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
            项目成员
          </h4>
          <span className="font-pixel rounded-sm bg-muted px-1.5 py-0.5 text-[9px] tabular-nums text-muted-foreground">
            {activeMembers.length}
          </span>
          {loadingMembers && <PixelBusyMatrix className="h-2.5 w-2.5" />}
        </div>
        {!readOnly && (
          <button
            type="button"
            data-testid="drawer-add-member-toggle"
            onClick={onToggleAddMember}
            className="inline-flex items-center gap-1 rounded border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/60 hover:text-primary"
          >
            <UserPlus className="h-3 w-3" />
            <span>添加成员</span>
          </button>
        )}
      </div>

      {addMemberOpen && !readOnly && (
        <div
          data-testid="drawer-add-member-form"
          className="rounded border border-primary/40 bg-background/80 p-2"
        >
          {unboundAgentsCount === 0 ? (
            <span className="text-[11px] text-muted-foreground">所有活跃成员均已加入该项目</span>
          ) : (
            <FridaySelect
              ariaLabel="选择要添加的成员"
              data-testid="drawer-add-member-agent-select"
              size="sm"
              value=""
              placeholder="选择要添加的成员..."
              defaultOpen
              disabled={memberActionBusy}
              options={unboundAgentOptions}
              onChange={onBindMember}
              className="w-full bg-card"
            />
          )}
        </div>
      )}

      {activeMembers.length === 0 ? (
        <div className="rounded border border-dashed border-border/70 px-3 py-3 text-center text-[11px] text-muted-foreground/80">
          暂无项目成员
        </div>
      ) : (
        <div className="space-y-1.5">
          {(() => {
            const memberNameCounts = new Map<string, number>();
            const memberIdCounts = new Map<string, number>();
            for (const member of activeMembers) {
              const memberKey = makeMemberCompositeKey(member.agentNodeId, member.agentId);
              const agent = agentByCompositeKey.get(memberKey) ?? member.agent ?? agentById.get(member.agentId);
              const memberName = agent?.name ?? member.agentId;
              memberNameCounts.set(memberName, (memberNameCounts.get(memberName) ?? 0) + 1);
              memberIdCounts.set(member.agentId, (memberIdCounts.get(member.agentId) ?? 0) + 1);
            }

            return activeMembers.map((member) => {
            const memberKey = makeMemberCompositeKey(member.agentNodeId, member.agentId);
            const normalizedMemberNode = normalizePeerId(member.agentNodeId, selfPeerId);
            const poolAgent = agentByCompositeKey.get(memberKey);
            const agent = poolAgent ?? member.agent ?? agentById.get(member.agentId);
            const memberName = agent?.name ?? member.agentId;
            const roleLabel = agent?.role?.trim() || '成员';
            const isPm = member.memberRole.toLowerCase() === 'pm';
            const liveStatus = resolveMemberLiveStatus(agent, normalizedMemberNode, busySessionIds, selfPeerId);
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
                className="flex items-center justify-between gap-2 rounded border border-border/70 bg-background/60 px-2.5 py-1.5"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <PokemonAvatar
                    taskId={member.agentId}
                    nodeId={member.agentNodeId}
                    sessionId={agent?.sessionId}
                    label={memberName}
                    spec={resolvePokemonSpecById(agent?.avatarPokemonId)}
                    size="sm"
                    boxClassName="h-5 w-5"
                    status={liveStatus}
                  />
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-foreground">{memberName}</span>
                      {showNodeBadge && (
                        <span
                          data-testid={`drawer-member-node-badge-${normalizedMemberNode}-${member.agentId}`}
                          className="max-w-[110px] truncate rounded border border-border/70 bg-muted/70 px-1 py-0.5 text-[9px] font-medium leading-none text-muted-foreground"
                          title={nodeLabel}
                        >
                          {nodeLabel}
                        </span>
                      )}
                      {isPm && (
                        <span
                          data-testid={`drawer-member-pm-badge-${member.agentId}`}
                          className="rounded bg-amber-500/20 px-1 py-0.5 text-[9px] font-semibold uppercase leading-none text-amber-600 dark:text-amber-300"
                        >
                          PM
                        </span>
                      )}
                      <span
                        data-testid={`drawer-member-role-badge-${member.agentId}`}
                        className="rounded bg-muted px-1 py-0.5 text-[9px] font-semibold leading-none text-muted-foreground"
                      >
                        {roleLabel}
                      </span>
                    </div>
                    {agent?.provider && (
                      <span className="font-mono text-[10px] uppercase text-muted-foreground/75">
                        {agent.provider}
                      </span>
                    )}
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
                    className={`rounded p-1 transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                      isPm
                        ? 'bg-amber-500/15 text-amber-500 hover:bg-amber-500/25'
                        : 'text-muted-foreground hover:bg-amber-500/15 hover:text-amber-500'
                    }`}
                  >
                    <Crown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={!hasSession || readOnly}
                    title={readOnly ? '离线只读' : (hasSession ? `打开 ${memberName} 终端` : '请先在左侧团队面板启动该人员终端')}
                    aria-label={`打开「${memberName}」终端`}
                    onClick={() => onOpenMemberTerminal(member)}
                    className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
                  >
                    <PixelTerminalIcon className="h-3.5 w-3.5" />
                  </button>
                  {canStartDm && (
                    <button
                      type="button"
                      title={`单聊 ${memberName}`}
                      aria-label={`单聊「${memberName}」`}
                      onClick={() => onStartMemberDm(member)}
                      className="rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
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
                    className="rounded p-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:opacity-50"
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
