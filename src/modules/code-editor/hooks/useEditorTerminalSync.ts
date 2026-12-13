import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { canonicalFilePathKey, preserveLogicalPathAlias } from '@/modules/file-tree';
import { api } from '@/shared/api';
import { getStoredAuthToken } from '@/shared/authToken';
import { isLocalNode, normalizePeerId } from '@/shared/nodeRouting';
import type { Project } from '@/shared/types';
import { IS_PLATFORM } from '@/shared/utils';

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
      type: 'error';
      rev?: number;
      code?: string;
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
  // Older peers do not acknowledge jumps or restore the last cursor for line zero.
  legacyLines?: Map<string, number>;
  resolvedPath: string;
  path: string;
  modified: boolean;
  line: number;
  timer?: ReturnType<typeof setTimeout>;
};

function disconnect(session: Session) {
  clearTimeout(session.timer);
  const ws = session.ws;
  session.ws = null;
  session.connected = false;
  session.pending = null;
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
) {
  const sessions = useRef(new Map<string, Session>());
  const current = useRef({ target, onFileChanged, onSaved });
  useLayoutEffect(() => {
    current.current = { target, onFileChanged, onSaved };
  });
  // Shell launch props are immutable. Buffer changes never re-key or restart the terminal.
  const [panes, setPanes] = useState<Pick<Session, 'id' | 'nodeId' | 'project' | 'command'>[]>([]);
  // Publish only the selected target's display data. Stale replies cannot expose another node's PTY.
  const [view, setView] = useState<{
    target: Target;
    id?: string;
    line?: number;
    modified?: boolean;
    hint?: string;
  } | null>(null);

  useEffect(() => {
    const pool = sessions.current;
    return () => {
      current.current.target = null;
      pool.forEach(disconnect);
      pool.clear();
    };
  }, []);

  const fail = useCallback((session: Session, hint: string) => {
    disconnect(session);
    const selected = current.current.target;
    if (selected?.nodeId === session.nodeId) setView({ target: selected, hint });
  }, []);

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
      || !sameFile(selected.path, session.path)) return;
    setView({ target: selected, id: session.id, modified: session.modified, line: session.line });
  }, []);

  const jump = useCallback((session: Session, next: Target) => {
    if (!session.connected || session.ws?.readyState !== WebSocket.OPEN) {
      session.queued = next;
      return;
    }
    session.queued = null;
    session.pending = next;
    session.rev += 1;
    const line = next.line || session.legacyLines?.get(canonicalFilePathKey(next.path)) || 0;
    session.ws.send(JSON.stringify({
      type: 'jump', filePath: next.path, line, origin: 'preview', rev: session.rev,
    }));
    clearTimeout(session.timer);
    session.timer = setTimeout(() => fail(session, '跳转超时，已保留原编辑会话'), 8000);
  }, [fail]);

  const connect = useCallback((session: Session, url: string) => {
    const ws = new WebSocket(url);
    session.ws = ws;
    session.lastSeq = 0;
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
          else publish(session);
        }
        return;
      }
      if (msg.type === 'error') {
        if (msg.rev === undefined || msg.rev === session.rev) fail(session, msg.message || '编辑器同步失败');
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
        return;
      }
      if (!msg.filePath || (msg.seq !== undefined && msg.seq <= session.lastSeq)) return;
      if (msg.seq !== undefined) session.lastSeq = msg.seq;
      const { target: selected, onFileChanged: changed, onSaved: saved } = current.current;
      // Display the requested logical alias while RPC reports the canonical file.
      const switched = !sameFile(msg.filePath, session.resolvedPath);
      const path = switched ? preserveLogicalPathAlias(msg.filePath, session.path) : session.path;
      session.resolvedPath = msg.filePath;
      session.path = path;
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
    };
  }, [exit, fail, jump, publish]);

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
        } else {
          jump(existing, { ...selected, line });
        }
        return;
      }
      const id = 'ed-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
      const response = await api.prepareEditorSync({ syncSessionId: id, filePath: path, line }, nodeId);
      const data = await response.json() as {
        available?: boolean; editor?: string; command?: string; normalizedPath?: string;
        hint?: string; error?: string; supportsJumpAck?: boolean;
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
      };
      connect(session, url);
      sessions.current.set(nodeId, session);
      setPanes((prev) => [...prev, { id, nodeId, project, command }]);
      publish(session);
    } catch {
      if (current.current.target === selected) setView({ target: selected, hint: '启动 Neovim 失败，当前为只读预览' });
    }
  }, [connect, jump, publish]);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    // Coalesce StrictMode's initial effect replay. A late prepare must not create an orphan PTY.
    queueMicrotask(() => {
      if (!cancelled) void open(target, target.line);
    });
    return () => { cancelled = true; };
  }, [open, target]);

  // The server checks the current buffer and modified flag atomically. Do not
  // replay a jump (especially the initial explicit line) on a disk notification.
  useEffect(() => {
    const selected = current.current.target;
    if (!selected) return;
    const session = sessions.current.get(selected.nodeId);
    if (session?.connected && !session.legacyLines && session.ws?.readyState === WebSocket.OPEN) {
      session.ws.send(JSON.stringify({ type: 'refresh', filePath: selected.path }));
    }
  }, [reloadToken]);

  const retry = (line?: number) => {
    if (!target) return;
    setView(null);
    void open(target, line);
  };
  return { panes, exit, retry, view: view?.target === target ? view : null };
}
