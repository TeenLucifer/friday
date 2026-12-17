import {
  MAIN_GROUP_CHANNEL_ID,
  OWNER_TASK_ID,
} from '@/modules/group-chat/channel-addressing.js';
import type { GroupChatService } from '@/modules/group-chat/group-chat.service.js';
import {
  getManagedPtySnapshot,
  type DispatchManagedPtyInput,
  type DispatchManagedPtyResult,
  type DispatchProvider,
  type listAllManagedPtySnapshots,
  type listManagedPtySnapshotsForTask,
  type ManagedPtyLifecycleEvent,
  type ManagedPtyStatusSnapshot,
  type NudgeManagedPtyEnterResult,
} from '@/modules/websocket/index.js';
import type { GroupMessageRecord } from '@/shared/types.js';

export const DEFAULT_DELIVERY_CONFIRM_DELAY_MS = 2_800;
export const DEFAULT_OPENCODE_COLD_CONFIRM_DELAY_MS = 6_000;
const OPENCODE_POST_SUBMIT_ACTIVITY_GRACE_MS = 1_200;
export const DEFAULT_DELIVERY_RETRY_DELAY_MS = 3_000;
export const DEFAULT_DELIVERY_INJECTION_POLL_MS = 250;
export const DEFAULT_DELIVERY_INJECTION_MAX_WAIT_MS = 25_000;

export type PendingDeliveryConfirmation = {
  id: number;
  confirmKey: string;
  wakeKey: string;
  taskId: string;
  agentId?: string;
  channelId: string;
  provider: DispatchProvider;
  sessionId: string | null;
  ptyKey: string | null;
  cwd: string;
  prompt: string;
  dispatchStatus: 'reused' | 'created';
  dispatchedAt: number;
  baselineSortKey: string;
  baselineAgyLastModifiedMs: number | null;
  baselineClaudeStatusUpdatedAt: number | null;
  onSessionBound?: (sessionId: string) => void;
  stage: 'awaiting_injection' | 'awaiting_confirm' | 'awaiting_retry' | 'done';
  injectionWaitStartedAt: number;
  turnIdleObserved: boolean;
  repliedObserved: boolean;
  timer: ReturnType<typeof setTimeout> | null;
};

type DeliveryCheckOutcome =
  | { status: 'pending_injection' }
  | { status: 'confirmed'; reason: 'turn_idle' | 'replied' | 'pty_busy' | 'pty_activity' | 'agy_activity' | 'claude_activity' }
  | { status: 'aborted'; reason: 'pty_exited' | 'user_typing' | 'external_locked' }
  | { status: 'unconfirmed'; snapshot: ManagedPtyStatusSnapshot };

export type ScheduleDeliveryConfirmationParams = {
  wakeKey: string;
  taskId: string;
  agentId?: string;
  channelId: string;
  provider: DispatchProvider;
  sessionId: string | null;
  ptyKey: string | null;
  cwd: string;
  prompt: string;
  dispatchStatus: 'reused' | 'created';
  dispatchedAt: number;
  pendingInjection?: boolean;
  baselineSortKey: string;
  baselineAgyLastModifiedMs: number | null;
  baselineClaudeStatusUpdatedAt: number | null;
  onSessionBound?: (sessionId: string) => void;
};

export type DeliveryConfirmationManagerDependencies = {
  groupChatService: GroupChatService;
  dispatchPty: (input: DispatchManagedPtyInput) => DispatchManagedPtyResult;
  nudgePtyEnter: (ptyKey: string) => NudgeManagedPtyEnterResult;
  getPtySnapshot?: (options: {
    taskId?: string | null;
    provider?: string;
    sessionId?: string | null;
    ptyKey?: string | null;
    busyGraceMs?: number;
  }) => ManagedPtyStatusSnapshot;
  hasCustomSnapshotProvider: boolean;
  listTaskPtySnapshots: typeof listManagedPtySnapshotsForTask;
  listAllPtySnapshots: typeof listAllManagedPtySnapshots;
  deliveryConfirmDelayMs: number;
  deliveryRetryDelayMs: number;
  deliveryInjectionPollMs: number;
  deliveryInjectionMaxWaitMs: number;
  isStopped: () => boolean;
  now: () => number;
};

/**
 * Two-stage wakeup delivery confirmation state machine:
 * - Waits for `pendingInjection` to settle on newly created / chunked PTYs;
 * - Stage 1: verifies provider activity / channel reply / turn_idle; if unconfirmed, sends a single Enter nudge;
 * - Stage 2: re-checks after `deliveryRetryDelayMs`; if still unconfirmed, performs at most ONE full re-dispatch
 *   (never sends Ctrl+C, never re-arms confirmation).
 */
