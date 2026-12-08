import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { IPty } from 'node-pty';
import { WebSocket } from 'ws';

import { readAgyConversationSummary } from '@/modules/providers/index.js';
import { DEC_SYNC_QUERY } from '@/modules/websocket/services/dec2026-sync.service.js';
import {
  applyBrowserUserInputState,
  bindIndexedCodexShellSession,
  bindProviderSession,
  cleanupSessionResources,
  clearPendingOutput,
  evictHotPtys,
  findManagedPtyBySessionId,
  killPtyProcessTree,
  ptySessionsMap,
  sendExternalLockFrame,
  spawnManagedPtyEntry,
} from '@/modules/websocket/services/pty-pool.service.js';
import {
  MAX_ANNOUNCED_AUTH_URLS,
  SAFE_SESSION_ID_PATTERN,
  SHELL_URL_PARSE_BUFFER_LIMIT,
  clampTerminalDimension,
  extractUrlsFromText,
  normalizeDetectedUrl,
  parseShellMessage,
  readBoolean,
  readColorScheme,
  readString,
  resolveResumeSessionId,
  sendClaudeColorScheme,
  shouldAutoOpenUrlFromOutput,
  type ShellWebSocketDependencies,
} from '@/modules/websocket/services/shell-command-builder.js';
import { stripAnsiSequences } from '@/shared/utils.js';

export {
  createClaudeSessionBusyReader,
  readClaudeSessionBusy,
  type ClaudeSessionBusyLookup,
  type ClaudeSessionBusyState,
  type CreateClaudeSessionBusyReaderOptions,
  type ReadClaudeSessionBusyFn,
} from '@/modules/websocket/services/provider-busy-probe.js';

export {
  resolvePlainShellLaunch,
  type PlainShellLaunch,
  type ResolvePlainShellOptions,
} from '@/modules/websocket/services/shell-command-builder.js';

export {
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  DEFAULT_HOT_PTY_SWEEP_INTERVAL_MS,
  DEFAULT_IDLE_PTY_TTL_MS,
  DEFAULT_MAX_HOT_PTYS,
  applyBrowserUserInputState,
  bindIndexedCodexShellSession,
  cleanupIdleUnboundDispatchPtys,
  evictHotPtys,
  findManagedPtyBySessionId,
  getHotPtyLastActivityAt,
  getManagedPtySnapshot,
  isUserTypingActive,
  listAllManagedPtySnapshots,
  listBusyClaudeShellSessions,
  listBusyCodexShellSessions,
  listManagedPtySnapshotsForTask,
  registerHotPtyProtectionCheck,
  resolveIdlePtyTtlMs,
  resolveMaxHotPtys,
  shutdownManagedPtys,
  startHotPtyPoolSweeper,
  stopHotPtyPoolSweeper,
  subscribeManagedPtyLifecycle,
  type EvictHotPtysOptions,
  type EvictHotPtysResult,
  type HotPtyEvictionReason,
  type HotPtyEvictionRecord,
  type HotPtyProtectionCheck,
  type ManagedPtyLifecycleEvent,
  type ManagedPtyStatusSnapshot,
} from '@/modules/websocket/services/pty-pool.service.js';

export {
  dispatchManagedPtySession,
  formatBracketedPaste,
  nudgeManagedPtyEnter,
  type DispatchManagedPtyInput,
  type DispatchManagedPtyResult,
  type DispatchManagedPtyTiming,
  type DispatchProvider,
  type NudgeManagedPtyEnterResult,
} from '@/modules/websocket/services/pty-dispatch.service.js';

/**
 * Connects the standalone Shell UI WebSocket to a retained managed PTY while
 * keeping process lifecycle ownership on the server.
 */
