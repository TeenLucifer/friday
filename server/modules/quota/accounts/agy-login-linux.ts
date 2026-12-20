import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import type { QuotaPoolProviderId } from '@shared/quota-contract.js';

export const AGY_DBUS_SOCKET_MAX_BYTES = 102;
/** Linux sockaddr_un.sun_path is 108 bytes including NUL terminator (max 107 bytes). */
export const AGY_KEYRING_CONTROL_MAX_BYTES = 107;
/** Strict ASCII path charset accepted reliably by dbus-daemon + gnome-keyring-daemon on Linux. */
export const AGY_DBUS_SAFE_PATH_RE = /^[A-Za-z0-9/._-]+$/;
export const AGY_LINUX_DBUS_DAEMON = '/usr/bin/dbus-daemon';
export const AGY_LINUX_KEYRING_DAEMONS = [
  '/usr/local/lib/friday/gnome-keyring-daemon',
  '/usr/bin/gnome-keyring-daemon',
] as const;
export const AGY_LINUX_SECRET_TOOL = '/usr/bin/secret-tool';

export type ProviderAccountPoolCapabilities = {
  isolatedOfficialLogin: boolean;
  supportsStandbyOfficialRefresh: boolean;
};

/**
 * Lightweight zero-subprocess probe verifying whether this Linux host can run a
 * private D-Bus + Secret Service box for isolated AGY login and standby refresh.
 */
export function isAgyLinuxIsolationAvailable(
  platform: string = process.platform,
  existsSync: (filePath: string) => boolean = fs.existsSync,
): boolean {
  if (platform !== 'linux') return false;
  return (
    existsSync(AGY_LINUX_DBUS_DAEMON)
    && existsSync(AGY_LINUX_SECRET_TOOL)
    && AGY_LINUX_KEYRING_DAEMONS.some((candidate) => existsSync(candidate))
  );
}

/**
 * Honest cross-platform capability matrix for account-pool engines:
 * - Codex & Claude: isolated official login + standby official refresh on macOS/Windows/Linux.
 * - AGY: isolated only on Linux hosts with private Secret Service tools; gracefully degraded elsewhere.
 */
export function getProviderAccountPoolCapabilities(
  provider: QuotaPoolProviderId,
  platform: string = process.platform,
  existsSync: (filePath: string) => boolean = fs.existsSync,
): ProviderAccountPoolCapabilities {
  if (provider === 'codex' || provider === 'claude') {
    return { isolatedOfficialLogin: true, supportsStandbyOfficialRefresh: true };
  }
  const agyIsolated = isAgyLinuxIsolationAvailable(platform, existsSync);
  return {
    isolatedOfficialLogin: agyIsolated,
    supportsStandbyOfficialRefresh: agyIsolated,
  };
}

/**
 * Verifies that a directory path can host Linux private D-Bus (`run/bus`) and
 * gnome-keyring (`run/keyring/control`) Unix domain sockets without exceeding
 * `sun_path` limits (108 bytes incl. NUL -> max 107 bytes for `run/keyring/control`)
 * or triggering D-Bus address parsing failures on non-ASCII / special characters.
 */
export function isSafeAgyDbusDir(dir: string): boolean {
  if (!dir || !AGY_DBUS_SAFE_PATH_RE.test(dir)) return false;
  const busSocket = path.join(dir, 'run', 'bus');
  const keyringControl = path.join(dir, 'run', 'keyring', 'control');
  return (
    Buffer.byteLength(busSocket) <= AGY_DBUS_SOCKET_MAX_BYTES
    && Buffer.byteLength(keyringControl) <= AGY_KEYRING_CONTROL_MAX_BYTES
  );
}

/**
 * Resolves the parent directory for isolated auth temp folders:
 * `<dataDir>/tmp-auth` (created with 0o700), keeping user `$HOME` clean.
 * For Linux AGY private D-Bus boxes (`requireShortDbusSocket = true`), falls back through
 * `os.tmpdir()` and `/tmp` whenever `<parent>/<prefix>XXXXXX` fails `isSafeAgyDbusDir`
 * (e.g., `run/keyring/control` >= 108 bytes or non-ASCII/special chars like Chinese, `@`, `+`, `:`).
 */
export function resolveIsolatedAuthTempParent(options: {
  dataDir: string;
  prefix: string;
  requireShortDbusSocket?: boolean;
  fallbackTmpDir?: string;
  fallbackTmpDirs?: readonly string[];
}): string {
  const tmpAuthDir = path.join(options.dataDir, 'tmp-auth');
  fs.mkdirSync(tmpAuthDir, { recursive: true, mode: 0o700 });
  const realTmpAuthDir = fs.realpathSync(tmpAuthDir);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(realTmpAuthDir, 0o700); } catch { /* ignore */ }
  }
  if (!options.requireShortDbusSocket) {
    return realTmpAuthDir;
  }

  const candidates = [
    realTmpAuthDir,
    ...(options.fallbackTmpDirs ?? (options.fallbackTmpDir ? [options.fallbackTmpDir] : [os.tmpdir(), '/tmp'])),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    let realCandidate: string;
    try {
      fs.mkdirSync(candidate, { recursive: true });
      realCandidate = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (seen.has(realCandidate)) continue;
    seen.add(realCandidate);
    const sampleDir = path.join(realCandidate, `${options.prefix}XXXXXX`);
    if (isSafeAgyDbusDir(sampleDir)) {
      return realCandidate;
    }
  }
  throw new Error('AGY_ISOLATION_UNAVAILABLE');
}

