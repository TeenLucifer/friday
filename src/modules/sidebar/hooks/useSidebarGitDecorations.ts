import { useEffect, useMemo, useRef, useState } from 'react';

import { api } from '@/shared/api';
import type { GitStatusResponse, Project, WorkspaceGitStatus } from '@/shared/types';
import { buildGitDecorations } from '@/modules/sidebar/utils/sidebarGitDecorations';

/** Used by SidebarProjectTree to refresh Git colors without rebuilding the tree or changing folder order. */
export function useSidebarGitDecorations(
  projects: Project[],
  watchedProjectIds: string[],
  refreshVersion: number,
  repositoryPaths: string[] = [],
  externalSnapshots: WorkspaceGitStatus[] = [],
) {
  // Status is separate from directory contents so color changes do not reset expansion or scroll position.
  const [snapshots, setSnapshots] = useState<Record<string, WorkspaceGitStatus>>({});
  const targets = useMemo(() => {
    const normalize = (path: string) => path.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
    const externalKeys = new Set(
      externalSnapshots.flatMap((snapshot) => [
        normalize(snapshot.projectPath),
        ...(snapshot.repositoryRoot ? [normalize(snapshot.repositoryRoot)] : []),
      ]),
    );
    const result = projects
      .filter((project) => !externalKeys.has(normalize(project.fullPath || project.path || '')))
      .map((project) => ({ key: project.projectId, projectId: project.projectId, path: project.fullPath || project.path || '', requestPath: undefined as string | undefined }));
    for (const path of repositoryPaths) {
      if (externalKeys.has(normalize(path)) || result.some((target) => normalize(target.path) === normalize(path))) continue;
      const owner = projects.filter((project) => normalize(path).startsWith(`${normalize(project.fullPath || project.path || '')}/`))
        .sort((a, b) => (b.fullPath || b.path || '').length - (a.fullPath || a.path || '').length)[0];
      if (owner) result.push({ key: `${owner.projectId}:${normalize(path)}`, projectId: owner.projectId, path, requestPath: path });
    }
    return result;
  }, [externalSnapshots, projects, repositoryPaths]);
  const latest = useRef({ targets, watchedProjectIds });
  useEffect(() => { latest.current = { targets, watchedProjectIds }; }, [targets, watchedProjectIds]);
  const membership = targets.map((target) => `${target.key}:${target.path}`).sort().join('\n');
  useEffect(() => {
    let disposed = false;
    let draining = false;
    const queue = new Set<string>();
    const roots = new Map<string, string | null>();
    const refreshProject = async (target: typeof targets[number]) => {
      try {
        const response = await api.git.status(target.projectId, {}, target.requestPath);
        if (!response.ok) return;
        const status = await response.json() as GitStatusResponse;
        const projectPath = target.path;
        const dirty = ['modified', 'added', 'deleted', 'untracked'].some((bucket) => (status[bucket as keyof GitStatusResponse] as string[] | undefined)?.length);
        if (status.repositoryRoot) roots.set(target.key, status.repositoryRoot);
        if (!status.error && dirty && !roots.has(target.key)) {
          // The status paths are repository-relative even when a project is a nested directory.
          const metadataResponse = await api.worktrees.list(target.projectId);
          const metadata = await metadataResponse.json();
          const comparable = (value: string) => value.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '');
          const candidates = (metadata.data?.worktrees || []) as { path: string }[];
          const root = candidates.filter((candidate) => comparable(projectPath) === comparable(candidate.path) || comparable(projectPath).startsWith(`${comparable(candidate.path)}/`))
            .sort((a, b) => b.path.length - a.path.length)[0]?.path;
          roots.set(target.key, root || metadata.data?.repositoryRoot || null);
        }
        if (disposed) return;
        const next = { projectId: target.projectId, projectPath, repositoryRoot: roots.get(target.key) || null, status };
        setSnapshots((previous) => {
          const before = previous[target.key];
          return before && before.projectPath === next.projectPath && before.repositoryRoot === next.repositoryRoot && JSON.stringify(before.status) === JSON.stringify(status)
            ? previous : { ...previous, [target.key]: { ...next, observedAt: Date.now() } };
        });
      } catch { /* A disconnected or inaccessible repository must not block file browsing. */ }
    };
    const drain = async () => {
      if (draining || disposed) return;
      draining = true;
      while (queue.size && !disposed) {
        const ids = [...queue].slice(0, 2);
        ids.forEach((id) => queue.delete(id));
        await Promise.all(ids.map(async (id) => {
          const target = latest.current.targets.find((candidate) => candidate.key === id);
          if (target) await refreshProject(target);
        }));
      }
      draining = false;
    };
    const schedule = (ids: string[]) => { ids.forEach((id) => queue.add(id)); void drain(); };
    const all = () => schedule(latest.current.targets.map((target) => target.key));
    let polls = 0;
    const poll = () => {
      if (document.hidden) return;
      if (++polls % 3 === 0) all();
      else schedule(latest.current.targets.filter((target) => latest.current.watchedProjectIds.includes(target.projectId)).map((target) => target.key));
    };
    all();
    const timer = window.setInterval(poll, 5000);
    window.addEventListener('focus', all);
    return () => { disposed = true; window.clearInterval(timer); window.removeEventListener('focus', all); };
  }, [membership, refreshVersion]);
  return useMemo(
    () => buildGitDecorations([
      ...targets.flatMap((target) => snapshots[target.key] ? [snapshots[target.key]] : []),
      ...externalSnapshots,
    ]),
    [externalSnapshots, snapshots, targets],
  );
}
