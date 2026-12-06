import path from 'node:path';

import type { FileTreeWatchDependencies } from '@/shared/types.js';

/**
 * Used by File Tree composition to watch only a client's expanded directories.
 * Native notifications are coalesced into directory invalidations; no timer scans the disk.
 * Updating or disposing the subscription closes watchers that are no longer needed.
 */
export function createFileTreeWatchSubscription(
  dependencies: FileTreeWatchDependencies,
  onChange: (paths: string[]) => void,
) {
  const watchers = new Map<string, { close(): void }>();
  const pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let revision = 0;
  let disposed = false;
  let directoryTargets = new Set<string>();
  let fileTargets = new Map<string, Set<string>>();
  const notify = (directory: string) => {
    if (disposed) return;
    pending.add(directory);
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const paths = [...pending];
      pending.clear();
      if (!disposed) onChange(paths);
    }, 150);
  };
  return {
    async update(paths: string[], files: string[] = []) {
      if (paths.length + files.length > 256) throw new Error('Too many watched directories');
      const current = ++revision;
      const resolved = new Set<string>();
      for (const candidate of new Set(paths)) {
        const validation = await dependencies.validatePath(candidate);
        if (!validation.valid || !validation.resolvedPath) throw new Error('Invalid watch directory');
        if (await dependencies.isDirectory(validation.resolvedPath)) resolved.add(validation.resolvedPath);
      }
      const nextFiles = new Map<string, Set<string>>();
      for (const candidate of new Set(files)) {
        const validation = await dependencies.validatePath(candidate);
        if (!validation.valid || !validation.resolvedPath) throw new Error('Invalid watch file');
        const directory = path.dirname(validation.resolvedPath);
        if (!await dependencies.isDirectory(directory)) continue;
        const targets = nextFiles.get(directory) ?? new Set<string>();
        targets.add(validation.resolvedPath);
        nextFiles.set(directory, targets);
      }
      if (disposed || current !== revision) return;
      directoryTargets = new Set(resolved);
      fileTargets = nextFiles;
      for (const directory of nextFiles.keys()) resolved.add(directory);
      for (const [directory, watcher] of watchers) {
        if (!resolved.has(directory)) { watcher.close(); watchers.delete(directory); }
      }
      for (const directory of resolved) {
        if (watchers.has(directory)) continue;
        watchers.set(directory, dependencies.watchDirectory(directory, (event = 'rename', fileName) => {
          if (event === 'rename' && directoryTargets.has(directory)) notify(directory);
          for (const file of fileTargets.get(directory) ?? []) {
            const sameName = fileName === undefined || (process.platform === 'win32'
              ? path.basename(file).toLowerCase() === fileName.toLowerCase() : path.basename(file) === fileName);
            if (sameName) notify(file);
          }
        }, () => {
          watchers.get(directory)?.close();
          watchers.delete(directory);
          notify(directory);
          for (const file of fileTargets.get(directory) ?? []) notify(file);
        }));
      }
    },
    dispose() {
      disposed = true;
      revision++;
      if (timer) clearTimeout(timer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      pending.clear();
    },
  };
}
