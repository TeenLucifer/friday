import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getPathEnvKey } from '@/shared/cli-paths.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';

export const FRIDAY_SERVER_URL_ENV = 'FRIDAY_SERVER_URL';
export const FRIDAY_SESSION_ID_ENV = 'FRIDAY_SESSION_ID';
export const FRIDAY_AGENT_ID_ENV = 'FRIDAY_AGENT_ID';
export const FRIDAY_PEER_ID_ENV = 'FRIDAY_PEER_ID';
export const FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV = 'FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const VALID_PORT_MIN = 1;
const VALID_PORT_MAX = 65_535;
const DEFAULT_SERVER_PORT = 3001;

export type FridayCliEntrypointResolution = {
  mode: 'dist' | 'tsx';
  repoRoot: string;
  entryPath: string;
  tsconfigPath?: string;
  tsxCliPath?: string;
};

export type FridayCliBinPaths = {
  binDir: string;
  posixPath: string;
  cmdPath: string;
  executablePath: string;
};

export type EnsureFridayCliWrapperOptions = {
  dataDir?: string;
  platform?: NodeJS.Platform;
  execPath?: string;
  repoRoot?: string;
  existsSync?: (targetPath: string) => boolean;
};

export type EnsureFridayCliWrapperResult = FridayCliBinPaths & {
  entrypoint: FridayCliEntrypointResolution;
};

/** Returns true only when legacy host MCP registration / Claude `--mcp-config` opt-in is explicitly enabled. */
export function isLegacyMcpRegistrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV] === '1';
}

function parsePort(value: number | string | null | undefined): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= VALID_PORT_MIN && value <= VALID_PORT_MAX ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return parsed >= VALID_PORT_MIN && parsed <= VALID_PORT_MAX ? parsed : null;
  }
  return null;
}

/**
 * Resolves the loopback base URL of the local FRIDAY server (`http://127.0.0.1:<port>`).
 * Explicit `serverPort` takes precedence; otherwise inspects `FRIDAY_SERVER_URL`,
 * `FRIDAY_SERVER_PORT`, `SERVER_PORT`, and finally defaults to `3001`.
 */
export function resolveFridayServerUrl(options?: {
  serverPort?: number | string | null;
  env?: NodeJS.ProcessEnv;
}): string {
  const explicitPort = parsePort(options?.serverPort);
  if (explicitPort !== null) {
    return `http://127.0.0.1:${explicitPort}`;
  }
  const env = options?.env ?? process.env;
  const rawUrl = env[FRIDAY_SERVER_URL_ENV]?.trim();
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // Fall through to port-based loopback URL.
    }
  }
  const envPort =
    parsePort(env.FRIDAY_SERVER_PORT)
    ?? parsePort(env.SERVER_PORT)
    ?? DEFAULT_SERVER_PORT;
  return `http://127.0.0.1:${envPort}`;
}

function assertSafeScriptPath(label: string, targetPath: string): string {
  if (!targetPath || /[\0\r\n]/.test(targetPath)) {
    throw new Error(`Unsafe ${label} path for FRIDAY CLI wrapper`);
  }
  return targetPath;
}

