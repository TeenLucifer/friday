#!/usr/bin/env node
/**
 * Standard macOS FRIDAY.app restart & verification script.
 *
 * Enforces the macOS desktop restart invariants:
 * 1. Tracks the real binary name `friday-desktop` (never `FRIDAY`) and the `:3001` Node listener PID.
 * 2. Sends graceful `osascript` quit, then waits until ALL FOUR vanish:
 *    - old `friday-desktop` PIDs + `pgrep -x friday-desktop`
 *    - old listening Node PIDs
 *    - TCP listening port (`:3001`)
 *    - single-instance socket (`/tmp/com_friday_workbench_si.sock`)
 *    Falls back to SIGTERM/SIGKILL on real lingering PIDs after quit timeout (default 8s).
 * 3. Only after complete teardown runs `open -a /Applications/FRIDAY.app`.
 * 4. Strictly verifies a NEW `friday-desktop` PID appears within 10s (retrying `open -a` once on miss;
 *    failing non-zero with structured JSON if still absent — never masking failures via long `/health` waits).
 * 5. Verifies `http://127.0.0.1:<port>/health` returns HTTP 200 (and expected version when supplied).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_APP_PATH = '/Applications/FRIDAY.app';
export const DEFAULT_APP_NAME = 'FRIDAY';
export const DEFAULT_PROCESS_NAME = 'friday-desktop';
export const DEFAULT_PORT = 3001;
export const DEFAULT_LOCK_PATH = '/tmp/com_friday_workbench_si.sock';
export const DEFAULT_QUIT_TIMEOUT_MS = 8_000;
export const DEFAULT_FORCE_KILL_WAIT_MS = 2_500;
export const DEFAULT_LAUNCH_TIMEOUT_MS = 10_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MS = 250;

function parsePositiveInt(raw, flagName) {
  const value = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Invalid positive integer for ${flagName}: ${raw}`);
  }
  return value;
}

export function parseRestartMacAppArgs(argv = process.argv.slice(2)) {
  const options = {
    appPath: DEFAULT_APP_PATH,
    appName: DEFAULT_APP_NAME,
    processName: DEFAULT_PROCESS_NAME,
    port: DEFAULT_PORT,
    lockPath: DEFAULT_LOCK_PATH,
    expectedVersion: null,
    quitTimeoutMs: DEFAULT_QUIT_TIMEOUT_MS,
    forceKillWaitMs: DEFAULT_FORCE_KILL_WAIT_MS,
    launchTimeoutMs: DEFAULT_LAUNCH_TIMEOUT_MS,
    healthTimeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return argv[i];
    };

    switch (arg) {
      case '--dry-run':
        options.dryRun = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--app':
        options.appPath = next();
        break;
      case '--app-name':
        options.appName = next();
        break;
      case '--process-name':
        options.processName = next();
        break;
      case '--port':
        options.port = parsePositiveInt(next(), '--port');
        break;
      case '--lock-path':
        options.lockPath = next();
        break;
      case '--expected-version':
        options.expectedVersion = next().trim() || null;
        break;
      case '--quit-timeout-ms':
        options.quitTimeoutMs = parsePositiveInt(next(), '--quit-timeout-ms');
        break;
      case '--force-kill-wait-ms':
        options.forceKillWaitMs = parsePositiveInt(next(), '--force-kill-wait-ms');
        break;
      case '--launch-timeout-ms':
        options.launchTimeoutMs = parsePositiveInt(next(), '--launch-timeout-ms');
        break;
      case '--health-timeout-ms':
        options.healthTimeoutMs = parsePositiveInt(next(), '--health-timeout-ms');
        break;
      case '--poll-interval-ms':
        options.pollIntervalMs = parsePositiveInt(next(), '--poll-interval-ms');
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!options.processName.trim()) {
    throw new Error('--process-name must not be empty');
  }
  if (options.processName.trim() === 'FRIDAY') {
    throw new Error('Refusing to use process name "FRIDAY"; the macOS desktop binary is "friday-desktop"');
  }
  return options;
}

function parsePidLines(stdout) {
  const unique = new Set();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pid = Number.parseInt(trimmed, 10);
    if (Number.isInteger(pid) && pid > 0) {
      unique.add(pid);
    }
  }
  return [...unique].sort((a, b) => a - b);
}

function defaultExecCapture(cmd, args) {
  try {
    return execFileSync(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5_000,
    });
  } catch (err) {
    // pgrep / lsof exit with code 1 when no matches exist.
    if (err && typeof err === 'object' && 'status' in err && err.status === 1) {
      return '';
    }
    throw err;
  }
}

function listDesktopPidsFromPs(processName) {
  const stdout = defaultExecCapture('ps', ['-axo', 'pid=,comm=']);
  const pids = new Set();
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(.+?)\s*$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const comm = match[2].trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (comm === processName || path.basename(comm) === processName) {
      pids.add(pid);
    }
  }
  return [...pids].sort((a, b) => a - b);
}

export function createDefaultDeps() {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // macOS `pgrep` excludes ancestor processes unless `-a` is passed; union with `ps -axo pid=,comm=`
    // so running from inside a FRIDAY-hosted terminal or detached launchd job finds every `friday-desktop`.
    listDesktopPids: (processName) => {
      const fromPgrep = parsePidLines(defaultExecCapture('pgrep', ['-a', '-x', processName]));
      const fromPs = listDesktopPidsFromPs(processName);
      return [...new Set([...fromPgrep, ...fromPs])].sort((a, b) => a - b);
    },
    listPortListenerPids: (port) =>
      parsePidLines(defaultExecCapture('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])),
    isPidAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM');
      }
    },
    signalPid: (pid, signal) => {
      try {
        process.kill(pid, signal);
        return true;
      } catch {
        return false;
      }
    },
    lockExists: (lockPath) => fs.existsSync(lockPath),
    removeLockPath: (lockPath) => {
      try {
        fs.unlinkSync(lockPath);
        return true;
      } catch {
        return false;
      }
    },
    sendOsascriptQuit: (appName) => {
      const escaped = String(appName).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      try {
        execFileSync('osascript', ['-e', `tell application "${escaped}" to quit`], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 5_000,
        });
        return { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
    openApp: (appPath) => {
      execFileSync('open', ['-a', appPath], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
    },
    fetchHealth: async (port) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2_000);
      timer.unref?.();
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        let body = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }
        return { ok: res.ok, status: res.status, body };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          body: null,
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function inspectTeardownState(options, deps, oldDesktopPids, oldNodePids) {
  const aliveOldDesktopPids = oldDesktopPids.filter((pid) => deps.isPidAlive(pid));
  const currentDesktopPids = deps.listDesktopPids(options.processName);
  const aliveOldNodePids = oldNodePids.filter((pid) => deps.isPidAlive(pid));
  const currentPortPids = deps.listPortListenerPids(options.port);
  const lockPresent = deps.lockExists(options.lockPath);
  const clear =
    aliveOldDesktopPids.length === 0
    && currentDesktopPids.length === 0
    && aliveOldNodePids.length === 0
    && currentPortPids.length === 0
    && !lockPresent;
  return {
    clear,
    aliveOldDesktopPids,
    currentDesktopPids,
    aliveOldNodePids,
    currentPortPids,
    lockPresent,
  };
}

function extractHealthVersion(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.version === 'string' && body.version.trim()) return body.version.trim();
  if (typeof body.appVersion === 'string' && body.appVersion.trim()) return body.appVersion.trim();
  return null;
}

export async function restartMacApp(rawOptions = {}, injectedDeps = {}) {
  const options = {
    appPath: DEFAULT_APP_PATH,
    appName: DEFAULT_APP_NAME,
    processName: DEFAULT_PROCESS_NAME,
    port: DEFAULT_PORT,
    lockPath: DEFAULT_LOCK_PATH,
    expectedVersion: null,
    quitTimeoutMs: DEFAULT_QUIT_TIMEOUT_MS,
    forceKillWaitMs: DEFAULT_FORCE_KILL_WAIT_MS,
    launchTimeoutMs: DEFAULT_LAUNCH_TIMEOUT_MS,
    healthTimeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    dryRun: false,
    ...rawOptions,
  };
  const deps = { ...createDefaultDeps(), ...injectedDeps };
  const startedAt = deps.now();

  const oldDesktopPids = deps.listDesktopPids(options.processName);
  const oldNodePids = deps.listPortListenerPids(options.port);
  const oldDesktopSet = new Set(oldDesktopPids);
  const initialLockExists = deps.lockExists(options.lockPath);

  const baseResult = {
    dryRun: Boolean(options.dryRun),
    appPath: options.appPath,
    appName: options.appName,
    processName: options.processName,
    port: options.port,
    lockPath: options.lockPath,
    expectedVersion: options.expectedVersion,
    oldDesktopPids,
    oldNodePids,
    initialLockExists,
  };

  if (options.dryRun) {
    return {
      ok: true,
      stage: 'dry_run',
      ...baseResult,
      plannedSteps: [
        `osascript quit "${options.appName}"`,
        `wait until old ${options.processName} PIDs, old :${options.port} node PIDs, :${options.port} listener, and ${options.lockPath} all vanish (fallback SIGTERM/SIGKILL after ${options.quitTimeoutMs}ms)`,
        `open -a ${options.appPath} and verify new ${options.processName} PID within ${options.launchTimeoutMs}ms (max 1 retry)`,
        `verify http://127.0.0.1:${options.port}/health${options.expectedVersion ? ` version=${options.expectedVersion}` : ''} within ${options.healthTimeoutMs}ms`,
      ],
      timingsMs: { total: Math.max(0, deps.now() - startedAt) },
    };
  }

  // Phase 1: Graceful quit + strict 4-way teardown wait.
  const teardownStart = deps.now();
  const fallbackSignaledPids = [];
  let osascriptResult = null;
  let state = inspectTeardownState(options, deps, oldDesktopPids, oldNodePids);

  if (!state.clear) {
    if (oldDesktopPids.length > 0 || state.currentDesktopPids.length > 0) {
      osascriptResult = deps.sendOsascriptQuit(options.appName);
    }

    const quitDeadline = teardownStart + options.quitTimeoutMs;
    while (!state.clear && deps.now() < quitDeadline) {
      await deps.sleep(options.pollIntervalMs);
      state = inspectTeardownState(options, deps, oldDesktopPids, oldNodePids);
    }

    // Timeout fallback: SIGTERM -> wait -> SIGKILL on real lingering PIDs only.
    if (!state.clear) {
      const lingeringDesktop = [...new Set([...state.aliveOldDesktopPids, ...state.currentDesktopPids])];
      const lingeringNode = [...new Set([...state.aliveOldNodePids, ...state.currentPortPids])];
      const targetsTerm = [...new Set([...lingeringDesktop, ...lingeringNode])];
      for (const pid of targetsTerm) {
        if (deps.signalPid(pid, 'SIGTERM')) {
          fallbackSignaledPids.push({ pid, signal: 'SIGTERM' });
        }
      }
      const termDeadline = deps.now() + options.forceKillWaitMs;
      state = inspectTeardownState(options, deps, oldDesktopPids, oldNodePids);
      while (!state.clear && deps.now() < termDeadline) {
        await deps.sleep(options.pollIntervalMs);
        state = inspectTeardownState(options, deps, oldDesktopPids, oldNodePids);
      }

      if (!state.clear) {
        const stillDesktop = [...new Set([...state.aliveOldDesktopPids, ...state.currentDesktopPids])];
        const stillNode = [...new Set([...state.aliveOldNodePids, ...state.currentPortPids])];
        const targetsKill = [...new Set([...stillDesktop, ...stillNode])];
        for (const pid of targetsKill) {
          if (deps.signalPid(pid, 'SIGKILL')) {
            fallbackSignaledPids.push({ pid, signal: 'SIGKILL' });
          }
        }
        const killDeadline = deps.now() + 2_000;
        state = inspectTeardownState(options, deps, oldDesktopPids, oldNodePids);
        while (
          (state.aliveOldDesktopPids.length > 0
            || state.currentDesktopPids.length > 0
            || state.aliveOldNodePids.length > 0
            || state.currentPortPids.length > 0)
          && deps.now() < killDeadline
        ) {
          await deps.sleep(options.pollIntervalMs);
          state = inspectTeardownState(options, deps, oldDesktopPids, oldNodePids);
        }

        // Only unlink orphaned lock socket AFTER every desktop process is confirmed dead.
        if (
          state.aliveOldDesktopPids.length === 0
          && state.currentDesktopPids.length === 0
          && state.lockPresent
        ) {
          deps.removeLockPath(options.lockPath);
          state = inspectTeardownState(options, deps, oldDesktopPids, oldNodePids);
        }
      }
    }

    if (!state.clear) {
      return {
        ok: false,
        stage: 'teardown_timeout',
        error: 'Old FRIDAY desktop process, node listener, port, or single-instance lock did not clear before launch',
        ...baseResult,
        osascriptResult,
        fallbackSignaledPids,
        remainingState: state,
        timingsMs: {
          teardown: Math.max(0, deps.now() - teardownStart),
          total: Math.max(0, deps.now() - startedAt),
        },
      };
    }
  }
  const teardownMs = Math.max(0, deps.now() - teardownStart);

  // Phase 2: Relaunch via `open -a` and strictly confirm a NEW `friday-desktop` PID appears (max 1 retry).
  const launchStart = deps.now();
  let launchAttempts = 0;
  let newDesktopPids = [];

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    launchAttempts = attempt;
    deps.openApp(options.appPath);
    const attemptDeadline = deps.now() + options.launchTimeoutMs;
    while (deps.now() <= attemptDeadline) {
      const current = deps.listDesktopPids(options.processName);
      const fresh = current.filter((pid) => !oldDesktopSet.has(pid));
      if (fresh.length > 0) {
        newDesktopPids = fresh;
        break;
      }
      if (deps.now() >= attemptDeadline) break;
      await deps.sleep(options.pollIntervalMs);
    }
    if (newDesktopPids.length > 0) break;
  }

  const launchMs = Math.max(0, deps.now() - launchStart);
  if (newDesktopPids.length === 0) {
    return {
      ok: false,
      stage: 'launch_no_new_pid',
      error: `No new ${options.processName} PID observed after ${launchAttempts} launch attempts`,
      ...baseResult,
      osascriptResult,
      fallbackSignaledPids,
      launchAttempts,
      newDesktopPids: [],
      timingsMs: {
        teardown: teardownMs,
        launch: launchMs,
        total: Math.max(0, deps.now() - startedAt),
      },
    };
  }

  // Phase 3: Poll /health for 200 + expectedVersion while ensuring the new desktop process stays alive.
  const healthStart = deps.now();
  const healthDeadline = healthStart + options.healthTimeoutMs;
  let lastHealth = null;
  let healthMatched = false;

  while (deps.now() <= healthDeadline) {
    const anyNewDesktopAlive = newDesktopPids.some((pid) => deps.isPidAlive(pid));
    if (!anyNewDesktopAlive) {
      return {
        ok: false,
        stage: 'desktop_exited_before_health',
        error: `Newly launched ${options.processName} PID(s) [${newDesktopPids.join(', ')}] exited before /health became ready`,
        ...baseResult,
        osascriptResult,
        fallbackSignaledPids,
        launchAttempts,
        newDesktopPids,
        lastHealth,
        timingsMs: {
          teardown: teardownMs,
          launch: launchMs,
          health: Math.max(0, deps.now() - healthStart),
          total: Math.max(0, deps.now() - startedAt),
        },
      };
    }

    const res = await deps.fetchHealth(options.port);
    lastHealth = res;
    const reportedVersion = extractHealthVersion(res.body);
    if (res.ok && res.status === 200) {
      if (!options.expectedVersion || reportedVersion === options.expectedVersion) {
        healthMatched = true;
        break;
      }
    }
    if (deps.now() >= healthDeadline) break;
    await deps.sleep(options.pollIntervalMs);
  }

  const healthMs = Math.max(0, deps.now() - healthStart);
  const newNodePids = deps.listPortListenerPids(options.port);
  const reportedVersion = extractHealthVersion(lastHealth?.body);

  if (!healthMatched) {
    const versionMismatch = Boolean(
      lastHealth?.ok && lastHealth.status === 200 && options.expectedVersion && reportedVersion !== options.expectedVersion,
    );
    return {
      ok: false,
      stage: versionMismatch ? 'health_version_mismatch' : 'health_timeout',
      error: versionMismatch
        ? `Expected /health version ${options.expectedVersion}, got ${reportedVersion ?? 'null'}`
        : `Timed out waiting for http://127.0.0.1:${options.port}/health to return 200`,
      ...baseResult,
      osascriptResult,
      fallbackSignaledPids,
      launchAttempts,
      newDesktopPids,
      newNodePids,
      health: {
        status: lastHealth?.status ?? 0,
        version: reportedVersion,
        body: lastHealth?.body ?? null,
        error: lastHealth?.error ?? null,
      },
      timingsMs: {
        teardown: teardownMs,
        launch: launchMs,
        health: healthMs,
        total: Math.max(0, deps.now() - startedAt),
      },
    };
  }

  return {
    ok: true,
    stage: 'ready',
    ...baseResult,
    osascriptResult,
    fallbackSignaledPids,
    launchAttempts,
    newDesktopPids,
    newNodePids,
    health: {
      status: lastHealth.status,
      version: reportedVersion,
      body: lastHealth.body,
    },
    timingsMs: {
      teardown: teardownMs,
      launch: launchMs,
      health: healthMs,
      total: Math.max(0, deps.now() - startedAt),
    },
  };
}

function printUsage() {
  console.log(`Usage: node scripts/restart-mac-app.mjs [options]

Options:
  --app <path>                macOS app bundle path (default: ${DEFAULT_APP_PATH})
  --app-name <name>           AppleScript app name for quit (default: ${DEFAULT_APP_NAME})
  --process-name <bin>        Real binary process name (default: ${DEFAULT_PROCESS_NAME})
  --port <port>               Backend HTTP port (default: ${DEFAULT_PORT})
  --lock-path <path>          Single-instance socket path (default: ${DEFAULT_LOCK_PATH})
  --expected-version <semver> Require /health version to match
  --quit-timeout-ms <ms>      Graceful quit wait before SIGTERM fallback (default: ${DEFAULT_QUIT_TIMEOUT_MS})
  --launch-timeout-ms <ms>    Per-attempt wait for new desktop PID (default: ${DEFAULT_LAUNCH_TIMEOUT_MS})
  --health-timeout-ms <ms>    Wait for /health 200 + version match (default: ${DEFAULT_HEALTH_TIMEOUT_MS})
  --dry-run                   Inspect current state and print plan without restarting
  -h, --help                  Show help
`);
}

async function main() {
  try {
    const options = parseRestartMacAppArgs(process.argv.slice(2));
    if (options.help) {
      printUsage();
      process.exit(0);
    }
    const result = await restartMacApp(options);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  } catch (err) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          stage: 'invalid_args_or_runtime_error',
          error: err instanceof Error ? err.message : String(err),
        },
        null,
        2,
      ),
    );
    process.exit(1);
  }
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  void main();
}
