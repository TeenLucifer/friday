import fs from 'node:fs';
import path from 'node:path';

import { WebSocket } from 'ws';

import { workbenchAgentsDb } from '@/modules/database/index.js';
import { getProviderAdapter, validateSafeSessionId } from '@/modules/providers/index.js';
import {
  copyTranscriptToManagedDirIfNeeded,
  isDirectoryIsolatedProvider,
} from '@/modules/quota/accounts/managed-dirs.js';
import type {
  QuotaPoolProviderId,
  QuotaProviderSessionItemStatus,
  QuotaProviderSessionSummary,
  QuotaSessionReopenItemResult,
  QuotaSessionReopenResponse,
  QuotaSessionReopenSkipReason,
  QuotaSkippedSessionItem,
} from '@/modules/quota/quota.types.js';
import {
  redactQuotaSecrets,
  sanitizeLaunchEnvPatch,
  type QuotaAccountVaultPort,
} from '@/modules/quota/quota.vault-port.js';
import {
  cleanupSessionResources,
  hasClaudeSessionTranscript,
  isManagedPtyBusy,
  isUserTypingActive,
  killPtyProcessTree,
  prepareManagedCodexLaunch,
  ptySessionsMap,
  spawnManagedPtyEntry,
  type PtySessionEntry,
  type ShellWebSocketDependencies,
} from '@/modules/websocket/index.js';
import { resolveClaudeConfigDir, resolveCodexHomeDir } from '@/shared/cli-paths.js';

export type QuotaLastSwitchRecord = {
  provider: QuotaPoolProviderId;
  previousAccountId: string | null;
  previousAccountLabel: string | null;
  targetAccountId: string | null;
  targetAccountLabel: string | null;
  revision: number;
  switchedAt: string;
};

export type QuotaActiveAccountMeta = {
  selectionRevision?: number;
  activeAccountId: string | null;
  activeIdentityKey: string | null;
  activeAccountLabel: string | null;
  revision: number;
};

export type QuotaBoundAgentRecord = {
  id: string;
  name?: string | null;
  nodeId?: string | null;
  provider?: string | null;
  sessionId?: string | null;
  status?: string | null;
  model?: string | null;
  workspaceDir?: string | null;
};

export type QuotaSessionReopenExecutorInput = {
  ptyKey: string;
  provider: QuotaPoolProviderId;
  sessionId: string;
  cwd: string;
  agentId: string | null;
  taskId: string | null;
  colorScheme: PtySessionEntry['claudeColorScheme'];
  bypassPermissions: boolean;
  cols: number;
  rows: number;
};

export type QuotaSessionReopenExecutorResult = {
  ok: boolean;
  incompatible?: boolean;
  message?: string;
};

export type QuotaSessionsManagerDependencies = {
  listLivePtys?: () => Iterable<[string, PtySessionEntry]>;
  isPtyBusy?: (entry: PtySessionEntry, nowMs: number) => boolean;
  isPtyTyping?: (entry: PtySessionEntry, nowMs: number) => boolean;
  getAgentDisplayName?: (agentId: string) => string | null;
  getAgentRecord?: (agentId: string) => QuotaBoundAgentRecord | null;
  getBoundResumeRecord?: (agentId: string, provider: string) => { sessionId: string; transcriptPath?: string | null } | null;
  resolveTranscriptPath?: (provider: QuotaPoolProviderId, sessionId: string, cwd: string) => Promise<string | null> | string | null;
  checkClaudeTranscript?: (cwd: string, sessionId: string) => boolean;
  getCurrentActiveMeta?: () => Promise<QuotaActiveAccountMeta> | QuotaActiveAccountMeta;
  stopAndRespawnPty?: (
    entry: PtySessionEntry,
    input: QuotaSessionReopenExecutorInput,
  ) => Promise<QuotaSessionReopenExecutorResult>;
  shellDependencies?: ShellWebSocketDependencies;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  reopenVerifyMs?: number;
  now?: () => Date;
};

const DEFAULT_REOPEN_VERIFY_MS = 450;

/** Per-ptyKey in-flight lock preventing concurrent direct calls from double-stopping the same terminal. */
const inFlightReopenPtyKeys = new Set<string>();

