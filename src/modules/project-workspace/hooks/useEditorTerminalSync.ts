import { useCallback, useEffect, useRef, useState } from 'react';

import { canonicalFilePathKey, preserveLogicalPathAlias } from '@/modules/file-tree';
import {
  FRIDAY_COMPANION_EDITOR_CLOSED_EVENT,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
  FRIDAY_RENAME_COMPANION_EDITOR_EVENT,
  type OpenCompanionTerminalDetail,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import { authenticatedFetch } from '@/shared/api';
import { getStoredAuthToken } from '@/shared/authToken';
import { IS_PLATFORM } from '@/shared/utils';
import {
  isLocalNode,
  normalizePeerId,
  withNodeApiPrefix,
} from '@/shared/nodeRouting';

/** Frozen v3.5.0 editor sync state contract shared with `FileReadOnlyViewer`. */
export type EditorSyncState = {
  editor: 'nvim' | 'vim' | 'none' | null;
  status: 'idle' | 'connecting' | 'connected' | 'disconnected' | 'exited';
  followEnabled: boolean;
  modified: boolean;
  activeLine: number | null;
  activeFilePath: string | null;
  fileRev: string | null;
  hint?: string | null;
};

export type EditorCapabilitiesResponse = {
  nvim: boolean;
  nvimVersion?: string;
  vim: boolean;
  platform: string;
  workbenchRoot: string;
};

export type EditorPrepareResponse = {
  available: boolean;
  editor: 'nvim' | 'vim' | 'none';
  command?: string;
  ipcAddress?: string;
  normalizedPath: string;
  hint?: string;
};

type InboundEditorSyncMessage =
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
      code?: string;
      message?: string;
    };

type NodeEditorSession = {
  nodeId: string;
  syncSessionId: string;
  editor: 'nvim' | 'vim';
  status: 'connecting' | 'connected' | 'disconnected' | 'exited';
  ws: WebSocket | null;
  lastSeq: number;
  jumpRev: number;
  lastPreviewJump: { fileKey: string; line: number; at: number } | null;
  pendingJump: { filePath: string; line: number } | null;
  lastModified: boolean;
  activeFilePath: string | null;
  activeLine: number | null;
  fileRev: string | null;
  hint: string | null;
};

const PREVIEW_ECHO_LOCK_MS = 250;
const SAVE_WATCH_DEDUP_MS = 500;

const canonicalEditorPathKey = canonicalFilePathKey;

function extractBasename(filePath: string): string {
  const clean = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean || '文件';
}

