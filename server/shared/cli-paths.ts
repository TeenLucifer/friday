import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type ResolveCliPathOptions = {
  /** Override home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Override environment variables map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
};

export type BuildAugmentedCliEnvOptions = {
  /** Override base environment map (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Override home directory (defaults to `os.homedir()`). */
  homeDir?: string;
  /** Override platform (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Prioritize existing user npm global bin directories ahead of other PATH entries. */
  prioritizeNpmGlobal?: boolean;
};

function readTrimmedEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readCaseInsensitiveEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const target = key.toLowerCase();
  const matchedKey = Object.keys(env).find((entry) => entry.toLowerCase() === target);
  return matchedKey ? env[matchedKey] : undefined;
}

/**
 * Resolves the canonical FRIDAY workbench root directory.
 *
 * Priority: `WORKBENCH_ROOT` -> `WORKSPACES_ROOT` -> `path.join(homeDir, 'workbench')`.
 */
export function resolveWorkbenchRoot(options: ResolveCliPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = readTrimmedEnv(env, 'WORKBENCH_ROOT') || readTrimmedEnv(env, 'WORKSPACES_ROOT');
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolvedHome, 'workbench');
}

/**
 * Resolves the Claude Code configuration directory (`CLAUDE_CONFIG_DIR` or `~/.claude`).
 */
export function resolveClaudeConfigDir(options: ResolveCliPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = readTrimmedEnv(env, 'CLAUDE_CONFIG_DIR');
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolvedHome, '.claude');
}

/**
 * Resolves the Codex CLI home directory (`CODEX_HOME` or `~/.codex`).
 */
export function resolveCodexHomeDir(options: ResolveCliPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = readTrimmedEnv(env, 'CODEX_HOME');
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolvedHome, '.codex');
}

/**
 * Resolves the Antigravity (AGY) CLI data directory (`ANTIGRAVITY_CLI_DIR` or `~/.gemini/antigravity-cli`).
 */
export function resolveAgyDataDir(options: ResolveCliPathOptions = {}): string {
  const env = options.env ?? process.env;
  const override = readTrimmedEnv(env, 'ANTIGRAVITY_CLI_DIR');
  if (override) {
    return path.resolve(override);
  }
  const resolvedHome = path.resolve(options.homeDir ?? os.homedir());
  return path.join(resolvedHome, '.gemini', 'antigravity-cli');
}

/** Returns the active PATH environment variable key (preserving Windows `Path` casing when present). */
export function getPathEnvKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') || 'PATH';
}

/** Returns true when `filePath` is an existing regular file executable on `platform`. */
export function isExecutableFile(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns true when any command in `commands` resolves to an executable file
 * in `env.PATH` (or `env.Path` + `PATHEXT` on Windows).
 */
export function isCommandInPath(
  commands: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rawPath = platform === 'win32'
    ? (env.Path ?? env.PATH ?? '')
    : (env.PATH ?? '');
  if (!rawPath) return false;

  const delimiter = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  if (pathDirs.length === 0) return false;

  const winExts = platform === 'win32'
    ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [''];

  for (const dir of pathDirs) {
    for (const command of commands) {
      if (platform === 'win32') {
        const hasExt = path.extname(command).length > 0;
        const candidates = hasExt ? [command] : [command, ...winExts.map((ext) => `${command}${ext}`)];
        for (const candidate of candidates) {
          if (isExecutableFile(path.join(dir, candidate), platform)) {
            return true;
          }
        }
      } else if (isExecutableFile(path.join(dir, command), platform)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Builds a process environment with common CLI binary directories guaranteed on PATH
 * (for launchd / desktop app shells where `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`
 * may be omitted), and optionally prioritizes existing user npm global bin entries.
 */
export function buildAugmentedCliEnv(options: BuildAugmentedCliEnvOptions = {}): NodeJS.ProcessEnv {
  const baseEnv = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const platform = options.platform ?? process.platform;
  const isWin32 = platform === 'win32';
  const delimiter = isWin32 ? ';' : ':';
  const pathImpl = isWin32 ? path.win32 : path.posix;
  const homeDir = options.homeDir ?? os.homedir();
  const pathKey = getPathEnvKey(env);
  const currentPath = env[pathKey] || '';
  let entries = currentPath.split(delimiter).filter(Boolean);

  const normalize = (entry: string) => (isWin32 ? entry.toLowerCase() : entry);

  if (options.prioritizeNpmGlobal && entries.length > 0) {
    const npmPrefix = readCaseInsensitiveEnv(env, 'npm_config_prefix');
    const appData = readCaseInsensitiveEnv(env, 'APPDATA');
    const candidates = [
      npmPrefix || '',
      npmPrefix ? pathImpl.join(npmPrefix, 'bin') : '',
      appData ? pathImpl.join(appData, 'npm') : '',
      pathImpl.join(homeDir, 'AppData', 'Roaming', 'npm'),
      pathImpl.join(homeDir, '.npm-global', 'bin'),
    ].filter(Boolean);

    const normalizedEntries = entries.map(normalize);
    const preferred = candidates.filter((candidate, idx) => (
      candidates.indexOf(candidate) === idx
      && normalizedEntries.includes(normalize(candidate))
    ));

    if (preferred.length > 0) {
      const normalizedPreferred = new Set(preferred.map(normalize));
      entries = [
        ...preferred,
        ...entries.filter((entry) => !normalizedPreferred.has(normalize(entry))),
      ];
    }
  }

  if (!isWin32) {
    const extraDirs = [
      pathImpl.join(homeDir, '.local', 'bin'),
      pathImpl.join(homeDir, '.opencode', 'bin'),
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      pathImpl.join(homeDir, '.cargo', 'bin'),
    ];
    for (const dir of extraDirs) {
      if (!entries.includes(dir)) {
        entries.push(dir);
      }
    }
  }

  if (entries.length > 0) {
    env[pathKey] = entries.join(delimiter);
  }
  return env;
}
