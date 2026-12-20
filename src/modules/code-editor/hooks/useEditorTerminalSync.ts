import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { canonicalFilePathKey, preserveLogicalPathAlias } from '@/modules/file-tree';
import { api } from '@/shared/api';
import { getStoredAuthToken } from '@/shared/authToken';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type { Project } from '@/shared/types';
import { IS_PLATFORM } from '@/shared/utils';

export type EditorLivePreview =
  | {
      nodeId: string;
      filePath: string;
      content: string;
      modified: boolean;
    }
  | {
      nodeId: string;
      filePath: string;
      code: string;
      message: string;
    };

type InboundEditorSyncMessage =
  | { type: 'jumped'; rev: number; filePath: string; line: number }
  | {
      type: 'status';
      state: 'connecting' | 'connected' | 'disconnected' | 'exited';
      editor: 'nvim' | 'vim';
    }
  | {
      type: 'cursor';
      filePath: string;
      line: number;
      modified: boolean;
      fileRev?: string;
      origin?: string;
      seq?: number;
    }
  | {
      type: 'modified';
      filePath: string;
      line: number;
      modified: boolean;
      fileRev?: string;
      seq?: number;
    }
  | {
      type: 'saved';
      filePath: string;
      line: number;
      modified: false;
      fileRev: string;
      seq?: number;
    }
  | {
      type: 'preview';
      subscriptionId: string;
      filePath: string;
      content: string;
      modified: boolean;
      changedtick: number;
    }
  | {
      type: 'preview-error';
      subscriptionId: string;
      filePath?: string;
      code: string;
      message: string;
      changedtick?: number;
    }
  | {
      type: 'selection-result';
      requestId: string;
      active: boolean;
      mode: string;
      text: string;
    }
  | {
      type: 'error';
      rev?: number;
      subscriptionId?: string;
      code?: string;
      filePath?: string;
      line?: number;
      modified?: boolean;
      message?: string;
    };

/**
 * Builds the authenticated WebSocket URL for `/editor-sync` (local) or `/ws/nodes/:peerId/editor-sync` (remote).
 */
export function buildNodeEditorSyncWebSocketUrl(
  nodeId?: string | null,
  options?: {
    selfPeerId?: string | null;
    location?: Pick<Location, 'protocol' | 'host'>;
    token?: string | null;
    isPlatform?: boolean;
  },
): string | null {
  if (typeof window === 'undefined' && !options?.location) {
    return null;
  }
  const loc = options?.location ?? window.location;
  const protocol = loc.protocol === 'https:' ? 'wss:' : 'ws:';
  const pathname = isLocalNode(nodeId, options?.selfPeerId)
    ? '/editor-sync'
    : `/ws/nodes/${encodeURIComponent(normalizePeerId(nodeId, options?.selfPeerId))}/editor-sync`;

  const isPlatformMode = options?.isPlatform ?? IS_PLATFORM;
  if (isPlatformMode) {
    return `${protocol}//${loc.host}${pathname}`;
  }
  const token = options?.token !== undefined ? options.token : getStoredAuthToken();
  if (!token) return null;
  return `${protocol}//${loc.host}${pathname}?token=${encodeURIComponent(token)}`;
}

type Target = { nodeId: string; path: string; line?: number; requestId?: number };

type PreviewSubscription = {
  subscriptionId: string;
  filePath: string;
  resolvedPath: string;
  lastChangedtick: number;
  recoverableError?: boolean;
};

type PreviewRecord = {
  nodeId: string;
  sessionId: string;
  filePath: string;
  subscriptionId: string;
  value: EditorLivePreview;
};

const PREVIEW_UNAVAILABLE_MESSAGE = '当前节点暂不支持实时草稿预览，请保存后刷新预览';
const READ_SELECTION_TIMEOUT_MS = 1200;

type PendingSelectionRequest = {
  resolve: (text: string | null) => void;
  timer: ReturnType<typeof setTimeout>;
};

