import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as lark from '@larksuiteoapi/node-sdk';

import type { FeishuBridgeMode } from '@/modules/database/index.js';
import {
  parseFeishuMessagePayload,
  type FeishuInboundMention,
  type FeishuInteractiveCard,
} from '@/modules/im-bridge/feishu.cards.js';
import { buildAugmentedCliEnv } from '@/shared/cli-paths.js';

export type FeishuChatSummary = {
  chatId: string;
  name: string;
  description?: string;
  avatar?: string;
};

export type FeishuBotInfo = {
  reachable: boolean;
  appId?: string;
  botName: string | null;
  botOpenId: string | null;
  ownerOpenId: string | null;
  ownerName: string | null;
  larkCliReady?: boolean;
  error?: string;
};

export type FeishuCreateChatInput = {
  name: string;
  userOpenIds: string[];
  description?: string;
  avatarBuffer?: Buffer;
};

export type FeishuCreatedChat = {
  chatId: string;
  name: string;
  avatarUploaded: boolean;
};

export type FeishuInboundEvent = {
  messageId: string;
  chatId: string;
  chatType: 'p2p' | 'group';
  senderOpenId: string;
  senderType: 'user' | 'bot' | 'unknown';
  messageType: string;
  text: string;
  rawContent: string;
  imageKeys: string[];
  mentions: FeishuInboundMention[];
  createTime?: string;
};

export type FeishuTransportStatusUpdate = {
  status: 'connecting' | 'connected' | 'reconnecting' | 'error' | 'disabled';
  error?: string | null;
};

/**
 * Unified bidirectional Feishu transport interface implemented by both
 * `FeishuLarkCliTransport` (zero-secret local `lark-cli`) and `FeishuSdkTransport` (`@larksuiteoapi/node-sdk`).
 * Consumed by `im-bridge.service.ts` and mocked in `im-bridge.test.ts`.
 */
export interface FeishuTransport {
  readonly mode: FeishuBridgeMode;
  start(
    onEvent: (event: FeishuInboundEvent) => void | Promise<void>,
    onStatusChange?: (update: FeishuTransportStatusUpdate) => void,
  ): Promise<void>;
  stop(): Promise<void>;
  getBotInfo(): Promise<FeishuBotInfo>;
  listChats(): Promise<FeishuChatSummary[]>;
  createChat(input: FeishuCreateChatInput): Promise<FeishuCreatedChat>;
  sendCard(chatId: string, card: FeishuInteractiveCard): Promise<{ messageId: string }>;
  sendImage(chatId: string, imageBuffer: Buffer, filename: string): Promise<{ messageId: string; imageKey: string }>;
  downloadMessageImage(messageId: string, imageKey: string, destPath: string): Promise<{ path: string }>;
}

export type LarkCliAuthProbe = {
  installed: boolean;
  botReady: boolean;
  appId: string | null;
  ownerOpenId: string | null;
  ownerName: string | null;
  error?: string;
};

type ExecCliResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

const CLI_COMMAND_TIMEOUT_MS = 25_000;
const RECONNECT_BASE_DELAY_MS = 1_500;
const RECONNECT_MAX_DELAY_MS = 30_000;

export type FeishuDomainOption = 'feishu' | 'lark' | (string & {});

function resolveLarkCliBinary(binary?: string): string {
  const explicit = binary?.trim();
  if (explicit) return explicit;
  const fromEnv = process.env.LARK_CLI_PATH?.trim();
  return fromEnv || 'lark-cli';
}

function resolveSdkDomain(domain?: FeishuDomainOption): lark.Domain | string {
  const raw = (domain ?? process.env.FEISHU_DOMAIN ?? 'feishu').trim();
  const lower = raw.toLowerCase();
  if (!raw || lower === 'feishu') return lark.Domain.Feishu;
  if (lower === 'lark') return lark.Domain.Lark;
  return raw;
}

