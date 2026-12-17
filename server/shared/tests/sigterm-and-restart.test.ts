import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { WebSocket } from 'ws';

import {
  parseRestartMacAppArgs,
  restartMacApp,
} from '../../../scripts/restart-mac-app.mjs';

type RestartResult = {
  ok: boolean;
  stage: string;
  dryRun?: boolean;
  oldDesktopPids?: number[];
  oldNodePids?: number[];
  initialLockExists?: boolean;
  newDesktopPids?: number[];
  newNodePids?: number[];
  launchAttempts?: number;
  health?: { status: number; version: string | null; body?: unknown; error?: string | null };
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Could not determine ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('v3.5.13 mac-sigterm: server SIGTERM <1s exit & scripts/restart-mac-app.mjs', () => {
  it('parseRestartMacAppArgs rejects "FRIDAY" process name and parses flags cleanly', () => {
    assert.throws(
      () => parseRestartMacAppArgs(['--process-name', 'FRIDAY']),
      /friday-desktop/,
    );
    const parsed = parseRestartMacAppArgs([
      '--dry-run',
      '--port',
      '3011',
      '--expected-version',
      '3.5.13',
      '--quit-timeout-ms',
      '5000',
    ]);
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.port, 3011);
    assert.equal(parsed.processName, 'friday-desktop');
    assert.equal(parsed.expectedVersion, '3.5.13');
    assert.equal(parsed.quitTimeoutMs, 5000);
  });

  it('restartMacApp supports --dry-run without mutating processes or launching the app', async () => {
    const calls: string[] = [];
    const result = await restartMacApp(
      { dryRun: true, expectedVersion: '3.5.13' },
      {
        now: () => 1000,
        listDesktopPids: () => [44441],
        listPortListenerPids: () => [44442],
        lockExists: () => true,
        sendOsascriptQuit: () => {
          calls.push('osascript');
          return { ok: true };
        },
        openApp: () => {
          calls.push('open');
        },
        signalPid: () => {
          calls.push('signal');
          return true;
        },
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.stage, 'dry_run');
    assert.deepEqual(result.oldDesktopPids, [44441]);
    assert.deepEqual(result.oldNodePids, [44442]);
    assert.equal(result.initialLockExists, true);
    assert.deepEqual(calls, []);
  });

  it('waits until desktop PID, node PID, port listener, and lock socket ALL vanish before calling open -a, then verifies new PID and /health version', async () => {
    let clock = 0;
    let desktopPids = [1001];
    let nodePids = [1002];
    let lockPresent = true;
    const events: string[] = [];

    const result = (await restartMacApp(
      {
        expectedVersion: '3.5.13',
        quitTimeoutMs: 1_000,
        launchTimeoutMs: 1_000,
        healthTimeoutMs: 1_000,
        pollIntervalMs: 100,
      },
      {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
          // Simulate staged shutdown: desktop exits at 100ms, node exits at 200ms, lock vanishes at 300ms.
          if (clock === 100) desktopPids = [];
          if (clock === 200) nodePids = [];
          if (clock === 300) lockPresent = false;
          // Simulate new app appearing 100ms after openApp.
          if (events.includes('open') && desktopPids.length === 0) {
            desktopPids = [2001];
            nodePids = [2002];
          }
        },
        listDesktopPids: () => desktopPids,
        listPortListenerPids: () => nodePids,
        isPidAlive: (pid: number) => desktopPids.includes(pid) || nodePids.includes(pid),
        lockExists: () => lockPresent,
        sendOsascriptQuit: () => {
          events.push('osascript');
          return { ok: true };
        },
        openApp: () => {
          // Enforce strict 4-way teardown barrier before open -a!
          assert.deepEqual(desktopPids, []);
          assert.deepEqual(nodePids, []);
          assert.equal(lockPresent, false);
          events.push('open');
        },
        fetchHealth: async () => ({
          ok: true,
          status: 200,
          body: { status: 'ok', version: '3.5.13' },
        }),
      },
    )) as RestartResult;

    assert.equal(result.ok, true);
    assert.equal(result.stage, 'ready');
    assert.deepEqual(events, ['osascript', 'open']);
    assert.deepEqual(result.oldDesktopPids, [1001]);
    assert.deepEqual(result.newDesktopPids, [2001]);
    assert.deepEqual(result.newNodePids, [2002]);
    assert.equal(result.health?.version, '3.5.13');
    assert.equal(result.launchAttempts, 1);
  });

  it('falls back to SIGTERM/SIGKILL on lingering old PIDs after quit timeout and cleans orphaned lock only after desktop dies', async () => {
    let clock = 0;
    let desktopPids = [3001];
    let nodePids = [3002];
    let lockPresent = true;
    const signals: Array<{ pid: number; signal: string }> = [];
    let unlinkedLock = false;

    const result = (await restartMacApp(
      {
        expectedVersion: '3.5.13',
        quitTimeoutMs: 300,
        forceKillWaitMs: 300,
        launchTimeoutMs: 500,
        healthTimeoutMs: 500,
        pollIntervalMs: 100,
      },
      {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
        listDesktopPids: () => desktopPids,
        listPortListenerPids: () => nodePids,
        isPidAlive: (pid: number) => desktopPids.includes(pid) || nodePids.includes(pid),
        lockExists: () => lockPresent,
        sendOsascriptQuit: () => ({ ok: true }),
        signalPid: (pid: number, signal: string) => {
          signals.push({ pid, signal });
          if (signal === 'SIGKILL') {
            desktopPids = desktopPids.filter((p) => p !== pid);
            nodePids = nodePids.filter((p) => p !== pid);
          }
          return true;
        },
        removeLockPath: () => {
          // Orphaned lock MUST only be removed after desktop processes are dead.
          assert.deepEqual(desktopPids, []);
          unlinkedLock = true;
          lockPresent = false;
          return true;
        },
        openApp: () => {
          desktopPids = [4001];
          nodePids = [4002];
        },
        fetchHealth: async () => ({
          ok: true,
          status: 200,
          body: { status: 'ok', version: '3.5.13' },
        }),
      },
    )) as RestartResult;

    assert.equal(result.ok, true);
    assert.equal(unlinkedLock, true);
    assert.ok(signals.some((s) => s.pid === 3001 && s.signal === 'SIGTERM'));
    assert.ok(signals.some((s) => s.pid === 3001 && s.signal === 'SIGKILL'));
    assert.deepEqual(result.newDesktopPids, [4001]);
  });

  it('retries open -a once and fails fast with launch_no_new_pid without polling /health when no new friday-desktop PID appears', async () => {
    let clock = 0;
    let openCalls = 0;
    let healthCalls = 0;

    const result = (await restartMacApp(
      {
        expectedVersion: '3.5.13',
        quitTimeoutMs: 200,
        launchTimeoutMs: 300,
        healthTimeoutMs: 500,
        pollIntervalMs: 100,
      },
      {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
        listDesktopPids: () => [],
        listPortListenerPids: () => [],
        isPidAlive: () => false,
        lockExists: () => false,
        openApp: () => {
          openCalls += 1;
        },
        fetchHealth: async () => {
          healthCalls += 1;
          return { ok: true, status: 200, body: { version: '3.5.13' } };
        },
      },
    )) as RestartResult;

    assert.equal(result.ok, false);
    assert.equal(result.stage, 'launch_no_new_pid');
    assert.equal(openCalls, 2, 'must retry open -a exactly once before failing');
    assert.equal(healthCalls, 0, 'must NOT mask missing desktop PID by polling /health');
  });

  it('fails with health_version_mismatch when /health reports an unexpected version', async () => {
    let clock = 0;
    let desktopPids: number[] = [];

    const result = (await restartMacApp(
      {
        expectedVersion: '3.5.13',
        launchTimeoutMs: 200,
        healthTimeoutMs: 300,
        pollIntervalMs: 100,
      },
      {
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
        listDesktopPids: () => desktopPids,
        listPortListenerPids: () => (desktopPids.length > 0 ? [9002] : []),
        isPidAlive: (pid: number) => desktopPids.includes(pid),
        lockExists: () => false,
        openApp: () => {
          desktopPids = [9001];
        },
        fetchHealth: async () => ({
          ok: true,
          status: 200,
          body: { status: 'ok', version: '3.5.12' },
        }),
      },
    )) as RestartResult;

    assert.equal(result.ok, false);
    assert.equal(result.stage, 'health_version_mismatch');
    assert.equal(result.health?.version, '3.5.12');
  });

  it('exits server/index.ts cleanly with exit code 0 in <1s on SIGTERM even with an active WebSocket client connected', async (t) => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-sigterm-test-'));
    t.after(async () => {
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const port = await reserveEphemeralPort();
    const dataDir = path.join(tmpDir, 'data');
    const workspaceDir = path.join(tmpDir, 'workspace');
    await fs.mkdir(dataDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });

    const tsxCli = path.join(REPO_ROOT, 'node_modules/tsx/dist/cli.mjs');
    const child = spawn(
      process.execPath,
      [tsxCli, '--tsconfig', 'server/tsconfig.json', 'server/index.ts'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          SERVER_PORT: String(port),
          PORT: String(port),
          HOST: '127.0.0.1',
          HOME: tmpDir,
          FRIDAY_DATA_DIR: dataDir,
          DATABASE_PATH: path.join(dataDir, 'auth.db'),
          WORKSPACES_ROOT: workspaceDir,
          WORKBENCH_ROOT: workspaceDir,
          FRIDAY_SKIP_AUTO_MCP_REGISTER: '1',
          NODE_ENV: 'test',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );

    let stderrLog = '';
    child.stderr?.on('data', (chunk) => {
      stderrLog += String(chunk);
    });

    t.after(() => {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGKILL');
      }
    });

    // Wait for /health 200 (up to 15s for cold tsx startup).
    const bootDeadline = Date.now() + 15_000;
    let healthy = false;
    while (Date.now() < bootDeadline) {
      if (child.exitCode !== null) {
        assert.fail(`Server exited prematurely with code ${child.exitCode}: ${stderrLog}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.ok) {
          healthy = true;
          break;
        }
      } catch {
        // Still starting up.
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(healthy, true, `Isolated server failed to become healthy within 15s: ${stderrLog}`);

    // Open a live WebSocket client to reproduce the real desktop/browser connection that previously stalled wss.close().
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1500);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    t.after(() => {
      try {
        ws.terminate();
      } catch {
        // Ignore cleanup errors.
      }
    });

    // Send real SIGTERM and measure exit time + code.
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    const sigtermAt = Date.now();
    child.kill('SIGTERM');
    const { code, signal } = await exitPromise;
    const elapsedMs = Date.now() - sigtermAt;

    assert.equal(signal, null, `Expected clean exit(0), not signal ${signal}`);
    assert.equal(code, 0, `Expected exit code 0, got ${code}. stderr=${stderrLog}`);
    assert.ok(
      elapsedMs < 1_000,
      `Expected SIGTERM graceful exit in <1000ms even with live WS client, took ${elapsedMs}ms`,
    );
  });
});
