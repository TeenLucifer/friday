import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import {
  formatReasoningEffortLabel,
  normalizeProviderProbeList,
  type AgentProviderProbeWithModels,
  type AgentRecord,
  type ProjectMemberRole,
  type SupportedAgentProvider,
} from '@/modules/agents/types';
import {
  fetchAgentTemplates,
  type AgentTemplateRecord,
} from '@/modules/agents/utils/agentTemplatesApi';
import {
  getPokemonAvatarById,
  PokemonAvatar,
  PokemonAvatarPickerModal,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { useTasks, type NodeTaskSnapshot } from '@/modules/tasks';
import { api } from '@/shared/api';
import {
  formatPlatformBadge,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
} from '@/shared/nodeRouting';
import {
  FridaySelect,
  LLM_PROVIDER_DISPLAY_META,
  LLMProviderLogo,
  MANAGED_AGENT_PROVIDER_ORDER,
  PixelBusyMatrix,
  PixelCloseIcon,
  PixelDinoMark,
  type FridaySelectOption,
} from '@/shared/ui';

export type AgentCreateModalProps = {
  open: boolean;
  onClose: () => void;
  /** Optional default project pre-selected when opened from a project's "+ 成员" popover. */
  defaultProjectId?: string | null;
  defaultProjectNodeId?: string | null;
  /** Optional default role pre-selected when opened from a TeamBoard role group "+". */
  defaultRole?: string | null;
  /** Optional default machine node (department) pre-selected when opened from a TeamBoard department. */
  defaultNodeId?: string | null;
  onCreated?: (agent: AgentRecord) => void;
};

const FALLBACK_DB_ROLES = ['工程全栈', '算法全栈', '项目验收', '总控'] as const;

const PROVIDER_OPTIONS = MANAGED_AGENT_PROVIDER_ORDER.map((id) => ({
  id,
  label: LLM_PROVIDER_DISPLAY_META[id].label,
  compactLabel: LLM_PROVIDER_DISPLAY_META[id].compactLabel,
}));

type SelectedProjectEntry = {
  projectId: string;
  projectNodeId: string;
  memberRole: ProjectMemberRole;
};

function buildAgentsMdPreview(options: {
  name: string;
  role: string;
  globalContent: string;
  roleContent: string;
  extraInstructions: string;
}): string {
  const parts: string[] = [];
  const displayName = options.name.trim() || '新成员';
  const displayRole = options.role.trim() || '工程全栈';
  parts.push(`# ${displayName}（${displayRole}）`);

  if (options.globalContent.trim()) {
    parts.push(options.globalContent.trim());
  } else {
    parts.push('<!-- 将自动注入数据库中的通用团队规范模板 -->');
  }

  if (options.roleContent.trim()) {
    parts.push(options.roleContent.trim());
  } else {
    parts.push(`<!-- 职能「${displayRole}」暂无专属模板，可在「模板配置」中补充 -->`);
  }

  if (options.extraInstructions.trim()) {
    parts.push(`## 个人补充说明\n\n${options.extraInstructions.trim()}`);
  }

  return parts.join('\n\n---\n\n');
}

/** FRIDAY 2.0 modal for hiring/creating a persistent team Agent from database-backed role templates with mandatory starter Pokémon selection and live AGENTS.md preview. */
export default function AgentCreateModal({
  open,
  onClose,
  defaultProjectId = null,
  defaultProjectNodeId = null,
  defaultRole = null,
  defaultNodeId = null,
  onCreated,
}: AgentCreateModalProps) {
  const agentsCtx = useAgentsOptional();
  const { nodes, activeNodeId, selfPeerId, isNodeOffline: contextIsNodeOffline } = useNodes();
  const tasksCtx = useTasks() as ReturnType<typeof useTasks> & {
    snapshotsByNode?: Record<string, NodeTaskSnapshot>;
  };
  const { tasks, snapshotsByNode, getNodeSnapshot } = tasksCtx;

  const onlineNodes = useMemo(() => {
    const filtered = nodes.filter((node) =>
      Boolean(node.isLocal || isLocalNode(node.id, selfPeerId) || node.status === 'online'),
    );
    return filtered.length > 0 ? filtered : nodes;
  }, [nodes, selfPeerId]);

  // Lock the outer active node at modal open time so background disconnects never redirect creation to local/another node.
  const [lockedActiveNodeId] = useState<string>(() => activeNodeId ?? selfPeerId);
  const effectiveHostNodeId = normalizePeerId(
    defaultNodeId ?? defaultProjectNodeId ?? lockedActiveNodeId,
    selfPeerId,
  );

  const isHostNodeOffline = useMemo(() => {
    if (isLocalNode(effectiveHostNodeId, selfPeerId)) return false;
    const matched = nodes.find((node) => normalizePeerId(node.id, selfPeerId) === effectiveHostNodeId);
    if (matched) {
      return !matched.isLocal && matched.status !== 'online';
    }
    return typeof contextIsNodeOffline === 'function' ? contextIsNodeOffline(effectiveHostNodeId) : false;
  }, [contextIsNodeOffline, effectiveHostNodeId, nodes, selfPeerId]);

  const [name, setName] = useState('');
  const [avatarPokemonId, setAvatarPokemonId] = useState<number | null>(null);
  const [starterPickerOpen, setStarterPickerOpen] = useState(false);
  const [role, setRole] = useState<string>(() => {
    const explicit = defaultRole?.trim();
    if (explicit) return explicit;
    return '工程全栈';
  });
  const [provider, setProvider] = useState<SupportedAgentProvider>('agy');
  const providerRef = useRef<SupportedAgentProvider>(provider);
  providerRef.current = provider;
  const [model, setModel] = useState<string>('');
  const [reasoningEffort, setReasoningEffort] = useState<string>('');
  const [providerProbeMap, setProviderProbeMap] = useState<
    Partial<Record<SupportedAgentProvider, AgentProviderProbeWithModels>> | null
  >(null);
  const [remoteTemplatesState, setRemoteTemplatesState] = useState<{
    nodeId: string;
    globalTemplate: AgentTemplateRecord | null;
    roleTemplates: AgentTemplateRecord[];
  } | null>(null);
  const providerProbeSeqRef = useRef(0);
  const templatesProbeSeqRef = useRef(0);
  const [selectedProjects, setSelectedProjects] = useState<Record<string, SelectedProjectEntry>>(() => {
    if (!defaultProjectId) return {};
    const projectNodeId = normalizePeerId(defaultProjectNodeId ?? activeNodeId ?? selfPeerId, selfPeerId);
    const key = `${projectNodeId}:${defaultProjectId}`;
    return {
      [key]: {
        projectId: defaultProjectId,
        projectNodeId,
        memberRole: 'member',
      },
    };
  });
  const [extraInstructions, setExtraInstructions] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!open || starterPickerOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape'
        || event.defaultPrevented
        || event.isComposing
        || submitting
        || Boolean(document.querySelector('[data-escape-layer="friday-select"]'))
      ) {
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, open, starterPickerOpen, submitting]);

  const effectiveHostNodeLabel = useMemo(() => {
    const matched = nodes.find((node) => normalizePeerId(node.id, selfPeerId) === effectiveHostNodeId);
    return matched?.displayName?.trim() || (isLocalNode(effectiveHostNodeId, selfPeerId) ? '本机' : effectiveHostNodeId);
  }, [effectiveHostNodeId, nodes, selfPeerId]);

  const roleTemplates = useMemo(() => {
    if (
      isRemoteNode(effectiveHostNodeId, selfPeerId)
      && remoteTemplatesState !== null
      && remoteTemplatesState.nodeId === effectiveHostNodeId
    ) {
      return remoteTemplatesState.roleTemplates;
    }
    return agentsCtx?.roleTemplates ?? [];
  }, [agentsCtx?.roleTemplates, effectiveHostNodeId, remoteTemplatesState, selfPeerId]);

  const globalTemplate = useMemo(() => {
    if (
      isRemoteNode(effectiveHostNodeId, selfPeerId)
      && remoteTemplatesState !== null
      && remoteTemplatesState.nodeId === effectiveHostNodeId
    ) {
      return remoteTemplatesState.globalTemplate;
    }
    return agentsCtx?.globalTemplate ?? null;
  }, [agentsCtx?.globalTemplate, effectiveHostNodeId, remoteTemplatesState, selfPeerId]);

  const availableRoleOptions = useMemo(() => {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (value?: string | null) => {
      const trimmed = value?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      ordered.push(trimmed);
    };

    if (roleTemplates.length > 0) {
      for (const tpl of roleTemplates) {
        add(tpl.roleName);
      }
    } else {
      for (const fallback of FALLBACK_DB_ROLES) {
        add(fallback);
      }
    }
    add(defaultRole);
    return ordered;
  }, [defaultRole, roleTemplates]);

  const effectiveRole = availableRoleOptions.includes(role) ? role : (availableRoleOptions[0] || '工程全栈');

  const roleSelectOptions = useMemo<readonly FridaySelectOption[]>(
    () => availableRoleOptions.map((optionRole) => ({ value: optionRole, label: optionRole })),
    [availableRoleOptions],
  );

  const matchedRoleTemplate = useMemo(() => {
    const trimmed = effectiveRole.trim();
    if (!trimmed) return null;
    return roleTemplates.find((tpl) => tpl.roleName.trim() === trimmed) ?? null;
  }, [effectiveRole, roleTemplates]);

  const selectedStarterSpec = useMemo(
    () => getPokemonAvatarById(avatarPokemonId),
    [avatarPokemonId],
  );

  const assembledPreview = useMemo(
    () =>
      buildAgentsMdPreview({
        name,
        role: effectiveRole,
        globalContent: globalTemplate?.content ?? '',
        roleContent: matchedRoleTemplate?.content ?? '',
        extraInstructions,
      }),
    [effectiveRole, extraInstructions, globalTemplate?.content, matchedRoleTemplate?.content, name],
  );

  useEffect(() => {
    if (!open || isHostNodeOffline) return;
    const seq = ++providerProbeSeqRef.current;
    let cancelled = false;
    setProviderProbeMap(null);
    setModel('');
    setReasoningEffort('');

    const targetNode = normalizePeerId(effectiveHostNodeId, selfPeerId);
    void (async () => {
      try {
        const response = await api.providers.available?.(
          isLocalNode(targetNode, selfPeerId) ? undefined : targetNode,
        );
        if (cancelled || providerProbeSeqRef.current !== seq || !response?.ok) {
          return;
        }
        const payload = await response.json().catch(() => null);
        if (cancelled || providerProbeSeqRef.current !== seq || !payload) {
          return;
        }
        const { probes, defaultProvider } = normalizeProviderProbeList(payload);
        if (probes.length === 0) {
          return;
        }
        const nextMap: Partial<Record<SupportedAgentProvider, AgentProviderProbeWithModels>> = {};
        for (const entry of probes) {
          nextMap[entry.provider] = entry;
        }
        setProviderProbeMap(nextMap);

        const isSelectable = (id: SupportedAgentProvider): boolean => {
          const probe = nextMap[id];
          return Boolean(probe && probe.installed && probe.supportsManagedAgent);
        };

        const preferredFallback =
          (defaultProvider && isSelectable(defaultProvider) ? defaultProvider : null)
          ?? probes.find((entry) => entry.installed && entry.supportsManagedAgent)?.provider
          ?? defaultProvider;

        if (preferredFallback && !isSelectable(providerRef.current)) {
          setProvider(preferredFallback);
          setModel('');
          setReasoningEffort('');
        }
      } catch {
        // Offline or unreachable nodes may fail /api/providers/available: degrade gracefully.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [effectiveHostNodeId, isHostNodeOffline, open, selfPeerId]);

  // Fetch templates for the selected remote host node so role options & AGENTS.md preview match that node.
  useEffect(() => {
    if (!open || isHostNodeOffline) return;
    const targetNode = normalizePeerId(effectiveHostNodeId, selfPeerId);
    if (!isRemoteNode(targetNode, selfPeerId)) return;
    const seq = ++templatesProbeSeqRef.current;
    let cancelled = false;

    void fetchAgentTemplates(targetNode)
      .then((data) => {
        if (cancelled || templatesProbeSeqRef.current !== seq) return;
        const sortedRoles = [...data.roleTemplates].sort((a, b) => {
          if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
          return a.roleName.localeCompare(b.roleName, 'zh-CN');
        });
        setRemoteTemplatesState({
          nodeId: targetNode,
          globalTemplate: data.globalTemplate ?? null,
          roleTemplates: sortedRoles,
        });
      })
      .catch(() => {
        // Degrade gracefully to local context templates if remote node templates are unreachable.
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveHostNodeId, isHostNodeOffline, open, selfPeerId]);

  const activeProjects = useMemo(() => {
    const items: Array<{
      key: string;
      projectId: string;
      projectNodeId: string;
      title: string;
      platformBadge: string | null;
      isRemote: boolean;
    }> = [];
    const seen = new Set<string>();
    const pushNodeTasks = (
      nodeId: string,
      nodeTasks: readonly { id: string; parentId?: string | null; status?: string; title: string }[],
      platform?: string,
    ) => {
      const normNode = normalizePeerId(nodeId, selfPeerId);
      const remote = isRemoteNode(normNode, selfPeerId);
      const badge = onlineNodes.length > 1 ? formatPlatformBadge(platform, remote) : null;
      for (const task of nodeTasks) {
        if (task.id === '_friday' || task.parentId || task.status === 'archived') continue;
        const key = `${normNode}:${task.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          key,
          projectId: task.id,
          projectNodeId: normNode,
          title: task.title,
          platformBadge: badge,
          isRemote: remote,
        });
      }
    };

    const normActive = normalizePeerId(activeNodeId, selfPeerId);
    const orderedOnlineNodes = [...onlineNodes].sort((a, b) => {
      const aLocal = a.isLocal || isLocalNode(a.id, selfPeerId);
      const bLocal = b.isLocal || isLocalNode(b.id, selfPeerId);
      if (aLocal !== bLocal) return aLocal ? -1 : 1;
      return (a.displayName || a.id).localeCompare(b.displayName || b.id, 'zh-CN');
    });

    for (const node of orderedOnlineNodes) {
      const nid = normalizePeerId(node.id, selfPeerId);
      const snap = snapshotsByNode?.[nid] ?? getNodeSnapshot?.(nid);
      if (snap && Array.isArray(snap.tasks) && snap.tasks.length > 0) {
        pushNodeTasks(nid, snap.tasks, node.platform);
      } else if (nid === normActive && Array.isArray(tasks) && tasks.length > 0) {
        pushNodeTasks(nid, tasks, node.platform);
      }
    }

    if (items.length === 0 && Array.isArray(tasks) && tasks.length > 0) {
      const activeInfo = onlineNodes.find((n) => normalizePeerId(n.id, selfPeerId) === normActive);
      pushNodeTasks(normActive, tasks, activeInfo?.platform);
    }

    return items;
  }, [activeNodeId, getNodeSnapshot, onlineNodes, selfPeerId, snapshotsByNode, tasks]);

  const hasNoAvailableProviders = useMemo(() => {
    if (!providerProbeMap) return false;
    return !PROVIDER_OPTIONS.some((opt) => {
      const probe = providerProbeMap[opt.id];
      return Boolean(probe && probe.installed && probe.supportsManagedAgent);
    });
  }, [providerProbeMap]);

  const currentProviderModels = useMemo(
    () => providerProbeMap?.[provider]?.models ?? [],
    [provider, providerProbeMap],
  );

  const selectedModelOption = useMemo(
    () => (model ? currentProviderModels.find((entry) => entry.id === model) ?? null : null),
    [currentProviderModels, model],
  );

  const currentSupportedEfforts = useMemo(
    () => selectedModelOption?.supportedReasoningEfforts ?? [],
    [selectedModelOption],
  );

  const modelSelectOptions = useMemo<readonly FridaySelectOption[]>(
    () => [
      { value: '', label: '默认（跟随引擎）' },
      ...currentProviderModels.map((entry) => ({
        value: entry.id,
        label: entry.label && entry.label !== entry.id ? `${entry.label} (${entry.id})` : entry.id,
      })),
    ],
    [currentProviderModels],
  );

  const reasoningEffortSelectOptions = useMemo<readonly FridaySelectOption[]>(() => {
    const defaultLabel = selectedModelOption?.defaultReasoningEffort
      ? `默认（${formatReasoningEffortLabel(selectedModelOption.defaultReasoningEffort)}）`
      : '默认（跟随模型）';
    return [
      { value: '', label: defaultLabel },
      ...currentSupportedEfforts.map((effort) => ({
        value: effort,
        label: formatReasoningEffortLabel(effort),
      })),
    ];
  }, [currentSupportedEfforts, selectedModelOption]);

  const handleSelectProvider = (nextProvider: SupportedAgentProvider) => {
    if (nextProvider === provider) return;
    setProvider(nextProvider);
    setModel('');
    setReasoningEffort('');
  };

  const handleSelectModel = (nextModel: string) => {
    setModel(nextModel);
    if (!nextModel) {
      setReasoningEffort('');
      return;
    }
    const nextOption = currentProviderModels.find((entry) => entry.id === nextModel);
    const nextEfforts = nextOption?.supportedReasoningEfforts ?? [];
    if (!nextEfforts.includes(reasoningEffort)) {
      setReasoningEffort('');
    }
  };

  if (!open) return null;

  const toggleProjectBinding = (projectId: string, projectNodeId: string) => {
    const normalizedProjNode = normalizePeerId(projectNodeId, selfPeerId);
    const key = `${normalizedProjNode}:${projectId}`;
    setSelectedProjects((prev) => {
      if (prev[key]) {
        const next = { ...prev };
        delete next[key];
        return next;
      }
      return {
        ...prev,
        [key]: {
          projectId,
          projectNodeId: normalizedProjNode,
          memberRole: 'member',
        },
      };
    });
  };

  const toggleProjectPmRole = (projectKey: string) => {
    setSelectedProjects((prev) => {
      const current = prev[projectKey];
      if (!current) return prev;
      return {
        ...prev,
        [projectKey]: {
          ...current,
          memberRole: current.memberRole === 'pm' ? 'member' : 'pm',
        },
      };
    });
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    const trimmedRole = effectiveRole.trim() || '工程全栈';
    if (avatarPokemonId === null) {
      setErrorMessage('请先选择初始伙伴精灵');
      return;
    }
    if (!trimmedName) {
      setErrorMessage('请填写人员姓名');
      return;
    }
    if (isHostNodeOffline) {
      setErrorMessage(`目标节点「${effectiveHostNodeLabel}」当前离线，无法新建人员`);
      return;
    }
    if (!agentsCtx) {
      setErrorMessage('团队上下文未就绪');
      return;
    }

    setSubmitting(true);
    setErrorMessage(null);
    try {
      const initialProjects = Object.values(selectedProjects);
      const trimmedExtra = extraInstructions.trim();
      const effectiveModel =
        model && currentProviderModels.some((entry) => entry.id === model) ? model : '';
      const effectiveReasoningEffort =
        effectiveModel && reasoningEffort && currentSupportedEfforts.includes(reasoningEffort)
          ? reasoningEffort
          : '';
      const created = await agentsCtx.createAgent(
        {
          name: trimmedName,
          role: trimmedRole,
          provider,
          ...(effectiveModel ? { model: effectiveModel } : {}),
          ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
          avatarPokemonId,
          ...(initialProjects.length > 0 ? { initialProjects } : {}),
          ...(trimmedExtra ? { extraInstructions: trimmedExtra } : {}),
        },
        effectiveHostNodeId,
      );
      onCreated?.(created);
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : '新建人员失败，请重试');
    } finally {
      setSubmitting(false);
    }
  };

  const modalContent = (
    <>
      <div
        data-escape-layer
        data-friday-scrim="true"
        data-testid="agent-create-modal"
        role="dialog"
        aria-modal="true"
        aria-label="新建人员"
        className="fixed inset-0 z-[9900] flex items-center justify-center bg-[var(--surface-scrim)] p-4 backdrop-blur-[1px]"
        onClick={onClose}
      >
      <div
        className="friday-gba-modal friday-gba-step-enter flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden border border-[var(--surface-hairline)] border-t-[3px] border-t-primary bg-[var(--surface-sidebar)] shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-[var(--surface-hairline)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">新建人员</h2>
            {nodes.length > 1 && (
              <span
                data-testid="agent-create-host-node-badge"
                className="truncate rounded-sm bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground"
              >
                {effectiveHostNodeLabel}
              </span>
            )}
          </div>
          <button
            type="button"
            aria-label="关闭新建人员弹窗"
            onClick={onClose}
            className="p-1 text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
            {isHostNodeOffline && (
              <div
                role="alert"
                data-testid="agent-create-node-offline-banner"
                className="rounded-sm bg-[var(--gba-warm)] px-3 py-2 text-xs text-[var(--gba-gold-text)]"
              >
                目标节点「{effectiveHostNodeLabel}」当前离线，无法新建人员，请待节点恢复在线后重试。
              </div>
            )}

            {/* Mandatory Starter Pokémon Partner */}
            <div data-testid="agent-create-starter-section" className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="text-xs font-medium text-foreground">
                  选择初始伙伴精灵 <span className="text-destructive">*</span>
                </span>
              </div>
              <button
                type="button"
                data-testid={selectedStarterSpec ? 'agent-create-pick-starter' : 'agent-create-starter-placeholder'}
                onClick={() => setStarterPickerOpen(true)}
                className={`friday-gba-card flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors ${
                  selectedStarterSpec
                    ? 'bg-primary/10 hover:bg-primary/15'
                    : 'bg-[var(--surface-bubble)] hover:bg-[var(--surface-hover)]'
                }`}
              >
                <div className="flex min-w-0 items-center gap-3">
                  {selectedStarterSpec ? (
                    <PokemonAvatar
                      spec={selectedStarterSpec}
                      label={selectedStarterSpec.name}
                      size="xl"
                      boxClassName="h-12 w-12"
                    />
                  ) : (
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center bg-[var(--surface-active)] text-muted-foreground/75">
                      <PixelDinoMark className="h-6 w-6 opacity-75" />
                    </span>
                  )}

                  {selectedStarterSpec && (
                    <div className="flex min-w-0 items-center gap-1.5">
                      <span
                        data-testid="agent-create-starter-name"
                        className="truncate text-xs font-semibold text-foreground"
                      >
                        {selectedStarterSpec.name}
                      </span>
                      <span className="font-pixel shrink-0 bg-[var(--surface-active)] px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        NO.{String(selectedStarterSpec.id).padStart(4, '0')}
                      </span>
                    </div>
                  )}
                </div>

                <span
                  data-testid={selectedStarterSpec ? undefined : 'agent-create-pick-starter'}
                  className={`inline-flex h-7 shrink-0 items-center px-3 text-xs font-medium ${
                    selectedStarterSpec
                      ? 'bg-[var(--surface-sidebar)] text-foreground'
                      : 'bg-primary/15 text-primary'
                  }`}
                >
                  {selectedStarterSpec ? '重选伙伴' : '挑选伙伴'}
                </span>
              </button>
            </div>

            {/* Name */}
            <div className="space-y-1.5">
              <label htmlFor="agent-create-name" className="block text-xs font-medium text-foreground">
                姓名 <span className="text-destructive">*</span>
              </label>
              <input
                id="agent-create-name"
                data-testid="agent-create-name-input"
                type="text"
                autoFocus
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="输入姓名"
                className="friday-gba-input h-8 w-full border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-3 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
              />
            </div>

            {/* Role: select strictly from database-backed roles */}
            <div className="space-y-1.5">
              <label htmlFor="agent-create-role" className="block text-xs font-medium text-foreground">
                职能
              </label>

              <FridaySelect
                id="agent-create-role"
                ariaLabel="选择职能"
                data-testid="agent-create-role-select"
                size="md"
                value={effectiveRole}
                options={roleSelectOptions}
                onChange={setRole}
                className="w-full"
              />
            </div>

            {/* 6-Engine CLI Provider Selector (inherits outer host node) */}
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">底层引擎</span>
              <div className="grid grid-cols-3 gap-1.5" data-testid="agent-create-provider-grid">
                  {PROVIDER_OPTIONS.map((opt) => {
                    const selected = provider === opt.id;
                    const probe = providerProbeMap?.[opt.id];
                    const uninstalled = probe !== undefined && !probe.installed;
                    const unsupported = probe !== undefined && probe.installed && !probe.supportsManagedAgent;
                    const unavailable = uninstalled || unsupported;
                    const statusLabel = unsupported ? '暂不支持' : '未安装';
                    const tooltip = unavailable
                      ? (probe?.diagnostics || `${opt.label} 在当前节点${statusLabel}`)
                      : probe?.version
                        ? `${opt.label} (${probe.version})`
                        : opt.label;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`agent-create-provider-${opt.id}`}
                        aria-pressed={selected}
                        disabled={unavailable}
                        title={tooltip}
                        onClick={() => {
                          if (!unavailable) handleSelectProvider(opt.id);
                        }}
                        className={`flex min-h-9 flex-col items-center justify-center gap-0.5 rounded-lg px-2 py-1.5 text-[11px] font-medium transition-colors ${
                          unavailable
                            ? 'cursor-not-allowed bg-[var(--surface-bubble)] text-muted-foreground/50 opacity-55'
                            : selected
                              ? 'bg-primary/15 text-foreground ring-1 ring-primary/50'
                              : 'bg-[var(--surface-bubble)] text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                        }`}
                      >
                        <span className="flex max-w-full items-center justify-center gap-1">
                          <LLMProviderLogo provider={opt.id} className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{opt.compactLabel}</span>
                        </span>
                        {unavailable && (
                          <span
                            data-testid={`agent-create-provider-uninstalled-${opt.id}`}
                            className="text-[9px] leading-none text-muted-foreground/80"
                          >
                            {statusLabel}
                          </span>
                        )}
                      </button>
                    );
                  })}
              </div>
              {hasNoAvailableProviders && (
                <p
                  role="alert"
                  data-testid="agent-create-no-providers"
                  className="rounded-xl bg-[var(--gba-warm)] px-3 py-2 text-[11px] text-[var(--gba-gold-text)]"
                >
                  当前节点暂未检测到已安装的可用 CLI 引擎，请先安装对应工具或在外层切换其他在线节点。
                </p>
              )}

              {!isHostNodeOffline && currentProviderModels.length > 0 && (
                <div
                  data-testid="agent-create-model-section"
                  className="grid grid-cols-1 gap-2.5 pt-1 sm:grid-cols-2"
                >
                  <div className="space-y-1">
                    <span className="block text-xs font-medium text-foreground">模型</span>
                    <FridaySelect
                      ariaLabel="选择模型"
                      data-testid="agent-create-model-select"
                      size="md"
                      value={selectedModelOption ? model : ''}
                      options={modelSelectOptions}
                      onChange={handleSelectModel}
                      className="w-full"
                    />
                  </div>
                  {selectedModelOption && currentSupportedEfforts.length > 0 && (
                    <div className="space-y-1">
                      <span className="block text-xs font-medium text-foreground">推理强度</span>
                      <FridaySelect
                        ariaLabel="选择推理强度"
                        data-testid="agent-create-reasoning-select"
                        size="md"
                        value={currentSupportedEfforts.includes(reasoningEffort) ? reasoningEffort : ''}
                        options={reasoningEffortSelectOptions}
                        onChange={setReasoningEffort}
                        className="w-full"
                      />
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Optional initial project bindings (visible immediately when pre-bound via defaultProjectId) */}
            {activeProjects.length > 0 && defaultProjectId && (
              <div className="space-y-1.5">
                <span className="block text-xs font-medium text-foreground">
                  绑定初始项目
                </span>
                <div className="max-h-28 space-y-1 overflow-y-auto rounded-xl bg-[var(--surface-bubble)] p-2">
                  {activeProjects.map((project) => {
                    const binding = selectedProjects[project.key];
                    const isChecked = Boolean(binding);
                    return (
                      <div
                        key={project.key}
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 transition-colors hover:bg-[var(--surface-hover)]"
                      >
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-foreground">
                          <input
                            type="checkbox"
                            data-testid={`agent-create-project-${project.projectId}`}
                            data-project-node-id={project.projectNodeId}
                            checked={isChecked}
                            onChange={() => toggleProjectBinding(project.projectId, project.projectNodeId)}
                            className="h-3.5 w-3.5 rounded accent-primary"
                          />
                          <span className="truncate">{project.title}</span>
                          {project.platformBadge && (
                            <span
                              className={`shrink-0 rounded-md px-1.5 py-0.5 text-[9px] font-medium leading-none ${
                                project.isRemote
                                  ? 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                                  : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                              }`}
                            >
                              {project.platformBadge}
                            </span>
                          )}
                        </label>
                        {isChecked && (
                          <button
                            type="button"
                            onClick={() => toggleProjectPmRole(project.key)}
                            className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                              binding.memberRole === 'pm'
                                ? 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                                : 'bg-[var(--surface-active)] text-muted-foreground hover:text-foreground'
                            }`}
                          >
                            {binding.memberRole === 'pm' ? 'PM' : '成员'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Low-frequency options collapsed by default: extra instructions & optional project bindings */}
            <div className="rounded-xl bg-[var(--surface-bubble)]">
              <button
                type="button"
                data-testid="agent-create-advanced-toggle"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
              >
                <span className="inline-flex items-center gap-1.5">
                  {advancedOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                  )}
                  <span>更多选项</span>
                </span>
                <span className="text-[10px] font-normal text-muted-foreground">
                  {!defaultProjectId && activeProjects.length > 0 ? '绑定项目 · 个人补充说明' : '个人补充说明'}
                </span>
              </button>

              {advancedOpen && (
                <div className="space-y-3 border-t border-[var(--surface-hairline)] p-3">
                  {activeProjects.length > 0 && !defaultProjectId && (
                    <div className="space-y-1.5">
                      <span className="block text-xs font-medium text-foreground">
                        绑定初始项目
                      </span>
                      <div className="max-h-28 space-y-1 overflow-y-auto rounded-lg bg-[var(--surface-sidebar)] p-1.5">
                        {activeProjects.map((project) => {
                          const binding = selectedProjects[project.key];
                          const isChecked = Boolean(binding);
                          return (
                            <div
                              key={project.key}
                              className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-[var(--surface-hover)]"
                            >
                              <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-xs text-foreground">
                                <input
                                  type="checkbox"
                                  data-testid={`agent-create-project-${project.projectId}`}
                                  data-project-node-id={project.projectNodeId}
                                  checked={isChecked}
                                  onChange={() => toggleProjectBinding(project.projectId, project.projectNodeId)}
                                  className="h-3.5 w-3.5 rounded accent-primary"
                                />
                                <span className="truncate">{project.title}</span>
                                {project.platformBadge && (
                                  <span
                                    className={`shrink-0 rounded-md px-1.5 py-0.5 text-[9px] font-medium leading-none ${
                                      project.isRemote
                                        ? 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                                        : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                                    }`}
                                  >
                                    {project.platformBadge}
                                  </span>
                                )}
                              </label>
                              {isChecked && (
                                <button
                                  type="button"
                                  onClick={() => toggleProjectPmRole(project.key)}
                                  className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium transition-colors ${
                                    binding.memberRole === 'pm'
                                      ? 'bg-[var(--gba-warm)] text-[var(--gba-gold-text)]'
                                      : 'bg-[var(--surface-active)] text-muted-foreground hover:text-foreground'
                                  }`}
                                >
                                  {binding.memberRole === 'pm' ? 'PM' : '成员'}
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Personal extra instructions */}
                  <div className="space-y-1.5">
                    <label htmlFor="agent-create-agents-md" className="block text-xs font-medium text-foreground">
                      个人补充说明
                    </label>
                    <textarea
                      id="agent-create-agents-md"
                      data-testid="agent-create-agents-md-input"
                      rows={3}
                      value={extraInstructions}
                      onChange={(event) => setExtraInstructions(event.target.value)}
                      placeholder="补充职责或偏好…"
                      className="friday-gba-input w-full resize-none border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] p-2.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:border-primary focus:outline-none"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Collapsible live AGENTS.md preview */}
            <div className="friday-gba-card bg-[var(--surface-bubble)]">
              <button
                type="button"
                data-testid="agent-create-preview-toggle"
                aria-expanded={previewExpanded}
                onClick={() => setPreviewExpanded((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-foreground transition-colors hover:bg-[var(--surface-hover)]"
              >
                <span className="inline-flex items-center gap-1.5">
                  {previewExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                  )}
                  <span>预览 AGENTS.md</span>
                </span>
              </button>
              {previewExpanded && (
                <pre
                  data-testid="agent-create-preview-content"
                  className="max-h-44 overflow-auto whitespace-pre-wrap break-words border-t border-[var(--surface-hairline)] p-3 font-mono text-[11px] leading-relaxed text-foreground/90"
                >
                  {assembledPreview}
                </pre>
              )}
            </div>

            {errorMessage && (
              <p data-testid="agent-create-error" className="text-xs text-destructive">
                {errorMessage}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--surface-hairline)] px-5 py-3.5">
            <button
              type="button"
              onClick={onClose}
              className="friday-gba-btn-secondary h-8 px-3.5 text-xs font-medium"
            >
              取消
            </button>
            <button
              type="submit"
              data-testid="agent-create-submit"
              disabled={submitting || avatarPokemonId === null || hasNoAvailableProviders || isHostNodeOffline}
              title={
                isHostNodeOffline
                  ? `目标节点「${effectiveHostNodeLabel}」当前离线，无法新建人员`
                  : hasNoAvailableProviders
                    ? '当前节点暂无已安装的可用 CLI 引擎'
                    : avatarPokemonId === null
                      ? '请先选择初始伙伴精灵'
                      : undefined
              }
              className="friday-gba-btn-primary inline-flex h-8 items-center gap-1.5 px-4 text-xs font-medium disabled:cursor-not-allowed disabled:opacity-45"
            >
              {submitting && <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />}
              <span>创建人员</span>
            </button>
          </div>
        </form>
      </div>
    </div>

      {starterPickerOpen && (
        <PokemonAvatarPickerModal
          open
          title="挑选伙伴精灵"
          mode="pokemon-only"
          hideRandom
          currentPokemonId={avatarPokemonId}
          onSelectPokemon={(pokemonId) => {
            setAvatarPokemonId(pokemonId);
            setStarterPickerOpen(false);
            setErrorMessage((prev) => (prev === '请先选择初始伙伴精灵' ? null : prev));
          }}
          onClose={() => setStarterPickerOpen(false)}
        />
      )}
    </>
  );

  return typeof document !== 'undefined' ? createPortal(modalContent, document.body) : modalContent;
}
