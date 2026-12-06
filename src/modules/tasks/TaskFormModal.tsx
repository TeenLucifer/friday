import { useEffect, useMemo, useState } from 'react';
import { Check } from 'lucide-react';

import { PokemonAvatar } from '@/modules/group-chat';
import {
  BOARD_COLUMNS,
  bindTaskMember,
  fetchAllAgents,
  isFridayAgent,
  normalizeBoardTaskStatus,
  resolvePokemonSpecById,
  type BoardTaskStatus,
  type TaskAgentRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { isRemoteNodeId, normalizeNodeId } from '@/shared/nodeRouting';
import { FridaySelect, PixelCloseIcon, type FridaySelectOption } from '@/shared/ui';
import type {
  WorkbenchRepoInfo,
  WorkbenchTask,
} from '@/shared/types';

type TaskFormModalProps = {
  initialTask?: WorkbenchTask | null;
  defaultStatus?: BoardTaskStatus;
  defaultParentId?: string | null;
  parentCandidates?: WorkbenchTask[];
  hasSubtasks?: boolean;
  availableRepos: WorkbenchRepoInfo[];
  availableAgents?: TaskAgentRecord[];
  nodeId?: string;
  onMembersBound?: () => void;
  onClose: () => void;
  onSubmit: (values: {
    id?: string;
    title: string;
    parentId?: string | null;
    status: BoardTaskStatus;
    repos: string[];
    goal?: string;
  }) => Promise<WorkbenchTask | { id: string } | void>;
};

const CANONICAL_ROLE_RANK = new Map<string, number>([
  ['总控', 0],
  ['工程全栈', 1],
  ['算法全栈', 2],
  ['项目验收', 3],
]);

function formatAgentNodeGroup(nodeId?: string | null, nodeName?: string | null): string {
  const normalized = normalizeNodeId(nodeId);
  const remote = isRemoteNodeId(normalized);
  const displayName = nodeName?.trim() || (remote ? normalized : '本机');
  return `${remote ? 'WIN' : 'MAC'} · ${displayName}`;
}

function compareGroupedAgents(
  a: { nodeId?: string | null; nodeName?: string | null; role?: string | null; name: string },
  b: { nodeId?: string | null; nodeName?: string | null; role?: string | null; name: string },
): number {
  const aRemote = isRemoteNodeId(normalizeNodeId(a.nodeId));
  const bRemote = isRemoteNodeId(normalizeNodeId(b.nodeId));
  if (aRemote !== bRemote) return aRemote ? 1 : -1;

  const aGroup = formatAgentNodeGroup(a.nodeId, a.nodeName);
  const bGroup = formatAgentNodeGroup(b.nodeId, b.nodeName);
  if (aGroup !== bGroup) return aGroup.localeCompare(bGroup, 'zh-CN');

  const aRole = a.role?.trim() || '';
  const bRole = b.role?.trim() || '';
  const aRank = CANONICAL_ROLE_RANK.get(aRole) ?? 99;
  const bRank = CANONICAL_ROLE_RANK.get(bRole) ?? 99;
  if (aRank !== bRank) return aRank - bRank;
  if (aRole !== bRole) return aRole.localeCompare(bRole, 'zh-CN');

  return a.name.localeCompare(b.name, 'zh-CN');
}

/** Used by KanbanBoard and SidebarTaskPanel to create or edit a workbench project/subtask. */
export default function TaskFormModal({
  initialTask,
  defaultStatus = 'in_progress',
  defaultParentId = null,
  parentCandidates = [],
  hasSubtasks = false,
  availableRepos,
  availableAgents,
  nodeId,
  onMembersBound,
  onClose,
  onSubmit,
}: TaskFormModalProps) {
  const isEditing = Boolean(initialTask);
  const isFriday = initialTask?.id === '_friday';
  // Only allow selecting top-level regular tasks (exclude self, _friday, and any task that is already a subtask).
  const selectableParents = parentCandidates.filter(
    (candidate) => candidate.id !== '_friday' && !candidate.parentId && candidate.id !== initialTask?.id,
  );
  const canSelectParent = !isFriday && !hasSubtasks;

  const [title, setTitle] = useState(initialTask?.title ?? '');
  const [slug, setSlug] = useState(initialTask?.id ?? '');
  const [parentId, setParentId] = useState<string>(initialTask?.parentId ?? defaultParentId ?? '');
  const [status, setStatus] = useState<BoardTaskStatus>(
    normalizeBoardTaskStatus(initialTask?.status ?? defaultStatus),
  );
  const [repos, setRepos] = useState<string[]>(() => {
    if (initialTask) return initialTask.repos;
    if (defaultParentId) {
      const parent = parentCandidates.find((candidate) => candidate.id === defaultParentId);
      if (parent && parent.repos.length > 0) return [...parent.repos];
    }
    return [];
  });
  const [reposManuallyEdited, setReposManuallyEdited] = useState(false);
  const [goal, setGoal] = useState('');

  // Project creation member selection (PM defaults to Friday; optional extra members).
  const [fetchedAgents, setFetchedAgents] = useState<TaskAgentRecord[]>([]);
  const [pmOverride, setPmOverride] = useState<string | null>(null);
  const [memberAgentIds, setMemberAgentIds] = useState<string[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const isCreatingProject = !isEditing && !parentId;

  useEffect(() => {
    if (!isCreatingProject || (availableAgents && availableAgents.length > 0)) return;
    let cancelled = false;
    void fetchAllAgents('all')
      .then((fetched) => {
        if (!cancelled) setFetchedAgents(fetched);
      })
      .catch(() => {
        // Agents API may be unavailable in legacy standalone tests; gracefully omit member picker.
      });
    return () => {
      cancelled = true;
    };
  }, [availableAgents, isCreatingProject]);

  const agents = availableAgents && availableAgents.length > 0 ? availableAgents : fetchedAgents;

  const activeAgents = useMemo(
    () => agents.filter((agent) => agent.status !== 'archived'),
    [agents],
  );

  const defaultFridayPmId = useMemo(
    () => activeAgents.find((agent) => isFridayAgent(agent))?.id ?? '',
    [activeAgents],
  );
  const pmAgentId = pmOverride ?? defaultFridayPmId;

  const memberCandidates = useMemo(
    () => activeAgents.filter((agent) => agent.id !== pmAgentId),
    [activeAgents, pmAgentId],
  );

  const statusSelectOptions = useMemo<readonly FridaySelectOption[]>(() => {
    const base: FridaySelectOption[] = BOARD_COLUMNS.map((col) => ({
      value: col.status,
      label: col.title,
    }));
    if (isEditing && !isFriday) {
      base.push({ value: 'archived', label: '已归档' });
    }
    return base;
  }, [isEditing, isFriday]);

  const parentSelectOptions = useMemo<readonly FridaySelectOption[]>(
    () => [
      { value: '', label: '无（顶层项目）' },
      ...selectableParents.map((candidate) => ({
        value: candidate.id,
        label: candidate.title,
      })),
    ],
    [selectableParents],
  );

  const pmSelectOptions = useMemo<readonly FridaySelectOption[]>(() => {
    const sorted = [...activeAgents].sort(compareGroupedAgents);
    return [
      { value: '', label: '暂不指定 PM' },
      ...sorted.map((agent) => ({
        value: agent.id,
        label: agent.name,
        icon: (
          <PokemonAvatar
            taskId={agent.id}
            nodeId={agent.nodeId}
            sessionId={agent.sessionId}
            label={agent.name}
            spec={resolvePokemonSpecById(agent.avatarPokemonId)}
            size="xs"
            boxClassName="h-4 w-4"
          />
        ),
        group: formatAgentNodeGroup(agent.nodeId, agent.nodeName),
        badge: agent.role?.trim() || (isFridayAgent(agent) ? '总控' : undefined),
      })),
    ];
  }, [activeAgents]);

  const selectedParent = parentId
    ? selectableParents.find((candidate) => candidate.id === parentId) ?? null
    : null;

  const handleParentChange = (nextParentId: string) => {
    setParentId(nextParentId);
    if (!isEditing && !reposManuallyEdited) {
      const nextParent = nextParentId
        ? selectableParents.find((candidate) => candidate.id === nextParentId)
        : null;
      setRepos(nextParent ? [...nextParent.repos] : []);
    }
  };

  const toggleRepo = (name: string) => {
    setReposManuallyEdited(true);
    setRepos((previous) => (previous.includes(name) ? previous.filter((item) => item !== name) : [...previous, name]));
  };

  const toggleMember = (agentId: string) => {
    setMemberAgentIds((prev) => (prev.includes(agentId) ? prev.filter((id) => id !== agentId) : [...prev, agentId]));
  };

  const handlePmChange = (nextPmId: string) => {
    setPmOverride(nextPmId);
    setMemberAgentIds((prev) => prev.filter((id) => id !== nextPmId));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!title.trim()) {
      setError(isCreatingProject ? '请填写项目名称' : '请填写任务标题');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const created = await onSubmit({
        ...(isEditing ? {} : { id: slug.trim() || undefined, goal: goal.trim() || undefined }),
        ...(canSelectParent ? { parentId: parentId.trim() || null } : {}),
        title: title.trim(),
        status,
        repos,
      });

      // Automatically bind selected PM and initial members when creating a top-level project.
      if (isCreatingProject && created && typeof created === 'object' && 'id' in created && created.id) {
        const bindings: Array<{ agentId: string; agentNodeId?: string; memberRole: 'pm' | 'member' }> = [];
        if (pmAgentId) {
          const pmAgent = activeAgents.find((agent) => agent.id === pmAgentId);
          bindings.push({ agentId: pmAgentId, agentNodeId: pmAgent?.nodeId, memberRole: 'pm' });
        }
        for (const agentId of memberAgentIds) {
          if (!agentId || agentId === pmAgentId) continue;
          const memberAgent = activeAgents.find((agent) => agent.id === agentId);
          bindings.push({ agentId, agentNodeId: memberAgent?.nodeId, memberRole: 'member' });
        }
        if (bindings.length > 0) {
          await Promise.allSettled(
            bindings.map((binding) => bindTaskMember(created.id, binding, nodeId)),
          );
          onMembersBound?.();
        }
      }

      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = isEditing ? '编辑任务' : parentId ? '新建子任务' : '新建项目';

  return (
    <div
      data-escape-layer
      className="fixed inset-0 z-[9900] flex items-center justify-center bg-background/75 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        onSubmit={(event) => void handleSubmit(event)}
        className="flex max-h-[90vh] w-full max-w-lg flex-col gap-4 rounded-lg border border-border bg-card p-5 text-card-foreground shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-border pb-3">
          <h3 className="text-sm font-semibold">{modalTitle}</h3>
          <button type="button" onClick={onClose} aria-label="关闭" className="rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground">
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {error && <p role="alert" className="rounded bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{error}</p>}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5 text-xs">
          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">标题</span>
            <input
              autoFocus
              type="text"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder={isCreatingProject ? '项目名称' : '任务名称'}
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm text-foreground focus:border-primary focus:outline-none"
            />
          </label>

          {!isEditing && (
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">目录名（可选）</span>
              <input
                type="text"
                value={slug}
                onChange={(event) => setSlug(event.target.value)}
                placeholder="留空自动生成"
                className="w-full rounded-md border border-input bg-background px-3 py-1.5 font-mono text-xs text-foreground focus:border-primary focus:outline-none"
              />
            </label>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <span className="block font-medium text-muted-foreground">初始状态</span>
              <FridaySelect
                ariaLabel="状态"
                data-testid="task-form-status-select"
                size="md"
                value={status}
                options={statusSelectOptions}
                onChange={(nextValue) => setStatus(nextValue as BoardTaskStatus)}
                className="w-full"
              />
            </div>

            {!isFriday && (
              <div className="space-y-1">
                <span className="block font-medium text-muted-foreground">所属父项目（可选）</span>
                {hasSubtasks ? (
                  <p className="rounded-md border border-border/70 bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    已有子任务（仅 1 层）
                  </p>
                ) : (
                  <FridaySelect
                    ariaLabel="所属父任务"
                    data-testid="task-form-parent-select"
                    size="md"
                    value={parentId}
                    options={parentSelectOptions}
                    onChange={handleParentChange}
                    className="w-full"
                  />
                )}
              </div>
            )}
          </div>

          {!isEditing && selectedParent && selectedParent.repos.length > 0 && (
            <p className="text-[11px] text-muted-foreground">
              已默认继承父项目关联目录：{selectedParent.repos.join(', ')}
            </p>
          )}

          {isCreatingProject && activeAgents.length > 0 && (
            <div data-testid="task-form-members-section" className="space-y-2.5 rounded-md border border-border/70 bg-background/50 p-3">
              <div className="space-y-1">
                <span className="block font-medium text-muted-foreground">项目经理（PM）</span>
                <FridaySelect
                  ariaLabel="项目经理"
                  data-testid="task-form-pm-select"
                  size="md"
                  value={pmAgentId}
                  options={pmSelectOptions}
                  onChange={handlePmChange}
                  className="w-full bg-card"
                />
              </div>

              {memberCandidates.length > 0 && (
                <div className="space-y-1.5">
                  <span className="font-medium text-muted-foreground">初始项目成员（可选）</span>
                  <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
                    {memberCandidates.map((agent) => {
                      const selected = memberAgentIds.includes(agent.id);
                      return (
                        <button
                          key={agent.id}
                          type="button"
                          data-testid={`task-form-member-chip-${agent.id}`}
                          aria-pressed={selected}
                          onClick={() => toggleMember(agent.id)}
                          className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors ${
                            selected
                              ? 'border-primary bg-primary/15 font-medium text-primary'
                              : 'border-border bg-card text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          <PokemonAvatar
                            taskId={agent.id}
                            nodeId={agent.nodeId}
                            sessionId={agent.sessionId}
                            label={agent.name}
                            spec={resolvePokemonSpecById(agent.avatarPokemonId)}
                            size="xs"
                            boxClassName="h-4 w-4"
                          />
                          <span>{agent.name}</span>
                          {selected && <Check className="h-3 w-3 shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {(isEditing || availableRepos.length > 0) && (
            <div className="space-y-1.5">
              <span className="font-medium text-muted-foreground">关联代码目录</span>
              <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-md border border-border bg-background/60 p-2">
                {availableRepos.map((repo) => {
                  const selected = repos.includes(repo.name);
                  return (
                    <button
                      key={repo.name}
                      type="button"
                      onClick={() => toggleRepo(repo.name)}
                      className={`rounded-md border px-2 py-1 text-xs transition-colors ${
                        selected
                          ? 'border-primary bg-primary/15 font-medium text-primary'
                          : 'border-border bg-card text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {repo.name}
                    </button>
                  );
                })}
                {availableRepos.length === 0 && (
                  <span className="text-muted-foreground">无</span>
                )}
              </div>
            </div>
          )}

          {!isEditing && (
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">目标（可选）</span>
              <textarea
                rows={3}
                value={goal}
                onChange={(event) => setGoal(event.target.value)}
                placeholder="目标或验收标准…"
                className="w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground focus:border-primary focus:outline-none"
              />
            </label>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="friday-pixel-btn bg-primary px-3.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? '保存中…' : isEditing ? '保存修改' : isCreatingProject ? '创建项目' : '创建任务'}
          </button>
        </div>
      </form>
    </div>
  );
}