function runLarkCliCommand(
  args: string[],
  options?: {
    stdin?: string;
    cwd?: string;
    timeoutMs?: number;
    binary?: string;
  },
): Promise<ExecCliResult> {
  return new Promise((resolve, reject) => {
    const initialBinary = resolveLarkCliBinary(options?.binary);
    const env = buildAugmentedCliEnv();
    const timeoutMs = options?.timeoutMs ?? CLI_COMMAND_TIMEOUT_MS;

    const run = (binary: string, useShell: boolean) => {
      const child = spawn(binary, args, {
        cwd: options?.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: useShell,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill error on timeout.
        }
        reject(new Error(`lark-cli ${args.slice(0, 2).join(' ')} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
      child.on('error', (error: NodeJS.ErrnoException) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (
          process.platform === 'win32'
          && !useShell
          && error?.code === 'ENOENT'
          && !binary.toLowerCase().endsWith('.cmd')
          && !binary.toLowerCase().endsWith('.exe')
        ) {
          run(`${binary}.cmd`, true);
          return;
        }
        reject(error);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          code,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });

      if (options?.stdin !== undefined) {
        child.stdin?.write(options.stdin, 'utf8');
      }
      child.stdin?.end();
    };

    run(initialBinary, false);
  });
}

function parseJsonObjectLenient(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // Some CLI outputs include trailing notices or leading log lines; extract outermost JSON object.
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractCliErrorMessage(parsed: Record<string, unknown> | null, stderr: string, fallback: string): string {
  if (parsed) {
    const errObj = parsed.error as Record<string, unknown> | string | undefined;
    if (typeof errObj === 'string' && errObj.trim()) return errObj.trim();
    if (errObj && typeof errObj === 'object' && typeof errObj.message === 'string' && errObj.message.trim()) {
      return errObj.message.trim();
    }
    if (typeof parsed.msg === 'string' && parsed.msg.trim()) return parsed.msg.trim();
  }
  const cleanStderr = stderr.trim();
  return cleanStderr || fallback;
}

/**
 * Probes local `lark-cli auth status` without reading secrets, returning bot readiness and detected owner OpenID/name.
 * Used by `im-bridge.service.ts` for status display and zero-config setup.
 */
export async function probeLarkCliAuthStatus(
  binary?: string,
  execCli: typeof runLarkCliCommand = runLarkCliCommand,
): Promise<LarkCliAuthProbe> {
  try {
    const result = await execCli(['auth', 'status'], {
      binary: resolveLarkCliBinary(binary),
      timeoutMs: 8_000,
    });
    const parsed = parseJsonObjectLenient(result.stdout);
    if (!parsed) {
      return {
        installed: true,
        botReady: false,
        appId: null,
        ownerOpenId: null,
        ownerName: null,
        error: extractCliErrorMessage(null, result.stderr, 'Unexpected output from `lark-cli auth status`'),
      };
    }

    const identities = (parsed.identities as Record<string, unknown> | undefined) ?? {};
    const bot = (identities.bot as Record<string, unknown> | undefined) ?? {};
    const user = (identities.user as Record<string, unknown> | undefined) ?? {};
    const botReady = bot.status === 'ready' || bot.available === true;
    const appId = typeof parsed.appId === 'string' && parsed.appId.trim() ? parsed.appId.trim() : null;
    const ownerOpenId = typeof user.openId === 'string' && user.openId.trim() ? user.openId.trim() : null;
    const ownerName = typeof user.userName === 'string' && user.userName.trim() ? user.userName.trim() : null;

    return {
      installed: true,
      botReady,
      appId,
      ownerOpenId,
      ownerName,
      ...(!botReady ? { error: typeof bot.message === 'string' ? bot.message : 'Bot identity not ready in lark-cli' } : {}),
    };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    const missing = err?.code === 'ENOENT';
    return {
      installed: !missing,
      botReady: false,
      appId: null,
      ownerOpenId: null,
      ownerName: null,
      error: missing ? '未检测到本机 lark-cli，请先安装或切换到独立飞书应用（SDK）模式' : (err?.message || String(error)),
    };
  }
}

/** Normalizes one NDJSON event emitted by `lark-cli event consume im.message.receive_v1 --as bot`. */
export function normalizeLarkCliInboundEvent(rawLine: string): FeishuInboundEvent | null {
  const parsed = parseJsonObjectLenient(rawLine);
  if (!parsed) return null;

  const messageId =
    (typeof parsed.message_id === 'string' ? parsed.message_id : '')
    || (typeof parsed.id === 'string' ? parsed.id : '');
  const chatId = typeof parsed.chat_id === 'string' ? parsed.chat_id : '';
  if (!messageId.trim() || !chatId.trim()) return null;

  const rawChatType = typeof parsed.chat_type === 'string' ? parsed.chat_type.trim().toLowerCase() : '';
  const chatType: 'p2p' | 'group' = rawChatType === 'p2p' ? 'p2p' : 'group';

  const senderOpenId = typeof parsed.sender_id === 'string' ? parsed.sender_id.trim() : '';
  const rawSenderType = typeof parsed.sender_type === 'string' ? parsed.sender_type.trim().toLowerCase() : '';
  const senderType: 'user' | 'bot' | 'unknown' =
    rawSenderType === 'user' ? 'user' : rawSenderType === 'bot' ? 'bot' : 'unknown';

  const messageType = typeof parsed.message_type === 'string' && parsed.message_type.trim()
    ? parsed.message_type.trim()
    : 'text';
  const rawContent = typeof parsed.content === 'string' ? parsed.content : '';
  const { text, imageKeys } = parseFeishuMessagePayload({ messageType, rawContent });

  const rawMentions = Array.isArray(parsed.mentions) ? parsed.mentions : [];
  const mentions: FeishuInboundMention[] = rawMentions
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const obj = item as Record<string, unknown>;
      return {
        key: typeof obj.key === 'string' ? obj.key : '',
        openId: typeof obj.id === 'string' ? obj.id : '',
        name: typeof obj.name === 'string' ? obj.name : '',
      };
    })
    .filter((item): item is FeishuInboundMention => Boolean(item && (item.key || item.openId || item.name)));

  return {
    messageId: messageId.trim(),
    chatId: chatId.trim(),
    chatType,
    senderOpenId,
    senderType,
    messageType,
    text,
    rawContent,
    imageKeys,
    mentions,
    createTime: typeof parsed.create_time === 'string' ? parsed.create_time : undefined,
  };
}

/** Normalizes one OpenAPI v2 `im.message.receive_v1` event delivered by `@larksuiteoapi/node-sdk` WSClient. */
export function normalizeSdkInboundEvent(data: Record<string, unknown>): FeishuInboundEvent | null {
  const sender = (data.sender as Record<string, unknown> | undefined) ?? {};
  const senderIdObj = (sender.sender_id as Record<string, unknown> | undefined) ?? {};
  const message = (data.message as Record<string, unknown> | undefined) ?? {};

  const messageId = typeof message.message_id === 'string' ? message.message_id.trim() : '';
  const chatId = typeof message.chat_id === 'string' ? message.chat_id.trim() : '';
  if (!messageId || !chatId) return null;

  const rawChatType = typeof message.chat_type === 'string' ? message.chat_type.trim().toLowerCase() : '';
  const chatType: 'p2p' | 'group' = rawChatType === 'p2p' ? 'p2p' : 'group';

  const senderOpenId = typeof senderIdObj.open_id === 'string' ? senderIdObj.open_id.trim() : '';
  const rawSenderType = typeof sender.sender_type === 'string' ? sender.sender_type.trim().toLowerCase() : '';
  const senderType: 'user' | 'bot' | 'unknown' =
    rawSenderType === 'user' ? 'user' : rawSenderType === 'bot' ? 'bot' : 'unknown';

  const messageType = typeof message.message_type === 'string' && message.message_type.trim()
    ? message.message_type.trim()
    : 'text';
  const rawContent = typeof message.content === 'string' ? message.content : '';
  const { text, imageKeys } = parseFeishuMessagePayload({ messageType, rawContent });

  const rawMentions = Array.isArray(message.mentions) ? message.mentions : [];
  const mentions: FeishuInboundMention[] = rawMentions
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const obj = item as Record<string, unknown>;
      const idObj = (obj.id as Record<string, unknown> | undefined) ?? {};
      const openId =
        typeof idObj.open_id === 'string'
          ? idObj.open_id
          : (typeof obj.id === 'string' ? obj.id : '');
      return {
        key: typeof obj.key === 'string' ? obj.key : '',
        openId,
        name: typeof obj.name === 'string' ? obj.name : '',
      };
    })
    .filter((item): item is FeishuInboundMention => Boolean(item && (item.key || item.openId || item.name)));

  return {
    messageId,
    chatId,
    chatType,
    senderOpenId,
    senderType,
    messageType,
    text,
    rawContent,
    imageKeys,
    mentions,
    createTime: typeof message.create_time === 'string' ? message.create_time : undefined,
  };
}

/**
 * Local zero-secret Feishu transport backed by the pre-authenticated `lark-cli` binary (`--as bot`).
 * Consumes `im.message.receive_v1` over NDJSON with stdin held open, graceful SIGTERM shutdown,
 * and exponential backoff reconnection.
 */
export class FeishuLarkCliTransport implements FeishuTransport {
  readonly mode: FeishuBridgeMode = 'lark-cli';
  private readonly binary: string;
  private readonly execCli: typeof runLarkCliCommand;
  private child: ChildProcess | null = null;
  private stopped = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private onEventHandler: ((event: FeishuInboundEvent) => void | Promise<void>) | null = null;
  private onStatusHandler: ((update: FeishuTransportStatusUpdate) => void) | null = null;

  constructor(options?: { binary?: string; larkCliPath?: string; execCli?: typeof runLarkCliCommand }) {
    this.binary = resolveLarkCliBinary(options?.larkCliPath ?? options?.binary);
    this.execCli = options?.execCli ?? runLarkCliCommand;
  }

  async start(
    onEvent: (event: FeishuInboundEvent) => void | Promise<void>,
    onStatusChange?: (update: FeishuTransportStatusUpdate) => void,
  ): Promise<void> {
    this.onEventHandler = onEvent;
    this.onStatusHandler = onStatusChange ?? null;
    this.stopped = false;
    this.reconnectAttempt = 0;

    const probe = await probeLarkCliAuthStatus(this.binary, this.execCli);
    if (!probe.botReady) {
      const msg = probe.error || 'lark-cli bot identity is not ready';
      this.onStatusHandler?.({ status: 'error', error: msg });
      throw new Error(msg);
    }

    await this.spawnConsumer();
  }

  private spawnConsumer(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.onStatusHandler?.({ status: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting', error: null });

    return new Promise((resolve) => {
      let resolved = false;
      let isConnected = false;
      const finishInitial = () => {
        if (resolved) return;
        resolved = true;
        resolve();
      };
      const markConnected = () => {
        if (this.stopped || isConnected) return;
        isConnected = true;
        this.reconnectAttempt = 0;
        this.onStatusHandler?.({ status: 'connected', error: null });
        finishInitial();
      };

      const env = buildAugmentedCliEnv();
      const useWinCmdFallback =
        process.platform === 'win32'
        && !this.binary.toLowerCase().endsWith('.cmd')
        && !this.binary.toLowerCase().endsWith('.exe');
      const spawnConsumerChild = (binary: string, useShell: boolean): ChildProcess => spawn(
        binary,
        ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
        {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: useShell,
        },
      );

      let retriedWithWinCmd = false;
      const attachChild = (child: ChildProcess) => {
        this.child = child;
        // Keep child.stdin intentionally open (no EOF) so `lark-cli event consume` stays alive.

        const MAX_STDOUT_CARRY_CHARS = 2 * 1024 * 1024;
        let stdoutCarry = '';
        let droppingOversizedLine = false;
        child.stdout?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          if (droppingOversizedLine) {
            const newlineIdx = text.indexOf('\n');
            if (newlineIdx < 0) return;
            droppingOversizedLine = false;
            stdoutCarry = text.slice(newlineIdx + 1);
          } else {
            stdoutCarry += text;
          }

          let newlineIdx = stdoutCarry.indexOf('\n');
          while (newlineIdx >= 0) {
            const line = stdoutCarry.slice(0, newlineIdx).trim();
            stdoutCarry = stdoutCarry.slice(newlineIdx + 1);
            if (line) {
              const event = normalizeLarkCliInboundEvent(line);
              if (event) {
                markConnected();
                if (this.onEventHandler) {
                  void Promise.resolve(this.onEventHandler(event)).catch((err) => {
                    console.error('[ImBridge] Error handling inbound lark-cli event:', err);
                  });
                }
              }
            }
            newlineIdx = stdoutCarry.indexOf('\n');
          }

          if (stdoutCarry.length > MAX_STDOUT_CARRY_CHARS) {
            console.warn(
              `[ImBridge] lark-cli stdout line exceeded ${MAX_STDOUT_CARRY_CHARS} chars without newline; dropping oversized buffer.`,
            );
            stdoutCarry = '';
            droppingOversizedLine = true;
          }
        });

        let stderrTail = '';
        child.stderr?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          stderrTail = `${stderrTail}${text}`.slice(-2000);
          if (/\[event\]\s*ready/i.test(text) || /\bconnected\b/i.test(text)) {
            markConnected();
          }
        });

        // Do not block `start()` indefinitely if the CLI takes longer to finish handshake,
        // but never fabricate a `connected` status before receiving a real ready signal or event.
        const initialWaitTimer = setTimeout(() => {
          finishInitial();
        }, 4_000);
        initialWaitTimer.unref?.();

        let handledTermination = false;

        child.on('error', (error: NodeJS.ErrnoException) => {
          clearTimeout(initialWaitTimer);
          if (useWinCmdFallback && !retriedWithWinCmd && error?.code === 'ENOENT') {
            retriedWithWinCmd = true;
            attachChild(spawnConsumerChild(`${this.binary}.cmd`, true));
            return;
          }
          if (this.child === child) this.child = null;
          this.onStatusHandler?.({ status: 'error', error: error.message });
          finishInitial();
          if (handledTermination) return;
          handledTermination = true;
          this.scheduleReconnect(error.message);
        });

        child.on('exit', (code, signal) => {
          clearTimeout(initialWaitTimer);
          if (this.child === child) this.child = null;
          finishInitial();
          if (this.stopped || handledTermination) return;
          handledTermination = true;
          const reason = stderrTail.trim() || `lark-cli event stream exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
          this.scheduleReconnect(reason);
        });
      };

      attachChild(spawnConsumerChild(this.binary, false));
    });
  }

  private scheduleReconnect(errorMessage: string): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt += 1;
    const delayMs = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.min(this.reconnectAttempt - 1, 5)),
    );
    this.onStatusHandler?.({ status: 'reconnecting', error: errorMessage });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        void this.spawnConsumer();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(finish, 3_000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        finish();
      });
      try {
        // Graceful SIGTERM only — never SIGKILL (`kill -9`) so `lark-cli` unregisters cleanly.
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        finish();
      }
      try {
        child.stdin?.end();
      } catch {
        // Ignore stdin close error.
      }
    });
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    const probe = await probeLarkCliAuthStatus(this.binary, this.execCli);
    if (!probe.botReady) {
      return {
        reachable: false,
        appId: probe.appId ?? undefined,
        botName: null,
        botOpenId: null,
        ownerOpenId: probe.ownerOpenId,
        ownerName: probe.ownerName,
        larkCliReady: false,
        error: probe.error || 'lark-cli bot identity is not ready',
      };
    }

    try {
      const result = await this.execCli(['api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot'], {
        binary: this.binary,
        timeoutMs: 10_000,
      });
      const parsed = parseJsonObjectLenient(result.stdout);
      const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
      const botName = typeof data.app_name === 'string' && data.app_name.trim() ? data.app_name.trim() : null;
      const botOpenId = typeof data.open_id === 'string' && data.open_id.trim() ? data.open_id.trim() : null;
      const ok = result.code === 0 && (parsed?.ok !== false) && Boolean(botName || botOpenId);

      return {
        reachable: ok,
        appId: probe.appId ?? undefined,
        botName,
        botOpenId,
        ownerOpenId: probe.ownerOpenId,
        ownerName: probe.ownerName,
        larkCliReady: true,
        ...(!ok ? { error: extractCliErrorMessage(parsed, result.stderr, 'Failed to query Feishu bot info') } : {}),
      };
    } catch (error) {
      return {
        reachable: false,
        appId: probe.appId ?? undefined,
        botName: null,
        botOpenId: null,
        ownerOpenId: probe.ownerOpenId,
        ownerName: probe.ownerName,
        larkCliReady: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async listChats(): Promise<FeishuChatSummary[]> {
    const result = await this.execCli(
      ['im', '+chat-list', '--as', 'bot', '--page-all', '--page-size', '50', '--format', 'json'],
      { binary: this.binary },
    );
    const parsed = parseJsonObjectLenient(result.stdout);
    if (result.code !== 0 || parsed?.ok === false) {
      throw new Error(extractCliErrorMessage(parsed, result.stderr, 'Failed to list Feishu chats'));
    }

    const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
    const rawItems =
      (Array.isArray(data.items) ? data.items : null)
      ?? (Array.isArray(data.chats) ? data.chats : null)
      ?? (Array.isArray(parsed?.items) ? parsed.items : null)
      ?? [];

    const chats: FeishuChatSummary[] = [];
    for (const item of rawItems) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const chatId = typeof obj.chat_id === 'string' ? obj.chat_id.trim() : '';
      if (!chatId) continue;
      chats.push({
        chatId,
        name: typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : chatId,
        ...(typeof obj.description === 'string' && obj.description.trim() ? { description: obj.description.trim() } : {}),
        ...(typeof obj.avatar === 'string' && obj.avatar.trim() ? { avatar: obj.avatar.trim() } : {}),
      });
    }
    return chats;
  }

  private async uploadImageKey(imageBuffer: Buffer, imageType: 'message' | 'avatar', ext = '.png'): Promise<string> {
    const safeExt = /^\.[a-z0-9]{1,8}$/i.test(ext) ? ext : '.png';
    const tmpDir = os.tmpdir();
    const fileName = `friday-feishu-img-${crypto.randomUUID()}${safeExt}`;
    const tmpFile = path.join(tmpDir, fileName);
    await fs.writeFile(tmpFile, imageBuffer);
    try {
      const result = await this.execCli(
        [
          'im',
          'images',
          'create',
          '--as',
          'bot',
          '--data',
          JSON.stringify({ image_type: imageType }),
          '--file',
          `./${fileName}`,
          '--format',
          'json',
        ],
        { binary: this.binary, cwd: tmpDir },
      );
      const parsed = parseJsonObjectLenient(result.stdout);
      const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
      const imageKey = typeof data.image_key === 'string' ? data.image_key.trim() : '';
      if (result.code !== 0 || parsed?.ok === false || !imageKey) {
        throw new Error(extractCliErrorMessage(parsed, result.stderr, 'Failed to upload image via lark-cli'));
      }
      return imageKey;
    } finally {
      await fs.unlink(tmpFile).catch(() => undefined);
    }
  }

  async createChat(input: FeishuCreateChatInput): Promise<FeishuCreatedChat> {
    const cleanName = input.name.trim().slice(0, 60) || 'FRIDAY Group';
    const cleanUsers = input.userOpenIds.map((id) => id.trim()).filter(Boolean);
    const cleanDesc = input.description?.trim().slice(0, 100);

    let avatarKey: string | null = null;
    if (input.avatarBuffer && input.avatarBuffer.length > 0) {
      try {
        avatarKey = await this.uploadImageKey(input.avatarBuffer, 'avatar', '.png');
      } catch {
        avatarKey = null;
      }
    }

    if (avatarKey) {
      try {
        const body = {
          name: cleanName,
          ...(cleanDesc ? { description: cleanDesc } : {}),
          avatar: avatarKey,
          user_id_list: cleanUsers,
          chat_mode: 'group',
          chat_type: 'private',
        };
        const result = await this.execCli(
          [
            'im',
            'chats',
            'create',
            '--as',
            'bot',
            '--user-id-type',
            'open_id',
            '--set-bot-manager',
            '--data',
            '-',
            '--format',
            'json',
          ],
          { binary: this.binary, stdin: JSON.stringify(body) },
        );
        const parsed = parseJsonObjectLenient(result.stdout);
        const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
        const chatId = typeof data.chat_id === 'string' ? data.chat_id.trim() : '';
        if (result.code === 0 && parsed?.ok !== false && chatId) {
          return { chatId, name: cleanName, avatarUploaded: true };
        }
      } catch {
        // Fall back to avatar-free +chat-create below.
      }
    }

    const args = [
      'im',
      '+chat-create',
      '--as',
      'bot',
      '--name',
      cleanName,
      '--type',
      'private',
      '--set-bot-manager',
      '--format',
      'json',
    ];
    if (cleanDesc) {
      args.push('--description', cleanDesc);
    }
    if (cleanUsers.length > 0) {
      args.push('--users', cleanUsers.join(','));
    }

    const result = await this.execCli(args, { binary: this.binary });
    const parsed = parseJsonObjectLenient(result.stdout);
    const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
    const chatId = typeof data.chat_id === 'string' ? data.chat_id.trim() : '';
    if (result.code !== 0 || parsed?.ok === false || !chatId) {
      throw new Error(extractCliErrorMessage(parsed, result.stderr, 'Failed to create Feishu chat'));
    }

    return { chatId, name: cleanName, avatarUploaded: false };
  }

  async sendCard(chatId: string, card: FeishuInteractiveCard): Promise<{ messageId: string }> {
    const result = await this.execCli(
      [
        'im',
        '+messages-send',
        '--as',
        'bot',
        '--chat-id',
        chatId,
        '--msg-type',
        'interactive',
        '--content',
        '-',
        '--format',
        'json',
      ],
      { binary: this.binary, stdin: JSON.stringify(card) },
    );
    const parsed = parseJsonObjectLenient(result.stdout);
    const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
    const messageId =
      (typeof data.message_id === 'string' ? data.message_id.trim() : '')
      || (typeof parsed?.message_id === 'string' ? parsed.message_id.trim() : '');
    if (result.code !== 0 || parsed?.ok === false) {
      throw new Error(extractCliErrorMessage(parsed, result.stderr, 'Failed to send Feishu card'));
    }
    return { messageId: messageId || `lark-cli-${crypto.randomUUID()}` };
  }

  async sendImage(
    chatId: string,
    imageBuffer: Buffer,
    filename: string,
  ): Promise<{ messageId: string; imageKey: string }> {
    const ext = path.extname(filename) || '.png';
    const imageKey = await this.uploadImageKey(imageBuffer, 'message', ext);
    const result = await this.execCli(
      [
        'im',
        '+messages-send',
        '--as',
        'bot',
        '--chat-id',
        chatId,
        '--image',
        imageKey,
        '--format',
        'json',
      ],
      { binary: this.binary },
    );
    const parsed = parseJsonObjectLenient(result.stdout);
    const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
    const messageId =
      (typeof data.message_id === 'string' ? data.message_id.trim() : '')
      || (typeof parsed?.message_id === 'string' ? parsed.message_id.trim() : '');
    if (result.code !== 0 || parsed?.ok === false) {
      throw new Error(extractCliErrorMessage(parsed, result.stderr, 'Failed to send Feishu image'));
    }
    return { messageId: messageId || `lark-cli-img-${crypto.randomUUID()}`, imageKey };
  }

  async downloadMessageImage(messageId: string, imageKey: string, destPath: string): Promise<{ path: string }> {
    const destDir = path.dirname(destPath);
    const fileName = path.basename(destPath);
    await fs.mkdir(destDir, { recursive: true });
    const result = await this.execCli(
      [
        'im',
        '+messages-resources-download',
        '--as',
        'bot',
        '--message-id',
        messageId,
        '--file-key',
        imageKey,
        '--type',
        'image',
        '--output',
        `./${fileName}`,
        '--format',
        'json',
      ],
      { binary: this.binary, cwd: destDir },
    );
    const parsed = parseJsonObjectLenient(result.stdout);
    if (result.code !== 0 || parsed?.ok === false) {
      throw new Error(extractCliErrorMessage(parsed, result.stderr, 'Failed to download Feishu message image'));
    }
    const data = (parsed?.data as Record<string, unknown> | undefined) ?? parsed ?? {};
    const reportedOutput =
      typeof data.output === 'string' && data.output.trim()
        ? data.output.trim()
        : (typeof data.path === 'string' && data.path.trim() ? data.path.trim() : '');
    if (reportedOutput) {
      const resolvedReported = path.resolve(destDir, reportedOutput);
      const resolvedDest = path.resolve(destPath);
      if (resolvedReported !== resolvedDest) {
        await fs.copyFile(resolvedReported, resolvedDest);
        await fs.unlink(resolvedReported).catch(() => undefined);
      }
    }
    return { path: destPath };
  }
}

