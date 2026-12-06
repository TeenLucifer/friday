import os from 'node:os';
import path from 'node:path';

import { AppError } from '@/shared/utils.js';

function expandHomePath(inputPath: string): string {
  const trimmed = inputPath.trim();
  if (trimmed === '~') {
    return os.homedir();
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/** Used by the Git routes to inspect a nested or externally linked repository without registering another conversation project. */
export async function resolveGitStatusPath(
  projectPath: string,
  requestedPath: string | undefined,
  realpath: (candidate: string) => Promise<string>,
): Promise<string> {
  if (!requestedPath) return projectPath;
  if (requestedPath.includes('\0')) {
    throw new AppError('Invalid git status path', { code: 'INVALID_GIT_STATUS_PATH', statusCode: 400 });
  }

  const expanded = expandHomePath(requestedPath);
  if (!expanded) return projectPath;

  // Explicit absolute paths (including `~/...`) refer directly to a repository on disk
  // and must not be joined onto or restricted to `projectPath` / `WORKBENCH_ROOT`.
  if (path.isAbsolute(expanded)) {
    return realpath(path.resolve(expanded));
  }

  const [root, target] = await Promise.all([realpath(projectPath), realpath(path.resolve(projectPath, expanded))]);
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new AppError('Git status path must be inside the project', { code: 'INVALID_GIT_STATUS_PATH', statusCode: 403 });
  }
  return target;
}
