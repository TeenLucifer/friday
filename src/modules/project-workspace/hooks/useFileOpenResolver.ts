import { useCallback, useRef } from 'react';

import { api } from '@/shared/api';
import type { Project } from '@/shared/types';

type FileNode = {
  type: 'file' | 'directory';
  name: string;
  path: string;
  children?: FileNode[];
};

type FlatFile = {
  name: string;
  path: string;
};

// `diffInfo` is intentionally `any` so this resolver can wrap editor handlers
// that expect a concrete diff payload type as well as generic callers.
type OnFileOpen = (filePath: string, diffInfo?: any, line?: number | null) => void;

const normalize = (value: string): string => value.replace(/\\/g, '/');

// Backslashes are already normalized above, so a Windows path arrives as
// `C:/…`; counting it as absolute lets a Windows server resolve it as-is and a
// POSIX one answer an honest 404 instead of opening some other file.
const isAbsoluteRef = (value: string): boolean => /^(\/|[A-Za-z]:\/)/.test(value);

const flatten = (nodes: FileNode[], out: FlatFile[]): void => {
  for (const node of nodes) {
    if (node.type === 'file') {
      out.push({ name: node.name, path: node.path });
    } else if (node.children && node.children.length > 0) {
      flatten(node.children, out);
    }
  }
};

// References inside chat messages are often bare basenames (`foo.ts`) or partial
// paths (`utils/foo.ts`) rather than full paths, so match by path suffix and
// fall back to filename equality.
const findBestMatch = (files: FlatFile[], ref: string): string | null => {
  const target = normalize(ref).replace(/^\.\//, '').replace(/^\/+/, '');
  if (!target) {
    return null;
  }

  const suffixMatch = files.find((file) => {
    const filePath = normalize(file.path);
    return filePath === target || filePath.endsWith(`/${target}`);
  });
  if (suffixMatch) {
    return suffixMatch.path;
  }

  const base = target.split('/').pop() || target;
  return files.find((file) => file.name === base)?.path ?? null;
};

/**
 * Wraps an `onFileOpen` handler so a possibly bare/partial file reference is
 * resolved against the active project's (and any mounted folder roots') file tree
 * (cached per root set) before the file is opened in the in-app editor.
 */
export function useFileOpenResolver(
  selectedProject: Project | null | undefined,
  onFileOpen: OnFileOpen,
  extraProjects?: readonly Project[],
): OnFileOpen {
  const projectIds = [
    selectedProject?.projectId,
    ...(extraProjects ?? []).map((proj) => proj?.projectId),
  ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  const uniqueProjectIds = Array.from(new Set(projectIds));
  const cacheKey = uniqueProjectIds.join('|');

  const cacheRef = useRef<{ cacheKey: string; files: Promise<FlatFile[]> | null }>({
    cacheKey: '',
    files: null,
  });

  const loadFiles = useCallback((): Promise<FlatFile[]> => {
    if (!cacheKey) {
      return Promise.resolve([]);
    }
    if (cacheRef.current.cacheKey === cacheKey && cacheRef.current.files) {
      return cacheRef.current.files;
    }

    const idsToFetch = cacheKey.split('|').filter(Boolean);
    const filesPromise = (async () => {
      const flat: FlatFile[] = [];
      const seenPaths = new Set<string>();
      await Promise.all(
        idsToFetch.map(async (projectId) => {
          try {
            const response = await api.getFiles(projectId);
            if (!response.ok) return;
            const data = await response.json();
            const tree: FileNode[] = Array.isArray(data) ? data : [];
            const branch: FlatFile[] = [];
            flatten(tree, branch);
            for (const entry of branch) {
              const key = normalize(entry.path).toLowerCase();
              if (seenPaths.has(key)) continue;
              seenPaths.add(key);
              flat.push(entry);
            }
          } catch {
            // One unreadable mounted root must not block resolving against the other roots.
          }
        }),
      );
      return flat;
    })();

    cacheRef.current = { cacheKey, files: filesPromise };
    return filesPromise;
  }, [cacheKey]);

  return useCallback(
    (filePath: string, diffInfo?: any, line?: number | null) => {
      // Normalized once and used for every outcome: a reference picked up from
      // link text can carry surrounding whitespace, which the API would take as
      // part of the filename and answer with a 404.
      const ref = normalize(filePath).trim();
      // An absolute path already names one exact file: matching it against the
      // tree can only send it somewhere else — `/home/user/.config/NOTES.md`
      // used to fall through to the filename match and silently open the
      // project's own `NOTES.md`. A path that exists is unaffected; one that no
      // longer does now reports that instead of opening a same-named file.
      if (isAbsoluteRef(ref)) {
        onFileOpen(ref, diffInfo, line);
        return;
      }
      void loadFiles().then((files) => {
        const match = findBestMatch(files, ref);
        onFileOpen(match ?? ref, diffInfo, line);
      });
    },
    [loadFiles, onFileOpen],
  );
}
