import * as fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  isSensitiveFridayOrSystemPath,
  listAllowedWorkspaceDocRoots,
  resolveAgyDataDir,
  resolveWorkbenchLayout,
  type WorkbenchLayout,
} from '@/shared/cli-paths.js';
import {
  listFridayAssetDirectories,
  resolveFridayDataDir,
} from '@/shared/data-dir.js';
import {
  expandHomePath,
  hasParentTraversalSegment,
  isPathInsideRoot,
} from '@/shared/fs-utils.js';
import { AppError } from '@/shared/utils.js';

export const MAX_GIT_GUTTER_HEAD_BYTES = 256 * 1024;
const MAX_UNTRACKED_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8 * 1024;
const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

type GitFileGutterRuntimeConfig = {
  getWorkbenchLayout?: () => WorkbenchLayout;
  listDynamicAllowedRoots?: () => readonly string[];
};

let gitFileGutterRuntimeConfig: GitFileGutterRuntimeConfig | null = null;

/**
 * Registers runtime workbench layout & dynamic mounted project folder roots from `server/index.ts`
 * so `/api/git/file-gutter` allows files inside actively mounted folders and `~/.friday/{tasks,agents}`
 * while continuing to reject `~/.friday` root and internal secrets.
 */
export function configureGitFileGutterRuntime(config: GitFileGutterRuntimeConfig | null): void {
  gitFileGutterRuntimeConfig = config;
}

export type GitFileGutterStatus =
  | 'clean'
  | 'modified'
  | 'added'
  | 'untracked'
  | 'deleted'
  | 'renamed';

export type GitFileGutterResult = {
  isGitRepo: boolean;
  repoRoot?: string;
  relativePath?: string;
  status?: GitFileGutterStatus;
  addedLines: number[];
  modifiedLines: number[];
  deletedAfterLines: number[];
  additions: number;
  deletions: number;
  headContent?: string;
};

export type GitCommandRunner = (
  args: string[],
  options: { cwd: string; maxBufferBytes?: number },
) => Promise<{ stdout: string; stderr: string }>;

export type GitFileGutterOptions = {
  fileSystem?: typeof fsPromises;
  runGit: GitCommandRunner;
  workbenchRoot?: string;
  isLegacyWorkbench?: boolean;
  fridayDataDir?: string;
  extraAllowedRoots?: string[];
  getExtraAllowedRoots?: () => readonly string[];
  homeDir?: string;
  platform?: NodeJS.Platform;
};

const NOT_A_REPO_RESULT: GitFileGutterResult = {
  isGitRepo: false,
  addedLines: [],
  modifiedLines: [],
  deletedAfterLines: [],
  additions: 0,
  deletions: 0,
};

async function resolveCanonicalPath(
  lexicalPath: string,
  fs: typeof fsPromises,
): Promise<string> {
  try {
    return await fs.realpath(lexicalPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') {
      const parent = path.dirname(lexicalPath);
      try {
        const canonicalParent = await fs.realpath(parent);
        return path.join(canonicalParent, path.basename(lexicalPath));
      } catch {
        return lexicalPath;
      }
    }
    return lexicalPath;
  }
}

async function expandCanonicalRoots(
  rawRoots: readonly string[],
  fs: typeof fsPromises,
): Promise<string[]> {
  const expanded = new Set<string>();
  for (const rawRoot of rawRoots) {
    const trimmed = rawRoot.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    expanded.add(resolved);
    try {
      expanded.add(await fs.realpath(resolved));
    } catch {
      // Optional/missing root stays lexical.
    }
  }
  return Array.from(expanded);
}

function isSensitivePath(
  candidate: string,
  safeAssetRoots: readonly string[],
  homeDir: string,
  fridayDataDir: string,
  platform: NodeJS.Platform,
): boolean {
  return isSensitiveFridayOrSystemPath(candidate, {
    homeDir,
    fridayDataDir,
    safeAssetRoots,
    allowFridayDocs: true,
    allowAssets: true,
    platform,
  });
}

export function countTextLines(content: string): number {
  if (!content) return 0;
  const normalized = content.replace(/\r\n/g, '\n');
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  return trimmedTrailing.split('\n').length;
}

function isLikelyBinary(text: string): boolean {
  const sample = text.slice(0, BINARY_PROBE_BYTES);
  return sample.includes('\0');
}

