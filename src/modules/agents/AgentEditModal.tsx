import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, ArrowLeftRight, ChevronDown, ChevronRight, RotateCcw, Trash2 } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AGENT_ROLE_PRESETS,
  resolveAgentPokemonSpec,
  type AgentRecord,
  type AgentStatus,
} from '@/modules/agents/types';
import { PokemonAvatar, PokemonAvatarPickerModal } from '@/modules/group-chat';
import { toSupportedProvider } from '@/shared/nodeRouting';
import {
  getProviderDisplayLabel,
  LLMProviderLogo,
  PixelBusyMatrix,
  PixelCloseIcon,
} from '@/shared/ui';

export type AgentEditModalProps = {
  open: boolean;
  agent: AgentRecord;
  /** Existing role category names currently present in the team roster. */
  existingRoles?: readonly string[];
  onClose: () => void;
  onUpdated?: (agent: AgentRecord) => void;
  onDeleted?: (agent: AgentRecord) => void;
  /** Optional shortcut to close edit modal and open the 8-step hot-swap engine modal. */
  onRequestSwitchProvider?: (agent: AgentRecord) => void;
};

/** Lightweight FRIDAY 2.0 modal for editing an existing team Agent's name, custom/preset role category, session lifecycle, and archive/delete status. */
export default function AgentEditModal({
  open,
  agent,
  existingRoles = [],
  onClose,
  onUpdated,
  onDeleted,
  onRequestSwitchProvider,
}: AgentEditModalProps) {
  const agentsCtx = useAgentsOptional();
  const currentProvider = toSupportedProvider(agent.provider);
  const [name, setName] = useState(agent.name);
  const [role, setRole] = useState(agent.role);
  const [status, setStatus] = useState<AgentStatus>(agent.status);
  const [lockedPokemonId, setLockedPokemonId] = useState<number | null>(agent.avatarPokemonId ?? null);
  const [pokemonPickerOpen, setPokemonPickerOpen] = useState(false);
  const [savingPokemon, setSavingPokemon] = useState(false);
  const [sessionResetDone, setSessionResetDone] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);
  const [resettingSession, setResettingSession] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deletingAgent, setDeletingAgent] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(agent.status === 'archived');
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
    if (!open || pokemonPickerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape'
        || event.defaultPrevented
        || event.isComposing
        || submitting
        || deletingAgent
        || resettingSession
        || savingPokemon
        || Boolean(document.querySelector('[data-escape-layer="friday-select"]'))
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [
    deletingAgent,
    onClose,
    open,
    pokemonPickerOpen,
    resettingSession,
    savingPokemon,
    submitting,
  ]);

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
      } = {
        name: trimmedName,
        role: trimmedRole,
        status,
      };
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
        data-escape-layer
        data-friday-scrim="true"
        data-testid="agent-edit-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`编辑人员「${agent.name}」`}
        className="fixed inset-0 z-[9900] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[1px]"
        onClick={onClose}
      >
        <div
          className="friday-gba-modal friday-gba-step-enter flex max-h-[88vh] w-full max-w-sm flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-sidebar)] shadow-2xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex shrink-0 items-center justify-between border-b border-[var(--surface-hairline)] px-5 py-3.5">
            <h2 className="text-sm font-semibold text-foreground">编辑人员</h2>
            <button
              type="button"
              aria-label="关闭编辑人员弹窗"
              onClick={onClose}
              className="p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
            >
              <PixelCloseIcon className="h-3.5 w-3.5" />
            </button>
          </div>

          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4 overflow-y-auto px-5 py-4">
            <div
              data-testid="agent-edit-partner-readonly"
              className="friday-gba-card flex items-center justify-between gap-2.5 bg-[var(--surface-bubble)] px-3 py-2.5"
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <PokemonAvatar
                  taskId={agent.id}
                  nodeId={agent.nodeId}
                  sessionId={agent.sessionId}
                  label={name.trim() || agent.name}
                  spec={pokemonSpec}
                  size="md"
                  boxClassName="h-10 w-10"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                    <span className="truncate">
                      {canPickInitialPokemon ? '未选定伙伴' : pokemonSpec.name}
                    </span>
                    {!canPickInitialPokemon && (
                      <span className="font-pixel shrink-0 bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        NO.{String(pokemonSpec.id).padStart(4, '0')}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              {canPickInitialPokemon && (
                <button
                  type="button"
                  data-testid="agent-edit-pick-pokemon-btn"
                  disabled={busyAction}
                  onClick={() => setPokemonPickerOpen(true)}
                  className="friday-gba-btn-secondary inline-flex h-7 shrink-0 items-center bg-primary/15 px-2.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/25 disabled:opacity-50"
                >
                  挑选伙伴
                </button>
              )}
            </div>

            <div className="space-y-1.5">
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
                placeholder="姓名"
                className="friday-gba-input h-8 w-full border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-3 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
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
                placeholder="输入或选择职能"
                className="friday-gba-input h-8 w-full border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-3 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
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
                      className={`friday-gba-card px-2 py-0.5 text-[11px] transition-colors ${
                        selected
                          ? 'bg-primary/15 font-medium text-primary'
                          : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                      }`}
                    >
                      {choice}
                    </button>
                  );
                })}
              </div>
            </div>

            {onRequestSwitchProvider && (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">底层引擎</span>
                <div
                  data-testid="agent-edit-provider-readonly"
                  className="friday-gba-card flex items-center justify-between gap-2 bg-[var(--surface-bubble)] px-3 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground">
                      <LLMProviderLogo provider={currentProvider} className="h-3.5 w-3.5 shrink-0" />
                      <span>{getProviderDisplayLabel(currentProvider)}</span>
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid="agent-edit-switch-provider-link"
                    disabled={busyAction || isArchived}
                    onClick={() => {
                      onClose();
                      onRequestSwitchProvider(agent);
                    }}
                    className="friday-gba-btn-secondary inline-flex shrink-0 items-center gap-1 bg-[var(--surface-sidebar)] px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <ArrowLeftRight className="h-3 w-3 shrink-0" />
                    <span>切换引擎</span>
                  </button>
                </div>
              </div>
            )}

            {/* Low-frequency lifecycle & danger controls collapsed by default for active agents */}
            <div className="friday-gba-card bg-[var(--surface-bubble)]">
              <button
                type="button"
                data-testid="agent-edit-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
              >
                <span className="inline-flex items-center gap-1.5">
                  {advancedOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                  )}
                  <span>更多管理选项</span>
                </span>
              </button>

              {advancedOpen && (
                <div className="space-y-2 border-t border-[var(--surface-hairline)] p-3">
                  {hasActiveSession && (
                    <div className="space-y-2 bg-[var(--surface-sidebar)] px-3 py-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-foreground">会话管理</span>
                        <button
                          type="button"
                          data-testid="agent-edit-reset-session-btn"
                          disabled={busyAction}
                          onClick={() => {
                            setConfirmResetOpen((prev) => !prev);
                            setConfirmDeleteOpen(false);
                          }}
                          className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 bg-[var(--gba-warm)] px-2.5 text-[11px] font-medium text-[var(--gba-gold-text)] transition-opacity hover:opacity-90 disabled:opacity-50"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>重置会话</span>
                        </button>
                      </div>

                      {confirmResetOpen && (
                        <div
                          data-testid="agent-edit-reset-confirm"
                          className="space-y-2 bg-[var(--gba-warm)] p-2.5 text-[11px] text-foreground"
                        >
                          <p className="leading-relaxed text-[var(--gba-gold-text)]">
                            清空会话并结束旧终端，保留档案与等级。
                          </p>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              data-testid="agent-edit-reset-cancel-btn"
                              disabled={resettingSession}
                              onClick={() => setConfirmResetOpen(false)}
                              className="h-6 bg-[var(--surface-bubble)] px-2 text-[11px] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              data-testid="agent-edit-reset-confirm-btn"
                              disabled={resettingSession}
                              onClick={() => void handleConfirmResetSession()}
                              className="friday-gba-btn-primary inline-flex h-6 items-center gap-1 bg-[var(--gba-gold-cursor)] px-2.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50 dark:text-[#152842]"
                            >
                              {resettingSession && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                              <span>确认重置</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex items-center justify-between bg-[var(--surface-sidebar)] px-3 py-2">
                    <span className="text-xs font-medium text-foreground">
                      {isArchived ? '已归档' : '活跃状态'}
                    </span>
                    <button
                      type="button"
                      data-testid="agent-edit-archive-toggle"
                      aria-pressed={isArchived}
                      onClick={() => {
                        setStatus((prev) => (prev === 'archived' ? 'active' : 'archived'));
                        setConfirmDeleteOpen(false);
                      }}
                      className={`friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-medium transition-colors ${
                        isArchived
                          ? 'bg-emerald-500/15 text-emerald-600 hover:bg-emerald-500/25 dark:text-emerald-400'
                          : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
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
                      className="space-y-2 bg-destructive/10 px-3 py-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-destructive">彻底删除员工</span>
                        <button
                          type="button"
                          data-testid="agent-edit-delete-btn"
                          disabled={busyAction}
                          onClick={() => {
                            setConfirmDeleteOpen((prev) => !prev);
                            setConfirmResetOpen(false);
                          }}
                          className="inline-flex h-7 items-center gap-1 bg-destructive/15 px-2.5 text-[11px] font-medium text-destructive transition-colors hover:bg-destructive hover:text-destructive-foreground disabled:opacity-50"
                        >
                          <Trash2 className="h-3 w-3" />
                          <span>删除</span>
                        </button>
                      </div>

                      {confirmDeleteOpen && (
                        <div
                          data-testid="agent-edit-delete-confirm"
                          className="space-y-2 bg-destructive/10 p-2.5 text-[11px]"
                        >
                          <p className="leading-relaxed text-destructive">
                            永久移除员工记录，保留本地目录。
                          </p>
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              data-testid="agent-edit-delete-cancel-btn"
                              disabled={deletingAgent}
                              onClick={() => setConfirmDeleteOpen(false)}
                              className="h-6 bg-[var(--surface-sidebar)] px-2 text-[11px] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              data-testid="agent-edit-delete-confirm-btn"
                              disabled={deletingAgent}
                              onClick={() => void handleConfirmDelete()}
                              className="inline-flex h-6 items-center gap-1 bg-destructive px-2.5 text-[11px] font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-50"
                            >
                              {deletingAgent && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                              <span>确认删除</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {errorMessage && (
              <p data-testid="agent-edit-error" className="text-xs text-destructive">
                {errorMessage}
              </p>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={onClose}
                className="h-8 rounded-lg bg-[var(--surface-bubble)] px-3.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="agent-edit-submit"
                disabled={busyAction}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-primary px-4 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50"
              >
                {submitting && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
                <span>保存</span>
              </button>
            </div>
          </form>
        </div>
      </div>

      {pokemonPickerOpen && (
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
      )}
    </>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