export function createIsolatedAuthTempDir(options: {
  dataDir: string;
  prefix: string;
  requireShortDbusSocket?: boolean;
  fallbackTmpDir?: string;
  fallbackTmpDirs?: readonly string[];
}): string {
  if (!options.requireShortDbusSocket) {
    const parent = resolveIsolatedAuthTempParent(options);
    const created = fs.realpathSync(fs.mkdtempSync(path.join(parent, options.prefix)));
    if (process.platform !== 'win32') {
      try { fs.chmodSync(created, 0o700); } catch { /* ignore */ }
    }
    return created;
  }

  const tmpAuthDir = path.join(options.dataDir, 'tmp-auth');
  const candidates: string[] = [];
  try {
    fs.mkdirSync(tmpAuthDir, { recursive: true, mode: 0o700 });
    const realTmpAuthDir = fs.realpathSync(tmpAuthDir);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(realTmpAuthDir, 0o700); } catch { /* ignore */ }
    }
    candidates.push(realTmpAuthDir);
  } catch {
    // Fall through to short tmpdir candidates if dataDir/tmp-auth cannot be prepared.
  }
  candidates.push(
    ...(options.fallbackTmpDirs ?? (options.fallbackTmpDir ? [options.fallbackTmpDir] : [os.tmpdir(), '/tmp'])),
  );

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    let realParent: string;
    try {
      fs.mkdirSync(candidate, { recursive: true });
      realParent = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (seen.has(realParent)) continue;
    seen.add(realParent);
    if (!isSafeAgyDbusDir(path.join(realParent, `${options.prefix}XXXXXX`))) {
      continue;
    }
    const created = fs.realpathSync(fs.mkdtempSync(path.join(realParent, options.prefix)));
    if (process.platform !== 'win32') {
      try { fs.chmodSync(created, 0o700); } catch { /* ignore */ }
    }
    // Re-check actual created directory path (including real random suffix and resolved symlinks).
    if (isSafeAgyDbusDir(created)) {
      return created;
    }
    try { fs.rmSync(created, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  throw new Error('AGY_ISOLATION_UNAVAILABLE');
}

// A new AGY login must never be able to overwrite the running account's system
// slot. On Linux hosts with gnome-keyring, start a private Secret Service per attempt.
export type AgyLoginBox = {
  env: NodeJS.ProcessEnv;
  close: () => void;
};

export async function startAgyLoginBox(home: string, base: NodeJS.ProcessEnv): Promise<AgyLoginBox> {
  if (process.platform !== 'linux') throw new Error('AGY_ISOLATION_UNAVAILABLE');
  const daemon = AGY_LINUX_KEYRING_DAEMONS.find((p) => fs.existsSync(p));
  if (!daemon || !fs.existsSync(AGY_LINUX_DBUS_DAEMON) || !fs.existsSync(AGY_LINUX_SECRET_TOOL)) {
    throw new Error('AGY_ISOLATION_UNAVAILABLE');
  }
  const run = path.join(home, 'run');
  // Unix domain sockets (`run/bus` <= 102B, `run/keyring/control` <= 107B) and D-Bus address
  // parsing require a short ASCII-safe path; refuse unsafe paths instead of falling back to the session bus.
  if (!isSafeAgyDbusDir(home)) {
    throw new Error('AGY_ISOLATION_UNAVAILABLE');
  }
  const socket = path.join(run, 'bus');
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: home,
    XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'),
    XDG_STATE_HOME: path.join(home, 'state'),
    XDG_RUNTIME_DIR: run,
    GNOME_KEYRING_CONTROL: path.join(run, 'keyring'),
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + socket,
    ANTIGRAVITY_CLI_DIR: path.join(home, '.gemini', 'antigravity-cli'),
  };
  for (const dir of ['run/keyring', 'data', 'config', 'cache', 'state', '.gemini/antigravity-cli']) {
    fs.mkdirSync(path.join(home, dir), { recursive: true, mode: 0o700 });
  }
  let failed = false;
  let closed = false;
  const children: ChildProcess[] = [];
  function launch(file: string, args: string[]) {
    const child = spawn(file, args, { env, cwd: home, stdio: ['pipe', 'ignore', 'ignore'] });
    children.push(child);
    child.once('error', () => { failed = true; });
    child.once('exit', () => { failed = true; });
    child.stdin.on('error', () => { failed = true; });
    return child;
  }
  function close() {
    if (closed) return;
    closed = true;
    for (const child of children.reverse()) {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) continue;
      try { child.kill('SIGTERM'); } catch { /* already stopped */ }
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }, 900).unref();
    }
  }
  try {
    const bus = launch(AGY_LINUX_DBUS_DAEMON, ['--session', '--nofork', '--nopidfile', '--address=' + env.DBUS_SESSION_BUS_ADDRESS]);
    bus.stdin.end();
    for (let i = 0; !failed && i < 60 && !fs.existsSync(socket); i++) await wait(20);
    if (failed || !fs.existsSync(socket)) throw new Error('PRIVATE_BUS_UNAVAILABLE');
    const ring = launch(daemon, ['--foreground', '--unlock', '--components=secrets', '--control-directory=' + env.GNOME_KEYRING_CONTROL]);
    ring.stdin.end(randomBytes(32).toString('hex'));
    for (let i = 0; !failed && i < 50; i++) {
      await wait(30);
      if (!fs.existsSync(path.join(run, 'keyring', 'control'))) continue;
      const probe = spawnSync(AGY_LINUX_SECRET_TOOL, ['lookup', 'service', 'gemini', 'username', 'antigravity'], {
        env, cwd: home, timeout: 1200, maxBuffer: 2048, encoding: 'utf8', input: '',
      });
      if (probe.status === 1 && !probe.stderr && !probe.stdout && !failed) return { env, close };
      if (probe.status === 0) break;
    }
    throw new Error('PRIVATE_KEYRING_UNAVAILABLE');
  } catch {
    close();
    throw new Error('AGY_ISOLATION_UNAVAILABLE');
  }
}
