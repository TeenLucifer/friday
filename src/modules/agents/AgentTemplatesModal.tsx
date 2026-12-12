import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  FileCode2,
  Globe,
  Layers,
  Plus,
  RefreshCw,
  Save,
  Trash2,
} from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  DEFAULT_ROLE_TEMPLATE_NAMES,
  createRoleAgentTemplate,
  deleteRoleAgentTemplate,
  dispatchAgentTemplatesChanged,
  fetchAgentTemplates,
  saveGlobalAgentTemplate,
  updateRoleAgentTemplate,
  type AgentTemplateRecord,
} from '@/modules/agents/utils/agentTemplatesApi';
import { useNodes } from '@/modules/nodes';
import { formatPlatformBadge, isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import { PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

export type AgentTemplatesModalProps = {
  open: boolean;
  onClose: () => void;
  initialTab?: 'global' | 'roles';
  initialRoleName?: string | null;
  initialCreatingRole?: boolean;
  nodeId?: string;
  onTemplatesChanged?: () => void;
};

type RoleSidebarItem = {
  roleName: string;
  persisted: boolean;
  template: AgentTemplateRecord | null;
  activeCount: number;
};

type AgentTemplatesModalContentProps = Omit<AgentTemplatesModalProps, 'open'>;

function AgentTemplatesModalContent({
  onClose,
  initialTab = 'global',
  initialRoleName = null,
  initialCreatingRole = false,
  nodeId,
  onTemplatesChanged,
}: AgentTemplatesModalContentProps) {
  const agentsCtx = useAgentsOptional();
  const { nodes, activeNodeId, selfPeerId: contextSelfPeerId } = useNodes();
  const selfPeerId = contextSelfPeerId || nodes.find((node) => node.isLocal)?.id || '';

  const orderedNodes = useMemo(() => {
    return [...nodes].sort((a, b) => {
      const aLocal = a.isLocal || isLocalNode(a.id, selfPeerId);
      const bLocal = b.isLocal || isLocalNode(b.id, selfPeerId);
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });
  }, [nodes, selfPeerId]);
  const hasMultipleNodes = orderedNodes.length > 1;

  const [targetNodeId, setTargetNodeId] = useState<string>(() =>
    normalizePeerId(nodeId ?? activeNodeId, selfPeerId),
  );
  const [syncingNodes, setSyncingNodes] = useState(false);
  const [syncFeedback, setSyncFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  const isTargetNodeOffline = useMemo(() => {
    const nid = normalizePeerId(targetNodeId, selfPeerId);
    if (!isRemoteNode(nid, selfPeerId)) return false;
    const matched = orderedNodes.find((node) => normalizePeerId(node.id, selfPeerId) === nid);
    return Boolean(matched && !matched.isLocal && matched.status !== 'online');
  }, [orderedNodes, selfPeerId, targetNodeId]);

  const otherOnlineNodes = useMemo(
    () =>
      orderedNodes.filter(
        (node) =>
          normalizePeerId(node.id, selfPeerId) !== normalizePeerId(targetNodeId, selfPeerId)
          && (node.isLocal || node.status === 'online'),
      ),
    [orderedNodes, selfPeerId, targetNodeId],
  );

  const [activeTab, setActiveTab] = useState<'global' | 'roles'>(
    initialCreatingRole ? 'roles' : initialTab,
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Global template state
  const [globalDraft, setGlobalDraft] = useState('');
  const [savingGlobal, setSavingGlobal] = useState(false);
  const [globalFeedback, setGlobalFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  // Role templates state
  const [roleTemplates, setRoleTemplates] = useState<AgentTemplateRecord[]>([]);
  const [selectedRoleName, setSelectedRoleName] = useState<string | null>(
    initialCreatingRole ? null : initialRoleName,
  );
  const [isCreatingRole, setIsCreatingRole] = useState(initialCreatingRole);
  const [newRoleNameDraft, setNewRoleNameDraft] = useState('');
  const [roleContentDraft, setRoleContentDraft] = useState('');
  const [savingRole, setSavingRole] = useState(false);
  const [confirmDeleteRole, setConfirmDeleteRole] = useState(false);
  const [deletingRole, setDeletingRole] = useState(false);
  const [roleFeedback, setRoleFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const newRoleNameInputRef = useRef<HTMLInputElement | null>(null);

  // Fall back to local node automatically if the remote node being edited goes offline.
  if (isTargetNodeOffline && !isLocalNode(targetNodeId, selfPeerId)) {
    setTargetNodeId(selfPeerId);
    setLoading(true);
    setLoadError(null);
    setGlobalFeedback(null);
    setRoleFeedback(null);
    setSyncFeedback(null);
    setConfirmDeleteRole(false);
  }

  // Active headcount per role on the currently selected node (gracefully 0 outside provider).
  const activeCountByRole = useMemo(() => {
    const counts = new Map<string, number>();
    const currentNormNode = normalizePeerId(targetNodeId, selfPeerId);
    for (const agent of agentsCtx?.agents ?? []) {
      if (agent.status === 'archived') continue;
      if (normalizePeerId(agent.nodeId, selfPeerId) !== currentNormNode) continue;
      const key = agent.role.trim();
      if (!key) continue;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [agentsCtx?.agents, selfPeerId, targetNodeId]);

  // Combined ordered list of roles: default curated roles + persisted DB roles + active agent custom roles.
  const roleItems = useMemo<RoleSidebarItem[]>(() => {
    const byName = new Map<string, AgentTemplateRecord>();
    for (const tpl of roleTemplates) {
      const name = (tpl.roleName ?? '').trim();
      if (name) byName.set(name, tpl);
    }

    const orderedNames: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (name: string) => {
      const trimmed = name.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      orderedNames.push(trimmed);
    };

    for (const preset of DEFAULT_ROLE_TEMPLATE_NAMES) {
      pushUnique(preset);
    }
    const sortedTemplates = [...roleTemplates].sort((a, b) => a.sortOrder - b.sortOrder);
    for (const tpl of sortedTemplates) {
      if (tpl.roleName) pushUnique(tpl.roleName);
    }
    for (const role of activeCountByRole.keys()) {
      pushUnique(role);
    }

    return orderedNames.map((roleName) => {
      const template = byName.get(roleName) ?? null;
      const activeCount = agentsCtx
        ? (activeCountByRole.get(roleName) ?? 0)
        : (template?.agentCount ?? 0);
      return {
        roleName,
        persisted: Boolean(template),
        template,
        activeCount,
      };
    });
  }, [activeCountByRole, agentsCtx, roleTemplates]);

  const selectRole = useCallback((roleName: string, templatesList: AgentTemplateRecord[]) => {
    const matched = templatesList.find((tpl) => tpl.roleName === roleName) ?? null;
    setIsCreatingRole(false);
    setSelectedRoleName(roleName);
    setNewRoleNameDraft('');
    setRoleContentDraft(matched?.content ?? '');
    setConfirmDeleteRole(false);
    setRoleFeedback(null);
  }, []);

  // Load templates from backend whenever targetNodeId changes.
  useEffect(() => {
    let cancelled = false;
    void fetchAgentTemplates(targetNodeId)
      .then((data) => {
        if (cancelled) return;
        setGlobalDraft(data.globalTemplate.content ?? '');
        setRoleTemplates(data.roleTemplates);
        if (!initialCreatingRole) {
          const preferredRole =
            initialRoleName
            || data.roleTemplates[0]?.roleName
            || DEFAULT_ROLE_TEMPLATE_NAMES[0];
          if (preferredRole) {
            selectRole(preferredRole, data.roleTemplates);
          }
        }
        setLoadError(null);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : '加载人员模板失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialCreatingRole, initialRoleName, selectRole, targetNodeId]);

  // Auto-focus new role name input when entering create-role mode.
  useEffect(() => {
    if (!loading && activeTab === 'roles' && isCreatingRole) {
      newRoleNameInputRef.current?.focus();
    }
  }, [activeTab, isCreatingRole, loading]);

  // Close modal on Escape key.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const notifyTemplatesUpdated = () => {
    onTemplatesChanged?.();
    dispatchAgentTemplatesChanged();
    if (agentsCtx) {
      void agentsCtx.refreshAgents();
    }
  };

  const handleSwitchTargetNode = (nextNodeId: string) => {
    const normalized = normalizePeerId(nextNodeId, selfPeerId);
    if (normalized === normalizePeerId(targetNodeId, selfPeerId) || syncingNodes) return;
    setTargetNodeId(normalized);
    setLoading(true);
    setLoadError(null);
    setGlobalFeedback(null);
    setRoleFeedback(null);
    setSyncFeedback(null);
    setConfirmDeleteRole(false);
  };

  const handleSyncToOtherNodes = async () => {
    if (syncingNodes || loading || otherOnlineNodes.length === 0) return;
    setSyncingNodes(true);
    setSyncFeedback(null);
    try {
      const rolesToSync = roleTemplates.map((tpl) => {
        if (!isCreatingRole && selectedRoleName && tpl.roleName === selectedRoleName) {
          return { ...tpl, content: roleContentDraft };
        }
        return tpl;
      });

      const results = await Promise.allSettled(
        otherOnlineNodes.map(async (destNode) => {
          const destId = normalizePeerId(destNode.id, selfPeerId);
          await saveGlobalAgentTemplate(globalDraft, destId);
          const remoteExisting = await fetchAgentTemplates(destId);
          const existingRoleNames = new Set(
            remoteExisting.roleTemplates.map((item) => item.roleName.trim()),
          );
          for (const tpl of rolesToSync) {
            const cleanName = tpl.roleName.trim();
            if (!cleanName) continue;
            if (existingRoleNames.has(cleanName)) {
              await updateRoleAgentTemplate(
                cleanName,
                { content: tpl.content, sortOrder: tpl.sortOrder },
                destId,
              );
            } else {
              await createRoleAgentTemplate(
                { roleName: cleanName, content: tpl.content, sortOrder: tpl.sortOrder },
                destId,
              );
            }
          }
          return destNode.displayName?.trim() || destId;
        }),
      );

      const succeededNames: string[] = [];
      const failedNames: string[] = [];
      results.forEach((res, idx) => {
        const label = otherOnlineNodes[idx]?.displayName?.trim() || otherOnlineNodes[idx]?.id || '远端节点';
        if (res.status === 'fulfilled') {
          succeededNames.push(res.value);
        } else {
          failedNames.push(label);
        }
      });

      if (failedNames.length === 0) {
        setSyncFeedback({
          kind: 'success',
          message: `已同步至 ${succeededNames.join('、')}（通用 + ${rolesToSync.length} 个职能）`,
        });
      } else if (succeededNames.length > 0) {
        setSyncFeedback({
          kind: 'error',
          message: `已同步 ${succeededNames.join('、')}，失败：${failedNames.join('、')}`,
        });
      } else {
        setSyncFeedback({
          kind: 'error',
          message: `同步到 ${failedNames.join('、')} 失败`,
        });
      }
      notifyTemplatesUpdated();
    } catch (err) {
      setSyncFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : '跨节点同步失败',
      });
    } finally {
      setSyncingNodes(false);
    }
  };

  const handleSaveGlobal = async () => {
    if (savingGlobal) return;
    setSavingGlobal(true);
    setGlobalFeedback(null);
    try {
      const updated = await saveGlobalAgentTemplate(globalDraft, targetNodeId);
      setGlobalDraft(updated.content ?? globalDraft);
      setGlobalFeedback({ kind: 'success', message: '通用模板已保存' });
      notifyTemplatesUpdated();
    } catch (err) {
      setGlobalFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : '保存通用模板失败',
      });
    } finally {
      setSavingGlobal(false);
    }
  };

  const handleStartCreateRole = () => {
    setIsCreatingRole(true);
    setSelectedRoleName(null);
    setNewRoleNameDraft('');
    setRoleContentDraft('');
    setConfirmDeleteRole(false);
    setRoleFeedback(null);
  };

  const currentRoleItem = useMemo(
    () => (selectedRoleName ? roleItems.find((item) => item.roleName === selectedRoleName) ?? null : null),
    [roleItems, selectedRoleName],
  );

  const handleSaveRole = async () => {
    if (savingRole) return;
    const targetName = isCreatingRole ? newRoleNameDraft.trim() : (selectedRoleName?.trim() ?? '');
    if (!targetName) {
      setRoleFeedback({ kind: 'error', message: '请填写职能名称' });
      return;
    }

    setSavingRole(true);
    setRoleFeedback(null);
    try {
      let saved: AgentTemplateRecord;
      if (isCreatingRole || !currentRoleItem?.persisted || !selectedRoleName) {
        saved = await createRoleAgentTemplate(
          {
            roleName: targetName,
            content: roleContentDraft,
            sortOrder: roleTemplates.length + 1,
          },
          targetNodeId,
        );
        const nextList = [...roleTemplates.filter((item) => item.roleName !== saved.roleName), saved];
        setRoleTemplates(nextList);
        setIsCreatingRole(false);
        setSelectedRoleName(saved.roleName || targetName);
        setNewRoleNameDraft('');
        setRoleContentDraft(saved.content ?? roleContentDraft);
        setRoleFeedback({ kind: 'success', message: `职能模板「${targetName}」已保存` });
      } else {
        saved = await updateRoleAgentTemplate(
          selectedRoleName,
          {
            content: roleContentDraft,
            sortOrder: currentRoleItem.template?.sortOrder,
          },
          targetNodeId,
        );
        const nextRoleName = saved.roleName || selectedRoleName;
        const nextList = roleTemplates.map((item) =>
          item.roleName === selectedRoleName ? saved : item,
        );
        setRoleTemplates(nextList);
        setSelectedRoleName(nextRoleName);
        setRoleContentDraft(saved.content ?? roleContentDraft);
        setRoleFeedback({ kind: 'success', message: `职能模板「${nextRoleName}」已更新` });
      }
      setConfirmDeleteRole(false);
      notifyTemplatesUpdated();
    } catch (err) {
      setRoleFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : '保存职能模板失败',
      });
    } finally {
      setSavingRole(false);
    }
  };

  const handleDeleteRole = async () => {
    if (!selectedRoleName || !currentRoleItem?.persisted || deletingRole) return;
    setDeletingRole(true);
    setRoleFeedback(null);
    try {
      await deleteRoleAgentTemplate(selectedRoleName, targetNodeId);
      const nextList = roleTemplates.filter((item) => item.roleName !== selectedRoleName);
      setRoleTemplates(nextList);
      setConfirmDeleteRole(false);
      const fallbackRole =
        nextList[0]?.roleName
        ?? DEFAULT_ROLE_TEMPLATE_NAMES.find((name) => name !== selectedRoleName)
        ?? null;
      if (fallbackRole) {
        selectRole(fallbackRole, nextList);
      } else {
        handleStartCreateRole();
      }
      setRoleFeedback({ kind: 'success', message: `已删除职能模板「${selectedRoleName}」` });
      notifyTemplatesUpdated();
    } catch (err) {
      setRoleFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : '删除职能模板失败',
      });
    } finally {
      setDeletingRole(false);
    }
  };

  return (
    <div
      data-escape-layer
      data-testid="agent-templates-modal-backdrop"
      className="fixed inset-0 z-[9600] flex items-center justify-center bg-black/60 p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="人员模板管理"
        data-testid="agent-templates-modal"
        className="flex h-[min(640px,86vh)] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] text-foreground shadow-2xl"
      >
        {/* Modal Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FileCode2 className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold text-foreground">人员模板管理</h2>
          </div>

          <div role="tablist" aria-label="模板类型切换" className="inline-flex rounded-lg bg-[var(--surface-bubble)] p-0.5">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'global'}
              data-testid="agent-templates-tab-global"
              onClick={() => setActiveTab('global')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === 'global'
                  ? 'bg-[var(--surface-active)] text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Globe className="h-3.5 w-3.5" />
              <span>通用人员模板</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'roles'}
              data-testid="agent-templates-tab-roles"
              onClick={() => setActiveTab('roles')}
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                activeTab === 'roles'
                  ? 'bg-[var(--surface-active)] text-foreground'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              <span>职能模板</span>
            </button>
          </div>

          <button
            type="button"
            aria-label="关闭人员模板管理弹窗"
            onClick={onClose}
            className="rounded-lg p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Cross-node switcher + one-click sync bar (only when paired remote nodes exist) */}
        {hasMultipleNodes && (
          <div
            data-testid="agent-templates-node-bar"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-2"
          >
            <div
              role="group"
              aria-label="选择模板所属节点"
              data-testid="agent-templates-node-switcher"
              className="inline-flex h-7 items-center rounded-lg bg-[var(--surface-bubble)] p-0.5 text-xs"
            >
              {orderedNodes.map((node) => {
                const nid = normalizePeerId(node.id, selfPeerId);
                const isSelected = normalizePeerId(targetNodeId, selfPeerId) === nid;
                const isRemote = isRemoteNode(nid, selfPeerId);
                const isOffline = !node.isLocal && node.status === 'offline';
                const label = node.displayName?.trim() || (isRemote ? nid : '本机');
                return (
                  <button
                    key={node.id}
                    type="button"
                    data-testid={`agent-templates-node-tab-${node.id}`}
                    aria-pressed={isSelected}
                    disabled={isOffline || syncingNodes}
                    title={isOffline ? `${label}（离线，暂不可访问）` : label}
                    onClick={() => handleSwitchTargetNode(node.id)}
                    className={`inline-flex h-full items-center gap-1.5 rounded-md px-2.5 font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
                      isSelected
                        ? 'bg-[var(--surface-active)] text-foreground'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <span className="text-[10px] font-medium uppercase opacity-65">
                      {formatPlatformBadge(node.platform, isRemote)}
                    </span>
                    <span className="max-w-[130px] truncate">{label}</span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2">
              {syncFeedback && (
                <span
                  role={syncFeedback.kind === 'error' ? 'alert' : 'status'}
                  data-testid="agent-templates-sync-feedback"
                  className={`inline-flex items-center gap-1 text-[11px] ${
                    syncFeedback.kind === 'error'
                      ? 'text-destructive'
                      : 'text-emerald-600 dark:text-emerald-400'
                  }`}
                >
                  {syncFeedback.kind === 'success' && <Check className="h-3 w-3 shrink-0" />}
                  <span>{syncFeedback.message}</span>
                </span>
              )}
              <button
                type="button"
                data-testid="agent-templates-sync-nodes"
                disabled={syncingNodes || loading || otherOnlineNodes.length === 0}
                onClick={() => void handleSyncToOtherNodes()}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--surface-bubble)] px-2.5 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              >
                <RefreshCw className={`h-3 w-3 ${syncingNodes ? 'animate-spin' : ''}`} />
                <span>{syncingNodes ? '同步中…' : '同步到其他在线节点'}</span>
              </button>
            </div>
          </div>
        )}

        {loadError && (
          <div role="alert" className="shrink-0 border-b border-[var(--surface-hairline)] bg-destructive/10 px-5 py-2 text-xs text-destructive">
            {loadError}
          </div>
        )}

        {/* Modal Body */}
        {loading ? (
          <div className="flex flex-1 items-center justify-center gap-2 bg-[var(--surface-chat)] text-xs text-muted-foreground">
            <PixelBusyMatrix className="h-3 w-3 shrink-0" />
            <span>正在加载模板配置…</span>
          </div>
        ) : activeTab === 'global' ? (
          <div data-testid="agent-templates-global-panel" className="flex min-h-0 flex-1 flex-col gap-3 bg-[var(--surface-chat)] p-5">
            <textarea
              aria-label="通用人员模板内容"
              data-testid="agent-templates-global-textarea"
              value={globalDraft}
              onChange={(event) => {
                setGlobalDraft(event.target.value);
                if (globalFeedback?.kind === 'success') setGlobalFeedback(null);
              }}
              placeholder="输入通用人员规范（Markdown）…"
              className="min-h-0 flex-1 resize-none rounded-xl border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-3.5 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground/60 focus:border-primary/50 focus:outline-none"
            />

            <div className="flex shrink-0 items-center justify-between gap-2">
              <div className="text-xs">
                {globalFeedback && (
                  <span
                    role={globalFeedback.kind === 'error' ? 'alert' : 'status'}
                    data-testid="agent-templates-global-feedback"
                    className={`inline-flex items-center gap-1 ${
                      globalFeedback.kind === 'error'
                        ? 'text-destructive'
                        : 'text-emerald-600 dark:text-emerald-400'
                    }`}
                  >
                    {globalFeedback.kind === 'success' && <Check className="h-3.5 w-3.5" />}
                    {globalFeedback.message}
                  </span>
                )}
              </div>

              <button
                type="button"
                data-testid="agent-templates-save-global"
                disabled={savingGlobal}
                onClick={() => void handleSaveGlobal()}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {savingGlobal ? <PixelBusyMatrix className="h-3 w-3 shrink-0" /> : <Save className="h-3.5 w-3.5" />}
                <span>{savingGlobal ? '保存中…' : '保存通用模板'}</span>
              </button>
            </div>
          </div>
        ) : (
          <div data-testid="agent-templates-roles-panel" className="flex min-h-0 flex-1 divide-x divide-[var(--surface-hairline)]">
            {/* Left Sidebar: Role List + "+ 新建职能" */}
            <div className="flex w-52 shrink-0 flex-col bg-[var(--surface-sidebar)]">
              <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] px-3.5 py-2.5">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                  职能列表
                </span>
                <button
                  type="button"
                  data-testid="agent-templates-add-role"
                  onClick={handleStartCreateRole}
                  className="inline-flex items-center gap-0.5 rounded-md bg-[var(--surface-bubble)] px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
                >
                  <Plus className="h-3 w-3" />
                  <span>新建职能</span>
                </button>
              </div>

              <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-2">
                {roleItems.map((item) => {
                  const isSelected = !isCreatingRole && selectedRoleName === item.roleName;
                  return (
                    <button
                      key={item.roleName}
                      type="button"
                      data-testid={`agent-templates-role-item-${item.roleName}`}
                      onClick={() => selectRole(item.roleName, roleTemplates)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                        isSelected
                          ? 'bg-[var(--surface-active)] font-medium text-foreground'
                          : 'text-foreground/80 hover:bg-[var(--surface-hover)]'
                      }`}
                    >
                      <span className="truncate">{item.roleName}</span>
                      <span
                        data-testid={`agent-templates-role-count-${item.roleName}`}
                        className="shrink-0 text-[10px] tabular-nums text-muted-foreground"
                      >
                        {item.activeCount}人
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Right Editor: New Role Name Input (create mode) or Read-Only Role Title (edit mode) + Role Markdown */}
            <div className="flex min-w-0 flex-1 flex-col gap-3 bg-[var(--surface-chat)] p-5">
              {isCreatingRole ? (
                <label className="block space-y-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">新职能名称</span>
                  <input
                    ref={newRoleNameInputRef}
                    type="text"
                    aria-label="新职能名称"
                    data-testid="agent-templates-role-name-input"
                    value={newRoleNameDraft}
                    onChange={(event) => {
                      setNewRoleNameDraft(event.target.value);
                      if (roleFeedback?.kind === 'success') setRoleFeedback(null);
                    }}
                    placeholder="如：工程全栈、算法全栈"
                    className="h-8 w-full rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-3 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary/50 focus:outline-none"
                  />
                </label>
              ) : (
                <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--surface-bubble)] px-3.5 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">当前职能</span>
                    <span
                      data-testid="agent-templates-role-name-readonly"
                      className="truncate text-xs font-semibold text-foreground"
                    >
                      {selectedRoleName ?? '未选择'}
                    </span>
                  </div>
                  {currentRoleItem && (
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {currentRoleItem.activeCount}人
                    </span>
                  )}
                </div>
              )}

              <label className="flex min-h-0 flex-1 flex-col space-y-1.5">
                <span className="text-[11px] font-medium text-muted-foreground">
                  职能通用描述 Markdown
                </span>
                <textarea
                  aria-label="职能通用描述 Markdown"
                  data-testid="agent-templates-role-content-textarea"
                  value={roleContentDraft}
                  onChange={(event) => {
                    setRoleContentDraft(event.target.value);
                    if (roleFeedback?.kind === 'success') setRoleFeedback(null);
                  }}
                  placeholder="输入职能描述（Markdown）…"
                  className="min-h-0 flex-1 resize-none rounded-xl border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-3.5 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground/60 focus:border-primary/50 focus:outline-none"
                />
              </label>

              {/* Delete confirmation banner */}
              {confirmDeleteRole && selectedRoleName && (
                <div
                  data-testid="agent-templates-delete-confirm"
                  className="flex items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3 py-2 text-xs text-destructive"
                >
                  <span>确认删除职能模板「{selectedRoleName}」？（不会删除已有人员）</span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="agent-templates-delete-cancel"
                      onClick={() => setConfirmDeleteRole(false)}
                      className="rounded-md bg-[var(--surface-sidebar)] px-2.5 py-1 text-[11px] text-foreground hover:bg-[var(--surface-hover)]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      data-testid="agent-templates-delete-confirm-btn"
                      disabled={deletingRole}
                      onClick={() => void handleDeleteRole()}
                      className="rounded-md bg-destructive px-2.5 py-1 text-[11px] font-medium text-destructive-foreground disabled:opacity-50"
                    >
                      {deletingRole ? '删除中…' : '确认删除'}
                    </button>
                  </div>
                </div>
              )}

              <div className="flex shrink-0 items-center justify-between gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2 text-xs">
                  {!isCreatingRole && currentRoleItem?.persisted && !confirmDeleteRole && (
                    <button
                      type="button"
                      data-testid="agent-templates-delete-role"
                      onClick={() => setConfirmDeleteRole(true)}
                      className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--surface-bubble)] px-2.5 text-[11px] text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>删除职能模板</span>
                    </button>
                  )}

                  {roleFeedback && (
                    <span
                      role={roleFeedback.kind === 'error' ? 'alert' : 'status'}
                      data-testid="agent-templates-role-feedback"
                      className={`inline-flex items-center gap-1 truncate ${
                        roleFeedback.kind === 'error'
                          ? 'text-destructive'
                          : 'text-emerald-600 dark:text-emerald-400'
                      }`}
                    >
                      {roleFeedback.kind === 'success' && <Check className="h-3.5 w-3.5 shrink-0" />}
                      <span className="truncate">{roleFeedback.message}</span>
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  data-testid="agent-templates-save-role"
                  disabled={savingRole}
                  onClick={() => void handleSaveRole()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
                >
                  {savingRole ? <PixelBusyMatrix className="h-3 w-3 shrink-0" /> : <Save className="h-3.5 w-3.5" />}
                  <span>{savingRole ? '保存中…' : isCreatingRole ? '创建职能模板' : '保存'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Dual-tab modal for managing the global Agent template and role-specific Markdown templates. */
export default function AgentTemplatesModal({
  open,
  initialTab = 'global',
  initialRoleName = null,
  initialCreatingRole = false,
  nodeId,
  ...rest
}: AgentTemplatesModalProps) {
  if (!open) return null;
  return (
    <AgentTemplatesModalContent
      key={`${initialTab}:${initialRoleName ?? ''}:${initialCreatingRole ? 'create' : 'edit'}:${nodeId ?? ''}`}
      initialTab={initialTab}
      initialRoleName={initialRoleName}
      initialCreatingRole={initialCreatingRole}
      nodeId={nodeId}
      {...rest}
    />
  );
}
