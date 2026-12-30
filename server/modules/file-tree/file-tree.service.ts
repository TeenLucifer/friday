import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';

import ignore from 'ignore';

import {
  FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
  verifyFileGrant,
} from '@/modules/assets/index.js';
import {
  SENSITIVE_BROWSE_HIDDEN_NAMES,
  isSensitiveFridayOrSystemPath,
  listAllowedWorkspaceDocRoots,
  type WorkbenchLayout,
} from '@/shared/cli-paths.js';
import {
  listFridayAssetDirectories,
  resolveAgyDataDir,
  resolveFridayDataDir,
} from '@/shared/data-dir.js';
import { expandHomePath, hasParentTraversalSegment } from '@/shared/fs-utils.js';
import type {
  FileTreeDirectoryEntry,
  FileTreeNode,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeUploadedFile,
} from '@/shared/types.js';
import {
  AppError,
  FORBIDDEN_WORKSPACE_PATHS,
  normalizeProjectPath,
} from '@/shared/utils.js';

const HARD_EXCLUDED_DIRECTORY_NAMES = new Set([
  'node_modules', '.git', '.svn', '.hg',
]);

const IGNORED_DIRECTORY_NAMES = new Set([
  ...HARD_EXCLUDED_DIRECTORY_NAMES,
  'dist', 'build', '.next', '.nuxt', '.cache', '.parcel-cache',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', 'venv', '.venv',
  'target', 'vendor',
  '.gradle', '.idea', 'coverage', '.nyc_output',
]);

const COMMON_WORKSPACE_DIRECTORY_NAMES = [
  'Desktop',
  'Documents',
  'Projects',
  'Development',
  'Dev',
  'Code',
  'workspace',
];

// File Tree consumes this guard when recursively listing a project so a very
// broad workspace (for example, a user's home directory) cannot exhaust the
// server heap before the browser has a chance to switch to a narrower project.
const MAXIMUM_FILE_TREE_ENTRIES = 10_000;

export type FileTreeRevealCommand = {
  command: string;
  args: string[];
  platform: NodeJS.Platform;
  targetPath: string;
  type: 'file' | 'directory';
};

export type FileTreeRevealExecutor = (cmd: FileTreeRevealCommand) => Promise<void> | void;

export type FileTreeServiceExtendedDependencies = FileTreeServiceDependencies & {
  listProjectRoots?: () => string[];
  /** Dynamically resolved active project folder roots (refreshed live from mounted tasks). */
  listDynamicAllowedRoots?: () => readonly string[];
  /** Active workbench layout resolver (fresh `~/.friday/{tasks,agents}` vs legacy workbench). */
  getWorkbenchLayout?: () => Pick<
    WorkbenchLayout,
    'workbenchRoot' | 'tasksRoot' | 'agentsRoot' | 'fridayDataDir' | 'isLegacyWorkbench'
  >;
  /** Override home directory for isolated unit tests. */
  homeDir?: string;
  revealPlatform?: NodeJS.Platform;
  revealExecutor?: FileTreeRevealExecutor;
};

export type FileTreeReadOptions = {
  grantId?: string | null;
};

export type FileTreeExtendedServices = Omit<FileTreeServices, 'readTextFile' | 'openFile'> & {
  readTextFile(
    projectId: string,
    filePath: string,
    options?: FileTreeReadOptions,
  ): ReturnType<FileTreeServices['readTextFile']>;
  openFile(
    projectId: string,
    filePath: string,
    options?: FileTreeReadOptions,
  ): ReturnType<FileTreeServices['openFile']>;
  revealInFileManager(input: {
    path: string;
    type: 'file' | 'directory';
    projectId?: string | null;
  }): Promise<{ success: true; path: string; type: 'file' | 'directory'; command: string }>;
  openHtmlPreview(
    projectId: string,
    filePath: string,
    options?: FileTreeReadOptions,
  ): Promise<{
    contentType: 'text/html; charset=utf-8';
    stream: Readable;
  }>;
};

const HTML_PREVIEW_EXTENSION_REGEX = /\.html?$/i;

export function buildRevealInFileManagerCommand(
  targetPath: string,
  type: 'file' | 'directory',
  platform: NodeJS.Platform = process.platform,
): FileTreeRevealCommand {
  if (platform === 'darwin') {
    return {
      command: 'open',
      args: type === 'file' ? ['-R', targetPath] : [targetPath],
      platform,
      targetPath,
      type,
    };
  }
  if (platform === 'win32') {
    const winTarget = targetPath.replace(/\//g, '\\');
    return {
      command: 'explorer',
      args: type === 'file' ? [`/select,${winTarget}`] : [winTarget],
      platform,
      targetPath: winTarget,
      type,
    };
  }
  const posixTarget = type === 'file' ? path.posix.dirname(targetPath) : targetPath;
  return {
    command: 'xdg-open',
    args: [posixTarget],
    platform,
    targetPath,
    type,
  };
}

async function defaultRevealExecutor(cmd: FileTreeRevealCommand): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let child;
    try {
      child = spawn(cmd.command, cmd.args, {
        stdio: 'ignore',
        detached: true,
        shell: false,
      });
    } catch (error) {
      reject(error);
      return;
    }
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

type FileTreeEntryFilter = (entryPath: string, isDirectory: boolean) => boolean;

function includeEntryByHardExclusions(entryPath: string, isDirectory: boolean): boolean {
  return !isDirectory || !HARD_EXCLUDED_DIRECTORY_NAMES.has(path.basename(entryPath));
}

function includeEntryByFallbackDirectoryNames(entryPath: string, isDirectory: boolean): boolean {
  return includeEntryByHardExclusions(entryPath, isDirectory)
    && (!isDirectory || !IGNORED_DIRECTORY_NAMES.has(path.basename(entryPath)));
}

function createFileTreeError(message: string, statusCode: number, code: string): AppError {
  return new AppError(message, { statusCode, code });
}

function readErrorCode(error: unknown): string | null {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String(error.code)
    : null;
}

function readErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function permissionBitsToRwx(permissionBits: number): string {
  const read = permissionBits & 4 ? 'r' : '-';
  const write = permissionBits & 2 ? 'w' : '-';
  const execute = permissionBits & 1 ? 'x' : '-';
  return read + write + execute;
}

function validateFilename(name: string): void {
  if (!name.trim()) {
    throw createFileTreeError('Filename cannot be empty', 400, 'INVALID_FILENAME');
  }

  if (/[<>:"/\\|?*\x00-\x1f]/.test(name)) {
    throw createFileTreeError('Filename contains invalid characters', 400, 'INVALID_FILENAME');
  }

  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(name)) {
    throw createFileTreeError('Filename is a reserved name', 400, 'INVALID_FILENAME');
  }

  if (/^\.+$/.test(name)) {
    throw createFileTreeError('Filename cannot be only dots', 400, 'INVALID_FILENAME');
  }

  if (/[ .]$/.test(name)) {
    throw createFileTreeError('Filename cannot end with a space or period', 400, 'INVALID_FILENAME');
  }
}

function validateRelativeFileSegments(relativePath: string): void {
  const normalized = relativePath.replace(/^\.[\\/]/, '');
  const segments = normalized.split(/[\\/]+/).filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    throw createFileTreeError('Filename cannot be empty', 400, 'INVALID_FILENAME');
  }
  for (const segment of segments) {
    validateFilename(segment);
  }
}

