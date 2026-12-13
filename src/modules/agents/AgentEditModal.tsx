import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, ChevronDown, ChevronRight, RotateCcw, Trash2 } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AGENT_ROLE_PRESETS,
  resolveAgentPokemonSpec,
  type AgentRecord,
  type AgentStatus,
} from '@/modules/agents/types';
import { PokemonAvatar, PokemonAvatarPickerModal } from '@/modules/group-chat';
import { PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

export type AgentEditModalProps = {
  open: boolean;
  agent: AgentRecord;
  /** Existing role category names currently present in the team roster. */
  existingRoles?: readonly string[];
  onClose: () => void;
  onUpdated?: (agent: AgentRecord) => void;
  onDeleted?: (agent: AgentRecord) => void;
  /** @deprecated Engine switching lives on AgentDetailDrawer; kept optional for caller compatibility. */
  onRequestSwitchProvider?: (agent: AgentRecord) => void;
};

/** Lightweight GBA-aligned modal for editing an Agent's name, unified role combobox, and collapsed lifecycle actions. */
export default function AgentEditModal({
  open,
  agent,
  existingRoles = [],
  onClose,
  onUpdated,
  onDeleted,
}: AgentEditModalProps) {
  const agentsCtx = useAgentsOptional();
  const [name, setName] = useState(agent.name);
  const [role, setRole] = useState(agent.role);
  const [roleDropdownOpen, setRoleDropdownOpen] = useState(false);
  const roleComboRef = useRef<HTMLDivElement | null>(null);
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

  const filteredRoleChoices = useMemo(() => {
    const query = role.trim().toLowerCase();
    if (!query || roleChoices.some((choice) => choice.toLowerCase() === query)) {
      return roleChoices;
    }
    const matched = roleChoices.filter((choice) => choice.toLowerCase().includes(query));
    return matched.length > 0 ? matched : roleChoices;
  }, [role, roleChoices]);

  useEffect(() => {
    if (!roleDropdownOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (roleComboRef.current && !roleComboRef.current.contains(event.target as Node)) {
        setRoleDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [roleDropdownOpen]);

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
      if (roleDropdownOpen) {
        setRoleDropdownOpen(false);
        return;
      }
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
    roleDropdownOpen,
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

          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3.5 overflow-y-auto px-5 py-4">
            {/* Compact inline partner strip (no heavy card wrapper; keeps initial pick entry when unbound) */}
            <div
              data-testid="agent-edit-partner-readonly"
              className="flex items-center justify-between gap-2 border-b border-[var(--surface-hairline)] pb-3"
            >
              <div className="flex min-w-0 items-center gap-2">
                <PokemonAvatar
                  taskId={agent.id}
                  nodeId={agent.nodeId}
                  sessionId={agent.sessionId}
                  label={name.trim() || agent.name}
                  spec={pokemonSpec}
                  size="sm"
                  boxClassName="h-7 w-7"
                />
                <span className="truncate text-xs font-medium text-foreground">
                  {canPickInitialPokemon ? '未选定伙伴' : pokemonSpec.name}
                </span>
                {!canPickInitialPokemon && (
                  <span className="font-pixel shrink-0 bg-[var(--surface-bubble)] px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground">
                    NO.{String(pokemonSpec.id).padStart(4, '0')}
                  </span>
                )}
              </div>
              {canPickInitialPokemon && (
                <button
                  type="button"
                  data-testid="agent-edit-pick-pokemon-btn"
                  disabled={busyAction}
                  onClick={() => setPokemonPickerOpen(true)}
                  className="friday-gba-btn-secondary inline-flex h-7 shrink-0 items-center px-2.5 text-[11px] font-medium text-primary disabled:opacity-50"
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

            {/* Unified role combobox: type a custom role or pick an existing one on focus/click (no duplicate permanent chip row) */}
            <div ref={roleComboRef} className="relative space-y-1.5">
              <label htmlFor="agent-edit-role" className="block text-xs font-medium text-foreground">
                所属类别
              </label>
              <div className="relative">
                <input
                  id="agent-edit-role"
                  data-testid="agent-edit-role-input"
                  role="combobox"
                  aria-expanded={roleDropdownOpen}
                  aria-controls="agent-edit-role-listbox"
                  aria-autocomplete="list"
                  type="text"
                  value={role}
                  onFocus={() => setRoleDropdownOpen(true)}
                  onClick={() => setRoleDropdownOpen(true)}
                  onChange={(event) => {
                    setRole(event.target.value);
                    setRoleDropdownOpen(true);
                  }}
                  placeholder="输入新职能或点选已有职能"
                  className="friday-gba-input h-8 w-full border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] pl-3 pr-8 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                />
                <button
                  type="button"
                  data-testid="agent-edit-role-toggle"
                  aria-label={roleDropdownOpen ? '收起职能候选' : '展开职能候选'}
                  tabIndex={-1}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => setRoleDropdownOpen((prev) => !prev)}
                  className="absolute right-1 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ChevronDown
                    className={`h-3.5 w-3.5 transition-transform ${roleDropdownOpen ? 'rotate-180' : ''}`}
                  />
                </button>
              </div>
              {roleDropdownOpen && filteredRoleChoices.length > 0 && (
                <div
                  id="agent-edit-role-listbox"
                  role="listbox"
                  data-testid="agent-edit-role-suggestions"
                  className="friday-gba-menu mt-1.5 max-h-36 overflow-y-auto bg-[var(--surface-card)] p-1 shadow-sm"
                >
                  {filteredRoleChoices.map((choice) => {
                    const selected = role.trim() === choice;
                    return (
                      <button
                        key={choice}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-testid={`agent-edit-role-chip-${choice}`}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          setRole(choice);
                          setRoleDropdownOpen(false);
                        }}
                        onClick={() => {
                          setRole(choice);
                          setRoleDropdownOpen(false);
                        }}
                        className={`flex w-full items-center justify-between px-2.5 py-1.5 text-left text-xs transition-colors ${
                          selected
                            ? 'bg-primary/15 font-medium text-primary'
                            : 'text-foreground hover:bg-[var(--surface-hover)]'
                        }`}
                      >
                        <span className="truncate">{choice}</span>
                        {selected && <span className="shrink-0 text-[10px] text-primary">当前</span>}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Minimal single-line disclosure for low-frequency lifecycle & danger actions */}
            <div className="border-t border-[var(--surface-hairline)] pt-2.5">
              <button
                type="button"
                data-testid="agent-edit-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                <span className="inline-flex items-center gap-1 font-medium">
                  {advancedOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span>更多管理选项</span>
                </span>
                <span className="truncate text-[11px] text-muted-foreground/75">
                  {isArchived ? '恢复活跃 · 彻底删除' : hasActiveSession ? '重置会话 · 归档' : '归档'}
                </span>
              </button>

              {advancedOpen && (
                <div className="mt-2 space-y-2 border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] p-2.5">
                  {hasActiveSession && (
                    <div className="space-y-2 bg-[var(--surface-card)] px-3 py-2">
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
                              className="friday-gba-btn-secondary h-6 px-2 text-[11px]"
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

                  <div className="flex items-center justify-between bg-[var(--surface-card)] px-3 py-2">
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
                        isArchived ? 'text-[var(--gba-green)]' : ''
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
                          className="friday-gba-btn-secondary inline-flex h-7 items-center gap-1 px-2.5 text-[11px] font-medium text-destructive hover:bg-destructive hover:text-destructive-foreground disabled:opacity-50"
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
                              className="friday-gba-btn-secondary h-6 px-2 text-[11px]"
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              data-testid="agent-edit-delete-confirm-btn"
                              disabled={deletingAgent}
                              onClick={() => void handleConfirmDelete()}
                              className="friday-gba-btn-primary inline-flex h-6 items-center gap-1 bg-destructive px-2.5 text-[11px] font-medium text-destructive-foreground hover:opacity-90 disabled:opacity-50"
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
                data-testid="agent-edit-cancel"
                onClick={onClose}
                className="friday-gba-btn-secondary inline-flex h-8 items-center justify-center px-3.5 text-xs font-medium"
              >
                取消
              </button>
              <button
                type="submit"
                data-testid="agent-edit-submit"
                disabled={busyAction}
                className="friday-gba-btn-primary inline-flex h-8 items-center justify-center gap-1.5 px-4 text-xs font-medium disabled:opacity-50"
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
