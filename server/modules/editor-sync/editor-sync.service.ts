import { execFile } from 'node:child_process';
import { promises as fsPromises } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { buildAugmentedCliEnv, resolveWorkbenchRoot } from '@/shared/cli-paths.js';
import { AppError } from '@/shared/utils.js';
import {
  buildEditorIpcAddress,
  sanitizeSyncSessionId,
  validateEditorSyncPath,
  type EditorSyncPathPolicyOptions,
} from '@/modules/editor-sync/editor-sync.path-policy.js';
import type {
  EditorCapabilities,
  EditorSyncSessionRecord,
  PrepareEditorSyncInput,
  PrepareEditorSyncResult,
} from '@/modules/editor-sync/editor-sync.types.js';

const CAPABILITY_CACHE_TTL_MS = 15_000;
const PROBE_TIMEOUT_MS = 2_500;
const MAX_STORED_SESSIONS = 128;

export type ProbeBinaryResult = {
  installed: boolean;
  version?: string;
  executablePath?: string;
};

export type ProbeBinaryFn = (
  binary: 'nvim' | 'vim',
  env: NodeJS.ProcessEnv,
) => Promise<ProbeBinaryResult>;

export type EditorSyncServiceOptions = {
  workbenchRoot?: string;
  isLegacyWorkbench?: boolean;
  fridayDataDir?: string;
  extraAllowedRoots?: string[];
  getExtraAllowedRoots?: () => readonly string[];
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  probeBinary?: ProbeBinaryFn;
  capabilityCacheTtlMs?: number;
};

/**
 * Returns ordered candidate executables for `nvim` / `vim` across macOS, Linux (including
 * systemd services whose PATH lacks `~/.local/bin`), and Windows (`Program Files` / `LOCALAPPDATA`).
 */
export function listEditorBinaryCandidates(
  binary: 'nvim' | 'vim',
  options: { platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || path.win32.join(homeDir, 'AppData', 'Local');
    if (binary === 'nvim') {
      return [
        'nvim',
        'C:\\Program Files\\Neovim\\bin\\nvim.exe',
        path.win32.join(localAppData, 'Programs', 'Neovim', 'bin', 'nvim.exe'),
        path.win32.join(homeDir, 'scoop', 'shims', 'nvim.exe'),
      ];
    }
    return [
      'vim',
      'C:\\Program Files\\Vim\\vim91\\vim.exe',
      'C:\\Program Files\\Git\\usr\\bin\\vim.exe',
    ];
  }

  return [
    binary,
    path.posix.join(homeDir, '.local', 'bin', binary),
    `/opt/homebrew/bin/${binary}`,
    `/usr/local/bin/${binary}`,
    `/usr/bin/${binary}`,
  ];
}

function execVersionProbe(
  executable: string,
  env: NodeJS.ProcessEnv,
): Promise<ProbeBinaryResult> {
  return new Promise((resolve) => {
    execFile(
      executable,
      ['--version'],
      {
        env,
        timeout: PROBE_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 256 * 1024,
      },
      (err, stdout) => {
        if (err) {
          resolve({ installed: false });
          return;
        }
        const firstLine = (stdout || '').split(/\r?\n/, 1)[0]?.trim() ?? '';
        const match = firstLine.match(/v?(\d+\.\d+(?:\.\d+)?)/i);
        resolve({
          installed: true,
          executablePath: executable,
          ...(match?.[1] ? { version: match[1] } : {}),
        });
      },
    );
  });
}

async function resolveExecutableOnPosixPath(
  binary: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const pathEnv = env.PATH || '';
  for (const dir of pathEnv.split(':')) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.posix.join(trimmed, binary);
    try {
      await fsPromises.access(candidate, fsPromises.constants.X_OK);
      return candidate;
    } catch {
      // Keep scanning PATH entries.
    }
  }
  return null;
}

