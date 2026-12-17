import { promises as fsPromises } from 'node:fs';

import {
  buildEditorIpcAddress,
  computeFileRev,
  sanitizeSyncSessionId,
  validateEditorSyncPath,
  type EditorSyncPathPolicyOptions,
} from '@/modules/editor-sync/editor-sync.path-policy.js';
import { EditorPreview } from '@/modules/editor-sync/editor-sync.preview.js';
import type { EditorSyncService } from '@/modules/editor-sync/editor-sync.service.js';
import type {
  ActiveEditorKind,
  EditorBridgeConnectionState,
  EditorSyncServerMessage,
} from '@/modules/editor-sync/editor-sync.types.js';
import { NvimRpcClient, NvimRpcTimeoutError } from '@/modules/editor-sync/nvim-rpc-client.js';

const CONNECT_RETRY_INTERVAL_MS = 120;
const CONNECT_MAX_WAIT_MS = 12_000;
const PREVIEW_JUMP_ECHO_WINDOW_MS = 350;
const JUMP_TIMEOUT_MS = 4000;
const MODE_PROBE_TIMEOUT_MS = 750;
// Expire the editor operation slightly before the RPC timer, including coarse OS clocks.
const JUMP_REPLY_MARGIN_MS = 50;

const NVIM_EMIT_CURSOR = `
local function emit(ev)
  pcall(function()
    local buf = vim.api.nvim_get_current_buf()
    if vim.bo[buf].buftype ~= '' then return end
    local name = vim.api.nvim_buf_get_name(buf)
    if name == '' then return end
    local pos = vim.api.nvim_win_get_cursor(0)
    local mod = vim.bo[buf].modified and true or false
    vim.rpcnotify(ch, 'friday_editor_event', ev, name, pos[1], mod)
  end)
end
`;

/**
 * Runtime Lua hook installed into the connected Neovim instance.
 * Uses a dedicated augroup (`clear = true`) so re-attaching is 100% idempotent and
 * never touches user `init.lua`.
 */
const NVIM_SYNC_LUA_HOOK = `
local ch = ...
local group = vim.api.nvim_create_augroup('FridayEditorSync', { clear = true })
-- Keep the exact viewport and column when a tree click returns to a hidden buffer.
vim.api.nvim_create_autocmd('BufLeave', {
  group = group,
  callback = function() vim.b.friday_view = vim.fn.winsaveview() end,
})
${NVIM_EMIT_CURSOR}
local events = { 'CursorMoved', 'CursorMovedI', 'BufEnter', 'BufWritePost', 'VimLeavePre' }
local native_modified = vim.fn.exists('##BufModifiedSet') == 1
local last_modified = vim.bo.modified
if native_modified then
  table.insert(events, 'BufModifiedSet')
else
  -- Text changes include same-position edits and undo. Only forward dirty-state
  -- transitions, not every keystroke. OptionSet also catches explicit :set [no]modified.
  local function check_modified()
    if vim.bo.modified == last_modified then return end
    last_modified = vim.bo.modified
    emit('BufModifiedSet')
  end
  local changes = { 'TextChanged', 'TextChangedI' }
  if vim.fn.exists('##TextChangedP') == 1 then table.insert(changes, 'TextChangedP') end
  vim.api.nvim_create_autocmd(changes, { group = group, callback = check_modified })
  vim.api.nvim_create_autocmd('OptionSet', { group = group, pattern = 'modified', callback = check_modified })
end
vim.api.nvim_create_autocmd(
  events,
  {
    group = group,
    callback = function(args)
      if args.event == 'VimLeavePre' then
        pcall(vim.rpcnotify, ch, 'friday_editor_event', 'VimLeavePre', '', 0, false)
        return
      end
      if not native_modified and (args.event == 'BufEnter' or args.event == 'BufWritePost') then
        last_modified = vim.bo.modified
      end
      emit(args.event)
    end,
  }
)
emit('AttachSync')
`;

/**
 * Safe jump helper executed inside Neovim: sets `vim.o.hidden = true` BEFORE switching buffers
 * so unsaved dirty buffers are never discarded or blocked by E37, uses `bufadd`/`bufload` so
 * spaces & CJK paths never need `:edit` escaping, and clamps target line to buffer bounds.
 */
