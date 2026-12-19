import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
// This pinned Microsoft package ships VS Code's original base tree, without its workbench.
// @ts-expect-error The internal VS Code widget has no published TypeScript declaration.
import { AsyncDataTree } from 'monaco-editor-core/esm/vs/base/browser/ui/tree/asyncDataTree.js';
import 'monaco-editor-core/esm/vs/base/browser/ui/codicons/codicon/codicon.css';
import 'monaco-editor-core/esm/vs/base/browser/ui/codicons/codicon/codicon-modifiers.css';
import '@/modules/sidebar/sidebarDirectoryTree.css';
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';

import type { FileGitDecoration, Project, ProjectSortOrder, WorkspaceFileClipboard, WorkspaceFileMenuTarget, WorkspaceGitStatus } from '@/shared/types';
import { api } from '@/shared/api';
import SidebarFileIcon from '@/modules/sidebar/SidebarFileIcon';
import { useSidebarGitDecorations } from '@/modules/sidebar/hooks/useSidebarGitDecorations';
import {
  canonicalFilePathKey,
  FileTreeUploadProgress,
  useFileTreeUpload,
  useNodeFileTreeWatch,
  WorkspaceFileMenu,
} from '@/modules/file-tree';

type DirectoryNode = {
  key: string;
  name: string;
  path: string;
  windows: boolean;
  project: Project | null;
  isStarred: boolean;
  children: DirectoryNode[];
  type?: 'file';
  isGitRepository?: boolean;
};

type SidebarProjectTreeProps = {
  directoryRefreshVersion?: number;
  projects: Project[];
  sortOrder?: ProjectSortOrder;
  selectedProject: Project | null;
  revealMatches: boolean;
  expandRootsByDefault?: boolean;
  flatSingleRoot?: boolean;
  activeFilePath?: string | null;
  activeFileRevealNonce?: number;
  revealDirectoryPath?: string | null;
  revealDirectoryNonce?: number;
  collapseAllNonce?: number;
  nodeId?: string;
  uploadRootPath?: string;
  externalGitSnapshots?: WorkspaceGitStatus[];
  onFilesystemChange?: () => void;
  renderProject: (project: Project, toggleDirectory: () => void, expanded: boolean, git?: FileGitDecoration) => ReactNode;
  onOpenFile?: (path: string) => void;
  onDirectorySelect?: (project: Project) => void;
  onOpenSessions?: (project: Project) => void;
  onRenameProject?: (project: Project) => void;
  onRemoveProject?: (project: Project) => void;
  onLocateInTree?: (path: string, type: 'file' | 'directory') => void;
  t: TFunction;
};

const FOLDER_STORAGE_KEY = 'friday.v3.project-tree.expanded';

function splitDirectoryPath(project: Project) {
  const path = (project.fullPath || project.path || project.projectId).replace(/\\/g, '/');
  const drive = path.match(/^[a-z]:\//i);
  const share = path.match(/^\/\/[^/]+\/[^/]+/);
  const root = drive ? path.slice(0, 2).toUpperCase() : share ? share[0] : path.startsWith('/') ? '/' : '';
  const remainder = root ? path.slice(root.length) : path;
  return { parts: [...(root ? [root] : []), ...remainder.split('/').filter(Boolean)], windows: Boolean(drive || share) };
}

function directoryKey(path: string, windows: boolean) {
  return windows ? path.toLowerCase() : path;
}

function isAncestorDirectory(key: string, selectedKey: string) {
  const normKey = canonicalFilePathKey(key);
  const normSelected = canonicalFilePathKey(selectedKey);
  if (!normKey || !normSelected) return false;
  return normSelected !== normKey && normSelected.startsWith(normKey.endsWith('/') ? normKey : `${normKey}/`);
}

function buildDirectoryTree(projects: Project[], sortOrder: ProjectSortOrder): DirectoryNode[] {
  const roots: DirectoryNode[] = [];
  const nodes = new Map<string, DirectoryNode>();

  // Insertion order retains the caller's name/activity/star sorting within each
  // directory. A project folder can own both conversations and child projects.
  for (const project of projects) {
    const { parts, windows } = splitDirectoryPath(project);
    let children = roots;
    let path = '';
    for (const [index, name] of parts.entries()) {
      path = index === 0 ? name : `${path}${path.endsWith('/') ? '' : '/'}${name}`;
      const key = directoryKey(path, windows);
      let node = nodes.get(key);
      if (!node) {
        node = { key, name, path, windows, project: null, isStarred: false, children: [] };
        nodes.set(key, node);
        children.push(node);
      }
      node.isStarred ||= Boolean(project.isStarred);
      if (index === parts.length - 1) {
        node.project = project;
      }
      children = node.children;
    }
  }

  if (sortOrder === 'name') {
    for (const node of nodes.values()) {
      node.children.sort((a, b) => Number(b.isStarred) - Number(a.isStarred)
        || (a.project?.displayName || a.name).localeCompare(b.project?.displayName || b.name));
    }
  }

  // Shorten only the common leading path, not the hierarchy inside a workspace.
  return roots.map((root) => {
    let node = root;
    while (!node.project && node.children.length === 1 && !node.children[0].project) {
      node = node.children[0];
    }
    return { ...node, name: node.windows ? node.path.replace(/\//g, '\\') : node.path };
  });
}

function readExpandedDirectories(): Record<string, boolean> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(FOLDER_STORAGE_KEY) || '{}');
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
      return {};
    }
    return Object.fromEntries(Object.entries(stored).filter(([, value]) => typeof value === 'boolean'));
  } catch {
    return {};
  }
}

