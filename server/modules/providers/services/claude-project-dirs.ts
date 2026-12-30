import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { listAllClaudeConfigDirs } from '@/shared/cli-paths.js';

type ClaudeConfigPathOptions = {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  claudeConfigDir?: string;
  dataDir?: string;
};

function resolveEffectiveClaudeConfigDirs(options: ClaudeConfigPathOptions = {}): string[] {
  if (options.claudeConfigDir?.trim()) {
    return [path.resolve(options.claudeConfigDir.trim())];
  }
  const env = options.env ?? process.env;
  const homeDir = options.homeDir?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return listAllClaudeConfigDirs({
    env,
    homeDir,
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
  });
}

/**
 * Encodes a working directory path into Claude Code's `~/.claude/projects/<encoded-cwd>`
 * directory name (matching Claude CLI's non-alphanumeric -> `-` replacement).
 */
export function encodeClaudeProjectDirName(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Returns candidate `<claudeConfigDir>/projects/<encoded-cwd>` directories for `cwd`
 * across both the default `~/.claude` and all FRIDAY-managed isolated Claude account directories
 * (covering symlinked paths such as macOS `/var` -> `/private/var`).
 */
export function resolveClaudeProjectDirs(
  cwd: string,
  options: ClaudeConfigPathOptions = {},
): string[] {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return [];
  }
  const resolved = path.resolve(cwd);
  let real: string | null = null;
  try {
    const candidate = fs.realpathSync(resolved);
    if (candidate !== resolved) {
      real = candidate;
    }
  } catch {
    // Ignore realpath failures for non-existent directories.
  }

  const encodedResolved = encodeClaudeProjectDirName(resolved);
  const encodedReal = real ? encodeClaudeProjectDirName(real) : null;
  const candidates = new Set<string>();
  for (const configDir of resolveEffectiveClaudeConfigDirs(options)) {
    const projectsRoot = path.join(configDir, 'projects');
    candidates.add(path.join(projectsRoot, encodedResolved));
    if (encodedReal) {
      candidates.add(path.join(projectsRoot, encodedReal));
    }
  }
  return [...candidates];
}