const NVIM_JUMP_LUA = `
local target_path, target_line, deadline = ...
local uv = vim.uv or vim.loop
-- A timed-out RPC can still run after the user completes a pending key sequence.
-- The local bridge and Neovim share the same wall clock on both pipes and sockets.
local function expired()
  local sec, usec = uv.gettimeofday()
  return sec * 1000 + usec / 1000 >= deadline
end
if expired() then return false end
vim.o.hidden = true
local current = vim.api.nvim_buf_get_name(0)
local norm_cur = vim.fs and vim.fs.normalize and vim.fs.normalize(current) or current
local norm_target = vim.fs and vim.fs.normalize and vim.fs.normalize(target_path) or target_path
local real_cur = (uv and uv.fs_realpath and current ~= '' and uv.fs_realpath(current)) or norm_cur
local real_target = (uv and uv.fs_realpath and uv.fs_realpath(target_path)) or norm_target
if real_cur ~= real_target then
  -- bufadd reuses an existing buffer by literal name. bufnr(string) accepts patterns.
  local buf = vim.fn.bufadd(target_path)
  vim.fn.bufload(buf)
  -- Loading can itself run slow user autocmds.
  if expired() then return false end
  vim.bo[buf].buflisted = true
  vim.api.nvim_set_current_buf(buf)
  if target_line == 0 and vim.b.friday_view then
    vim.fn.winrestview(vim.b.friday_view)
  end
end
if expired() then return false end
if target_line == 0 then return vim.api.nvim_win_get_cursor(0)[1] end
local total = math.max(1, vim.api.nvim_buf_line_count(0))
local clamped = math.max(1, math.min(target_line, total))
vim.api.nvim_win_set_cursor(0, { clamped, 0 })
pcall(vim.cmd, 'normal! zz')
return clamped
`;

// Check identity and modified state together inside Neovim. A queued watcher
// notification must never switch buffers, discard edits or restore a stale view.
const NVIM_REFRESH_LUA = `
local target = ...
local buf = vim.api.nvim_get_current_buf()
local uv = vim.uv or vim.loop
local current = vim.api.nvim_buf_get_name(buf)
local real = uv.fs_realpath(target)
if not real or real ~= uv.fs_realpath(current) or vim.bo[buf].buftype ~= '' or vim.bo[buf].modified then
  return false
end
local view = vim.fn.winsaveview()
local autoread = vim.bo[buf].autoread
vim.bo[buf].autoread = true
local ok = pcall(vim.cmd, 'silent checktime ' .. buf)
if vim.api.nvim_buf_is_valid(buf) then vim.bo[buf].autoread = autoread end
if vim.api.nvim_get_current_buf() == buf then vim.fn.winrestview(view) end
return ok
`;

export type EditorSyncSubscriber = (message: EditorSyncServerMessage) => void;

type EditorPosition = { filePath: string; line: number; modified: boolean };

type ActiveBridgeSession = {
  syncSessionId: string;
  editor: ActiveEditorKind;
  ipcAddress: string | null;
  subscribers: Set<EditorSyncSubscriber>;
  client: NvimRpcClient | null;
  state: EditorBridgeConnectionState;
  seq: number;
  connecting: boolean;
  exitedCleanly: boolean;
  disposed: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  connectStartedAt: number;
  channelId: number;
  preview?: EditorPreview;
  lastCursor?: EditorPosition;
  lastPreviewJump: { filePath: string; line: number; at: number } | null;
  eventQueue: Promise<void>;
};

export type EditorSyncBridgeOptions = {
  service: EditorSyncService;
  pathPolicy?: EditorSyncPathPolicyOptions;
  connectRetryIntervalMs?: number;
  connectMaxWaitMs?: number;
};

/**
 * Manages live Neovim Msgpack-RPC bridges keyed by `syncSessionId` and fans out
 * security-filtered cursor / modified / saved / status events to attached WebSockets.
 */
export class EditorSyncBridge {
  private readonly service: EditorSyncService;
  private readonly pathPolicy: EditorSyncPathPolicyOptions;
  private readonly connectRetryIntervalMs: number;
  private readonly connectMaxWaitMs: number;
  private readonly activeSessions = new Map<string, ActiveBridgeSession>();

  constructor(options: EditorSyncBridgeOptions) {
    this.service = options.service;
    this.pathPolicy = options.pathPolicy ?? options.service.pathPolicy;
    this.connectRetryIntervalMs = options.connectRetryIntervalMs ?? CONNECT_RETRY_INTERVAL_MS;
    this.connectMaxWaitMs = options.connectMaxWaitMs ?? CONNECT_MAX_WAIT_MS;
  }

