import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildSilentHandoffPrompt,
  prependLazyHandoffPrompt,
  readHandoffSource,
} from '@/modules/agents/index.js';
import { redactMcpActorTokens } from '@/modules/auth/index.js';
import { workbenchAgentsDb } from '@/modules/database/index.js';
import {
  getProviderAdapter,
  readAgyConversationSummary,
  type ProviderDispatchProfile,
} from '@/modules/providers/index.js';
import {
  ensureClaudeProjectTrusted,
  hasClaudeSessionTranscript,
} from '@/modules/websocket/services/claude-project-trust.js';
import { ensureCodexProjectTrusted } from '@/modules/websocket/services/codex-project-trust.js';
import {
  clearHeadlessRunnerKeyAlias,
  findPendingHeadlessDispatch,
  getHeadlessRuntimeBridge,
  isHeadlessDispatchEnabled,
  isHeadlessProvider,
  isPendingHeadlessDispatchValid,
  registerHeadlessRunnerKeyAlias,
  releasePendingHeadlessDispatch,
  reservePendingHeadlessDispatch,
} from '@/modules/websocket/services/headless-bridge.js';
import {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  DISPATCH_READY_BRACKETED_PASTE,
  PINNED_COORDINATOR_TASK_ID,
  bindIndexedCodexShellSession,
  bindProviderSession,
  cleanupIdleUnboundDispatchPtys,
  emitManagedPtyLifecycle,
  evictHotPtys,
  findManagedPtyBySessionId,
  findReusableUnboundDispatchPty,
  isManagedPtyBusy,
  isUserTypingActive,
  prepareHeadlessAgentLaunchContext,
  ptySessionsMap,
  resolveMaxHotPtys,
  spawnManagedPtyEntry,
  verifyAgentIdentityForShellInit,
  type PtySessionEntry,
} from '@/modules/websocket/services/pty-pool.service.js';
import {
  SAFE_SESSION_ID_PATTERN,
  type ShellWebSocketDependencies,
} from '@/modules/websocket/services/shell-command-builder.js';
import { stripAnsiSequences } from '@/shared/utils.js';

export { BRACKETED_PASTE_END, BRACKETED_PASTE_START, buildSilentHandoffPrompt, prependLazyHandoffPrompt };

const DEFAULT_DISPATCH_SUBMIT_DELAY_MS = 80;
const DEFAULT_CLAUDE_DISPATCH_SUBMIT_DELAY_MS = 150;
const DEFAULT_CLAUDE_MULTILINE_SUBMIT_DELAY_MS = 250;
const MAX_CLAUDE_DISPATCH_SUBMIT_DELAY_MS = 600;
const DEFAULT_WINDOWS_CLAUDE_SUBMIT_DELAY_MS = 350;
const MAX_WINDOWS_CLAUDE_DISPATCH_SUBMIT_DELAY_MS = 850;
const DEFAULT_POSIX_MULTILINE_SUBMIT_DELAY_MS = 180;
const MAX_POSIX_DISPATCH_SUBMIT_DELAY_MS = 400;
const DEFAULT_WINDOWS_DISPATCH_SUBMIT_DELAY_MS = 200;
const DEFAULT_WINDOWS_PASTE_CHUNK_CHARS = 256;
const DEFAULT_WINDOWS_PASTE_CHUNK_DELAY_MS = 12;
const DEFAULT_POSIX_LONG_PASTE_CHUNK_CHARS = 256;
const DEFAULT_POSIX_LONG_PASTE_CHUNK_DELAY_MS = 15;
const POSIX_LONG_PROMPT_THRESHOLD_CHARS = 256;
const CLAUDE_MULTILINE_CHUNK_THRESHOLD_CHARS = 128;
const DEFAULT_DISPATCH_READY_SETTLE_MS = 250;
const DEFAULT_CLAUDE_READY_SETTLE_MS = 450;
const DEFAULT_WINDOWS_CLAUDE_READY_SETTLE_MS = 850;
const DEFAULT_WINDOWS_CLAUDE_PRE_TUI_IDLE_SETTLE_MS = 4500;
const DEFAULT_WINDOWS_CLAUDE_POST_SUBMIT_NUDGE_MS = 2200;
const DEFAULT_AGY_READY_SETTLE_MS = 350;
const DEFAULT_DISPATCH_IDLE_SETTLE_MS = 1200;
const DEFAULT_DISPATCH_MAX_WAIT_MS = 6000;
const DEFAULT_CLAUDE_MAX_WAIT_MS = 12_000;
const DEFAULT_AGY_MAX_WAIT_MS = 20_000;

const AGY_INPUT_READY_REGEX = /\?\s*for shortcuts/i;
const AGY_LOADING_STATUS_REGEX =
  /(?:Signing in\.\.\.|Accessing workspace:|Loading conversation|Authenticating\.\.\.)/i;
const AGY_TRUST_PROMPT_REGEX = /Do you trust the contents of this (?:project|folder|workspace)/i;
const CLAUDE_TRUST_PROMPT_REGEX =
  /(?:Do you trust the files in this folder|Is this a project you created or one you trust|Yes,\s*I trust this folder)/i;
const CLAUDE_AUTO_MODE_MODAL_REGEX =
  /(?:Make auto mode your default permission mode\?|No,\s*keep bypass permissions)/i;
const CLAUDE_INPUT_READY_REGEX =
  /(?:bypass permissions on|\?\s*for shortcuts|shift\+tab to cycle|Try\s+"[^"]+")/i;
const CLAUDE_BUSY_OUTPUT_REGEX =
  /(?:esc to interrupt|ctrl\+c to interrupt|thinking\.\.\.|compacting\.\.\.)/i;

