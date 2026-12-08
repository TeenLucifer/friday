import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Expands a leading `~`, `~/...`, or `~\...` path segment against `homeDir`
 * (defaults to `os.homedir()`). Leaves all other paths unchanged.
 */
export function expandHomePath(inputPath: string, homeDir: string = os.homedir()): string {
  const trimmed = inputPath.trim();
  if (!trimmed) {
    return trimmed;
  }
  if (trimmed === '~') {
    return homeDir;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Returns true when `candidatePath` is equal to `rootPath` or nested strictly
 * beneath it (after lexical `path.resolve` normalization). Rejects `..` escapes
 * and sibling prefix collisions such as `/root-other` vs `/root`.
 */
export function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  if (!candidatePath || !rootPath) {
    return false;
  }

  const resolvedRoot = path.resolve(rootPath);
  const resolvedCandidate = path.resolve(candidatePath);

  const normalizedRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normalizedCandidate =
    process.platform === 'win32' ? resolvedCandidate.toLowerCase() : resolvedCandidate;

  const relative = path.relative(normalizedRoot, normalizedCandidate);
  if (relative === '') {
    return true;
  }

  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

export type WriteFileAtomicallyOptions = {
  encoding?: BufferEncoding;
  mode?: number;
};

/**
 * Atomically writes `content` to `filePath` by staging into a sibling temp file
 * in the same directory and renaming it into place. Creates parent directories
 * automatically and cleans up the staging file on error.
 */
export async function writeFileAtomically(
  filePath: string,
  content: string | Uint8Array,
  options: WriteFileAtomicallyOptions = {},
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const base = path.basename(filePath);
  const tempPath = path.join(
    dir,
    `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );

  try {
    if (typeof content === 'string') {
      await fs.writeFile(tempPath, content, {
        encoding: options.encoding ?? 'utf8',
        mode: options.mode,
      });
    } else {
      await fs.writeFile(tempPath, content, { mode: options.mode });
    }
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

/**
 * Resolves a human-friendly display name for a project directory by reading
 * `package.json#name` when present and falling back to the directory basename.
 */
export async function generateProjectDisplayName(
  projectName: string,
  actualProjectDir: string | null = null,
): Promise<string> {
  const projectPath = actualProjectDir || projectName.replace(/-/g, '/');

  try {
    const packageJsonPath = path.join(projectPath, 'package.json');
    const packageData = await fs.readFile(packageJsonPath, 'utf8');
    const packageJson = JSON.parse(packageData) as { name?: string };
    if (packageJson.name) {
      return packageJson.name;
    }
  } catch {
    // Fall back to path-based naming if package.json doesn't exist or can't be read.
  }

  if (projectPath.startsWith('/')) {
    const parts = projectPath.split('/').filter(Boolean);
    return parts[parts.length - 1] || projectPath;
  }

  return projectPath;
}