export function isPathInsideRoot(
  rootPath: string,
  targetPath: string,
  options?: { allowEqual?: boolean; platform?: NodeJS.Platform },
): boolean {
  const allowEqual = options?.allowEqual ?? false;
  const isWin32 = (options?.platform ?? process.platform) === 'win32';
  const pathImpl = isWin32 ? path.win32 : path.posix;

  const resolvedRoot = pathImpl.resolve(rootPath);
  const resolvedTarget = pathImpl.isAbsolute(targetPath)
    ? pathImpl.resolve(targetPath)
    : pathImpl.resolve(resolvedRoot, targetPath);

  const comparableRoot = isWin32 ? resolvedRoot.toLowerCase() : resolvedRoot;
  const comparableTarget = isWin32 ? resolvedTarget.toLowerCase() : resolvedTarget;

  const relative = pathImpl.relative(comparableRoot, comparableTarget);
  if (relative === '') {
    return allowEqual;
  }
  if (relative === '..' || relative.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(relative)) {
    return false;
  }
  return true;
}

export function resolvePathInsideProject(
  projectRoot: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolvedPath = pathImpl.isAbsolute(targetPath)
    ? pathImpl.resolve(targetPath)
    : pathImpl.resolve(projectRoot, targetPath);

  if (!isPathInsideRoot(projectRoot, resolvedPath, { allowEqual: false, platform })) {
    throw createFileTreeError('Path must be under project root', 403, 'PATH_OUTSIDE_PROJECT');
  }

  return resolvedPath;
}

function expandWorkspacePath(workspaceRoot: string, inputPath: string): string {
  if (inputPath === '~') {
    return workspaceRoot;
  }
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return path.join(workspaceRoot, inputPath.slice(2));
  }
  return inputPath;
}

function isSensitiveReadPath(
  candidatePath: string,
  safeAssetRoots: readonly string[],
  options?: { homeDir?: string; fridayDataDir?: string },
): boolean {
  const normalizedCandidate = normalizeProjectPath(path.resolve(candidatePath));
  if (!normalizedCandidate) {
    return true;
  }
  return isSensitiveFridayOrSystemPath(normalizedCandidate, {
    homeDir: options?.homeDir,
    fridayDataDir: options?.fridayDataDir,
    safeAssetRoots,
    allowFridayDocs: true,
    allowAssets: true,
  });
}

function createConcurrencyLimiter(maximumConcurrency: number) {
  let activeOperations = 0;
  const pendingOperations: Array<() => void> = [];

  async function acquire(): Promise<void> {
    if (activeOperations < maximumConcurrency) {
      activeOperations += 1;
      return;
    }

    await new Promise<void>((resolve) => {
      pendingOperations.push(resolve);
    });
  }

  function release(): void {
    const nextOperation = pendingOperations.shift();
    if (nextOperation) {
      nextOperation();
      return;
    }

    activeOperations = Math.max(0, activeOperations - 1);
  }

  return { acquire, release };
}

function mapFileSystemError(
  error: unknown,
  messages: Partial<Record<string, { message: string; statusCode: number }>>,
): never {
  const errorCode = readErrorCode(error);
  const mappedError = errorCode ? messages[errorCode] : undefined;
  if (mappedError) {
    throw createFileTreeError(mappedError.message, mappedError.statusCode, errorCode ?? 'FILE_TREE_ERROR');
  }

  throw error;
}

function createGitignoreEntryFilter(
  projectRoot: string,
  gitignoreContent: string,
): FileTreeEntryFilter {
  const gitignore = ignore().add(gitignoreContent);

  return (entryPath, isDirectory) => {
    if (!includeEntryByHardExclusions(entryPath, isDirectory)) return false;

    const relativePath = path.relative(projectRoot, entryPath).split(path.sep).join('/');
    const matchPath = isDirectory ? `${relativePath}/` : relativePath;
    return !gitignore.ignores(matchPath);
  };
}

/**
 * Creates File Tree workflows for the module composition root and route tests.
 * Every filesystem, project, workspace, environment, and logging dependency is
 * required explicitly so this service has no machine-wide production defaults.
 */
