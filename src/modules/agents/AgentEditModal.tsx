import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, RotateCcw, Trash2 } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AGENT_ROLE_PRESETS,
  resolveAgentPokemonSpec,
  type AgentRecord,
  type AgentStatus,
} from '@/modules/agents/types';
import { PokemonAvatar, PokemonAvatarPickerModal } from '@/modules/group-chat';
import { api } from '@/shared/api';
import { normalizeNodeId, toSupportedProvider } from '@/shared/nodeRouting';
import type { LLMProvider } from '@/shared/types';
import { LLMProviderLogo, PixelBusyMatrix, PixelCloseIcon, PixelUsersIcon } from '@/shared/ui';

const PROVIDER_OPTIONS: Array<{ id: LLMProvider; label: string }> = [
  { id: 'agy', label: 'AGY' },
  { id: 'codex', label: 'Codex' },
  { id: 'claude', label: 'Claude Code' },
];

type NodeCliProviderId = 'agy' | 'claude' | 'codex';

type AvailableProviderEntry = {
  id: NodeCliProviderId;
  label: string;
  installed: boolean;
  supported: boolean;
};

type AvailableProvidersPayload = {
  nodeId?: string;
  defaultProvider?: NodeCliProviderId;
  providers?: AvailableProviderEntry[];
};

export type AgentEditModalProps = {
  open: boolean;
  agent: AgentRecord;
  /** Existing role category names currently present in the team roster. */
  existingRoles?: readonly string[];
  onClose: () => void;
  onUpdated?: (agent: AgentRecord) => void;
  onDeleted?: (agent: AgentRecord) => void;
};