type Session = {
  id: string;
  nodeId: string;
  project: Project;
  command: string;
  ws: WebSocket | null;
  connected: boolean;
  lastSeq: number;
  rev: number;
  queued: Target | null;
  pending: Target | null;
  // Keep the rejected request separate from the buffer that still owns the keyboard.
  blocked?: Target;
  // Older peers do not acknowledge jumps or restore the last cursor for line zero.
  legacyLines?: Map<string, number>;
  // Undefined means unknown (attempt once and degrade on UNKNOWN_MESSAGE_TYPE); false skips subscribing.
  supportsLivePreview?: boolean;
  // Undefined means unknown (attempt once and degrade on UNKNOWN_MESSAGE_TYPE); false skips selection RPC.
  supportsReadSelection?: boolean;
  previewSubSeq: number;
  activePreviewSub: PreviewSubscription | null;
  selectionReqSeq: number;
  pendingSelections: Map<string, PendingSelectionRequest>;
  resolvedPath: string;
  path: string;
  modified: boolean;
  line: number;
  timer?: ReturnType<typeof setTimeout>;
};

function resolveAllPendingSelections(session: Session) {
  for (const pending of session.pendingSelections.values()) {
    clearTimeout(pending.timer);
    pending.resolve(null);
  }
  session.pendingSelections.clear();
}

function unsubscribePreview(session: Session) {
  const active = session.activePreviewSub;
  if (!active) return;
  session.activePreviewSub = null;
  if (session.ws?.readyState === WebSocket.OPEN) {
    session.ws.send(JSON.stringify({
      type: 'preview-unsubscribe',
      subscriptionId: active.subscriptionId,
    }));
  }
}

function disconnect(session: Session) {
  clearTimeout(session.timer);
  unsubscribePreview(session);
  resolveAllPendingSelections(session);
  const ws = session.ws;
  session.ws = null;
  session.connected = false;
  session.pending = null;
  session.blocked = undefined;
  session.queued = null;
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'detach' }));
  ws?.close();
}

function sameFile(a: string, b: string) {
  return canonicalFilePathKey(a) === canonicalFilePathKey(b);
}