const FATAL_RESUME_INCOMPATIBLE_PATTERN =
  /(?:-32600|model_provider|provider\s+['"`]?[^\s'"`]+['"`]?\s+not\s+found|unknown\s+provider|cannot\s+resume|failed\s+to\s+resume|session\s+[^\n]*not\s+found|conversation\s+[^\n]*not\s+found|invalid\s+encrypted|thinking\s+block)/i;

function resolveEffectiveSessionId(entry: PtySessionEntry): string | null {
  const candidate = entry.providerSessionId?.trim()
    || entry.sessionId?.trim()
    || entry.pendingClaudeSessionId?.trim()
    || '';
  return candidate || null;
}

function defaultGetAgentRecord(agentId: string): QuotaBoundAgentRecord | null {
  try {
    const agent = workbenchAgentsDb.getAgent(agentId);
    if (!agent) return null;
    return {
      id: agent.id,
      name: agent.name ?? null,
      nodeId: agent.nodeId ?? null,
      provider: agent.provider ?? null,
      sessionId: agent.sessionId ?? null,
      status: agent.status ?? null,
      model: agent.model ?? null,
      workspaceDir: agent.workspaceDir ?? null,
    };
  } catch {
    return null;
  }
}

function defaultGetAgentDisplayName(agentId: string): string | null {
  return defaultGetAgentRecord(agentId)?.name?.trim() || null;
}

function defaultGetBoundResumeRecord(
  agentId: string,
  provider: string,
): { sessionId: string; transcriptPath?: string | null } | null {
  try {
    return workbenchAgentsDb.getBoundResumeRecord(agentId, provider) ?? null;
  } catch {
    return null;
  }
}

async function defaultResolveTranscriptPath(
  provider: QuotaPoolProviderId,
  sessionId: string,
  cwd: string,
  options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): Promise<string | null> {
  try {
    const adapter = getProviderAdapter(provider);
    if (!adapter?.resolveTranscriptPath) return null;
    return (await adapter.resolveTranscriptPath(sessionId, cwd, options)) ?? null;
  } catch {
    return null;
  }
}

function readTranscriptFileStat(file: string | null): { mtimeMs: number; size: number } | null {
  if (!file || !path.isAbsolute(file)) return null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return null;
    fs.accessSync(file, fs.constants.R_OK);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return null;
  }
}

function pickNewerTranscriptPath(
  primary: string | null,
  candidate: string | null,
): string | null {
  const primaryStat = readTranscriptFileStat(primary);
  const candidateStat = readTranscriptFileStat(candidate);
  if (!primaryStat) return candidateStat ? candidate : primary ?? candidate;
  if (!candidateStat) return primary;
  if (
    candidateStat.mtimeMs > primaryStat.mtimeMs
    || (candidateStat.mtimeMs === primaryStat.mtimeMs && candidateStat.size > primaryStat.size)
  ) {
    return candidate;
  }
  return primary;
}

function isLiveEntryForProvider(entry: PtySessionEntry, provider: QuotaPoolProviderId): boolean {
  return (
    entry.provider.trim().toLowerCase() === provider
    && !entry.exited
    && !entry.hibernating
  );
}

function computeNeedsReopen(
  entry: PtySessionEntry,
  active: QuotaActiveAccountMeta,
  lastSwitch: QuotaLastSwitchRecord | null,
): boolean {
  const hasIdentityChange = Boolean(
    active.activeIdentityKey && entry.quotaIdentityKey !== active.activeIdentityKey,
  );
  if (hasIdentityChange) {
    return true;
  }
  if (
    active.selectionRevision !== undefined
    && entry.quotaAccountRevision != null
    && entry.quotaAccountRevision >= active.selectionRevision
    && entry.quotaAccountRevision <= active.revision
  ) {
    return false;
  }
  const hasExplicitAccountChange = Boolean(
    active.activeAccountId && entry.quotaAccountId !== active.activeAccountId,
  );
  if (hasExplicitAccountChange) {
    return true;
  }
  if (active.revision > 0 && entry.quotaAccountRevision !== active.revision) {
    if (lastSwitch !== null || (typeof entry.quotaAccountRevision === 'number' && entry.quotaAccountRevision !== active.revision)) {
      return true;
    }
  }
  return false;
}

function findCurrentEntryForKey(
  listLivePtys: () => Iterable<[string, PtySessionEntry]>,
  ptyKey: string,
): PtySessionEntry | null {
  for (const [k, entry] of listLivePtys()) {
    if (k === ptyKey) return entry;
  }
  return null;
}

function currentTranscript(file: string | null) {
  if (!file || !path.isAbsolute(file)) return null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size === 0) return null;
    fs.accessSync(file, fs.constants.R_OK);
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
  } catch {
    return null;
  }
}

/**
 * Builds an honest, read-only status summary of all live managed PTYs for one provider on this node.
 * Never fabricates updated status for long-lived processes launched under an older or untracked account.
 */
export function inspectProviderSessions(
  provider: QuotaPoolProviderId,
  active: QuotaActiveAccountMeta,
  lastSwitch: QuotaLastSwitchRecord | null,
  deps: QuotaSessionsManagerDependencies = {},
): QuotaProviderSessionSummary {
  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const entries = deps.listLivePtys ? deps.listLivePtys() : ptySessionsMap.entries();
  const isBusy = deps.isPtyBusy ?? ((entry, now) => isManagedPtyBusy(entry, { now }));
  const isTyping = deps.isPtyTyping ?? ((entry, now) => isUserTypingActive(entry, now));
  const resolveAgentName = deps.getAgentDisplayName ?? defaultGetAgentDisplayName;

  const sessions: QuotaProviderSessionItemStatus[] = [];
  const skippedSessions: QuotaSkippedSessionItem[] = [];
  let staleCount = 0;
  let idleReopenableCount = 0;
  let busyCount = 0;
  let draftCount = 0;
  let nonResumableCount = 0;

  const liveEntries: Array<[string, PtySessionEntry]> = [];
  const sessionIdCounts = new Map<string, number>();
  for (const [ptyKey, entry] of entries) {
    if (!isLiveEntryForProvider(entry, provider)) continue;
    liveEntries.push([ptyKey, entry]);
    const sid = resolveEffectiveSessionId(entry);
    if (sid) {
      sessionIdCounts.set(sid, (sessionIdCounts.get(sid) ?? 0) + 1);
    }
  }

  for (const [ptyKey, entry] of liveEntries) {
    const sessionId = resolveEffectiveSessionId(entry);
    const agentName = entry.agentId ? resolveAgentName(entry.agentId) : null;
    const busy = isBusy(entry, nowMs);
    const hasDraft = Boolean(entry.hasUnsubmittedUserInput || isTyping(entry, nowMs));
    const sharedSession = Boolean(sessionId && (sessionIdCounts.get(sessionId) ?? 0) > 1);
    const externalLocked = Boolean(entry.externalLockDetected);
    const needsReopen = computeNeedsReopen(entry, active, lastSwitch);

    let blockedReason: QuotaSessionReopenSkipReason | null = null;
    if (!needsReopen) {
      blockedReason = 'already_on_target_account';
    } else if (sharedSession) {
      blockedReason = 'shared_session';
    } else if (busy) {
      blockedReason = 'busy';
    } else if (entry.hasUnsubmittedUserInput) {
      blockedReason = 'has_draft';
    } else if (hasDraft) {
      blockedReason = 'user_typing';
    } else if (externalLocked) {
      blockedReason = 'external_locked';
    } else if (!sessionId) {
      blockedReason = 'untracked_session_id';
    }

    const canReopenNow = needsReopen && blockedReason === null;
    if (needsReopen) {
      staleCount += 1;
      if (canReopenNow) {
        idleReopenableCount += 1;
      } else if (blockedReason === 'shared_session') {
        nonResumableCount += 1;
        skippedSessions.push({
          ptyKey,
          sessionId,
          agentId: entry.agentId ?? null,
          agentName,
          reason: 'shared_session',
          canReopenWhenIdle: false,
        });
      } else if (busy) {
        busyCount += 1;
        skippedSessions.push({
          ptyKey,
          sessionId,
          agentId: entry.agentId ?? null,
          agentName,
          reason: 'busy',
          canReopenWhenIdle: Boolean(sessionId),
        });
      } else if (hasDraft) {
        draftCount += 1;
        skippedSessions.push({
          ptyKey,
          sessionId,
          agentId: entry.agentId ?? null,
          agentName,
          reason: 'draft',
          canReopenWhenIdle: Boolean(sessionId),
        });
      } else {
        nonResumableCount += 1;
      }
    }

    sessions.push({
      ptyKey,
      agentId: entry.agentId ?? null,
      agentName,
      taskId: entry.taskId ?? null,
      sessionId,
      cwd: entry.projectPath ?? null,
      launchedAccountId: entry.quotaAccountId ?? null,
      launchedIdentityKey: entry.quotaIdentityKey ?? null,
      launchedRevision: entry.quotaAccountRevision ?? null,
      needsReopen,
      busy,
      hasDraft,
      canReopenNow,
      blockedReason,
    });
  }

  return {
    liveTotal: sessions.length,
    staleCount,
    idleReopenableCount,
    busyCount,
    draftCount,
    nonResumableCount,
    pendingSwitchBanner: Boolean(lastSwitch && staleCount > 0),
    targetAccountLabel: active.activeAccountLabel ?? lastSwitch?.targetAccountLabel ?? null,
    previousAccountId: lastSwitch?.previousAccountId ?? null,
    previousAccountLabel: lastSwitch?.previousAccountLabel ?? null,
    skippedSessions,
    sessions,
  };
}

async function defaultStopAndRespawnPty(
  oldEntry: PtySessionEntry,
  input: QuotaSessionReopenExecutorInput,
  shellDependencies: ShellWebSocketDependencies,
  verifyMs: number,
): Promise<QuotaSessionReopenExecutorResult> {
  // Gracefully stop the old idle, draft-free PTY without touching DB agent bindings or transcripts.
  oldEntry.hibernating = true;
  oldEntry.busyStartedAt = null;
  cleanupSessionResources(oldEntry);
  ptySessionsMap.delete(input.ptyKey);

  const attachedWs = oldEntry.ws;
  oldEntry.ws = null;
  if (attachedWs && attachedWs.readyState === WebSocket.OPEN) {
    try {
      attachedWs.close(1000, 'Account switched; reopening session');
    } catch {
      // Ignore WS close errors.
    }
  }
  try {
    killPtyProcessTree(oldEntry.pty);
  } catch {
    // Best-effort process cleanup.
  }

  let spawned: PtySessionEntry;
  try {
    const result = spawnManagedPtyEntry({
      ptyKey: input.ptyKey,
      message: {
        type: 'init',
        provider: input.provider,
        projectPath: input.cwd,
        sessionId: input.sessionId,
        hasSession: true,
        trackNewSession: false,
        bypassPermissions: input.bypassPermissions,
        cols: input.cols,
        rows: input.rows,
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.colorScheme ? { colorScheme: input.colorScheme } : {}),
      },
      resolvedProjectPath: input.cwd,
      displayProjectPath: input.cwd,
      provider: input.provider,
      sessionId: input.sessionId,
      resumeSessionId: input.sessionId,
      colorScheme: input.colorScheme,
      isLoginCommand: false,
      ws: null,
      taskId: input.taskId,
      agentId: input.agentId,
      dependencies: shellDependencies,
    });
    spawned = result.sessionEntry;
    ptySessionsMap.set(input.ptyKey, spawned);
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : '原号重开失败';
    const incompatible = FATAL_RESUME_INCOMPATIBLE_PATTERN.test(rawMsg) || rawMsg.includes('不可读');
    return {
      ok: false,
      incompatible,
      message: redactQuotaSecrets(rawMsg),
    };
  }

  if (verifyMs <= 0) {
    return { ok: true };
  }

  let capturedErrorText = '';
  const onChunk = (chunk: string) => {
    if (capturedErrorText.length < 4096) {
      capturedErrorText += chunk;
    }
  };
  spawned.onDataHooks.add(onChunk);

  await new Promise<void>((resolve) => {
    const deadline = Date.now() + verifyMs;
    const poll = () => {
      if (spawned.exited || FATAL_RESUME_INCOMPATIBLE_PATTERN.test(capturedErrorText)) {
        resolve();
        return;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        resolve();
        return;
      }
      setTimeout(poll, Math.min(40, remaining));
    };
    setTimeout(poll, Math.min(40, verifyMs));
  });

  spawned.onDataHooks.delete(onChunk);

  if (ptySessionsMap.get(input.ptyKey) !== spawned) {
    return { ok: false, message: '重开期间终端已变更，请刷新后核对原会话。' };
  }
  const sawIncompatible = FATAL_RESUME_INCOMPATIBLE_PATTERN.test(capturedErrorText);
  if (spawned.exited || sawIncompatible) {
    if (!spawned.exited) {
      spawned.hibernating = true;
      cleanupSessionResources(spawned);
      ptySessionsMap.delete(input.ptyKey);
      try {
        killPtyProcessTree(spawned.pty);
      } catch {
        // Best-effort cleanup of failed resume process.
      }
    }
    return {
      ok: false,
      incompatible: sawIncompatible,
      message: sawIncompatible
        ? '当前账号与原会话不兼容，无法按原号续接；已保留原会话绑定，请切回原账号恢复'
        : '原会话重开后异常退出；已保留原会话绑定，请重试或切回原账号',
    };
  }

  return { ok: true };
}

/**
 * Manually and safely reopens eligible idle, draft-free sessions on their original sessionId
 * under the newly activated account.
 *
 * Hard safety guarantees:
 * - Per-ptyKey in-flight mutex prevents concurrent duplicate stops/reopens.
 * - Never interrupts busy, draft-holding, user-typing, or externally locked sessions.
 * - Re-verifies process identity, live state, busy/draft/lock, agent binding, account revision,
 *   managed launch env health, and shell dependencies IMMEDIATELY AFTER async prechecks and
 *   BEFORE stopping the old PTY.
 * - Never silently creates a new session, rewrites history, or clears original bindings.
 */
export async function reopenProviderSessions(options: {
  nodeId: string;
  provider: QuotaPoolProviderId;
  ptyKeys?: readonly string[];
  agentIds?: readonly string[];
  active: QuotaActiveAccountMeta;
  lastSwitch: QuotaLastSwitchRecord | null;
  vault?: QuotaAccountVaultPort | null;
  deps?: QuotaSessionsManagerDependencies;
}): Promise<QuotaSessionReopenResponse> {
  const { nodeId, provider, active, lastSwitch, vault } = options;
  const deps = options.deps ?? {};
  const listLivePtys = deps.listLivePtys ?? (() => ptySessionsMap.entries());
  const isBusy = deps.isPtyBusy ?? ((entry, now) => isManagedPtyBusy(entry, { now }));
  const isTyping = deps.isPtyTyping ?? ((entry, now) => isUserTypingActive(entry, now));
  const resolveAgentRecord = deps.getAgentRecord ?? defaultGetAgentRecord;
  const resolveAgentName = deps.getAgentDisplayName ?? defaultGetAgentDisplayName;
  const resolveBoundRecord = deps.getBoundResumeRecord ?? defaultGetBoundResumeRecord;
  const pathOptions = deps.homeDir || deps.env
    ? {
        ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
        ...(deps.env ? { env: deps.env } : {}),
      }
    : undefined;
  const resolveTranscript =
    deps.resolveTranscriptPath ?? ((p, sid, c) => defaultResolveTranscriptPath(p, sid, c, pathOptions));
  const checkClaudeTranscript =
    deps.checkClaudeTranscript ?? ((cwd, sid) => hasClaudeSessionTranscript(cwd, sid, pathOptions));
  const nowFn = deps.now ?? (() => new Date());

  const entries = [...listLivePtys()];

  const filterPtyKeys = options.ptyKeys?.length
    ? new Set(options.ptyKeys.map((k) => k.trim()).filter(Boolean))
    : null;
  const filterAgentIds = options.agentIds?.length
    ? new Set(options.agentIds.map((a) => a.trim()).filter(Boolean))
    : null;

  const rollbackAccountId = lastSwitch?.previousAccountId ?? null;
  const rollbackAccountLabel = lastSwitch?.previousAccountLabel ?? null;
  const canRollback = Boolean(rollbackAccountId && rollbackAccountId !== active.activeAccountId);

  const results: QuotaSessionReopenItemResult[] = [];
  const summary = {
    reopened: 0,
    skippedBusy: 0,
    skippedDraft: 0,
    skippedOther: 0,
    incompatible: 0,
    failed: 0,
  };

  const matchesAccount = (state: Pick<QuotaActiveAccountMeta, 'revision' | 'activeAccountId' | 'activeIdentityKey'>) =>
    state.revision === active.revision && state.activeAccountId === active.activeAccountId
    && state.activeIdentityKey === active.activeIdentityKey;

  for (const [ptyKey, entry] of entries) {
    if (!isLiveEntryForProvider(entry, provider)) continue;
    if (filterPtyKeys && !filterPtyKeys.has(ptyKey)) continue;
    if (filterAgentIds && (!entry.agentId || !filterAgentIds.has(entry.agentId))) continue;

    const sessionId = resolveEffectiveSessionId(entry);
    const agentId = entry.agentId ?? null;
    const agentName = agentId ? resolveAgentName(agentId) : null;
    const { pty, projectPath: cwd, lastUserInputAt } = entry;
    const finish = (
      outcome: QuotaSessionReopenItemResult['outcome'], reason: QuotaSessionReopenSkipReason | null,
      message: string, bindingPreserved = true,
    ) => {
      const rollback = canRollback && (outcome === 'failed' || outcome === 'incompatible');
      results.push({
        ptyKey, agentId, agentName, sessionId, outcome, reason, message, bindingPreserved,
        canRollback: rollback, rollbackAccountId: rollback ? rollbackAccountId : null,
      });
      if (outcome === 'reopened') summary.reopened++;
      else if (outcome === 'skipped_busy') summary.skippedBusy++;
      else if (outcome === 'skipped_draft') summary.skippedDraft++;
      else if (outcome === 'failed') summary.failed++;
      else if (outcome === 'incompatible') summary.incompatible++;
      else summary.skippedOther++;
    };

    const hasSharedSessionConflict = () => {
      if (!sessionId) return false;
      let count = 0;
      for (const [, other] of listLivePtys()) {
        if (!isLiveEntryForProvider(other, provider)) continue;
        if (resolveEffectiveSessionId(other) === sessionId) {
          count += 1;
          if (count > 1) return true;
        }
      }
      return false;
    };

    const canStop = () => {
      const now = nowFn().getTime();
      const current = findCurrentEntryForKey(listLivePtys, ptyKey);
      if (current !== entry || current.pty !== pty || !isLiveEntryForProvider(current, provider)
        || current.projectPath !== cwd || (current.agentId ?? null) !== agentId
        || resolveEffectiveSessionId(current) !== sessionId) {
        finish('failed', 'reopen_failed', '原终端或会话已变更，已取消重开。');
      } else if (hasSharedSessionConflict()) {
        finish('skipped_shared_session', 'shared_session', '同一会话正由多个终端共享打开，已跳过重开以避免并发写坏记录。');
      } else if (entry.pendingInjection || isBusy(entry, now)) {
        finish('skipped_busy', 'busy', '会话正在运行，已跳过。');
      } else if (entry.hasUnsubmittedUserInput || entry.lastUserInputAt !== lastUserInputAt || isTyping(entry, now)) {
        finish('skipped_draft', entry.hasUnsubmittedUserInput ? 'has_draft' : 'user_typing', '终端存在草稿或收到输入，已跳过。');
      } else if (entry.externalLockDetected) {
        finish('skipped_locked', 'external_locked', '会话处于外部锁定状态，已跳过。');
      } else {
        return true;
      }
      return false;
    };

    const bindingMatches = (agent: QuotaBoundAgentRecord | null) => {
      if (!agentId) return true;
      if (!agent || agent.id !== agentId || agent.status !== 'active' || agent.provider !== provider
        || !agent.nodeId || (agent.nodeId !== 'local' && agent.nodeId !== nodeId)
        || agent.sessionId !== sessionId || (agent.workspaceDir && path.relative(agent.workspaceDir, cwd))) return false;
      const history = resolveBoundRecord(agentId, provider);
      return !history || history.sessionId === sessionId;
    };
    const readAgent = () => agentId ? resolveAgentRecord(agentId) : null;
    if (!computeNeedsReopen(entry, active, lastSwitch) || inFlightReopenPtyKeys.has(ptyKey)) {
      finish('skipped_already_active', 'already_on_target_account', '该终端已应用目标账号或正在重开。');
      continue;
    }
    if (!canStop()) continue;
    if (!sessionId || validateSafeSessionId(sessionId) !== sessionId) {
      finish('incompatible', 'untracked_session_id', '无法确认原会话编号，已保留原进程。');
      continue;
    }
    if (!vault?.checkSessionResumeCompatibility || (!deps.stopAndRespawnPty && !deps.shellDependencies?.resolveProviderSessionId)) {
      finish('failed', 'reopen_failed', '无法检查续接能力或缺少启动依赖，已保留原进程。');
      continue;
    }

    inFlightReopenPtyKeys.add(ptyKey);
    let started = false;
    try {
      if (!bindingMatches(readAgent())) {
        finish('incompatible', 'transcript_unreadable', '无法核实本机员工和原会话绑定，已取消重开。', false);
        continue;
      }
      const historyPath = () => agentId ? resolveBoundRecord(agentId, provider)?.transcriptPath ?? null : null;
      const initialHistory = historyPath();
      const resolvedTranscript = isDirectoryIsolatedProvider(provider) || !initialHistory
        ? await resolveTranscript(provider, sessionId, cwd)
        : null;
      const transcriptPath = isDirectoryIsolatedProvider(provider)
        ? pickNewerTranscriptPath(initialHistory, resolvedTranscript)
        : (initialHistory || resolvedTranscript);
      const fingerprint = currentTranscript(transcriptPath);
      if (!fingerprint || (provider === 'claude' && !checkClaudeTranscript(cwd, sessionId))) {
        finish('incompatible', 'transcript_unreadable', '原会话记录不可读，已保留原进程。');
        continue;
      }
      const compat = await vault.checkSessionResumeCompatibility({
        provider, sessionId, cwd, transcriptPath,
        previousAccountId: rollbackAccountId, targetAccountId: active.activeAccountId,
      });
      if (!compat.compatible) {
        finish('incompatible', 'resume_incompatible', redactQuotaSecrets(
          compat.message || '目标账号无法续接原会话，已保留原进程，可切回原账号。'));
        continue;
      }

      // Do all asynchronous checks before entering the final synchronous section.
      const latest = await (deps.getCurrentActiveMeta?.() ?? vault.getProviderPoolState(provider));
      if (!matchesAccount(latest)) {
        finish('failed', 'reopen_failed', '检查期间目标账号已变化，已保留原进程，请刷新。');
        continue;
      }
      if (!canStop()) continue;
      const readLaunch = () => sanitizeLaunchEnvPatch(vault.getLaunchEnv(provider));
      const target = readLaunch();
      const launchMatches = (snapshot: ReturnType<typeof readLaunch>) =>
        snapshot.accountId === active.activeAccountId && snapshot.identityKey === active.activeIdentityKey
        && snapshot.revision === active.revision && snapshot.kind === target.kind && snapshot.model === target.model;
      if (!launchMatches(target) || !target.identityKey) {
        finish('failed', 'reopen_failed', '当前启动身份与目标不符，已保留原进程，请刷新。');
        continue;
      }
      const before = readAgent();
      const model = before?.model;
      if (provider === 'codex' && target.accountId != null) {
        try {
          prepareManagedCodexLaunch(target, model, true, deps.shellDependencies?.resolveCodexCommandLine);
        } catch (error) {
          const message = error instanceof Error ? error.message : '请核对 Codex 模型和 CLI 版本。';
          finish('incompatible', 'resume_incompatible', redactQuotaSecrets(message));
          continue;
        }
      }
      // Another server may switch accounts during the CLI probe. No await between
      // this point and the synchronous handoff to the executor.
      const sameAccount = launchMatches(readLaunch());
      const owner = readAgent();
      if (!bindingMatches(owner) || owner?.model !== model) {
        finish('incompatible', 'transcript_unreadable', '员工、模型或原会话绑定已变化，已取消重开。', false);
        continue;
      }
      if (!sameAccount || !inFlightReopenPtyKeys.has(ptyKey) || historyPath() !== initialHistory
        || currentTranscript(transcriptPath) !== fingerprint) {
        finish('failed', 'reopen_failed', '账号或原会话记录已变化，已保留原进程，请刷新重试。');
        continue;
      }
      if (!canStop()) continue;
      if (isDirectoryIsolatedProvider(provider) && transcriptPath) {
        const targetConfigDir = provider === 'codex'
          ? (target.set.CODEX_HOME || resolveCodexHomeDir(pathOptions))
          : (target.set.CLAUDE_CONFIG_DIR || resolveClaudeConfigDir(pathOptions));
        if (targetConfigDir) {
          copyTranscriptToManagedDirIfNeeded({
            provider,
            targetConfigDir,
            transcriptPath,
            sessionId,
            cwd,
          });
        }
      }
      const input: QuotaSessionReopenExecutorInput = {
        ptyKey, provider, sessionId, cwd, agentId, taskId: entry.taskId ?? null,
        colorScheme: entry.claudeColorScheme ?? null, bypassPermissions: Boolean(entry.bypassPermissions),
        cols: entry.termCols ?? 80, rows: entry.termRows ?? 24,
      };
      started = true;
      const result = deps.stopAndRespawnPty
        ? await deps.stopAndRespawnPty(entry, input)
        : await defaultStopAndRespawnPty(entry, input, deps.shellDependencies!, deps.reopenVerifyMs ?? DEFAULT_REOPEN_VERIFY_MS);
      if (!result.ok) {
        finish(result.incompatible ? 'incompatible' : 'failed', result.incompatible ? 'resume_incompatible' : 'reopen_failed',
          redactQuotaSecrets(result.message || '原号重开失败，请重试或切回原账号。'), bindingMatches(readAgent()));
        continue;
      }

      // The executor can outlive a binding, a switch or even its replacement PTY.
      const spawned = findCurrentEntryForKey(listLivePtys, ptyKey);
      const spawnedProcess = spawned?.pty;
      const actual = await (deps.getCurrentActiveMeta?.() ?? vault.getProviderPoolState(provider));
      const stillActive = matchesAccount(actual) && launchMatches(readLaunch());
      const verifiedOwner = readAgent();
      const preserved = bindingMatches(verifiedOwner);
      const replacement = findCurrentEntryForKey(listLivePtys, ptyKey);
      if (!preserved || verifiedOwner?.model !== model || !stillActive || !replacement
        || replacement !== spawned || !spawnedProcess || replacement.pty !== spawnedProcess
        || replacement === entry || replacement.pty === pty || !isLiveEntryForProvider(replacement, provider)
        || (replacement.agentId ?? null) !== agentId || replacement.projectPath !== cwd
        || resolveEffectiveSessionId(replacement) !== sessionId
        || replacement.quotaAccountId !== active.activeAccountId
        || replacement.quotaIdentityKey !== active.activeIdentityKey
        || replacement.quotaAccountRevision !== active.revision) {
        finish('failed', 'reopen_failed', '重开后无法核实目标账号和原会话，请刷新检查或切回原账号。', preserved);
        continue;
      }
      finish('reopened', null, '已按原会话号重开并核实目标账号。');
    } catch {
      finish('failed', 'reopen_failed', started
        ? '重开结果无法确认，请检查原会话和当前账号。'
        : '无法核实启动状态，请检查账号、密钥环和原会话后重试。', !started);
    } finally {
      inFlightReopenPtyKeys.delete(ptyKey);
    }
  }

  const sessions = inspectProviderSessions(provider, active, lastSwitch, deps);
  const ok = summary.failed === 0 && summary.incompatible === 0;

  return {
    ok,
    nodeId,
    provider,
    activeAccountId: active.activeAccountId,
    revision: active.revision,
    summary,
    results,
    sessions,
    skippedSessions: sessions.skippedSessions ?? [],
    canRollback: canRollback && (summary.incompatible > 0 || summary.failed > 0 || sessions.nonResumableCount > 0),
    rollbackAccountId: canRollback ? rollbackAccountId : null,
    rollbackAccountLabel: canRollback ? rollbackAccountLabel : null,
  };
}