function createDefaultProbeBinary(
  platform: NodeJS.Platform,
  homeDir: string,
): ProbeBinaryFn {
  return async (binary, env) => {
    const candidates = listEditorBinaryCandidates(binary, { platform, homeDir, env });
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      const probed = await execVersionProbe(candidate, env);
      if (probed.installed) {
        if (candidate === binary && platform !== 'win32') {
          const resolvedOnPath = await resolveExecutableOnPosixPath(binary, env);
          if (resolvedOnPath) {
            return { ...probed, executablePath: resolvedOnPath };
          }
        }
        return probed;
      }
    }
    return { installed: false };
  };
}

/** Escapes a single argument for POSIX sh/bash/zsh using single quotes (handles spaces, CJK, $, backticks). */
export function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Escapes a single argument for PowerShell using single quotes (`'` -> `''`). */
export function quotePowerShellArg(value: string): string {
  return `'${value.replace(/'/g, `''`)}'`;
}

function formatExecutableToken(executable: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    if (/[\s'"`$&|;()<>]/.test(executable)) {
      return `& ${quotePowerShellArg(executable)}`;
    }
    return executable;
  }
  if (/^[A-Za-z0-9._/@+-]+$/.test(executable)) {
    return executable;
  }
  return quotePosixArg(executable);
}

export function buildEditorLaunchCommand(options: {
  editor: 'nvim' | 'vim';
  executablePath?: string;
  filePath: string;
  line?: number;
  ipcAddress?: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const quote = platform === 'win32' ? quotePowerShellArg : quotePosixArg;
  const line =
    typeof options.line === 'number' && Number.isFinite(options.line) && options.line >= 1
      ? Math.trunc(options.line)
      : null;

  // Never pass `-u` so the user's own `init.lua` / `.vimrc` stays intact.
  const binaryToken = formatExecutableToken(options.executablePath?.trim() || options.editor, platform);
  const parts: string[] = [binaryToken];
  if (options.editor === 'nvim' && options.ipcAddress) {
    parts.push('--listen', quote(options.ipcAddress));
  }
  if (line !== null) {
    parts.push(`+${line}`);
  }
  parts.push(quote(options.filePath));
  return parts.join(' ');
}

async function isUnixSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const probe = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      probe.destroy();
      resolve(false);
    }, 150);

    probe.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      resolve(true);
    });

    probe.once('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      resolve(false);
    });
  });
}

async function cleanupStaleUnixSocket(socketPath: string): Promise<void> {
  try {
    await fsPromises.lstat(socketPath);
  } catch {
    return;
  }
  if (await isUnixSocketAlive(socketPath)) {
    return;
  }
  try {
    await fsPromises.unlink(socketPath);
  } catch {
    // Ignore concurrent cleanup race.
  }
}

