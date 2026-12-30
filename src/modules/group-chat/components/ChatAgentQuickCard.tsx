import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, MessageSquare, Terminal } from 'lucide-react';

import { hasPokemonShinyForm } from '@shared/pokemonMega';
import type {
  AgentRecord,
  SwitchAgentProviderResult,
} from '@/modules/agents';
import {
  lookupAuthoritativeAgentMeta,
  lookupAuthoritativeAvatarPokemonId,
  type AgentAvatarIndex,
} from '@/modules/group-chat/agentAvatarIndex';
import { dispatchOpenWorkbenchDetail } from '@/modules/group-chat/ChatContextActionModals';
import { AgentNeedsYouBadge } from '@/modules/group-chat/components/AgentNeedsYouBadge';
import {
  findMatchingAgentRecord,
  usePublishedAgentsSnapshot,
} from '@/modules/group-chat/chatContextMenuHelpers';
import { useGroupChatOptional } from '@/modules/group-chat/context/GroupChatContext';
import {
  getPokemonAvatarById,
  getPokemonAvatarForTask,
} from '@/modules/group-chat/pokemonAvatars';
import {
  captureComposerFocusSnapshot,
  restoreComposerFocusSnapshot,
  type ComposerFocusSnapshot,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import { useNodes } from '@/modules/nodes';
import { api } from '@/shared/api';
import { useBusySessionIdSetOptional } from '@/shared/context/SessionProtectionContext';
import {
  getMegaVariantKey,
  resolveActiveAgentDisplayAvatarId,
  resolveActiveAgentMegaForm,
  useMegaVariantMap,
  useShinyVariantMap,
} from '@/shared/megaVariantStore';
import {
  COORDINATOR_TASK_ID,
  isRemoteNode,
  normalizePeerId,
  toSupportedProvider,
} from '@/shared/nodeRouting';
import {
  aggregateNeedsYouItems,
  getNeedsYouItemsForAgent,
  useNeedsYouQuotaSnapshot,
} from '@/shared/needsYouAggregation';
import {
  fetchAndCacheNodeProviderProbes,
  getNodeProviderProbes,
  useProviderProbesVersion,
} from '@/shared/providerProbesStore';
import type {
  GroupMemberNodeStatus,
  GroupMemberRecord,
} from '@/shared/types';
import { PixelBusyMatrix, PixelCloseIcon } from '@/shared/ui';

const LazyAgentRuntimeControlCard = lazy(() =>
  import('@/modules/agents').then((m) => ({ default: m.AgentRuntimeControlCard })),
);

const DIALOG_FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"]):not([disabled])',
].join(', ');

function getDialogFocusableElements(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
    }
    return true;
  });
}

export type ChatAgentQuickCardTarget = {
  agentId?: string | null;
  nodeId: string;
  taskId?: string | null;
  sessionId?: string | null;
  provider?: string | null;
  displayName?: string | null;
  role?: string | null;
  avatarPokemonId?: number | null;
  isOwner?: boolean;
  /** Optional pre-captured composer focus + caret snapshot from the click trigger before mount. */
  returnComposerFocus?: ComposerFocusSnapshot | null;
  onOpenTerminal?: () => void;
  onStartDm?: () => void;
};

export type ChatAgentQuickCardProps = {
  target: ChatAgentQuickCardTarget | null;
  activeChannelId: string;
  /** True when currently viewing the 1v1 DM with this exact member (hides self-colliding 单聊 button). */
  isCurrentDirectDmTarget?: boolean;
  members?: readonly GroupMemberRecord[];
  nodes?: readonly GroupMemberNodeStatus[];
  agentAvatarIndex?: AgentAvatarIndex | null;
  onClose: () => void;
  onStartDm?: () => void;
  onOpenTerminal?: () => void;
  onOpenFullProfile?: (detail: { agentId: string; nodeId: string }) => void;
};

/**
 * Lightweight in-chat agent popover card (v3.5.20 Plan A):
 * - Keeps the left Activity Rail locked on "消息" without navigating away from chat.
 * - Directly mounts `<AgentRuntimeControlCard />` using standard props so engine/session switching
 *   stays unified with the full workbench profile.
 * - Dismissing via backdrop click, `✕`, or `Esc` returns in-place with chat scroll, draft, and caret untouched.
 */
