import { dispatchActiveDockPanel, type ActiveDockPanelState } from '@/shared/hooks/useActiveDockPanel';
import { LOCAL_NODE_ID, normalizeNodeId, normalizePathKey } from '@/shared/nodeRouting';
import type { Project, ProjectSession, WorkbenchRepoInfo } from '@/shared/types';

export type WorkspaceFileTreeEntry = {
  type: 'file' | 'directory';
  name: string;
  path: string;
  children?: WorkspaceFileTreeEntry[];
};

export function joinNormalizedPath(baseDir: string, relativePath: string): string {
  const normalizedBase = baseDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const normalizedRel = relativePath.replace(/\\/g, '/');
  const preserveTrailingSlash = normalizedRel.endsWith('/');

  const driveMatch = normalizedBase.match(/^([A-Za-z]:)(?:\/(.*))?$/);
  const prefix = driveMatch ? driveMatch[1] : (normalizedBase.startsWith('//') ? '//' : '');
  const baseRemainder = driveMatch
    ? (driveMatch[2] ?? '')
    : normalizedBase.replace(/^\/+/, '');
  const segments = baseRemainder ? baseRemainder.split('/').filter(Boolean) : [];

  for (const part of normalizedRel.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length > 0) segments.pop();
    } else {
      segments.push(part);
    }
  }

  const joined = prefix === '//'
    ? `//${segments.join('/')}`
    : `${prefix}/${segments.join('/')}`;
  return preserveTrailingSlash && !joined.endsWith('/') ? `${joined}/` : joined;
}

export function isAbsoluteFilePath(filePath: string): boolean {
  return /^([A-Za-z]:\/|\/\/|\/)/.test(filePath);
}

export function deriveFallbackProjectRoot(filePath: string): string {
  const normalized = filePath.trim().replace(/\\/g, '/');
  const workbenchDriveMatch = normalized.match(/^([A-Za-z]:\/workbench)(?:\/|$)/i);
  if (workbenchDriveMatch) return workbenchDriveMatch[1];
  const driveTopDirMatch = normalized.match(/^([A-Za-z]:\/[^/]+)(?:\/|$)/);
  if (driveTopDirMatch) return driveTopDirMatch[1];
  const driveRootMatch = normalized.match(/^([A-Za-z]:\/)/);
  if (driveRootMatch) return driveRootMatch[1];
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash > 0 ? normalized.slice(0, lastSlash) : 'workbench';
}

export function resolveTaskFilePathForOwner(filePath: string, owner: Project): string {
  const trimmed = filePath.trim();
  if (!trimmed) return filePath;
  const normalized = trimmed.replace(/\\/g, '/');
  if (isAbsoluteFilePath(normalized) || normalized === '~' || normalized.startsWith('~/')) {
    return filePath;
  }
  const ownerRoot = (owner.fullPath || owner.path || '').trim();
  if (!ownerRoot) return filePath;
  return joinNormalizedPath(ownerRoot, normalized);
}

export function filePanelId(projectId: string | undefined, filePath: string, nodeId?: string): string {
  const normalizedNode = normalizeNodeId(nodeId);
  const nodeSegment = normalizedNode === LOCAL_NODE_ID ? '' : `${normalizedNode}:`;
  return `file:${nodeSegment}${projectId || 'local'}:${normalizePathKey(filePath)}`;
}

export function sessionPanelId(session: ProjectSession, nodeId?: string): string {
  const normalizedNode = normalizeNodeId(nodeId);
  return normalizedNode === LOCAL_NODE_ID ? `session:${session.id}` : `session:${normalizedNode}:${session.id}`;
}

export function notifyActiveDockPanel(panel: ActiveDockPanelState | string | undefined): void {
  if (!panel) return;
  if (typeof panel === 'string') {
    dispatchActiveDockPanel({ component: panel, panelId: null, sessionId: null, nodeId: null });
    return;
  }
  dispatchActiveDockPanel(panel);
}

