export const MAX_NAVIGATION_HISTORY_ENTRIES = 50;

export type NavigationPanelKind =
  | 'home'
  | 'groupChat'
  | 'kanban'
  | 'files'
  | 'quota-board'
  | 'pokedex-board'
  | 'file'
  | 'terminal';

export type NavigationHistoryEntry = {
  /** Canonical deduplication key encoding panel kind + channel/project/file/node context. */
  key: string;
  kind: NavigationPanelKind;
  label: string;
  channelId?: string | null;
  projectPath?: string | null;
  projectId?: string | null;
  filePath?: string | null;
  fileName?: string | null;
  nodeId?: string | null;
  panelId?: string | null;
  timestamp: number;
};

export type NavigationHistoryEntryInput = Omit<NavigationHistoryEntry, 'key' | 'timestamp' | 'label'> & {
  key?: string;
  label?: string;
  timestamp?: number;
};

export type NavigationHistoryState = {
  entries: NavigationHistoryEntry[];
  /** Current cursor index into `entries`, or `-1` when history is empty. */
  index: number;
};

function cleanToken(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeNavPath(value: string | null | undefined): string {
  const trimmed = cleanToken(value).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^[A-Z]:\//.test(trimmed)) {
    return `${trimmed[0]!.toLowerCase()}${trimmed.slice(1)}`;
  }
  return trimmed;
}

function extractBaseName(filePath: string | null | undefined): string {
  const normalized = normalizeNavPath(filePath);
  if (!normalized) return '';
  return normalized.split('/').pop() || normalized;
}

export function defaultNavigationLabel(input: NavigationHistoryEntryInput): string {
  const explicit = cleanToken(input.label);
  if (explicit) return explicit;
  switch (input.kind) {
    case 'home':
      return '首页';
    case 'groupChat':
      return '聊天';
    case 'kanban':
      return '工作台';
    case 'files': {
      const name = cleanToken(input.fileName) || extractBaseName(input.filePath);
      return name ? `文件 · ${name}` : '文件';
    }
    case 'file': {
      const name = cleanToken(input.fileName) || extractBaseName(input.filePath);
      return name ? `文件 · ${name}` : '文件预览';
    }
    case 'quota-board':
      return '额度';
    case 'pokedex-board':
      return '精灵图鉴';
    case 'terminal':
      return '终端';
    default:
      return '工作区';
  }
}

/**
 * Builds a deterministic deduplication key for a workspace navigation destination,
 * capturing panel kind alongside channel, project, file, and node context.
 */
export function buildNavigationHistoryEntryKey(input: NavigationHistoryEntryInput): string {
  const explicitKey = cleanToken(input.key);
  if (explicitKey) return explicitKey;

  const nodeId = cleanToken(input.nodeId) || 'local';
  const channelId = cleanToken(input.channelId);
  const projectId = cleanToken(input.projectId);
  const projectPath = normalizeNavPath(input.projectPath);
  const filePath = normalizeNavPath(input.filePath);
  const panelId = cleanToken(input.panelId);

  switch (input.kind) {
    case 'home':
      return 'home';
    case 'groupChat':
      return `groupChat:${channelId || 'default'}`;
    case 'kanban':
      return `kanban:${nodeId}:${projectId || projectPath}`;
    case 'files':
      return `files:${nodeId}:${filePath}`;
    case 'file':
      return `file:${nodeId}:${filePath || panelId}`;
    case 'terminal':
      return `terminal:${panelId || 'default'}:${nodeId}`;
    case 'quota-board':
      return 'quota-board';
    case 'pokedex-board':
      return 'pokedex-board';
    default:
      return `${input.kind}:${panelId || nodeId}`;
  }
}

function normalizeEntry(input: NavigationHistoryEntryInput): NavigationHistoryEntry {
  const key = buildNavigationHistoryEntryKey(input);
  const label = defaultNavigationLabel(input);
  const timestamp =
    typeof input.timestamp === 'number' && Number.isFinite(input.timestamp)
      ? input.timestamp
      : Date.now();
  return {
    key,
    kind: input.kind,
    label,
    channelId: cleanToken(input.channelId) || null,
    projectPath: cleanToken(input.projectPath) || null,
    projectId: cleanToken(input.projectId) || null,
    filePath: cleanToken(input.filePath) || null,
    fileName: cleanToken(input.fileName) || extractBaseName(input.filePath) || null,
    nodeId: cleanToken(input.nodeId) || null,
    panelId: cleanToken(input.panelId) || null,
    timestamp,
  };
}