  attach(
    rawSyncSessionId: string,
    subscriber: EditorSyncSubscriber,
    options?: { ipcAddress?: string; editor?: ActiveEditorKind },
  ): { syncSessionId: string; detach: () => void } {
    const syncSessionId = sanitizeSyncSessionId(rawSyncSessionId);
    if (!syncSessionId) {
      throw new Error('Invalid syncSessionId');
    }

    let session = this.activeSessions.get(syncSessionId);
    if (!session) {
      const prepared = this.service.getSession(syncSessionId);
      const editor: ActiveEditorKind = options?.editor ?? prepared?.editor ?? 'nvim';
      const ipcAddress =
        editor === 'nvim'
          ? (options?.ipcAddress ?? prepared?.ipcAddress ?? buildEditorIpcAddress(syncSessionId, this.service.platform))
          : null;

      session = {
        syncSessionId,
        editor,
        ipcAddress,
        subscribers: new Set(),
        client: null,
        state: editor === 'vim' ? 'connected' : 'connecting',
        seq: 0,
        connecting: false,
        exitedCleanly: false,
        disposed: false,
        retryTimer: null,
        connectStartedAt: Date.now(),
        channelId: 0,
        lastPreviewJump: null,
        eventQueue: Promise.resolve(),
      };
      this.activeSessions.set(syncSessionId, session);
    }

    session.subscribers.add(subscriber);

    if (session.editor === 'vim') {
      subscriber({ type: 'status', state: 'connected', editor: 'vim' });
    } else if (session.state === 'connected' && session.client && !session.client.isClosed) {
      subscriber({ type: 'status', state: 'connected', editor: 'nvim' });
      // Request a fresh cursor snapshot so newly attached tabs immediately get current position.
      this.requestAttachSnapshot(session);
    } else {
      subscriber({ type: 'status', state: 'connecting', editor: 'nvim' });
      if (!session.connecting) {
        session.connectStartedAt = Date.now();
        session.exitedCleanly = false;
        void this.tryConnect(session);
      }
    }

    const capturedSession = session;
    return {
      syncSessionId,
      detach: () => {
        capturedSession.preview?.unsubscribe(subscriber);
        capturedSession.subscribers.delete(subscriber);
        if (capturedSession.subscribers.size === 0) {
          this.disposeSession(capturedSession);
        }
      },
    };
  }

  /** The WS handler can change only the preview owned by its attached send callback. */
  setPreview(syncSessionId: string, send: EditorSyncSubscriber, subscriptionId: string, filePath?: string): void {
    const session = this.activeSessions.get(syncSessionId);
    if (!session?.subscribers.has(send) || session.state !== 'connected' || !session.preview) {
      if (filePath !== undefined) send({
        type: 'preview-error', subscriptionId, filePath,
        code: 'PREVIEW_UNAVAILABLE', message: '实时预览暂不可用，请保存后刷新预览。',
      });
      return;
    }
    if (filePath === undefined) session.preview.unsubscribe(send, subscriptionId);
    else session.preview.subscribe(send, subscriptionId, filePath);
  }