export function createDeliveryConfirmationManager(dependencies: DeliveryConfirmationManagerDependencies) {
  const {
    groupChatService,
    dispatchPty,
    nudgePtyEnter,
    getPtySnapshot,
    hasCustomSnapshotProvider,
    listTaskPtySnapshots,
    listAllPtySnapshots,
    deliveryConfirmDelayMs,
    deliveryRetryDelayMs,
    deliveryInjectionPollMs,
    deliveryInjectionMaxWaitMs,
    isStopped,
    now,
  } = dependencies;

  const pendingDeliveryConfirmations = new Map<string, PendingDeliveryConfirmation>();
  let deliveryConfirmationSeq = 0;

  const clearDeliveryConfirmationTimer = (conf: PendingDeliveryConfirmation): void => {
    if (conf.timer) {
      clearTimeout(conf.timer);
      conf.timer = null;
    }
  };

  const completeDeliveryConfirmation = (conf: PendingDeliveryConfirmation): void => {
    clearDeliveryConfirmationTimer(conf);
    conf.stage = 'done';
    const current = pendingDeliveryConfirmations.get(conf.confirmKey);
    if (current && current.id === conf.id) {
      pendingDeliveryConfirmations.delete(conf.confirmKey);
    }
  };

  const resolveDeliverySnapshot = (conf: PendingDeliveryConfirmation): ManagedPtyStatusSnapshot | null => {
    if (getPtySnapshot) {
      return getPtySnapshot({
        taskId: conf.taskId,
        provider: conf.provider,
        sessionId: conf.sessionId,
        ptyKey: conf.ptyKey,
        busyGraceMs: 0,
      });
    }
    if (!hasCustomSnapshotProvider) {
      return getManagedPtySnapshot({
        taskId: conf.taskId,
        provider: conf.provider,
        sessionId: conf.sessionId,
        ptyKey: conf.ptyKey,
        busyGraceMs: 0,
      });
    }
    const findMatch = (snapshots: ManagedPtyStatusSnapshot[]): ManagedPtyStatusSnapshot | null => {
      if (conf.ptyKey) {
        const byKey = snapshots.find((snap) => snap.ptyKey === conf.ptyKey);
        if (byKey) return byKey;
      }
      if (conf.sessionId) {
        const targetLower = conf.sessionId.toLowerCase();
        const bySession = snapshots.find(
          (snap) => snap.provider === conf.provider && snap.sessionId?.toLowerCase() === targetLower,
        );
        if (bySession) return bySession;
      }
      return null;
    };
    const fromAll = findMatch(listAllPtySnapshots());
    if (fromAll) return fromAll;
    const boundSessions = conf.sessionId ? [{ provider: conf.provider, id: conf.sessionId }] : [];
    return findMatch(listTaskPtySnapshots(conf.taskId, boundSessions));
  };

  const isMessageFromConfirmationTarget = (
    message: GroupMessageRecord,
    conf: PendingDeliveryConfirmation,
  ): boolean => {
    const selfPeerId = groupChatService.getNodeId();
    if (message.nodeId && message.nodeId !== selfPeerId) return false;
    if (message.senderType !== 'member' && message.senderType !== 'owner') return false;
    if (conf.sessionId) {
      if (message.sessionId) {
        return message.sessionId.toLowerCase() === conf.sessionId.toLowerCase();
      }
      return conf.taskId === OWNER_TASK_ID && message.senderType === 'owner';
    }
    if (message.taskId && message.taskId === conf.taskId) return true;
    return conf.taskId === OWNER_TASK_ID && message.senderType === 'owner';
  };

  const hasTargetRepliedAfterDispatch = (conf: PendingDeliveryConfirmation): boolean => {
    if (conf.repliedObserved) return true;
    const recent = groupChatService.repository.listMessages({
      channelId: conf.channelId,
      afterCursor: conf.baselineSortKey || undefined,
      limit: 50,
    });
    if (recent.messages.some((msg) => msg.sortKey > conf.baselineSortKey && isMessageFromConfirmationTarget(msg, conf))) {
      conf.repliedObserved = true;
      return true;
    }
    return false;
  };

  const evaluateDeliveryConfirmation = (conf: PendingDeliveryConfirmation): DeliveryCheckOutcome => {
    if (conf.turnIdleObserved) {
      return { status: 'confirmed', reason: 'turn_idle' };
    }
    if (hasTargetRepliedAfterDispatch(conf)) {
      return { status: 'confirmed', reason: 'replied' };
    }

    const snapshot = resolveDeliverySnapshot(conf);
    if (!snapshot || !snapshot.alive || snapshot.state === 'exited') {
      return { status: 'aborted', reason: 'pty_exited' };
    }
    if (snapshot.externalLockDetected || snapshot.state === 'external_locked') {
      return { status: 'aborted', reason: 'external_locked' };
    }
    if (snapshot.userTypingActive) {
      return { status: 'aborted', reason: 'user_typing' };
    }
    if (snapshot.pendingInjection === true) {
      return { status: 'pending_injection' };
    }

    if (snapshot.busy || snapshot.state === 'running') {
      return { status: 'confirmed', reason: 'pty_busy' };
    }

    const agyModifiedMs = snapshot.agySummary?.lastModifiedAt
      ? Date.parse(snapshot.agySummary.lastModifiedAt)
      : Number.NaN;
    if (
      snapshot.agySummary?.status === 'running'
      || (
        Number.isFinite(agyModifiedMs)
        && agyModifiedMs >= conf.dispatchedAt - 500
        && (conf.baselineAgyLastModifiedMs === null || agyModifiedMs > conf.baselineAgyLastModifiedMs)
      )
    ) {
      return { status: 'confirmed', reason: 'agy_activity' };
    }

    if (
      typeof snapshot.claudeStatusUpdatedAt === 'number'
      && Number.isFinite(snapshot.claudeStatusUpdatedAt)
      && snapshot.claudeStatusUpdatedAt >= conf.dispatchedAt
      && (conf.baselineClaudeStatusUpdatedAt === null || snapshot.claudeStatusUpdatedAt > conf.baselineClaudeStatusUpdatedAt)
    ) {
      return { status: 'confirmed', reason: 'claude_activity' };
    }

    // G2-P2-2: OpenCode cold-start turns stream TUI output while connecting to MCP/LLM before
    // emitting explicit busy keywords; sustained output > 1.2s after paste confirms delivery.
    if (conf.provider === 'opencode' && snapshot.lastOutputAt) {
      const lastOutputMs = Date.parse(snapshot.lastOutputAt);
      if (
        Number.isFinite(lastOutputMs)
        && lastOutputMs >= conf.dispatchedAt + OPENCODE_POST_SUBMIT_ACTIVITY_GRACE_MS
      ) {
        return { status: 'confirmed', reason: 'pty_activity' };
      }
    }

    return { status: 'unconfirmed', snapshot };
  };

  const notifyMessageCreated = (message: GroupMessageRecord): void => {
    if (pendingDeliveryConfirmations.size === 0) return;
    const messageChannelId = message.channelId || MAIN_GROUP_CHANNEL_ID;
    for (const conf of [...pendingDeliveryConfirmations.values()]) {
      if (conf.channelId !== messageChannelId) continue;
      if (message.sortKey <= conf.baselineSortKey) continue;
      if (isMessageFromConfirmationTarget(message, conf)) {
        conf.repliedObserved = true;
        completeDeliveryConfirmation(conf);
      }
    }
  };

  const notifyLifecycleEvent = (event: ManagedPtyLifecycleEvent): void => {
    if (pendingDeliveryConfirmations.size === 0) return;
    for (const conf of [...pendingDeliveryConfirmations.values()]) {
      const matchesKey = Boolean(conf.ptyKey && event.ptyKey === conf.ptyKey);
      const matchesSession = !conf.ptyKey
        && event.taskId === conf.taskId
        && Boolean(event.sessionId && conf.sessionId && event.sessionId.toLowerCase() === conf.sessionId.toLowerCase());
      if (!matchesKey && !matchesSession) continue;

      if (event.type === 'exit') {
        completeDeliveryConfirmation(conf);
        continue;
      }
      if (event.type === 'turn_idle') {
        const afterDispatch = conf.stage !== 'awaiting_injection'
          || (event.lastDispatchedAt !== null && event.lastDispatchedAt >= conf.dispatchedAt - 500);
        if (afterDispatch) {
          conf.turnIdleObserved = true;
          completeDeliveryConfirmation(conf);
        }
      }
    }
  };

  const schedule = (params: ScheduleDeliveryConfirmationParams): PendingDeliveryConfirmation | null => {
    if (isStopped() || deliveryConfirmDelayMs <= 0) {
      return null;
    }

    const confirmKey = params.ptyKey || params.wakeKey;
    const existing = pendingDeliveryConfirmations.get(confirmKey);
    if (existing) {
      completeDeliveryConfirmation(existing);
    }

    const shouldAwaitInjection = params.dispatchStatus === 'created' || params.pendingInjection === true;
    const conf: PendingDeliveryConfirmation = {
      id: ++deliveryConfirmationSeq,
      confirmKey,
      wakeKey: params.wakeKey,
      taskId: params.taskId,
      agentId: params.agentId,
      channelId: params.channelId,
      provider: params.provider,
      sessionId: params.sessionId,
      ptyKey: params.ptyKey,
      cwd: params.cwd,
      prompt: params.prompt,
      dispatchStatus: params.dispatchStatus,
      dispatchedAt: params.dispatchedAt,
      baselineSortKey: params.baselineSortKey,
      baselineAgyLastModifiedMs: params.baselineAgyLastModifiedMs,
      baselineClaudeStatusUpdatedAt: params.baselineClaudeStatusUpdatedAt,
      onSessionBound: params.onSessionBound,
      stage: shouldAwaitInjection ? 'awaiting_injection' : 'awaiting_confirm',
      injectionWaitStartedAt: now(),
      turnIdleObserved: false,
      repliedObserved: false,
      timer: null,
    };

    const isStale = (): boolean =>
      isStopped()
      || conf.stage === 'done'
      || pendingDeliveryConfirmations.get(confirmKey)?.id !== conf.id;

    const scheduleStep = (delayMs: number, handler: () => void): void => {
      clearDeliveryConfirmationTimer(conf);
      if (isStale()) return;
      const timer = setTimeout(() => {
        conf.timer = null;
        if (isStale()) return;
        try {
          handler();
        } catch (error) {
          console.warn(
            `[WARN] GroupChat delivery confirmation error for ${conf.confirmKey}:`,
            error instanceof Error ? error.message : String(error),
          );
          completeDeliveryConfirmation(conf);
        }
      }, Math.max(0, delayMs));
      timer.unref?.();
      conf.timer = timer;
    };

    const runStage2RetryCheck = (): void => {
      const outcome = evaluateDeliveryConfirmation(conf);
      if (outcome.status === 'confirmed') {
        console.log(
          `[INFO] GroupChat delivery confirmed after stage 1 Enter nudge taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId} reason=${outcome.reason}`,
        );
        completeDeliveryConfirmation(conf);
        return;
      }
      if (outcome.status === 'aborted' || outcome.status === 'pending_injection') {
        completeDeliveryConfirmation(conf);
        return;
      }

      // Strictly rate-limited to at most ONE full re-dispatch (never sends Ctrl+C, never re-arms confirmation).
      completeDeliveryConfirmation(conf);
      try {
        const retryResult = dispatchPty({
          taskId: conf.taskId,
          activeChannelId: conf.channelId,
          provider: conf.provider,
          sessionId: conf.sessionId ?? undefined,
          cwd: conf.cwd,
          agentId: conf.agentId,
          prompt: conf.prompt,
          onSessionBound: conf.onSessionBound,
        });
        console.warn(
          `[WARN] GroupChat delivery unconfirmed after stage 1 Enter nudge (stage 2: single re-dispatch) taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId} retryStatus=${retryResult.status} retryPtyKey=${retryResult.ptyKey ?? '-'}`,
        );
      } catch (error) {
        console.warn(
          `[WARN] GroupChat delivery stage 2 re-dispatch failed taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    };

    const effectiveConfirmDelayMs =
      deliveryConfirmDelayMs === DEFAULT_DELIVERY_CONFIRM_DELAY_MS
      && conf.provider === 'opencode'
      && conf.dispatchStatus === 'created'
        ? DEFAULT_OPENCODE_COLD_CONFIRM_DELAY_MS
        : deliveryConfirmDelayMs;

    const runStage1ConfirmCheck = (): void => {
      const outcome = evaluateDeliveryConfirmation(conf);
      if (outcome.status === 'confirmed' || outcome.status === 'aborted') {
        completeDeliveryConfirmation(conf);
        return;
      }
      if (outcome.status === 'pending_injection') {
        if (now() - conf.injectionWaitStartedAt >= deliveryInjectionMaxWaitMs) {
          completeDeliveryConfirmation(conf);
          return;
        }
        conf.stage = 'awaiting_injection';
        scheduleStep(Math.max(10, deliveryInjectionPollMs), runInjectionWaitPoll);
        return;
      }

      const targetPtyKey = conf.ptyKey ?? outcome.snapshot.ptyKey;
      if (!targetPtyKey) {
        console.warn(
          `[WARN] GroupChat delivery unconfirmed after ${effectiveConfirmDelayMs}ms (stage 1 skipped: missing ptyKey) taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} channelId=${conf.channelId}`,
        );
        completeDeliveryConfirmation(conf);
        return;
      }

      const nudge = nudgePtyEnter(targetPtyKey);
      console.warn(
        `[WARN] GroupChat delivery unconfirmed after ${effectiveConfirmDelayMs}ms (stage 1: Enter nudge) taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${targetPtyKey} channelId=${conf.channelId} nudged=${nudge.nudged}${nudge.reason ? ` reason=${nudge.reason}` : ''}`,
      );
      if (
        !nudge.nudged
        && (nudge.reason === 'not_found' || nudge.reason === 'external_locked' || nudge.reason === 'user_typing')
      ) {
        completeDeliveryConfirmation(conf);
        return;
      }

      if (deliveryRetryDelayMs <= 0) {
        completeDeliveryConfirmation(conf);
        return;
      }

      conf.stage = 'awaiting_retry';
      scheduleStep(deliveryRetryDelayMs, runStage2RetryCheck);
    };

    const runInjectionWaitPoll = (): void => {
      if (conf.turnIdleObserved || hasTargetRepliedAfterDispatch(conf)) {
        completeDeliveryConfirmation(conf);
        return;
      }

      const snapshot = resolveDeliverySnapshot(conf);
      if (
        !snapshot
        || !snapshot.alive
        || snapshot.state === 'exited'
        || snapshot.externalLockDetected
        || snapshot.state === 'external_locked'
        || snapshot.userTypingActive
      ) {
        completeDeliveryConfirmation(conf);
        return;
      }

      if (snapshot.pendingInjection === true) {
        if (now() - conf.injectionWaitStartedAt >= deliveryInjectionMaxWaitMs) {
          console.warn(
            `[WARN] GroupChat delivery confirmation timed out waiting for injection to complete taskId=${conf.taskId} provider=${conf.provider} sessionId=${conf.sessionId ?? '-'} ptyKey=${conf.ptyKey ?? '-'} channelId=${conf.channelId}`,
          );
          completeDeliveryConfirmation(conf);
          return;
        }
        scheduleStep(Math.max(10, deliveryInjectionPollMs), runInjectionWaitPoll);
        return;
      }

      // Injection finished (`pendingInjection === false`): advance dispatch timestamp and
      // re-anchor Claude's startup status baseline BEFORE evaluating activity so cold-start
      // boot-time `idle` status files cannot falsely short-circuit Stage 1 confirmation.
      const completedAtMs = snapshot.lastInjectionCompletedAt
        ? Date.parse(snapshot.lastInjectionCompletedAt)
        : Number.NaN;
      if (Number.isFinite(completedAtMs) && completedAtMs > conf.dispatchedAt) {
        conf.dispatchedAt = completedAtMs;
      }
      if (
        typeof snapshot.claudeStatusUpdatedAt === 'number'
        && Number.isFinite(snapshot.claudeStatusUpdatedAt)
        && snapshot.claudeStatusUpdatedAt <= conf.dispatchedAt
      ) {
        conf.baselineClaudeStatusUpdatedAt = snapshot.claudeStatusUpdatedAt;
      }

      const outcome = evaluateDeliveryConfirmation(conf);
      if (outcome.status === 'confirmed' || outcome.status === 'aborted') {
        completeDeliveryConfirmation(conf);
        return;
      }
      conf.stage = 'awaiting_confirm';
      scheduleStep(effectiveConfirmDelayMs, runStage1ConfirmCheck);
    };

    pendingDeliveryConfirmations.set(confirmKey, conf);
    if (shouldAwaitInjection) {
      scheduleStep(Math.max(10, deliveryInjectionPollMs), runInjectionWaitPoll);
    } else {
      scheduleStep(effectiveConfirmDelayMs, runStage1ConfirmCheck);
    }
    return conf;
  };

  const clearAll = (): void => {
    for (const conf of [...pendingDeliveryConfirmations.values()]) {
      completeDeliveryConfirmation(conf);
    }
    pendingDeliveryConfirmations.clear();
  };

  return {
    schedule,
    notifyMessageCreated,
    notifyLifecycleEvent,
    clearAll,
  };
}

export type DeliveryConfirmationManager = ReturnType<typeof createDeliveryConfirmationManager>;