/**
 * Standalone Feishu transport backed by the official `@larksuiteoapi/node-sdk`
 * (`WSClient` long-connection + `Client` REST APIs), cross-platform for Mac and Windows.
 */
export class FeishuSdkTransport implements FeishuTransport {
  readonly mode: FeishuBridgeMode = 'sdk';
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly domain: lark.Domain | string;
  private readonly client: lark.Client;
  private wsClient: lark.WSClient | null = null;

  constructor(options: { appId: string; appSecret: string; domain?: FeishuDomainOption }) {
    this.appId = options.appId.trim();
    this.appSecret = options.appSecret.trim();
    this.domain = resolveSdkDomain(options.domain);
    this.client = new lark.Client({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.domain,
      loggerLevel: lark.LoggerLevel.warn,
    });
  }

  async start(
    onEvent: (event: FeishuInboundEvent) => void | Promise<void>,
    onStatusChange?: (update: FeishuTransportStatusUpdate) => void,
  ): Promise<void> {
    if (!this.appId || !this.appSecret) {
      const msg = '独立应用模式需要填写 App ID 与 App Secret';
      onStatusChange?.({ status: 'error', error: msg });
      throw new Error(msg);
    }

    onStatusChange?.({ status: 'connecting', error: null });
    const dispatcher = new lark.EventDispatcher({}).register({
      'im.message.receive_v1': async (data: unknown) => {
        if (!data || typeof data !== 'object') return;
        const normalized = normalizeSdkInboundEvent(data as Record<string, unknown>);
        if (normalized) {
          await onEvent(normalized);
        }
      },
    });

    this.wsClient = new lark.WSClient({
      appId: this.appId,
      appSecret: this.appSecret,
      domain: this.domain,
      loggerLevel: lark.LoggerLevel.warn,
    });

    await this.wsClient.start({ eventDispatcher: dispatcher });
    onStatusChange?.({ status: 'connected', error: null });
  }

