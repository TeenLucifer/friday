import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeConfigDir } from '@/shared/cli-paths.js';

type ClaudeConfigPathOptions = { homeDir?: string; env?: NodeJS.ProcessEnv; claudeConfigDir?: string };

function resolveEffectiveClaudeConfigDir(options: ClaudeConfigPathOptions = {}): string {
  if (options.claudeConfigDir?.trim()) {
    return path.resolve(options.claudeConfigDir.trim());
  }
  const env = options.env ?? process.env;
  const homeDir = options.homeDir?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  return resolveClaudeConfigDir({ env, homeDir });
}

/**
 * Encodes a working directory path into Claude Code's `~/.claude/projects/<encoded-cwd>`
 * directory name (matching Claude CLI's non-alphanumeric -> `-` replacement).
 */
export function encodeClaudeProjectDirName(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Returns candidate `~/.claude/projects/<encoded-cwd>` directories for `cwd`
 * (covering symlinked paths such as macOS `/var` -> `/private/var`).
 */
export function resolveClaudeProjectDirs(
  cwd: string,
  options: ClaudeConfigPathOptions = {},
): string[] {
  if (typeof cwd !== 'string' || !cwd.trim()) {
    return [];
  }
  const projectsRoot = path.join(resolveEffectiveClaudeConfigDir(options), 'projects');
  const resolved = path.resolve(cwd);
  const candidates = new Set<string>([path.join(projectsRoot, encodeClaudeProjectDirName(resolved))]);
  try {
    const real = fs.realpathSync(resolved);
    if (real !== resolved) {
      candidates.add(path.join(projectsRoot, encodeClaudeProjectDirName(real)));
    }
  } catch {
    // Ignore realpath failures for non-existent directories.
  }
  return [...candidates];
}