export function createFileTreeService(
  dependencies: FileTreeServiceExtendedDependencies,
): FileTreeExtendedServices {
  const fileSystem = dependencies.fileSystem;
  const concurrencyLimit = Number.isFinite(dependencies.fileSystemConcurrency)
    && dependencies.fileSystemConcurrency > 0
    ? Math.floor(dependencies.fileSystemConcurrency)
    : 1;
  const { acquire, release } = createConcurrencyLimiter(concurrencyLimit);

  const resolvedHomeDir = path.resolve(dependencies.homeDir ?? os.homedir());

  function resolveSecurityContext() {
    const layout = dependencies.getWorkbenchLayout?.();
    const fridayDataDir = path.resolve(
      layout?.fridayDataDir ?? resolveFridayDataDir({ homeDir: resolvedHomeDir }),
    );
    return {
      layout,
      homeDir: resolvedHomeDir,
      fridayDataDir,
    };
  }

  function getSafeWorkspaceAllowedRoots(): string[] {
    const { layout, fridayDataDir } = resolveSecurityContext();
    if (layout) {
      return listAllowedWorkspaceDocRoots(layout);
    }
    const configuredRoot = path.resolve(dependencies.workspace.rootPath);
    if (
      normalizeProjectPath(configuredRoot).toLowerCase()
      === normalizeProjectPath(fridayDataDir).toLowerCase()
    ) {
      return [path.join(fridayDataDir, 'tasks'), path.join(fridayDataDir, 'agents')];
    }
    return [configuredRoot];
  }

  function getDynamicMountedRoots(): string[] {
    try {
      return Array.from(dependencies.listDynamicAllowedRoots?.() ?? []);
    } catch {
      return [];
    }
  }

  async function resolveProjectRoot(
    projectId: string,
    options?: { forRead?: boolean },
  ): Promise<string> {
    const projectRoot = await dependencies.projects.getProjectPathById(projectId);
    if (!projectRoot) {
      throw createFileTreeError('Project not found', 404, 'PROJECT_NOT_FOUND');
    }
    const deniedCode = options?.forRead ? FILE_OUTSIDE_ALLOWED_ROOTS_CODE : 'PATH_OUTSIDE_PROJECT';
    const { layout, homeDir, fridayDataDir } = resolveSecurityContext();
    const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories({ homeDir }));
    const canonicalProjectRoot = await resolveCanonicalReadPath(projectRoot);
    if (
      isSensitiveReadPath(projectRoot, safeAssetRoots, { homeDir, fridayDataDir })
      || isSensitiveReadPath(canonicalProjectRoot, safeAssetRoots, { homeDir, fridayDataDir })
    ) {
      throw createFileTreeError('Access to sensitive project path is forbidden', 403, deniedCode);
    }
    // In fresh `~/.friday` mode, a stale `projectId` left in SQLite after unmounting or archiving
    // a folder must no longer grant read/write/tree/reveal access once removed from dynamic roots.
    if (layout && !layout.isLegacyWorkbench) {
      const allowedProjectRoots = await expandCanonicalRoots([
        ...getSafeWorkspaceAllowedRoots(),
        ...getDynamicMountedRoots(),
        ...safeAssetRoots,
        path.join(resolveAgyDataDir({ homeDir }), 'brain'),
      ]);
      const isAllowedProjectRoot = allowedProjectRoots.some((root) =>
        isPathInsideRoot(root, canonicalProjectRoot, { allowEqual: true }),
      );
      if (!isAllowedProjectRoot) {
        throw createFileTreeError(
          'Project root is not mounted or outside allowed workspace directories',
          403,
          deniedCode,
        );
      }
    }
    return projectRoot;
  }

  /**
   * Enforces canonical (`realpath`) containment and sensitive-path isolation for every mutating
   * file-tree operation so symlinks planted inside `tasks/` or mounted folders cannot escape to
   * `~/.friday/auth.db` or external directories.
   */
  async function assertSafeProjectMutationTarget(
    projectRoot: string,
    resolvedTargetPath: string,
    options?: { allowEqual?: boolean; allowDirectSymlink?: boolean },
  ): Promise<void> {
    const { homeDir, fridayDataDir } = resolveSecurityContext();
    const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories());
    const canonicalProjectRoot = await resolveCanonicalReadPath(projectRoot);

    const isExactProjectRoot = path.resolve(resolvedTargetPath) === path.resolve(projectRoot);
    if (!options?.allowEqual || !isExactProjectRoot) {
      const canonicalParent = await resolveCanonicalReadPath(path.dirname(resolvedTargetPath));
      if (
        isSensitiveReadPath(canonicalParent, safeAssetRoots, { homeDir, fridayDataDir })
        || !isPathInsideRoot(canonicalProjectRoot, canonicalParent, { allowEqual: true })
      ) {
        throw createFileTreeError('Path is outside allowed project directory', 403, 'PATH_OUTSIDE_PROJECT');
      }
    }

    if (options?.allowDirectSymlink) {
      try {
        const linkStats = await fileSystem.lstat(resolvedTargetPath);
        if (linkStats.isSymbolicLink()) {
          return;
        }
      } catch {
        // Missing target or minimal fake-FS without lstat falls through to canonical validation.
      }
    }

    const canonicalTarget = await resolveCanonicalReadPath(resolvedTargetPath);
    if (
      isSensitiveReadPath(resolvedTargetPath, safeAssetRoots, { homeDir, fridayDataDir })
      || isSensitiveReadPath(canonicalTarget, safeAssetRoots, { homeDir, fridayDataDir })
      || !isPathInsideRoot(canonicalProjectRoot, canonicalTarget, { allowEqual: options?.allowEqual ?? false })
    ) {
      throw createFileTreeError('Path is outside allowed project directory', 403, 'PATH_OUTSIDE_PROJECT');
    }
  }

  /**
   * Streams one directory and keeps only the entries the tree will show.
   *
   * Entries are filtered and charged against the shared budget one at a time,
   * so a pathologically large directory stops the walk at the cap instead of
   * being read into memory in full first.
   */
  async function collectVisibleEntries(
    directoryPath: string,
    includeEntry: FileTreeEntryFilter,
    remainingEntries: { value: number },
  ): Promise<FileTreeDirectoryEntry[]> {
    const visibleEntries: FileTreeDirectoryEntry[] = [];

    await acquire();
    try {
      for await (const entry of fileSystem.openDirectory(directoryPath)) {
        const isDirectory = entry.isDirectory();
        if (!includeEntry(path.join(directoryPath, entry.name), isDirectory)) {
          continue;
        }

        // Charged after visibility filtering so ignored entries never consume
        // the budget. Every recursive branch shares one counter, so the cap
        // applies to the whole tree rather than per directory.
        if (remainingEntries.value <= 0) {
          throw createFileTreeError(
            `Project file tree exceeds the ${MAXIMUM_FILE_TREE_ENTRIES.toLocaleString()} entry limit. Choose a narrower project directory or add ignore rules.`,
            413,
            'FILE_TREE_TOO_LARGE',
          );
        }
        remainingEntries.value -= 1;
        visibleEntries.push(entry);
      }
    } catch (error) {
      // The entry cap is a caller-visible outcome, not an unreadable directory.
      if (error instanceof AppError) {
        throw error;
      }
      const errorCode = readErrorCode(error);
      if (errorCode !== 'EACCES' && errorCode !== 'EPERM') {
        dependencies.logger.error(`Error reading directory "${directoryPath}"`, error);
      }
      return [];
    } finally {
      release();
    }

    return visibleEntries;
  }

  async function buildFileTree(
    directoryPath: string,
    maximumDepth: number,
    currentDepth = 0,
    includeEntry: FileTreeEntryFilter = includeEntryByFallbackDirectoryNames,
    remainingEntries = { value: MAXIMUM_FILE_TREE_ENTRIES },
  ): Promise<FileTreeNode[]> {
    const visibleEntries = await collectVisibleEntries(directoryPath, includeEntry, remainingEntries);

    const items = await Promise.all(visibleEntries.map(async (entry): Promise<FileTreeNode> => {
      const itemPath = path.join(directoryPath, entry.name);
      const item: FileTreeNode = {
        name: entry.name,
        path: itemPath,
        type: entry.isDirectory() ? 'directory' : 'file',
        size: 0,
        modified: null,
        permissions: '000',
        permissionsRwx: '---------',
      };

      try {
        await acquire();
        try {
          const stats = await fileSystem.lstat(itemPath);
          const ownerPermissions = (stats.mode >> 6) & 7;
          const groupPermissions = (stats.mode >> 3) & 7;
          const otherPermissions = stats.mode & 7;

          item.size = stats.size;
          item.modified = stats.mtime.toISOString();
          item.permissions = `${ownerPermissions}${groupPermissions}${otherPermissions}`;
          item.permissionsRwx = permissionBitsToRwx(ownerPermissions)
            + permissionBitsToRwx(groupPermissions)
            + permissionBitsToRwx(otherPermissions);
          if (stats.isSymbolicLink()) {
            item.isSymlink = true;
          }
        } finally {
          release();
        }
      } catch {
        // Metadata failures should not hide an otherwise readable tree entry.
      }

      // Skip recursing into pseudo-filesystems and other system-critical
      // directories (e.g. /proc, /sys) — they're never valid project roots,
      // and /proc in particular can contain thousands of virtual entries
      // that make traversal from a broad root (e.g. "/") pathologically slow.
      const isForbiddenSystemDir = FORBIDDEN_WORKSPACE_PATHS.includes(normalizeProjectPath(itemPath));

      if (entry.isDirectory() && currentDepth < maximumDepth && !isForbiddenSystemDir) {
        item.children = await buildFileTree(
          itemPath,
          maximumDepth,
          currentDepth + 1,
          includeEntry,
          remainingEntries,
        );
      }

      return item;
    }));

    return items.sort((left, right) => {
      if (left.type !== right.type) {
        return left.type === 'directory' ? -1 : 1;
      }
      return left.name.localeCompare(right.name);
    });
  }

  /**
   * Resolves a directory the browser may list.
   *
   * Authenticated workbench users may browse any valid directory on the host
   * machine (including `~` / `~/` expansion and symlinks). Write operations
   * such as `createWorkspaceFolder`, `saveTextFile`, `createEntry`,
   * `renameEntry`, `deleteEntry`, and `storeUploadedFiles` keep enforcing the
   * workspace/project boundary separately.
   */
  async function resolveBrowsablePath(targetPath: string): Promise<string> {
    if (targetPath.includes('\0')) {
      throw createFileTreeError('Invalid directory path', 400, 'INVALID_DIRECTORY_PATH');
    }

    const expandedPath = expandHomePath(targetPath);
    const absolutePath = path.resolve(expandedPath);
    try {
      return await fileSystem.realpath(absolutePath);
    } catch {
      // Fall back to the normalized absolute path so browseWorkspace maps
      // ENOENT/ENOTDIR to 404, non-directory to 400, and EACCES/EPERM to 403.
      return absolutePath;
    }
  }

  async function resolveCanonicalReadPath(candidatePath: string): Promise<string> {
    const resolved = path.resolve(candidatePath);
    try {
      return await fileSystem.realpath(resolved);
    } catch (error) {
      const errorCode = readErrorCode(error);
      if (errorCode === 'EACCES' || errorCode === 'EPERM' || errorCode === 'ELOOP') {
        throw createFileTreeError('Permission denied', 403, errorCode);
      }
      if (errorCode !== 'ENOENT' && errorCode !== 'ENOTDIR') {
        // Fake test filesystems without POSIX errno codes fall back to the lexical
        // path, which is still checked against allowed roots and sensitive blocks.
        return resolved;
      }

      // Walk up to the nearest existing ancestor so symlinks in parent segments
      // are resolved before containment checks, while legitimate missing files
      // inside an allowed root still reach ENOENT -> 404.
      const tailSegments: string[] = [];
      let current = resolved;
      while (true) {
        const parent = path.dirname(current);
        if (parent === current) {
          return resolved;
        }
        tailSegments.unshift(path.basename(current));
        current = parent;
        try {
          const canonicalParent = await fileSystem.realpath(current);
          return path.join(canonicalParent, ...tailSegments);
        } catch (ancestorError) {
          const ancestorCode = readErrorCode(ancestorError);
          if (ancestorCode === 'EACCES' || ancestorCode === 'EPERM' || ancestorCode === 'ELOOP') {
            throw createFileTreeError('Permission denied', 403, ancestorCode);
          }
          if (ancestorCode !== 'ENOENT' && ancestorCode !== 'ENOTDIR') {
            return resolved;
          }
        }
      }
    }
  }

  async function expandCanonicalRoots(rawRoots: readonly string[]): Promise<string[]> {
    const expanded = new Set<string>();
    for (const rawRoot of rawRoots) {
      const trimmed = rawRoot.trim();
      if (!trimmed) continue;
      const resolved = path.resolve(trimmed);
      expanded.add(resolved);
      try {
        expanded.add(await fileSystem.realpath(resolved));
      } catch {
        // Missing or unresolvable optional roots keep only their lexical root.
      }
    }
    return Array.from(expanded);
  }

  /**
   * Resolves a path the viewer is allowed to read.
   *
   * Enforces strict read-boundary hardening (B35):
   * - Rejects null bytes (400) and `..` path traversal segments (403);
   * - Resolves symlinks via `realpath` before checking containment;
   * - Hard-blocks sensitive system/credential directories and FRIDAY internal
   *   data files (`~/.ssh`, `/etc`, `~/.friday` / `~/.cloudcli` DB/token/nodes);
   * - Allows reads only under safe allowlisted roots (`projectRoot`,
   *   `workspace.rootPath`, asset/artifact directories, and read-only temp/transcript roots).
   */
  async function resolveReadablePath(
    projectRoot: string,
    targetPath: string,
    options?: FileTreeReadOptions,
  ): Promise<string> {
    if (targetPath.includes('\0')) {
      throw createFileTreeError('Invalid file path', 400, 'INVALID_FILE_PATH');
    }

    if (hasParentTraversalSegment(targetPath)) {
      throw createFileTreeError('Path traversal is not allowed', 403, FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
    }

    const { homeDir, fridayDataDir } = resolveSecurityContext();
    const expandedPath = expandHomePath(targetPath, homeDir);
    let lexicalPath: string;
    if (path.isAbsolute(expandedPath)) {
      lexicalPath = path.resolve(expandedPath);
    } else {
      try {
        lexicalPath = resolvePathInsideProject(projectRoot, expandedPath);
      } catch (error) {
        if (error instanceof AppError && error.statusCode === 403) {
          throw createFileTreeError('Path must be under project root', 403, FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
        }
        throw error;
      }
    }

    const canonicalPath = await resolveCanonicalReadPath(lexicalPath);
    const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories({ homeDir }));

    if (
      isSensitiveReadPath(lexicalPath, safeAssetRoots, { homeDir, fridayDataDir })
      || isSensitiveReadPath(canonicalPath, safeAssetRoots, { homeDir, fridayDataDir })
    ) {
      throw createFileTreeError('Access to sensitive path is forbidden', 403, FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
    }

    const allowedReadRoots = await expandCanonicalRoots([
      projectRoot,
      ...getSafeWorkspaceAllowedRoots(),
      ...getDynamicMountedRoots(),
      ...safeAssetRoots,
      path.join(resolveAgyDataDir({ homeDir }), 'brain'),
    ]);

    if (allowedReadRoots.some((root) => isPathInsideRoot(root, canonicalPath, { allowEqual: true }))) {
      return canonicalPath;
    }

    const readOnlyResolved = await dependencies.workspace.resolveReadOnlyRootPath(canonicalPath);
    if (readOnlyResolved && !isSensitiveReadPath(readOnlyResolved, safeAssetRoots, { homeDir, fridayDataDir })) {
      return readOnlyResolved;
    }

    const grantId = options?.grantId?.trim();
    if (grantId) {
      const verified = verifyFileGrant(grantId, canonicalPath, { homeDir, fridayDataDir });
      if (
        verified.ok
        && !isSensitiveReadPath(verified.realPath, safeAssetRoots, { homeDir, fridayDataDir })
      ) {
        return verified.realPath;
      }
    }

    throw createFileTreeError('Path is outside allowed readable directories', 403, FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
  }

  async function cleanupTemporaryFiles(files: FileTreeUploadedFile[]): Promise<void> {
    await Promise.all(files.map(async (file) => {
      try {
        await fileSystem.unlink(file.temporaryPath);
      } catch {
        // A successfully moved file no longer has a temporary source to clean.
      }
    }));
  }

  return {
    async browseWorkspace(inputPath, includeFiles = false) {
      const { layout, homeDir, fridayDataDir } = resolveSecurityContext();
      const defaultBrowseRoot = layout
        ? (layout.isLegacyWorkbench ? layout.workbenchRoot : homeDir)
        : (
            normalizeProjectPath(path.resolve(dependencies.workspace.rootPath)).toLowerCase()
            === normalizeProjectPath(fridayDataDir).toLowerCase()
              ? homeDir
              : dependencies.workspace.rootPath
          );
      const requestedPath = inputPath && inputPath.trim()
        ? inputPath
        : defaultBrowseRoot;
      const expandedRequestedPath = expandHomePath(requestedPath, homeDir);
      const lexicalRequestedPath = path.resolve(expandedRequestedPath);
      const resolvedPath = await resolveBrowsablePath(expandedRequestedPath);
      const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories());

      if (
        isSensitiveReadPath(lexicalRequestedPath, safeAssetRoots, { homeDir, fridayDataDir })
        || isSensitiveReadPath(resolvedPath, safeAssetRoots, { homeDir, fridayDataDir })
      ) {
        throw createFileTreeError('Access to sensitive directory is forbidden', 403, 'PATH_OUTSIDE_PROJECT');
      }

      try {
        await fileSystem.access(resolvedPath);
        const stats = await fileSystem.stat(resolvedPath);
        if (!stats.isDirectory()) {
          throw createFileTreeError('Path is not a directory', 400, 'NOT_A_DIRECTORY');
        }
      } catch (error) {
        if (error instanceof AppError) throw error;
        const errorCode = readErrorCode(error);
        if (errorCode === 'EACCES' || errorCode === 'EPERM') {
          throw createFileTreeError('Permission denied', 403, errorCode);
        }
        throw createFileTreeError('Directory not accessible', 404, 'DIRECTORY_NOT_ACCESSIBLE');
      }

      // Browsing consumes immediate entries only; descendants load on expansion.
      const fileTree = await buildFileTree(resolvedPath, 0);
      const directories = (await Promise.all(fileTree
        .filter((item) => {
          if (item.type !== 'directory' && !includeFiles) return false;
          if (SENSITIVE_BROWSE_HIDDEN_NAMES.has(item.name.toLowerCase())) return false;
          if (isSensitiveReadPath(item.path, safeAssetRoots, { homeDir, fridayDataDir })) return false;
          return true;
        })
        .map(async (item) => {
          let isGitRepository = false;
          if (includeFiles && item.type === 'directory') {
            await acquire();
            try {
              const marker = await fileSystem.stat(path.join(item.path, '.git'));
              // Worktrees use a regular .git file instead of a directory (POSIX file-type bits).
              isGitRepository = marker.isDirectory() || (marker.mode & 0o170000) === 0o100000;
            } catch { /* Most directories are not repository roots. */ }
            finally { release(); }
          }
          return {
            path: item.path,
            name: item.name,
            type: item.type,
            ...(isGitRepository ? { isGitRepository: true as const } : {}),
            ...(item.modified ? { modified: item.modified } : {}),
          };
        })))
        .sort((left, right) => {
          if (left.type !== right.type) return left.type === 'directory' ? -1 : 1;
          const leftHidden = left.name.startsWith('.');
          const rightHidden = right.name.startsWith('.');
          if (leftHidden && !rightHidden) return 1;
          if (!leftHidden && rightHidden) return -1;
          return left.name.localeCompare(right.name);
        });

      let resolvedDefaultRoot = defaultBrowseRoot;
      try {
        resolvedDefaultRoot = await fileSystem.realpath(defaultBrowseRoot);
      } catch {
        // The configured browse root remains the comparison fallback.
      }

      const suggestions = resolvedPath === resolvedDefaultRoot
        ? [
            ...directories.filter((directory) => COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
            ...directories.filter((directory) => !COMMON_WORKSPACE_DIRECTORY_NAMES.includes(directory.name)),
          ]
        : directories;

      return { path: resolvedPath, suggestions };
    },

    async createWorkspaceFolder(folderPath) {
      const expandedPath = expandWorkspacePath(dependencies.workspace.rootPath, folderPath);
      const resolvedInput = path.resolve(expandedPath);
      const validation = await dependencies.workspace.validatePath(resolvedInput);
      if (!validation.valid) {
        throw createFileTreeError(validation.error ?? 'Path is outside the workspace root', 403, 'INVALID_WORKSPACE_PATH');
      }

      const targetPath = validation.resolvedPath || resolvedInput;
      const folderName = path.basename(targetPath);
      if (folderName) {
        validateFilename(folderName);
      }
      try {
        await fileSystem.access(path.dirname(targetPath));
      } catch {
        throw createFileTreeError('Parent directory does not exist', 404, 'PARENT_DIRECTORY_NOT_FOUND');
      }

      try {
        await fileSystem.access(targetPath);
        throw createFileTreeError('Folder already exists', 409, 'FOLDER_ALREADY_EXISTS');
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        await fileSystem.makeDirectory(targetPath, false);
      } catch (error) {
        mapFileSystemError(error, {
          EEXIST: { message: 'Folder already exists', statusCode: 409 },
        });
      }

      return { success: true, path: targetPath };
    },

    async readTextFile(projectId, filePath, options) {
      const projectRoot = await resolveProjectRoot(projectId, { forRead: true });
      const resolvedPath = await resolveReadablePath(projectRoot, filePath, options);
      try {
        const content = await fileSystem.readTextFile(resolvedPath);
        let fileRev: string | undefined;
        try {
          const stats = await fileSystem.stat(resolvedPath);
          const mtimeMs =
            typeof stats.mtimeMs === 'number' && Number.isFinite(stats.mtimeMs)
              ? stats.mtimeMs
              : stats.mtime instanceof Date && Number.isFinite(stats.mtime.getTime())
                ? stats.mtime.getTime()
                : null;
          if (mtimeMs !== null && typeof stats.size === 'number' && Number.isFinite(stats.size)) {
            fileRev = `${Math.trunc(mtimeMs)}-${stats.size}`;
          }
        } catch {
          // Minimal unit test fakes that only stub readTextFile (without stat) still succeed cleanly.
        }
        return fileRev ? { content, path: resolvedPath, fileRev } : { content, path: resolvedPath };
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File not found', statusCode: 404 },
          ENOTDIR: { message: 'File not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
          EISDIR: { message: 'Path is a directory, not a file', statusCode: 400 },
        });
      }
    },

    async openFile(projectId, filePath, options) {
      const projectRoot = await resolveProjectRoot(projectId, { forRead: true });
      const resolvedPath = await resolveReadablePath(projectRoot, filePath, options);
      let stats;
      try {
        await fileSystem.access(resolvedPath);
        stats = await fileSystem.stat(resolvedPath);
      } catch (error) {
        const errorCode = readErrorCode(error);
        if (errorCode === 'EACCES') {
          throw createFileTreeError('Permission denied', 403, 'EACCES');
        }
        throw createFileTreeError('File not found', 404, 'FILE_NOT_FOUND');
      }

      if (stats.isDirectory()) {
        throw createFileTreeError('Path is a directory, not a file', 400, 'EISDIR');
      }

      return {
        contentType: dependencies.resolveMimeType(resolvedPath),
        stream: fileSystem.createReadStream(resolvedPath),
      };
    },

    async openHtmlPreview(projectId, filePath, options) {
      const cleanName = filePath.trim().split(/[?#]/)[0] ?? '';
      if (!HTML_PREVIEW_EXTENSION_REGEX.test(cleanName)) {
        throw createFileTreeError(
          'Only .html and .htm files can be opened in HTML preview',
          400,
          'INVALID_HTML_PREVIEW_FILE',
        );
      }

      const projectRoot = await resolveProjectRoot(projectId, { forRead: true });
      const resolvedPath = await resolveReadablePath(projectRoot, filePath, options);
      if (!HTML_PREVIEW_EXTENSION_REGEX.test(resolvedPath)) {
        throw createFileTreeError(
          'Only .html and .htm files can be opened in HTML preview',
          400,
          'INVALID_HTML_PREVIEW_FILE',
        );
      }

      let stats;
      try {
        await fileSystem.access(resolvedPath);
        stats = await fileSystem.stat(resolvedPath);
      } catch (error) {
        const errorCode = readErrorCode(error);
        if (errorCode === 'EACCES') {
          throw createFileTreeError('Permission denied', 403, 'EACCES');
        }
        throw createFileTreeError('File not found', 404, 'FILE_NOT_FOUND');
      }

      if (stats.isDirectory()) {
        throw createFileTreeError('Path is a directory, not a file', 400, 'EISDIR');
      }

      return {
        contentType: 'text/html; charset=utf-8',
        stream: fileSystem.createReadStream(resolvedPath),
      };
    },

    async revealInFileManager(input) {
      const rawPath = input.path;
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw createFileTreeError('Invalid path', 400, 'INVALID_FILE_PATH');
      }
      if (hasParentTraversalSegment(rawPath)) {
        throw createFileTreeError('Path traversal is not allowed', 403, 'PATH_OUTSIDE_PROJECT');
      }

      const { homeDir, fridayDataDir } = resolveSecurityContext();
      const expandedPath = expandHomePath(rawPath.trim(), homeDir);
      if (!path.isAbsolute(expandedPath)) {
        throw createFileTreeError('Path must be absolute', 400, 'INVALID_FILE_PATH');
      }

      const lexicalPath = path.resolve(expandedPath);
      const canonicalPath = await resolveCanonicalReadPath(lexicalPath);
      const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories());
      if (
        isSensitiveReadPath(lexicalPath, safeAssetRoots, { homeDir, fridayDataDir })
        || isSensitiveReadPath(canonicalPath, safeAssetRoots, { homeDir, fridayDataDir })
      ) {
        throw createFileTreeError('Access to sensitive path is forbidden', 403, 'PATH_OUTSIDE_PROJECT');
      }

      let explicitProjectRoot: string | null = null;
      if (input.projectId?.trim()) {
        try {
          explicitProjectRoot = await resolveProjectRoot(input.projectId.trim());
        } catch {
          explicitProjectRoot = null;
        }
      }

      const registeredProjectRoots = (() => {
        try {
          return (dependencies.listProjectRoots?.() ?? []).filter(
            (root) => !isSensitiveReadPath(root, safeAssetRoots, { homeDir, fridayDataDir }),
          );
        } catch {
          return [];
        }
      })();

      const allowedRoots = await expandCanonicalRoots([
        ...getSafeWorkspaceAllowedRoots(),
        ...(explicitProjectRoot ? [explicitProjectRoot] : []),
        ...registeredProjectRoots,
        ...getDynamicMountedRoots(),
        ...safeAssetRoots,
        path.join(resolveAgyDataDir({ homeDir }), 'brain'),
      ]);

      const insideAllowedRoot = allowedRoots.some((root) =>
        isPathInsideRoot(root, canonicalPath, { allowEqual: true }),
      );
      if (!insideAllowedRoot) {
        throw createFileTreeError('Path is outside allowed workspace directories', 403, 'PATH_OUTSIDE_PROJECT');
      }

      let stats;
      try {
        await fileSystem.access(canonicalPath);
        stats = await fileSystem.stat(canonicalPath);
      } catch (error) {
        const errorCode = readErrorCode(error);
        if (errorCode === 'EACCES' || errorCode === 'EPERM') {
          throw createFileTreeError('Permission denied', 403, errorCode);
        }
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      if (input.type === 'directory' && !stats.isDirectory()) {
        throw createFileTreeError('Path is not a directory', 400, 'NOT_A_DIRECTORY');
      }
      if (input.type === 'file' && stats.isDirectory()) {
        throw createFileTreeError('Path is a directory, not a file', 400, 'EISDIR');
      }

      const platform = dependencies.revealPlatform ?? process.platform;
      const revealCmd = buildRevealInFileManagerCommand(canonicalPath, input.type, platform);
      const executor = dependencies.revealExecutor ?? defaultRevealExecutor;
      try {
        await executor(revealCmd);
      } catch (error) {
        const errorCode = readErrorCode(error);
        if (errorCode === 'ENOENT') {
          throw createFileTreeError(
            `系统文件管理器命令不可用（${revealCmd.command}）`,
            500,
            'REVEAL_COMMAND_UNAVAILABLE',
          );
        }
        throw createFileTreeError(
          `无法打开系统文件管理器：${readErrorMessage(error)}`,
          500,
          'REVEAL_FAILED',
        );
      }

      return {
        success: true,
        path: canonicalPath,
        type: input.type,
        command: revealCmd.command,
      };
    },

    async saveTextFile(projectId, filePath, content) {
      const projectRoot = await resolveProjectRoot(projectId);
      const resolvedPath = resolvePathInsideProject(projectRoot, filePath);
      await assertSafeProjectMutationTarget(projectRoot, resolvedPath);
      try {
        await fileSystem.writeTextFile(resolvedPath, content);
      } catch (error) {
        mapFileSystemError(error, {
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          EACCES: { message: 'Permission denied', statusCode: 403 },
        });
      }

      return { success: true, path: resolvedPath, message: 'File saved successfully' };
    },

    async listProjectFiles(projectId, options) {
      const projectRoot = await resolveProjectRoot(projectId);
      try {
        await fileSystem.access(projectRoot);
      } catch {
        throw createFileTreeError(`Project path not found: ${projectRoot}`, 404, 'PROJECT_PATH_NOT_FOUND');
      }

      let includeEntry: FileTreeEntryFilter | undefined;
      if (options?.respectGitignore) {
        try {
          const gitignoreContent = await fileSystem.readTextFile(path.join(projectRoot, '.gitignore'));
          includeEntry = createGitignoreEntryFilter(projectRoot, gitignoreContent);
        } catch (error) {
          if (readErrorCode(error) !== 'ENOENT') {
            dependencies.logger.error(`Error reading .gitignore in "${projectRoot}"`, error);
          }
        }
      }

      return buildFileTree(projectRoot, 10, 0, includeEntry);
    },

    async createEntry(input) {
      validateFilename(input.name);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const targetPath = input.parentPath
        ? path.join(input.parentPath, input.name)
        : input.name;
      const resolvedPath = resolvePathInsideProject(projectRoot, targetPath);
      await assertSafeProjectMutationTarget(projectRoot, resolvedPath);

      try {
        await fileSystem.access(resolvedPath);
        throw createFileTreeError(
          `${input.type === 'file' ? 'File' : 'Directory'} already exists`,
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        if (input.type === 'directory') {
          await fileSystem.makeDirectory(resolvedPath, false);
        } else {
          const parentDirectory = path.dirname(resolvedPath);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }
          await fileSystem.writeTextFile(resolvedPath, '');
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'Parent directory not found', statusCode: 404 },
        });
      }

      return {
        success: true,
        path: resolvedPath,
        name: input.name,
        type: input.type,
        message: `${input.type === 'file' ? 'File' : 'Directory'} created successfully`,
      };
    },

    async renameEntry(input) {
      validateFilename(input.newName);
      const projectRoot = await resolveProjectRoot(input.projectId);
      const resolvedOldPath = resolvePathInsideProject(projectRoot, input.oldPath);
      await assertSafeProjectMutationTarget(projectRoot, resolvedOldPath, { allowDirectSymlink: true });

      try {
        await fileSystem.access(resolvedOldPath);
      } catch {
        throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
      }

      const resolvedNewPath = path.join(path.dirname(resolvedOldPath), input.newName);
      resolvePathInsideProject(projectRoot, resolvedNewPath);
      await assertSafeProjectMutationTarget(projectRoot, resolvedNewPath);
      try {
        await fileSystem.access(resolvedNewPath);
        throw createFileTreeError(
          'A file or directory with this name already exists',
          409,
          'FILE_TREE_ENTRY_EXISTS',
        );
      } catch (error) {
        if (error instanceof AppError) throw error;
      }

      try {
        await fileSystem.rename(resolvedOldPath, resolvedNewPath);
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          EXDEV: { message: 'Cannot move across different filesystems', statusCode: 400 },
        });
      }

      return {
        success: true,
        oldPath: resolvedOldPath,
        newPath: resolvedNewPath,
        newName: input.newName,
        message: 'Renamed successfully',
      };
    },

    async deleteEntry(input) {
      const projectRoot = await resolveProjectRoot(input.projectId);
      const resolvedPath = resolvePathInsideProject(projectRoot, input.targetPath);
      await assertSafeProjectMutationTarget(projectRoot, resolvedPath, { allowDirectSymlink: true });

      let stats;
      try {
        stats = await fileSystem.lstat(resolvedPath);
      } catch (lstatError) {
        const lstatCode = readErrorCode(lstatError);
        if (lstatCode === 'ENOENT' || lstatCode === 'ENOTDIR') {
          throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
        }
        try {
          stats = await fileSystem.stat(resolvedPath);
        } catch {
          throw createFileTreeError('File or directory not found', 404, 'FILE_TREE_ENTRY_NOT_FOUND');
        }
      }

      if (resolvedPath === path.resolve(projectRoot)) {
        throw createFileTreeError('Cannot delete project root directory', 403, 'PROJECT_ROOT_DELETE_FORBIDDEN');
      }

      const isSymlink = typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink();
      try {
        if (stats.isDirectory() && !isSymlink) {
          await fileSystem.removeDirectory(resolvedPath);
        } else {
          await fileSystem.unlink(resolvedPath);
        }
      } catch (error) {
        mapFileSystemError(error, {
          EACCES: { message: 'Permission denied', statusCode: 403 },
          ENOENT: { message: 'File or directory not found', statusCode: 404 },
          ENOTEMPTY: { message: 'Directory is not empty', statusCode: 400 },
        });
      }

      const entryType = stats.isDirectory() && !isSymlink ? 'directory' as const : 'file' as const;
      return {
        success: true,
        path: resolvedPath,
        type: entryType,
        message: 'Deleted successfully',
      };
    },

    async storeUploadedFiles(input) {
      if (input.files.length === 0) {
        throw createFileTreeError('No files provided', 400, 'UPLOAD_FILES_REQUIRED');
      }

      try {
        const projectRoot = await resolveProjectRoot(input.projectId);
        const resolvedTargetDirectory = !input.targetPath
          || input.targetPath === '.'
          || input.targetPath === './'
          ? path.resolve(projectRoot)
          : resolvePathInsideProject(projectRoot, input.targetPath);
        await assertSafeProjectMutationTarget(projectRoot, resolvedTargetDirectory, { allowEqual: true });

        try {
          await fileSystem.access(resolvedTargetDirectory);
        } catch {
          await fileSystem.makeDirectory(resolvedTargetDirectory, true);
        }

        const uploadedFiles: Array<{ name: string; path: string; size: number; mimeType: string }> = [];
        for (let fileIndex = 0; fileIndex < input.files.length; fileIndex += 1) {
          const file = input.files[fileIndex];
          const fileName = input.relativePaths[fileIndex] || file.originalName;
          validateRelativeFileSegments(fileName);
          const destinationPath = path.join(resolvedTargetDirectory, fileName);

          try {
            resolvePathInsideProject(projectRoot, destinationPath);
            await assertSafeProjectMutationTarget(projectRoot, destinationPath);
          } catch (error) {
            if (error instanceof AppError && error.statusCode === 403) {
              await cleanupTemporaryFiles([file]);
              continue;
            }
            throw error;
          }

          const parentDirectory = path.dirname(destinationPath);
          try {
            await fileSystem.access(parentDirectory);
          } catch {
            await fileSystem.makeDirectory(parentDirectory, true);
          }

          await fileSystem.copyFile(file.temporaryPath, destinationPath);
          await fileSystem.unlink(file.temporaryPath);
          uploadedFiles.push({
            name: fileName,
            path: destinationPath,
            size: file.size,
            mimeType: file.mimeType,
          });
        }

        return {
          success: true,
          files: uploadedFiles,
          uploadedCount: uploadedFiles.length,
          requestedFileCount: input.requestedFileCount,
          targetPath: resolvedTargetDirectory,
          message: `Uploaded ${uploadedFiles.length} ${uploadedFiles.length === 1 ? 'file' : 'files'} successfully`,
        };
      } catch (error) {
        await cleanupTemporaryFiles(input.files);
        if (readErrorCode(error) === 'EACCES') {
          throw createFileTreeError('Permission denied', 403, 'EACCES');
        }
        if (error instanceof AppError) throw error;
        dependencies.logger.error(`Error uploading files: ${readErrorMessage(error)}`, error);
        throw error;
      }
    },
  };
}
