import path from 'node:path';

import type { FileTreeWatchDependencies } from '@/shared/types.js';

type WatchedFileTarget = {
  matchName: string;
  subscribedPath: string;
};

function matchesWatchedFilename(targetName: string, eventName: string): boolean {
  if (!eventName) return true;
  const normalizedTarget = targetName.normalize('NFC');
  const normalizedEvent = eventName.normalize('NFC');
  return process.platform === 'win32'
    ? normalizedTarget.toLowerCase() === normalizedEvent.toLowerCase()
    : normalizedTarget === normalizedEvent;
}

/**
 * Used by File Tree composition to watch only a client's expanded directories.
 * Native notifications are coalesced into directory invalidations; no timer scans the disk.
 * Updating or disposing the subscription closes watchers that are no longer needed.
 *
 * Physical OS watchers are deduplicated by validated `realpath`, while emitted `changed`
 * notifications preserve the subscriber's original path strings (e.g. `/tmp/...` on macOS
 * where `realpath` resolves to `/private/tmp/...`) so client match keys stay aligned.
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
  let directoryTargets = new Map<string, Set<string>>();
  let fileTargets = new Map<string, WatchedFileTarget[]>();
  const notify = (targetPath: string) => {
    if (disposed) return;
    pending.add(targetPath);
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
      const nextDirectories = new Map<string, Set<string>>();
      const watchedDirectories = new Set<string>();
      for (const candidate of new Set(paths)) {
        const validation = await dependencies.validatePath(candidate);
        if (!validation.valid || !validation.resolvedPath) throw new Error('Invalid watch directory');
        if (await dependencies.isDirectory(validation.resolvedPath)) {
          const subscribed = nextDirectories.get(validation.resolvedPath) ?? new Set<string>();
          subscribed.add(candidate);
          nextDirectories.set(validation.resolvedPath, subscribed);
          watchedDirectories.add(validation.resolvedPath);
        }
      }
      const nextFiles = new Map<string, WatchedFileTarget[]>();
      for (const candidate of new Set(files)) {
        const validation = await dependencies.validatePath(candidate);
        let resolvedFilePath: string | null = null;
        if (validation.valid && validation.resolvedPath) {
          resolvedFilePath = validation.resolvedPath;
        } else if (
          !candidate.includes('\0')
          && !candidate.split(/[\\/]+/).some((segment) => segment === '..')
        ) {
          // Handle files transiently absent during atomic rename-over-target saves:
          // validate the parent directory and keep watching the target filename inside it.
          const parentCandidate = path.dirname(candidate);
          const baseName = path.basename(candidate);
          if (parentCandidate && parentCandidate !== candidate && baseName) {
            const parentValidation = await dependencies.validatePath(parentCandidate);
            if (parentValidation.valid && parentValidation.resolvedPath) {
              resolvedFilePath = path.join(parentValidation.resolvedPath, baseName);
            }
          }
        }
        if (!resolvedFilePath) throw new Error('Invalid watch file');
        const directory = path.dirname(resolvedFilePath);
        if (!await dependencies.isDirectory(directory)) continue;
        const targets = nextFiles.get(directory) ?? [];
        if (!targets.some((target) => target.subscribedPath === candidate)) {
          targets.push({
            matchName: path.basename(resolvedFilePath),
            subscribedPath: candidate,
          });
          nextFiles.set(directory, targets);
        }
        watchedDirectories.add(directory);
      }
      if (disposed || current !== revision) return;
      directoryTargets = nextDirectories;
      fileTargets = nextFiles;
      for (const [directory, watcher] of watchers) {
        if (!watchedDirectories.has(directory)) { watcher.close(); watchers.delete(directory); }
      }
      for (const directory of watchedDirectories) {
        if (watchers.has(directory)) continue;
        watchers.set(directory, dependencies.watchDirectory(directory, (event = 'rename', fileName) => {
          if (event === 'rename') {
            for (const subscribedDir of directoryTargets.get(directory) ?? []) {
              notify(subscribedDir);
            }
          }
          const normalizedEventName = fileName ? path.basename(fileName) : '';
          for (const target of fileTargets.get(directory) ?? []) {
            if (matchesWatchedFilename(target.matchName, normalizedEventName)) {
              notify(target.subscribedPath);
            }
          }
        }, () => {
          watchers.get(directory)?.close();
          watchers.delete(directory);
          for (const subscribedDir of directoryTargets.get(directory) ?? []) {
            notify(subscribedDir);
          }
          for (const target of fileTargets.get(directory) ?? []) {
            notify(target.subscribedPath);
          }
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
