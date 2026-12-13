import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  RefreshCw,
} from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  dispatchAgentTemplatesChanged,
  fetchAgentTemplates,
  saveGlobalAgentTemplate,
} from '@/modules/agents/utils/agentTemplatesApi';
import { useNodes } from '@/modules/nodes';
import { formatPlatformBadge, isLocalNode, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import { PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

export type AgentTemplatesModalProps = {
  open: boolean;
  onClose: () => void;
  nodeId?: string;
  onTemplatesChanged?: () => void;
};

type AgentTemplatesModalContentProps = Omit<AgentTemplatesModalProps, 'open'>;

function AgentTemplatesModalContent({
  onClose,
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

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Global template state
  const [globalDraft, setGlobalDraft] = useState('');
  const [savingGlobal, setSavingGlobal] = useState(false);
  const [globalFeedback, setGlobalFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);

  // Fall back to local node automatically if the remote node being edited goes offline.
  if (isTargetNodeOffline && !savingGlobal && !syncingNodes && !isLocalNode(targetNodeId, selfPeerId)) {
    setTargetNodeId(selfPeerId);
    setLoading(true);
    setLoadError(null);
    setGlobalFeedback(null);
    setSyncFeedback(null);
  }

  // Load templates from backend whenever targetNodeId changes.
  useEffect(() => {
    let cancelled = false;
    void fetchAgentTemplates(targetNodeId)
      .then((data) => {
        if (cancelled) return;
        setGlobalDraft(data.globalTemplate.content ?? '');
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
  }, [targetNodeId]);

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
    if (normalized === normalizePeerId(targetNodeId, selfPeerId) || syncingNodes || savingGlobal) return;
    setTargetNodeId(normalized);
    setLoading(true);
    setLoadError(null);
    setGlobalFeedback(null);
    setSyncFeedback(null);
  };

  const handleSyncToOtherNodes = async () => {
    if (syncingNodes || savingGlobal || loading || loadError || otherOnlineNodes.length === 0) return;
    setSyncingNodes(true);
    setSyncFeedback(null);
    try {
      const results = await Promise.allSettled(
        otherOnlineNodes.map(async (destNode) => {
          const destId = normalizePeerId(destNode.id, selfPeerId);
          await saveGlobalAgentTemplate(globalDraft, destId);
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
          message: `已同步至 ${succeededNames.join('、')}`,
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
    if (savingGlobal || syncingNodes || loading || loadError) return;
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

  const modalContent = (
    <div
      data-escape-layer
      data-friday-scrim="true"
      data-testid="agent-templates-modal-backdrop"
      className="fixed inset-0 z-[9600] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="人员模板管理"
        data-testid="agent-templates-modal"
        className="friday-gba-modal friday-gba-step-enter flex h-[min(640px,86vh)] w-full max-w-3xl flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-sidebar)] text-foreground shadow-2xl"
      >
        {/* Modal Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-5 py-3.5">
          <h2 className="text-sm font-semibold text-foreground">通用员工模板</h2>

          <button
            type="button"
            aria-label="关闭人员模板管理弹窗"
            onClick={onClose}
            className="p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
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
                    disabled={isOffline || syncingNodes || savingGlobal}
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
                disabled={syncingNodes || savingGlobal || loading || Boolean(loadError) || otherOnlineNodes.length === 0}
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
        ) : loadError ? null : (
          <div data-testid="agent-templates-global-panel" className="flex min-h-0 flex-1 flex-col gap-3 bg-[var(--surface-chat)] p-5">
            <textarea
              aria-label="通用人员模板内容"
              data-testid="agent-templates-global-textarea"
              readOnly={savingGlobal || syncingNodes}
              value={globalDraft}
              disabled={savingGlobal || syncingNodes}
              onChange={(event) => {
                setGlobalDraft(event.target.value);
                if (globalFeedback?.kind === 'success') setGlobalFeedback(null);
              }}
              placeholder="Markdown 内容…"
              className="friday-gba-input min-h-0 flex-1 resize-none border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-3.5 font-mono text-xs leading-relaxed text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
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
                disabled={savingGlobal || syncingNodes}
                onClick={() => void handleSaveGlobal()}
                className="friday-gba-btn-primary inline-flex h-8 items-center gap-1.5 bg-primary px-4 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {savingGlobal && <PixelBusyMatrix className="h-3 w-3 shrink-0" />}
                <span>{savingGlobal ? '保存中…' : '保存'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}

/** Team board editor for the common employee template, with per-node save and sync. */
export default function AgentTemplatesModal({
  open,
  nodeId,
  ...rest
}: AgentTemplatesModalProps) {
  if (!open) return null;
  return (
    <AgentTemplatesModalContent
      key={nodeId}
      nodeId={nodeId}
      {...rest}
    />
  );
}
