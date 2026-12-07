// @ts-nocheck -- temporary while Git workflows are extracted into the injected service.
import path from 'path';

import express from 'express';

import { resolveGitStatusPath } from '@/modules/git/git-status-path.service.js';
import { AppError, getGitErrorDetails } from '@/shared/utils.js';

import { parseGitLogWithStats, parseGitStatusOutput } from './git-parsing.service.js';

type GitRouterDependencies = {
  fileSystem: typeof import('node:fs/promises');
  spawnProcess: typeof import('cross-spawn').default;
  resolveProjectPathById(projectId: string): string | null;
};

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
  const router = express.Router();

  function spawnAsync(command, args, options = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        ...options,
        shell: false,
      });

      let stdout = '';
      let stderr = '';

      child.stdout.on('data', (data) => {
        stdout += data.toString();
      });

      child.stderr.on('data', (data) => {
        stderr += data.toString();
      });

      child.on('error', (error) => {
        reject(error);
      });

      child.on('close', (code) => {
        if (code === 0) {
          resolve({ stdout, stderr });
          return;
        }

        const error = new Error(`Command failed: ${command} ${args.join(' ')}`);
        error.code = code;
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      });
    });
  }

  function validateBranchName(branch) {
    if (!/^[a-zA-Z0-9._\/-]+$/.test(branch)) {
      throw new Error('Invalid branch name');
    }
    return branch;
  }

  function validateFilePath(file, projectPath) {
    return validateGitFilePath(file, projectPath);
  }

  function validateRemoteName(remote) {
    if (!/^[a-zA-Z0-9._-]+$/.test(remote)) {
      throw new Error('Invalid remote name');
    }
    return remote;
  }

  function validateProjectPath(projectPath) {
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

  async function getActualProjectPath(projectId) {
    const projectPath = await projectsDb.getProjectPathById(projectId);
    if (!projectPath) {
      throw new Error(`Unable to resolve project path for "${projectId}"`);
    }
    return validateProjectPath(projectPath);
  }

  async function validateGitRepository(projectPath) {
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

  function isMissingHeadRevisionError(error) {
    const errorDetails = getGitErrorDetails(error).toLowerCase();
    return errorDetails.includes('unknown revision')
      || errorDetails.includes('ambiguous argument')
      || errorDetails.includes('needed a single revision')
      || errorDetails.includes('bad revision');
  }

  async function getCurrentBranchName(projectPath) {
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

  async function repositoryHasCommits(projectPath) {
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

  async function getRepositoryRootPath(projectPath) {
    const { stdout } = await spawnAsync('git', ['rev-parse', '--show-toplevel'], { cwd: projectPath });
    return stdout.trim();
  }

  function normalizeRepositoryRelativeFilePath(filePath) {
    return String(filePath)
      .replace(/\\/g, '/')
      .replace(/^\.\/+/, '')
      .replace(/^\/+/, '')
      .trim();
  }

  function parseStatusFilePaths(statusOutput) {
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

  function buildFilePathCandidates(projectPath, repositoryRootPath, filePath) {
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

  async function resolveRepositoryFilePath(projectPath, filePath) {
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

  // Get Git status for a project; parsing is isolated in git-parsing.service.ts.
  router.get('/status', async (req, res) => {
    const { project } = req.query;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        typeof req.query.path === 'string' ? req.query.path : undefined,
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
      res.json({
        error: isNotGitRepository ? 'Not a git repository' : 'Git operation failed',
        details: isNotGitRepository ? error.message : `Failed to get git status: ${error.message}`,
        notGitRepository: isNotGitRepository,
      });
    }
  });

  // Get file content with diff information for CodeEditor
  router.get('/file-with-diff', async (req, res) => {
    const { project, file } = req.query;

    if (!project || !file) {
      return res.status(400).json({ error: 'Project id and file path are required' });
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        typeof req.query.path === 'string' ? req.query.path : undefined,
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
          return res.status(400).json({ error: 'Cannot show diff for directories' });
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
      res.json({ error: error.message });
    }
  });

  // Get list of branches
  router.get('/branches', async (req, res) => {
    const { project } = req.query;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        typeof req.query.path === 'string' ? req.query.path : undefined,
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
      res.json({ error: error.message });
    }
  });

  // Checkout branch
  router.post('/checkout', async (req, res) => {
    const { project, branch, path: requestedPath } = req.body;

    if (!project || !branch) {
      return res.status(400).json({ error: 'Project id and branch are required' });
    }

    try {
      const projectPath = await resolveGitStatusPath(
        await getActualProjectPath(project),
        typeof requestedPath === 'string' ? requestedPath : undefined,
        (candidate) => fs.realpath(candidate),
      );

      validateBranchName(branch);
      const { stdout } = await spawnAsync('git', ['checkout', branch], { cwd: projectPath });

      res.json({ success: true, output: stdout });
    } catch (error) {
      console.error('Git checkout error:', error);
      const details = typeof error.stderr === 'string' && error.stderr.trim()
        ? error.stderr.trim()
        : error.message;
      res.status(error instanceof AppError ? error.statusCode : 500).json({ error: details });
    }
  });

  // Fields are joined with the ASCII unit separator so pipes cannot break parsing.
  const GIT_LOG_PRETTY_FORMAT = '%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%ad%x1f%s';

  // Get recent commits (across all branches, in graph order)
  router.get('/commits', async (req, res) => {
    const { project, limit = 10 } = req.query;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
    }

    try {
      const projectPath = await getActualProjectPath(project);
      await validateGitRepository(projectPath);
      const parsedLimit = Number.parseInt(String(limit), 10);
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
      res.json({ error: error.message });
    }
  });

  // Fetch from remote (using smart remote detection)
  router.post('/fetch', async (req, res) => {
    const { project } = req.body;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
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
      res.status(500).json({
        error: 'Fetch failed',
        details: error.message.includes('Could not resolve hostname')
          ? 'Unable to connect to remote repository. Check your internet connection.'
          : error.message.includes('fatal: \'origin\' does not appear to be a git repository')
          ? 'No remote repository configured. Add a remote with: git remote add origin <url>'
          : error.message,
      });
    }
  });

  // Pull from remote (fetch + merge using smart remote detection)
  router.post('/pull', async (req, res) => {
    const { project } = req.body;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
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

      let errorMessage = 'Pull failed';
      let details = error.message;

      if (error.message.includes('CONFLICT')) {
        errorMessage = 'Merge conflicts detected';
        details = 'Pull created merge conflicts. Please resolve conflicts manually in the editor, then commit the changes.';
      } else if (error.message.includes('Please commit your changes or stash them')) {
        errorMessage = 'Uncommitted changes detected';
        details = 'Please commit or stash your local changes before pulling.';
      } else if (error.message.includes('Could not resolve hostname')) {
        errorMessage = 'Network error';
        details = 'Unable to connect to remote repository. Check your internet connection.';
      } else if (error.message.includes('fatal: \'origin\' does not appear to be a git repository')) {
        errorMessage = 'Remote not configured';
        details = 'No remote repository configured. Add a remote with: git remote add origin <url>';
      } else if (error.message.includes('diverged')) {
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
  router.post('/push', async (req, res) => {
    const { project } = req.body;

    if (!project) {
      return res.status(400).json({ error: 'Project id is required' });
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

      let errorMessage = 'Push failed';
      let details = error.message;

      if (error.message.includes('rejected')) {
        errorMessage = 'Push rejected';
        details = 'The remote has newer commits. Pull first to merge changes before pushing.';
      } else if (error.message.includes('non-fast-forward')) {
        errorMessage = 'Non-fast-forward push';
        details = 'Your branch is behind the remote. Pull the latest changes first.';
      } else if (error.message.includes('Could not resolve hostname')) {
        errorMessage = 'Network error';
        details = 'Unable to connect to remote repository. Check your internet connection.';
      } else if (error.message.includes('fatal: \'origin\' does not appear to be a git repository')) {
        errorMessage = 'Remote not configured';
        details = 'No remote repository configured. Add a remote with: git remote add origin <url>';
      } else if (error.message.includes('Permission denied')) {
        errorMessage = 'Authentication failed';
        details = 'Permission denied. Check your credentials or SSH keys.';
      } else if (error.message.includes('no upstream branch')) {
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
