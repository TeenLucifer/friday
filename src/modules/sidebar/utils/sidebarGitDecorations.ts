import type { FileGitDecoration, WorkspaceGitStatus } from '@/shared/types';

function key(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/$/, '');
  return /^[a-z]:|^\/\//i.test(normalized) ? normalized.toLowerCase() : normalized;
}

/** Used by useSidebarGitDecorations to propagate changed files to their containing folders. */
export function buildGitDecorations(snapshots: WorkspaceGitStatus[]) {
  const filePriority = { U: 1, A: 2, M: 3, D: 4 };
  // Folders highlight active edits over deletions so deleting one obsolete file never paints an entire modified tree red.
  const folderPriority = { D: 1, U: 2, A: 3, M: 4 };
  const put = (
    map: Map<string, FileGitDecoration>,
    path: string,
    decoration: FileGitDecoration,
    priority: Record<FileGitDecoration['status'], number>,
  ) => {
    const previous = map.get(path);
    if (!previous || priority[decoration.status] > priority[previous.status]) map.set(path, decoration);
  };
  const repositories = new Map<string, WorkspaceGitStatus>();
  const unknownRoots = new Map<string, FileGitDecoration>();
  const inside = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
  for (const snapshot of snapshots) {
    if (snapshot.status.error || snapshot.status.notGitRepository) continue;
    if (!snapshot.repositoryRoot) {
      for (const [bucket, status] of [['deleted', 'D'], ['untracked', 'U'], ['added', 'A'], ['modified', 'M']] as const) {
        if (snapshot.status[bucket]?.length) put(unknownRoots, key(snapshot.projectPath), { status, folder: true }, folderPriority);
      }
      continue;
    }
    const root = key(snapshot.repositoryRoot);
    if ((repositories.get(root)?.observedAt || 0) <= (snapshot.observedAt || 0)) repositories.set(root, snapshot);
  }
  const scopes = [...repositories].sort(([a], [b]) => b.length - a.length).map(([root, snapshot]) => {
    const files = new Map<string, FileGitDecoration>();
    const folders = new Map<string, FileGitDecoration>();
    const untrackedFolders: string[] = [];
    for (const [bucket, status] of [['untracked', 'U'], ['added', 'A'], ['modified', 'M'], ['deleted', 'D']] as const) {
      for (const relativePath of snapshot.status[bucket] || []) {
        const path = key(`${root}/${relativePath}`);
        if (!inside(path, root)) continue;
        if (relativePath.endsWith('/')) untrackedFolders.push(path);
        else put(files, path, { status, folder: false }, filePriority);
        let parent = relativePath.endsWith('/') ? path : path.slice(0, path.lastIndexOf('/'));
        // A child repository's changes never turn its non-repository ancestors into Git changes.
        while (inside(parent, root)) {
          put(folders, parent, { status, folder: true }, folderPriority);
          if (parent === root) break;
          const index = parent.lastIndexOf('/');
          if (index < 0) break;
          parent = parent.slice(0, index);
        }
      }
    }
    return { root, files, folders, untrackedFolders };
  });
  return (path: string, folder: boolean): FileGitDecoration | undefined => {
    const normalized = key(path);
    // Even a clean inner repository must mask decorations from an outer repository.
    const scope = scopes.find(({ root }) => inside(normalized, root));
    if (!scope) return folder ? unknownRoots.get(normalized) : undefined;
    const exact = (folder ? scope.folders : scope.files).get(normalized);
    if (exact) return exact;
    if (scope.untrackedFolders.some((parent) => inside(normalized, parent))) return { status: 'U', folder };
  };
}