export function createEditorSyncService(options: EditorSyncServiceOptions = {}) {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const workbenchRoot = options.workbenchRoot ?? resolveWorkbenchRoot({ env: options.env, homeDir });
  const probeBinary = options.probeBinary ?? createDefaultProbeBinary(platform, homeDir);
  const cacheTtlMs = options.capabilityCacheTtlMs ?? CAPABILITY_CACHE_TTL_MS;
  const pathPolicy: EditorSyncPathPolicyOptions = {
    workbenchRoot,
    isLegacyWorkbench: options.isLegacyWorkbench,
    fridayDataDir: options.fridayDataDir,
    extraAllowedRoots: options.extraAllowedRoots,
    getExtraAllowedRoots: options.getExtraAllowedRoots,
    homeDir,
    platform,
  };

  let cachedCapabilities: {
    value: EditorCapabilities;
    nvimExecutable?: string;
    vimExecutable?: string;
    expiresAt: number;
  } | null = null;
  const sessions = new Map<string, EditorSyncSessionRecord>();

  const rememberSession = (record: EditorSyncSessionRecord) => {
    sessions.set(record.syncSessionId, record);
    if (sessions.size > MAX_STORED_SESSIONS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey) sessions.delete(oldestKey);
    }
  };

  const probeCapabilitiesInternal = async (forceRefresh = false) => {
    const now = Date.now();
    if (!forceRefresh && cachedCapabilities && now < cachedCapabilities.expiresAt) {
      return cachedCapabilities;
    }
    const augmentedEnv = buildAugmentedCliEnv({
      env: options.env ?? process.env,
      homeDir,
      platform,
    });
    const [nvimProbe, vimProbe] = await Promise.all([
      probeBinary('nvim', augmentedEnv),
      probeBinary('vim', augmentedEnv),
    ]);
    const capabilities: EditorCapabilities = {
      nvim: nvimProbe.installed,
      ...(nvimProbe.version ? { nvimVersion: nvimProbe.version } : {}),
      vim: vimProbe.installed,
      platform,
      workbenchRoot,
    };
    cachedCapabilities = {
      value: capabilities,
      nvimExecutable: nvimProbe.executablePath,
      vimExecutable: vimProbe.executablePath,
      expiresAt: now + cacheTtlMs,
    };
    return cachedCapabilities;
  };

  const probeCapabilities = async (forceRefresh = false): Promise<EditorCapabilities> => {
    const entry = await probeCapabilitiesInternal(forceRefresh);
    return entry.value;
  };

  const prepareSession = async (input: PrepareEditorSyncInput): Promise<PrepareEditorSyncResult> => {
    const syncSessionId = sanitizeSyncSessionId(input.syncSessionId);
    if (!syncSessionId) {
      throw new AppError('Invalid syncSessionId', {
        code: 'INVALID_SYNC_SESSION_ID',
        statusCode: 400,
      });
    }

    const validation = await validateEditorSyncPath(input.filePath, pathPolicy);
    if (!validation.valid) {
      throw new AppError(validation.error, {
        code: validation.code,
        statusCode: validation.code === 'INVALID_FILE_PATH' ? 400 : 403,
      });
    }

    const normalizedPath = validation.resolvedPath;
    const probed = await probeCapabilitiesInternal(false);
    const capabilities = probed.value;
    const line =
      typeof input.line === 'number' && Number.isFinite(input.line) && input.line >= 1
        ? Math.trunc(input.line)
        : undefined;

    if (capabilities.nvim) {
      const ipcAddress = buildEditorIpcAddress(syncSessionId, platform);
      if (platform !== 'win32') {
        await cleanupStaleUnixSocket(ipcAddress);
      }
      const command = buildEditorLaunchCommand({
        editor: 'nvim',
        executablePath: probed.nvimExecutable,
        filePath: normalizedPath,
        line,
        ipcAddress,
        platform,
      });
      rememberSession({
        syncSessionId,
        editor: 'nvim',
        ipcAddress,
        normalizedPath,
        createdAt: Date.now(),
      });
      return {
        available: true,
        supportsJumpAck: true,
        supportsLivePreview: true,
        editor: 'nvim',
        command,
        ipcAddress,
        normalizedPath,
      };
    }

    if (capabilities.vim) {
      const command = buildEditorLaunchCommand({
        editor: 'vim',
        executablePath: probed.vimExecutable,
        filePath: normalizedPath,
        line,
        platform,
      });
      rememberSession({
        syncSessionId,
        editor: 'vim',
        normalizedPath,
        createdAt: Date.now(),
      });
      return {
        available: true,
        editor: 'vim',
        command,
        normalizedPath,
        hint: '当前节点仅安装了 Vim，未检测到 Neovim。',
      };
    }

    return {
      available: false,
      editor: 'none',
      normalizedPath,
      hint: '当前节点未安装 Neovim 或 Vim，仅保留只读预览。',
    };
  };

  const getSession = (syncSessionId: string): EditorSyncSessionRecord | null => {
    const safeId = sanitizeSyncSessionId(syncSessionId);
    if (!safeId) return null;
    return sessions.get(safeId) ?? null;
  };

  const registerExternalSession = (record: EditorSyncSessionRecord): void => {
    rememberSession(record);
  };

  return {
    pathPolicy,
    platform,
    workbenchRoot,
    probeCapabilities,
    prepareSession,
    getSession,
    registerExternalSession,
    clearCapabilitiesCache: () => {
      cachedCapabilities = null;
    },
  };
}

export type EditorSyncService = ReturnType<typeof createEditorSyncService>;