/** Lightweight FRIDAY 2.0 modal for editing an existing team Agent's name, custom/preset role category, session lifecycle, and archive/delete status. */
export default function AgentEditModal({
  open,
  agent,
  existingRoles = [],
  onClose,
  onUpdated,
  onDeleted,
}: AgentEditModalProps) {
  const agentsCtx = useAgentsOptional();
  const initialProvider = toSupportedProvider(agent.provider);
  const [name, setName] = useState(agent.name);
  const [role, setRole] = useState(agent.role);
  const [provider, setProvider] = useState<LLMProvider>(initialProvider);
  const [providerInstalledMap, setProviderInstalledMap] = useState<Partial<Record<LLMProvider, boolean>> | null>(
    null,
  );
  const providerProbeSeqRef = useRef(0);
  const [status, setStatus] = useState<AgentStatus>(agent.status);
  const [lockedPokemonId, setLockedPokemonId] = useState<number | null>(agent.avatarPokemonId ?? null);
  const [pokemonPickerOpen, setPokemonPickerOpen] = useState(false);
  const [savingPokemon, setSavingPokemon] = useState(false);
  const [sessionResetDone, setSessionResetDone] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resettingSession, setResettingSession] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deletingAgent, setDeletingAgent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const canPickInitialPokemon = lockedPokemonId == null;
  const hasActiveSession = Boolean(agent.sessionId) && !sessionResetDone;

  const pokemonSpec = useMemo(
    () =>
      resolveAgentPokemonSpec({
        ...agent,
        name: name.trim() || agent.name,
        avatarPokemonId: lockedPokemonId,
      }),
    [agent, lockedPokemonId, name],
  );

  const roleChoices = useMemo(() => {
    const seen = new Set<string>();
    const merged: string[] = [];
    for (const candidate of [...existingRoles, ...AGENT_ROLE_PRESETS]) {
      const trimmed = candidate.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      merged.push(trimmed);
    }
    return merged;
  }, [existingRoles]);

  useEffect(() => {
    if (!open) return;
    const seq = ++providerProbeSeqRef.current;
    let cancelled = false;
    setProviderInstalledMap(null);

    const targetNode = normalizeNodeId(agent.nodeId);
    void (async () => {
      try {
        const response = await api.agents.availableProviders?.(targetNode);
        if (cancelled || providerProbeSeqRef.current !== seq || !response?.ok) {
          return;
        }
        const payload = (await response.json().catch(() => null)) as AvailableProvidersPayload | null;
        if (cancelled || providerProbeSeqRef.current !== seq || !payload || !Array.isArray(payload.providers)) {
          return;
        }
        const nextMap: Partial<Record<LLMProvider, boolean>> = {};
        for (const entry of payload.providers) {
          if (entry && typeof entry.id === 'string') {
            nextMap[entry.id] = Boolean(entry.installed);
          }
        }
        setProviderInstalledMap(nextMap);
      } catch {
        // Older or offline nodes may not support /api/agents/available-providers: degrade gracefully.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [agent.nodeId, open]);

  if (!open) return null;

  const handleSelectInitialPokemon = async (pokemonId: number) => {
    if (!agentsCtx) {
      setErrorMessage('团队上下文未就绪');
      return;
    }
    setSavingPokemon(true);
    setErrorMessage(null);
    try {
      const updated = await agentsCtx.updateAgent(agent.id, { avatarPokemonId: pokemonId }, agent.nodeId);
      setLockedPokemonId(updated.avatarPokemonId ?? pokemonId);
      setPokemonPickerOpen(false);
      void agentsCtx.refreshAgents();
      onUpdated?.(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '设置伙伴宝可梦失败，请重试');
    } finally {
      setSavingPokemon(false);
    }
  };

  const handleConfirmResetSession = async () => {
    if (!agentsCtx) {
      setErrorMessage('团队上下文未就绪');
      return;
    }
    setResettingSession(true);
    setErrorMessage(null);
    try {
      const updated = await agentsCtx.resetAgentSession(agent.id, agent.nodeId);
      setSessionResetDone(true);
      setConfirmResetOpen(false);
      onUpdated?.(updated);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '重置会话失败，请重试');
    } finally {
      setResettingSession(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!agentsCtx) {
      setErrorMessage('团队上下文未就绪');
      return;
    }
    setDeletingAgent(true);
    setErrorMessage(null);
    try {
      if (agent.status !== 'archived') {
        await agentsCtx.updateAgent(agent.id, { status: 'archived' }, agent.nodeId);
      }
      await agentsCtx.deleteAgent(agent.id, agent.nodeId);
      onDeleted?.(agent);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '删除员工失败，请重试');
    } finally {
      setDeletingAgent(false);
    }
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedRole = role.trim();
    if (!trimmedName) {
      setErrorMessage('请填写人员姓名');
      return;
    }
    if (!trimmedRole) {
      setErrorMessage('请填写所属类别');
      return;
    }
    if (!agentsCtx) {
      setErrorMessage('团队上下文未就绪');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const patch: {
        name: string;
        role: string;
        status: AgentStatus;
        provider?: LLMProvider;
      } = {
        name: trimmedName,
        role: trimmedRole,
        status,
      };
      if (provider !== initialProvider) {
        patch.provider = provider;
      }
      const updated = await agentsCtx.updateAgent(
        agent.id,
        patch,
        agent.nodeId,
      );
      void agentsCtx.refreshAgents();
      onUpdated?.(updated);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  const isArchived = status === 'archived';
  const busyAction = submitting || resettingSession || deletingAgent || savingPokemon;

  const modalContent = (
    <>
      <div
        data-testid="agent-edit-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`编辑人员「${agent.name}」`}
        className="fixed inset-0 z-[9900] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
        onClick={onClose}
      >
        <div
          className="flex max-h-[88vh] w-full max-w-sm flex-col overflow-hidden rounded-lg border border-border/80 bg-card shadow-xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex shrink-0 items-center justify-between border-b border-border/70 px-4 py-3">
            <div className="flex items-center gap-2">
              <PixelUsersIcon className="h-4 w-4 text-primary" />
              <h2 className="text-sm font-semibold text-foreground">编辑人员</h2>
            </div>
            <button
              type="button"
              aria-label="关闭编辑人员弹窗"
              onClick={onClose}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <PixelCloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>

          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3.5 overflow-y-auto p-4">
            <div
              data-testid="agent-edit-partner-readonly"
              className="flex items-center justify-between gap-2.5 rounded-md border border-border/60 bg-muted/25 px-2.5 py-2"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                {canPickInitialPokemon ? (
                  <button
                    type="button"
                    data-testid="agent-edit-avatar-btn"
                    aria-label="选择伙伴宝可梦"
                    title="点击选择伙伴宝可梦"
                    disabled={busyAction}
                    onClick={() => setPokemonPickerOpen(true)}
                    className="shrink-0 cursor-pointer rounded-md ring-1 ring-primary/40 transition-all hover:ring-2 hover:ring-primary disabled:opacity-50"
                  >
                    <PokemonAvatar
                      taskId={agent.id}
                      nodeId={agent.nodeId}
                      sessionId={agent.sessionId}
                      label={name.trim() || agent.name}
                      spec={pokemonSpec}
                      size="md"
                      boxClassName="h-10 w-10"
                    />
                  </button>
                ) : (
                  <PokemonAvatar
                    taskId={agent.id}
                    nodeId={agent.nodeId}
                    sessionId={agent.sessionId}
                    label={name.trim() || agent.name}
                    spec={pokemonSpec}
                    size="md"
                    boxClassName="h-10 w-10"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <span className="truncate">
                      {canPickInitialPokemon ? '未选定伙伴宝可梦' : pokemonSpec.name}
                    </span>
                    {!canPickInitialPokemon && (
                      <span className="font-pixel shrink-0 rounded bg-muted px-1 py-0.5 text-[9px] text-muted-foreground">
                        #{String(pokemonSpec.id).padStart(4, '0')}
                      </span>
                    )}
                  </div>
                  {canPickInitialPokemon && (
                    <div className="text-[10px] text-muted-foreground">
                      首次可自由挑选任意伙伴（含神兽）
                    </div>
                  )}
                </div>
              </div>
              {canPickInitialPokemon && (
                <button
                  type="button"
                  data-testid="agent-edit-pick-pokemon-btn"
                  disabled={busyAction}
                  onClick={() => setPokemonPickerOpen(true)}
                  className="inline-flex h-7 shrink-0 items-center rounded-md border border-primary/50 bg-primary/10 px-2 text-[11px] font-medium text-primary transition-colors hover:bg-primary/20 disabled:opacity-50"
                >
                  选择伙伴宝可梦
                </button>
              )}
            </div>

            <div className="space-y-1">
              <label htmlFor="agent-edit-name" className="block text-xs font-medium text-foreground">
                姓名 <span className="text-destructive">*</span>
              </label>
              <input
                id="agent-edit-name"
                data-testid="agent-edit-name-input"
                type="text"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="输入人员姓名…"
                className="h-8 w-full rounded-md border border-border/75 bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary/60 focus:outline-none"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="agent-edit-role" className="block text-xs font-medium text-foreground">
                所属类别
              </label>
              <input
                id="agent-edit-role"
                data-testid="agent-edit-role-input"
                type="text"
                value={role}
                onChange={(event) => setRole(event.target.value)}
                placeholder="例如：前端、核心算法、测试团队…"
                className="h-8 w-full rounded-md border border-border/75 bg-background px-2.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary/60 focus:outline-none"
              />
              <div className="flex flex-wrap gap-1 pt-0.5">
                {roleChoices.map((choice) => {
                  const selected = role.trim() === choice;
                  return (
                    <button
                      key={choice}
                      type="button"
                      data-testid={`agent-edit-role-chip-${choice}`}
                      onClick={() => setRole(choice)}
                      className={`rounded-[3px] border px-1.5 py-0.5 text-[10px] transition-colors ${
                        selected
                          ? 'border-primary/70 bg-primary/15 font-medium text-primary'
                          : 'border-border/60 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground'
                      }`}
                    >
                      {choice}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">工具</span>
              <div className="grid grid-cols-3 gap-1">
                {PROVIDER_OPTIONS.map((opt) => {
                  const selected = provider === opt.id;
                  const uninstalled = providerInstalledMap?.[opt.id] === false;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      data-testid={`agent-edit-provider-${opt.id}`}
                      aria-pressed={selected}
                      disabled={uninstalled || busyAction}
                      title={uninstalled ? `${opt.label} 在当前节点未安装` : opt.label}
                      onClick={() => {
                        if (!uninstalled) setProvider(opt.id);
                      }}
                      className={`flex min-h-8 flex-col items-center justify-center gap-0.5 rounded-md border px-1 py-1 text-[11px] font-medium transition-colors ${
                        uninstalled
                          ? selected
                            ? 'cursor-not-allowed border-primary/70 bg-primary/15 text-foreground opacity-85'
                            : 'cursor-not-allowed border-border/50 bg-muted/40 text-muted-foreground/55 opacity-60'
                          : selected
                            ? 'border-primary/70 bg-primary/15 text-foreground'
                            : 'border-border/70 bg-background text-muted-foreground hover:bg-accent/60 hover:text-foreground'
                      }`}
                    >
                      <span className="flex max-w-full items-center justify-center gap-1">
                        <LLMProviderLogo provider={opt.id} className="h-3 w-3 shrink-0" />
                        <span className="truncate">{opt.id === 'claude' ? 'Claude' : opt.label}</span>
                      </span>
                      {uninstalled && (
                        <span
                          data-testid={`agent-edit-provider-uninstalled-${opt.id}`}
                          className="text-[9px] leading-none text-muted-foreground/80"
                        >
                          未安装
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>

            {hasActiveSession && (
              <div className="space-y-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-foreground">会话管理</div>
                    <div className="text-[10px] text-muted-foreground">清空绑定会话并以全新对话重启</div>
                  </div>
                  <button
                    type="button"
                    data-testid="agent-edit-reset-session-btn"
                    disabled={busyAction}
                    onClick={() => {
                      setConfirmResetOpen((prev) => !prev);
                      setConfirmDeleteOpen(false);
                    }}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-amber-500/45 bg-amber-500/10 px-2 text-[11px] font-medium text-amber-700 transition-colors hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
                  >
                    <RotateCcw className="h-3 w-3" />
                    <span>重置会话</span>
                  </button>
                </div>

                {confirmResetOpen && (
                  <div
                    data-testid="agent-edit-reset-confirm"
                    className="space-y-2 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-foreground"
                  >
                    <p className="leading-relaxed text-amber-800 dark:text-amber-200">
                      将清空当前对话会话绑定并结束旧终端，下次对话开启全新会话，但会完整保留员工档案、记忆与等级。
                    </p>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        data-testid="agent-edit-reset-cancel-btn"
                        disabled={resettingSession}
                        onClick={() => setConfirmResetOpen(false)}
                        className="h-6 rounded border border-border/75 bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid="agent-edit-reset-confirm-btn"
                        disabled={resettingSession}
                        onClick={() => void handleConfirmResetSession()}
                        className="inline-flex h-6 items-center gap-1 rounded bg-amber-600 px-2 text-[11px] font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                      >
                        {resettingSession && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                        <span>确认重置</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-between rounded-md border border-border/60 bg-muted/30 px-2.5 py-2">
              <div>
                <div className="text-xs font-medium text-foreground">
                  {isArchived ? '已归档' : '活跃状态'}
                </div>
                <div className="text-[10px] text-muted-foreground">
                  {isArchived ? '将移至团队底部「已归档人员」折叠区' : '正常显示在对应分类分组中'}
                </div>
              </div>
              <button
                type="button"
                data-testid="agent-edit-archive-toggle"
                aria-pressed={isArchived}
                onClick={() => {
                  setStatus((prev) => (prev === 'archived' ? 'active' : 'archived'));
                  setConfirmDeleteOpen(false);
                }}
                className={`inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition-colors ${
                  isArchived
                    ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400'
                    : 'border-border/75 bg-background text-muted-foreground hover:bg-accent hover:text-foreground'
                }`}
              >
                {isArchived ? (
                  <>
                    <ArchiveRestore className="h-3 w-3" />
                    <span>恢复活跃</span>
                  </>
                ) : (
                  <>
                    <Archive className="h-3 w-3" />
                    <span>归档</span>
                  </>
                )}
              </button>
            </div>

            {isArchived && (
              <div
                data-testid="agent-edit-delete-section"
                className="space-y-2 rounded-md border border-destructive/35 bg-destructive/5 px-2.5 py-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-destructive">彻底删除员工</div>
                    <div className="text-[10px] text-muted-foreground">永久移除记录，保留本地文档目录</div>
                  </div>
                  <button
                    type="button"
                    data-testid="agent-edit-delete-btn"
                    disabled={busyAction}
                    onClick={() => {
                      setConfirmDeleteOpen((prev) => !prev);
                      setConfirmResetOpen(false);
                    }}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-destructive/50 bg-background px-2 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive hover:text-destructive-foreground disabled:opacity-50"
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>删除</span>
                  </button>
                </div>

                {confirmDeleteOpen && (
                  <div
                    data-testid="agent-edit-delete-confirm"
                    className="space-y-2 rounded border border-destructive/40 bg-destructive/10 p-2 text-[11px]"
                  >
                    <p className="leading-relaxed text-destructive">
                      永久移除该已归档员工记录，本地文档目录保留不删。
                    </p>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        data-testid="agent-edit-delete-cancel-btn"
                        disabled={deletingAgent}
                        onClick={() => setConfirmDeleteOpen(false)}
                        className="h-6 rounded border border-border/75 bg-background px-2 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        data-testid="agent-edit-delete-confirm-btn"
                        disabled={deletingAgent}
                        onClick={() => void handleConfirmDelete()}
                        className="inline-flex h-6 items-center gap-1 rounded bg-destructive px-2 text-[11px] font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-50"
                      >
                        {deletingAgent && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                        <span>确认删除</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {errorMessage && (
              <p data-testid="agent-edit-error" className="text-xs text-destructive">
                {errorMessage}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="h-8 rounded-md border border-border/75 px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="agent-edit-submit"
                disabled={busyAction}
                className="friday-pixel-btn inline-flex h-8 items-center gap-1.5 bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {submitting && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                <span>保存</span>
              </button>
            </div>
          </form>
        </div>
      </div>

      {pokemonPickerOpen && (
        <div className="relative z-[9950]">
          <PokemonAvatarPickerModal
            open
            title="选择伙伴宝可梦"
            mode="pokemon-only"
            hideRandom
            currentPokemonId={lockedPokemonId}
            onSelectPokemon={(pokemonId) => {
              void handleSelectInitialPokemon(pokemonId);
            }}
            onClose={() => setPokemonPickerOpen(false)}
          />
        </div>
      )}
    </>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
