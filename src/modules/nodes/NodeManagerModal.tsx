import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Copy,
  KeyRound,
  Pencil,
  PlugZap,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Trash2,
} from 'lucide-react';

import { useNodes } from '@/modules/nodes/NodesContext';
import { api, readApiJson } from '@/shared/api';
import { formatPlatformBadge } from '@/shared/nodeRouting';
import { PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';
import type {
  WorkbenchNodeInfo,
  WorkbenchNodeProbeResult,
  WorkbenchNodeSelfPairingInfo,
} from '@/shared/types';

type DiscoveredLanPeer = {
  peerId: string;
  machineName?: string;
  platform?: string;
  url: string;
  urls?: string[];
  lastSeenAt?: string;
};

type NodeManagerModalProps = {
  isOpen: boolean;
  onClose: () => void;
};

type NodeManagerContentProps = {
  isActive?: boolean;
  onRefreshingChange?: (refreshing: boolean) => void;
  refreshTrigger?: number;
};

type FormMode =
  | { kind: 'idle' }
  | { kind: 'create' }
  | { kind: 'edit'; node: WorkbenchNodeInfo };

/** Reusable remote node management content (local pairing key, LAN discovery, paired nodes list & CRUD form). */
export function NodeManagerContent({
  isActive = true,
  onRefreshingChange,
  refreshTrigger = 0,
}: NodeManagerContentProps) {
  const {
    selfPeerId,
    nodes,
    refreshNodes,
    getSelfPairingInfo,
    createNode,
    updateNode,
    deleteNode,
    testNode,
  } = useNodes();

  const [selfInfo, setSelfInfo] = useState<WorkbenchNodeSelfPairingInfo | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [editingLocalName, setEditingLocalName] = useState(false);
  const [localNameDraft, setLocalNameDraft] = useState('');
  const [savingLocalName, setSavingLocalName] = useState(false);
  const [formMode, setFormMode] = useState<FormMode>({ kind: 'idle' });
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [insecureTls, setInsecureTls] = useState(true);
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState<WorkbenchNodeProbeResult | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [discoveredPeers, setDiscoveredPeers] = useState<DiscoveredLanPeer[]>([]);
  const [isLoadingDiscovered, setIsLoadingDiscovered] = useState(false);

  const localNode = nodes.find((node) => node.isLocal) ?? null;
  const remoteNodes = useMemo(() => nodes.filter((node) => !node.isLocal), [nodes]);

  const fetchDiscoveredPeersList = useCallback(async (): Promise<DiscoveredLanPeer[]> => {
    if (typeof api.nodes?.discovered !== 'function') {
      return [];
    }
    try {
      const response = await api.nodes.discovered();
      if (!response.ok) {
        return [];
      }
      const data = await readApiJson<{ peers?: DiscoveredLanPeer[]; nodes?: DiscoveredLanPeer[] }>(response);
      const list = Array.isArray(data.peers)
        ? data.peers
        : (Array.isArray(data.nodes) ? data.nodes : []);
      return list.filter((item) => Boolean(item?.peerId && item?.url));
    } catch {
      return [];
    }
  }, []);

  const loadDiscoveredPeers = useCallback(async () => {
    setIsLoadingDiscovered(true);
    try {
      const list = await fetchDiscoveredPeersList();
      setDiscoveredPeers(list);
    } finally {
      setIsLoadingDiscovered(false);
    }
  }, [fetchDiscoveredPeersList]);

  const unpairedDiscoveredPeers = useMemo(() => {
    const pairedIds = new Set(remoteNodes.map((node) => node.id));
    const pairedUrls = new Set(remoteNodes.map((node) => (node.url || '').replace(/\/+$/, '').toLowerCase()));
    return discoveredPeers.filter((peer) => {
      if (pairedIds.has(peer.peerId)) return false;
      const normUrl = (peer.url || '').replace(/\/+$/, '').toLowerCase();
      return !pairedUrls.has(normUrl);
    });
  }, [discoveredPeers, remoteNodes]);

  useEffect(() => {
    if (!isActive) return;
    let disposed = false;
    void getSelfPairingInfo()
      .then((info) => {
        if (!disposed) setSelfInfo(info);
      })
      .catch(() => undefined);
    void fetchDiscoveredPeersList().then((list) => {
      if (!disposed) setDiscoveredPeers(list);
    });
    return () => {
      disposed = true;
    };
  }, [fetchDiscoveredPeersList, getSelfPairingInfo, isActive]);

  const handleRefresh = useCallback(async () => {
    setIsRefreshing(true);
    onRefreshingChange?.(true);
    try {
      await Promise.all([refreshNodes(), loadDiscoveredPeers()]);
    } finally {
      setIsRefreshing(false);
      onRefreshingChange?.(false);
    }
  }, [loadDiscoveredPeers, onRefreshingChange, refreshNodes]);

  useEffect(() => {
    if (refreshTrigger > 0 && isActive) {
      void handleRefresh();
    }
  }, [handleRefresh, isActive, refreshTrigger]);

  if (!isActive) return null;

  const openCreateForm = (prefill?: { name?: string; url?: string }) => {
    setFormMode({ kind: 'create' });
    setName(prefill?.name ?? '');
    setUrl(prefill?.url ?? '');
    setToken('');
    setInsecureTls(prefill?.url ? prefill.url.trim().toLowerCase().startsWith('https://') : true);
    setTestResult(null);
    setFormError(null);
  };

  const openEditForm = (node: WorkbenchNodeInfo) => {
    setFormMode({ kind: 'edit', node });
    setName(node.name ?? '');
    setUrl(node.url ?? '');
    setToken('');
    setInsecureTls(node.insecureTls !== false);
    setTestResult(null);
    setFormError(null);
  };

  const handleCopyToken = async () => {
    if (!selfInfo?.nodeToken) return;
    try {
      await navigator.clipboard.writeText(selfInfo.nodeToken);
      setCopiedToken(true);
      window.setTimeout(() => setCopiedToken(false), 1800);
    } catch {
      // Fallback ignored when clipboard API is blocked.
    }
  };

  const handleSaveLocalName = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    setSavingLocalName(true);
    try {
      await updateNode(localNode?.id || selfPeerId, { name: localNameDraft.trim() });
      setEditingLocalName(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存本机别名失败');
    } finally {
      setSavingLocalName(false);
    }
  };

  const handleTest = async () => {
    setFormError(null);
    setTestResult(null);
    if (!url.trim()) {
      setFormError('请填写远程机器地址（例如 https://192.0.2.10:3443）');
      return;
    }
    if (formMode.kind === 'create' && !token.trim()) {
      setFormError('请填写远程机器的配对密钥');
      return;
    }
    setIsTesting(true);
    try {
      const result = await testNode({
        url: url.trim(),
        token: token.trim() || undefined,
        nodeId: formMode.kind === 'edit' ? formMode.node.id : undefined,
        insecureTls,
      });
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        error: err instanceof Error ? err.message : '测试失败',
      });
    } finally {
      setIsTesting(false);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setFormError(null);
    if (!url.trim()) {
      setFormError('请填写远程机器地址');
      return;
    }
    if (formMode.kind === 'create' && !token.trim()) {
      setFormError('请填写远程机器配对密钥');
      return;
    }
    setIsSaving(true);
    try {
      if (formMode.kind === 'create') {
        await createNode({
          name: name.trim() || undefined,
          url: url.trim(),
          token: token.trim(),
          insecureTls,
        });
        void loadDiscoveredPeers();
      } else if (formMode.kind === 'edit') {
        await updateNode(formMode.node.id, {
          name: name.trim(),
          url: url.trim(),
          ...(token.trim() ? { token: token.trim() } : {}),
          insecureTls,
        });
      }
      setFormMode({ kind: 'idle' });
      setTestResult(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setIsSaving(false);
    }
  };

  const handleDelete = async (node: WorkbenchNodeInfo) => {
    setFormError(null);
    try {
      await deleteNode(node.id);
      if (formMode.kind === 'edit' && formMode.node.id === node.id) {
        setFormMode({ kind: 'idle' });
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : '删除失败');
    }
  };

  return (
    <div data-testid="node-manager-content" className="space-y-4 text-xs">
          {/* Local node identity & pairing key */}
          <div className="rounded-xl bg-[var(--surface-bubble)] p-3.5">
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <KeyRound className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                <span className="truncate font-medium text-foreground">
                  {localNode?.displayName || selfInfo?.machineName || '本机'}
                </span>
                <span className="shrink-0 rounded-md bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                  本机
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {selfInfo && (
                  <span className="font-mono text-[10px] text-muted-foreground">
                    :{selfInfo.port}
                  </span>
                )}
                {!editingLocalName && (
                  <button
                    type="button"
                    title="自定义本机别名"
                    aria-label="自定义本机别名"
                    onClick={() => {
                      setLocalNameDraft(localNode?.name ?? '');
                      setEditingLocalName(true);
                    }}
                    className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                  >
                    <Pencil className="h-3 w-3" />
                  </button>
                )}
              </div>
            </div>
            {editingLocalName && (
              <form onSubmit={(event) => void handleSaveLocalName(event)} className="mb-2.5 flex items-center gap-1.5">
                <input
                  type="text"
                  value={localNameDraft}
                  onChange={(event) => setLocalNameDraft(event.target.value)}
                  placeholder={`留空恢复默认：${localNode?.machineName || selfInfo?.machineName || selfInfo?.hostname || '本机'}`}
                  aria-label="本机别名"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 text-[11px] text-foreground focus:border-primary focus:outline-none"
                />
                <button
                  type="submit"
                  disabled={savingLocalName}
                  className="shrink-0 rounded-lg bg-primary px-2.5 py-1.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                >
                  保存
                </button>
                <button
                  type="button"
                  onClick={() => setEditingLocalName(false)}
                  className="shrink-0 rounded-lg bg-[var(--surface-chat)] px-2.5 py-1.5 text-[11px] text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                >
                  取消
                </button>
              </form>
            )}
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 font-mono text-[11px] text-foreground">
                {selfInfo?.nodeToken || '加载中…'}
              </code>
              <button
                type="button"
                disabled={!selfInfo?.nodeToken}
                onClick={() => void handleCopyToken()}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--surface-chat)] px-2.5 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
              >
                {copiedToken ? <Check className="h-3 w-3 text-emerald-500" /> : <Copy className="h-3 w-3" />}
                {copiedToken ? '已复制' : '复制密钥'}
              </button>
            </div>
          </div>

          {/* Remote nodes list */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <span className="font-medium text-foreground">已配对的远程机器 ({remoteNodes.length})</span>
              {formMode.kind === 'idle' && (
                <button
                  type="button"
                  onClick={() => openCreateForm()}
                  className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90"
                >
                  <Plus className="h-3 w-3" />
                  添加远程机器
                </button>
              )}
            </div>

            {remoteNodes.length === 0 ? (
              <div className="rounded-xl bg-[var(--surface-bubble)] px-3 py-4 text-center text-[11px] text-muted-foreground">
                尚未添加远程机器
              </div>
            ) : (
              <div className="space-y-1.5">
                {remoteNodes.map((node) => (
                  <div
                    key={node.id}
                    className="flex items-center gap-2.5 rounded-xl bg-[var(--surface-bubble)] px-3 py-2.5"
                  >
                    <span
                      title={node.status === 'online' ? '在线' : '离线'}
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        node.status === 'online' ? 'bg-emerald-500' : 'bg-muted-foreground/45'
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">{node.displayName}</span>
                        {node.name && node.remoteHostname && node.remoteHostname !== node.name && (
                          <span className="truncate text-[10px] text-muted-foreground">({node.remoteHostname})</span>
                        )}
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {node.status === 'online' ? '在线' : '离线'}
                        </span>
                      </div>
                      <div className="truncate font-mono text-[10px] text-muted-foreground">{node.url}</div>
                    </div>
                    <button
                      type="button"
                      title="编辑"
                      aria-label={`编辑 ${node.displayName}`}
                      onClick={() => openEditForm(node)}
                      className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title="删除"
                      aria-label={`删除 ${node.displayName}`}
                      onClick={() => void handleDelete(node)}
                      className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* LAN auto-discovered unpaired peers */}
          <div data-testid="lan-discovered-nodes-section">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <Radio className="h-3.5 w-3.5 text-emerald-500" />
                <span>局域网发现的节点 ({unpairedDiscoveredPeers.length})</span>
              </span>
              {isLoadingDiscovered && (
                <span className="text-[10px] text-muted-foreground">扫描中…</span>
              )}
            </div>

            {unpairedDiscoveredPeers.length === 0 ? (
              <div className="rounded-xl bg-[var(--surface-bubble)] px-3 py-3 text-center text-[11px] text-muted-foreground">
                暂未发现同局域网内未配对的 FRIDAY 节点
              </div>
            ) : (
              <div className="space-y-1.5">
                {unpairedDiscoveredPeers.map((peer) => {
                  const displayLabel = peer.machineName?.trim() || peer.peerId;
                  const platformBadge = formatPlatformBadge(peer.platform, true);
                  return (
                    <div
                      key={peer.peerId}
                      data-testid={`discovered-peer-${peer.peerId}`}
                      className="flex items-center gap-2.5 rounded-xl bg-emerald-500/10 px-3 py-2.5"
                    >
                      <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium uppercase leading-none text-amber-600 dark:text-amber-300">
                        {platformBadge}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-foreground">{displayLabel}</div>
                        <div className="truncate font-mono text-[10px] text-muted-foreground">{peer.url}</div>
                      </div>
                      <button
                        type="button"
                        data-testid={`discovered-peer-pair-${peer.peerId}`}
                        onClick={() => openCreateForm({ name: displayLabel, url: peer.url })}
                        className="shrink-0 rounded-lg bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground hover:opacity-90"
                      >
                        一键配对
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Add / Edit form */}
          {formMode.kind !== 'idle' && (
            <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3 rounded-xl border border-primary/35 bg-[var(--surface-bubble)] p-3.5">
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">
                  {formMode.kind === 'create' ? '添加远程机器' : `编辑「${formMode.node.displayName}」`}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setFormMode({ kind: 'idle' });
                    setTestResult(null);
                    setFormError(null);
                  }}
                  className="text-[11px] text-muted-foreground hover:text-foreground"
                >
                  取消
                </button>
              </div>

              <div className="space-y-2">
                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">机器别名</span>
                  <input
                    type="text"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={
                      formMode.kind === 'edit' && formMode.node.remoteHostname
                        ? `留空恢复：${formMode.node.remoteHostname}`
                        : '留空默认显示真实机器名'
                    }
                    className="w-full rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 text-xs text-foreground focus:border-primary focus:outline-none"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">远程服务地址 *</span>
                  <input
                    type="text"
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://192.0.2.10:3443"
                    className="w-full rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 font-mono text-xs text-foreground focus:border-primary focus:outline-none"
                  />
                </label>

                <label className="block space-y-1">
                  <span className="text-[11px] text-muted-foreground">
                    {formMode.kind === 'create' ? '配对密钥 *' : '配对密钥'}
                  </span>
                  <input
                    type="password"
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    placeholder={formMode.kind === 'edit' ? '留空保持原密钥不变' : '粘贴目标机器配对密钥'}
                    className="w-full rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-chat)] px-2.5 py-1.5 font-mono text-xs text-foreground focus:border-primary focus:outline-none"
                  />
                </label>

                <label className="flex cursor-pointer items-center gap-2 pt-0.5 text-[11px] text-muted-foreground">
                  <input
                    type="checkbox"
                    checked={insecureTls}
                    onChange={(event) => setInsecureTls(event.target.checked)}
                    className="rounded border-[var(--surface-hairline)]"
                  />
                  <span>信任自签 HTTPS 证书</span>
                </label>
              </div>

              {testResult && (
                <div
                  className={`rounded-lg px-2.5 py-1.5 text-[11px] ${
                    testResult.ok
                      ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                      : 'bg-destructive/10 text-destructive'
                  }`}
                >
                  {testResult.ok
                    ? `连接成功（${testResult.latencyMs}ms${testResult.machineName ? ` · 机器名：${testResult.machineName}` : ''}，密钥鉴权通过）`
                    : `连接失败：${testResult.error || '无法连接'}`}
                </div>
              )}

              {formError && (
                <div className="rounded-lg bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive">
                  {formError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={isTesting}
                  onClick={() => void handleTest()}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--surface-chat)] px-2.5 py-1.5 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:opacity-50"
                >
                  {isTesting ? <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" /> : <PlugZap className="h-3 w-3" />}
                  {isTesting ? '测试中…' : '测试连接'}
                </button>
                <button
                  type="submit"
                  disabled={isSaving}
                  className="inline-flex items-center gap-1 rounded-lg bg-primary px-3 py-1.5 text-[11px] font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
                >
                  {isSaving && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                  {isSaving ? '保存中…' : '保存'}
                </button>
              </div>
            </form>
          )}
    </div>
  );
}

/** Top-level portal modal (`z-[9900]`) for managing remote machines, safe from sidebar stacking-context clipping. */
export default function NodeManagerModal({ isOpen, onClose }: NodeManagerModalProps) {
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [refreshTrigger, setRefreshTrigger] = useState(0);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const modalContent = (
    <div
      data-escape-layer
      data-testid="node-manager-modal-backdrop"
      className="fixed inset-0 z-[9900] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="管理远程机器"
        className="flex h-[min(560px,85vh)] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--surface-hairline)] px-4 py-3">
          <div className="flex items-center gap-2">
            <Server className="h-4 w-4 text-primary" />
            <h2 className="text-sm font-semibold text-foreground">管理远程机器</h2>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setRefreshTrigger((prev) => prev + 1)}
              title="刷新在线状态"
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <PixelCloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="overflow-y-auto p-4">
          <NodeManagerContent
            isActive={isOpen}
            onRefreshingChange={setIsRefreshing}
            refreshTrigger={refreshTrigger}
          />
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