function parsePorcelainZStatus(
  stdout: string,
  targetRelativePath: string,
): { status: GitFileGutterStatus; oldRelativePath?: string } {
  if (!stdout) {
    return { status: 'clean' };
  }
  const tokens = stdout.split('\0');
  const normalizedTarget = targetRelativePath.replace(/\\/g, '/');

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const entryPath = entry.slice(3).replace(/\\/g, '/');
    const isRenameOrCopy = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    const oldPath = isRenameOrCopy ? tokens[i + 1]?.replace(/\\/g, '/') : undefined;
    if (isRenameOrCopy) {
      i += 1;
    }

    if (entryPath !== normalizedTarget && !normalizedTarget.startsWith(`${entryPath}/`)) {
      continue;
    }

    if (xy === '??') return { status: 'untracked' };
    if (xy === '!!') return { status: 'clean' };
    if (xy[0] === 'R' || xy[1] === 'R') {
      return { status: 'renamed', oldRelativePath: oldPath };
    }
    if (xy[1] === 'D' || (xy[0] === 'D' && xy[1] !== 'A')) {
      return { status: 'deleted' };
    }
    if (xy[0] === 'A') {
      return { status: 'added' };
    }
    return { status: 'modified' };
  }

  return { status: 'clean' };
}

/**
 * Parses `git diff --unified=0` hunk headers into 1-based VS Code-style gutter markers:
 * - Pure addition (`oldCount === 0 && newCount > 0`): lines `[newStart .. newStart + newCount - 1]` in `addedLines`
 * - Pure deletion (`oldCount > 0 && newCount === 0`): anchor `newStart` (`0` = top of file) in `deletedAfterLines`
 * - Modification (`oldCount > 0 && newCount > 0`): lines `[newStart .. newStart + newCount - 1]` in `modifiedLines`
 */
export function parseUnifiedZeroDiffHunks(diffOutput: string): {
  addedLines: number[];
  modifiedLines: number[];
  deletedAfterLines: number[];
  additions: number;
  deletions: number;
} {
  const addedSet = new Set<number>();
  const modifiedSet = new Set<number>();
  const deletedSet = new Set<number>();
  let additions = 0;
  let deletions = 0;

  for (const line of diffOutput.split(/\r?\n/)) {
    const match = HUNK_HEADER_REGEX.exec(line);
    if (!match) continue;

    const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    const newStart = Number.parseInt(match[3], 10);
    const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);

    if (oldCount === 0 && newCount > 0) {
      additions += newCount;
      for (let ln = newStart; ln < newStart + newCount; ln += 1) {
        addedSet.add(ln);
      }
    } else if (oldCount > 0 && newCount === 0) {
      deletions += oldCount;
      deletedSet.add(Math.max(0, newStart));
    } else if (oldCount > 0 && newCount > 0) {
      additions += newCount;
      deletions += oldCount;
      for (let ln = newStart; ln < newStart + newCount; ln += 1) {
        modifiedSet.add(ln);
      }
    }
  }

  return {
    addedLines: Array.from(addedSet).sort((a, b) => a - b),
    modifiedLines: Array.from(modifiedSet).sort((a, b) => a - b),
    deletedAfterLines: Array.from(deletedSet).sort((a, b) => a - b),
    additions,
    deletions,
  };
}

function isNotGitRepoError(error: unknown): boolean {
  const details = [
    error instanceof Error ? error.message : String(error),
    error && typeof error === 'object' && 'stderr' in error ? String((error as { stderr?: unknown }).stderr ?? '') : '',
  ].join('\n');
  return /not a git repository/i.test(details);
}

function isMissingHeadError(error: unknown): boolean {
  const details = [
    error instanceof Error ? error.message : String(error),
    error && typeof error === 'object' && 'stderr' in error ? String((error as { stderr?: unknown }).stderr ?? '') : '',
  ].join('\n').toLowerCase();
  return (
    details.includes('unknown revision')
    || details.includes('ambiguous argument')
    || details.includes('needed a single revision')
    || details.includes('bad revision')
  );
}

/**
 * Computes VS Code-style per-line Git gutter markers and optional `HEAD` snapshot (`<= 256KB`)
 * for any file inside `workbenchRoot` (including nested Git repositories and symlinked roots).
 */
