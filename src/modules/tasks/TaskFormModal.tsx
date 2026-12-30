import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight, FolderGit2, FolderPlus, X } from 'lucide-react';

import { PokemonAvatar } from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { FolderPickerModal } from '@/modules/tasks/components/FolderPickerModal';
import { resolveTaskAgentDisplaySpec } from '@/modules/tasks/utils/taskAgentAvatars';
import {
  BOARD_COLUMNS,
  PROJECT_BOARD_COLUMNS,
  bindTaskMember,
  compareGroupedAgents,
  fetchAllAgents,
  formatAgentNodeGroup,
  getRepoDisplayLabel,
  isFridayAgent,
  makeMemberCompositeKey,
  normalizeBoardTaskStatus,
  parseMemberCompositeKey,
  type BoardTaskStatus,
  type TaskAgentRecord,
} from '@/modules/tasks/utils/taskBoardApi';
import { useMegaVariantMap, useShinyVariantMap } from '@/shared/megaVariantStore';
import {
  COORDINATOR_TASK_ID,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import { useProviderProbesVersion } from '@/shared/providerProbesStore';
import {
  FridaySelect,
  ImeInput,
  ImeTextarea,
  isImeComposingEvent,
  PixelCloseIcon,
  restoreFocusSafely,
  useOverlayLayer,
  type FridaySelectOption,
} from '@/shared/ui';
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
  const isFriday = initialTask?.id === COORDINATOR_TASK_ID;
  // Only allow selecting top-level regular tasks (exclude self, _friday, and any task that is already a subtask).
  const selectableParents = parentCandidates.filter(
    (candidate) => candidate.id !== COORDINATOR_TASK_ID && !candidate.parentId && candidate.id !== initialTask?.id,
  );
  const canSelectParent = !isFriday && !hasSubtasks;

  const [title, setTitle] = useState(initialTask?.title ?? '');
  const [slug, setSlug] = useState(initialTask?.id ?? '');
  const [slugOpen, setSlugOpen] = useState(false);
  const [parentId, setParentId] = useState<string>(initialTask?.parentId ?? defaultParentId ?? '');
  const [status, setStatus] = useState<BoardTaskStatus>(() => {
    const normalized = normalizeBoardTaskStatus(initialTask?.status ?? defaultStatus);
    const initialIsTopLevel = !(initialTask?.parentId ?? defaultParentId);
    if (initialIsTopLevel && normalized === 'done') {
      return initialTask ? 'archived' : 'in_progress';
    }
    return normalized;
  });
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

  const { selfPeerId, nodes, activeNodeId } = useNodes();
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  const probesVersion = useProviderProbesVersion();
  const targetProjectNodeId = normalizePeerId(nodeId ?? activeNodeId, selfPeerId);
  const platformByNodeId = useMemo(() => {
    const map = new Map<string, string | undefined>();
    for (const node of nodes) {
      map.set(normalizePeerId(node.id, selfPeerId), node.platform);
    }
    return map;
  }, [nodes, selfPeerId]);

  const nodeNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const node of nodes) {
      const label = node.displayName?.trim() || node.name?.trim() || node.id;
      if (label) map.set(normalizePeerId(node.id, selfPeerId), label);
    }
    return map;
  }, [nodes, selfPeerId]);

  // Project creation member selection (PM defaults to Friday; optional extra members, keyed by `nodeId:agentId`).
  const [fetchedAgents, setFetchedAgents] = useState<TaskAgentRecord[]>([]);
  const [pmOverride, setPmOverride] = useState<string | null>(null);
  const [memberAgentKeys, setMemberAgentKeys] = useState<string[]>([]);

  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }, []);

  const closeWithFocusReturn = useCallback(() => {
    const previousFocus = previousFocusRef.current;
    previousFocusRef.current = null;
    onClose();
    restoreFocusSafely(previousFocus);
  }, [onClose]);

  useOverlayLayer({
    open: true,
    kind: 'dialog',
    closeOnEscape: true,
    lockBodyScroll: true,
    canClose: () => !submitting && !folderPickerOpen,
    onClose: closeWithFocusReturn,
  });

  const isTopLevelProject = !parentId;
  const isCreatingProject = !isEditing && isTopLevelProject;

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

  const activeAgentByCompositeKey = useMemo(() => {
    const map = new Map<string, TaskAgentRecord>();
    for (const agent of activeAgents) {
      map.set(makeMemberCompositeKey(agent.nodeId, agent.id), agent);
    }
    return map;
  }, [activeAgents]);

  const defaultFridayPmKey = useMemo(() => {
    const found =
      activeAgents.find(
        (agent) => isFridayAgent(agent) && normalizePeerId(agent.nodeId, selfPeerId) === targetProjectNodeId,
      )
      ?? activeAgents.find(
        (agent) => isFridayAgent(agent) && isLocalNode(agent.nodeId, selfPeerId),
      )
      ?? activeAgents.find((agent) => isFridayAgent(agent));
    return found ? makeMemberCompositeKey(found.nodeId, found.id) : '';
  }, [activeAgents, selfPeerId, targetProjectNodeId]);
  const pmAgentKey = pmOverride ?? defaultFridayPmKey;

  const memberCandidates = useMemo(
    () => activeAgents.filter((agent) => makeMemberCompositeKey(agent.nodeId, agent.id) !== pmAgentKey),
    [activeAgents, pmAgentKey],
  );

  const duplicateAgentNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const agent of activeAgents) {
      const key = agent.name.trim();
      if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const dupes = new Set<string>();
    for (const [name, count] of counts) {
      if (count > 1) dupes.add(name);
    }
    return dupes;
  }, [activeAgents]);

  const statusSelectOptions = useMemo<readonly FridaySelectOption[]>(() => {
    if (isTopLevelProject) {
      const projectOptions: FridaySelectOption[] = PROJECT_BOARD_COLUMNS.map((col) => ({
        value: col.status,
        label: col.title,
      }));
      if (!isFriday) {
        projectOptions.push({ value: 'archived', label: '已归档' });
      }
      return projectOptions;
    }
    const base: FridaySelectOption[] = BOARD_COLUMNS.map((col) => ({
      value: col.status,
      label: col.title,
    }));
    if (isEditing && !isFriday) {
      base.push({ value: 'archived', label: '已归档' });
    }
    return base;
  }, [isEditing, isFriday, isTopLevelProject]);

  const effectiveStatus: BoardTaskStatus =
    isTopLevelProject && status === 'done' ? 'in_progress' : status;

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
    void probesVersion;
    const sorted = [...activeAgents].sort(compareGroupedAgents);
    const nameCounts = new Map<string, number>();
    for (const agent of sorted) {
      const key = agent.name.trim();
      if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    return [
      { value: '', label: '暂不指定 PM' },
      ...sorted.map((agent) => {
        const normalizedNode = normalizePeerId(agent.nodeId, selfPeerId);
        const resolvedNodeName = agent.nodeName?.trim() || nodeNameById.get(normalizedNode);
        const isDuplicateName = (nameCounts.get(agent.name.trim()) ?? 0) > 1;
        const displayLabel = isDuplicateName
          ? `${agent.name} (${resolvedNodeName || (isRemoteNode(normalizedNode, selfPeerId) ? normalizedNode : '本机')})`
          : agent.name;
        return {
          value: makeMemberCompositeKey(agent.nodeId, agent.id),
          label: displayLabel,
          icon: (
            <PokemonAvatar
              taskId={agent.id}
              nodeId={agent.nodeId}
              sessionId={agent.sessionId}
              label={agent.name}
              spec={resolveTaskAgentDisplaySpec(agent, { megaVariantMap, shinyVariantMap, selfPeerId })}
              size="xs"
              boxClassName="h-4 w-4"
            />
          ),
          group: formatAgentNodeGroup(
            agent.nodeId,
            resolvedNodeName,
            platformByNodeId.get(normalizedNode),
          ),
          badge: isFridayAgent(agent) ? '总控' : undefined,
        };
      }),
    ];
  }, [activeAgents, megaVariantMap, nodeNameById, platformByNodeId, probesVersion, selfPeerId, shinyVariantMap]);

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

  const addFolderPath = (folderPath: string) => {
    const trimmed = folderPath.trim();
    if (!trimmed) return;
    const norm = (value: string) => {
      const clean = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
      return /^[a-z]:|^\/\//i.test(clean) ? clean.toLowerCase() : clean;
    };
    setReposManuallyEdited(true);
    setRepos((previous) => {
      if (previous.some((item) => norm(item) === norm(trimmed))) return previous;
      return [...previous, trimmed];
    });
  };

  const toggleMember = (memberKey: string) => {
    setMemberAgentKeys((prev) => (prev.includes(memberKey) ? prev.filter((key) => key !== memberKey) : [...prev, memberKey]));
  };

  const handlePmChange = (nextPmKey: string) => {
    setPmOverride(nextPmKey);
    setMemberAgentKeys((prev) => prev.filter((key) => key !== nextPmKey));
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
        status: effectiveStatus,
        repos,
      });

      // Automatically bind selected PM and initial members when creating a top-level project.
      if (isCreatingProject && created && typeof created === 'object' && 'id' in created && created.id) {
        const bindings: Array<{ agentId: string; agentNodeId?: string; memberRole: 'pm' | 'member' }> = [];
        if (pmAgentKey) {
          const pmAgent = activeAgentByCompositeKey.get(pmAgentKey);
          const parsedPm = parseMemberCompositeKey(pmAgentKey);
          bindings.push({
            agentId: pmAgent?.id ?? parsedPm.agentId,
            agentNodeId: pmAgent?.nodeId ?? parsedPm.nodeId,
            memberRole: 'pm',
          });
        }
        for (const memberKey of memberAgentKeys) {
          if (!memberKey || memberKey === pmAgentKey) continue;
          const memberAgent = activeAgentByCompositeKey.get(memberKey);
          const parsedMember = parseMemberCompositeKey(memberKey);
          bindings.push({
            agentId: memberAgent?.id ?? parsedMember.agentId,
            agentNodeId: memberAgent?.nodeId ?? parsedMember.nodeId,
            memberRole: 'member',
          });
        }
        if (bindings.length > 0) {
          await Promise.allSettled(
            bindings.map((binding) => bindTaskMember(created.id, binding, nodeId)),
          );
          onMembersBound?.();
        }
      }

      closeWithFocusReturn();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSubmitting(false);
    }
  };

  const modalTitle = isEditing ? '编辑任务' : parentId ? '新建子任务' : '新建项目';

  const modalContent = (
    <div
      data-escape-layer
      data-overlay-managed="true"
      data-overlay-kind="dialog"
      data-friday-scrim="true"
      data-testid="task-form-modal-backdrop"
      className="fixed inset-0 z-[9900] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) closeWithFocusReturn();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        onSubmit={(event) => void handleSubmit(event)}
        className="friday-gba-modal friday-gba-step-enter flex max-h-[90vh] w-full max-w-lg flex-col gap-4 p-5 text-foreground"
      >
        <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] pb-3">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-sm font-semibold">{modalTitle}</h3>
            {nodes.length > 1 && (
              <span
                data-testid="task-form-host-node-badge"
                className="truncate rounded-sm bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
              >
                {nodeNameById.get(targetProjectNodeId) || (isLocalNode(targetProjectNodeId, selfPeerId) ? '本机' : targetProjectNodeId)}
              </span>
            )}
          </div>
          <button type="button" onClick={closeWithFocusReturn} aria-label="关闭" className="rounded-sm p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground">
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {error && <p role="alert" className="rounded-sm bg-destructive/10 px-3 py-1.5 text-xs text-destructive">{error}</p>}

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-0.5 text-xs">
          <label className="block space-y-1">
            <span className="font-medium text-muted-foreground">标题</span>
            <ImeInput
              autoFocus
              type="text"
              value={title}
              onValueChange={setTitle}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && isImeComposingEvent(event)) {
                  event.preventDefault();
                }
              }}
              placeholder={isCreatingProject ? '项目名称' : '任务名称'}
              className="friday-gba-input w-full px-3 py-2 text-sm"
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <span className="block font-medium text-muted-foreground">初始状态</span>
              <FridaySelect
                ariaLabel="状态"
                data-testid="task-form-status-select"
                size="md"
                value={effectiveStatus}
                options={statusSelectOptions}
                onChange={(nextValue) => setStatus(nextValue as BoardTaskStatus)}
                className="w-full"
              />
            </div>

            {!isFriday && (
              <div className="space-y-1">
                <span className="block font-medium text-muted-foreground">所属父项目</span>
                {hasSubtasks ? (
                  <p className="rounded-sm bg-[var(--surface-bubble)] px-2.5 py-1.5 text-[11px] text-muted-foreground">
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

          {isCreatingProject && activeAgents.length > 0 && (
            <div data-testid="task-form-members-section" className="space-y-2.5 rounded-sm bg-[var(--surface-bubble)] p-3">
              <div className="space-y-1">
                <span className="block font-medium text-muted-foreground">项目经理</span>
                <FridaySelect
                  ariaLabel="项目经理"
                  data-testid="task-form-pm-select"
                  size="md"
                  value={pmAgentKey}
                  options={pmSelectOptions}
                  onChange={handlePmChange}
                  className="w-full"
                />
              </div>

              {memberCandidates.length > 0 && (
                <div className="space-y-1.5">
                  <span className="block font-medium text-muted-foreground">初始成员</span>
                  <div
                    data-testid="task-form-members-list"
                    className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto rounded-sm bg-[var(--surface-sidebar)] p-2"
                  >
                    {memberCandidates.map((agent) => {
                      const memberKey = makeMemberCompositeKey(agent.nodeId, agent.id);
                      const selected = memberAgentKeys.includes(memberKey);
                      const normalizedNode = normalizePeerId(agent.nodeId, selfPeerId);
                      const resolvedNodeName =
                        agent.nodeName?.trim()
                        || nodeNameById.get(normalizedNode)
                        || (isRemoteNode(normalizedNode, selfPeerId) ? normalizedNode : '本机');
                      const displayName = duplicateAgentNames.has(agent.name.trim())
                        ? `${agent.name} (${resolvedNodeName})`
                        : agent.name;
                      return (
                        <button
                          key={memberKey}
                          type="button"
                          data-testid={`task-form-member-chip-${agent.id}`}
                          aria-pressed={selected}
                          onClick={() => toggleMember(memberKey)}
                          className={`inline-flex items-center gap-1.5 rounded-sm border px-2 py-1 text-xs transition-colors ${
                            selected
                              ? 'border-primary bg-primary/15 font-medium text-primary'
                              : 'border-transparent bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                          }`}
                        >
                          <PokemonAvatar
                            taskId={agent.id}
                            nodeId={agent.nodeId}
                            sessionId={agent.sessionId}
                            label={displayName}
                            spec={resolveTaskAgentDisplaySpec(agent, { megaVariantMap, shinyVariantMap, selfPeerId })}
                            size="xs"
                            boxClassName="h-4 w-4"
                          />
                          <span>{displayName}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-muted-foreground">关联文件夹</span>
              <button
                type="button"
                data-testid="task-form-add-folder-btn"
                onClick={() => setFolderPickerOpen(true)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-primary transition-opacity hover:opacity-80"
              >
                <FolderPlus className="h-3 w-3 shrink-0" aria-hidden="true" />
                <span>添加文件夹</span>
              </button>
            </div>
            {repos.length > 0 && (
              <div className="space-y-1">
                <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-sm bg-[var(--surface-bubble)] p-2">
                  {repos.map((repo, index) => {
                    const label = getRepoDisplayLabel(repo);
                    return (
                      <span
                        key={`${repo}-${index}`}
                        data-testid={`task-form-folder-chip-${index}`}
                        title={repo}
                        className="inline-flex max-w-full items-center gap-1 rounded-sm border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-2 py-1 font-mono text-xs text-foreground"
                      >
                        <FolderGit2 className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                        <span className="max-w-[180px] truncate">{label}</span>
                        <button
                          type="button"
                          data-testid={`task-form-remove-folder-${index}`}
                          aria-label={`移除文件夹 ${label}`}
                          title="仅解除关联，不删除磁盘原文件"
                          onClick={() => toggleRepo(repo)}
                          className="ml-0.5 inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                        >
                          <X className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </span>
                    );
                  })}
                </div>
                <p data-testid="task-form-remove-folder-note" className="text-[11px] text-muted-foreground">
                  移除仅解除与本项目的关联，不会删除磁盘原文件。
                </p>
              </div>
            )}
            {availableRepos.length > 0 && (
              <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-sm bg-[var(--surface-bubble)] p-2">
                {availableRepos.map((repo) => {
                  const selected = repos.includes(repo.name);
                  return (
                    <button
                      key={repo.name}
                      type="button"
                      onClick={() => toggleRepo(repo.name)}
                      className={`rounded-sm border px-2 py-1 text-xs transition-colors ${
                        selected
                          ? 'border-primary bg-primary/15 font-medium text-primary'
                          : 'border-transparent bg-[var(--surface-sidebar)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                      }`}
                    >
                      {repo.name}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {!isEditing && (
            <label className="block space-y-1">
              <span className="font-medium text-muted-foreground">目标</span>
              <ImeTextarea
                rows={3}
                value={goal}
                onValueChange={setGoal}
                placeholder="简述目标…"
                className="friday-gba-input w-full px-3 py-2 text-xs"
              />
            </label>
          )}

          {!isEditing && (
            <div className="pt-0.5">
              <button
                type="button"
                onClick={() => setSlugOpen((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
              >
                {slugOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
                <span>自定义目录名</span>
              </button>
              {slugOpen && (
                <ImeInput
                  type="text"
                  aria-label="目录名"
                  value={slug}
                  onValueChange={setSlug}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && isImeComposingEvent(event)) {
                      event.preventDefault();
                    }
                  }}
                  placeholder="留空自动生成"
                  className="friday-gba-input mt-1.5 w-full px-3 py-1.5 font-mono text-xs"
                />
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--surface-hairline)] pt-3">
          <button
            type="button"
            onClick={closeWithFocusReturn}
            className="friday-gba-btn-secondary px-3 py-1.5 text-xs"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="friday-gba-btn-primary px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            {submitting ? '保存中…' : isEditing ? '保存修改' : isCreatingProject ? '创建项目' : '创建任务'}
          </button>
        </div>
      </form>
      {folderPickerOpen && (
        <FolderPickerModal
          mode="attach"
          nodeId={targetProjectNodeId}
          nodeLabel={nodes.length > 1 ? nodeNameById.get(targetProjectNodeId) : undefined}
          selfPeerId={selfPeerId}
          existingPaths={repos}
          onClose={() => setFolderPickerOpen(false)}
          onConfirm={({ folderPath }) => {
            addFolderPath(folderPath);
          }}
        />
      )}
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