export function ChatAgentQuickCard({
  target,
  activeChannelId,
  isCurrentDirectDmTarget = false,
  members = [],
  nodes: chatNodes = [],
  agentAvatarIndex = null,
  onClose,
  onStartDm,
  onOpenTerminal,
  onOpenFullProfile,
}: ChatAgentQuickCardProps) {
  const groupChatCtx = useGroupChatOptional();
  const publishedAgents = usePublishedAgentsSnapshot();
  const busySessionIds = useBusySessionIdSetOptional();
  const {
    nodes: workbenchNodes,
    selfPeerId,
    activeNodeId,
    isNodeOffline: contextIsNodeOffline,
  } = useNodes();

  const [localAgentOverride, setLocalAgentOverride] = useState<Partial<AgentRecord> | null>(null);
  const [updatingRuntime, setUpdatingRuntime] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const targetIdentityKey = target
    ? `${normalizePeerId(target.nodeId, selfPeerId)}:${target.agentId ?? ''}:${target.taskId ?? ''}:${target.sessionId ?? ''}`
    : null;

  const [initialComposerSnapshot] = useState<ComposerFocusSnapshot | null>(() =>
    target
      ? (target.returnComposerFocus !== undefined
          ? target.returnComposerFocus
          : captureComposerFocusSnapshot(activeChannelId))
      : null,
  );
  const composerReturnSnapshotRef = useRef<ComposerFocusSnapshot | null>(initialComposerSnapshot);
  const prevTargetKeyRef = useRef<string | null>(targetIdentityKey);
  const mouseDownInsideCardRef = useRef(false);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setLocalAgentOverride(null);
    setRuntimeError(null);
    setUpdatingRuntime(false);
  }, [targetIdentityKey]);

  // Capture composer focus/selection synchronously before moving focus into the dialog shell,
  // so keys pressed while the card is open stay inside the modal and dismissing restores exact caret.
  useLayoutEffect(() => {
    if (!target) {
      composerReturnSnapshotRef.current = null;
      prevTargetKeyRef.current = null;
      return undefined;
    }
    if (prevTargetKeyRef.current !== targetIdentityKey) {
      prevTargetKeyRef.current = targetIdentityKey;
      if (target.returnComposerFocus !== undefined) {
        composerReturnSnapshotRef.current = target.returnComposerFocus;
      } else if (!composerReturnSnapshotRef.current) {
        composerReturnSnapshotRef.current = captureComposerFocusSnapshot(activeChannelId);
      }
    }
    const dialogEl = cardRef.current;
    if (dialogEl && typeof document !== 'undefined' && !dialogEl.contains(document.activeElement)) {
      dialogEl.focus({ preventScroll: true });
    }
    return undefined;
  }, [activeChannelId, target, targetIdentityKey]);

  const handleCloseWithoutComposerRestore = useCallback(() => {
    composerReturnSnapshotRef.current = null;
    onClose();
  }, [onClose]);

  const handleDismiss = useCallback(() => {
    const snapshot = composerReturnSnapshotRef.current;
    composerReturnSnapshotRef.current = null;
    if (snapshot) {
      restoreComposerFocusSnapshot(snapshot);
    }
    onClose();
    if (snapshot) {
      queueMicrotask(() => {
        restoreComposerFocusSnapshot(snapshot);
      });
    }
  }, [onClose]);

  // Dismiss on Escape and trap Tab/Shift+Tab inside the modal dialog while preserving priority
  // for inner popovers (`FridaySelect` engine/model dropdowns and history search panel).
  useEffect(() => {
    if (!target) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (
        document.querySelector(
          '[data-escape-layer="friday-select"], [data-escape-layer="agent-needs-you-popover"]',
        )
      ) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        handleDismiss();
        return;
      }

      if (event.key === 'Tab') {
        const dialogEl = cardRef.current;
        if (!dialogEl) return;
        const focusables = getDialogFocusableElements(dialogEl);
        if (focusables.length === 0) {
          event.preventDefault();
          dialogEl.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

        if (event.shiftKey) {
          if (!active || active === dialogEl || active === first || !dialogEl.contains(active)) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else if (!active || active === dialogEl || active === last || !dialogEl.contains(active)) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleDismiss, target]);

  const nodeId = target ? normalizePeerId(target.nodeId, selfPeerId) : selfPeerId;

  const agentNodeOffline = useMemo(() => {
    if (!target) return false;
    if (typeof contextIsNodeOffline === 'function' && contextIsNodeOffline(nodeId)) {
      return true;
    }
    const wbNode = workbenchNodes.find((n) => normalizePeerId(n.id, selfPeerId) === nodeId);
    if (wbNode && !wbNode.isLocal && wbNode.status !== 'online') return true;
    const chatNode = chatNodes.find((n) => normalizePeerId(n.nodeId, selfPeerId) === nodeId);
    if (chatNode && !chatNode.isLocal && chatNode.reachable === false) return true;
    return false;
  }, [chatNodes, contextIsNodeOffline, nodeId, selfPeerId, target, workbenchNodes]);

  const effectiveAgentAvatarIndex = agentAvatarIndex ?? groupChatCtx?.agentAvatarIndex ?? null;

  const matchedAuthoritativeMeta = useMemo(() => {
    if (!target) return null;
    return lookupAuthoritativeAgentMeta(
      {
        nodeId,
        agentId: target.agentId,
        taskId: target.isOwner ? COORDINATOR_TASK_ID : target.taskId,
        sessionId: target.sessionId,
      },
      effectiveAgentAvatarIndex,
    );
  }, [effectiveAgentAvatarIndex, nodeId, target]);

  const liveAgentRecord = useMemo<AgentRecord | null>(() => {
    if (!target) return null;
    const reqAgentId = target.agentId?.trim() || matchedAuthoritativeMeta?.id?.trim() || null;
    const reqSessionId = target.sessionId?.trim() || matchedAuthoritativeMeta?.sessionId?.trim() || null;
    const reqTaskId = target.isOwner ? COORDINATOR_TASK_ID : target.taskId?.trim() || null;

    const fromPublished = findMatchingAgentRecord(publishedAgents, {
      nodeId,
      agentId: reqAgentId,
      sessionId: reqSessionId,
      taskId: reqTaskId,
      isOwner: target.isOwner,
    });
    if (fromPublished) {
      return {
        ...fromPublished,
        id: fromPublished.id,
        nodeId: normalizePeerId(fromPublished.nodeId, selfPeerId),
        nodeName: fromPublished.nodeName ?? matchedAuthoritativeMeta?.nodeName ?? undefined,
        name: fromPublished.name?.trim() || target.displayName?.trim() || fromPublished.id,
        isCoordinator: Boolean(fromPublished.isCoordinator ?? target.isOwner),
        provider: toSupportedProvider(fromPublished.provider ?? target.provider, 'agy'),
        sessionId: fromPublished.sessionId ?? target.sessionId ?? null,
        avatarPokemonId: fromPublished.avatarPokemonId ?? target.avatarPokemonId ?? null,
        workspaceDir: fromPublished.workspaceDir ?? matchedAuthoritativeMeta?.workspaceDir ?? '',
        launchCwd: fromPublished.launchCwd ?? fromPublished.workspaceDir ?? matchedAuthoritativeMeta?.workspaceDir ?? '',
        status: fromPublished.status === 'archived' ? 'archived' : 'active',
        createdAt: fromPublished.createdAt ?? '',
        updatedAt: fromPublished.updatedAt ?? '',
        alive: Boolean(fromPublished.alive),
        busy: Boolean(fromPublished.busy),
        projects: fromPublished.projects ?? [],
      } as AgentRecord;
    }

    return null;
  }, [matchedAuthoritativeMeta, nodeId, publishedAgents, selfPeerId, target]);

  const matchedMember = useMemo(() => {
    if (!target) return null;
    const effectiveAgentId = target.agentId?.trim() || liveAgentRecord?.id?.trim() || matchedAuthoritativeMeta?.id?.trim() || null;
    const effectiveSessionId = target.sessionId?.trim() || liveAgentRecord?.sessionId?.trim() || null;
    return (
      members.find((m) => {
        if (normalizePeerId(m.nodeId, selfPeerId) !== nodeId) return false;
        if (effectiveAgentId && m.agentId?.trim()) {
          return m.agentId.trim() === effectiveAgentId;
        }
        if (effectiveSessionId && m.sessionId?.trim()) {
          return m.sessionId.trim() === effectiveSessionId;
        }
        return Boolean(target.taskId && m.taskId === target.taskId);
      }) ?? null
    );
  }, [liveAgentRecord?.id, liveAgentRecord?.sessionId, matchedAuthoritativeMeta?.id, members, nodeId, selfPeerId, target]);

  const resolvedAgent = useMemo<AgentRecord | null>(() => {
    if (!target) return null;
    const baseId =
      liveAgentRecord?.id
      || target.agentId?.trim()
      || matchedAuthoritativeMeta?.id?.trim()
      || (target.isOwner ? COORDINATOR_TASK_ID : target.taskId?.trim() || 'agent');
    const baseName =
      liveAgentRecord?.name?.trim()
      || matchedAuthoritativeMeta?.name?.trim()
      || target.displayName?.trim()
      || matchedMember?.sessionLabel?.trim()
      || baseId;
    const baseProvider = toSupportedProvider(
      liveAgentRecord?.provider ?? matchedAuthoritativeMeta?.provider ?? matchedMember?.provider ?? target.provider,
      'agy',
    );
    const baseSessionId =
      liveAgentRecord !== null
        ? (liveAgentRecord.sessionId ?? null)
        : (matchedAuthoritativeMeta?.sessionId ?? target.sessionId ?? matchedMember?.sessionId ?? null);
    const baseAvatarId =
      lookupAuthoritativeAvatarPokemonId(
        {
          nodeId,
          agentId: baseId,
          taskId: target.isOwner ? COORDINATOR_TASK_ID : target.taskId,
          sessionId: baseSessionId,
        },
        effectiveAgentAvatarIndex,
      )
      ?? liveAgentRecord?.avatarPokemonId
      ?? target.avatarPokemonId
      ?? null;

    const base: AgentRecord = liveAgentRecord
      ? {
          ...liveAgentRecord,
          nodeId,
          avatarPokemonId: baseAvatarId ?? liveAgentRecord.avatarPokemonId,
        }
      : {
          id: baseId,
          nodeId,
          nodeName: matchedAuthoritativeMeta?.nodeName ?? matchedMember?.nodeName ?? undefined,
          name: baseName,
          isCoordinator: Boolean(target.isOwner || matchedAuthoritativeMeta?.isCoordinator || baseId === COORDINATOR_TASK_ID),
          provider: baseProvider,
          sessionId: baseSessionId,
          avatarPokemonId: baseAvatarId,
          workspaceDir: matchedAuthoritativeMeta?.workspaceDir ?? '',
          launchCwd: matchedAuthoritativeMeta?.workspaceDir ?? '',
          status: 'active',
          createdAt: '',
          updatedAt: '',
          alive: Boolean(matchedMember?.alive),
          busy: Boolean(matchedMember?.busy),
          projects: [],
        };

    return localAgentOverride ? { ...base, ...localAgentOverride } : base;
  }, [
    effectiveAgentAvatarIndex,
    liveAgentRecord,
    localAgentOverride,
    matchedAuthoritativeMeta,
    matchedMember,
    nodeId,
    target,
  ]);

  const providerProbesVersion = useProviderProbesVersion();
  const megaVariantMap = useMegaVariantMap();
  const shinyVariantMap = useShinyVariantMap();
  const nodeProviderProbes = useMemo(
    () => (agentNodeOffline || !target ? [] : getNodeProviderProbes(nodeId)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentNodeOffline, nodeId, providerProbesVersion, target],
  );

  useEffect(() => {
    if (!target || agentNodeOffline || nodeProviderProbes.length > 0) return;
    void fetchAndCacheNodeProviderProbes(nodeId, selfPeerId);
  }, [agentNodeOffline, nodeId, nodeProviderProbes.length, selfPeerId, target]);

  const liveStatus = useMemo<'busy' | 'idle' | 'offline'>(() => {
    if (!resolvedAgent) return 'offline';
    if (agentNodeOffline) return 'offline';
    if (matchedMember?.alive && matchedMember?.busy) return 'busy';
    const sessionBusy = Boolean(
      resolvedAgent.sessionId && busySessionIds.has(resolvedAgent.sessionId),
    );
    if (resolvedAgent.busy || sessionBusy) return 'busy';
    if (matchedMember?.alive || resolvedAgent.alive) return 'idle';
    return 'offline';
  }, [agentNodeOffline, busySessionIds, matchedMember?.alive, matchedMember?.busy, resolvedAgent]);

  const activeQuotaNodeId = useMemo(() => {
    if (!selfPeerId) return '';
    const candidate = normalizePeerId(nodeId || activeNodeId, selfPeerId);
    const matched = workbenchNodes.find((n) => normalizePeerId(n.id, selfPeerId) === candidate);
    if (!matched) return '';
    return matched.isLocal || matched.status === 'online' ? candidate : '';
  }, [activeNodeId, nodeId, selfPeerId, workbenchNodes]);

  const needsYouQuotaSnapshot = useNeedsYouQuotaSnapshot(activeQuotaNodeId, {
    fetchIfMissing: false,
  });

  const agentNeedsYouItems = useMemo(() => {
    if (!target || !resolvedAgent || resolvedAgent.status === 'archived') return [];
    const aggregation = aggregateNeedsYouItems({
      channels: groupChatCtx?.channels,
      messagesByChannel: groupChatCtx?.messagesByChannel,
      notifications: groupChatCtx?.notifications,
      members: groupChatCtx?.members ?? members,
      memberNodes: groupChatCtx?.memberNodes ?? chatNodes,
      workbenchNodes,
      quotaSnapshot: needsYouQuotaSnapshot,
      selfPeerId,
      activeNodeId: activeQuotaNodeId || activeNodeId,
    });
    return getNeedsYouItemsForAgent(aggregation, {
      nodeId,
      agentId: resolvedAgent.id,
      sessionId: resolvedAgent.sessionId,
      taskId: target.isOwner ? COORDINATOR_TASK_ID : target.taskId,
      provider: resolvedAgent.provider,
      isOffline: agentNodeOffline,
      isBusy: liveStatus === 'busy',
      selfPeerId,
    });
  }, [
    activeNodeId,
    activeQuotaNodeId,
    agentNodeOffline,
    chatNodes,
    groupChatCtx?.channels,
    groupChatCtx?.memberNodes,
    groupChatCtx?.members,
    groupChatCtx?.messagesByChannel,
    groupChatCtx?.notifications,
    liveStatus,
    members,
    needsYouQuotaSnapshot,
    nodeId,
    resolvedAgent,
    selfPeerId,
    target,
    workbenchNodes,
  ]);

  const handleUpdateRuntime = useCallback(
    async (patch: {
      model?: string | null;
      reasoningEffort?: string | null;
      serviceTier?: string | null;
    }): Promise<boolean> => {
      if (!resolvedAgent || agentNodeOffline || resolvedAgent.status === 'archived') return false;
      if (liveStatus === 'busy') {
        setRuntimeError('正在处理任务，完成后可切换');
        return false;
      }
      setUpdatingRuntime(true);
      setRuntimeError(null);
      try {
        let updated: Partial<AgentRecord> | null = null;
        if (api.agents?.update) {
          const response = await api.agents.update(
            resolvedAgent.id,
            patch as Parameters<typeof api.agents.update>[1],
            isRemoteNode(nodeId, selfPeerId) ? nodeId : undefined,
          );
          if (!response.ok) {
            const payload = await response.json().catch(() => null);
            const errObj = Object.assign(
              new Error(
                (payload && typeof payload === 'object' && 'error' in payload
                  ? String((payload as { error?: { message?: string } }).error?.message || '')
                  : '') || '更新模型或推理强度失败，请重试',
              ),
              {
                status: response.status,
                code:
                  payload && typeof payload === 'object' && 'error' in payload
                    ? (payload as { error?: { code?: string } }).error?.code
                    : undefined,
              },
            );
            throw errObj;
          }
          const payload = await response.json().catch(() => null);
          updated = (payload && typeof payload === 'object' && 'agent' in payload
            ? (payload as { agent?: Partial<AgentRecord> }).agent
            : payload) ?? null;
        }
        setLocalAgentOverride((prev) => ({
          ...prev,
          ...(updated ?? {}),
          model:
            updated?.model !== undefined
              ? updated.model
              : (patch.model !== undefined ? patch.model : (prev?.model ?? resolvedAgent.model ?? null)),
          reasoningEffort:
            updated?.reasoningEffort !== undefined
              ? updated.reasoningEffort
              : (patch.reasoningEffort !== undefined
                  ? patch.reasoningEffort
                  : (prev?.reasoningEffort ?? resolvedAgent.reasoningEffort ?? null)),
          serviceTier:
            updated?.serviceTier !== undefined
              ? updated.serviceTier
              : (patch.serviceTier !== undefined
                  ? patch.serviceTier
                  : (prev?.serviceTier ?? resolvedAgent.serviceTier ?? null)),
        }));
        if (typeof window !== 'undefined') {
          window.dispatchEvent(
            new CustomEvent('friday:agents-changed', {
              detail: { agentId: resolvedAgent.id, nodeId },
            }),
          );
        }
        return true;
      } catch (err: unknown) {
        const maybeApiErr = err as { status?: number; code?: string; message?: string } | null;
        if (maybeApiErr?.status === 409 || maybeApiErr?.code === 'AGENT_BUSY') {
          setRuntimeError(maybeApiErr.message || '该员工正在处理任务，完成后可切换');
        } else {
          setRuntimeError(err instanceof Error ? err.message : '更新模型或推理强度失败，请重试');
        }
        return false;
      } finally {
        setUpdatingRuntime(false);
      }
    },
    [agentNodeOffline, liveStatus, nodeId, resolvedAgent, selfPeerId],
  );

  const handleSwitched = useCallback(
    (result: SwitchAgentProviderResult) => {
      setRuntimeError(null);
      if (result.agent) {
        setLocalAgentOverride(result.agent);
      }
      if (typeof window !== 'undefined' && resolvedAgent) {
        window.dispatchEvent(
          new CustomEvent('friday:agents-changed', {
            detail: {
              agentId: resolvedAgent.id,
              nodeId,
              provider: result.agent?.provider,
              sessionId: result.agent?.sessionId ?? null,
            },
          }),
        );
      }
      void groupChatCtx?.refreshMembers?.({ silent: true });
      void groupChatCtx?.refreshChannels?.({ silent: true });
      void groupChatCtx?.refreshAgentAvatars?.();
    },
    [groupChatCtx, nodeId, resolvedAgent],
  );

  if (!target || !resolvedAgent) {
    return null;
  }

  const isArchived = resolvedAgent.status === 'archived';
  const megaVariantKey = getMegaVariantKey(nodeId, resolvedAgent.id, selfPeerId);
  const preferredMegaVariant = megaVariantMap[megaVariantKey];
  const activeMegaForm = isArchived
    ? null
    : resolveActiveAgentMegaForm(resolvedAgent, nodeProviderProbes, preferredMegaVariant);
  const hasShinyVariant =
    !isArchived
    && resolvedAgent.avatarPokemonId != null
    && hasPokemonShinyForm(resolvedAgent.avatarPokemonId);
  const isShinyActive = hasShinyVariant && shinyVariantMap[megaVariantKey] === 'shiny';
  const effectiveDisplayAvatarId = resolveActiveAgentDisplayAvatarId(resolvedAgent, {
    megaVariantMap,
    shinyVariantMap,
    availableProviders: nodeProviderProbes,
    selfPeerId,
  });
  const avatarSpec =
    getPokemonAvatarById(effectiveDisplayAvatarId)
    ?? getPokemonAvatarForTask(
      target.isOwner ? COORDINATOR_TASK_ID : (target.taskId ?? resolvedAgent.id),
      nodeId,
      resolvedAgent.name,
      resolvedAgent.sessionId,
      resolvedAgent.avatarPokemonId,
    );

  const matchedWorkbenchNode = workbenchNodes.find((n) => normalizePeerId(n.id, selfPeerId) === nodeId);
  const matchedChatNode = chatNodes.find((n) => normalizePeerId(n.nodeId, selfPeerId) === nodeId);
  const nodeDisplayLabel =
    resolvedAgent.nodeName?.trim()
    || matchedWorkbenchNode?.displayName?.trim()
    || matchedWorkbenchNode?.name?.trim()
    || matchedChatNode?.nodeName?.trim()
    || (isRemoteNode(nodeId, selfPeerId) ? nodeId : '本机');
  const roleLabel = resolvedAgent.isCoordinator
    ? '总控'
    : (target.role?.trim() || null);
  const subtitleText = [roleLabel, nodeDisplayLabel].filter(Boolean).join(' · ');

  const statusMeta = isArchived
    ? { label: '已归档', toneClass: 'text-muted-foreground', dotClass: 'bg-muted-foreground/55', busy: false }
    : agentNodeOffline
      ? { label: '离线', toneClass: 'text-muted-foreground', dotClass: 'bg-muted-foreground/55', busy: false }
      : liveStatus === 'busy'
        ? { label: '工作中', toneClass: 'text-[var(--gba-green)]', dotClass: 'bg-[var(--gba-green)]', busy: true }
        : liveStatus === 'idle'
          ? { label: '待命', toneClass: 'text-[var(--gba-green)]', dotClass: 'bg-[var(--gba-green)]', busy: false }
          : { label: '休眠', toneClass: 'text-muted-foreground', dotClass: 'bg-muted-foreground/55', busy: false };

  const effectiveStartDm = target.onStartDm ?? onStartDm;
  const effectiveOpenTerminal = target.onOpenTerminal ?? onOpenTerminal;
  const showDmAction = Boolean(!isCurrentDirectDmTarget && effectiveStartDm);
  const profileAgentId =
    liveAgentRecord?.id
    || target.agentId?.trim()
    || matchedAuthoritativeMeta?.id?.trim()
    || (resolvedAgent.isCoordinator ? COORDINATOR_TASK_ID : null);

  const handleOpenFullProfileClick = () => {
    if (!profileAgentId) return;
    handleCloseWithoutComposerRestore();
    if (onOpenFullProfile) {
      onOpenFullProfile({ agentId: profileAgentId, nodeId });
      return;
    }
    dispatchOpenWorkbenchDetail({
      kind: 'agent',
      id: profileAgentId,
      nodeId,
    });
  };

  const modalNode = (
    <div
      data-friday-scrim="true"
      data-escape-layer="chat-agent-quick-card"
      data-testid="chat-agent-quick-card-backdrop"
      data-active-channel-id={activeChannelId}
      onMouseDown={(event) => {
        const isBackdrop = event.target === event.currentTarget;
        mouseDownInsideCardRef.current = !isBackdrop;
        if (isBackdrop) {
          // Prevent Chromium from clearing DOM selection / resetting focus to BODY on backdrop click.
          event.preventDefault();
        }
      }}
      onClick={(event) => {
        const startedInsideCard = mouseDownInsideCardRef.current;
        mouseDownInsideCardRef.current = false;
        if (!startedInsideCard && event.target === event.currentTarget) {
          handleDismiss();
        }
      }}
      className="fixed inset-0 z-[9420] flex items-center justify-center bg-[var(--surface-scrim)] p-4"
    >
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label={`成员信息：${resolvedAgent.name}`}
        data-testid="chat-agent-quick-card"
        data-agent-id={resolvedAgent.id}
        data-node-id={nodeId}
        className="friday-gba-step-enter relative flex max-h-[calc(100vh-48px)] w-full max-w-[420px] flex-col rounded-xl border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-4 text-foreground shadow-[0_20px_56px_rgba(0,0,0,0.28)] outline-none dark:bg-[#161920] dark:shadow-[0_24px_64px_rgba(0,0,0,0.6)]"
      >
        {/* Top bar: Pokémon avatar + name + live status + role/node subtitle + close ✕ */}
        <header className="flex items-start gap-3">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center">
            <img
              src={avatarSpec.src}
              alt={resolvedAgent.name}
              data-testid="chat-agent-quick-card-avatar"
              data-pokemon-id={avatarSpec.id}
              style={{ imageRendering: 'pixelated' }}
              className={`h-10 w-10 object-contain [image-rendering:pixelated] ${
                agentNodeOffline || isArchived ? 'opacity-65 grayscale' : ''
              }`}
            />
          </div>

          <div className="min-w-0 flex-1 pt-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <h3
                data-testid="chat-agent-quick-card-name"
                className="truncate text-[15px] font-semibold leading-tight text-foreground"
              >
                {resolvedAgent.name}
              </h3>
              <span
                data-testid="chat-agent-quick-card-status"
                data-live-status={liveStatus}
                className={`inline-flex shrink-0 items-center gap-1 text-[12px] font-medium leading-none ${statusMeta.toneClass}`}
              >
                {statusMeta.busy ? (
                  <PixelBusyMatrix className="h-2.5 w-2.5 shrink-0" />
                ) : (
                  <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${statusMeta.dotClass}`} />
                )}
                <span>{statusMeta.label}</span>
              </span>
            </div>
            {subtitleText && (
              <p
                data-testid="chat-agent-quick-card-subtitle"
                className="mt-1 truncate text-[12px] leading-tight text-muted-foreground"
              >
                {subtitleText}
              </p>
            )}
            {agentNeedsYouItems.length > 0 && (
              <div className="mt-1.5 flex items-center">
                <AgentNeedsYouBadge
                  items={agentNeedsYouItems}
                  agentName={resolvedAgent.name}
                  testId="chat-agent-quick-card-needs-you-badge"
                  onBeforeNavigate={handleCloseWithoutComposerRestore}
                />
              </div>
            )}
          </div>

          <button
            type="button"
            data-testid="chat-agent-quick-card-close"
            aria-label="关闭"
            title="关闭 (Esc)"
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleDismiss}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            <PixelCloseIcon className="h-3.5 w-3.5" />
          </button>
        </header>

        {/* Middle: Lazily mount AgentRuntimeControlCard (breaks group-chat <-> agents static cycle while inheriting Track 3 history/联动/确认) */}
        <div
          data-testid="chat-agent-quick-card-runtime"
          className="mt-3.5 min-h-0 flex-1 overflow-y-auto"
        >
          <Suspense
            fallback={
              <div
                data-testid="chat-agent-quick-card-runtime-loading"
                className="border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-3 py-2.5 text-[12px] text-muted-foreground [clip-path:var(--gba-cut)]"
              >
                正在加载引擎与会话控制…
              </div>
            }
          >
            <LazyAgentRuntimeControlCard
              agent={resolvedAgent}
              liveStatus={liveStatus}
              isNodeOffline={agentNodeOffline}
              megaForm={activeMegaForm}
              isShiny={isShinyActive}
              testIdPrefix="agent-drawer"
              onUpdateRuntime={handleUpdateRuntime}
              isUpdatingRuntime={updatingRuntime}
              externalError={runtimeError}
              onClearExternalError={() => setRuntimeError(null)}
              onSwitched={handleSwitched}
            />
          </Suspense>
        </div>

        {/* Bottom footer: [单聊 (hidden in 1v1 DM with self)] + [>_ 终端] | [完整档案 ↗] */}
        <footer className="mt-3.5 flex items-center justify-between gap-3 border-t border-[var(--surface-hairline)] pt-3">
          <div className="flex items-center gap-3">
            {showDmAction && (
              <button
                type="button"
                data-testid="chat-agent-quick-card-dm"
                onClick={() => {
                  handleCloseWithoutComposerRestore();
                  effectiveStartDm?.();
                }}
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium text-[var(--gba-blue)] transition-colors hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
              >
                <MessageSquare className="h-3.5 w-3.5 shrink-0" />
                <span>单聊</span>
              </button>
            )}

            {effectiveOpenTerminal && (
              <button
                type="button"
                data-testid="chat-agent-quick-card-terminal"
                disabled={agentNodeOffline || isArchived}
                title={
                  agentNodeOffline
                    ? '所属节点离线，暂不可打开终端'
                    : isArchived
                      ? '已归档成员暂不可打开终端'
                      : `打开 ${resolvedAgent.name} 终端`
                }
                onClick={() => {
                  if (agentNodeOffline || isArchived) return;
                  handleCloseWithoutComposerRestore();
                  effectiveOpenTerminal();
                }}
                className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[13px] font-medium text-[var(--gba-blue)] transition-colors hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Terminal className="h-3.5 w-3.5 shrink-0" />
                <span>终端</span>
              </button>
            )}
          </div>

          {profileAgentId && (
            <button
              type="button"
              data-testid="chat-agent-quick-card-full-profile"
              onClick={handleOpenFullProfileClick}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[13px] font-medium text-[var(--gba-blue)] transition-colors hover:bg-[var(--surface-hover)] focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
            >
              <span>完整档案</span>
              <ArrowUpRight className="h-3.5 w-3.5 shrink-0" />
            </button>
          )}
        </footer>
      </div>
    </div>
  );

  if (typeof document === 'undefined' || !document.body) {
    return modalNode;
  }
  return createPortal(modalNode, document.body);
}