type RenderedDirectory = { container: HTMLElement; node: DirectoryNode; collapsed: boolean };
type TreeNode = { element: DirectoryNode; collapsed: boolean; children: TreeNode[] };
type NativeTree = {
  setInput: (input: DirectoryNode) => Promise<void>;
  _updateChildren: (input?: DirectoryNode, recursive?: boolean) => Promise<void>;
  getNode: (input?: DirectoryNode) => TreeNode;
  expand: (node: DirectoryNode) => Promise<boolean>;
  collapse: (node: DirectoryNode) => boolean;
  getFocus: () => DirectoryNode[];
  layout: (height: number, width: number) => void;
  rerender: () => void;
  dispose: () => void;
  onPointer: (callback: (event: { element?: DirectoryNode }) => void) => { dispose: () => void };
  onDidChangeCollapseState: (callback: (event: { node: TreeNode }) => void) => { dispose: () => void };
};

const GIT_STATUS_LABELS: Record<FileGitDecoration['status'], string> = {
  M: '已修改',
  A: '已暂存新增',
  U: '未跟踪新增',
  D: '包含已删除文件',
};

/** Used by SidebarProjectList to display files using VS Code's virtualized, keyboard-accessible AsyncDataTree. */
export default function SidebarProjectTree({ projects, sortOrder = 'name', directoryRefreshVersion = 0, selectedProject, revealMatches, expandRootsByDefault = false, flatSingleRoot = false, activeFilePath = null, activeFileRevealNonce = 0, revealDirectoryPath = null, revealDirectoryNonce = 0, collapseAllNonce = 0, nodeId, uploadRootPath, externalGitSnapshots, onFilesystemChange, renderProject, onOpenFile, onDirectorySelect, onOpenSessions, onRenameProject, onRemoveProject, onLocateInTree, t }: SidebarProjectTreeProps) {
  const roots = useMemo(() => buildDirectoryTree(projects, sortOrder), [projects, sortOrder]);
  const host = useRef<HTMLDivElement>(null);
  const widget = useRef<NativeTree | null>(null);
  const latest = useRef({ roots, selectedProject, revealMatches, expandRootsByDefault, flatSingleRoot, activeFilePath, activeFileRevealNonce, revealDirectoryPath, revealDirectoryNonce, nodeId, onDirectorySelect, onFilesystemChange });
  useEffect(() => { latest.current = { roots, selectedProject, revealMatches, expandRootsByDefault, flatSingleRoot, activeFilePath, activeFileRevealNonce, revealDirectoryPath, revealDirectoryNonce, nodeId, onDirectorySelect, onFilesystemChange }; }, [roots, selectedProject, revealMatches, expandRootsByDefault, flatSingleRoot, activeFilePath, activeFileRevealNonce, revealDirectoryPath, revealDirectoryNonce, nodeId, onDirectorySelect, onFilesystemChange]);
  // React portals preserve application contexts while VS Code owns row virtualization and indentation.
  const [rows, setRows] = useState<RenderedDirectory[]>([]);
  // One context menu serves virtual rows, including folders not registered as projects.
  const [fileMenu, setFileMenu] = useState<WorkspaceFileMenuTarget | null>(null);
  // Keep copied file references when the menu closes or another folder becomes its destination.
  const [fileClipboard, setFileClipboard] = useState<WorkspaceFileClipboard | null>(null);
  // File mutations invalidate disk/Git snapshots without remounting the terminal or tree.
  const [filesystemVersion, setFilesystemVersion] = useState(0);
  // Native subscriptions follow all expanded directories, including rows outside the virtual viewport.
  const [watchPaths, setWatchPaths] = useState<string[]>([]);
  // Independent repositories discovered on disk need status without becoming conversation projects.
  const [repositoryPaths, setRepositoryPaths] = useState<string[]>([]);
  // Highlights the actual destination while dragging files from the local computer.
  const [dragTarget, setDragTarget] = useState<string | null>(null);
  const closeFileMenu = useCallback(() => setFileMenu(null), []);
  const watchedProjectIds = useMemo(() => [...new Set([
    ...rows.flatMap(({ node, collapsed }) => node.project && !collapsed ? [node.project.projectId] : []),
    ...(selectedProject ? [selectedProject.projectId] : []),
  ])], [rows, selectedProject]);
  const gitDecoration = useSidebarGitDecorations(projects, watchedProjectIds, directoryRefreshVersion + filesystemVersion, repositoryPaths, externalGitSnapshots);
  // A failed directory read is visible without tearing down the terminal or known project branches.
  const [error, setError] = useState<string | null>(null);
  const refresh = useRef<(rereadDisk?: boolean) => void>(() => {});
  const diskChanges = useRef<(paths: string[]) => void>(() => {});
  const invalidateDirectories = useCallback((paths: string[]) => diskChanges.current(paths), []);
  useNodeFileTreeWatch({
    nodeId,
    paths: watchPaths,
    onChange: invalidateDirectories,
  });
  const upload = useFileTreeUpload({ selectedProject, nodeId, uploadRootPath,
    onRefresh: () => { refresh.current(true); setFilesystemVersion((version) => version + 1); onFilesystemChange?.(); },
    showToast: (message, type) => { if (type === 'error') setError(message); },
  });

  useEffect(() => {
    const container = host.current;
    if (!container) return;
    let disposed = false;
    const input: DirectoryNode = { key: 'workspace-root', name: '', path: '', windows: false, project: null, children: [], isStarred: false };
    const listings = new Map<string, DirectoryNode[]>();
    const visibleRows = new Map<HTMLElement, RenderedDirectory>();
    const expanded = readExpandedDirectories();
    const resolveFlatTarget = (): DirectoryNode | null => {
      if (!latest.current.flatSingleRoot || latest.current.roots.length !== 1) return null;
      let target = latest.current.roots[0];
      while (!target.project && target.children.length === 1) target = target.children[0];
      return target;
    };
    const openDirectories = (): DirectoryNode[] => {
      const result: DirectoryNode[] = [];
      const flatTarget = resolveFlatTarget();
      if (flatTarget) result.push(flatTarget);
      const collect = (parent: TreeNode) => {
        for (const child of parent.children) {
          if (child.collapsed || child.element.type === 'file') continue;
          if (!isCommonRoot(child.element)) result.push(child.element);
          collect(child);
        }
      };
      collect(tree.getNode());
      return result;
    };
    let pending = false;
    const publish = () => {
      if (pending || disposed) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        if (!disposed) {
          setRows([...visibleRows.values()]);
          const paths = openDirectories().map((node) => node.path).sort();
          setWatchPaths((previous) => JSON.stringify(previous) === JSON.stringify(paths) ? previous : paths);
          const repositories = [...new Set([...listings.values()].flatMap((entries) => entries.filter((node) => node.isGitRepository).map((node) => node.path)))].sort();
          setRepositoryPaths((previous) => JSON.stringify(previous) === JSON.stringify(repositories) ? previous : repositories);
        }
      });
    };
    const currentNode = (node: DirectoryNode): DirectoryNode => {
      const find = (nodes: DirectoryNode[]): DirectoryNode | undefined => {
        for (const candidate of nodes) {
          if (candidate.key === node.key) return candidate;
          const match = find(candidate.children);
          if (match) return match;
        }
      };
      return find(latest.current.roots) || node;
    };
    const isCommonRoot = (node: DirectoryNode) => latest.current.roots.some((root) => root.key === node.key) && !node.project;
    const readDirectory = async (node: DirectoryNode): Promise<DirectoryNode[]> => {
      const response = await api.browseFilesystem(node.path, true, latest.current.nodeId);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not read directory');
      if (!disposed) setError(null);
      return data.suggestions.map((entry: { path: string; name: string; type: string; isGitRepository?: boolean }) => ({
        key: directoryKey(entry.path.replace(/\\/g, '/'), node.windows), name: entry.name,
        path: entry.path.replace(/\\/g, '/'), windows: node.windows, project: null,
        children: [], isStarred: false, type: entry.type === 'file' ? 'file' : undefined, isGitRepository: entry.isGitRepository,
      }));
    };
    const children = async (element: DirectoryNode) => {
      if (element === input) {
        const flatTarget = resolveFlatTarget();
        if (flatTarget) {
          if (!listings.has(flatTarget.key)) {
            try {
              listings.set(flatTarget.key, await readDirectory(flatTarget));
            } catch (reason) {
              if (!disposed) setError(reason instanceof Error ? reason.message : String(reason));
              listings.set(flatTarget.key, []);
            }
          }
          const entries = [...(listings.get(flatTarget.key) || [])];
          entries.sort((a, b) => Number(a.type === 'file') - Number(b.type === 'file') || a.name.localeCompare(b.name));
          return entries;
        }
        return latest.current.roots;
      }
      const node = currentNode(element);
      // The common path initially shows registered projects in recent-use order.
      // Real filesystem entries load only when a workspace folder is expanded.
      if (!isCommonRoot(node) && !listings.has(node.key)) {
        try {
          listings.set(node.key, await readDirectory(node));
        } catch (reason) {
          if (!disposed) setError(reason instanceof Error ? reason.message : String(reason));
          listings.set(node.key, []);
        }
      }
      const known = new Set(node.children.map((child) => child.key));
      const extra = (listings.get(node.key) || []).filter((entry) => !known.has(entry.key));
      extra.sort((a, b) => Number(a.type === 'file') - Number(b.type === 'file') || a.name.localeCompare(b.name));
      return [...node.children, ...extra];
    };
    const tree: NativeTree = new AsyncDataTree('FRIDAY files', container,
      { getHeight: () => 22, getTemplateId: () => 'directory' }, [{
        templateId: 'directory',
        renderTemplate: (element: HTMLElement) => element,
        renderElement: (node: TreeNode, _index: number, element: HTMLElement) => {
          element.classList.toggle('vscode-file-row', node.element.type === 'file');
          visibleRows.set(element, { container: element, node: node.element, collapsed: node.collapsed });
          publish();
        },
        disposeElement: (_node: TreeNode, _index: number, element: HTMLElement) => { visibleRows.delete(element); publish(); },
        disposeTemplate: (element: HTMLElement) => { visibleRows.delete(element); publish(); },
      }], { hasChildren: (node: DirectoryNode) => node.type !== 'file', getChildren: children }, {
        identityProvider: { getId: (node: DirectoryNode) => node.key },
        accessibilityProvider: { getWidgetAriaLabel: () => 'Files', getAriaLabel: (node: DirectoryNode) => node.project?.displayName || node.name },
        keyboardNavigationLabelProvider: { getKeyboardNavigationLabel: (node: DirectoryNode) => node.project?.displayName || node.name },
        multipleSelectionSupport: false, indent: 16, renderIndentGuides: 'always',
        expandOnlyOnTwistieClick: true, horizontalScrolling: false, findWidgetEnabled: false,
        collapseByDefault: (node: DirectoryNode) => {
          const isRoot = latest.current.roots.some((root) => root.key === node.key);
          if (latest.current.expandRootsByDefault && isRoot) return false;
          return !(expanded[node.key] ?? (!node.project && isRoot));
        },
      });
    widget.current = tree;
    const pointer = tree.onPointer(({ element }) => {
      if (element?.project) latest.current.onDirectorySelect?.(element.project);
    });
    const resize = new ResizeObserver(() => tree.layout(container.clientHeight, container.clientWidth));
    resize.observe(container);
    const change = tree.onDidChangeCollapseState(({ node }) => {
      // This event exposes VS Code's internal async node rather than the renderer's wrapper.
      const data = node.element as DirectoryNode & { element?: DirectoryNode };
      const element = data.element || data;
      if (!element?.key) return;
      expanded[element.key] = !node.collapsed;
      // Reopening a folder must read changes made while its branch was hidden.
      if (node.collapsed) listings.delete(element.key);
      try { localStorage.setItem(FOLDER_STORAGE_KEY, JSON.stringify(expanded)); } catch { /* Navigation works without storage. */ }
      tree.rerender();
      publish();
    });
    const report = (reason: unknown) => { if (!disposed) setError(reason instanceof Error ? reason.message : String(reason)); };
    let updates = tree.setInput(input);
    let lastRevealed: string | null = null;
    let lastRevealedActiveFile: string | null = null;
    let lastRevealedDirectory: string | null = null;
    const scrollRowIntoView = (targetNorm: string) => {
      const tryScrollNow = (): boolean => {
        if (disposed || !host.current) return false;
        const rowsInDom = host.current.querySelectorAll<HTMLElement>('[data-directory-path]');
        for (const rowEl of rowsInDom) {
          const rowPath = rowEl.dataset.directoryPath;
          if (rowPath && canonicalFilePathKey(rowPath) === targetNorm) {
            rowEl.scrollIntoView?.({ block: 'nearest' });
            return true;
          }
        }
        for (const [rowContainer, rendered] of visibleRows.entries()) {
          if (canonicalFilePathKey(rendered.node.path) === targetNorm) {
            rowContainer.scrollIntoView?.({ block: 'nearest' });
            return true;
          }
        }
        return false;
      };
      const scheduleScroll = (retriesLeft: number) => {
        if (tryScrollNow() || retriesLeft <= 0 || disposed) return;
        window.setTimeout(() => scheduleScroll(retriesLeft - 1), 16);
      };
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(() => scheduleScroll(3));
      } else {
        scheduleScroll(2);
      }
    };
    const revealDirectoryInTree = async (targetPathRaw: string): Promise<boolean> => {
      const targetNorm = canonicalFilePathKey(targetPathRaw);
      if (!targetNorm) return false;
      const walkDirNode = async (parentTreeNode: TreeNode): Promise<boolean> => {
        for (const child of parentTreeNode.children) {
          if (disposed) return false;
          const el = child.element;
          if (!el || el.type === 'file') continue;
          const elNorm = canonicalFilePathKey(el.path);
          if (!elNorm) continue;
          if (elNorm === targetNorm) {
            if (child.collapsed) {
              await tree.expand(el);
              if (disposed) return false;
            }
            const revealFn = (tree as NativeTree & { reveal?: (node: DirectoryNode, relativeTop?: number) => void }).reveal;
            try { revealFn?.call(tree, el, 0.25); } catch { /* Reveal is best-effort for virtualized rows. */ }
            scrollRowIntoView(targetNorm);
            return true;
          }
          if (targetNorm.startsWith(elNorm === '/' ? '/' : `${elNorm}/`)) {
            if (child.collapsed) {
              await tree.expand(el);
              if (disposed) return false;
            }
            const refreshed = tree.getNode(el);
            return walkDirNode(refreshed);
          }
        }
        return false;
      };
      return walkDirNode(tree.getNode());
    };
    const revealActiveFileAncestors = async (targetPathRaw: string): Promise<boolean> => {
      const targetNorm = canonicalFilePathKey(targetPathRaw);
      if (!targetNorm) return false;
      const revealFn = (tree as NativeTree & { reveal?: (node: DirectoryNode, relativeTop?: number) => void }).reveal;
      const setFocusFn = (tree as NativeTree & { setFocus?: (nodes: DirectoryNode[]) => void }).setFocus;
      const walkTreeNode = async (parentTreeNode: TreeNode, allowRefresh: boolean): Promise<boolean> => {
        for (const child of parentTreeNode.children) {
          if (disposed) return false;
          const el = child.element;
          if (!el) continue;
          const elNorm = canonicalFilePathKey(el.path);
          if (!elNorm) continue;
          if (el.type === 'file') {
            if (elNorm === targetNorm) {
              try { revealFn?.call(tree, el, 0.5); } catch { /* Reveal is best-effort for virtualized rows. */ }
              try { setFocusFn?.call(tree, [el]); } catch { /* Focus is best-effort for virtualized rows. */ }
              scrollRowIntoView(targetNorm);
              return true;
            }
            continue;
          }
          if (targetNorm.startsWith(elNorm === '/' ? '/' : `${elNorm}/`)) {
            if (child.collapsed) {
              await tree.expand(el);
              if (disposed) return false;
            }
            let refreshed = tree.getNode(el);
            const found = await walkTreeNode(refreshed, allowRefresh);
            if (found) return true;
            if (allowRefresh) {
              listings.delete(el.key);
              await tree._updateChildren(el, false);
              if (disposed) return false;
              refreshed = tree.getNode(el);
              const foundAfterRefresh = await walkTreeNode(refreshed, false);
              if (foundAfterRefresh) return true;
            }
            try { revealFn?.call(tree, el, 0.35); } catch { /* Reveal parent as fallback. */ }
            return false;
          }
        }
        return false;
      };
      return walkTreeNode(tree.getNode(), true);
    };
    const update = async () => {
      if (disposed) return;
      await tree._updateChildren(input, true);
      if (disposed) return;
      const reveal = async (nodes: DirectoryNode[]) => {
        const selected = latest.current.selectedProject;
        const target = selected ? directoryKey((selected.fullPath || selected.path || '').replace(/\\/g, '/'), /^[a-z]:|^\\\\/i.test(selected.fullPath || selected.path || '')) : '';
        for (const node of nodes) {
          if ((latest.current.revealMatches && node.children.length) || isAncestorDirectory(node.key, target)) {
            await tree.expand(node);
            await reveal(node.children);
          }
        }
      };
      const keys = (nodes: DirectoryNode[]): string => nodes.map((node) => `${node.key}:${keys(node.children)}`).join('|');
      const revealKey = `${latest.current.selectedProject?.projectId || ''}:${latest.current.revealMatches ? keys(latest.current.roots) : ''}`;
      if (!latest.current.flatSingleRoot && revealKey !== lastRevealed) { lastRevealed = revealKey; await reveal(latest.current.roots); }
      const nextActiveFile = latest.current.activeFilePath?.trim() || null;
      const rootsSig = latest.current.roots.map((r) => r.key).join('|');
      const activeRevealKey = nextActiveFile
        ? `${latest.current.nodeId || 'local'}:${rootsSig}:${canonicalFilePathKey(nextActiveFile)}:${latest.current.activeFileRevealNonce}`
        : null;
      if (nextActiveFile && activeRevealKey !== lastRevealedActiveFile) {
        const revealed = await revealActiveFileAncestors(nextActiveFile);
        if (revealed || latest.current.roots.length > 0) {
          lastRevealedActiveFile = activeRevealKey;
        }
      }
      const nextRevealDir = latest.current.revealDirectoryPath?.trim() || null;
      const dirRevealKey = nextRevealDir
        ? `${latest.current.nodeId || 'local'}:${rootsSig}:${canonicalFilePathKey(nextRevealDir)}:${latest.current.revealDirectoryNonce}`
        : null;
      if (nextRevealDir && dirRevealKey !== lastRevealedDirectory) {
        const revealed = await revealDirectoryInTree(nextRevealDir);
        if (revealed || latest.current.roots.length > 0) {
          lastRevealedDirectory = dirRevealKey;
        }
      }
      tree.rerender();
      tree.layout(container.clientHeight, container.clientWidth);
    };
    refresh.current = (rereadDisk = false) => { if (rereadDisk) { listings.clear(); setError(null); } updates = updates.then(update).catch(report); };
    refresh.current();
    let checking = false;
    const dirtyPaths = new Set<string>();
    const checkDisk = (paths: string[]) => {
      if (disposed) return;
      paths.forEach((path) => dirtyPaths.add(path.replace(/\\/g, '/')));
      if (checking || !dirtyPaths.size) return;
      checking = true;
      updates = updates.then(async () => {
        if (disposed) return;
        const changedPaths = [...dirtyPaths];
        dirtyPaths.clear();
        let changed = false;
        let touchedOpenDirectory = false;
        for (const node of openDirectories()) {
          if (disposed) return;
          const nodeCanonical = canonicalFilePathKey(node.path);
          if (!changedPaths.some((path) => directoryKey(path, node.windows) === node.key || canonicalFilePathKey(path) === nodeCanonical)) continue;
          touchedOpenDirectory = true;
          try {
            const entries = await readDirectory(node);
            if (disposed) return;
            if (JSON.stringify(listings.get(node.key)) !== JSON.stringify(entries)) {
              listings.set(node.key, entries);
              changed = true;
            }
          } catch { /* Keep the last listing while a directory is temporarily unavailable. */ }
        }
        // Stable identities preserve expansion, selection and scroll; unchanged listings need no render.
        if (changed) await update();
        // Content edits inside open folders keep directory listings identical, so still refresh Git status.
        if (touchedOpenDirectory) latest.current.onFilesystemChange?.();
      }).catch(report).finally(() => { checking = false; if (!disposed && dirtyPaths.size) checkDisk([]); });
    };
    diskChanges.current = checkDisk;
    return () => {
      disposed = true;
      diskChanges.current = () => {};
      resize.disconnect();
      change.dispose();
      pointer.dispose();
      widget.current = null;
      refresh.current = () => {};
      tree.dispose();
    };
  }, []);

  useEffect(() => { refresh.current(); }, [roots, selectedProject?.projectId, revealMatches, activeFilePath, activeFileRevealNonce, revealDirectoryPath, revealDirectoryNonce]);
  useEffect(() => { if (directoryRefreshVersion) refresh.current(true); }, [directoryRefreshVersion]);
  useEffect(() => {
    if (!collapseAllNonce || !widget.current) return;
    const collapseDescendants = (treeNode: TreeNode, isTopRoot: boolean) => {
      for (const child of treeNode.children) {
        if (child.element.type === 'file') continue;
        collapseDescendants(child, false);
        if (!isTopRoot && !child.collapsed) {
          widget.current?.collapse(child.element);
        }
      }
    };
    collapseDescendants(widget.current.getNode(), true);
  }, [collapseAllNonce]);

  const toggle = (node: DirectoryNode) => {
    const tree = widget.current;
    if (!tree) return;
    if (tree.getNode(node).collapsed) void tree.expand(node);
    else tree.collapse(node);
  };
  const ownerOf = (path: string) => {
    const targetKey = canonicalFilePathKey(path);
    return [...projects, ...(selectedProject ? [selectedProject] : [])]
      .filter((project) => {
        const projectKey = canonicalFilePathKey(project.fullPath || project.path || '');
        return Boolean(projectKey) && (targetKey === projectKey || targetKey.startsWith(`${projectKey}/`));
      })
      .sort((a, b) => (b.fullPath || b.path || '').length - (a.fullPath || a.path || '').length)[0] || null;
  };
  const dropDestination = (target: EventTarget) => {
    const element = (target as HTMLElement).closest('.monaco-list-row')?.querySelector<HTMLElement>('[data-tree-key]');
    const node = rows.find((row) => row.node.key === element?.dataset.treeKey)?.node;
    const path = node ? node.type === 'file' ? node.path.replace(/[\\/][^\\/]+$/, '') : node.path : selectedProject?.fullPath || selectedProject?.path;
    return path ? { path, project: ownerOf(path) } : null;
  };
  return <div className="flex h-full min-h-0 flex-col"
    onDragOverCapture={(event) => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); event.stopPropagation();
      const destination = dropDestination(event.target);
      const allowed = destination?.project && !upload.operationLoading;
      event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
      setDragTarget(allowed ? destination.path : null);
    }}
    onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragTarget(null); }}
    onDropCapture={(event) => {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); event.stopPropagation(); setDragTarget(null);
      const destination = dropDestination(event.target);
      if (!destination?.project || upload.operationLoading) return;
      setError(null);
      void upload.handleDrop(event, destination.path, destination.project);
    }}
    onContextMenuCapture={(event) => {
    event.preventDefault(); event.stopPropagation();
    const element = (event.target as HTMLElement).closest('.monaco-list-row')?.querySelector<HTMLElement>('[data-tree-key]');
    const node = rows.find((row) => row.node.key === element?.dataset.treeKey)?.node || widget.current?.getFocus()[0] || roots[0];
    if (!node) return;
    const path = node.windows ? node.path.replace(/\//g, '\\') : node.path;
    const owner = ownerOf(path);
    setFileMenu({ item: { path, name: node.name, type: node.type === 'file' ? 'file' : 'directory' }, project: owner, isProjectRoot: Boolean(node.project), x: event.clientX, y: event.clientY, key: event.timeStamp });
  }}>
    {error && <div role="alert" className="shrink-0 px-2 py-1 text-xs text-muted-foreground">{error}</div>}
    <FileTreeUploadProgress upload={upload.uploadProgress} />
    <div ref={host} className="vscode-directory-tree min-h-0 flex-1" aria-label={t('projects.folderTree', { defaultValue: 'Project folders' })}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' || (event.target as HTMLElement).closest('button,input')) return;
        const node = widget.current?.getFocus()[0];
        if (!node) return;
        event.preventDefault();
        if (node.type === 'file') onOpenFile?.(node.windows ? node.path.replace(/\//g, '\\') : node.path);
        else toggle(node);
      }} />
    {rows.map(({ container, node, collapsed }) => {
      const displayPath = node.windows ? node.path.replace(/\//g, '\\') : node.path;
      const git = gitDecoration(displayPath, node.type !== 'file');
      const isActiveFile = Boolean(
        node.type === 'file'
        && activeFilePath
        && canonicalFilePathKey(displayPath) === canonicalFilePathKey(activeFilePath),
      );
      const isRevealedDirectory = Boolean(
        node.type !== 'file'
        && revealDirectoryPath
        && canonicalFilePathKey(displayPath) === canonicalFilePathKey(revealDirectoryPath),
      );
      return createPortal(<div data-tree-key={node.key} data-directory-path={displayPath} data-node-type={node.type === 'file' ? 'file' : 'directory'} data-active-file={isActiveFile ? 'true' : undefined} data-revealed-directory={isRevealedDirectory ? 'true' : undefined} data-git-status={git?.status} data-drop-target={dragTarget === displayPath || dragTarget === node.path ? true : undefined} className="h-full min-w-0">
        {/* oxlint-disable-next-line react/refs -- The renderer receives a click handler; it never reads the widget while rendering. */}
        {node.project ? renderProject(node.project, () => toggle(node), !collapsed, git) :
          <button type="button" title={displayPath} className={`flex h-full w-full min-w-0 items-center gap-1 rounded-[3px] px-1 text-left text-[13px] transition-colors ${isActiveFile ? 'bg-[color-mix(in_srgb,var(--gba-blue)_20%,transparent)] font-medium text-foreground' : isRevealedDirectory ? 'bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] font-medium text-foreground' : ''}`} onClick={() => node.type === 'file' ? onOpenFile?.(displayPath) : toggle(node)}>
            {node.type === 'file' && <SidebarFileIcon name={node.name} />}
            <span className="min-w-0 flex-1 truncate">{node.name}</span>
            {git && (
              <span
                title={GIT_STATUS_LABELS[git.status]}
                className="mr-1 shrink-0 font-mono text-[10px] font-semibold"
              >
                {git.folder ? '●' : git.status}
              </span>
            )}
          </button>}
      </div>, container, node.key);
    })}
    {fileMenu && <WorkspaceFileMenu key={fileMenu.key} target={fileMenu} nodeId={nodeId} uploadRootPath={uploadRootPath} onClose={closeFileMenu}
      clipboard={fileClipboard} onCopyFile={setFileClipboard}
      onRefresh={() => { refresh.current(true); setFilesystemVersion((version) => version + 1); onFilesystemChange?.(); }}
      onOpenFile={onOpenFile} onOpenSessions={onOpenSessions} onRenameProject={onRenameProject} onRemoveProject={onRemoveProject}
      onLocateInTree={onLocateInTree}
      onCollapseAll={() => { for (const node of widget.current?.getNode().children || []) widget.current?.collapse(node.element); }} />}
  </div>;
}