export function handleShellConnection(
  ws: WebSocket,
  dependencies: ShellWebSocketDependencies,
): void {
  console.log('[INFO] Shell websocket connected');

  let shellProcess: IPty | null = null;
  let ptySessionKey: string | null = null;
  let urlDetectionBuffer = '';
  const announcedAuthUrls = new Set<string>();

  ws.on('message', async (rawMessage) => {
    try {
      const data = parseShellMessage(rawMessage);
      if (!data?.type) {
        throw new Error('Invalid websocket payload');
      }

      if (data.type === 'init') {
        if (ptySessionKey) return;
        const projectPath = readString(data.projectPath, process.cwd());
        const sessionId = readString(data.sessionId) || null;
        const terminalId = readString(data.terminalId) || null;
        if (terminalId && !SAFE_SESSION_ID_PATTERN.test(terminalId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid terminal ID' }));
          return;
        }
        const hasSession = readBoolean(data.hasSession);
        const provider = readString(data.provider, 'claude');
        const initialCommand = readString(data.initialCommand);
        const forceRestart = readBoolean(data.forceRestart);
        const colorScheme = readColorScheme(data.colorScheme);
        const isPlainShell =
          readBoolean(data.isPlainShell)
          || (!!initialCommand && !hasSession)
          || provider === 'plain-shell';
        const resumeSessionId = isPlainShell ? '' : resolveResumeSessionId(data, dependencies);

        urlDetectionBuffer = '';
        announcedAuthUrls.clear();

        const resolvedProjectPath = path.resolve(projectPath);
        try {
          const stats = fs.statSync(resolvedProjectPath);
          if (!stats.isDirectory()) {
            throw new Error('Not a directory');
          }
        } catch {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid project path' }));
          return;
        }

        if (sessionId && !SAFE_SESSION_ID_PATTERN.test(sessionId)) {
          ws.send(JSON.stringify({ type: 'error', message: 'Invalid session ID' }));
          return;
        }

        const isLoginCommand =
          !!initialCommand
          && (initialCommand.includes('setup-token')
            || initialCommand.includes('cursor-agent login')
            || initialCommand.includes('auth login'));

        const commandSuffix =
          isPlainShell && initialCommand
            ? `_cmd_${Buffer.from(initialCommand).toString('base64')}`
            : '';
        const normalizedKeyPath = os.platform() === 'win32' ? resolvedProjectPath.toLowerCase() : resolvedProjectPath;
        ptySessionKey = `${normalizedKeyPath}_${provider}_${sessionId ?? terminalId ?? 'default'}${commandSuffix}`;

        const lookupIds = [resumeSessionId, sessionId].filter((value): value is string => Boolean(value));
        if (!isPlainShell && hasSession && lookupIds.length > 0) {
          if (provider === 'codex' && resumeSessionId) bindIndexedCodexShellSession(resumeSessionId);
          const retained = findManagedPtyBySessionId(provider, lookupIds);
          if (retained) ptySessionKey = retained[0];
        }

        if (isLoginCommand || forceRestart) {
          const oldSession = ptySessionsMap.get(ptySessionKey);
          if (oldSession) {
            if (oldSession.ws && oldSession.ws !== ws && oldSession.ws.readyState === WebSocket.OPEN) {
              oldSession.ws.send(JSON.stringify({ type: 'superseded' }));
            }
            cleanupSessionResources(oldSession);
            killPtyProcessTree(oldSession.pty);
            ptySessionsMap.delete(ptySessionKey);
          }
        }

        let existingSession =
          isLoginCommand || forceRestart ? null : ptySessionsMap.get(ptySessionKey);
        if (existingSession?.externalLockDetected) {
          cleanupSessionResources(existingSession);
          killPtyProcessTree(existingSession.pty);
          ptySessionsMap.delete(ptySessionKey);
          existingSession = null;
        }
        if (
          existingSession
          && resumeSessionId
          && existingSession.providerSessionId
          && existingSession.providerSessionId !== resumeSessionId
        ) {
          ptySessionKey = `${ptySessionKey}_${Date.now()}`;
          existingSession = null;
        }
        if (existingSession) {
          shellProcess = existingSession.pty;
          clearPendingOutput(existingSession);
          if (existingSession.ws && existingSession.ws !== ws && existingSession.ws.readyState === WebSocket.OPEN) {
            existingSession.ws.send(JSON.stringify({ type: 'superseded' }));
          }
          existingSession.ws = ws;
          ws.send(
            JSON.stringify({
              type: 'replay',
              data: existingSession.buffer.join('').replaceAll(DEC_SYNC_QUERY, ''),
              cols: existingSession.pty.cols,
              rows: existingSession.pty.rows,
            }),
          );
          sendClaudeColorScheme(ws, existingSession.claudeColorScheme);
          if (existingSession.providerSessionId) {
            ws.send(JSON.stringify({ type: 'session', sessionId: existingSession.providerSessionId, provider }));
          }
          return;
        }

        if (!isPlainShell && provider === 'agy' && hasSession && resumeSessionId && !forceRestart) {
          const readAgySummary = dependencies.readAgyConversationSummary ?? readAgyConversationSummary;
          const externalSummary = readAgySummary(resumeSessionId);
          if (externalSummary?.status === 'running') {
            ptySessionKey = null;
            sendExternalLockFrame(ws, 'agy', resumeSessionId, externalSummary);
            return;
          }
        }

        evictHotPtys({
          readAgySummary: dependencies.readAgyConversationSummary,
          readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
        });

        const currentKey = ptySessionKey;
        const { sessionEntry, claudeColorScheme } = spawnManagedPtyEntry({
          ptyKey: currentKey,
          message: data,
          resolvedProjectPath,
          displayProjectPath: projectPath,
          provider,
          sessionId,
          resumeSessionId,
          colorScheme,
          isLoginCommand,
          ws,
          dependencies,
          onProcessExited: () => {
            if (ptySessionKey === currentKey) {
              shellProcess = null;
            }
          },
          onSocketAuthOutput: (session, chunk) => {
            const hasUrlHint =
              isLoginCommand
              || chunk.includes('http://')
              || chunk.includes('https://')
              || chunk.includes('OPEN_URL:')
              || urlDetectionBuffer.length > 0;

            if (!hasUrlHint) return;
            const cleanChunk = stripAnsiSequences(chunk);
            urlDetectionBuffer = `${urlDetectionBuffer}${cleanChunk}`.slice(-SHELL_URL_PARSE_BUFFER_LIMIT);
            if (!/https?:\/\//i.test(urlDetectionBuffer)) {
              urlDetectionBuffer = '';
              return;
            }

            const emitAuthUrl = (detectedUrl: string, autoOpen = false) => {
              const normalizedUrl = normalizeDetectedUrl(detectedUrl);
              if (!normalizedUrl) {
                return;
              }

              const isNewUrl = !announcedAuthUrls.has(normalizedUrl);
              if (isNewUrl) {
                if (announcedAuthUrls.size >= MAX_ANNOUNCED_AUTH_URLS) {
                  announcedAuthUrls.clear();
                }
                announcedAuthUrls.add(normalizedUrl);
                if (session.ws && session.ws.readyState === WebSocket.OPEN) {
                  session.ws.send(
                    JSON.stringify({
                      type: 'auth_url',
                      url: normalizedUrl,
                      autoOpen,
                    }),
                  );
                }
              }
            };

            const normalizedDetectedUrls = extractUrlsFromText(urlDetectionBuffer)
              .map((url) => normalizeDetectedUrl(url))
              .filter((url): url is string => Boolean(url));

            const dedupedDetectedUrls = Array.from(new Set(normalizedDetectedUrls)).filter(
              (url, _, urls) =>
                !urls.some((otherUrl) => otherUrl !== url && otherUrl.startsWith(url)),
            );

            dedupedDetectedUrls.forEach((url) => emitAuthUrl(url, false));

            if (shouldAutoOpenUrlFromOutput(cleanChunk) && dedupedDetectedUrls.length > 0) {
              const bestUrl = dedupedDetectedUrls.reduce((longest, current) =>
                current.length > longest.length ? current : longest,
              );
              emitAuthUrl(bestUrl, true);
            }
          },
        });
        shellProcess = sessionEntry.pty;

        let welcomeMsg = `\x1b[36mStarting terminal in: ${projectPath}\x1b[0m\r\n`;
        if (!isPlainShell) {
          const providerName =
            provider === 'cursor'
              ? 'Cursor'
              : provider === 'codex'
                ? 'Codex'
                : provider === 'opencode'
                  ? 'OpenCode'
                  : provider === 'agy'
                    ? 'AGY'
                    : 'Claude';
          welcomeMsg =
            hasSession && resumeSessionId
              ? `\x1b[36mResuming ${providerName} session ${resumeSessionId} in: ${projectPath}\x1b[0m\r\n`
              : `\x1b[36mStarting new ${providerName} session in: ${projectPath}\x1b[0m\r\n`;
        }

        ws.send(
          JSON.stringify({
            type: 'output',
            data: welcomeMsg,
          }),
        );
        sendClaudeColorScheme(ws, claudeColorScheme);
        return;
      }

      if (data.type === 'input') {
        const activeSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && activeSession?.ws === ws) {
          const input = readString(data.data);
          applyBrowserUserInputState(activeSession, input);
          shellProcess.write(input);
          if (activeSession.pendingClaudeSessionId && /[\r\n]/.test(input)) {
            const committedId = activeSession.pendingClaudeSessionId;
            activeSession.pendingClaudeSessionId = null;
            bindProviderSession(activeSession, committedId);
          }
        }
        return;
      }

      if (data.type === 'resize') {
        if (shellProcess && ptySessionKey && ptySessionsMap.get(ptySessionKey)?.ws === ws) {
          shellProcess.resize(
            clampTerminalDimension(data.cols, 80, 10, 500),
            clampTerminalDimension(data.rows, 24, 4, 200),
          );
        }
        return;
      }

      if (data.type === 'kill') {
        const closingSession = ptySessionKey ? ptySessionsMap.get(ptySessionKey) : undefined;
        if (shellProcess && ptySessionKey && closingSession?.ws === ws) {
          const closingKey = ptySessionKey;
          ptySessionKey = null;
          cleanupSessionResources(closingSession);
          ptySessionsMap.delete(closingKey);
          killPtyProcessTree(shellProcess);
          shellProcess = null;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Shell WebSocket error:', message);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(
          JSON.stringify({
            type: 'output',
            data: `\r\n\x1b[31mError: ${message}\x1b[0m\r\n`,
          }),
        );
      }
    }
  });

  ws.on('close', () => {
    if (!ptySessionKey) {
      return;
    }

    const session = ptySessionsMap.get(ptySessionKey);
    if (!session) {
      return;
    }

    if (session.ws !== ws) {
      return;
    }

    clearPendingOutput(session);
    session.ws = null;
    evictHotPtys({
      readAgySummary: dependencies.readAgyConversationSummary,
      readClaudeSessionBusy: dependencies.readClaudeSessionBusy,
    });
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}