export async function getGitFileGutter(
  rawFilePath: unknown,
  options: GitFileGutterOptions,
): Promise<GitFileGutterResult> {
  const fs = options.fileSystem ?? fsPromises;
  const runGit = options.runGit;

  if (typeof rawFilePath !== 'string' || !rawFilePath.trim()) {
    throw new AppError('File path is required', { code: 'INVALID_FILE_PATH', statusCode: 400 });
  }
  const trimmed = rawFilePath.trim();
  if (trimmed.includes('\0') || hasParentTraversalSegment(trimmed)) {
    throw new AppError('Invalid file path', { code: 'INVALID_FILE_PATH', statusCode: 400 });
  }

  const platform = options.platform ?? process.platform;
  const homeDir = path.resolve(options.homeDir ?? os.homedir());
  const runtimeLayout =
    options.workbenchRoot === undefined && options.homeDir === undefined
      ? gitFileGutterRuntimeConfig?.getWorkbenchLayout?.()
      : undefined;
  const fridayDataDir = path.resolve(
    options.fridayDataDir
    ?? runtimeLayout?.fridayDataDir
    ?? resolveFridayDataDir({ homeDir }),
  );
  const layout = options.workbenchRoot
    ? (() => {
        const resolvedRoot = path.resolve(options.workbenchRoot);
        const normRoot = platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
        const normDataDir = platform === 'win32' ? fridayDataDir.toLowerCase() : fridayDataDir;
        return {
          workbenchRoot: resolvedRoot,
          tasksRoot: path.join(resolvedRoot, 'tasks'),
          agentsRoot: path.join(resolvedRoot, 'agents'),
          isLegacyWorkbench: options.isLegacyWorkbench ?? (normRoot !== normDataDir),
        };
      })()
    : (runtimeLayout ?? resolveWorkbenchLayout({ homeDir, platform }));

  const expanded = expandHomePath(trimmed, homeDir);
  if (!path.isAbsolute(expanded)) {
    throw new AppError('File path must be absolute', { code: 'INVALID_FILE_PATH', statusCode: 400 });
  }

  const lexicalPath = path.resolve(expanded);
  const canonicalPath = await resolveCanonicalPath(lexicalPath, fs);
  const safeAssetRoots = await expandCanonicalRoots(listFridayAssetDirectories(), fs);

  if (
    isSensitivePath(lexicalPath, safeAssetRoots, homeDir, fridayDataDir, platform)
    || isSensitivePath(canonicalPath, safeAssetRoots, homeDir, fridayDataDir, platform)
  ) {
    throw new AppError('Access to sensitive path is forbidden', {
      code: 'PATH_OUTSIDE_ROOT',
      statusCode: 403,
    });
  }

  const dynamicExtraRoots = (() => {
    try {
      const fromOptions = Array.from(options.getExtraAllowedRoots?.() ?? []);
      const fromRuntime =
        options.workbenchRoot === undefined && options.homeDir === undefined
          ? Array.from(gitFileGutterRuntimeConfig?.listDynamicAllowedRoots?.() ?? [])
          : [];
      return [...fromOptions, ...fromRuntime];
    } catch {
      return [];
    }
  })();

  const allowedRoots = await expandCanonicalRoots(
    [
      ...listAllowedWorkspaceDocRoots(layout),
      ...safeAssetRoots,
      path.join(resolveAgyDataDir({ homeDir }), 'brain'),
      ...(options.extraAllowedRoots ?? []),
      ...dynamicExtraRoots,
    ],
    fs,
  );
  if (!allowedRoots.some((root) => isPathInsideRoot(canonicalPath, root))) {
    throw new AppError('Path is outside allowed node roots', {
      code: 'PATH_OUTSIDE_ROOT',
      statusCode: 403,
    });
  }

  let fileExists = false;
  try {
    const stat = await fs.stat(canonicalPath);
    if (stat.isDirectory()) {
      throw new AppError('Path must be a file', { code: 'INVALID_FILE_PATH', statusCode: 400 });
    }
    fileExists = stat.isFile();
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Allow deleted tracked files to be inspected via parent directory.
    fileExists = false;
  }

  const parentDir = path.dirname(canonicalPath);
  try {
    const parentStat = await fs.stat(parentDir);
    if (!parentStat.isDirectory()) {
      return { ...NOT_A_REPO_RESULT };
    }
  } catch {
    return { ...NOT_A_REPO_RESULT };
  }

  let repoRoot: string;
  try {
    const inside = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: parentDir });
    if (inside.stdout.trim() !== 'true') {
      return { ...NOT_A_REPO_RESULT };
    }
    const top = await runGit(['rev-parse', '--show-toplevel'], { cwd: parentDir });
    const rawTop = top.stdout.trim();
    if (!rawTop) return { ...NOT_A_REPO_RESULT };
    repoRoot = await resolveCanonicalPath(path.resolve(rawTop), fs);
  } catch (error) {
    if (isNotGitRepoError(error)) {
      return { ...NOT_A_REPO_RESULT };
    }
    throw error;
  }

  const relNative = path.relative(repoRoot, canonicalPath);
  if (!relNative || relNative === '..' || relNative.startsWith(`..${path.sep}`) || path.isAbsolute(relNative)) {
    return { ...NOT_A_REPO_RESULT };
  }
  const relativePath = relNative.split(path.sep).join('/');

  const { stdout: statusStdout } = await runGit(
    [
      '--literal-pathspecs',
      '-c',
      'core.quotepath=false',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--',
      relativePath,
    ],
    { cwd: repoRoot },
  );
  let { status, oldRelativePath } = parsePorcelainZStatus(statusStdout, relativePath);

  // Scoped `git status -- <newPath>` hides the deleted source path, preventing rename detection
  // for `git mv before.ts after.ts`. When the scoped query reports `added`, do one tracked-only
  // unfiltered `--renames` lookup to recover the original `HEAD` path.
  if (status === 'added') {
    try {
      const { stdout: renameStatusStdout } = await runGit(
        ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '--untracked-files=no', '--renames'],
        { cwd: repoRoot },
      );
      const renameMatch = parsePorcelainZStatus(renameStatusStdout, relativePath);
      if (renameMatch.status === 'renamed' && renameMatch.oldRelativePath) {
        status = 'renamed';
        oldRelativePath = renameMatch.oldRelativePath;
      }
    } catch {
      // Fall back to `added` if unfiltered rename probe fails.
    }
  }

  if (status === 'clean') {
    return {
      isGitRepo: true,
      repoRoot,
      relativePath,
      status: 'clean',
      addedLines: [],
      modifiedLines: [],
      deletedAfterLines: [],
      additions: 0,
      deletions: 0,
    };
  }

  let hasHead = true;
  try {
    await runGit(['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot });
  } catch (error) {
    if (isMissingHeadError(error)) {
      hasHead = false;
    } else {
      throw error;
    }
  }

  // Untracked files or newly staged files in an unborn repo (no HEAD): every current line is added.
  if (status === 'untracked' || (status === 'added' && !hasHead)) {
    let lineCount = 0;
    if (fileExists) {
      try {
        const stat = await fs.stat(canonicalPath);
        if (stat.size <= MAX_UNTRACKED_FILE_BYTES) {
          const content = await fs.readFile(canonicalPath, 'utf8');
          if (!isLikelyBinary(content)) {
            lineCount = countTextLines(content);
          }
        }
      } catch {
        lineCount = 0;
      }
    }
    const addedLines = Array.from({ length: lineCount }, (_, idx) => idx + 1);
    return {
      isGitRepo: true,
      repoRoot,
      relativePath,
      status,
      addedLines,
      modifiedLines: [],
      deletedAfterLines: [],
      additions: lineCount,
      deletions: 0,
      headContent: '',
    };
  }

  const diffArgs =
    status === 'renamed' && oldRelativePath
      ? [
          '--literal-pathspecs',
          '-c',
          'core.quotepath=false',
          'diff',
          '--unified=0',
          '-M',
          'HEAD',
          '--',
          oldRelativePath,
          relativePath,
        ]
      : ['--literal-pathspecs', '-c', 'core.quotepath=false', 'diff', '--unified=0', 'HEAD', '--', relativePath];

  let diffOutput = '';
  if (hasHead) {
    const diffRes = await runGit(diffArgs, { cwd: repoRoot });
    diffOutput = diffRes.stdout;
  }

  const parsed = parseUnifiedZeroDiffHunks(diffOutput);

  let headContent: string | undefined;
  if (status === 'added') {
    headContent = '';
  } else if (hasHead) {
    const headSpecPath = status === 'renamed' && oldRelativePath ? oldRelativePath : relativePath;
    try {
      const headRes = await runGit(['show', `HEAD:${headSpecPath}`], {
        cwd: repoRoot,
        maxBufferBytes: MAX_GIT_GUTTER_HEAD_BYTES + 1024,
      });
      if (
        !isLikelyBinary(headRes.stdout)
        && Buffer.byteLength(headRes.stdout, 'utf8') <= MAX_GIT_GUTTER_HEAD_BYTES
      ) {
        headContent = headRes.stdout;
      }
    } catch {
      // Omit headContent if missing in HEAD, binary, or > 256KB.
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    relativePath,
    status,
    ...parsed,
    ...(headContent !== undefined ? { headContent } : {}),
  };
}