/**
 * Resolves a terminal-clicked path (MSYS `/d/...`, Windows `D:\...`, POSIX `/...`, or repo-relative)
 * into a normalized absolute path plus directory/basename metadata.
 */
export function resolveTerminalLinkPath(
  rawInputPath: string,
  options: {
    workbenchRoot: string;
    sourceRoot: string;
    availableRepos: readonly WorkbenchRepoInfo[];
  },
): {
  rawPath: string;
  cleanPath: string;
  basename: string;
  explicitDirectory: boolean;
  isBareFilename: boolean;
  looksExtensionless: boolean;
} | null {
  const rawPath = rawInputPath.trim().replace(/\\/g, '/');
  if (!rawPath) return null;

  const wbRoot = options.workbenchRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const sourceRoot = options.sourceRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  const isWindowsWorkbench = /^[A-Za-z]:\//.test(wbRoot || sourceRoot);

  let resolvedPath = rawPath;
  if (isWindowsWorkbench && /^\/([A-Za-z])\/(.+)$/.test(rawPath)) {
    // Normalize Git Bash / MSYS paths like `/d/workbench/foo.ts` to `D:/workbench/foo.ts`.
    resolvedPath = rawPath.replace(/^\/([A-Za-z])\//, (_, drive: string) => `${drive.toUpperCase()}:/`);
  } else if (!isAbsoluteFilePath(rawPath)) {
    const cleaned = rawPath.replace(/^\.\//, '');
    const firstSegment = cleaned.split('/')[0]?.toLowerCase() ?? '';
    const matchesWorkbenchRepo = Boolean(wbRoot)
      && !cleaned.startsWith('../')
      && (firstSegment === 'tasks'
        || options.availableRepos.some((repo) => repo.name.toLowerCase() === firstSegment));
    const baseDir = matchesWorkbenchRepo ? wbRoot : (sourceRoot || wbRoot);
    if (baseDir) {
      resolvedPath = joinNormalizedPath(baseDir, rawPath);
    }
  }

  const explicitDirectory = resolvedPath.endsWith('/');
  const cleanPath = /^[A-Za-z]:\/$/.test(resolvedPath)
    ? resolvedPath
    : resolvedPath.replace(/\/+$/, '');
  const basename = cleanPath.split('/').pop() || cleanPath;

  return {
    rawPath,
    cleanPath,
    basename,
    explicitDirectory,
    isBareFilename: !rawPath.includes('/'),
    looksExtensionless: !/\.[A-Za-z0-9]{1,12}$/.test(basename),
  };
}

/** Finds the local project with the longest normalized path prefix containing `absolutePath`. */
export function findBestMatchingLocalProject(
  absolutePath: string,
  projects: readonly Project[],
): Project | null {
  const targetKey = normalizePathKey(absolutePath);
  let bestMatch: Project | null = null;
  let bestLength = -1;

  for (const candidate of projects) {
    const candidatePath = candidate.fullPath || candidate.path || '';
    if (!candidatePath) continue;
    const candidateKey = normalizePathKey(candidatePath);
    if (
      (targetKey === candidateKey || targetKey.startsWith(`${candidateKey}/`))
      && candidateKey.length > bestLength
    ) {
      bestMatch = candidate;
      bestLength = candidateKey.length;
    }
  }

  return bestMatch;
}

/** Recursively locates the first file in a project file tree whose basename matches case-insensitively. */
export function findMatchingFileInTree(
  nodes: readonly WorkspaceFileTreeEntry[],
  basename: string,
): string | null {
  const targetLower = basename.toLowerCase();
  const walk = (entries: readonly WorkspaceFileTreeEntry[]): string | null => {
    for (const entry of entries) {
      if (entry.type === 'file' && entry.name.toLowerCase() === targetLower) {
        return entry.path;
      }
      if (entry.children?.length) {
        const nested = walk(entry.children);
        if (nested) return nested;
      }
    }
    return null;
  };
  return walk(nodes);
}