  async jump(
    rawSyncSessionId: string,
    input: { filePath: string; line: number; origin?: 'preview'; rev?: string | number; receivedAt?: number },
  ): Promise<{ ok: true; filePath: string; line: number } | { ok: false; code: string; message: string; current?: EditorPosition }> {
    const syncSessionId = sanitizeSyncSessionId(rawSyncSessionId);
    if (!syncSessionId) {
      return { ok: false, code: 'INVALID_SYNC_SESSION_ID', message: 'Invalid syncSessionId' };
    }

    const session = this.activeSessions.get(syncSessionId);
    if (!session) {
      return { ok: false, code: 'SESSION_NOT_ATTACHED', message: 'Editor sync session is not attached' };
    }

    if (session.editor !== 'nvim') {
      return {
        ok: false,
        code: 'EDITOR_NOT_SUPPORTED',
        message: 'Vim 暂不支持运行中跳转，请安装 Neovim',
      };
    }

    // Include time spent behind earlier clicks and in asynchronous path validation.
    const deadline = (input.receivedAt ?? Date.now()) + JUMP_TIMEOUT_MS;
    const validation = await validateEditorSyncPath(input.filePath, this.pathPolicy);
    if (!validation.valid) {
      return { ok: false, code: validation.code, message: validation.error };
    }

    if (!session.client || session.client.isClosed || session.state !== 'connected') {
      return { ok: false, code: 'EDITOR_NOT_CONNECTED', message: 'Neovim RPC 尚未就绪' };
    }

    // Zero means "open without moving the cursor". Explicit line references remain 1-based.
    const targetLine = input.line === 0 ? 0 : Math.max(1, Math.trunc(Number(input.line) || 1));
    const targetPath = validation.resolvedPath;
    const client = session.client;
    let submitted = false;
    const blocked = async () => {
      await session.eventQueue;
      return {
        ok: false as const,
        code: 'JUMP_BLOCKED',
        message: 'Neovim 正在等待输入或暂时忙，请按 Esc 后重试切换。',
        current: session.lastCursor,
      };
    };
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return blocked();
      // nvim_get_mode is a fast API, even when normal requests are queued.
      const mode = await client.request('nvim_get_mode', [], Math.min(remaining, MODE_PROBE_TIMEOUT_MS));
      if (!mode || typeof mode !== 'object' || !('blocking' in mode) || mode.blocking !== false) {
        return blocked();
      }
      const timeout = deadline - Date.now();
      if (timeout <= JUMP_REPLY_MARGIN_MS || session.disposed || session.client !== client) return blocked();
      submitted = true;
      session.lastPreviewJump = { filePath: targetPath, line: targetLine, at: Date.now() };
      const clampedRaw = await client.request('nvim_exec_lua', [
        NVIM_JUMP_LUA,
        [targetPath, targetLine, deadline - JUMP_REPLY_MARGIN_MS],
      ], timeout);
      if (clampedRaw === false) {
        session.lastPreviewJump = null;
        return blocked();
      }
      const clampedLine = Math.max(1, Math.trunc(Number(clampedRaw) || targetLine));
      session.lastPreviewJump = {
        filePath: targetPath,
        line: clampedLine,
        at: Date.now(),
      };
      // Drain BufEnter notifications before acknowledging this navigation. A late
      // notification for a previous file must never supersede a newer tree click.
      await session.eventQueue;
      return { ok: true, filePath: targetPath, line: clampedLine };
    } catch (err) {
      session.lastPreviewJump = null;
      if (err instanceof NvimRpcTimeoutError) {
        // Read back the actual buffer once the editor unblocks. Never replay a jump.
        if (submitted && client === session.client) {
          client.notify('nvim_exec_lua', [
            `local ch = ...\n${NVIM_EMIT_CURSOR}\nemit('AttachSync')`,
            [session.channelId],
          ]);
        }
        return blocked();
      }
      return {
        ok: false,
        code: 'JUMP_FAILED',
        message: err instanceof Error ? err.message : 'Failed to jump in Neovim',
      };
    }
  }

  /** The editor WebSocket forwards file-tree refreshes without moving the cursor. */
  async refresh(syncSessionId: string, filePath: string): Promise<boolean> {
    const session = this.activeSessions.get(syncSessionId);
    if (!session?.client || session.state !== 'connected') return false;
    const result = await validateEditorSyncPath(filePath, this.pathPolicy);
    if (!result.valid || session.disposed || !session.client || session.client.isClosed) return false;
    const refreshed = await session.client.request('nvim_exec_lua', [NVIM_REFRESH_LUA, [result.resolvedPath]]);
    return refreshed === true;
  }

  disposeAll(): void {
    for (const session of this.activeSessions.values()) {
      this.disposeSession(session);
    }
    this.activeSessions.clear();
  }

  private broadcast(session: ActiveBridgeSession, message: EditorSyncServerMessage): void {
    if (session.disposed) return;
    for (const subscriber of session.subscribers) {
      try {
        subscriber(message);
      } catch {
        // Isolate individual subscriber send errors.
      }
    }
  }

  private setState(session: ActiveBridgeSession, nextState: EditorBridgeConnectionState): void {
    if (session.state === nextState) return;
    session.state = nextState;
    this.broadcast(session, { type: 'status', state: nextState, editor: session.editor });
  }

  private requestAttachSnapshot(session: ActiveBridgeSession): void {
    if (!session.client || session.client.isClosed) return;
    void session.client
      .request('nvim_get_api_info', [])
      .then((apiInfo) => {
        if (session.disposed || !session.client || session.client.isClosed) return;
        const channelId = Array.isArray(apiInfo) ? Number(apiInfo[0]) : 0;
        if (!channelId) return;
        return session.client.request('nvim_exec_lua', [NVIM_SYNC_LUA_HOOK, [channelId]]);
      })
      .catch(() => undefined);
  }

  private async tryConnect(session: ActiveBridgeSession): Promise<void> {
    if (session.disposed || session.editor !== 'nvim' || !session.ipcAddress) return;
    session.connecting = true;

    try {
      const client = await NvimRpcClient.connect(session.ipcAddress, {
        connectTimeoutMs: 1200,
        onNotification: (method, params) => {
          if (method === 'friday_preview_change') session.preview?.onChange(params[0]);
          if (method === 'friday_editor_event') {
            session.eventQueue = session.eventQueue
              .then(() => this.handleNvimEvent(session, params))
              .catch(() => undefined);
          }
        },
        onClose: () => {
          if (session.disposed) return;
          session.preview?.dispose();
          session.preview = undefined;
          session.client = null;
          session.connecting = false;
          const nextState: EditorBridgeConnectionState = session.exitedCleanly ? 'exited' : 'disconnected';
          this.setState(session, nextState);
          if (session.exitedCleanly && this.service.platform !== 'win32' && session.ipcAddress) {
            void fsPromises.unlink(session.ipcAddress).catch(() => undefined);
          }
        },
      });

      if (session.disposed) {
        client.close();
        return;
      }

      session.client = client;
      const apiInfo = await client.request('nvim_get_api_info', []);
      const channelId = Array.isArray(apiInfo) ? Number(apiInfo[0]) : 0;
      if (!channelId) {
        throw new Error('Failed to obtain Neovim RPC channel ID');
      }

      session.channelId = channelId;
      await client.request('nvim_exec_lua', [NVIM_SYNC_LUA_HOOK, [channelId]]);
      if (session.disposed) {
        client.close();
        return;
      }

      session.preview = new EditorPreview(client, channelId, this.pathPolicy);
      session.connecting = false;
      this.setState(session, 'connected');
    } catch {
      if (session.disposed) return;
      if (session.client) {
        session.client.close();
        session.client = null;
      }

      const elapsed = Date.now() - session.connectStartedAt;
      if (elapsed < this.connectMaxWaitMs) {
        session.retryTimer = setTimeout(() => {
          session.retryTimer = null;
          void this.tryConnect(session);
        }, this.connectRetryIntervalMs);
        return;
      }

      session.connecting = false;
      this.setState(session, 'disconnected');
    }
  }

  private async handleNvimEvent(session: ActiveBridgeSession, params: unknown[]): Promise<void> {
    if (session.disposed) return;
    const eventName = typeof params[0] === 'string' ? params[0] : '';
    const rawFilePath = typeof params[1] === 'string' ? params[1] : '';
    const line = Math.max(1, Math.trunc(Number(params[2]) || 1));
    const modified = Boolean(params[3]);

    if (eventName === 'VimLeavePre') {
      session.exitedCleanly = true;
      this.setState(session, 'exited');
      return;
    }

    if (!rawFilePath) return;

    // Strict security boundary: silently drop any out-of-root or sensitive file paths!
    const validation = await validateEditorSyncPath(rawFilePath, this.pathPolicy);
    if (!validation.valid || session.disposed) {
      session.lastCursor = undefined;
      return;
    }

    const filePath = validation.resolvedPath;
    const fileRev = await computeFileRev(filePath);
    if (session.disposed) return;

    const previous = session.lastCursor;
    session.lastCursor = { filePath, line, modified };

    // BufModifiedSet MUST bypass cursor (filePath, line) deduplication and always report immediately.
    if (eventName === 'BufModifiedSet') {
      session.seq += 1;
      this.broadcast(session, {
        type: 'modified',
        filePath,
        line,
        modified,
        fileRev,
        seq: session.seq,
      });
      return;
    }

    if (eventName === 'BufWritePost') {
      session.seq += 1;
      this.broadcast(session, {
        type: 'saved',
        filePath,
        line,
        modified: false,
        fileRev,
        seq: session.seq,
      });
      return;
    }

    // CursorMoved / CursorMovedI / BufEnter / AttachSync
    if (
      eventName !== 'AttachSync'
      && eventName !== 'BufEnter'
      && previous?.filePath === filePath
      && previous.line === line
      && previous.modified === modified
    ) {
      return;
    }

    const isPreviewEcho = Boolean(
      session.lastPreviewJump
      && session.lastPreviewJump.filePath === filePath
      && session.lastPreviewJump.line === line
      && Date.now() - session.lastPreviewJump.at <= PREVIEW_JUMP_ECHO_WINDOW_MS,
    );

    session.seq += 1;
    this.broadcast(session, {
      type: 'cursor',
      filePath,
      line,
      modified,
      fileRev,
      origin: isPreviewEcho ? 'preview' : 'editor',
      seq: session.seq,
    });
  }

  private disposeSession(session: ActiveBridgeSession): void {
    session.disposed = true;
    session.preview?.dispose();
    session.connecting = false;
    if (session.retryTimer) {
      clearTimeout(session.retryTimer);
      session.retryTimer = null;
    }
    if (session.client) {
      session.client.close();
      session.client = null;
    }
    session.subscribers.clear();
    this.activeSessions.delete(session.syncSessionId);
  }
}