function extractParentDir(filePath: string): string | undefined {
  const isWin = /^[a-z]:\\/i.test(filePath) || (filePath.includes('\\') && !filePath.includes('/'));
  const clean = filePath.replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (idx <= 0) return undefined;
  const parent = clean.slice(0, idx);
  return isWin ? parent.replace(/\//g, '\\') : parent;
}

function formatEditorCapsuleLabel(editor: 'nvim' | 'vim', filePath: string): string {
  const prefix = editor === 'vim' ? 'Vim' : 'Neovim';
  return `${prefix} · ${extractBasename(filePath)}`;
}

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

export async function fetchEditorCapabilities(
  nodeId?: string | null,
  selfPeerId?: string | null,
): Promise<EditorCapabilitiesResponse | null> {
  const endpoint = withNodeApiPrefix('/api/editor-sync/capabilities', nodeId, selfPeerId);
  const resp = await authenticatedFetch(endpoint, { method: 'GET' });
  if (!resp.ok) return null;
  return (await resp.json()) as EditorCapabilitiesResponse;
}

export async function prepareEditorSyncSession(
  nodeId: string | null | undefined,
  payload: { syncSessionId: string; filePath: string; line?: number },
  selfPeerId?: string | null,
): Promise<EditorPrepareResponse> {
  const endpoint = withNodeApiPrefix('/api/editor-sync/prepare', nodeId, selfPeerId);
  const resp = await authenticatedFetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = (await resp.json().catch(() => ({}))) as Partial<EditorPrepareResponse> & { error?: string };
  if (!resp.ok) {
    return {
      available: false,
      editor: 'none',
      normalizedPath: payload.filePath,
      hint: data.hint || data.error || `准备编辑器失败 (${resp.status})`,
    };
  }
  return {
    available: Boolean(data.available),
    editor: data.editor === 'nvim' || data.editor === 'vim' ? data.editor : 'none',
    command: data.command,
    ipcAddress: data.ipcAddress,
    normalizedPath: data.normalizedPath || payload.filePath,
    hint: data.hint,
  };
}

export type UseEditorTerminalSyncOptions = {
  nodeId: string;
  selfPeerId?: string | null;
  activeFilePath: string | null;
  onRequestReload: (filePath: string, fileRev?: string | null) => void;
  onEditorFileChanged: (filePath: string, nodeId: string, line?: number) => void;
};

function makeIdleState(followEnabled: boolean, activeFilePath: string | null): EditorSyncState {
  return {
    editor: null,
    status: 'idle',
    followEnabled,
    modified: false,
    activeLine: null,
    activeFilePath,
    fileRev: null,
    hint: null,
  };
}

/**
 * Manages bidirectional Neovim (and Vim fallback) synchronization between the read-only Files page
 * and the companion terminal drawer across local and remote nodes.
 */
export function useEditorTerminalSync({
  nodeId,
  selfPeerId,
  activeFilePath,
  onRequestReload,
  onEditorFileChanged,
}: UseEditorTerminalSyncOptions) {
  const normalizedNodeId = normalizePeerId(nodeId, selfPeerId);
  const manualFollowRef = useRef(true);
  const sessionsByNodeRef = useRef<Map<string, NodeEditorSession>>(new Map());
  const activeNodeRef = useRef(normalizedNodeId);
  const activeFileRef = useRef(activeFilePath);
  const loadedFileRef = useRef<{ fileKey: string; fileRev: string | null }>({
    fileKey: '',
    fileRev: null,
  });
  const lastSavedReloadRef = useRef<{ fileKey: string; fileRev: string | null; at: number } | null>(null);
  const callbacksRef = useRef({ onRequestReload, onEditorFileChanged });

  useEffect(() => {
    callbacksRef.current = { onRequestReload, onEditorFileChanged };
  }, [onEditorFileChanged, onRequestReload]);

  useEffect(() => {
    activeNodeRef.current = normalizedNodeId;
  }, [normalizedNodeId]);

  useEffect(() => {
    activeFileRef.current = activeFilePath;
  }, [activeFilePath]);

  const [syncState, setSyncState] = useState<EditorSyncState>(() =>
    makeIdleState(true, activeFilePath),
  );

  const publishSessionState = useCallback(
    (targetNodeId: string) => {
      if (targetNodeId !== activeNodeRef.current) return;
      const session = sessionsByNodeRef.current.get(targetNodeId);
      if (!session) {
        setSyncState(makeIdleState(manualFollowRef.current, activeFileRef.current));
        return;
      }
      setSyncState({
        editor: session.editor,
        status: session.status,
        followEnabled: manualFollowRef.current,
        modified: session.lastModified,
        activeLine: session.activeLine,
        activeFilePath: session.activeFilePath,
        fileRev: session.fileRev,
        hint: session.hint,
      });
    },
    [],
  );

  // Sync exposed `syncState` whenever the user switches nodes in the Files page.
  useEffect(() => {
    publishSessionState(normalizedNodeId);
  }, [normalizedNodeId, publishSessionState]);

  const closeSessionSocket = useCallback((session: NodeEditorSession, sendDetach: boolean) => {
    const ws = session.ws;
    session.ws = null;
    if (!ws) return;
    if (sendDetach && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'detach' }));
      } catch {
        // Ignore close-time write errors.
      }
    }
    try {
      ws.close();
    } catch {
      // Ignore already-closed WS.
    }
  }, []);

  // Listen for companion editor capsule close or `:q` exit so the sync session tears down cleanly.
  useEffect(() => {
    const handleEditorClosed = (event: Event) => {
      const detail = (
        event as CustomEvent<{ editorSyncSessionId?: string; nodeId?: string } | undefined>
      ).detail;
      const targetSyncId = detail?.editorSyncSessionId?.trim();
      if (!targetSyncId) return;
      for (const [nid, session] of sessionsByNodeRef.current.entries()) {
        if (session.syncSessionId !== targetSyncId) continue;
        closeSessionSocket(session, true);
        session.status = 'exited';
        session.lastModified = false;
        sessionsByNodeRef.current.delete(nid);
        if (nid === activeNodeRef.current) {
          setSyncState({
            editor: session.editor,
            status: 'exited',
            followEnabled: manualFollowRef.current,
            modified: false,
            activeLine: session.activeLine,
            activeFilePath: session.activeFilePath,
            fileRev: session.fileRev,
            hint: null,
          });
        }
      }
    };
    window.addEventListener(FRIDAY_COMPANION_EDITOR_CLOSED_EVENT, handleEditorClosed);
    return () => window.removeEventListener(FRIDAY_COMPANION_EDITOR_CLOSED_EVENT, handleEditorClosed);
  }, [closeSessionSocket]);

  // Cleanly detach all editor sync sockets on unmount.
  useEffect(() => {
    const sessions = sessionsByNodeRef.current;
    return () => {
      for (const session of sessions.values()) {
        closeSessionSocket(session, true);
      }
      sessions.clear();
    };
  }, [closeSessionSocket]);

  const connectEditorSyncSocket = useCallback(
    (session: NodeEditorSession, initialFilePath: string) => {
      const url = buildNodeEditorSyncWebSocketUrl(session.nodeId, { selfPeerId });
      if (!url) {
        session.status = 'disconnected';
        session.hint = '无法建立编辑器同步连接（缺少鉴权令牌）';
        publishSessionState(session.nodeId);
        return;
      }

      const ws = new WebSocket(url);
      session.ws = ws;

      ws.onopen = () => {
        if (session.ws !== ws) return;
        ws.send(
          JSON.stringify({
            type: 'attach',
            syncSessionId: session.syncSessionId,
            filePath: initialFilePath,
          }),
        );
      };

      ws.onmessage = (event) => {
        if (session.ws !== ws) return;
        let msg: InboundEditorSyncMessage;
        try {
          msg = JSON.parse(String(event.data)) as InboundEditorSyncMessage;
        } catch {
          return;
        }

        if (msg.type === 'status') {
          session.editor = msg.editor === 'vim' ? 'vim' : 'nvim';
          session.status = msg.state;
          if (msg.state === 'exited') {
            session.lastModified = false;
            sessionsByNodeRef.current.delete(session.nodeId);
            closeSessionSocket(session, false);
          } else if (msg.state === 'connected') {
            session.hint = null;
            // Flush any jump requested while Neovim was still starting up / connecting.
            if (session.pendingJump && session.ws && session.ws.readyState === WebSocket.OPEN) {
              const queued = session.pendingJump;
              session.pendingJump = null;
              session.jumpRev += 1;
              session.lastPreviewJump = {
                fileKey: canonicalEditorPathKey(queued.filePath),
                line: queued.line,
                at: Date.now(),
              };
              session.activeFilePath = queued.filePath;
              session.activeLine = queued.line;
              session.ws.send(
                JSON.stringify({
                  type: 'jump',
                  filePath: queued.filePath,
                  line: queued.line,
                  origin: 'preview',
                  rev: session.jumpRev,
                }),
              );
            }
          }
          if (session.nodeId === activeNodeRef.current) {
            setSyncState({
              editor: session.editor,
              status: session.status,
              followEnabled: manualFollowRef.current,
              modified: session.lastModified,
              activeLine: session.activeLine,
              activeFilePath: session.activeFilePath,
              fileRev: session.fileRev,
              hint: session.hint,
            });
          }
          return;
        }

        if (msg.type === 'error') {
          session.hint = msg.message || msg.code || '编辑器同步异常';
          publishSessionState(session.nodeId);
          return;
        }

        // Strict monotonic sequence check: drop stale/out-of-order cursor/modified/saved frames.
        if (typeof msg.seq === 'number' && Number.isFinite(msg.seq)) {
          if (msg.seq <= session.lastSeq) return;
          session.lastSeq = msg.seq;
        }

        const incomingFilePath = preserveLogicalPathAlias(msg.filePath, activeFileRef.current);
        const incomingFileKey = canonicalEditorPathKey(incomingFilePath);
        const incomingLine = typeof msg.line === 'number' && msg.line > 0 ? Math.floor(msg.line) : 1;
        const prevFileKey = canonicalEditorPathKey(session.activeFilePath || '');
        const fileSwitchedInEditor = Boolean(incomingFileKey && prevFileKey && incomingFileKey !== prevFileKey);

        if (incomingFilePath && incomingFileKey !== prevFileKey) {
          session.activeFilePath = incomingFilePath;
          // Keep the companion terminal capsule label synchronized with the active Neovim buffer.
          if (typeof window !== 'undefined') {
            window.dispatchEvent(
              new CustomEvent(FRIDAY_RENAME_COMPANION_EDITOR_EVENT, {
                detail: {
                  editorSyncSessionId: session.syncSessionId,
                  label: formatEditorCapsuleLabel(session.editor, incomingFilePath),
                },
              }),
            );
          }
        }

        if (msg.type === 'saved') {
          const prevFileRev = session.fileRev;
          session.lastModified = false;
          session.activeLine = incomingLine;
          session.fileRev = msg.fileRev ?? prevFileRev;
          session.hint = null;
          lastSavedReloadRef.current = {
            fileKey: incomingFileKey,
            fileRev: msg.fileRev ?? null,
            at: Date.now(),
          };
          const currentPreviewKey = canonicalEditorPathKey(activeFileRef.current || '');
          const isSameAsPreview = Boolean(incomingFileKey && currentPreviewKey && incomingFileKey === currentPreviewKey);
          // Only reload disk content when the saved file matches the currently previewed file
          // (avoid reloading preview File A if user paused follow and saved File B in terminal).
          if (isSameAsPreview) {
            callbacksRef.current.onRequestReload(incomingFilePath, msg.fileRev);
          } else if (manualFollowRef.current && incomingFileKey) {
            callbacksRef.current.onEditorFileChanged(incomingFilePath, session.nodeId, incomingLine);
          }
          publishSessionState(session.nodeId);
          return;
        }

        if (msg.type === 'modified') {
          const wasModified = session.lastModified;
          const nextModified = Boolean(msg.modified);
          session.lastModified = nextModified;
          session.activeLine = incomingLine;
          if (msg.fileRev) {
            session.fileRev = msg.fileRev;
          }
          // When undo (`u`) reverts buffer back to clean saved state (`modified: true -> false`),
          // verify disk fileRev against loaded preview revision and trigger reload if out of date.
          if (wasModified && !nextModified) {
            const loaded = loadedFileRef.current;
            if (
              msg.fileRev
              && loaded.fileKey === incomingFileKey
              && loaded.fileRev
              && loaded.fileRev !== msg.fileRev
            ) {
              callbacksRef.current.onRequestReload(incomingFilePath, msg.fileRev);
            }
          }
          // NEVER suppress `modified` transitions, and NEVER override manual follow pause.
          publishSessionState(session.nodeId);
          return;
        }

        if (msg.type === 'cursor') {
          const nextModified = Boolean(msg.modified);
          const modifiedChanged = nextModified !== session.lastModified;
          const now = Date.now();
          const lastJump = session.lastPreviewJump;
          const isPreviewEcho =
            !modifiedChanged
            && !fileSwitchedInEditor
            && (msg.origin === 'preview'
              || Boolean(
                lastJump
                && now - lastJump.at <= PREVIEW_ECHO_LOCK_MS
                && lastJump.fileKey === incomingFileKey
                && lastJump.line === incomingLine,
              ));
          if (isPreviewEcho) {
            return;
          }

          const wasModified = session.lastModified;
          session.lastModified = nextModified;
          session.activeLine = incomingLine;
          if (msg.fileRev) {
            session.fileRev = msg.fileRev;
          }
          if (wasModified && !nextModified && msg.fileRev) {
            const loaded = loadedFileRef.current;
            if (loaded.fileKey === incomingFileKey && loaded.fileRev && loaded.fileRev !== msg.fileRev) {
              callbacksRef.current.onRequestReload(incomingFilePath, msg.fileRev);
            }
          }

          // BufEnter: sync preview + left tree when follow is enabled (never stealing terminal focus).
          if (
            manualFollowRef.current
            && incomingFileKey
            && canonicalEditorPathKey(activeFileRef.current || '') !== incomingFileKey
          ) {
            callbacksRef.current.onEditorFileChanged(incomingFilePath, session.nodeId, incomingLine);
          }
          publishSessionState(session.nodeId);
        }
      };

      ws.onclose = () => {
        if (session.ws !== ws) return;
        session.ws = null;
        if (session.status !== 'exited') {
          session.status = 'disconnected';
          publishSessionState(session.nodeId);
        }
      };

      ws.onerror = () => {
        try {
          ws.close();
        } catch {
          // Ignore close errors.
        }
      };
    },
    [closeSessionSocket, publishSessionState, selfPeerId],
  );

  const openInTerminal = useCallback(
    async (target: { filePath: string; line: number; source: 'button' | 'dblclick' | 'line-number' }) => {
      const targetNodeId = activeNodeRef.current;
      const line = Math.max(1, Math.floor(target.line || 1));
      const filePath = target.filePath;
      const fileKey = canonicalEditorPathKey(filePath);
      const existing = sessionsByNodeRef.current.get(targetNodeId);

      // Reuse existing live or connecting Neovim session on this node (avoid duplicate spawn on rapid double-click).
      if (existing && existing.editor === 'nvim' && existing.status !== 'exited') {
        const isConnectedOpen =
          existing.status === 'connected' && existing.ws && existing.ws.readyState === WebSocket.OPEN;
        const isStillConnecting = existing.status === 'connecting';
        if (isConnectedOpen || isStillConnecting) {
          existing.activeFilePath = filePath;
          existing.activeLine = line;
          if (isConnectedOpen && existing.ws) {
            existing.pendingJump = null;
            existing.jumpRev += 1;
            existing.lastPreviewJump = { fileKey, line, at: Date.now() };
            existing.ws.send(
              JSON.stringify({
                type: 'jump',
                filePath,
                line,
                origin: 'preview',
                rev: existing.jumpRev,
              }),
            );
          } else {
            existing.pendingJump = { filePath, line };
          }
          const detail: OpenCompanionTerminalDetail = {
            nodeId: targetNodeId,
            editorSyncSessionId: existing.syncSessionId,
            editorKind: 'nvim',
            label: formatEditorCapsuleLabel('nvim', filePath),
            focus: true,
          };
          window.dispatchEvent(new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, { detail }));
          publishSessionState(targetNodeId);
          return;
        }
      }

      // Clean up any stale disconnected/vim session on this node before launching fresh.
      if (existing) {
        closeSessionSocket(existing, true);
        sessionsByNodeRef.current.delete(targetNodeId);
      }

      const syncSessionId = `ed-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setSyncState((prev) => ({
        ...prev,
        status: 'connecting',
        activeFilePath: filePath,
        activeLine: line,
        hint: null,
      }));

      const prepared = await prepareEditorSyncSession(
        targetNodeId,
        { syncSessionId, filePath, line },
        selfPeerId,
      );

      if (!prepared.available || prepared.editor === 'none' || !prepared.command) {
        setSyncState({
          editor: 'none',
          status: 'idle',
          followEnabled: manualFollowRef.current,
          modified: false,
          activeLine: line,
          activeFilePath: preserveLogicalPathAlias(prepared.normalizedPath || filePath, filePath),
          fileRev: loadedFileRef.current.fileRev,
          hint: prepared.hint || '当前节点未检测到 Neovim 或 Vim，已保留只读预览。',
        });
        return;
      }

      const resolvedPath = prepared.normalizedPath || filePath;
      const displayResolvedPath = preserveLogicalPathAlias(resolvedPath, filePath);
      const newSession: NodeEditorSession = {
        nodeId: targetNodeId,
        syncSessionId,
        editor: prepared.editor,
        status: prepared.editor === 'nvim' ? 'connecting' : 'connected',
        ws: null,
        lastSeq: 0,
        jumpRev: 0,
        lastPreviewJump: { fileKey: canonicalEditorPathKey(displayResolvedPath), line, at: Date.now() },
        pendingJump: null,
        lastModified: false,
        activeFilePath: displayResolvedPath,
        activeLine: line,
        fileRev: loadedFileRef.current.fileRev,
        hint:
          prepared.hint
          || (prepared.editor === 'vim' ? '当前节点使用 Vim（支持首次跳行与保存刷新）' : null),
      };
      sessionsByNodeRef.current.set(targetNodeId, newSession);
      publishSessionState(targetNodeId);

      // Launch editor inside the companion terminal drawer on the target node.
      const detail: OpenCompanionTerminalDetail = {
        nodeId: targetNodeId,
        editorSyncSessionId: syncSessionId,
        editorKind: prepared.editor,
        command: prepared.command,
        cwd: extractParentDir(resolvedPath),
        label: formatEditorCapsuleLabel(prepared.editor, resolvedPath),
        isPlainShell: true,
        focus: true,
      };
      window.dispatchEvent(new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, { detail }));

      if (prepared.editor === 'nvim') {
        connectEditorSyncSocket(newSession, resolvedPath);
      }
    },
    [closeSessionSocket, connectEditorSyncSocket, publishSessionState, selfPeerId],
  );

  const toggleFollow = useCallback(() => {
    manualFollowRef.current = !manualFollowRef.current;
    setSyncState((prev) => ({
      ...prev,
      followEnabled: manualFollowRef.current,
    }));
  }, []);

  const notifyFileLoaded = useCallback((info: { filePath: string; fileRev: string | null }) => {
    const fileKey = canonicalEditorPathKey(info.filePath);
    loadedFileRef.current = { fileKey, fileRev: info.fileRev };
    const session = sessionsByNodeRef.current.get(activeNodeRef.current);
    if (session && canonicalEditorPathKey(session.activeFilePath || '') === fileKey && info.fileRev) {
      session.fileRev = info.fileRev;
    }
    setSyncState((prev) => {
      if (prev.fileRev === info.fileRev) return prev;
      return { ...prev, fileRev: info.fileRev };
    });
  }, []);

  /**
   * Deduplicates `file-tree` watch events that immediately follow a Neovim `BufWritePost` save
   * for the same file within `SAVE_WATCH_DEDUP_MS`. External edits and Vim saves still reload cleanly.
   */
  const shouldSuppressWatchReload = useCallback((changedPaths: string[], targetFilePath: string): boolean => {
    const recent = lastSavedReloadRef.current;
    if (!recent) return false;
    if (Date.now() - recent.at > SAVE_WATCH_DEDUP_MS) return false;
    const targetKey = canonicalEditorPathKey(targetFilePath);
    if (!targetKey || recent.fileKey !== targetKey) return false;
    const parentSlash = targetKey.lastIndexOf('/');
    const parentDir = parentSlash > 0 ? targetKey.slice(0, parentSlash) : '';
    return changedPaths.every((raw) => {
      const k = canonicalEditorPathKey(raw);
      return k === targetKey || (Boolean(parentDir) && k === parentDir);
    });
  }, []);

  return {
    syncState,
    openInTerminal,
    toggleFollow,
    notifyFileLoaded,
    shouldSuppressWatchReload,
  };
}