function quotePosixSh(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function quoteWindowsCmd(value: string): string {
  if (value.includes('"')) {
    throw new Error('Windows CLI wrapper path must not contain double quotes');
  }
  return `"${value.replace(/%/g, '%%')}"`;
}

/**
 * Locates the FRIDAY CLI entrypoint for the managed wrapper:
 * 1. Prefers built `dist-server/server/modules/cli/cli.js` when present;
 * 2. Falls back in dev checkouts to `tsx --tsconfig server/tsconfig.json server/modules/cli/cli.ts`.
 */
export function resolveFridayCliEntrypoint(options?: {
  repoRoot?: string;
  platform?: NodeJS.Platform;
  existsSync?: (targetPath: string) => boolean;
}): FridayCliEntrypointResolution {
  const platform = options?.platform ?? process.platform;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const existsSync = options?.existsSync ?? fs.existsSync;

  const candidateRoots: string[] = [];
  if (options?.repoRoot?.trim()) {
    candidateRoots.push(options.repoRoot.trim());
  } else {
    let cursor = MODULE_DIR;
    for (let depth = 0; depth < 6; depth += 1) {
      candidateRoots.push(cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }

  for (const root of candidateRoots) {
    const distEntry = pathImpl.join(root, 'dist-server', 'server', 'modules', 'cli', 'cli.js');
    if (existsSync(distEntry)) {
      return {
        mode: 'dist',
        repoRoot: root,
        entryPath: distEntry,
      };
    }
    const devEntry = pathImpl.join(root, 'server', 'modules', 'cli', 'cli.ts');
    if (existsSync(devEntry)) {
      const tsconfigPath = pathImpl.join(root, 'server', 'tsconfig.json');
      const localTsxCli = pathImpl.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
      return {
        mode: 'tsx',
        repoRoot: root,
        entryPath: devEntry,
        tsconfigPath,
        ...(existsSync(localTsxCli) ? { tsxCliPath: localTsxCli } : {}),
      };
    }
  }

  const fallbackRoot = candidateRoots[0] ?? process.cwd();
  return {
    mode: 'dist',
    repoRoot: fallbackRoot,
    entryPath: pathImpl.join(fallbackRoot, 'dist-server', 'server', 'modules', 'cli', 'cli.js'),
  };
}

/** Pure path calculator for `<dataDir>/bin/friday` and `<dataDir>/bin/friday.cmd`. */
export function resolveFridayCliBinPaths(
  dataDir: string = resolveFridayDataDir(),
  platform: NodeJS.Platform = process.platform,
): FridayCliBinPaths {
  const binDir = path.join(dataDir, 'bin');
  const posixPath = path.join(binDir, 'friday');
  const cmdPath = path.join(binDir, 'friday.cmd');
  return {
    binDir,
    posixPath,
    cmdPath,
    executablePath: platform === 'win32' ? cmdPath : posixPath,
  };
}

/** Builds the POSIX `/bin/sh` wrapper script content (`exec` preserves exit code and stdio pipes). */
export function buildPosixFridayCliWrapperScript(
  execPath: string,
  entrypoint: FridayCliEntrypointResolution,
): string {
  const safeNode = assertSafeScriptPath('node', execPath);
  const safeEntry = assertSafeScriptPath('cli entry', entrypoint.entryPath);
  if (entrypoint.mode === 'dist') {
    return [
      '#!/bin/sh',
      `exec ${quotePosixSh(safeNode)} ${quotePosixSh(safeEntry)} "$@"`,
      '',
    ].join('\n');
  }
  const safeTsconfig = assertSafeScriptPath(
    'tsconfig',
    entrypoint.tsconfigPath ?? path.posix.join(entrypoint.repoRoot, 'server', 'tsconfig.json'),
  );
  if (entrypoint.tsxCliPath) {
    const safeTsx = assertSafeScriptPath('tsx cli', entrypoint.tsxCliPath);
    return [
      '#!/bin/sh',
      `exec ${quotePosixSh(safeNode)} ${quotePosixSh(safeTsx)} --tsconfig ${quotePosixSh(safeTsconfig)} ${quotePosixSh(safeEntry)} "$@"`,
      '',
    ].join('\n');
  }
  return [
    '#!/bin/sh',
    `exec tsx --tsconfig ${quotePosixSh(safeTsconfig)} ${quotePosixSh(safeEntry)} "$@"`,
    '',
  ].join('\n');
}

/**
 * Builds the Windows `friday.cmd` wrapper script using `DisableDelayedExpansion` so `!` / `&` / `%`
 * in caller arguments or paths are never corrupted by CMD expansion.
 */
export function buildWindowsFridayCliWrapperScript(
  execPath: string,
  entrypoint: FridayCliEntrypointResolution,
): string {
  const safeNode = assertSafeScriptPath('node', execPath);
  const safeEntry = assertSafeScriptPath('cli entry', entrypoint.entryPath);
  let invokeLine: string;
  if (entrypoint.mode === 'dist') {
    invokeLine = `${quoteWindowsCmd(safeNode)} ${quoteWindowsCmd(safeEntry)} %*`;
  } else {
    const safeTsconfig = assertSafeScriptPath(
      'tsconfig',
      entrypoint.tsconfigPath ?? path.win32.join(entrypoint.repoRoot, 'server', 'tsconfig.json'),
    );
    if (entrypoint.tsxCliPath) {
      const safeTsx = assertSafeScriptPath('tsx cli', entrypoint.tsxCliPath);
      invokeLine = `${quoteWindowsCmd(safeNode)} ${quoteWindowsCmd(safeTsx)} --tsconfig ${quoteWindowsCmd(safeTsconfig)} ${quoteWindowsCmd(safeEntry)} %*`;
    } else {
      invokeLine = `tsx --tsconfig ${quoteWindowsCmd(safeTsconfig)} ${quoteWindowsCmd(safeEntry)} %*`;
    }
  }
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    invokeLine,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

function ensurePrivateDirectoryNoSymlink(dirPath: string): void {
  const stat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (!stat) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    return;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Refusing unsafe symlink or non-directory CLI bin path: ${dirPath}`);
  }
}

function writeAtomicWrapperFile(filePath: string, content: string, mode: number, enforcePosixMode: boolean): void {
  const stat = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (stat) {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) {
      throw new Error(`Refusing unsafe CLI wrapper target: ${filePath}`);
    }
    const unchanged =
      stat.size === Buffer.byteLength(content, 'utf8')
      && fs.readFileSync(filePath, 'utf8') === content;
    if (unchanged) {
      if (enforcePosixMode && (stat.mode & 0o777) !== mode) {
        fs.chmodSync(filePath, mode);
      }
      return;
    }
  }

  const tempPath = path.join(path.dirname(filePath), `.friday-bin-${randomUUID()}.tmp`);
  const fd = fs.openSync(tempPath, 'wx', mode);
  try {
    try {
      fs.writeFileSync(fd, content, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    if (enforcePosixMode) {
      fs.chmodSync(tempPath, mode);
    }
    fs.renameSync(tempPath, filePath);
  } finally {
    fs.rmSync(tempPath, { force: true });
  }
}

/**
 * Ensures `<dataDir>/bin/friday` (POSIX `0700`) and `<dataDir>/bin/friday.cmd` (Windows) exist,
 * are up to date, and safely invoke the local FRIDAY CLI entrypoint without mutating host PATH or dotfiles.
 */
export function ensureFridayCliWrapperBin(
  options?: EnsureFridayCliWrapperOptions,
): EnsureFridayCliWrapperResult {
  const platform = options?.platform ?? process.platform;
  const dataDir = options?.dataDir?.trim() || resolveFridayDataDir();
  const execPath = options?.execPath?.trim() || process.execPath;
  const paths = resolveFridayCliBinPaths(dataDir, platform);
  const entrypoint = resolveFridayCliEntrypoint({
    repoRoot: options?.repoRoot,
    platform,
    existsSync: options?.existsSync,
  });

  ensurePrivateDirectoryNoSymlink(dataDir);
  ensurePrivateDirectoryNoSymlink(paths.binDir);

  const enforcePosixMode = process.platform !== 'win32';
  if (platform === 'win32') {
    const cmdContent = buildWindowsFridayCliWrapperScript(execPath, entrypoint);
    writeAtomicWrapperFile(paths.cmdPath, cmdContent, 0o700, false);
    // Also provide POSIX `friday` shim for Git Bash / MSYS2 shells on Windows.
    const shContent = buildPosixFridayCliWrapperScript(execPath, entrypoint);
    writeAtomicWrapperFile(paths.posixPath, shContent, 0o700, enforcePosixMode);
  } else {
    const shContent = buildPosixFridayCliWrapperScript(execPath, entrypoint);
    writeAtomicWrapperFile(paths.posixPath, shContent, 0o700, enforcePosixMode);
  }

  return {
    ...paths,
    entrypoint,
  };
}

function normalizePathEntryForDedup(entry: string, platform: NodeJS.Platform): string {
  const trimmed = entry.trim().replace(/^"(.*)"$/, '$1');
  if (!trimmed) return '';
  const withoutTrailing = trimmed.replace(/[\\/]+$/, '') || trimmed;
  return platform === 'win32' ? withoutTrailing.toLowerCase() : withoutTrailing;
}

/**
 * Prepends `binDir` strictly to the front of `PATH` (preserving Windows case-insensitive `Path` key
 * and deduplicating any existing occurrence) and returns a new env copy.
 */
export function prependPathEnv(
  env: NodeJS.ProcessEnv,
  binDir: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const cleanDir = binDir.trim();
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (!cleanDir) return nextEnv;

  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = getPathEnvKey(nextEnv);
  const rawExisting = nextEnv[pathKey] ?? '';
  if (platform === 'win32') {
    for (const key of Object.keys(nextEnv)) {
      if (key !== pathKey && key.toLowerCase() === 'path') {
        delete nextEnv[key];
      }
    }
  }
  const targetNorm = normalizePathEntryForDedup(cleanDir, platform);
  const existingEntries = rawExisting
    .split(sep)
    .map((segment) => segment.trim())
    .filter((segment) => {
      if (!segment) return false;
      return normalizePathEntryForDedup(segment, platform) !== targetNorm;
    });

  nextEnv[pathKey] = [cleanDir, ...existingEntries].join(sep);
  return nextEnv;
}

export type BuildManagedAgentCliEnvOptions = {
  baseEnv: NodeJS.ProcessEnv;
  serverPort?: number | string | null;
  sessionId?: string | null;
  agentId?: string | null;
  peerId?: string | null;
  dataDir?: string;
  platform?: NodeJS.Platform;
  execPath?: string;
  repoRoot?: string;
};

/**
 * Strips ambient parent-process FRIDAY CLI actor metadata vars so unmanaged shells
 * (such as `plain-shell`) never inherit another agent's session/identity context.
 */
export function stripAmbientFridayActorEnv(env: Record<string, string | undefined>): void {
  delete env[FRIDAY_SERVER_URL_ENV];
  delete env[FRIDAY_SESSION_ID_ENV];
  delete env[FRIDAY_AGENT_ID_ENV];
  delete env[FRIDAY_PEER_ID_ENV];
}

/**
 * Ensures `<dataDir>/bin/friday` (and `friday.cmd` on Windows) exists, prepends `<dataDir>/bin`
 * to `PATH`, and injects `FRIDAY_SERVER_URL`, `FRIDAY_SESSION_ID`, `FRIDAY_AGENT_ID`, and
 * `FRIDAY_PEER_ID` for managed coding-agent subprocesses.
 */
export function buildManagedAgentCliEnv(options: BuildManagedAgentCliEnvOptions): {
  env: NodeJS.ProcessEnv;
  binDir: string;
  executablePath: string;
} {
  const platform = options.platform ?? os.platform();
  const dataDir = options.dataDir?.trim() || resolveFridayDataDir();
  let paths = resolveFridayCliBinPaths(dataDir, platform);
  try {
    paths = ensureFridayCliWrapperBin({
      dataDir,
      platform,
      execPath: options.execPath,
      repoRoot: options.repoRoot,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[WARN] Shell: failed to ensure managed friday CLI wrapper in ${paths.binDir}: ${message}`);
  }

  const nextEnv = prependPathEnv(options.baseEnv, paths.binDir, platform);
  nextEnv[FRIDAY_SERVER_URL_ENV] = resolveFridayServerUrl({
    serverPort: options.serverPort,
    env: options.baseEnv,
  });

  const cleanSessionId = options.sessionId?.trim();
  if (cleanSessionId) {
    nextEnv[FRIDAY_SESSION_ID_ENV] = cleanSessionId;
  } else {
    delete nextEnv[FRIDAY_SESSION_ID_ENV];
  }

  const cleanAgentId = options.agentId?.trim();
  if (cleanAgentId) {
    nextEnv[FRIDAY_AGENT_ID_ENV] = cleanAgentId;
  } else {
    delete nextEnv[FRIDAY_AGENT_ID_ENV];
  }

  const cleanPeerId = options.peerId?.trim();
  if (cleanPeerId) {
    nextEnv[FRIDAY_PEER_ID_ENV] = cleanPeerId;
  } else {
    delete nextEnv[FRIDAY_PEER_ID_ENV];
  }

  return {
    env: nextEnv,
    binDir: paths.binDir,
    executablePath: paths.executablePath,
  };
}