export function createNavigationHistoryState(
  initial?: NavigationHistoryEntryInput | null,
): NavigationHistoryState {
  if (!initial) {
    return { entries: [], index: -1 };
  }
  return {
    entries: [normalizeEntry(initial)],
    index: 0,
  };
}

/**
 * Pushes a new navigation destination onto the history stack:
 * - Consecutive identical keys coalesce in-place (preserving any forward entries).
 * - Distinct destinations truncate the forward stack and enforce `maxEntries` (default 50).
 */
export function pushNavigationHistory(
  state: NavigationHistoryState,
  input: NavigationHistoryEntryInput,
  maxEntries: number = MAX_NAVIGATION_HISTORY_ENTRIES,
): NavigationHistoryState {
  const limit = Math.max(1, Math.trunc(maxEntries));
  const nextEntry = normalizeEntry(input);

  if (state.index >= 0 && state.index < state.entries.length) {
    const current = state.entries[state.index]!;
    if (current.key === nextEntry.key) {
      const merged: NavigationHistoryEntry = {
        ...current,
        label: nextEntry.label || current.label,
        channelId: nextEntry.channelId ?? current.channelId,
        projectPath: nextEntry.projectPath ?? current.projectPath,
        projectId: nextEntry.projectId ?? current.projectId,
        filePath: nextEntry.filePath ?? current.filePath,
        fileName: nextEntry.fileName ?? current.fileName,
        nodeId: nextEntry.nodeId ?? current.nodeId,
        panelId: nextEntry.panelId ?? current.panelId,
        timestamp: nextEntry.timestamp,
      };
      if (
        merged.label === current.label
        && merged.channelId === current.channelId
        && merged.projectPath === current.projectPath
        && merged.projectId === current.projectId
        && merged.filePath === current.filePath
        && merged.fileName === current.fileName
        && merged.nodeId === current.nodeId
        && merged.panelId === current.panelId
      ) {
        return state;
      }
      const entries = [...state.entries];
      entries[state.index] = merged;
      return { entries, index: state.index };
    }
  }

  const base = state.index >= 0 ? state.entries.slice(0, state.index + 1) : [];
  base.push(nextEntry);
  const capped = base.length > limit ? base.slice(base.length - limit) : base;
  return {
    entries: capped,
    index: capped.length - 1,
  };
}

export function canGoBackNavigation(state: NavigationHistoryState): boolean {
  return state.index > 0 && state.entries.length > 1;
}

export function canGoForwardNavigation(state: NavigationHistoryState): boolean {
  return state.index >= 0 && state.index < state.entries.length - 1;
}

export function getCurrentNavigationEntry(
  state: NavigationHistoryState,
): NavigationHistoryEntry | null {
  if (state.index < 0 || state.index >= state.entries.length) return null;
  return state.entries[state.index] ?? null;
}

export function peekBackNavigationEntry(
  state: NavigationHistoryState,
): NavigationHistoryEntry | null {
  if (!canGoBackNavigation(state)) return null;
  return state.entries[state.index - 1] ?? null;
}

export function peekForwardNavigationEntry(
  state: NavigationHistoryState,
): NavigationHistoryEntry | null {
  if (!canGoForwardNavigation(state)) return null;
  return state.entries[state.index + 1] ?? null;
}

export function goBackNavigation(state: NavigationHistoryState): {
  state: NavigationHistoryState;
  entry: NavigationHistoryEntry | null;
} {
  if (!canGoBackNavigation(state)) {
    return { state, entry: null };
  }
  const nextIndex = state.index - 1;
  return {
    state: {
      entries: state.entries,
      index: nextIndex,
    },
    entry: state.entries[nextIndex] ?? null,
  };
}

export function goForwardNavigation(state: NavigationHistoryState): {
  state: NavigationHistoryState;
  entry: NavigationHistoryEntry | null;
} {
  if (!canGoForwardNavigation(state)) {
    return { state, entry: null };
  }
  const nextIndex = state.index + 1;
  return {
    state: {
      entries: state.entries,
      index: nextIndex,
    },
    entry: state.entries[nextIndex] ?? null,
  };
}
