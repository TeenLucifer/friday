import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import { Archive, ArchiveRestore, Loader2 } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  AGENT_ROLE_PRESETS,
  resolveAgentPokemonSpec,
  type AgentRecord,
  type AgentStatus,
} from '@/modules/agents/types';
import { PokemonAvatar, PokemonAvatarPickerModal } from '@/modules/group-chat';
import { PixelCloseIcon, PixelUsersIcon } from '@/shared/ui';

export type AgentEditModalProps = {
  open: boolean;
  agent: AgentRecord;
  /** Existing role category names currently present in the team roster. */
  existingRoles?: readonly string[];
  onClose: () => void;
  onUpdated?: (agent: AgentRecord) => void;
};

/** Lightweight FRIDAY 2.0 modal for editing an existing team Agent's name, custom/preset role category, and archive status. */
export default function AgentEditModal({
  open,
  agent,
  existingRoles = [],
  onClose,
  onUpdated,
}: AgentEditModalProps) {
  const agentsCtx = useAgentsOptional();
  const [name, setName] = useState(agent.name);
  const [role, setRole] = useState(agent.role);
  const [status, setStatus] = useState<AgentStatus>(agent.status);
  const [avatarPokemonId, setAvatarPokemonId] = useState<number | null>(
    agent.avatarPokemonId ?? null,
  );
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const pokemonSpec = useMemo(
    () =>
      resolveAgentPokemonSpec({
        ...agent,
        name: name.trim() || agent.name,
        avatarPokemonId,
      }),
    [agent, avatarPokemonId, name],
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

  if (!open) return null;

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
      const initialAvatarId = agent.avatarPokemonId ?? null;
      const updated = await agentsCtx.updateAgent(
        agent.id,
        {
          name: trimmedName,
          role: trimmedRole,
          status,
          ...(avatarPokemonId !== initialAvatarId ? { avatarPokemonId } : {}),
        },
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

  return (
    <>
      <div
        data-testid="agent-edit-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`编辑人员「${agent.name}」`}
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[1px]"
        onClick={onClose}
      >
        <div
          className="w-full max-w-sm overflow-hidden rounded-lg border border-border/80 bg-card shadow-xl"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-border/70 px-4 py-3">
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

          <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3.5 p-4">
            <div className="flex items-center justify-between gap-3 rounded-md border border-border/60 bg-muted/25 px-2.5 py-2">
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
                <div className="min-w-0">
                  <div className="text-xs font-medium text-foreground">宝可梦头像</div>
                  <div className="truncate text-[10px] text-muted-foreground">
                    {pokemonSpec.name}
                  </div>
                </div>
              </div>
              <button
                type="button"
                data-testid="agent-edit-change-avatar"
                onClick={() => setAvatarPickerOpen(true)}
                className="inline-flex h-7 shrink-0 items-center rounded-md border border-border/75 bg-background px-2.5 text-[11px] font-medium text-foreground transition-colors hover:border-primary/50 hover:bg-accent"
              >
                更换头像
              </button>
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
              所属类别 <span className="font-normal text-muted-foreground">（可选已有分类或直接输入新分类）</span>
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
              onClick={() => setStatus((prev) => (prev === 'archived' ? 'active' : 'archived'))}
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
              disabled={submitting}
              className="friday-pixel-btn inline-flex h-8 items-center gap-1.5 bg-primary px-3.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>保存</span>
            </button>
          </div>
            </form>
          </div>
        </div>

      <PokemonAvatarPickerModal
        open={avatarPickerOpen}
        title={`更换「${name.trim() || agent.name}」的头像`}
        mode="pokemon-only"
        currentPokemonId={avatarPokemonId}
        onSelectPokemon={(pokemonId) => {
          setAvatarPokemonId(pokemonId);
          setAvatarPickerOpen(false);
        }}
        onClose={() => setAvatarPickerOpen(false)}
      />
    </>
  );
}