const ADAPTER_DISPATCH_PROFILES: Partial<Record<DispatchProvider, ProviderDispatchProfile>> = {
  opencode: {
    inputReadyRegex: /(?:>\s*$|❯|›|\x1b\[\?2004h)/,
    busyOutputRegex: /(?:esc to (?:cancel|interrupt)|ctrl\+c to interrupt|thinking|generating)/i,
    readySettleMs: 700,
    submitDelayMs: 300,
    maxWaitMs: 35_000,
  },
  pi: {
    inputReadyRegex: /(?:>\s*$|❯|›|escape interrupt|\/ commands|\x1b\[\?2004h)/i,
    busyOutputRegex: /(?:working\.\.\.|thinking\.\.\.|esc to abort)/i,
    readySettleMs: 500,
    submitDelayMs: 250,
    maxWaitMs: 30_000,
  },
  gemini: {
    inputReadyRegex: /(?:>\s*$|❯|›|\x1b\[\?2004h)/,
    busyOutputRegex: /(?:esc to cancel|ctrl\+c to cancel|thinking|working|responding)/i,
    readySettleMs: 700,
    submitDelayMs: 300,
    maxWaitMs: 35_000,
  },
};

function resolveAdapterDispatchProfile(provider: string): ProviderDispatchProfile | null {
  const normalized = provider.trim().toLowerCase() as DispatchProvider;
  const adapter = getProviderAdapter(normalized) as
    | ({ dispatchProfile?: ProviderDispatchProfile } | null)
    | undefined;
  if (adapter?.dispatchProfile) {
    return adapter.dispatchProfile;
  }
  return ADAPTER_DISPATCH_PROFILES[normalized] ?? null;
}

export type DispatchProvider = 'agy' | 'codex' | 'claude' | 'opencode' | 'pi' | 'gemini';

export type DispatchManagedPtyTiming = {
  submitDelayMs?: number;
  readySettleMs?: number;
  idleSettleMs?: number;
  maxWaitMs?: number;
  busyGraceMs?: number;
  platform?: NodeJS.Platform;
  pasteChunkChars?: number;
  pasteChunkDelayMs?: number;
  /**
   * Optional post-submit Enter confirmation delay for cold-start Claude PTYs.
   * Defaults to 2200ms on Windows cold-starts and 0 (disabled) on POSIX unless set.
   */
  postSubmitNudgeDelayMs?: number;
};

export type PtyInjectionAbortReason = 'exited' | 'hibernating' | 'external_locked' | 'timeout' | 'aborted';

export type DispatchManagedPtyInput = {
  taskId: string;
  agentId?: string;
  /** Group-chat channel ID currently being executed by this PTY dispatch (cleared on idle/exit). */
  activeChannelId?: string | null;
  /** Alias for `activeChannelId` for callers passing `channelId`. */
  channelId?: string | null;
  provider: DispatchProvider;
  prompt: string;
  sessionId?: string;
  /** A switch back must launch this exact native ID or fail before creating a fresh PTY. */
  requireResume?: boolean;
  cwd: string;
  addDirs?: string[];
  bypassPermissions?: boolean;
  cols?: number;
  rows?: number;
  onSessionBound?: (sessionId: string) => void;
  timing?: DispatchManagedPtyTiming;
  /** Skips automatic lazy handoff consumption (used by explicit silent handoff turns). */
  skipPendingHandoff?: boolean;
  /** Optional callback invoked if a queued injection aborts before writing to the PTY (e.g. exit/hibernate/lock/restart). */
  onInjectionAborted?: (reason?: PtyInjectionAbortReason) => void;
};

export type DispatchManagedPtyResult = {
  status: 'reused' | 'created' | 'busy';
  ptyKey: string | null;
  sessionId: string | null;
  provider: DispatchProvider;
  cwd: string;
  externalLocked?: boolean;
  dispatchedAt?: number;
  pendingInjection?: boolean;
};

export type NudgeManagedPtyEnterResult = {
  nudged: boolean;
  reason?: 'not_found' | 'pending_injection' | 'external_locked' | 'user_typing' | 'write_failed';
};

/**
 * Wraps a prompt in xterm bracketed paste delimiters and normalizes LF/CRLF to CR
 * (matching xterm.js paste behavior so Windows ConPTY + Kitty keyboard mode never turns LF into CSI 13;5u).
 */
export function formatBracketedPaste(prompt: string): string {
  const safe = prompt.replace(/\x1b\[201~/g, '').replace(/\r?\n/g, '\r');
  return `${BRACKETED_PASTE_START}${safe}${BRACKETED_PASTE_END}`;
}

function splitBracketedPasteChunks(prompt: string, chunkChars: number): string[] {
  const formatted = formatBracketedPaste(prompt);
  if (chunkChars <= 0) {
    return [formatted];
  }
  const safe = formatted.slice(BRACKETED_PASTE_START.length, formatted.length - BRACKETED_PASTE_END.length);
  if (safe.length <= chunkChars) {
    return [formatted];
  }
  const chunks: string[] = [];
  let offset = 0;
  while (offset < safe.length) {
    let end = Math.min(safe.length, offset + chunkChars);
    if (end < safe.length) {
      const lastCode = safe.charCodeAt(end - 1);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
        end += 1;
      }
    }
    chunks.push(safe.slice(offset, end));
    offset = end;
  }
  if (chunks.length === 1) {
    return [formatted];
  }
  chunks[0] = `${BRACKETED_PASTE_START}${chunks[0]}`;
  chunks[chunks.length - 1] = `${chunks[chunks.length - 1]}${BRACKETED_PASTE_END}`;
  return chunks;
}

export function resolvePasteInjectionTiming(
  timing?: DispatchManagedPtyTiming,
  context?: { provider?: string; prompt?: string; isColdStart?: boolean },
): {
  platform: NodeJS.Platform;
  submitDelayMs: number;
  pasteChunkChars: number;
  pasteChunkDelayMs: number;
} {
  const platform = timing?.platform ?? process.platform;
  const isWin32 = platform === 'win32';
  const isClaude = context?.provider === 'claude';
  const prompt = context?.prompt ?? '';
  const promptLength = prompt.length;
  const newlineCount = (prompt.match(/\r?\n/g) ?? []).length;
  const isMultiline = newlineCount > 0;
  const isLongPrompt = promptLength >= POSIX_LONG_PROMPT_THRESHOLD_CHARS;

  let defaultSubmitDelayMs: number;
  if (isWin32) {
    // ConPTY also needs time to finish a paste on a reused Codex PTY (e.g.
    // project onboarding immediately after welcome). Delay from the last chunk.
    if (context?.provider === 'codex') {
      const longPaste = promptLength >= DEFAULT_WINDOWS_PASTE_CHUNK_CHARS || /[\r\n]/.test(prompt);
      defaultSubmitDelayMs = longPaste ? 5000 : context.isColdStart ? 600 : DEFAULT_WINDOWS_DISPATCH_SUBMIT_DELAY_MS;
    } else if (isClaude && (isLongPrompt || isMultiline)) {
      defaultSubmitDelayMs = Math.min(
        MAX_WINDOWS_CLAUDE_DISPATCH_SUBMIT_DELAY_MS,
        Math.max(
          DEFAULT_WINDOWS_CLAUDE_SUBMIT_DELAY_MS,
          DEFAULT_WINDOWS_CLAUDE_SUBMIT_DELAY_MS + Math.floor(promptLength / 8) + newlineCount * 20,
        ),
      );
    } else if (isClaude) {
      defaultSubmitDelayMs = DEFAULT_WINDOWS_CLAUDE_SUBMIT_DELAY_MS;
    } else if (isLongPrompt || isMultiline) {
      defaultSubmitDelayMs = Math.min(
        MAX_POSIX_DISPATCH_SUBMIT_DELAY_MS,
        DEFAULT_WINDOWS_DISPATCH_SUBMIT_DELAY_MS + Math.floor(promptLength / 15) + newlineCount * 10,
      );
    } else {
      defaultSubmitDelayMs = DEFAULT_WINDOWS_DISPATCH_SUBMIT_DELAY_MS;
    }
  } else if (isClaude) {
    if (isMultiline || isLongPrompt) {
      defaultSubmitDelayMs = Math.min(
        MAX_CLAUDE_DISPATCH_SUBMIT_DELAY_MS,
        Math.max(
          DEFAULT_CLAUDE_MULTILINE_SUBMIT_DELAY_MS,
          DEFAULT_CLAUDE_MULTILINE_SUBMIT_DELAY_MS + Math.floor(promptLength / 8) + newlineCount * 20,
        ),
      );
    } else {
      defaultSubmitDelayMs = DEFAULT_CLAUDE_DISPATCH_SUBMIT_DELAY_MS;
    }
  } else if (isMultiline || isLongPrompt) {
    defaultSubmitDelayMs = Math.min(
      MAX_POSIX_DISPATCH_SUBMIT_DELAY_MS,
      Math.max(
        DEFAULT_POSIX_MULTILINE_SUBMIT_DELAY_MS,
        150 + Math.floor(promptLength / 12) + newlineCount * 15,
      ),
    );
  } else {
    defaultSubmitDelayMs = DEFAULT_DISPATCH_SUBMIT_DELAY_MS;
  }

  const submitDelayMs = timing?.submitDelayMs ?? defaultSubmitDelayMs;
  const shouldChunkPosix =
    !isWin32 && (isLongPrompt || (isClaude && isMultiline && promptLength >= CLAUDE_MULTILINE_CHUNK_THRESHOLD_CHARS));
  const pasteChunkChars =
    timing?.pasteChunkChars !== undefined
      ? Math.max(0, Math.floor(timing.pasteChunkChars))
      : isWin32
        ? DEFAULT_WINDOWS_PASTE_CHUNK_CHARS
        : shouldChunkPosix
          ? DEFAULT_POSIX_LONG_PASTE_CHUNK_CHARS
          : 0;
  const pasteChunkDelayMs =
    timing?.pasteChunkDelayMs !== undefined
      ? Math.max(0, Math.floor(timing.pasteChunkDelayMs))
      : isWin32
        ? DEFAULT_WINDOWS_PASTE_CHUNK_DELAY_MS
        : pasteChunkChars > 0
          ? DEFAULT_POSIX_LONG_PASTE_CHUNK_DELAY_MS
          : 0;
  return { platform, submitDelayMs, pasteChunkChars, pasteChunkDelayMs };
}

function scheduleColdStartClaudePostSubmitNudge(
  session: PtySessionEntry,
  completedAt: number,
  delayMs: number,
): void {
  if (delayMs <= 0 || session.provider !== 'claude') {
    return;
  }

  session.cancelPostSubmitNudge?.();

  let settled = false;
  let observedBusySignal = session.busyStartedAt !== null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let recentPlain = '';

  const cleanup = () => {
    if (settled) return;
    settled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    session.onDataHooks.delete(onPostSubmitChunk);
    if (session.cancelPostSubmitNudge === cleanup) {
      session.cancelPostSubmitNudge = undefined;
    }
  };

  const onPostSubmitChunk = (chunk: string) => {
    if (settled) return;
    recentPlain = `${recentPlain}${stripAnsiSequences(chunk)}`.slice(-1024);
    if (CLAUDE_BUSY_OUTPUT_REGEX.test(recentPlain) || session.busyStartedAt !== null) {
      observedBusySignal = true;
      cleanup();
    }
  };

  session.cancelPostSubmitNudge = cleanup;
  session.onDataHooks.add(onPostSubmitChunk);

  timer = setTimeout(() => {
    timer = null;
    const stillActive = ptySessionsMap.get(session.ptyKey) === session;
    const shouldSkip =
      settled
      || !stillActive
      || observedBusySignal
      || session.hibernating
      || session.externalLockDetected
      || session.pendingInjection
      || session.lastDispatchedAt !== completedAt
      || isUserTypingActive(session)
      || isManagedPtyBusy(session, { busyGraceMs: 0 });
    cleanup();
    if (shouldSkip) {
      return;
    }
    try {
      session.pty.write('\r');
      console.log(
        `[INFO] PTY dispatch cold-start post-submit Enter nudge ptyKey=${session.ptyKey} taskId=${session.taskId ?? '-'} delayMs=${delayMs}`,
      );
    } catch {
      // Ignore write failures if the PTY exited concurrently.
    }
  }, delayMs);
  timer.unref?.();
}

function injectBracketedPastePrompt(
  session: PtySessionEntry,
  prompt: string,
  timing?: DispatchManagedPtyTiming | number,
  options?: { isColdStart?: boolean; onAbortedBeforeWrite?: (reason?: PtyInjectionAbortReason) => void },
): () => void {
  session.cancelPostSubmitNudge?.();
  const resolvedTiming = resolvePasteInjectionTiming(
    typeof timing === 'number' ? { submitDelayMs: timing } : timing,
    { provider: session.provider, prompt, isColdStart: options?.isColdStart },
  );
  const { platform, submitDelayMs, pasteChunkChars, pasteChunkDelayMs } = resolvedTiming;
  const postSubmitNudgeDelayMs =
    typeof timing === 'object' && timing?.postSubmitNudgeDelayMs !== undefined
      ? Math.max(0, Math.floor(timing.postSubmitNudgeDelayMs))
      : options?.isColdStart && session.provider === 'claude' && platform === 'win32'
        ? DEFAULT_WINDOWS_CLAUDE_POST_SUBMIT_NUDGE_MS
        : 0;
  const chunks = splitBracketedPasteChunks(prompt, pasteChunkChars);

  let cancelled = false;
  let wroteFirstChunk = false;
  let abortedNotified = false;
  let chunkTimer: ReturnType<typeof setTimeout> | null = null;
  let submitTimer: ReturnType<typeof setTimeout> | null = null;

  const notifyAbortedBeforeWrite = (explicitReason?: PtyInjectionAbortReason) => {
    if (wroteFirstChunk || abortedNotified) return;
    abortedNotified = true;
    const reason: PtyInjectionAbortReason =
      explicitReason
      ?? (session.exited
        ? 'exited'
        : session.hibernating
          ? 'hibernating'
          : session.externalLockDetected
            ? 'external_locked'
            : 'aborted');
    try {
      options?.onAbortedBeforeWrite?.(reason);
    } catch {
      // Best-effort abort callback must never break cleanup.
    }
  };

  const finishInjection = () => {
    if (session.cancelPendingInjection === cancel) {
      session.cancelPendingInjection = undefined;
    }
    session.pendingInjection = false;
  };

  const cancel = () => {
    cancelled = true;
    if (chunkTimer) {
      clearTimeout(chunkTimer);
      chunkTimer = null;
    }
    if (submitTimer) {
      clearTimeout(submitTimer);
      submitTimer = null;
    }
    finishInjection();
    notifyAbortedBeforeWrite();
  };

  session.pendingInjection = true;
  session.cancelPendingInjection = cancel;

  const sendEnter = () => {
    submitTimer = null;
    if (
      cancelled
      || session.externalLockDetected
      || session.exited
      || session.hibernating
      || isUserTypingActive(session)
    ) {
      finishInjection();
      return;
    }
    try {
      session.pty.write('\r');
    } catch {
      finishInjection();
      return;
    }
    const completedAt = Date.now();
    session.lastDispatchedAt = completedAt;
    session.lastInjectionCompletedAt = completedAt;
    if (session.pendingClaudeSessionId) {
      const committedId = session.pendingClaudeSessionId;
      session.pendingClaudeSessionId = null;
      bindProviderSession(session, committedId);
    }
    if (session.provider === 'claude') {
      session.checkClaudeSessionDrift?.();
    }
    finishInjection();
    if (postSubmitNudgeDelayMs > 0) {
      scheduleColdStartClaudePostSubmitNudge(session, completedAt, postSubmitNudgeDelayMs);
    }
  };

  const scheduleEnter = () => {
    if (
      cancelled
      || session.externalLockDetected
      || session.exited
      || session.hibernating
      || isUserTypingActive(session)
    ) {
      finishInjection();
      return;
    }
    if (submitDelayMs <= 0) {
      sendEnter();
    } else {
      submitTimer = setTimeout(sendEnter, submitDelayMs);
      submitTimer.unref?.();
    }
  };

  const writeChunkAt = (index: number) => {
    chunkTimer = null;
    if (
      cancelled
      || session.externalLockDetected
      || session.exited
      || session.hibernating
      || isUserTypingActive(session)
    ) {
      finishInjection();
      notifyAbortedBeforeWrite();
      return;
    }
    try {
      session.pty.write(chunks[index]);
      wroteFirstChunk = true;
    } catch {
      finishInjection();
      notifyAbortedBeforeWrite();
      return;
    }
    if (index + 1 < chunks.length) {
      if (pasteChunkDelayMs <= 0) {
        writeChunkAt(index + 1);
      } else {
        chunkTimer = setTimeout(() => writeChunkAt(index + 1), pasteChunkDelayMs);
        chunkTimer.unref?.();
      }
      return;
    }
    scheduleEnter();
  };

  writeChunkAt(0);
  return cancel;
}

// A ConPTY can emit control bytes, a PowerShell title and even the Codex composer
// while the native session is still restoring. Only the model footer completes it.
const awaitingWindowsCodexSubmit = new WeakSet<PtySessionEntry>();

function needsWindowsCodexStartup(session: PtySessionEntry, timing?: DispatchManagedPtyTiming): boolean {
  return session.provider === 'codex' && session.lastInjectionCompletedAt == null
    && ((timing?.platform ?? process.platform) === 'win32' || awaitingWindowsCodexSubmit.has(session));
}

const CODEX_TRUST_PROMPT_DIAGNOSTIC_REGEX =
  /Do you trust the contents of this (?:directory|folder|project|workspace)/i;

// Match Codex footer effort + optional speed-tier tokens across 0.166–0.179+
// (e.g. `GPT-6.3-Astra ultra fast · D:\workbench\agents\agent-e70247`).
const CODEX_WINDOWS_FOOTER_WITH_PATH_REGEX =
  /(?:(?:gpt-[\w.-]+|o\d[\w.-]*|codex-[\w.-]+)(?:\s+(?:default|none|minimal|low|medium|high|xhigh|max|ultra|persistent|fast|ultrafast|priority|flex)){0,2}|[\w.-](?:\s+(?:default|none|minimal|low|medium|high|xhigh|max|ultra|persistent|fast|ultrafast|priority|flex)){1,2})\s*·\s*(?:\d+%\s*(?:context\s*)?(?:left|used)\s*·\s*)?(?:[a-z]:[\\/]|\\\\|\/|~|…)/i;

const CODEX_WINDOWS_FOOTER_NARROW_REGEX =
  /(?:gpt-[\w.-]+|o\d[\w.-]*|codex-[\w.-]+)(?:\s+(?:default|none|minimal|low|medium|high|xhigh|max|ultra|persistent|fast|ultrafast|priority|flex)){1,2}(?:\s*·\s*\d+%\s*(?:context\s*)?(?:left|used))?\s*$/i;

function createWindowsCodexReadiness() {
  let output = '';
  let composerSeen = false;
  let trustPromptSeen = false;
  const observe = (chunk: string): boolean => {
    output = (output + chunk).slice(-32_768);
    // Ignore complete and split OSC titles. ConPTY can position words with
    // cursor movement instead of spaces, including "Resuming session".
    const visible = output.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\|$)/g, '').replace(/\x1b\[\d*C/g, ' ');
    const text = stripAnsiSequences(visible);
    if (CODEX_TRUST_PROMPT_DIAGNOSTIC_REGEX.test(text)) {
      trustPromptSeen = true;
    }
    composerSeen ||= /›|\?\s*for\s*shortcuts/i.test(text);
    // A loading repaint overrides the entire frame, including a stale footer.
    // Do not match a directory component such as "qa-loading".
    if (/(?:^|[^\w./\\-])loading(?:\s|…|\.{3}|$)|resuming\s*session|esc\s*to\s*interrupt|shutting\s*down/i.test(text)) {
      output = '';
      return false;
    }
    if (!composerSeen) return false;
    // Require a path (optionally preceded by Codex 0.177.x context-left % badge) after
    // the separator so restored chat mentioning a model is not itself a footer.
    // Narrow layouts can show just model + effort/speed (optionally with context-left %).
    return CODEX_WINDOWS_FOOTER_WITH_PATH_REGEX.test(text)
      || /[\w./-]+\s*·\s*\d+%\s*(?:context\s*)?(?:left|used)\s*·\s*(?:[a-z]:[\\/]|\\\\|\/|~|…)/i.test(text)
      || CODEX_WINDOWS_FOOTER_NARROW_REGEX.test(text);
  };
  return {
    observe,
    getDiagnostics: () => ({ composerSeen, trustPromptSeen }),
  };
}

export function schedulePromptInjectionWhenReady(
  session: PtySessionEntry,
  promptOrResolver: string | (() => string | null),
  timing?: DispatchManagedPtyTiming,
  options?: {
    onAborted?: (reason?: PtyInjectionAbortReason) => void;
    prepare?: () => Promise<void>;
    onPreparationFailed?: () => void;
  },
): void {
  const USER_TYPING_DEFER_POLL_MS = 200;
  const normalizedProvider = session.provider.trim().toLowerCase();
  const isAgy = normalizedProvider === 'agy';
  const isClaude = normalizedProvider === 'claude';
  const adapterProfile = !isAgy && !isClaude ? resolveAdapterDispatchProfile(normalizedProvider) : null;
  const platform = timing?.platform ?? process.platform;
  const windowsCodex = needsWindowsCodexStartup(session, timing);
  const codexReadiness = windowsCodex ? createWindowsCodexReadiness() : null;
  const observeCodex = codexReadiness ? codexReadiness.observe : null;
  let codexReady = false;
  const isWin32Claude = isClaude && platform === 'win32';
  const effectiveTiming: DispatchManagedPtyTiming | undefined =
    adapterProfile && timing?.submitDelayMs === undefined
      ? { ...timing, submitDelayMs: adapterProfile.submitDelayMs }
      : timing;
  const readySettleMs =
    timing?.readySettleMs
    ?? (isAgy
      ? DEFAULT_AGY_READY_SETTLE_MS
      : isWin32Claude
        ? DEFAULT_WINDOWS_CLAUDE_READY_SETTLE_MS
        : isClaude
          ? DEFAULT_CLAUDE_READY_SETTLE_MS
          : adapterProfile
            ? adapterProfile.readySettleMs
            : DEFAULT_DISPATCH_READY_SETTLE_MS);
  const idleSettleMs = timing?.idleSettleMs ?? DEFAULT_DISPATCH_IDLE_SETTLE_MS;
  const preTuiClaudeIdleSettleMs =
    timing?.idleSettleMs ?? (isWin32Claude ? DEFAULT_WINDOWS_CLAUDE_PRE_TUI_IDLE_SETTLE_MS : idleSettleMs);
  const maxWaitMs =
    timing?.maxWaitMs
    ?? (windowsCodex
      ? 30_000
      : isAgy
        ? DEFAULT_AGY_MAX_WAIT_MS
        : isClaude
          ? DEFAULT_CLAUDE_MAX_WAIT_MS
          : adapterProfile
            ? adapterProfile.maxWaitMs
            : DEFAULT_DISPATCH_MAX_WAIT_MS);

  let done = false;
  let abortedNotified = false;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let deferTimer: ReturnType<typeof setTimeout> | null = null;
  let trustConfirmTimer: ReturnType<typeof setTimeout> | null = null;
  let modalStepTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelSubmit: (() => void) | null = null;
  let agyRecentPlain = '';
  let agyReadyDetected = false;
  let adapterRecentPlain = '';
  let adapterReadyDetected = false;
  let trustPromptConfirmed = false;
  let claudeRecentPlain = '';
  let claudeInputReadySeen = false;
  let claudeAutoModeDismissed = false;
  let claudeModalDismissing = false;
  let claudeWaitingForPostModalPrompt = false;

  const resolveAbortReason = (explicitReason?: PtyInjectionAbortReason): PtyInjectionAbortReason =>
    explicitReason
    ?? (session.exited
      ? 'exited'
      : session.hibernating
        ? 'hibernating'
        : session.externalLockDetected
          ? 'external_locked'
          : 'aborted');

  const notifyAborted = (explicitReason?: PtyInjectionAbortReason) => {
    if (abortedNotified) return;
    abortedNotified = true;
    const reason = resolveAbortReason(explicitReason);
    try {
      options?.onAborted?.(reason);
    } catch {
      // Best-effort abort callback must never break PTY lifecycle.
    }
  };

  const cleanupTimersAndHook = () => {
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    if (deferTimer) {
      clearTimeout(deferTimer);
      deferTimer = null;
    }
    if (trustConfirmTimer) {
      clearTimeout(trustConfirmTimer);
      trustConfirmTimer = null;
    }
    if (modalStepTimer) {
      clearTimeout(modalStepTimer);
      modalStepTimer = null;
    }
    if (maxTimer) {
      clearTimeout(maxTimer);
      maxTimer = null;
    }
    session.onDataHooks.delete(onChunk);
  };

  let preparing = false;
  let prepared = false;
  const triggerInjection = () => {
    if (done || preparing || (windowsCodex && (!codexReady || settleTimer))) return;
    if (deferTimer) {
      clearTimeout(deferTimer);
      deferTimer = null;
    }
    if (session.externalLockDetected || session.exited || session.hibernating) {
      done = true;
      cleanupTimersAndHook();
      if (session.cancelPendingInjection === cancel) {
        session.cancelPendingInjection = undefined;
      }
      session.pendingInjection = false;
      notifyAborted();
      return;
    }
    if (isUserTypingActive(session) || session.busyStartedAt != null) {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      if (maxTimer && !windowsCodex) {
        clearTimeout(maxTimer);
        maxTimer = null;
      }
      deferTimer = setTimeout(triggerInjection, USER_TYPING_DEFER_POLL_MS);
      deferTimer.unref?.();
      return;
    }
    // Keep cancellation live while reading the transcript. Re-check typing/exit before claiming it.
    if (options?.prepare && !prepared) {
      preparing = true;
      // A new loading frame during the async read invalidates earlier readiness.
      if (!windowsCodex) cleanupTimersAndHook();
      void options.prepare().then(() => {
        prepared = true;
        preparing = false;
        triggerInjection();
      }, () => {
        if (done) return;
        cancel();
        options.onPreparationFailed?.();
      });
      return;
    }
    done = true;
    cleanupTimersAndHook();
    if (session.cancelPendingInjection === cancel) {
      session.cancelPendingInjection = undefined;
    }
    let resolvedPrompt: string | null = null;
    try {
      resolvedPrompt = typeof promptOrResolver === 'function' ? promptOrResolver() : promptOrResolver;
    } catch {
      session.pendingInjection = false;
      notifyAborted();
      return;
    }
    if (!resolvedPrompt) {
      session.pendingInjection = false;
      return;
    }
    cancelSubmit = injectBracketedPastePrompt(session, resolvedPrompt, effectiveTiming, {
      isColdStart: true,
      onAbortedBeforeWrite: notifyAborted,
    });
  };

  const scheduleReadyInjection = (overrideDelayMs?: number) => {
    const delayMs = overrideDelayMs ?? readySettleMs;
    if (settleTimer) clearTimeout(settleTimer);
    if (delayMs <= 0) {
      triggerInjection();
    } else {
      settleTimer = setTimeout(() => {
        settleTimer = null;
        triggerInjection();
      }, delayMs);
      settleTimer.unref?.();
    }
  };

  const onChunk = (chunk: string) => {
    if (done) return;
    if (session.externalLockDetected || session.exited || session.hibernating) {
      cancel();
      return;
    }

    if (observeCodex) {
      const ready = observeCodex(chunk);
      if (ready === codexReady) return;
      codexReady = ready;
      if (ready) {
        scheduleReadyInjection(timing?.readySettleMs ?? 1000);
      } else {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = null;
      }
      return;
    }

    if (isAgy) {
      const plainChunk = stripAnsiSequences(chunk);
      if (chunk.includes('\x1b[2J') || chunk.includes('\x1b[H\x1b[J')) {
        agyRecentPlain = plainChunk.slice(-2048);
      } else {
        agyRecentPlain = `${agyRecentPlain}${plainChunk}`.slice(-2048);
      }

      if (!trustPromptConfirmed && AGY_TRUST_PROMPT_REGEX.test(agyRecentPlain)) {
        trustPromptConfirmed = true;
        agyRecentPlain = '';
        agyReadyDetected = false;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        const confirmDelay = Math.min(200, Math.max(0, readySettleMs));
        const sendTrustEnter = () => {
          trustConfirmTimer = null;
          if (!done && !session.externalLockDetected && !isUserTypingActive(session)) {
            session.pty.write('\r');
          }
        };
        if (confirmDelay <= 0) {
          sendTrustEnter();
        } else {
          trustConfirmTimer = setTimeout(sendTrustEnter, confirmDelay);
          trustConfirmTimer.unref?.();
        }
        return;
      }

      if (AGY_LOADING_STATUS_REGEX.test(plainChunk)) {
        agyReadyDetected = false;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        return;
      }

      if (AGY_INPUT_READY_REGEX.test(agyRecentPlain) && !AGY_TRUST_PROMPT_REGEX.test(agyRecentPlain)) {
        agyReadyDetected = true;
        scheduleReadyInjection();
        return;
      }

      if (agyReadyDetected && chunk.length > 0) {
        scheduleReadyInjection();
      }
      return;
    }

    if (isClaude) {
      const plainChunk = stripAnsiSequences(chunk);
      if (chunk.includes('\x1b[2J') || chunk.includes('\x1b[H\x1b[J')) {
        claudeRecentPlain = plainChunk.slice(-2048);
      } else {
        claudeRecentPlain = `${claudeRecentPlain}${plainChunk}`.slice(-2048);
      }

      if (!trustPromptConfirmed && CLAUDE_TRUST_PROMPT_REGEX.test(claudeRecentPlain)) {
        trustPromptConfirmed = true;
        claudeModalDismissing = true;
        claudeWaitingForPostModalPrompt = true;
        claudeRecentPlain = '';
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        const confirmDelay = Math.min(200, Math.max(0, readySettleMs));
        const sendTrustEnter = () => {
          trustConfirmTimer = null;
          if (!done && !session.externalLockDetected && !isUserTypingActive(session)) {
            session.pty.write('\r');
          }
          claudeModalDismissing = false;
        };
        if (confirmDelay <= 0) {
          sendTrustEnter();
        } else {
          trustConfirmTimer = setTimeout(sendTrustEnter, confirmDelay);
          trustConfirmTimer.unref?.();
        }
        return;
      }

      if (!claudeAutoModeDismissed && CLAUDE_AUTO_MODE_MODAL_REGEX.test(claudeRecentPlain)) {
        claudeAutoModeDismissed = true;
        claudeModalDismissing = true;
        claudeWaitingForPostModalPrompt = true;
        claudeRecentPlain = '';
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        const stepDelay = Math.min(120, Math.max(0, readySettleMs));
        const sendSelectKeepBypass = () => {
          modalStepTimer = null;
          if (done || session.externalLockDetected || isUserTypingActive(session)) {
            claudeModalDismissing = false;
            return;
          }
          session.pty.write('\x1b[B');
          const sendEnter = () => {
            modalStepTimer = null;
            if (!done && !session.externalLockDetected && !isUserTypingActive(session)) {
              session.pty.write('\r');
            }
            claudeModalDismissing = false;
          };
          if (stepDelay <= 0) {
            sendEnter();
          } else {
            modalStepTimer = setTimeout(sendEnter, stepDelay);
            modalStepTimer.unref?.();
          }
        };
        if (stepDelay <= 0) {
          sendSelectKeepBypass();
        } else {
          modalStepTimer = setTimeout(sendSelectKeepBypass, stepDelay);
          modalStepTimer.unref?.();
        }
        return;
      }

      if (claudeModalDismissing) {
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        return;
      }

      if (claudeWaitingForPostModalPrompt) {
        if (CLAUDE_AUTO_MODE_MODAL_REGEX.test(plainChunk) || CLAUDE_TRUST_PROMPT_REGEX.test(plainChunk)) {
          if (settleTimer) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
          return;
        }
        if (chunk.includes(DISPATCH_READY_BRACKETED_PASTE) || CLAUDE_INPUT_READY_REGEX.test(claudeRecentPlain)) {
          claudeWaitingForPostModalPrompt = false;
          scheduleReadyInjection();
          return;
        }
        if (plainChunk.trim().length > 0) {
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(triggerInjection, idleSettleMs);
          settleTimer.unref?.();
        }
        return;
      }

      if (CLAUDE_INPUT_READY_REGEX.test(claudeRecentPlain)) {
        claudeInputReadySeen = true;
        scheduleReadyInjection();
        return;
      }
      if (chunk.includes(DISPATCH_READY_BRACKETED_PASTE)) {
        if (isWin32Claude && !claudeInputReadySeen && timing?.readySettleMs === undefined) {
          scheduleReadyInjection(Math.max(readySettleMs, 1500));
        } else {
          scheduleReadyInjection();
        }
        return;
      }
      if (chunk.length > 0) {
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(
          triggerInjection,
          claudeInputReadySeen ? idleSettleMs : preTuiClaudeIdleSettleMs,
        );
        settleTimer.unref?.();
      }
      return;
    }

    if (adapterProfile) {
      const plainChunk = stripAnsiSequences(chunk);
      if (chunk.includes('\x1b[2J') || chunk.includes('\x1b[H\x1b[J')) {
        adapterRecentPlain = plainChunk.slice(-2048);
      } else {
        adapterRecentPlain = `${adapterRecentPlain}${plainChunk}`.slice(-2048);
      }

      // G2-P0-1: Explicit bracketed-paste readiness (`\x1b[?2004h`) signals that the TUI input
      // prompt is active and must never be swallowed by static footer/help text matching busy regexes.
      if (chunk.includes(DISPATCH_READY_BRACKETED_PASTE)) {
        adapterReadyDetected = true;
        scheduleReadyInjection();
        return;
      }

      if (adapterProfile.busyOutputRegex?.test(plainChunk)) {
        adapterReadyDetected = false;
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        return;
      }

      if (
        adapterProfile.inputReadyRegex.test(chunk)
        || adapterProfile.inputReadyRegex.test(adapterRecentPlain)
      ) {
        adapterReadyDetected = true;
        scheduleReadyInjection();
        return;
      }

      if (adapterReadyDetected && chunk.length > 0) {
        scheduleReadyInjection();
      }
      return;
    }

    if (chunk.includes(DISPATCH_READY_BRACKETED_PASTE)) {
      scheduleReadyInjection();
      return;
    }
    if (chunk.length > 0) {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(triggerInjection, idleSettleMs);
      settleTimer.unref?.();
    }
  };

  const cancel = (explicitReason?: PtyInjectionAbortReason) => {
    if (done) {
      cancelSubmit?.();
      cancelSubmit = null;
      return;
    }
    done = true;
    cleanupTimersAndHook();
    session.pendingInjection = false;
    session.cancelPendingInjection = undefined;
    notifyAborted(explicitReason);
  };

  if (session.exited || session.hibernating || session.externalLockDetected) {
    done = true;
    session.pendingInjection = false;
    if (session.cancelPendingInjection === cancel) {
      session.cancelPendingInjection = undefined;
    }
    notifyAborted();
    return;
  }

  session.pendingInjection = true;
  session.cancelPendingInjection = cancel;
  session.onDataHooks.add(onChunk);

  if (windowsCodex) {
    // Fail closed, including retries on the same PTY and the delivery Enter nudge.
    awaitingWindowsCodexSubmit.add(session);
    if (maxWaitMs <= 0) return cancel('timeout');
    maxTimer = setTimeout(() => {
      const diag = codexReadiness?.getDiagnostics();
      console.warn(
        `[WARN] Windows Codex startup timed out before dispatch ptyKey=${session.ptyKey} composerSeen=${Boolean(diag?.composerSeen)} trustPromptSeen=${Boolean(diag?.trustPromptSeen)} bufferFrames=${session.buffer?.length ?? 0}`,
      );
      cancel('timeout');
    }, maxWaitMs);
    maxTimer.unref?.();
    // Preserve frame boundaries on a retry. Schedule only from the final state.
    if (session.buffer?.length && observeCodex) {
      for (const frame of session.buffer.slice(-128, -1)) observeCodex(frame);
      onChunk(session.buffer[session.buffer.length - 1]);
    }
  } else if (maxWaitMs <= 0) {
    triggerInjection();
  } else {
    maxTimer = setTimeout(triggerInjection, maxWaitMs);
    maxTimer.unref?.();
  }
}

/**
 * Shared by manual terminal open and task dispatch. The database identifies the outgoing
 * session, never the incoming session or user-editable Markdown. An unreadable source stays pending.
 */
export function schedulePendingHandoff(
  session: PtySessionEntry,
  agentId: string,
  provider: string,
  repo: NonNullable<ShellWebSocketDependencies['handoffAgentsRepository']>,
  timing?: DispatchManagedPtyTiming,
  basePrompt?: string,
  onAborted?: (reason?: PtyInjectionAbortReason) => void,
): boolean {
  const pending = repo.getPendingHandoff(agentId);
  const key = pending.pendingHandoffPath;
  if (!key || pending.pendingHandoffAttempts >= 1) return false;
  const source = repo.getHandoffSource?.(agentId, key);
  let sourceBody: string | undefined;
  let claimed = false;
  const reportFailure = () => {
    const message = '交接失败，无法读取刚切出的原会话正文。请恢复文件后重新打开终端或重试派发。';
    console.warn(`[WARN] ${message} agentId=${agentId}`);
    if (session.ws?.readyState === 1) session.ws.send(JSON.stringify({ type: 'error', code: 'AGENT_HANDOFF_SOURCE_UNREADABLE', message }));
  };
  schedulePromptInjectionWhenReady(session, () => {
    const agent = repo.getAgent(agentId);
    if (!agent || (agent.provider && agent.provider !== provider)) return null;
    if (source && repo.getHandoffSource?.(agentId, key)?.id !== source.id) return null;
    if (repo.getPendingHandoff(agentId).pendingHandoffPath !== key) return null;
    const result = repo.consumePendingHandoff(agentId, 1, key);
    if (!result.consumed || result.handoffPath !== key) return null;
    claimed = true;
    const context = {
      sourceTranscriptPath: source?.transcriptPath,
      sourceSessionId: source?.sessionId,
      sourceBody,
    };
    return basePrompt ? prependLazyHandoffPrompt(basePrompt, key, context) : buildSilentHandoffPrompt({
      ...context,
      agentName: agent.name || agentId,
      fromProvider: source?.provider ?? 'previous-engine',
      targetProvider: provider,
      handoffPath: source ? source.handoffPath : key,
      workspaceDir: agent.workspaceDir,
    });
  }, timing, {
    prepare: async () => {
      if (!source) throw new Error('缺少原会话记录');
      sourceBody = await readHandoffSource(source.provider, source.sessionId, source.transcriptPath);
    },
    onPreparationFailed: reportFailure,
    onAborted: (reason) => {
      if (claimed && repo.getPendingHandoff(agentId).pendingHandoffAttempts === 1) {
        repo.setPendingHandoff?.(agentId, key, 0);
      }
      onAborted?.(reason);
    },
  });
  return true;
}

/** Dispatches to a ready or cold managed PTY without consuming a queued handoff before readiness. */
export function dispatchManagedPtySession(
  input: DispatchManagedPtyInput,
  dependencies: ShellWebSocketDependencies = { resolveProviderSessionId: (id) => id },
): DispatchManagedPtyResult {
  cleanupIdleUnboundDispatchPtys();

  const prompt = input.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('Dispatch prompt is required');
  }
  const dispatchChannelId = input.activeChannelId?.trim() || input.channelId?.trim() || null;

  const identity = verifyAgentIdentityForShellInit({
    agentId: input.agentId,
    provider: input.provider,
    localNodeId: dependencies.getLocalNodeId?.(),
    getAgentById: dependencies.getAgentById,
  });
  if (identity.status === 'rejected') throw new Error('无法确认本机人员身份或工作目录');
  const agent = identity.status === 'verified' ? identity.agent : null;
  const resolvedCwd = agent?.workspaceDir ?? path.resolve(input.cwd);
  try {
    const stats = fs.statSync(resolvedCwd);
    if (!stats.isDirectory()) {
      throw new Error('Not a directory');
    }
  } catch {
    throw new Error(`Invalid dispatch working directory: ${input.cwd}`);
  }

  const binding = input.agentId ? workbenchAgentsDb.getBoundResumeRecord(input.agentId, input.provider) : null;
  const requestedSessionId = input.sessionId?.trim() || agent?.sessionId || binding?.sessionId || null;
  const strictResume = input.requireResume || Boolean(binding || (agent && requestedSessionId));
  if (agent?.sessionId && agent.sessionId !== requestedSessionId) {
    throw new Error('人员会话已变更，请重新选择');
  }
  if (strictResume && (!requestedSessionId || (binding && binding.sessionId !== requestedSessionId))) {
    throw new Error('原会话绑定已变更，请重新选择');
  }
  if (requestedSessionId && !SAFE_SESSION_ID_PATTERN.test(requestedSessionId)) {
    throw new Error('Invalid session ID');
  }

  const readAgySummary = dependencies.readAgyConversationSummary ?? readAgyConversationSummary;
  const readClaudeBusy = dependencies.readClaudeSessionBusy;
  const promptBytes = Buffer.byteLength(prompt, 'utf8');
  const dispatchPlatform = input.timing?.platform ?? process.platform;
  const logDispatchOutcome = (result: DispatchManagedPtyResult): DispatchManagedPtyResult => {
    const summary = `taskId=${input.taskId} provider=${result.provider} sessionId=${result.sessionId ?? '-'} ptyKey=${result.ptyKey ?? '-'} status=${result.status}${result.externalLocked ? ' externalLocked=true' : ''} promptBytes=${promptBytes} platform=${dispatchPlatform}`;
    if (result.status === 'busy' || result.externalLocked) {
      console.warn(`[WARN] PTY dispatch ${summary}`);
    } else {
      console.log(`[INFO] PTY dispatch ${summary}`);
    }
    return result;
  };

  const deliver = (session: PtySessionEntry, created: boolean) => {
    const cold = created || needsWindowsCodexStartup(session, input.timing);
    const agentId = input.agentId?.trim();
    if (agentId && !input.skipPendingHandoff
      && schedulePendingHandoff(session, agentId, input.provider, dependencies.handoffAgentsRepository ?? workbenchAgentsDb,
        cold ? input.timing : { ...input.timing, maxWaitMs: 0 }, prompt, input.onInjectionAborted)) return;
    if (cold) {
      schedulePromptInjectionWhenReady(session, prompt, input.timing, { onAborted: input.onInjectionAborted });
    } else {
      injectBracketedPastePrompt(session, prompt, input.timing, { onAbortedBeforeWrite: input.onInjectionAborted });
    }
  };

  let resolvedResumeId: string | null = null;
  if (strictResume) {
    resolvedResumeId = requestedSessionId;
  } else if (requestedSessionId) {
    let resolved: string | null | undefined;
    try {
      resolved = dependencies.resolveProviderSessionId(requestedSessionId, input.provider);
    } catch {
      resolved = undefined;
    }
    const candidate = resolved ?? requestedSessionId;
    resolvedResumeId = SAFE_SESSION_ID_PATTERN.test(candidate) ? candidate : requestedSessionId;
  }

  const lookupIds = [resolvedResumeId, requestedSessionId].filter((value): value is string => Boolean(value));
  if (lookupIds.length > 0) {
    if (input.provider === 'codex' && resolvedResumeId) {
      bindIndexedCodexShellSession(resolvedResumeId);
    }
    const existing = findManagedPtyBySessionId(input.provider, lookupIds);
    const cleanInputAgentId = input.agentId?.trim() || null;
    const existingAgentId = existing?.[1].agentId?.trim() || null;
    if (strictResume && existing && (existingAgentId !== cleanInputAgentId || existing[1].externalLockDetected)) {
      throw new Error('原会话被其他终端占用');
    }
    if (
      existing
      && !existing[1].externalLockDetected
      && (!cleanInputAgentId || !existingAgentId || existingAgentId === cleanInputAgentId)
    ) {
      const [existingKey, existingSession] = existing;
      if (
        isUserTypingActive(existingSession)
        || isManagedPtyBusy(existingSession, {
          readAgySummary,
          readClaudeSessionBusy: readClaudeBusy,
          busyGraceMs: input.timing?.busyGraceMs,
        })
      ) {
        return logDispatchOutcome({
          status: 'busy',
          ptyKey: existingKey,
          sessionId: existingSession.providerSessionId ?? existingSession.sessionId ?? resolvedResumeId,
          provider: input.provider,
          cwd: existingSession.projectPath,
        });
      }

      if (input.onSessionBound && !existingSession.onSessionBound) {
        existingSession.onSessionBound = input.onSessionBound;
      }
      if (!existingSession.taskId) {
        existingSession.taskId = input.taskId;
      }
      if (input.agentId?.trim() && !existingSession.agentId) {
        existingSession.agentId = input.agentId.trim();
      }
      const dispatchedAt = Date.now();
      existingSession.lastDispatchedAt = dispatchedAt;
      existingSession.activeChannelId = dispatchChannelId;
      deliver(existingSession, false);
      return logDispatchOutcome({
        status: 'reused',
        ptyKey: existingKey,
        sessionId: existingSession.providerSessionId ?? existingSession.sessionId ?? resolvedResumeId,
        provider: input.provider,
        cwd: existingSession.projectPath,
        dispatchedAt: existingSession.lastDispatchedAt ?? dispatchedAt,
        pendingInjection: existingSession.pendingInjection,
      });
    }

    if (agent && !agent.sessionId) throw new Error('人员尚未绑定此会话');
    if (input.provider === 'agy' && resolvedResumeId) {
      // Do not misclassify FRIDAY's own busy AGY headless runner as an unrecoverable external lock.
      const ownHeadlessPending = findPendingHeadlessDispatch({
        provider: 'agy',
        sessionId: resolvedResumeId,
        agentId: input.agentId,
      });
      const ownHeadlessStatus = getHeadlessRuntimeBridge()?.findStatus({
        provider: 'agy',
        sessionId: resolvedResumeId,
        agentId: input.agentId,
      });
      if (!ownHeadlessPending && !ownHeadlessStatus?.alive) {
        const agySummary = readAgySummary(resolvedResumeId);
        if (agySummary?.status === 'running') {
          return logDispatchOutcome({
            status: 'busy',
            ptyKey: null,
            sessionId: resolvedResumeId,
            provider: 'agy',
            cwd: resolvedCwd,
            externalLocked: true,
          });
        }
      }
    }
  } else {
    const unbound = findReusableUnboundDispatchPty(input.taskId, input.provider, resolvedCwd, input.agentId);
    if (unbound) {
      const [unboundKey, unboundSession] = unbound;
      const existingBoundSid =
        unboundSession.providerSessionId ?? unboundSession.sessionId ?? unboundSession.pendingClaudeSessionId ?? null;
      if (
        isUserTypingActive(unboundSession)
        || isManagedPtyBusy(unboundSession, {
          readAgySummary,
          readClaudeSessionBusy: readClaudeBusy,
          busyGraceMs: input.timing?.busyGraceMs,
        })
      ) {
        return logDispatchOutcome({
          status: 'busy',
          ptyKey: unboundKey,
          sessionId: existingBoundSid,
          provider: input.provider,
          cwd: unboundSession.projectPath,
        });
      }

      if (input.onSessionBound) {
        if (unboundSession.providerSessionId) {
          try {
            input.onSessionBound(unboundSession.providerSessionId);
          } catch {
            // Best-effort callback.
          }
        } else if (!unboundSession.onSessionBound) {
          unboundSession.onSessionBound = input.onSessionBound;
        } else if (unboundSession.onSessionBound !== input.onSessionBound) {
          const prev = unboundSession.onSessionBound;
          const next = input.onSessionBound;
          unboundSession.onSessionBound = (sid) => {
            try {
              prev(sid);
            } catch {
              // Best-effort callback.
            }
            next(sid);
          };
        }
      }
      if (input.agentId?.trim() && !unboundSession.agentId) {
        unboundSession.agentId = input.agentId.trim();
      }
      const dispatchedAt = Date.now();
      unboundSession.lastDispatchedAt = dispatchedAt;
      unboundSession.activeChannelId = dispatchChannelId;
      deliver(unboundSession, !unboundSession.tuiStarted && unboundSession.lastInjectionCompletedAt === null);
      return logDispatchOutcome({
        status: 'reused',
        ptyKey: unboundKey,
        sessionId: existingBoundSid,
        provider: input.provider,
        cwd: unboundSession.projectPath,
        dispatchedAt: unboundSession.lastDispatchedAt ?? dispatchedAt,
        pendingInjection: unboundSession.pendingInjection,
      });
    }
  }

  const headlessBridge = getHeadlessRuntimeBridge();
  if (headlessBridge && isHeadlessProvider(input.provider) && isHeadlessDispatchEnabled()) {
    const headlessProvider = input.provider;
    const pendingHeadless = findPendingHeadlessDispatch({
      provider: headlessProvider,
      sessionId: resolvedResumeId,
      agentId: input.agentId,
      taskId: input.taskId,
      cwd: resolvedCwd,
    });
    if (pendingHeadless) {
      return logDispatchOutcome({
        status: 'busy',
        ptyKey: pendingHeadless.runnerKey,
        sessionId: pendingHeadless.sessionId ?? resolvedResumeId,
        provider: headlessProvider,
        cwd: resolvedCwd,
      });
    }

    const existingHeadless = headlessBridge.findStatus({
      provider: headlessProvider,
      sessionId: resolvedResumeId,
      agentId: input.agentId,
    });
    if (existingHeadless?.alive && existingHeadless.busy) {
      return logDispatchOutcome({
        status: 'busy',
        ptyKey: existingHeadless.runnerKey,
        sessionId: existingHeadless.sessionId ?? resolvedResumeId,
        provider: headlessProvider,
        cwd: resolvedCwd,
      });
    }

    if (input.agentId && resolvedResumeId) {
      if (
        binding
        && (
          binding.sessionId !== resolvedResumeId
          || !binding.transcriptPath
          || !fs.existsSync(binding.transcriptPath)
          || fs.statSync(binding.transcriptPath).size === 0
        )
      ) {
        throw new Error('上次会话不可读，请重试或选择新建会话');
      }
    }

    if (headlessProvider === 'claude') {
      const preTrustClaudeWorkspace =
        dependencies.ensureClaudeProjectTrusted
        ?? ((dir: string) =>
          ensureClaudeProjectTrusted(dir, {
            claudeConfigDir: dependencies.claudeConfigDir,
          }));
      try {
        preTrustClaudeWorkspace(resolvedCwd);
      } catch {
        // Best-effort pre-trust must never abort headless dispatch.
      }
      if (resolvedResumeId) {
        const checkTranscript =
          dependencies.hasClaudeSessionTranscript
          ?? ((dir: string, sid: string) =>
            hasClaudeSessionTranscript(dir, sid, {
              claudeConfigDir: dependencies.claudeConfigDir,
            }));
        if (!checkTranscript(resolvedCwd, resolvedResumeId)) {
          if (strictResume || agent) {
            throw new Error('Claude 原会话不可读，请重试或选择新建');
          }
          console.warn(
            `[WARN] Headless dispatch missing Claude transcript for sessionId=${resolvedResumeId} in cwd=${resolvedCwd}; falling back to fresh session`,
          );
          resolvedResumeId = null;
        }
      }
    } else if (headlessProvider === 'codex') {
      const preTrustCodexWorkspace =
        dependencies.ensureCodexProjectTrusted
        ?? ((dir: string) =>
          ensureCodexProjectTrusted(dir, {
            codexHome: dependencies.codexHome,
            homeDir: dependencies.sessionDiscoveryHomeDir,
            env: dependencies.sessionDiscoveryEnv,
          }));
      try {
        preTrustCodexWorkspace(resolvedCwd);
      } catch {
        // Best-effort pre-trust must never abort headless dispatch.
      }
    }

    const launchContext = prepareHeadlessAgentLaunchContext({
      provider: headlessProvider,
      taskId: input.taskId,
      agentId: input.agentId,
      sessionId: resolvedResumeId,
      resolvedProjectPath: resolvedCwd,
      dependencies,
    });

    const dispatchedAt = Date.now();
    const initialStatus: 'created' | 'reused' = existingHeadless?.alive ? 'reused' : 'created';
    const reserved = reservePendingHeadlessDispatch({
      runnerKey: existingHeadless?.alive ? existingHeadless.runnerKey : null,
      provider: headlessProvider,
      taskId: launchContext.effectiveTaskId,
      agentId: launchContext.effectiveAgentId,
      sessionId: existingHeadless?.sessionId ?? resolvedResumeId,
      cwd: resolvedCwd,
      activeChannelId: dispatchChannelId,
      dispatchedAt,
    });

    const lifecyclePtyKey = reserved.runnerKey;
    let boundSessionId: string | null = existingHeadless?.sessionId ?? resolvedResumeId;
    let lastNotifiedSessionId: string | null = null;
    const notifySessionBound = (sid: string) => {
      const clean = sid.trim();
      if (!clean) return;
      boundSessionId = clean;
      reserved.sessionId = clean;
      if (lastNotifiedSessionId?.toLowerCase() === clean.toLowerCase()) return;
      lastNotifiedSessionId = clean;
      try {
        input.onSessionBound?.(clean);
      } catch {
        // Best-effort binding callback must never abort headless dispatch.
      }
    };

    const handoffRepo = dependencies.handoffAgentsRepository ?? workbenchAgentsDb;
    const cleanAgentId = launchContext.effectiveAgentId;

    void (async () => {
      let effectivePrompt = prompt;
      let claimedHandoffKey: string | null = null;
      let bridgeDispatchInvoked = false;
      const restoreClaimedHandoff = () => {
        if (!claimedHandoffKey || !cleanAgentId) return;
        try {
          if (handoffRepo.getPendingHandoff(cleanAgentId).pendingHandoffAttempts === 1) {
            handoffRepo.setPendingHandoff?.(cleanAgentId, claimedHandoffKey, 0);
          }
        } catch {
          // Best-effort handoff restoration.
        }
        claimedHandoffKey = null;
      };

      try {
        if (cleanAgentId && !input.skipPendingHandoff) {
          let pendingKey: string | null = null;
          let pendingAttempts = 0;
          try {
            const pending = handoffRepo.getPendingHandoff(cleanAgentId);
            pendingKey = pending.pendingHandoffPath;
            pendingAttempts = pending.pendingHandoffAttempts;
          } catch {
            pendingKey = null;
          }
          if (pendingKey && pendingAttempts < 1) {
            const source = handoffRepo.getHandoffSource?.(cleanAgentId, pendingKey);
            if (!source) {
              throw new Error('缺少原会话记录');
            }
            const sourceBody = await readHandoffSource(source.provider, source.sessionId, source.transcriptPath);
            if (!isPendingHeadlessDispatchValid(reserved)) {
              input.onInjectionAborted?.('aborted');
              return;
            }
            const agentRow = handoffRepo.getAgent(cleanAgentId);
            if (
              agentRow
              && (!agentRow.provider || agentRow.provider === headlessProvider)
              && handoffRepo.getHandoffSource?.(cleanAgentId, pendingKey)?.id === source.id
              && handoffRepo.getPendingHandoff(cleanAgentId).pendingHandoffPath === pendingKey
            ) {
              const consumed = handoffRepo.consumePendingHandoff(cleanAgentId, 1, pendingKey);
              if (consumed.consumed && consumed.handoffPath === pendingKey) {
                claimedHandoffKey = pendingKey;
                effectivePrompt = prependLazyHandoffPrompt(prompt, pendingKey, {
                  sourceTranscriptPath: source.transcriptPath,
                  sourceSessionId: source.sessionId,
                  sourceBody,
                });
              }
            }
          }
        }

        if (!isPendingHeadlessDispatchValid(reserved)) {
          restoreClaimedHandoff();
          input.onInjectionAborted?.('aborted');
          return;
        }

        bridgeDispatchInvoked = true;
        const dispatchRes = await headlessBridge.dispatch({
          taskId: launchContext.effectiveTaskId,
          ...(cleanAgentId ? { agentId: cleanAgentId } : {}),
          channelId: dispatchChannelId,
          provider: headlessProvider,
          prompt: effectivePrompt,
          ...(resolvedResumeId ? { sessionId: resolvedResumeId } : {}),
          ...(strictResume ? { requireResume: true } : {}),
          cwd: resolvedCwd,
          ...(input.addDirs ? { addDirs: input.addDirs } : {}),
          bypassPermissions: input.bypassPermissions ?? true,
          model: launchContext.model,
          reasoningEffort: launchContext.reasoningEffort,
          serviceTier: launchContext.serviceTier,
          env: launchContext.env,
          onSessionBound: notifySessionBound,
          onTurnCompleted: (info) => {
            releasePendingHeadlessDispatch(reserved.id);
            clearHeadlessRunnerKeyAlias(lifecyclePtyKey);
            if (reserved.cancelled) {
              return;
            }
            const finalSid = info.sessionId?.trim() || boundSessionId;
            if (finalSid) {
              notifySessionBound(finalSid);
            }
            emitManagedPtyLifecycle({
              type: 'turn_idle',
              ptyKey: lifecyclePtyKey,
              taskId: launchContext.effectiveTaskId,
              provider: info.provider,
              sessionId: finalSid,
              cwd: resolvedCwd,
              recentOutput: info.errorMessage ? redactMcpActorTokens(info.errorMessage) : '',
              lastDispatchedAt: dispatchedAt,
              turnOutcome: info.outcome === 'error' ? 'error' : 'completed',
            });
          },
        });

        const invalidatedDuringFlight = !isPendingHeadlessDispatchValid(reserved);
        releasePendingHeadlessDispatch(reserved.id);
        if (dispatchRes.status === 'busy') {
          clearHeadlessRunnerKeyAlias(lifecyclePtyKey);
          restoreClaimedHandoff();
          input.onInjectionAborted?.('aborted');
          return;
        }

        if (dispatchRes.runnerKey && dispatchRes.runnerKey !== lifecyclePtyKey) {
          registerHeadlessRunnerKeyAlias(lifecyclePtyKey, dispatchRes.runnerKey);
        }
        if (dispatchRes.sessionId) {
          notifySessionBound(dispatchRes.sessionId);
        }

        if (invalidatedDuringFlight || reserved.cancelled) {
          clearHeadlessRunnerKeyAlias(lifecyclePtyKey);
          restoreClaimedHandoff();
          void headlessBridge
            .releaseForPtyTakeover({
              provider: headlessProvider,
              sessionId: dispatchRes.sessionId ?? boundSessionId,
              agentId: cleanAgentId,
              forceInterrupt: true,
            })
            .catch(() => undefined);
          return;
        }
      } catch (error) {
        const wasCancelled = reserved.cancelled;
        releasePendingHeadlessDispatch(reserved.id);
        clearHeadlessRunnerKeyAlias(lifecyclePtyKey);
        restoreClaimedHandoff();
        if (wasCancelled) {
          const hasNewerPending = Boolean(
            findPendingHeadlessDispatch({
              provider: headlessProvider,
              sessionId: boundSessionId,
              agentId: cleanAgentId,
            }),
          );
          if (bridgeDispatchInvoked && !hasNewerPending) {
            void headlessBridge
              .releaseForPtyTakeover({
                provider: headlessProvider,
                sessionId: boundSessionId,
                agentId: cleanAgentId,
                forceInterrupt: true,
              })
              .catch(() => undefined);
          }
          input.onInjectionAborted?.('aborted');
          return;
        }
        const message = redactMcpActorTokens(error instanceof Error ? error.message : String(error));
        console.warn(
          `[WARN] Headless dispatch failed taskId=${launchContext.effectiveTaskId} provider=${headlessProvider} agentId=${cleanAgentId ?? '-'}: ${message}`,
        );
        emitManagedPtyLifecycle({
          type: 'exit',
          ptyKey: lifecyclePtyKey,
          taskId: launchContext.effectiveTaskId,
          provider: headlessProvider,
          sessionId: boundSessionId,
          cwd: resolvedCwd,
          exitCode: 1,
          signal: null,
          recentOutput: message,
          lastDispatchedAt: dispatchedAt,
        });
        input.onInjectionAborted?.('exited');
      }
    })();

    return logDispatchOutcome({
      status: initialStatus,
      ptyKey: reserved.runnerKey,
      sessionId: existingHeadless?.sessionId ?? resolvedResumeId,
      provider: headlessProvider,
      cwd: resolvedCwd,
      dispatchedAt,
      pendingInjection: false,
    });
  }

  if (input.provider === 'claude') {
    const preTrustClaudeWorkspace =
      dependencies.ensureClaudeProjectTrusted
      ?? ((dir: string) =>
        ensureClaudeProjectTrusted(dir, {
          claudeConfigDir: dependencies.claudeConfigDir,
        }));
    try {
      preTrustClaudeWorkspace(resolvedCwd);
    } catch {
      // Best-effort pre-trust must never abort dispatch.
    }

    if (resolvedResumeId && !agent) {
      const checkTranscript =
        dependencies.hasClaudeSessionTranscript
        ?? ((dir: string, sid: string) =>
          hasClaudeSessionTranscript(dir, sid, {
            claudeConfigDir: dependencies.claudeConfigDir,
          }));
      if (!checkTranscript(resolvedCwd, resolvedResumeId)) {
        if (strictResume) throw new Error('Claude 原会话不可读，请重试或选择新建');
        console.warn(
          `[WARN] PTY dispatch missing Claude transcript for sessionId=${resolvedResumeId} in cwd=${resolvedCwd}; falling back to fresh --session-id`,
        );
        resolvedResumeId = null;
      }
    }
  }

  const normalizedKeyPath = os.platform() === 'win32' ? resolvedCwd.toLowerCase() : resolvedCwd;
  const ptyKey = `${normalizedKeyPath}_${input.provider}_${resolvedResumeId ?? `dispatch-${crypto.randomUUID()}`}`;

  const configuredMax = resolveMaxHotPtys();
  const isNewSessionProtected = input.taskId === PINNED_COORDINATOR_TASK_ID;
  evictHotPtys({
    maxHotPtys: isNewSessionProtected ? configuredMax : Math.max(0, configuredMax - 1),
    readAgySummary,
    readClaudeSessionBusy: readClaudeBusy,
    busyGraceMs: input.timing?.busyGraceMs,
  });

  const { sessionEntry } = spawnManagedPtyEntry({
    ptyKey,
    message: {
      type: 'init',
      projectPath: resolvedCwd,
      sessionId: resolvedResumeId ?? undefined,
      hasSession: Boolean(resolvedResumeId),
      provider: input.provider,
      trackNewSession: !resolvedResumeId,
      addDirs: input.addDirs,
      bypassPermissions: input.bypassPermissions ?? true,
      cols: input.cols ?? 120,
      rows: input.rows ?? 36,
    },
    resolvedProjectPath: resolvedCwd,
    displayProjectPath: resolvedCwd,
    provider: input.provider,
    sessionId: resolvedResumeId,
    resumeSessionId: resolvedResumeId ?? '',
    colorScheme: null,
    isLoginCommand: false,
    ws: null,
    taskId: input.taskId,
    agentId: input.agentId?.trim() || null,
    onSessionBound: input.onSessionBound,
    dependencies: {
      ...dependencies,
      resolveProviderSessionId: (sid, prov) => {
        if (strictResume) return requestedSessionId;
        const resolved = dependencies.resolveProviderSessionId(sid, prov);
        return resolved ?? sid;
      },
    },
  });

  const dispatchedAt = Date.now();
  sessionEntry.lastDispatchedAt = dispatchedAt;
  sessionEntry.activeChannelId = dispatchChannelId;
  deliver(sessionEntry, true);

  return logDispatchOutcome({
    status: 'created',
    ptyKey,
    sessionId: sessionEntry.providerSessionId ?? sessionEntry.pendingClaudeSessionId ?? resolvedResumeId,
    provider: input.provider,
    cwd: resolvedCwd,
    dispatchedAt: sessionEntry.lastDispatchedAt ?? dispatchedAt,
    pendingInjection: sessionEntry.pendingInjection,
  });
}

/**
 * Safely writes a single carriage return (`\r`) to an active managed PTY when it is neither
 * mid-injection, externally locked, nor receiving human keyboard input.
 */
export function nudgeManagedPtyEnter(ptyKey: string): NudgeManagedPtyEnterResult {
  const session = ptySessionsMap.get(ptyKey);
  if (!session) {
    return { nudged: false, reason: 'not_found' };
  }
  if (session.externalLockDetected) {
    return { nudged: false, reason: 'external_locked' };
  }
  if (session.pendingInjection || (awaitingWindowsCodexSubmit.has(session) && session.lastInjectionCompletedAt == null)) {
    return { nudged: false, reason: 'pending_injection' };
  }
  if (isUserTypingActive(session)) {
    return { nudged: false, reason: 'user_typing' };
  }
  try {
    session.pty.write('\r');
    return { nudged: true };
  } catch {
    return { nudged: false, reason: 'write_failed' };
  }
}