  async stop(): Promise<void> {
    const ws = this.wsClient;
    this.wsClient = null;
    if (ws) {
      try {
        ws.close({ force: true });
      } catch {
        // Ignore close errors.
      }
    }
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    if (!this.appId || !this.appSecret) {
      return {
        reachable: false,
        appId: this.appId || undefined,
        botName: null,
        botOpenId: null,
        ownerOpenId: null,
        ownerName: null,
        error: 'App ID 与 App Secret 不能为空',
      };
    }

    try {
      const resp = (await this.client.request({
        method: 'GET',
        url: '/open-apis/bot/v3/info',
      })) as Record<string, unknown>;
      const bot = (resp.bot as Record<string, unknown> | undefined)
        ?? (resp.data as Record<string, unknown> | undefined)
        ?? resp;
      const botName = typeof bot.app_name === 'string' && bot.app_name.trim() ? bot.app_name.trim() : null;
      const botOpenId = typeof bot.open_id === 'string' && bot.open_id.trim() ? bot.open_id.trim() : null;
      const ok = Boolean(botName || botOpenId) && (resp.code === undefined || resp.code === 0);
      return {
        reachable: ok,
        appId: this.appId,
        botName,
        botOpenId,
        ownerOpenId: null,
        ownerName: null,
        ...(!ok ? { error: typeof resp.msg === 'string' ? resp.msg : 'Failed to fetch Feishu bot info' } : {}),
      };
    } catch (error) {
      return {
        reachable: false,
        appId: this.appId,
        botName: null,
        botOpenId: null,
        ownerOpenId: null,
        ownerName: null,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async listChats(): Promise<FeishuChatSummary[]> {
    const chats: FeishuChatSummary[] = [];
    let pageToken: string | undefined;

    for (let page = 0; page < 10; page += 1) {
      const resp = await this.client.im.v1.chat.list({
        params: {
          page_size: 100,
          ...(pageToken ? { page_token: pageToken } : {}),
        },
      });
      const items = resp?.data?.items ?? [];
      for (const item of items) {
        if (!item?.chat_id) continue;
        chats.push({
          chatId: item.chat_id,
          name: item.name?.trim() || item.chat_id,
          ...(item.description?.trim() ? { description: item.description.trim() } : {}),
          ...(item.avatar?.trim() ? { avatar: item.avatar.trim() } : {}),
        });
      }
      if (!resp?.data?.has_more || !resp?.data?.page_token) {
        break;
      }
      pageToken = resp.data.page_token;
    }

    return chats;
  }

  async createChat(input: FeishuCreateChatInput): Promise<FeishuCreatedChat> {
    const cleanName = input.name.trim().slice(0, 60) || 'FRIDAY Group';
    const cleanUsers = input.userOpenIds.map((id) => id.trim()).filter(Boolean);
    const cleanDesc = input.description?.trim().slice(0, 100);

    let avatarKey: string | undefined;
    if (input.avatarBuffer && input.avatarBuffer.length > 0) {
      try {
        const uploaded = await this.client.im.v1.image.create({
          data: {
            image_type: 'avatar',
            image: input.avatarBuffer,
          },
        });
        if (uploaded?.image_key) {
          avatarKey = uploaded.image_key;
        }
      } catch {
        avatarKey = undefined;
      }
    }

    const createOnce = async (withAvatar: boolean) =>
      this.client.im.v1.chat.create({
        params: {
          user_id_type: 'open_id',
          set_bot_manager: true,
        },
        data: {
          name: cleanName,
          ...(cleanDesc ? { description: cleanDesc } : {}),
          ...(withAvatar && avatarKey ? { avatar: avatarKey } : {}),
          user_id_list: cleanUsers,
          chat_mode: 'group',
          chat_type: 'private',
        },
      });

    let resp;
    let avatarUploaded = Boolean(avatarKey);
    try {
      resp = await createOnce(Boolean(avatarKey));
    } catch (error) {
      if (!avatarKey) throw error;
      avatarUploaded = false;
      resp = await createOnce(false);
    }

    const chatId = resp?.data?.chat_id?.trim() || '';
    if (!chatId) {
      throw new Error(resp?.msg || 'Failed to create Feishu chat via SDK');
    }

    return { chatId, name: cleanName, avatarUploaded };
  }

  async sendCard(chatId: string, card: FeishuInteractiveCard): Promise<{ messageId: string }> {
    const resp = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'interactive',
        content: JSON.stringify(card),
      },
    });
    const messageId = resp?.data?.message_id?.trim() || '';
    if (!messageId && resp?.code && resp.code !== 0) {
      throw new Error(resp.msg || `Feishu SDK sendCard failed (code=${resp.code})`);
    }
    return { messageId: messageId || `sdk-${crypto.randomUUID()}` };
  }