/** The code-editor viewer owns one stable plain-shell PTY per node, including while showing disk previews. */
export function useEditorTerminalSync(
  target: Target | null,
  onFileChanged: ((path: string, nodeId: string, line: number) => void) | undefined,
  onSaved: () => void,
  reloadToken = 0,
  visibleFile?: Pick<Target, 'nodeId' | 'path'>,
  previewEnabled = false,
) {
  const sessions = useRef(new Map<string, Session>());
  const current = useRef({ target, onFileChanged, onSaved, previewEnabled });
  // Shell launch props are immutable. Buffer changes never re-key or restart the terminal.
  const [panes, setPanes] = useState<Pick<Session, 'id' | 'nodeId' | 'project' | 'command'>[]>([]);
  // Publish only the selected target's display data. Stale replies cannot expose another node's PTY.
  const [view, setView] = useState<{
    target: Target;
    id?: string;
    line?: number;
    modified?: boolean;
    hint?: string;
    blockedPath?: string;
  } | null>(null);
  const [previewRecord, setPreviewRecord] = useState<PreviewRecord | null>(null);

  // The workspace echoes the actual path after a rejected jump. Disk reads may fail
  // for an unsaved buffer. Keep its events live without opening a new editor.
  const restored = view?.blockedPath && view.target.nodeId === visibleFile?.nodeId
    && view.blockedPath === visibleFile.path ? view : null;
  const effectiveTarget = target ?? restored?.target ?? null;
  useLayoutEffect(() => {
    current.current = { target: effectiveTarget, onFileChanged, onSaved, previewEnabled };
  });

  useEffect(() => {
    const pool = sessions.current;
    return () => {
      current.current.target = null;
      current.current.previewEnabled = false;
      pool.forEach(disconnect);
      pool.clear();
    };
  }, []);

  const clearSessionPreview = useCallback((sessionId: string) => {
    setPreviewRecord((prev) => (prev?.sessionId === sessionId ? null : prev));
  }, []);

  const reconcilePreview = useCallback((forceResubscribe = false) => {
    const { target: selected, previewEnabled: enabled } = current.current;
    for (const candidate of sessions.current.values()) {
      if (!enabled || !selected || candidate.nodeId !== selected.nodeId) {
        unsubscribePreview(candidate);
      }
    }
    if (!enabled || !selected) {
      setPreviewRecord(null);
      return;
    }

    const session = sessions.current.get(selected.nodeId);
    if (!session) return;

    const settled =
      session.connected
      && session.ws?.readyState === WebSocket.OPEN
      && !session.pending
      && !session.queued
      && (sameFile(selected.path, session.path) || selected === session.blocked);

    if (!settled) {
      unsubscribePreview(session);
      clearSessionPreview(session.id);
      return;
    }

    const activePath = session.path;
    if (session.supportsLivePreview === false) {
      unsubscribePreview(session);
      setPreviewRecord({
        nodeId: session.nodeId,
        sessionId: session.id,
        filePath: activePath,
        subscriptionId: 'unsupported',
        value: {
          nodeId: session.nodeId,
          filePath: activePath,
          code: 'PREVIEW_UNAVAILABLE',
          message: PREVIEW_UNAVAILABLE_MESSAGE,
        },
      });
      return;
    }

    const activeSub = session.activePreviewSub;
    if (
      !forceResubscribe
      && activeSub
      && sameFile(activeSub.filePath, activePath)
      && sameFile(activeSub.resolvedPath, session.resolvedPath)
    ) {
      return;
    }

    unsubscribePreview(session);
    session.previewSubSeq += 1;
    const subscriptionId = `${session.id}:p${session.previewSubSeq}`;
    session.activePreviewSub = {
      subscriptionId,
      filePath: activePath,
      resolvedPath: session.resolvedPath,
      lastChangedtick: -1,
    };
    setPreviewRecord(null);
    session.ws?.send(JSON.stringify({
      type: 'preview-subscribe',
      subscriptionId,
      filePath: activePath,
    }));
  }, [clearSessionPreview]);

  const fail = useCallback((session: Session, hint: string) => {
    const prevPath = session.blocked ? session.path : undefined;
    disconnect(session);
    const { target: selected, previewEnabled: enabled } = current.current;
    if (selected?.nodeId === session.nodeId) {
      setView({ target: selected, hint });
      if (enabled) {
        const filePath = prevPath || selected.path;
        setPreviewRecord({
          nodeId: session.nodeId,
          sessionId: session.id,
          filePath,
          subscriptionId: 'disconnected',
          value: {
            nodeId: session.nodeId,
            filePath,
            code: 'PREVIEW_DISCONNECTED',
            message: hint,
          },
        });
      } else {
        clearSessionPreview(session.id);
      }
    } else {
      clearSessionPreview(session.id);
    }
  }, [clearSessionPreview]);

  const exit = useCallback((nodeId: string, id: string) => {
    const session = sessions.current.get(nodeId);
    if (session?.id !== id) return;
    sessions.current.delete(nodeId);
    setPanes((prev) => prev.filter((pane) => pane.id !== id));
    fail(session, 'Neovim 已退出，当前为只读预览');
  }, [fail]);

  const publish = useCallback((session: Session) => {
    const selected = current.current.target;
    if (!selected || selected.nodeId !== session.nodeId || session.pending || session.queued
      || (!sameFile(selected.path, session.path) && selected !== session.blocked)) return;
    setView({
      target: selected, id: session.id, modified: session.modified, line: session.line,
      blockedPath: session.blocked ? session.path : undefined,
    });
  }, []);

  const jump = useCallback((session: Session, next: Target) => {
    unsubscribePreview(session);
    clearSessionPreview(session.id);
    if (!session.connected || session.ws?.readyState !== WebSocket.OPEN) {
      session.queued = next;
      return;
    }
    session.queued = null;
    session.blocked = undefined;
    session.pending = next;
    session.rev += 1;
    const line = next.line || session.legacyLines?.get(canonicalFilePathKey(next.path)) || 0;
    session.ws.send(JSON.stringify({
      type: 'jump', filePath: next.path, line, origin: 'preview', rev: session.rev,
    }));
    clearTimeout(session.timer);
    session.timer = setTimeout(() => fail(session, '跳转超时，已保留原编辑会话'), 8000);
  }, [clearSessionPreview, fail]);

  const connect = useCallback((session: Session, url: string) => {
    const ws = new WebSocket(url);
    session.ws = ws;
    session.lastSeq = 0;
    session.activePreviewSub = null;
    session.timer = setTimeout(() => fail(session, 'Neovim 连接超时，当前为只读预览'), 16000);
    ws.onopen = () => {
      if (session.ws === ws) ws.send(JSON.stringify({ type: 'attach', syncSessionId: session.id, filePath: session.path }));
    };
    ws.onclose = ws.onerror = () => {
      if (session.ws === ws) fail(session, '编辑器连接已断开，已保留原编辑会话');
    };
    ws.onmessage = (event) => {
      if (session.ws !== ws) return;
      let msg: InboundEditorSyncMessage;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (msg.type === 'status') {
        if (msg.state === 'exited') exit(session.nodeId, session.id);
        if (msg.state === 'disconnected') fail(session, 'Neovim 不可用，当前为只读预览');
        if (msg.state === 'connected') {
          clearTimeout(session.timer);
          session.connected = true;
          if (session.queued) jump(session, session.queued);
          else {
            publish(session);
            reconcilePreview();
          }
        }
        return;
      }
      if (msg.type === 'preview' || msg.type === 'preview-error') {
        const sub = session.activePreviewSub;
        const { target: selected, previewEnabled: enabled } = current.current;
        if (
          !sub
          || !enabled
          || !selected
          || selected.nodeId !== session.nodeId
          || session.pending
          || session.queued
          || (!sameFile(selected.path, session.path) && selected !== session.blocked)
          || msg.subscriptionId !== sub.subscriptionId
        ) {
          return;
        }
        const hasPath = typeof msg.filePath === 'string' && msg.filePath.trim().length > 0;
        const pathMatches =
          hasPath
          && (
            sameFile(msg.filePath!, sub.filePath)
            || sameFile(msg.filePath!, sub.resolvedPath)
            || sameFile(msg.filePath!, session.resolvedPath)
          );
        if (msg.type === 'preview') {
          if (
            !pathMatches
            || typeof msg.content !== 'string'
            || typeof msg.modified !== 'boolean'
            || typeof msg.changedtick !== 'number'
            || !Number.isFinite(msg.changedtick)
            || msg.changedtick < sub.lastChangedtick
          ) {
            return;
          }
          sub.lastChangedtick = msg.changedtick;
          sub.recoverableError = false;
          setPreviewRecord({
            nodeId: session.nodeId,
            sessionId: session.id,
            filePath: sub.filePath,
            subscriptionId: sub.subscriptionId,
            value: {
              nodeId: session.nodeId,
              filePath: sub.filePath,
              content: msg.content,
              modified: msg.modified,
            },
          });
          return;
        }
        if (hasPath && !pathMatches) {
          return;
        }
        // Keep activePreviewSub bound to this path so cursor/modified ticks never spam re-subscribes,
        // ignore stale errors carrying an older changedtick, and preserve/advance the tick floor.
        const errorCode = msg.code || 'PREVIEW_UNAVAILABLE';
        if (typeof msg.changedtick === 'number' && Number.isFinite(msg.changedtick)) {
          if (msg.changedtick < sub.lastChangedtick) {
            return;
          }
          sub.lastChangedtick = msg.changedtick;
        }
        sub.recoverableError = errorCode === 'PREVIEW_NOT_CURRENT';
        setPreviewRecord({
          nodeId: session.nodeId,
          sessionId: session.id,
          filePath: sub.filePath,
          subscriptionId: sub.subscriptionId,
          value: {
            nodeId: session.nodeId,
            filePath: sub.filePath,
            code: errorCode,
            message: msg.message || PREVIEW_UNAVAILABLE_MESSAGE,
          },
        });
        return;
      }
      if (msg.type === 'selection-result') {
        const pending = session.pendingSelections.get(msg.requestId);
        if (!pending) return;
        session.pendingSelections.delete(msg.requestId);
        clearTimeout(pending.timer);
        const text = msg.active && typeof msg.text === 'string' && msg.text.length > 0 ? msg.text : null;
        pending.resolve(text);
        return;
      }
      if (msg.type === 'error') {
        if (msg.rev !== undefined && (msg.rev !== session.rev || !session.pending)) return;
        // Older remote peers without read-selection support reject `read-selection` with UNKNOWN_MESSAGE_TYPE;
        // degrade selection reading cleanly without disconnecting the Neovim session.
        if (
          msg.code === 'UNKNOWN_MESSAGE_TYPE'
          && typeof msg.message === 'string'
          && msg.message.includes('read-selection')
        ) {
          session.supportsReadSelection = false;
          resolveAllPendingSelections(session);
          return;
        }
        // Older remote peers without live-preview support reject `preview-subscribe`/`preview-unsubscribe`
        // with UNKNOWN_MESSAGE_TYPE; degrade preview cleanly without disconnecting the Neovim session.
        if (
          msg.code === 'UNKNOWN_MESSAGE_TYPE'
          && typeof msg.message === 'string'
          && (msg.message.includes('preview-subscribe') || msg.message.includes('preview-unsubscribe'))
        ) {
          const activeSub = session.activePreviewSub;
          session.supportsLivePreview = false;
          session.activePreviewSub = null;
          const { target: selected, previewEnabled: enabled } = current.current;
          if (enabled && selected?.nodeId === session.nodeId) {
            const filePath = activeSub?.filePath || session.path;
            setPreviewRecord({
              nodeId: session.nodeId,
              sessionId: session.id,
              filePath,
              subscriptionId: 'unsupported',
              value: {
                nodeId: session.nodeId,
                filePath,
                code: 'PREVIEW_UNAVAILABLE',
                message: PREVIEW_UNAVAILABLE_MESSAGE,
              },
            });
          }
          return;
        }
        if (msg.subscriptionId !== undefined) {
          const activeSub = session.activePreviewSub;
          if (activeSub && msg.subscriptionId === activeSub.subscriptionId) {
            setPreviewRecord({
              nodeId: session.nodeId,
              sessionId: session.id,
              filePath: activeSub.filePath,
              subscriptionId: activeSub.subscriptionId,
              value: {
                nodeId: session.nodeId,
                filePath: activeSub.filePath,
                code: msg.code || 'PREVIEW_UNAVAILABLE',
                message: msg.message || PREVIEW_UNAVAILABLE_MESSAGE,
              },
            });
          }
          return;
        }
        if (msg.code !== 'JUMP_BLOCKED') {
          fail(session, msg.message || '编辑器同步失败');
          return;
        }
        if (msg.rev === undefined || !session.pending) return;
        clearTimeout(session.timer);
        const pending = session.pending;
        session.pending = null;
        const { target: selected, onFileChanged } = current.current;
        if (msg.filePath && !sameFile(msg.filePath, session.resolvedPath)) {
          session.path = preserveLogicalPathAlias(msg.filePath, session.path);
          session.resolvedPath = msg.filePath;
        }
        session.line = msg.line ?? session.line;
        session.modified = msg.modified ?? session.modified;
        // The selection may have changed before the next disk read could issue its jump.
        if (!selected || selected.nodeId !== session.nodeId || selected.path !== pending.path
          || selected.requestId !== pending.requestId) return;
        session.blocked = selected;
        publish(session);
        reconcilePreview();
        onFileChanged?.(session.path, session.nodeId, session.line);
        return;
      }
      if (msg.type === 'jumped') {
        if (msg.rev !== session.rev || !session.pending) return;
        clearTimeout(session.timer);
        session.path = session.pending.path;
        session.resolvedPath = msg.filePath;
        session.pending = null;
        session.line = msg.line;
        publish(session);
        reconcilePreview();
        return;
      }
      if (!msg.filePath || (msg.seq !== undefined && msg.seq <= session.lastSeq)) return;
      if (msg.seq !== undefined) session.lastSeq = msg.seq;
      const { target: selected, onFileChanged: changed, onSaved: saved } = current.current;
      // Display the requested logical alias while RPC reports the canonical file.
      const switched = !sameFile(msg.filePath, session.resolvedPath);
      const path = switched ? preserveLogicalPathAlias(msg.filePath, session.path) : session.path;
      if (switched && session.blocked) {
        if (msg.type !== 'cursor' || msg.origin === 'preview') return;
        session.blocked = undefined;
      }
      const logicalFileChanged = !sameFile(path, session.path);
      session.resolvedPath = msg.filePath;
      session.path = path;
      if (logicalFileChanged) {
        unsubscribePreview(session);
        clearSessionPreview(session.id);
      } else if (session.activePreviewSub) {
        session.activePreviewSub.resolvedPath = msg.filePath;
      }
      session.legacyLines?.set(canonicalFilePathKey(path), msg.line);
      if (session.legacyLines && session.pending && sameFile(path, session.pending.path)) {
        clearTimeout(session.timer);
        session.pending = null;
      }
      session.line = msg.line;
      session.modified = msg.modified;
      if (!selected || selected.nodeId !== session.nodeId || session.queued || session.pending) return;
      if (switched && msg.type === 'cursor' && msg.origin !== 'preview' && !sameFile(path, selected.path)) {
        changed?.(path, session.nodeId, msg.line);
      } else if (msg.type === 'saved' && sameFile(path, selected.path)) {
        saved();
      }
      publish(session);
      if (!logicalFileChanged) reconcilePreview();
    };
  }, [clearSessionPreview, exit, fail, jump, publish, reconcilePreview]);

  const open = useCallback(async (selected: Target, line?: number) => {
    const { nodeId, path } = selected;
    const url = buildNodeEditorSyncWebSocketUrl(nodeId);
    if (!url) {
      setView({ target: selected, hint: '无法连接 Neovim，当前为只读预览' });
      return;
    }
    const existing = sessions.current.get(nodeId);
    try {
      if (existing) {
        // A disconnected bridge may still have a dirty terminal. Reattach to the same ID.
        if (!existing.ws) connect(existing, url);
        if (!existing.pending && !existing.queued && existing.connected && !line && sameFile(existing.path, path)) {
          publish(existing);
          reconcilePreview();
        } else {
          jump(existing, { ...selected, line });
        }
        return;
      }
      const id = 'ed-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
      const response = await api.prepareEditorSync({ syncSessionId: id, filePath: path, line }, nodeId);
      const data = await response.json() as {
        available?: boolean; editor?: string; command?: string; normalizedPath?: string;
        hint?: string; error?: string; supportsJumpAck?: boolean; supportsLivePreview?: boolean;
      };
      if (current.current.target !== selected || sessions.current.has(nodeId)) return;
      if (!response.ok || !data.available || data.editor !== 'nvim' || !data.command) {
        setView({ target: selected, hint: data.hint || data.error || '未检测到 Neovim，当前为只读预览' });
        return;
      }
      const source = data.normalizedPath || path;
      const separator = Math.max(source.lastIndexOf('/'), source.lastIndexOf('\\'));
      const fullPath = source.slice(0, separator === 2 && source[1] === ':' ? 3 : separator) || '/';
      const project = { projectId: id, displayName: 'Neovim', fullPath, path: fullPath, nodeId };
      const command = data.command;
      const session: Session = {
        id, nodeId, project, command, ws: null, connected: false, lastSeq: 0,
        rev: 0, pending: null, queued: null, path, resolvedPath: source, modified: false, line: line || 1,
        legacyLines: data.supportsJumpAck ? undefined : new Map(),
        supportsLivePreview: data.supportsLivePreview,
        previewSubSeq: 0,
        activePreviewSub: null,
        selectionReqSeq: 0,
        pendingSelections: new Map(),
      };
      connect(session, url);
      sessions.current.set(nodeId, session);
      setPanes((prev) => [...prev, { id, nodeId, project, command }]);
      publish(session);
    } catch {
      if (current.current.target === selected) setView({ target: selected, hint: '启动 Neovim 失败，当前为只读预览' });
    }
  }, [connect, jump, publish, reconcilePreview]);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    // Coalesce StrictMode's initial effect replay. A late prepare must not create an orphan PTY.
    queueMicrotask(() => {
      if (!cancelled) void open(target, target.line);
    });
    return () => { cancelled = true; };
  }, [open, target]);

  useEffect(() => {
    reconcilePreview();
  }, [effectiveTarget, previewEnabled, reconcilePreview]);

  // The server checks the current buffer and modified flag atomically. Do not
  // replay a jump (especially the initial explicit line) on a disk notification.
  useEffect(() => {
    const selected = current.current.target;
    if (!selected) return;
    const session = sessions.current.get(selected.nodeId);
    if (session?.connected && !session.legacyLines && session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ type: 'refresh', filePath: session.blocked ? session.path : selected.path }));
      if (
        current.current.previewEnabled
        && session.supportsLivePreview !== false
        && (!session.activePreviewSub || session.activePreviewSub.recoverableError)
      ) {
        reconcilePreview(true);
      }
    }
  }, [reloadToken, reconcilePreview]);

  const readSelection = useCallback((nodeId: string, sessionId?: string): Promise<string | null> => {
    const session = sessions.current.get(nodeId);
    if (
      !session
      || (sessionId && session.id !== sessionId)
      || !session.connected
      || session.supportsReadSelection === false
      || session.ws?.readyState !== WebSocket.OPEN
    ) {
      return Promise.resolve(null);
    }

    session.selectionReqSeq += 1;
    const requestId = `sel-${session.selectionReqSeq}`;
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!session.pendingSelections.delete(requestId)) return;
        resolve(null);
      }, READ_SELECTION_TIMEOUT_MS);
      session.pendingSelections.set(requestId, { resolve, timer });
      try {
        session.ws?.send(JSON.stringify({ type: 'read-selection', requestId }));
      } catch {
        clearTimeout(timer);
        session.pendingSelections.delete(requestId);
        resolve(null);
      }
    });
  }, []);

  const retry = (line?: number) => {
    if (!target) return;
    setView(null);
    setPreviewRecord(null);
    void open(target, line);
  };

  const activeView = view?.target === target ? view : restored;
  const activeDisplayPath = activeView?.blockedPath ?? effectiveTarget?.path ?? null;
  const preview: EditorLivePreview | null = (
    previewEnabled
    && previewRecord
    && effectiveTarget
    && activeDisplayPath
    && previewRecord.nodeId === effectiveTarget.nodeId
    && sameFile(previewRecord.filePath, activeDisplayPath)
    && (!activeView?.id || previewRecord.sessionId === activeView.id)
  )
    ? previewRecord.value
    : null;

  return { panes, exit, retry, view: activeView, preview, readSelection };
}
