import type { SpawnOptions } from 'node:child_process';
import path from 'node:path';

import express, { type Request, type Response } from 'express';

import { getGitFileGutter } from '@/modules/git/git-file-gutter.service.js';
import { resolveGitStatusPath } from '@/modules/git/git-status-path.service.js';
import { AppError, getGitErrorDetails } from '@/shared/utils.js';

import { parseGitLogWithStats, parseGitStatusOutput } from './git-parsing.service.js';

export const DEFAULT_GIT_COMMAND_TIMEOUT_MS = 30_000;
export const DEFAULT_GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024;

type GitRouterDependencies = {
  fileSystem: typeof import('node:fs/promises');
  spawnProcess: typeof import('cross-spawn');
  resolveProjectPathById(projectId: string): string | null | Promise<string | null>;
  commandTimeoutMs?: number;
  maxBufferBytes?: number;
  workbenchRoot?: string;
  extraAllowedRoots?: string[];
  homeDir?: string;
};

type SpawnGitError = Error & {
  code?: number | string | null;
  stdout?: string;
  stderr?: string;
};

type SpawnGitOptions = SpawnOptions & {
  timeoutMs?: number;
  maxBufferBytes?: number;
};

function readQueryString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function readBodyRecord(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function getErrorStderr(error: unknown): string {
  if (error && typeof error === 'object' && 'stderr' in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') return stderr;
  }
  return '';
}

export function validateGitFilePath(
  file: string,
  projectPath?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (!file || file.includes('\0')) {
    throw new Error('Invalid file path');
  }
  if (projectPath) {
    const isWin32 = platform === 'win32';
    const pathImpl = isWin32 ? path.win32 : path.posix;
    const resolvedRoot = pathImpl.resolve(projectPath);
    const resolved = pathImpl.isAbsolute(file)
      ? pathImpl.resolve(file)
      : pathImpl.resolve(resolvedRoot, file);
    const comparableRoot = isWin32 ? resolvedRoot.toLowerCase() : resolvedRoot;
    const comparableTarget = isWin32 ? resolved.toLowerCase() : resolved;
    const relative = pathImpl.relative(comparableRoot, comparableTarget);
    if (
      relative !== ''
      && (relative === '..' || relative.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(relative))
    ) {
      throw new Error('Invalid file path: path traversal detected');
    }
  }
  return file;
}

/** Creates Git routes around explicit repository, filesystem, and subprocess adapters. */
export function createGitRouter(dependencies: GitRouterDependencies): express.Router {
  const fs = dependencies.fileSystem;
  const spawn = dependencies.spawnProcess;
  const projectsDb = { getProjectPathById: dependencies.resolveProjectPathById };
  const defaultTimeoutMs = dependencies.commandTimeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS;
  const defaultMaxBufferBytes = dependencies.maxBufferBytes ?? DEFAULT_GIT_MAX_BUFFER_BYTES;
  const router = express.Router();

  function spawnAsync(
    command: string,
    args: string[],
    options: SpawnGitOptions = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const {
      timeoutMs = defaultTimeoutMs,
      maxBufferBytes = defaultMaxBufferBytes,
      ...spawnOptions
    } = options;

    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        ...spawnOptions,
        shell: false,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const terminateChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore kill errors when process already exited.
        }
      };

      const finish = (handler: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        handler();
      };

      const timer = setTimeout(() => {
        finish(() => {
          terminateChild();
          const error: SpawnGitError = new Error(
            `Git command timed out after ${timeoutMs}ms: ${command} ${args.join(' ')}`,
          );
          error.code = 'GIT_TIMEOUT';
          error.stdout = Buffer.concat(stdoutChunks).toString('utf8');
          error.stderr = Buffer.concat(stderrChunks).toString('utf8');
          reject(error);
        });
      }, timeoutMs);
      timer.unref?.();

      const appendChunk = (target: Buffer[], data: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        totalBytes += buf.length;
        if (totalBytes > maxBufferBytes) {
          finish(() => {
            terminateChild();
            const error: SpawnGitError = new Error(
              `Git command output exceeded maxBuffer (${maxBufferBytes} bytes): ${command} ${args.join(' ')}`,
            );
            error.code = 'GIT_MAX_BUFFER';
            error.stdout = Buffer.concat(stdoutChunks).toString('utf8');
            error.stderr = Buffer.concat(stderrChunks).toString('utf8');
            reject(error);
          });
          return;
        }
        target.push(buf);
      };

      child.stdout?.on('data', (data: Buffer | string) => appendChunk(stdoutChunks, data));
      child.stderr?.on('data', (data: Buffer | string) => appendChunk(stderrChunks, data));

      child.on('error', (error: Error) => {
        finish(() => reject(error));
      });

      child.on('close', (code: number | null) => {
        finish(() => {
          const stdout = Buffer.concat(stdoutChunks).toString('utf8');
          const stderr = Buffer.concat(stderrChunks).toString('utf8');
          if (code === 0) {
            resolve({ stdout, stderr });
            return;
          }

          const error: SpawnGitError = new Error(`Command failed: ${command} ${args.join(' ')}`);
          error.code = code;
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
        });
      });
    });
  }

  function validateBranchName(branch: string): string {
    if (!/^[a-zA-Z0-9._\/-]+$/.test(branch)) {
      throw new Error('Invalid branch name');
    }
    return branch;
  }

  function validateFilePath(file: string, projectPath?: string): string {
    return validateGitFilePath(file, projectPath);
  }

  function validateRemoteName(remote: string): string {
    if (!/^[a-zA-Z0-9._-]+$/.test(remote)) {
      throw new Error('Invalid remote name');
    }
    return remote;
  }

  function validateProjectPath(projectPath: string): string {
    if (!projectPath || projectPath.includes('\0')) {
      throw new Error('Invalid project path');
    }
    const resolved = path.resolve(projectPath);
    if (!path.isAbsolute(resolved)) {
      throw new Error('Invalid project path: must be absolute');
    }
    if (resolved === '/' || resolved === path.sep) {
      throw new Error('Invalid project path: root directory not allowed');
    }
    return resolved;
  }

  async function getActualProjectPath(projectId: string): Promise<string> {
    const projectPath = await projectsDb.getProjectPathById(projectId);
    if (!projectPath) {
      throw new Error(`Unable to resolve project path for "${projectId}"`);
    }
    return validateProjectPath(projectPath);
  }

  async function validateGitRepository(projectPath: string): Promise<void> {
    try {
      await fs.access(projectPath);
    } catch {
      throw new Error(`Project path not found: ${projectPath}`);
    }

    try {
      const { stdout: insideWorkTreeOutput } = await spawnAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: projectPath });
      const isInsideWorkTree = insideWorkTreeOutput.trim() === 'true';
      if (!isInsideWorkTree) {
        throw new AppError('Not a git repository', {
          code: 'NOT_A_GIT_REPOSITORY',
          statusCode: 400,
        });
      }

      await spawnAsync('git', ['rev-parse', '--show-toplevel'], { cwd: projectPath });
    } catch (error) {
      if (
        error instanceof AppError
        && error.code === 'NOT_A_GIT_REPOSITORY'
      ) {
        throw error;
      }

      if (/not a git repository/i.test(getGitErrorDetails(error))) {
        throw new AppError('Not a git repository. Initialize a git repository with "git init" to use source control features.', {
          code: 'NOT_A_GIT_REPOSITORY',
          statusCode: 400,
        });
      }

      throw error;
    }
  }

  function isMissingHeadRevisionError(error: unknown): boolean {
    const errorDetails = getGitErrorDetails(error).toLowerCase();
    return errorDetails.includes('unknown revision')
      || errorDetails.includes('ambiguous argument')
      || errorDetails.includes('needed a single revision')
      || errorDetails.includes('bad revision');
  }

  async function getCurrentBranchName(projectPath: string): Promise<string> {
    try {
      const { stdout } = await spawnAsync('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: projectPath });
      const branchName = stdout.trim();
      if (branchName) {
        return branchName;
      }
    } catch {
      // Fall back to rev-parse for detached HEAD and older git edge cases.
    }

    const { stdout } = await spawnAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath });
    return stdout.trim();
  }

  async function repositoryHasCommits(projectPath: string): Promise<boolean> {
    try {
      await spawnAsync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: projectPath });
      return true;
    } catch (error) {
      if (isMissingHeadRevisionError(error)) {
        return false;
      }
      throw error;
    }
  }

  async function getRepositoryRootPath(projectPath: string): Promise<string> {
    const { stdout } = await spawnAsync('git', ['rev-parse', '--show-toplevel'], { cwd: projectPath });
    return stdout.trim();
  }

  function normalizeRepositoryRelativeFilePath(filePath: string): string {
    return String(filePath)
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '')
      .replace(/^\/+/, '')
      .trim();
  }

  function parseStatusFilePaths(statusOutput: string): string[] {
    return statusOutput
      .split('\n')
      .map((line) => line.trimEnd())
      .filter((line) => line.trim())
      .map((line) => {
        const statusPath = line.substring(3);
        const renamedFilePath = statusPath.split(' -> ')[1];
        return normalizeRepositoryRelativeFilePath(renamedFilePath || statusPath);
      })
      .filter(Boolean);
  }

  function buildFilePathCandidates(projectPath: string, repositoryRootPath: string, filePath: string): string[] {
    const normalizedFilePath = normalizeRepositoryRelativeFilePath(filePath);
    const projectRelativePath = normalizeRepositoryRelativeFilePath(path.relative(repositoryRootPath, projectPath));
    const candidates = [normalizedFilePath];

    if (
      projectRelativePath
      && projectRelativePath !== '.'
      && !normalizedFilePath.startsWith(`${projectRelativePath}/`)
    ) {
      candidates.push(`${projectRelativePath}/${normalizedFilePath}`);
    }

    return Array.from(new Set(candidates.filter(Boolean)));
  }

  async function resolveRepositoryFilePath(
    projectPath: string,
    filePath: string,
  ): Promise<{ repositoryRootPath: string; repositoryRelativeFilePath: string }> {
    validateFilePath(filePath);

    const repositoryRootPath = await getRepositoryRootPath(projectPath);
    const candidateFilePaths = buildFilePathCandidates(projectPath, repositoryRootPath, filePath);

    for (const candidateFilePath of candidateFilePaths) {
      const { stdout } = await spawnAsync('git', ['status', '--porcelain', '--', candidateFilePath], { cwd: repositoryRootPath });
      if (stdout.trim()) {
        return {
          repositoryRootPath,
          repositoryRelativeFilePath: candidateFilePath,
        };
      }
    }

    const normalizedFilePath = normalizeRepositoryRelativeFilePath(filePath);
    if (!normalizedFilePath.includes('/')) {
      const { stdout: repositoryStatusOutput } = await spawnAsync('git', ['status', '--porcelain'], { cwd: repositoryRootPath });
      const changedFilePaths = parseStatusFilePaths(repositoryStatusOutput);
      const suffixMatches = changedFilePaths.filter(
        (changedFilePath) => changedFilePath === normalizedFilePath || changedFilePath.endsWith(`/${normalizedFilePath}`),
      );

      if (suffixMatches.length === 1) {
        return {
          repositoryRootPath,
          repositoryRelativeFilePath: suffixMatches[0],
        };
      }
    }

    return {
      repositoryRootPath,
      repositoryRelativeFilePath: candidateFilePaths[0],
    };
  }

  // Single-file VS Code-style Git gutter markers & HEAD snapshot (works on any nested repo under workbenchRoot).
  router.get('/file-gutter', async (req: Request, res: Response) => {
    const filePath = readQueryString(req.query.path);
    if (!filePath) {
      res.status(400).json({ error: 'File path is required', code: 'INVALID_FILE_PATH' });
      return;
    }

    try {
      const result = await getGitFileGutter(filePath, {
        fileSystem: fs,
        runGit: (args, opts) => spawnAsync('git', args, opts),
        workbenchRoot: dependencies.workbenchRoot,
        extraAllowedRoots: dependencies.extraAllowedRoots,
        homeDir: dependencies.homeDir,
      });
      res.json(result);
    } catch (error) {
      if (error instanceof AppError) {
        res.status(error.statusCode).json({ error: error.message, code: error.code });
        return;
      }
      console.error('Git file-gutter error:', error);
      res.status(500).json({ error: getErrorMessage(error) });
    }
  });

  // Get Git status for a project; parsing is isolated in git-parsing.service.ts.
  router.get('/status', async (req: Request, res: Response) => {
    const project = readQueryString(req.query.project);

    if (!project) {
      res.status(400).json({ error: 'Project id is required' });
      return;
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        readQueryString(req.query.path),
        (candidate) => fs.realpath(candidate),
      );

      await validateGitRepository(projectPath);

      const branch = await getCurrentBranchName(projectPath);
      const hasCommits = await repositoryHasCommits(projectPath);
      const repositoryRoot = await getRepositoryRootPath(projectPath);

      const { stdout: statusOutput } = await spawnAsync('git', ['status', '--porcelain=v1', '-z', '-uall'], { cwd: projectPath });
      const { modified, added, deleted, untracked, staged } = parseGitStatusOutput(statusOutput);

      res.json({
        branch,
        repositoryRoot,
        hasCommits,
        modified,
        added,
        deleted,
        untracked,
        staged,
      });
    } catch (error) {
      const isNotGitRepository = error instanceof AppError && error.code === 'NOT_A_GIT_REPOSITORY';
      if (!isNotGitRepository) {
        console.error('Git status error:', error);
      }
      const message = getErrorMessage(error);
      res.json({
        error: isNotGitRepository ? 'Not a git repository' : 'Git operation failed',
        details: isNotGitRepository ? message : `Failed to get git status: ${message}`,
        notGitRepository: isNotGitRepository,
      });
    }
  });

  // Get file content with diff information for CodeEditor
  router.get('/file-with-diff', async (req: Request, res: Response) => {
    const project = readQueryString(req.query.project);
    const file = readQueryString(req.query.file);

    if (!project || !file) {
      res.status(400).json({ error: 'Project id and file path are required' });
      return;
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        readQueryString(req.query.path),
        (candidate) => fs.realpath(candidate),
      );

      await validateGitRepository(projectPath);

      const {
        repositoryRootPath,
        repositoryRelativeFilePath,
      } = await resolveRepositoryFilePath(projectPath, file);

      const { stdout: statusOutput } = await spawnAsync(
        'git',
        ['status', '--porcelain', '--', repositoryRelativeFilePath],
        { cwd: repositoryRootPath },
      );
      const isUntracked = statusOutput.startsWith('??');
      const isDeleted = statusOutput.trim().startsWith('D ') || statusOutput.trim().startsWith(' D');

      let currentContent = '';
      let oldContent = '';

      if (isDeleted) {
        const { stdout: headContent } = await spawnAsync(
          'git',
          ['show', `HEAD:${repositoryRelativeFilePath}`],
          { cwd: repositoryRootPath },
        );
        oldContent = headContent;
        currentContent = headContent;
      } else {
        const filePath = path.join(repositoryRootPath, repositoryRelativeFilePath);
        const stats = await fs.stat(filePath);

        if (stats.isDirectory()) {
          res.status(400).json({ error: 'Cannot show diff for directories' });
          return;
        }

        currentContent = await fs.readFile(filePath, 'utf-8');

        if (!isUntracked) {
          try {
            const { stdout: headContent } = await spawnAsync(
              'git',
              ['show', `HEAD:${repositoryRelativeFilePath}`],
              { cwd: repositoryRootPath },
            );
            oldContent = headContent;
          } catch {
            oldContent = '';
          }
        }
      }

      res.json({
        currentContent,
        oldContent,
        isDeleted,
        isUntracked,
      });
    } catch (error) {
      console.error('Git file-with-diff error:', error);
      res.json({ error: getErrorMessage(error) });
    }
  });

  // Get list of branches
  router.get('/branches', async (req: Request, res: Response) => {
    const project = readQueryString(req.query.project);

    if (!project) {
      res.status(400).json({ error: 'Project id is required' });
      return;
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        readQueryString(req.query.path),
        (candidate) => fs.realpath(candidate),
      );

      await validateGitRepository(projectPath);

      const { stdout } = await spawnAsync('git', ['branch', '-a'], { cwd: projectPath });

      const rawLines = stdout
        .split('\n')
        .map((b) => b.trim())
        .filter((b) => b && !b.includes('->'));

      const localBranches = rawLines
        .filter((b) => !b.startsWith('remotes/'))
        .map((b) => (b.startsWith('* ') ? b.substring(2) : b))
        .filter((b) => !b.startsWith('('));

      const remoteBranches = rawLines
        .filter((b) => b.startsWith('remotes/'))
        .map((b) => b.replace(/^remotes\/[^/]+\//, ''))
        .filter((name) => !localBranches.includes(name));

      const branches = [...localBranches, ...remoteBranches]
        .filter((b, i, arr) => arr.indexOf(b) === i);

      const remoteRefs = rawLines
        .filter((b) => b.startsWith('remotes/'))
        .map((b) => b.replace(/^remotes\//, ''));

      res.json({ branches, localBranches, remoteBranches, remoteRefs });
    } catch (error) {
      console.error('Git branches error:', error);
      res.json({ error: getErrorMessage(error) });
    }
  });

  // Checkout branch
  router.post('/checkout', async (req: Request, res: Response) => {
    const body = readBodyRecord(req);
    const project = typeof body.project === 'string' ? body.project : '';
    const branch = typeof body.branch === 'string' ? body.branch : '';
    const requestedPath = typeof body.path === 'string' ? body.path : undefined;

    if (!project || !branch) {
      res.status(400).json({ error: 'Project id and branch are required' });
      return;
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        requestedPath,
        (candidate) => fs.realpath(candidate),
      );

      validateBranchName(branch);
      const { stdout } = await spawnAsync('git', ['checkout', branch], { cwd: projectPath });

      res.json({ success: true, output: stdout });
    } catch (error) {
      console.error('Git checkout error:', error);
      const stderr = getErrorStderr(error).trim();
      const details = stderr || getErrorMessage(error);
      res.status(error instanceof AppError ? error.statusCode : 500).json({ error: details });
    }
  });

  // Fields are joined with the ASCII unit separator so pipes cannot break parsing.
  const GIT_LOG_PRETTY_FORMAT = '%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%ad%x1f%s';

  // Get recent commits (across all branches, in graph order)
  router.get('/commits', async (req: Request, res: Response) => {
    const project = readQueryString(req.query.project);
    const limit = readQueryString(req.query.limit) ?? '10';

    if (!project) {
      res.status(400).json({ error: 'Project id is required' });
      return;
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        readQueryString(req.query.path),
        (candidate) => fs.realpath(candidate),
      );
      await validateGitRepository(projectPath);
      const parsedLimit = Number.parseInt(limit, 10);
      const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0
        ? Math.min(parsedLimit, 100)
        : 10;

      const { stdout } = await spawnAsync(
        'git',
        [
          'log',
          '--branches',
          '--remotes',
          '--tags',
          '--topo-order',
          '--shortstat',
          `--pretty=format:${GIT_LOG_PRETTY_FORMAT}`,
          '--date=iso-strict',
          '-n', String(safeLimit),
        ],
        { cwd: projectPath },
      );

      res.json({ commits: parseGitLogWithStats(stdout) });
    } catch (error) {
      console.error('Git commits error:', error);
      if (error instanceof AppError && error.code === 'INVALID_GIT_STATUS_PATH') {
        res.status(error.statusCode).json({ error: error.message });
        return;
      }
      res.json({ error: getErrorMessage(error) });
    }
  });

  // Fetch from remote (using smart remote detection)
  router.post('/fetch', async (req: Request, res: Response) => {
    const body = readBodyRecord(req);
    const project = typeof body.project === 'string' ? body.project : '';

    if (!project) {
      res.status(400).json({ error: 'Project id is required' });
      return;
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);

      const branch = await getCurrentBranchName(projectPath);

      let remoteName = 'origin';
      try {
        const { stdout } = await spawnAsync('git', ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], { cwd: projectPath });
        remoteName = stdout.trim().split('/')[0];
      } catch {
        console.log('No upstream configured, using origin as fallback');
      }

      validateRemoteName(remoteName);
      const { stdout } = await spawnAsync('git', ['fetch', remoteName], { cwd: projectPath });

      res.json({ success: true, output: stdout || 'Fetch completed successfully', remoteName });
    } catch (error) {
      console.error('Git fetch error:', error);
      const message = getErrorMessage(error);
      res.status(500).json({
        error: 'Fetch failed',
        details: message.includes('Could not resolve hostname')
          ? 'Unable to connect to remote repository. Check your internet connection.'
          : message.includes('fatal: \'origin\' does not appear to be a git repository')
          ? 'No remote repository configured. Add a remote with: git remote add origin <url>'
          : message,
      });
    }
  });

  // Pull from remote (fetch + merge using smart remote detection)
  router.post('/pull', async (req: Request, res: Response) => {
    const body = readBodyRecord(req);
    const project = typeof body.project === 'string' ? body.project : '';

    if (!project) {
      res.status(400).json({ error: 'Project id is required' });
      return;
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);

      const branch = await getCurrentBranchName(projectPath);

      let remoteName = 'origin';
      let remoteBranch = branch;
      try {
        const { stdout } = await spawnAsync('git', ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], { cwd: projectPath });
        const tracking = stdout.trim();
        remoteName = tracking.split('/')[0];
        remoteBranch = tracking.split('/').slice(1).join('/');
      } catch {
        console.log('No upstream configured, using origin/branch as fallback');
      }

      validateRemoteName(remoteName);
      validateBranchName(remoteBranch);
      const { stdout } = await spawnAsync('git', ['pull', remoteName, remoteBranch], { cwd: projectPath });

      res.json({
        success: true,
        output: stdout || 'Pull completed successfully',
        remoteName,
        remoteBranch,
      });
    } catch (error) {
      console.error('Git pull error:', error);
      const message = getErrorMessage(error);

      let errorMessage = 'Pull failed';
      let details = message;

      if (message.includes('CONFLICT')) {
        errorMessage = 'Merge conflicts detected';
        details = 'Pull created merge conflicts. Please resolve conflicts manually in the editor, then commit the changes.';
      } else if (message.includes('Please commit your changes or stash them')) {
        errorMessage = 'Uncommitted changes detected';
        details = 'Please commit or stash your local changes before pulling.';
      } else if (message.includes('Could not resolve hostname')) {
        errorMessage = 'Network error';
        details = 'Unable to connect to remote repository. Check your internet connection.';
      } else if (message.includes('fatal: \'origin\' does not appear to be a git repository')) {
        errorMessage = 'Remote not configured';
        details = 'No remote repository configured. Add a remote with: git remote add origin <url>';
      } else if (message.includes('diverged')) {
        errorMessage = 'Branches have diverged';
        details = 'Your local branch and remote branch have diverged. Consider fetching first to review changes.';
      }

      res.status(500).json({
        error: errorMessage,
        details,
      });
    }
  });

  // Push commits to remote repository
  router.post('/push', async (req: Request, res: Response) => {
    const body = readBodyRecord(req);
    const project = typeof body.project === 'string' ? body.project : '';

    if (!project) {
      res.status(400).json({ error: 'Project id is required' });
      return;
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);

      const branch = await getCurrentBranchName(projectPath);

      let remoteName = 'origin';
      let remoteBranch = branch;
      try {
        const { stdout } = await spawnAsync('git', ['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], { cwd: projectPath });
        const tracking = stdout.trim();
        remoteName = tracking.split('/')[0];
        remoteBranch = tracking.split('/').slice(1).join('/');
      } catch {
        console.log('No upstream configured, using origin/branch as fallback');
      }

      validateRemoteName(remoteName);
      validateBranchName(remoteBranch);
      const { stdout } = await spawnAsync('git', ['push', remoteName, remoteBranch], { cwd: projectPath });

      res.json({
        success: true,
        output: stdout || 'Push completed successfully',
        remoteName,
        remoteBranch,
      });
    } catch (error) {
      console.error('Git push error:', error);
      const message = getErrorMessage(error);

      let errorMessage = 'Push failed';
      let details = message;

      if (message.includes('rejected')) {
        errorMessage = 'Push rejected';
        details = 'The remote has newer commits. Pull first to merge changes before pushing.';
      } else if (message.includes('non-fast-forward')) {
        errorMessage = 'Non-fast-forward push';
        details = 'Your branch is behind the remote. Pull the latest changes first.';
      } else if (message.includes('Could not resolve hostname')) {
        errorMessage = 'Network error';
        details = 'Unable to connect to remote repository. Check your internet connection.';
      } else if (message.includes('fatal: \'origin\' does not appear to be a git repository')) {
        errorMessage = 'Remote not configured';
        details = 'No remote repository configured. Add a remote with: git remote add origin <url>';
      } else if (message.includes('Permission denied')) {
        errorMessage = 'Authentication failed';
        details = 'Permission denied. Check your credentials or SSH keys.';
      } else if (message.includes('no upstream branch')) {
        errorMessage = 'No upstream branch';
        details = 'No upstream branch configured. Use: git push --set-upstream origin <branch>';
      }

      res.status(500).json({
        error: errorMessage,
        details,
      });
    }
  });

  return router;
}