  async sendImage(
    chatId: string,
    imageBuffer: Buffer,
    _filename: string,
  ): Promise<{ messageId: string; imageKey: string }> {
    const uploaded = await this.client.im.v1.image.create({
      data: {
        image_type: 'message',
        image: imageBuffer,
      },
    });
    const imageKey = uploaded?.image_key?.trim() || '';
    if (!imageKey) {
      throw new Error('Failed to upload image to Feishu via SDK');
    }

    const resp = await this.client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: chatId,
        msg_type: 'image',
        content: JSON.stringify({ image_key: imageKey }),
      },
    });
    const messageId = resp?.data?.message_id?.trim() || '';
    if (!messageId && resp?.code && resp.code !== 0) {
      throw new Error(resp.msg || `Feishu SDK sendImage failed (code=${resp.code})`);
    }
    return { messageId: messageId || `sdk-img-${crypto.randomUUID()}`, imageKey };
  }

  async downloadMessageImage(messageId: string, imageKey: string, destPath: string): Promise<{ path: string }> {
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    const resp = await this.client.im.v1.messageResource.get({
      path: {
        message_id: messageId,
        file_key: imageKey,
      },
      params: {
        type: 'image',
      },
    });
    await resp.writeFile(destPath);
    return { path: destPath };
  }
}

/** Factory constructing the configured Feishu transport (`lark-cli` or `sdk`). Consumed by `im-bridge.service.ts`. */
export function createFeishuTransport(options: {
  mode: FeishuBridgeMode;
  appId?: string;
  appSecret?: string;
  domain?: FeishuDomainOption;
  larkCliPath?: string;
  larkCliBinary?: string;
}): FeishuTransport {
  if (options.mode === 'sdk') {
    return new FeishuSdkTransport({
      appId: options.appId ?? '',
      appSecret: options.appSecret ?? '',
      domain: options.domain,
    });
  }
  return new FeishuLarkCliTransport({
    larkCliPath: options.larkCliPath,
    binary: options.larkCliBinary,
  });
}
