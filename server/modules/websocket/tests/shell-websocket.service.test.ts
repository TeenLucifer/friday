import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import pty from 'node-pty';
import { WebSocket } from 'ws';

import {
  applyBrowserUserInputState,
  bindIndexedCodexShellSession,
  BRACKETED_PASTE_END,
  BRACKETED_PASTE_START,
  createClaudeSessionBusyReader,
  dispatchManagedPtySession,
  evictHotPtys,
  formatBracketedPaste,
  getManagedPtySnapshot,
  handleShellConnection,
  isPlainShellDefaultPlaceholder,
  isUserTypingActive,
  listAllManagedPtySnapshots,
  listBusyClaudeShellSessions,
  listBusyCodexShellSessions,
  nudgeManagedPtyEnter,
  resolvePlainShellDefaultDirectory,
  resolvePlainShellLaunch,
  subscribeManagedPtyLifecycle,
  type ClaudeSessionBusyState,
  type ManagedPtyLifecycleEvent,
} from '@/modules/websocket/services/shell-websocket.service.js';
import {
  DEC_SYNC_END,
  DEC_SYNC_QUERY,
  DEC_SYNC_REPORT_RESET,
  DEC_SYNC_START,
} from '@/modules/websocket/services/dec2026-sync.service.js';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(data);
  return socket;
}

function createFakePty() {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    cols: 80,
    rows: 24,
    inputs: [] as string[],
    sizes: [] as number[][],
    killed: false,
    onData(listener: (data: string) => void) {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    emitData(data: string) {
      dataListener?.(data);
    },
    emitExit() {
      exitListener?.({ exitCode: 0 });
    },
    write(data: string) { this.inputs.push(data); },
    resize(cols: number, rows: number) { this.sizes.push([cols, rows]); },
    kill() {
      this.killed = true;
    },
  };
}

test('providers and fresh terminals have separate PTYs while reconnecting reuses the same launch', () => {
  const spawned: ReturnType<typeof createFakePty>[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => {
      const process = createFakePty();
      spawned.push(process);
      return process as never;
    },
  };
  const connect = (provider: string, terminalId: string) => {
    const socket = createFakeSocket();
    handleShellConnection(socket as never, dependencies);
    socket.emit('message', JSON.stringify({ type: 'init', projectPath: process.cwd(), provider, terminalId, hasSession: false }));
    return socket;
  };
  const id = `native-${Date.now()}`;
  connect('claude', id);
  connect('codex', id);
  connect('claude', `${id}-new`);
  const reattached = connect('claude', id);
  assert.equal(spawned.length, 3);
  assert.ok(reattached.frames.some((frame) => JSON.parse(frame).type === 'replay'));
  spawned.forEach((process) => process.emitExit());
});

test('a disconnected browser does not terminate a CLI after thirty minutes', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const process = createFakePty();
  const socket = createFakeSocket();
  handleShellConnection(socket as never, { resolveProviderSessionId: () => null, spawnPty: () => process as never });
  socket.emit('message', JSON.stringify({ type: 'init', projectPath: os.tmpdir(), provider: 'claude', terminalId: `detached-${Date.now()}`, hasSession: false }));
  socket.emit('close');
  context.mock.timers.tick(31 * 60 * 1000);
  assert.equal(process.killed, false);
  process.emitExit();
});

test('native Codex activity tracks real work across browser detaches and clears when idle', () => {
  const pty = createFakePty();
  const socket = createFakeSocket();
  const id = `activity-${Date.now()}`;
  handleShellConnection(socket as never, { resolveProviderSessionId: () => id, spawnPty: () => pty as never });
  socket.emit('message', JSON.stringify({ type: 'init', projectPath: os.tmpdir(), provider: 'codex', sessionId: id, hasSession: true }));
  assert.equal(listBusyCodexShellSessions().some((entry) => entry.sessionId === id), false);
  pty.emitData('\x1b]7501;state=work');
  pty.emitData('ing:app=codex\x1b\\');
  assert.equal(listBusyCodexShellSessions().some((entry) => entry.sessionId === id), true);
  socket.emit('close');
  assert.equal(listBusyCodexShellSessions().some((entry) => entry.sessionId === id), true);
  pty.emitData('\x1b]7501;state=idle:app=codex\x1b\\');
  assert.equal(listBusyCodexShellSessions().some((entry) => entry.sessionId === id), false);
  pty.emitData('\x1b]7501;state=working:app=codex\x07');
  pty.emitExit();
  assert.equal(listBusyCodexShellSessions().some((entry) => entry.sessionId === id), false);
});

test('a fresh Codex terminal binds its native thread ID and resume reuses it without a competing CLI', () => {
  const spawned: ReturnType<typeof createFakePty>[] = [];
  const dependencies = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty: () => { const pty = createFakePty(); spawned.push(pty); return pty as never; },
  };
  const original = createFakeSocket();
  handleShellConnection(original as never, dependencies);
  original.emit('message', JSON.stringify({ type: 'init', projectPath: os.tmpdir(), provider: 'codex', terminalId: `fresh-bind-${Date.now()}` }));
  const id = '00000000-1111-2222-3333-444444444444';
  spawned[0].emitData(`\x1b]0;${id.slice(0, 20)}`);
  spawned[0].emitData(`${id.slice(20)}\x07\x1b]7501;state=working:app=codex\x1b\\`);
  assert.ok(original.frames.some((frame) => JSON.parse(frame).type === 'session' && JSON.parse(frame).sessionId === id));
  assert.ok(listBusyCodexShellSessions().some((entry) => entry.sessionId === id));
  const resumed = createFakeSocket();
  handleShellConnection(resumed as never, dependencies);
  // The native thread identity wins even if the caller spells its directory differently.
  resumed.emit('message', JSON.stringify({ type: 'init', projectPath: process.cwd(), provider: 'codex', sessionId: id, hasSession: true }));
  assert.equal(spawned.length, 1);
  assert.ok(resumed.frames.some((frame) => JSON.parse(frame).type === 'replay'));
  assert.ok(original.frames.some((frame) => JSON.parse(frame).type === 'superseded'));
  original.emit('message', JSON.stringify({ type: 'input', data: '\x03' }));
  original.emit('close');
  resumed.emit('message', JSON.stringify({ type: 'input', data: 'next prompt' }));
  assert.deepEqual(spawned[0].inputs, ['next prompt']);
  assert.equal(spawned[0].killed, false);
  spawned[0].emitData('\x1b]7501;state=done:app=codex\x07');
  assert.equal(listBusyCodexShellSessions().some((entry) => entry.sessionId === id), false);
  spawned[0].emitExit();
});

test('Codex identities and activity stay separate, including thread switches inside a retained TUI', () => {
  const first = createFakePty();
  const second = createFakePty();
  const connect = (pty: ReturnType<typeof createFakePty>, terminalId: string) => {
    const ws = createFakeSocket();
    handleShellConnection(ws as never, { resolveProviderSessionId: () => null, spawnPty: () => pty as never });
    ws.emit('message', JSON.stringify({ type: 'init', projectPath: os.tmpdir(), provider: 'codex', terminalId }));
  };
  connect(first, `separate-a-${Date.now()}`); connect(second, `separate-b-${Date.now()}`);
  const a = '00000000-1111-2222-3333-555555555555';
  const b = '00000000-1111-2222-3333-666666666666';
  const c = '00000000-1111-2222-3333-777777777777';
  first.emitData(`\x1b]0;${a}\x07\x1b]7501;state=working\x07`);
  second.emitData(`\x1b]2;${b}\x1b\\\x1b]7501;state=working\x07`);
  first.emitData(`\x1b]0;${c}\x07\x1b]7501;state=working\x07`);
  first.emitData('ordinary output');
  const ids = listBusyCodexShellSessions().map((entry) => entry.sessionId);
  assert.ok(!ids.includes(a) && ids.includes(b) && ids.includes(c));
  first.emitExit(); second.emitExit();
});

test('shortened native titles bind with the session index in either arrival order', () => {
  for (const indexedFirst of [true, false]) {
    const pty = createFakePty();
    const socket = createFakeSocket();
    const id = indexedFirst ? '01a21c4e-7a86-7212-8c04-fff181111111' : '01a21c4e-7a86-7212-8c04-fff182222222';
    let indexed = indexedFirst;
    handleShellConnection(socket as never, {
      resolveProviderSessionId: (id: string) => id,
      resolveCodexSessionIdPrefix: (prefix) => indexed && id.startsWith(prefix) ? id : null,
      spawnPty: () => pty as never,
    });
    socket.emit('message', JSON.stringify({ type: 'init', projectPath: os.tmpdir(), provider: 'codex', terminalId: `short-${indexedFirst}-${Date.now()}` }));
    pty.emitData('\x1b]7501;state=working\x07');
    pty.emitData(`\x1b]0;${id.slice(0, 29)}...\x07`);
    if (!indexedFirst) { indexed = true; bindIndexedCodexShellSession(id); }
    assert.ok(socket.frames.some((frame) => JSON.parse(frame).type === 'session' && JSON.parse(frame).sessionId === id));
    assert.ok(listBusyCodexShellSessions().some((entry) => entry.sessionId === id));
    pty.emitData('\x1b]7501;state=idle\x07');
    assert.equal(listBusyCodexShellSessions().some((entry) => entry.sessionId === id), false);
    pty.emitExit();
  }
});

test('reattaching batches history as display-only replay and keeps the running PTY untouched', () => {
  const process = createFakePty();
  let starts = 0;
  const dependencies = { resolveProviderSessionId: () => null, spawnPty: () => { starts++; return process as never; } };
  const init = JSON.stringify({ type: 'init', projectPath: os.tmpdir(), provider: 'codex', terminalId: `replay-${Date.now()}` });
  const old = createFakeSocket();
  handleShellConnection(old as never, dependencies);
  old.emit('message', init);
  process.emitData('running\x1b[');
  process.emitData('c\x1b]10;?\x07\x1b]11;?\x07');
  const current = createFakeSocket();
  handleShellConnection(current as never, dependencies);
  current.emit('message', init);
  assert.deepEqual(current.frames.map((frame) => JSON.parse(frame)), [{ type: 'replay', data: 'running\x1b[c\x1b]10;?\x07\x1b]11;?\x07', cols: 80, rows: 24 }]);
  old.emit('message', JSON.stringify({ type: 'input', data: '\x03' }));
  old.emit('message', JSON.stringify({ type: 'resize', cols: 1, rows: 1 }));
  old.emit('close');
  assert.deepEqual(process.inputs, []);
  assert.deepEqual(process.sizes, []);
  process.emitData('still running');
  assert.equal(JSON.parse(current.frames.at(-1)!).data, 'still running');
  current.emit('message', JSON.stringify({ type: 'input', data: 'hello' }));
  assert.deepEqual(process.inputs, ['hello']);
  assert.equal(process.killed, false);
  assert.equal(starts, 1);
  process.emitExit();
});

test('a stale socket close cannot detach the socket that replaced it', () => {
  const pty = createFakePty();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };
  const initMessage = JSON.stringify({
    type: 'init',
    projectPath: process.cwd(),
    sessionId: `stale-close-${Date.now()}`,
    hasSession: false,
    provider: 'plain-shell',
    isPlainShell: true,
    initialCommand: 'test-command',
  });

  const firstSocket = createFakeSocket();
  handleShellConnection(firstSocket as never, dependencies);
  firstSocket.emit('message', initMessage);

  const replacementSocket = createFakeSocket();
  handleShellConnection(replacementSocket as never, dependencies);
  replacementSocket.emit('message', initMessage);
  replacementSocket.frames.length = 0;

  // This ordering reproduces a delayed close from a backgrounded mobile tab.
  firstSocket.emit('close');
  pty.emitData('output-after-stale-close');

  assert.equal(pty.killed, false);
  assert.equal(replacementSocket.frames.length, 1);
  assert.match(replacementSocket.frames[0], /output-after-stale-close/);

  pty.emitExit();
});

test('shell output detects and normalizes a wrapped authentication URL', () => {
  const pty = createFakePty();
  const socket = createFakeSocket();
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  };

  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `wrapped-url-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
      initialCommand: 'test-command',
    })
  );
  socket.frames.length = 0;

  pty.emitData("Continue in your browser: https://example.com/authorize?\ncode=abc\x1b[0m");

  const frames = socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  const authenticationFrame = frames.find((frame) => frame.type === 'auth_url');
  assert.deepEqual(authenticationFrame, {
    type: 'auth_url',
    url: 'https://example.com/authorize?code=abc',
    autoOpen: false,
  });

  pty.emitExit();
});

test('bypassPermissions launches claude with --dangerously-skip-permissions', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const bypassSocket = createFakeSocket();
  handleShellConnection(bypassSocket as never, dependencies);
  bypassSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-on-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
      bypassPermissions: true,
    })
  );

  const defaultSocket = createFakeSocket();
  handleShellConnection(defaultSocket as never, dependencies);
  defaultSocket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-off-${Date.now()}`,
      hasSession: false,
      provider: 'claude',
    })
  );

  assert.deepEqual(spawnedCommands, ['claude --dangerously-skip-permissions', 'claude']);
});

test('bypassPermissions carries through to resumed claude sessions', () => {
  const spawnedCommands: string[] = [];
  const dependencies = {
    resolveProviderSessionId: () => 'resumed-session-id',
    spawnPty: (_shell: string, args: string | string[]) => {
      spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
      return createFakePty() as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath: process.cwd(),
      sessionId: `bypass-resume-${Date.now()}`,
      hasSession: true,
      provider: 'claude',
      bypassPermissions: true,
    })
  );

  assert.equal(spawnedCommands.length, 1);
  if (os.platform() !== 'win32') {
    assert.equal(
      spawnedCommands[0],
      'claude --resume "resumed-session-id" --dangerously-skip-permissions'
    );
  }
});

test('bypassPermissions launches and resumes codex with --dangerously-bypass-approvals-and-sandbox on POSIX and Windows', (context) => {
  const runPlatformCases = (platform: NodeJS.Platform, expectedIdentityFlag: string) => {
    context.mock.method(os, 'platform', () => platform);
    const spawnedCommands: string[] = [];
    const spawnedPtys: ReturnType<typeof createFakePty>[] = [];
    const dependencies = {
      resolveProviderSessionId: (id: string) => id,
      resolveCodexCommandLine: () => null,
      spawnPty: (_shell: string, args: string | string[]) => {
        spawnedCommands.push(Array.isArray(args) ? args[args.length - 1] : args);
        const proc = createFakePty();
        spawnedPtys.push(proc);
        return proc as never;
      },
    };

    try {
      const sendInit = (payload: Record<string, unknown>) => {
        const socket = createFakeSocket();
        handleShellConnection(socket as never, dependencies);
        socket.emit('message', JSON.stringify({
          type: 'init',
          projectPath: process.cwd(),
          provider: 'codex',
          ...payload,
        }));
      };

      const suffix = `${platform}-${Date.now()}`;
      const resumeOnId = `codex-resume-on-${suffix}`;
      const resumeOffId = `codex-resume-off-${suffix}`;
      sendInit({ terminalId: `codex-bypass-on-${suffix}`, hasSession: false, bypassPermissions: true });
      sendInit({ terminalId: `codex-bypass-off-${suffix}`, hasSession: false, bypassPermissions: false });
      sendInit({ sessionId: resumeOnId, hasSession: true, bypassPermissions: true });
      sendInit({ sessionId: resumeOffId, hasSession: true, bypassPermissions: false });

      assert.deepEqual(spawnedCommands, [
        `codex${expectedIdentityFlag} --dangerously-bypass-approvals-and-sandbox`,
        `codex${expectedIdentityFlag}`,
        `codex resume "${resumeOnId}"${expectedIdentityFlag} --dangerously-bypass-approvals-and-sandbox`,
        `codex resume "${resumeOffId}"${expectedIdentityFlag}`,
      ]);
    } finally {
      spawnedPtys.forEach((proc) => proc.emitExit());
    }
  };

  runPlatformCases('linux', ` -c 'tui.terminal_title=["session-id"]'`);
  runPlatformCases('win32', ` -c 'tui.terminal_title=[''session-id'']'`);
});

test('a missing project directory is reported as an error frame and starts no pty', () => {
  const socket = createFakeSocket();
  let spawnCount = 0;
  const dependencies = {
    resolveProviderSessionId: () => null,
    spawnPty: () => {
      spawnCount += 1;
      return createFakePty() as never;
    },
  };

  handleShellConnection(socket as never, dependencies);
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      // A project row survives its directory being deleted or unmounted, so
      // this is what the Shell tab sends for a stale sidebar entry.
      projectPath: path.join(os.tmpdir(), `shell-missing-${Date.now()}`),
      sessionId: `missing-path-${Date.now()}`,
      hasSession: false,
      provider: 'plain-shell',
      isPlainShell: true,
    })
  );

  assert.equal(spawnCount, 0);
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>),
    [{ type: 'error', message: 'Invalid project path' }]
  );
});

type SpawnCall = { shell: string; args: string[]; command: string; env: Record<string, string | undefined> };

/**
 * Records every pty spawn. `codexCommandLine` stands in for the Codex install
 * resolver, so no test depends on the Codex installed on this machine; null
 * (no Codex found) launches a bare `codex`.
 */
function spawnRecorder(resumeSessionId: string | null = null, codexCommandLine: string[] | null = null) {
  const calls: SpawnCall[] = [];
  const dependencies = {
    resolveProviderSessionId: () => resumeSessionId,
    resolveCodexCommandLine: () => codexCommandLine,
    spawnPty: (shell: string, args: string | string[], options?: { env?: Record<string, string | undefined> }) => {
      calls.push({
        shell,
        args: Array.isArray(args) ? args : [args],
        command: Array.isArray(args) ? args[args.length - 1] : args,
        env: options?.env ?? {},
      });
      return createFakePty() as never;
    },
  };
  return { calls, dependencies };
}

let launchCount = 0;

test('Windows PTY preserves the Codex terminal-title array through PowerShell native argument parsing', async (context) => {
  if (os.platform() !== 'win32') { context.skip('requires Windows PowerShell and ConPTY'); return; }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-codex-argv-'));
  const probePath = path.join(directory, 'probe.cjs');
  const outputPath = path.join(directory, 'args.json');
  fs.writeFileSync(probePath, "require('node:fs').writeFileSync(process.env.CLOUDCLI_TEST_ARGV_FILE, JSON.stringify(process.argv.slice(2)));");
  context.after(() => {
    fs.rmSync(probePath, { force: true });
    fs.rmSync(outputPath, { force: true });
    fs.rmdirSync(directory);
  });
  const { calls, dependencies } = spawnRecorder('existing-thread', [process.execPath, probePath]);
  launch(dependencies, { provider: 'codex' });
  launch(dependencies, { provider: 'codex', hasSession: true });
  for (const call of calls) {
    fs.rmSync(outputPath, { force: true });
    const terminal = pty.spawn(call.shell, call.args, {
      cwd: process.cwd(), cols: 100, rows: 24, useConptyDll: true,
      env: { ...process.env, CLOUDCLI_TEST_ARGV_FILE: outputPath },
    });
    const drain = terminal.onData(() => undefined);
    try {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(outputPath) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.ok(fs.existsSync(outputPath), 'the native process received its arguments');
      const args = JSON.parse(fs.readFileSync(outputPath, 'utf8')) as string[];
      assert.equal(args[args.indexOf('-c') + 1], "tui.terminal_title=['session-id']");
    } finally { drain.dispose(); terminal.kill(); }
  }
});

test('Windows retains PowerShell after agent exit and an interrupted resume never launches another agent', (context) => {
  context.mock.method(os, 'platform', () => 'win32');
  const { calls, dependencies } = spawnRecorder('existing-thread');
  launch(dependencies, { provider: 'codex', hasSession: true });
  launch(dependencies, { provider: 'claude', hasSession: true });
  assert.deepEqual(calls.map((call) => call.args), [
    ['-NoExit', '-Command', `codex resume "existing-thread" -c 'tui.terminal_title=[''session-id'']'`],
    ['-NoExit', '-Command', 'claude --resume "existing-thread"'],
  ]);
});

function launch(
  dependencies: ReturnType<typeof spawnRecorder>['dependencies'],
  init: Record<string, unknown>,
  projectPath = process.cwd()
) {
  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  launchCount += 1;
  socket.emit(
    'message',
    JSON.stringify({
      type: 'init',
      projectPath,
      sessionId: `scheme-${launchCount}-${Date.now()}`,
      hasSession: false,
      // Launch-option tests deliberately start a new process for each variant.
      forceRestart: true,
      ...init,
    })
  );
  return socket;
}

type ClaudeConfigFixture = {
  configHome: string;
  home: string;
  projectPath: string;
  write: (filePath: string, contents: unknown) => void;
};

/**
 * Runs `body` against a throwaway CLAUDE_CONFIG_DIR, HOME and project folder,
 * so the user's real Claude config and app data folder never leak into (or
 * out of) the tests. `homeName` names the HOME folder, to test awkward paths.
 */
function withClaudeConfig(body: (fixture: ClaudeConfigFixture) => void, homeName = 'home') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-claude-theme-'));
  const configHome = path.join(root, 'config');
  const home = path.join(root, homeName);
  const projectPath = path.join(root, 'project');
  fs.mkdirSync(configHome, { recursive: true });
  fs.mkdirSync(projectPath, { recursive: true });
  const savedEnv = {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    FRIDAY_DATA_DIR: process.env.FRIDAY_DATA_DIR,
    FRIDAY_CONFIG_DIR: process.env.FRIDAY_CONFIG_DIR,
    CLOUDCLI_DATA_DIR: process.env.CLOUDCLI_DATA_DIR,
    CLOUDCLI_CONFIG_DIR: process.env.CLOUDCLI_CONFIG_DIR,
  };
  process.env.CLAUDE_CONFIG_DIR = configHome;
  // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.FRIDAY_DATA_DIR;
  delete process.env.FRIDAY_CONFIG_DIR;
  delete process.env.CLOUDCLI_DATA_DIR;
  delete process.env.CLOUDCLI_CONFIG_DIR;

  const write = (filePath: string, contents: unknown) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, typeof contents === 'string' ? contents : JSON.stringify(contents));
  };

  try {
    body({ configHome, home, projectPath, write });
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The server-owned settings file a light launch points `--settings` at. The
// default fixture HOME has no quote in it, so bash quoting is a plain wrap.
const themeSettingsPath = (theme: string) =>
  path.join(os.homedir(), '.friday', `claude-shell-theme-${theme}.json`);
const themeFlag = (theme: string) => ` --settings '${themeSettingsPath(theme)}'`;

// The flag outranks the user's own settings, so a dark Shell tab must not send
// one: it would turn a daltonized or ANSI theme back into the plain dark one.
test('a dark Shell tab launches claude exactly as before, whatever the user theme is', () => {
  withClaudeConfig(({ configHome, home, projectPath, write }) => {
    write(path.join(configHome, 'settings.json'), { theme: 'dark-daltonized' });
    const { calls, dependencies } = spawnRecorder('resumed-session-id');

    launch(dependencies, { provider: 'claude', colorScheme: 'dark' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'dark', bypassPermissions: true }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'dark', hasSession: true }, projectPath);
    launch(dependencies, { provider: 'claude' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'sepia' }, projectPath);

    if (os.platform() !== 'win32') {
      assert.deepEqual(
        calls.map((call) => call.command),
        [
          'claude',
          'claude --dangerously-skip-permissions',
          'claude --resume "resumed-session-id"',
          'claude',
          'claude',
        ]
      );
    }
    assert.equal(calls[0].env.COLORFGBG, '15;0');
    assert.equal(calls[3].env.COLORFGBG, process.env.COLORFGBG);
    assert.equal(calls[4].env.COLORFGBG, process.env.COLORFGBG);
    assert.equal(fs.existsSync(path.join(home, '.friday')), false, 'a dark launch writes no file');
  });
});

// Claude Code defaults to its dark theme whatever the terminal looks like, so a
// light Shell tab showed dark prompt bands until the launch carried a light one.
test('a light Shell tab swaps a dark Claude theme for its light variant', () => {
  const cases: Array<[string | undefined, string]> = [
    [undefined, 'light'],
    ['dark', 'light'],
    ['dark-daltonized', 'light-daltonized'],
    ['dark-ansi', 'light-ansi'],
  ];

  for (const [userTheme, expectedTheme] of cases) {
    withClaudeConfig(({ configHome, projectPath, write }) => {
      if (userTheme) {
        write(path.join(configHome, 'settings.json'), { theme: userTheme, verbose: true });
      }
      const { calls, dependencies } = spawnRecorder();

      launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

      assert.equal(calls.length, 1);
      if (os.platform() !== 'win32') {
        assert.equal(calls[0].command, `claude${themeFlag(expectedTheme)}`, `user theme ${userTheme}`);
      }
      assert.deepEqual(JSON.parse(fs.readFileSync(themeSettingsPath(expectedTheme), 'utf8')), {
        theme: expectedTheme,
      });
      assert.equal(calls[0].env.COLORFGBG, '0;15');
    });
  }
});

test('a light Shell tab keeps a light, auto or custom theme the user chose', () => {
  for (const userTheme of ['light', 'light-daltonized', 'light-ansi', 'auto', 'custom:solarized']) {
    withClaudeConfig(({ configHome, projectPath, write }) => {
      write(path.join(configHome, 'settings.json'), { theme: userTheme });
      const { calls, dependencies } = spawnRecorder();

      launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

      assert.deepEqual(calls.map((call) => call.command), ['claude'], `user theme ${userTheme}`);
      assert.equal(calls[0].env.COLORFGBG, '0;15');
    });
  }
});

// Mirrors resolveSetting("theme") of Claude Code 2.1.280: local, project and user
// settings first, then the legacy `theme` key of the global config.
test('the Claude theme is read in the CLI order, including the legacy global config', () => {
  const lightLaunch = (projectPath: string) => {
    const { calls, dependencies } = spawnRecorder();
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    return calls[0].command;
  };
  if (os.platform() === 'win32') {
    return;
  }

  withClaudeConfig(({ configHome, projectPath, write }) => {
    write(path.join(configHome, '.claude.json'), { theme: 'dark-daltonized' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-daltonized')}`);

    write(path.join(configHome, 'settings.json'), { theme: 'sepia' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-daltonized')}`, 'invalid value is unset');

    write(path.join(configHome, 'settings.json'), { theme: 'dark-ansi' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-ansi')}`, 'settings beat legacy config');

    write(path.join(projectPath, '.claude', 'settings.json'), { theme: 'light' });
    assert.equal(lightLaunch(projectPath), 'claude', 'project settings beat user settings');

    write(path.join(projectPath, '.claude', 'settings.local.json'), { theme: 'dark-daltonized' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-daltonized')}`, 'local beats project');
  });

  withClaudeConfig(({ configHome, projectPath, write }) => {
    write(path.join(configHome, '.claude.json'), { theme: 'dark-daltonized' });
    write(path.join(configHome, '.config.json'), { theme: 'dark-ansi' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-ansi')}`, 'legacy .config.json wins');
  });

  // Without CLAUDE_CONFIG_DIR the CLI reads ~/.claude/settings.json and ~/.claude.json.
  withClaudeConfig(({ projectPath, write }) => {
    delete process.env.CLAUDE_CONFIG_DIR;
    const home = process.env.HOME as string;
    write(path.join(home, '.claude.json'), { theme: 'dark-ansi' });
    assert.equal(lightLaunch(projectPath), `claude${themeFlag('light-ansi')}`);

    write(path.join(home, '.claude', 'settings.json'), { theme: 'light-daltonized' });
    assert.equal(lightLaunch(projectPath), 'claude');
  });
});

test('an unreadable or unparsable Claude config counts as unset and never blocks the launch', () => {
  withClaudeConfig(({ configHome, projectPath, write }) => {
    // A directory where a file is expected fails to read with EISDIR.
    fs.mkdirSync(path.join(configHome, 'settings.json'));
    write(path.join(configHome, '.claude.json'), '{"theme": "dark-daltonized",');
    write(path.join(projectPath, '.claude', 'settings.local.json'), 'not json');
    write(path.join(projectPath, '.claude', 'settings.json'), '["dark-ansi"]');
    const { calls, dependencies } = spawnRecorder();

    const socket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      assert.equal(calls[0].command, `claude${themeFlag('light')}`);
    }
    const frames = socket.frames.map((frame) => JSON.parse(frame) as { type: string });
    assert.deepEqual(frames.map((frame) => frame.type), ['output', 'claude_theme']);
  });
});

// The project can be a cloned repository, and the repository decides what its
// `.claude/settings.local.json` is. Reading a symlink to a FIFO blocked the
// server until something wrote to it; one to /dev/zero exhausted its memory.
test('a Claude config that is not a regular file is skipped without being opened', (t) => {
  if (os.platform() === 'win32') {
    t.skip('needs mkfifo and /dev/null');
    return;
  }
  withClaudeConfig(({ configHome, projectPath }) => {
    const fifoPath = path.join(projectPath, 'settings.fifo');
    execFileSync('mkfifo', [fifoPath]);
    fs.mkdirSync(path.join(projectPath, '.claude'));
    fs.symlinkSync(fifoPath, path.join(projectPath, '.claude', 'settings.local.json'));
    fs.symlinkSync('/dev/null', path.join(projectPath, '.claude', 'settings.json'));
    fs.symlinkSync(os.tmpdir(), path.join(configHome, 'settings.json'));
    // A reader that opened the FIFO would get a dark-daltonized theme from this
    // writer (and so launch light-daltonized) instead of blocking forever. A
    // launch that skips it falls through to the default dark theme.
    const writer = spawn('sh', ['-c', `printf %s '{"theme":"dark-daltonized"}' > "$0"`, fifoPath], {
      stdio: 'ignore',
    });
    try {
      const { calls, dependencies } = spawnRecorder();
      const startedAt = Date.now();

      const socket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

      assert.ok(Date.now() - startedAt < 1000, 'the launch did not wait for the FIFO');
      assert.deepEqual(calls.map((call) => call.command), [`claude${themeFlag('light')}`]);
      const frames = socket.frames.map((frame) => JSON.parse(frame) as { type: string });
      assert.deepEqual(frames.map((frame) => frame.type), ['output', 'claude_theme']);
    } finally {
      writer.kill();
    }
  });
});

test('an oversized Claude config is skipped without being read', (t) => {
  withClaudeConfig(({ configHome, projectPath }) => {
    const settingsPath = path.join(configHome, 'settings.json');
    // The CLI refuses settings files over 2 MiB. A sparse tail takes the file
    // past that cap without using the disk.
    fs.writeFileSync(settingsPath, '{"theme":"dark-daltonized"}');
    fs.truncateSync(settingsPath, 2 * 1024 * 1024 + 1);
    const readFileSync = t.mock.method(fs, 'readFileSync');
    const { calls, dependencies } = spawnRecorder();

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    const readPaths = readFileSync.mock.calls.map((call) => String(call.arguments[0]));
    assert.equal(readPaths.includes(settingsPath), false, 'the oversized file was read');
    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      assert.equal(calls[0].command, `claude${themeFlag('light')}`);
    }
  });
});

test('the legacy global config may be bigger than a settings file', () => {
  withClaudeConfig(({ configHome, projectPath, write }) => {
    // `~/.claude.json` keeps per-project history and can grow to several MB.
    write(path.join(configHome, '.claude.json'), {
      theme: 'dark-daltonized',
      padding: 'x'.repeat(3 * 1024 * 1024),
    });
    const { calls, dependencies } = spawnRecorder();

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      assert.equal(calls[0].command, `claude${themeFlag('light-daltonized')}`);
    }
  });
});

test('the light theme rides along with bypass and resume launches', () => {
  withClaudeConfig(({ projectPath }) => {
    const { calls, dependencies } = spawnRecorder('resumed-session-id');

    launch(
      dependencies,
      { hasSession: true, provider: 'claude', bypassPermissions: true, colorScheme: 'light' },
      projectPath
    );

    assert.equal(calls.length, 1);
    if (os.platform() !== 'win32') {
      const flags = ` --dangerously-skip-permissions${themeFlag('light')}`;
      assert.equal(calls[0].command, `claude --resume "resumed-session-id"${flags}`);
    }
  });
});

// The file lives in the app's own data folder: the user's Claude config and
// the project are only ever read.
test('the light theme settings file is written once to the app data folder', () => {
  withClaudeConfig(({ configHome, home, projectPath, write }) => {
    write(path.join(configHome, 'settings.json'), { theme: 'dark-daltonized' });
    const configBefore = fs.readdirSync(configHome).sort();
    const settingsPath = path.join(home, '.friday', 'claude-shell-theme-light-daltonized.json');
    const { calls, dependencies } = spawnRecorder();

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{"theme":"light-daltonized"}\n');

    // Unchanged contents are not rewritten.
    const past = new Date('2020-01-01T00:00:00Z');
    fs.utimesSync(settingsPath, past, past);
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    assert.equal(fs.statSync(settingsPath).mtimeMs, past.getTime());

    // Stale contents are replaced.
    fs.writeFileSync(settingsPath, '{"theme":"dark"}');
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), '{"theme":"light-daltonized"}\n');

    assert.equal(calls.length, 3);
    assert.deepEqual(fs.readdirSync(path.join(home, '.friday')), ['claude-shell-theme-light-daltonized.json']);
    assert.deepEqual(fs.readdirSync(configHome).sort(), configBefore);
    assert.equal(fs.existsSync(path.join(projectPath, '.claude')), false);
  });
});

// Windows runs the command through `powershell.exe -Command`, which is why the
// theme travels as a file path: PowerShell strips the double quotes of inline
// JSON when it hands an argument to a native program.
test('the settings file path is quoted for bash and for PowerShell', (t) => {
  if (os.platform() === 'win32') {
    t.skip('asserts the bash launch and POSIX paths first');
    return;
  }
  withClaudeConfig(({ home, projectPath }) => {
    const settingsPath = path.join(home, '.friday', 'claude-shell-theme-light.json');
    const { calls, dependencies } = spawnRecorder('resumed-session-id');

    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'light', hasSession: true }, projectPath);
    t.mock.method(os, 'platform', () => 'win32');
    launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'claude', colorScheme: 'light', hasSession: true }, projectPath);

    const bashFlag = ` --settings '${settingsPath.replace(/'/g, `'\\''`)}'`;
    const powerShellFlag = ` --settings '${settingsPath.replace(/['\u2019]/g, '$&$&')}'`;
    assert.ok(settingsPath.includes("it's a \u2019quoted\u2019 home"), settingsPath);
    assert.deepEqual(calls.map((call) => [call.shell, ...call.args]), [
      ['bash', '-c', `claude${bashFlag}`],
      ['bash', '-c', `claude --resume "resumed-session-id"${bashFlag}`],
      ['powershell.exe', '-NoExit', '-Command', `claude${powerShellFlag}`],
      [
        'powershell.exe',
        '-NoExit',
        '-Command',
        `claude --resume "resumed-session-id"${powerShellFlag}`,
      ],
    ]);
    // Spelled out once, so the escaping above is not only checked against itself.
    assert.ok(calls[0].command.endsWith(`/it'\\''s a \u2019quoted\u2019 home/.friday/claude-shell-theme-light.json'`));
    assert.ok(calls[2].command.endsWith(`/it''s a \u2019\u2019quoted\u2019\u2019 home/.friday/claude-shell-theme-light.json'`));
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { theme: 'light' });
  }, "it's a \u2019quoted\u2019 home");
});

// The Shell starts the Codex install that chats run, by path: under `npm run`
// a bare `codex` would find the bundled CLI in CloudCLI's node_modules/.bin
// first, even when the user's own Codex is newer.
test('codex launches the resolved install by path, quoted for bash and for PowerShell', (t) => {
  if (os.platform() === 'win32') {
    t.skip('asserts the bash launch first');
    return;
  }
  const commandLine = ['/opt/node 24/bin/node', "/home/it's/lib/node_modules/@openai/codex/bin/codex.js"];
  const { calls, dependencies } = spawnRecorder('codex-thread-1', commandLine);

  launch(dependencies, { provider: 'codex' });
  launch(dependencies, { provider: 'codex', hasSession: true });
  t.mock.method(os, 'platform', () => 'win32');
  launch(dependencies, { provider: 'codex' });
  launch(dependencies, { provider: 'codex', hasSession: true });

  const bash = `'/opt/node 24/bin/node' '/home/it'\\''s/lib/node_modules/@openai/codex/bin/codex.js'`;
  const powerShell = `& '/opt/node 24/bin/node' '/home/it''s/lib/node_modules/@openai/codex/bin/codex.js'`;
  assert.deepEqual(calls.map((call) => [call.shell, ...call.args]), [
    ['bash', '-c', `${bash} -c 'tui.terminal_title=["session-id"]'`],
    ['bash', '-c', `${bash} resume "codex-thread-1" -c 'tui.terminal_title=["session-id"]'`],
    ['powershell.exe', '-NoExit', '-Command', `${powerShell} -c 'tui.terminal_title=[''session-id'']'`],
    [
      'powershell.exe',
      '-NoExit',
      '-Command',
      `${powerShell} resume "codex-thread-1" -c 'tui.terminal_title=[''session-id'']'`,
    ],
  ]);
});

test('a settings file that cannot be written drops the flag, logs once and still launches', (t) => {
  withClaudeConfig(({ home, projectPath, write }) => {
    // A file where the app data folder should be makes every write fail.
    write(path.join(home, '.friday'), 'not a folder');
    const warn = t.mock.method(console, 'warn', () => undefined);
    const { calls, dependencies } = spawnRecorder();

    const firstSocket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);
    const secondSocket = launch(dependencies, { provider: 'claude', colorScheme: 'light' }, projectPath);

    assert.deepEqual(calls.map((call) => call.command), ['claude', 'claude']);
    assert.deepEqual(calls.map((call) => call.env.COLORFGBG), ['0;15', '0;15']);
    // The CLI paints its dark default in either app theme, so no restart hint.
    for (const socket of [firstSocket, secondSocket]) {
      const frames = socket.frames.map((frame) => JSON.parse(frame) as { type: string });
      assert.deepEqual(frames.map((frame) => frame.type), ['output']);
    }
    assert.equal(warn.mock.callCount(), 1);
    assert.match(String(warn.mock.calls[0].arguments[0]), /Claude theme settings file/);
  });
});

// A running CLI keeps its launch-time colours. The client is told the theme the
// pty's claude was launched for, also when it reattaches later in another theme,
// so the Shell can suggest a restart when they differ.
test('claude launches report the app theme they started in, also on reattach', () => {
  withClaudeConfig(({ projectPath }) => {
    const { calls, dependencies } = spawnRecorder();
    const themeFrames = (socket: ReturnType<typeof createFakeSocket>) =>
      socket.frames
        .map((frame) => JSON.parse(frame) as Record<string, unknown>)
        .filter((frame) => frame.type === 'claude_theme');
    const sessionId = `claude-theme-${Date.now()}`;
    const attach = (colorScheme: string) => {
      const socket = createFakeSocket();
      handleShellConnection(socket as never, dependencies);
      socket.emit(
        'message',
        JSON.stringify({ type: 'init', projectPath, sessionId, hasSession: false, provider: 'claude', colorScheme })
      );
      return socket;
    };

    const firstSocket = attach('light');
    const reattachedSocket = attach('dark');

    assert.equal(calls.length, 1, 'the second init reattached to the running pty');
    assert.deepEqual(themeFrames(firstSocket), [{ type: 'claude_theme', colorScheme: 'light' }]);
    assert.deepEqual(themeFrames(reattachedSocket), [{ type: 'claude_theme', colorScheme: 'light' }]);

    const darkSocket = launch(dependencies, { provider: 'claude', colorScheme: 'dark' }, projectPath);
    assert.deepEqual(themeFrames(darkSocket), [{ type: 'claude_theme', colorScheme: 'dark' }]);

    const silentLaunches = [
      launch(dependencies, { provider: 'claude' }, projectPath),
      launch(dependencies, { provider: 'claude', initialCommand: 'claude /login', colorScheme: 'light' }, projectPath),
      launch(dependencies, { provider: 'codex', colorScheme: 'light' }, projectPath),
      launch(dependencies, { provider: 'plain-shell', isPlainShell: true, colorScheme: 'light' }, projectPath),
    ];
    assert.deepEqual(silentLaunches.map(themeFrames), [[], [], [], []]);
  });
});

// A restart only helps when the CLI's colours follow the app theme. A light or
// custom theme the user chose paints the same in either app theme.
test('the restart hint is only offered when a restart would change the CLI colours', () => {
  for (const [userTheme, expectsHint] of [
    ['dark-daltonized', true],
    ['auto', true],
    ['light', false],
    ['light-daltonized', false],
    ['custom:mine', false],
  ] as const) {
    withClaudeConfig(({ configHome, projectPath, write }) => {
      write(path.join(configHome, 'settings.json'), { theme: userTheme });
      const { dependencies } = spawnRecorder();

      for (const colorScheme of ['light', 'dark']) {
        const socket = launch(dependencies, { provider: 'claude', colorScheme }, projectPath);
        const themeFrames = socket.frames
          .map((frame) => JSON.parse(frame) as Record<string, unknown>)
          .filter((frame) => frame.type === 'claude_theme');
        assert.deepEqual(
          themeFrames,
          expectsHint ? [{ type: 'claude_theme', colorScheme }] : [],
          `${userTheme} in a ${colorScheme} tab`,
        );
      }
    });
  }
});

test('other shells and initial commands only get the COLORFGBG hint', () => {
  withClaudeConfig(({ projectPath }) => {
    const { calls, dependencies } = spawnRecorder();
    const loginCommand = 'claude --dangerously-skip-permissions /login';

    launch(
      dependencies,
      { provider: 'plain-shell', isPlainShell: true, initialCommand: 'npx task-master init', colorScheme: 'light' },
      projectPath
    );
    launch(dependencies, { provider: 'claude', initialCommand: loginCommand, colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'codex', colorScheme: 'light' }, projectPath);
    launch(dependencies, { provider: 'codex', colorScheme: 'dark' }, projectPath);

    assert.deepEqual(calls.slice(0, 2).map((call) => call.command), ['npx task-master init', loginCommand]);
    assert.match(calls[2].command, /^codex -c /);
    assert.equal(calls[2].command, calls[3].command, 'the app theme does not alter Codex flags');
    assert.deepEqual(
      calls.map((call) => call.env.COLORFGBG),
      ['0;15', '0;15', '0;15', '15;0']
    );
  });
});

test('a tracked fresh Claude terminal pre-allocates --session-id, binds on first submit, and reuses the PTY on resume', () => {
  const spawned: Array<{ command: string; pty: ReturnType<typeof createFakePty> }> = [];
  const dependencies = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty: (_file: string, args: string | string[]) => {
      const command = Array.isArray(args) ? (args[args.length - 1] ?? '') : args;
      const fake = createFakePty();
      spawned.push({ command, pty: fake });
      return fake as never;
    },
  };

  const first = createFakeSocket();
  handleShellConnection(first as never, dependencies);
  first.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'claude',
    terminalId: `claude-track-${Date.now()}`,
    hasSession: false,
    trackNewSession: true,
  }));

  assert.equal(spawned.length, 1);
  const match = spawned[0].command.match(/--session-id "([0-9a-f-]+)"/);
  assert.ok(match, `expected --session-id flag in ${spawned[0].command}`);
  const expectedId = match[1];

  // Typing without pressing Enter must not prematurely bind an empty session.
  first.emit('message', JSON.stringify({ type: 'input', data: 'hello' }));
  assert.equal(
    first.frames.some((frame) => JSON.parse(frame).type === 'session'),
    false,
  );

  // Submitting the first prompt binds the session and pushes it to the client.
  first.emit('message', JSON.stringify({ type: 'input', data: '\r' }));
  const sessionFrames = first.frames
    .map((frame) => JSON.parse(frame) as { type: string; sessionId?: string; provider?: string })
    .filter((frame) => frame.type === 'session');
  assert.deepEqual(sessionFrames, [{ type: 'session', sessionId: expectedId, provider: 'claude' }]);

  // Opening the bound session from the sidebar reattaches to the running PTY instead of spawning a second CLI.
  const resumed = createFakeSocket();
  handleShellConnection(resumed as never, dependencies);
  resumed.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'claude',
    sessionId: expectedId,
    hasSession: true,
  }));
  assert.equal(spawned.length, 1);
  assert.ok(resumed.frames.some((frame) => JSON.parse(frame).type === 'replay'));

  spawned[0].pty.emitExit();
});

test('a tracked fresh AGY terminal tails its --log-file to bind the conversation UUID and cleans up on exit', async () => {
  const spawned: Array<{ command: string; pty: ReturnType<typeof createFakePty> }> = [];
  const dependencies = {
    resolveProviderSessionId: (id: string) => id,
    spawnPty: (_file: string, args: string | string[]) => {
      const command = Array.isArray(args) ? (args[args.length - 1] ?? '') : args;
      const fake = createFakePty();
      spawned.push({ command, pty: fake });
      return fake as never;
    },
  };

  const socket = createFakeSocket();
  handleShellConnection(socket as never, dependencies);
  socket.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    terminalId: `agy-track-${Date.now()}`,
    hasSession: false,
    trackNewSession: true,
  }));

  assert.equal(spawned.length, 1);
  const logMatch = spawned[0].command.match(/--log-file '([^']+)'/);
  assert.ok(logMatch, `expected --log-file flag in ${spawned[0].command}`);
  const logFile = logMatch[1];

  const firstId = '11111111-2222-3333-4444-555555555555';
  fs.writeFileSync(
    logFile,
    `I1202 10:00:01.000000 10 server.go:1255] Created conversation ${firstId} (backend=BACKEND_TYPE_UNSPECIFIED)\n`,
    'utf8',
  );

  await new Promise((resolve) => setTimeout(resolve, 600));

  const sessionFrames = socket.frames
    .map((frame) => JSON.parse(frame) as { type: string; sessionId?: string; provider?: string })
    .filter((frame) => frame.type === 'session');
  assert.deepEqual(sessionFrames, [{ type: 'session', sessionId: firstId, provider: 'agy' }]);

  // Re-opening that bound conversation reattaches to the running PTY without spawning a competing AGY process.
  const resumed = createFakeSocket();
  handleShellConnection(resumed as never, dependencies);
  resumed.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    sessionId: firstId,
    hasSession: true,
  }));
  assert.equal(spawned.length, 1);
  assert.ok(resumed.frames.some((frame) => JSON.parse(frame).type === 'replay'));

  spawned[0].pty.emitExit();
  assert.equal(fs.existsSync(logFile), false, 'temp AGY log file should be removed when the PTY exits');
});

test('shell output sends the leading chunk immediately and coalesces rapid burst chunks into one frame', async () => {
  const pty = createFakePty();
  const socket = createFakeSocket();
  handleShellConnection(socket as never, {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  });

  socket.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'plain-shell',
    isPlainShell: true,
    terminalId: `coalesce-${Date.now()}`,
  }));
  socket.frames.length = 0;

  // Leading chunk flushes synchronously (0ms added echo latency).
  pty.emitData('a');
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame)),
    [{ type: 'output', data: 'a' }],
  );

  // Subsequent burst chunks within the coalesce window merge into one WebSocket frame.
  socket.frames.length = 0;
  pty.emitData('b');
  pty.emitData('c');
  pty.emitData('d');
  assert.equal(socket.frames.length, 0);

  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame)),
    [{ type: 'output', data: 'bcd' }],
  );

  pty.emitExit();
});

test('shell websocket intercepts split DECRQM 2026 queries, replies to PTY immediately, and coalesces DEC 2026 frames', () => {
  const pty = createFakePty();
  const socket = createFakeSocket();
  handleShellConnection(socket as never, {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  });

  const terminalId = `decrqm-${Date.now()}`;
  socket.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    terminalId,
  }));
  socket.frames.length = 0;

  // Split `\x1b[?2026$p` across two PTY reads -> server replies `\x1b[?2026;2$y` directly to PTY
  // and strips the query so xterm never sees it or sends a conflicting `\x1b[?2026;0$y`.
  pty.emitData('\x1b[?2026');
  assert.deepEqual(pty.inputs, []);
  pty.emitData('$p');
  assert.deepEqual(pty.inputs, [DEC_SYNC_REPORT_RESET]);
  assert.equal(socket.frames.length, 0);

  // Subsequent multi-chunk DEC 2026 synchronized frame emits in ONE WS output message with markers stripped.
  pty.emitData(`${DEC_SYNC_START}\x1b[2K\x1b[1A`);
  assert.equal(socket.frames.length, 0);
  pty.emitData(`Redrawn TUI frame${DEC_SYNC_END}`);
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame)),
    [{ type: 'output', data: '\x1b[2K\x1b[1ARedrawn TUI frame' }],
  );

  // Reattaching replay also strips any historical DECRQM query from buffer.
  const reattached = createFakeSocket();
  handleShellConnection(reattached as never, {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  });
  reattached.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    terminalId,
  }));
  const replayFrame = reattached.frames
    .map((frame) => JSON.parse(frame) as { type: string; data?: string })
    .find((frame) => frame.type === 'replay');
  assert.ok(replayFrame);
  assert.equal(replayFrame.data?.includes(DEC_SYNC_QUERY), false);

  pty.emitExit();
});

test('TUI redraw chunks with clear-line/cursor-up or hidden cursor coalesce via trailing-edge instead of leading-edge splitting', async () => {
  const pty = createFakePty();
  const socket = createFakeSocket();
  handleShellConnection(socket as never, {
    resolveProviderSessionId: () => null,
    spawnPty: () => pty as never,
  });

  socket.emit('message', JSON.stringify({
    type: 'init',
    projectPath: os.tmpdir(),
    provider: 'agy',
    terminalId: `tui-coalesce-${Date.now()}`,
  }));
  socket.frames.length = 0;

  // First chunk contains clear-line + cursor-up (classic macOS 1024B split head) -> must NOT flush at 0ms.
  pty.emitData('\x1b[2K\x1b[1A\x1b[2K');
  assert.equal(socket.frames.length, 0);
  pty.emitData('Repainted line content');
  assert.equal(socket.frames.length, 0);

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame)),
    [{ type: 'output', data: '\x1b[2K\x1b[1A\x1b[2KRepainted line content' }],
  );

  // Hidden cursor block (`\x1b[?25l` ... `\x1b[?25h`) holds across chunks and flushes immediately once cursor shows.
  socket.frames.length = 0;
  pty.emitData('\x1b[?25l\x1b[H\x1b[2J');
  assert.equal(socket.frames.length, 0);
  pty.emitData('Screen body');
  assert.equal(socket.frames.length, 0);
  pty.emitData(' footer\x1b[?25h');
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame)),
    [{ type: 'output', data: '\x1b[?25l\x1b[H\x1b[2JScreen body footer\x1b[?25h' }],
  );

  // After the coalesce window elapses, a short plain keystroke echo still flushes at 0ms.
  await new Promise((resolve) => setTimeout(resolve, 15));
  socket.frames.length = 0;
  pty.emitData('k');
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame)),
    [{ type: 'output', data: 'k' }],
  );

  // Long non-control chunk (>64 bytes, e.g. 1024B macOS PTY slice) also coalesces via trailing-edge.
  await new Promise((resolve) => setTimeout(resolve, 15));
  socket.frames.length = 0;
  const part1 = 'x'.repeat(1024);
  const part2 = 'y'.repeat(128);
  pty.emitData(part1);
  assert.equal(socket.frames.length, 0);
  pty.emitData(part2);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(
    socket.frames.map((frame) => JSON.parse(frame)),
    [{ type: 'output', data: `${part1}${part2}` }],
  );

  // Also verify replay strips DECRQM query if present.
  pty.emitData(DEC_SYNC_QUERY);
  assert.equal(pty.inputs.includes(DEC_SYNC_REPORT_RESET), true);

  pty.emitExit();
});

test('resolvePlainShellLaunch prefers account login shell on POSIX, falls back cleanly, and preserves Windows PowerShell', () => {
  const existing = new Set([
    '/bin/zsh',
    '/bin/bash',
    '/bin/sh',
    '/usr/bin/fish',
    '/usr/local/bin/pwsh',
    '/opt/custom/mysh',
  ]);
  const isExecutable = (filePath: string) => existing.has(filePath);

  // macOS: prefers os.userInfo().shell even when env.SHELL is missing (e.g. launchd) or different.
  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'darwin',
      env: {},
      getUserShell: () => '/bin/zsh',
      isExecutable,
    }),
    { shell: '/bin/zsh', args: ['-l'], envShell: '/bin/zsh' },
  );

  // Rejects nologin / false / missing account shell and falls back to env.SHELL.
  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'linux',
      env: { SHELL: '/usr/bin/fish' },
      getUserShell: () => '/usr/sbin/nologin',
      isExecutable,
    }),
    { shell: '/usr/bin/fish', args: ['-l'], envShell: '/usr/bin/fish' },
  );

  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'darwin',
      env: { SHELL: '/bin/zsh' },
      getUserShell: () => '/nonexistent/shell',
      isExecutable,
    }),
    { shell: '/bin/zsh', args: ['-l'], envShell: '/bin/zsh' },
  );

  // Falls back to platform system shell when both account shell and env.SHELL are unusable.
  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'darwin',
      env: { SHELL: '/usr/bin/false' },
      getUserShell: () => null,
      isExecutable,
    }),
    { shell: '/bin/zsh', args: ['-l'], envShell: '/bin/zsh' },
  );

  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'linux',
      env: {},
      getUserShell: () => null,
      isExecutable,
    }),
    { shell: '/bin/bash', args: ['-l'], envShell: '/bin/bash' },
  );

  // Shell-specific login flags: pwsh uses -Login, unknown shells omit -l to avoid flag errors.
  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'linux',
      env: {},
      getUserShell: () => '/usr/local/bin/pwsh',
      isExecutable,
    }),
    { shell: '/usr/local/bin/pwsh', args: ['-Login'], envShell: '/usr/local/bin/pwsh' },
  );

  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'linux',
      env: {},
      getUserShell: () => '/opt/custom/mysh',
      isExecutable,
    }),
    { shell: '/opt/custom/mysh', args: [], envShell: '/opt/custom/mysh' },
  );

  // Windows retains PowerShell unchanged.
  assert.deepEqual(
    resolvePlainShellLaunch({
      platform: 'win32',
      env: { SHELL: '/bin/zsh' },
      getUserShell: () => '/bin/zsh',
      isExecutable,
    }),
    { shell: 'powershell.exe', args: ['-NoExit', '-Command', ''] },
  );
});

test('plain interactive terminals use resolved login shell while initialCommand and Agent sessions keep existing shell launch', () => {
  const calls: Array<{
    shell: string;
    args: string | string[];
    env: Record<string, string | undefined>;
  }> = [];
  let resolverInvocations = 0;

  const launch = (payload: Record<string, unknown>) => {
    const fakePty = createFakePty();
    const socket = createFakeSocket();
    handleShellConnection(socket as never, {
      resolveProviderSessionId: () => null,
      resolvePlainShellLaunch: () => {
        resolverInvocations += 1;
        return { shell: '/bin/zsh', args: ['-l'], envShell: '/bin/zsh' };
      },
      spawnPty: (shell, args, options) => {
        calls.push({
          shell,
          args,
          env: (options?.env ?? {}) as Record<string, string | undefined>,
        });
        return fakePty as never;
      },
    });
    socket.emit('message', JSON.stringify({
      type: 'init',
      projectPath: os.tmpdir(),
      terminalId: `plain-shell-scope-${Date.now()}-${calls.length}`,
      ...payload,
    }));
    fakePty.emitExit();
  };

  // 1. Plain interactive terminal (isPlainShell, no initialCommand) -> uses resolved login shell + aligns env.SHELL.
  launch({ provider: 'plain-shell', isPlainShell: true });
  assert.equal(resolverInvocations, 1);
  assert.equal(calls[0].shell, '/bin/zsh');
  assert.deepEqual(calls[0].args, ['-l']);
  assert.equal(calls[0].env.SHELL, '/bin/zsh');

  // 2. Plain shell WITH initialCommand -> keeps existing command wrapper, does NOT call plain interactive resolver.
  launch({ provider: 'plain-shell', isPlainShell: true, initialCommand: 'echo hi' });
  assert.equal(resolverInvocations, 1);
  assert.equal(calls[1].shell, os.platform() === 'win32' ? 'powershell.exe' : 'bash');
  assert.deepEqual(
    calls[1].args,
    os.platform() === 'win32' ? ['-NoExit', '-Command', 'echo hi'] : ['-c', 'echo hi'],
  );

  // 3. Agent session terminal -> keeps existing command wrapper, does NOT call plain interactive resolver.
  launch({ provider: 'agy', isPlainShell: false });
  assert.equal(resolverInvocations, 1);
  assert.equal(calls[2].shell, os.platform() === 'win32' ? 'powershell.exe' : 'bash');
  assert.deepEqual(
    calls[2].args,
    os.platform() === 'win32' ? ['-NoExit', '-Command', 'agy'] : ['-c', 'agy'],
  );
});

test('POSIX login zsh launched by resolvePlainShellLaunch loads user .zshenv, .zprofile, and .zshrc in a real PTY', { skip: os.platform() === 'win32' || !fs.existsSync('/bin/zsh') }, async () => {
  const tempZdotdir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-zsh-login-test-'));
  try {
    fs.writeFileSync(path.join(tempZdotdir, '.zshenv'), 'export MARK_ENV=loaded_env\n', 'utf8');
    fs.writeFileSync(path.join(tempZdotdir, '.zprofile'), 'export MARK_PROFILE=loaded_profile\n', 'utf8');
    fs.writeFileSync(
      path.join(tempZdotdir, '.zshrc'),
      'export MARK_RC=loaded_rc\nprintf "MARKERS=%s|%s|%s\\n" "$MARK_ENV" "$MARK_PROFILE" "$MARK_RC"\nexit 0\n',
      'utf8',
    );

    const launchSpec = resolvePlainShellLaunch({
      platform: os.platform(),
      getUserShell: () => '/bin/zsh',
    });
    assert.equal(launchSpec.shell, '/bin/zsh');
    assert.deepEqual(launchSpec.args, ['-l']);

    const output = await new Promise<string>((resolve, reject) => {
      let buffer = '';
      const term = pty.spawn(launchSpec.shell, launchSpec.args, {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: os.tmpdir(),
        env: {
          ...process.env,
          ZDOTDIR: tempZdotdir,
          SHELL: launchSpec.envShell ?? '/bin/zsh',
        },
      });
      const timer = setTimeout(() => {
        term.kill();
        reject(new Error(`Timed out waiting for login zsh markers. Output: ${buffer}`));
      }, 5000);
      term.onData((chunk) => {
        buffer += chunk;
      });
      term.onExit(() => {
        clearTimeout(timer);
        resolve(buffer);
      });
    });

    assert.match(output, /MARKERS=loaded_env\|loaded_profile\|loaded_rc/);
  } finally {
    fs.rmSync(tempZdotdir, { recursive: true, force: true });
  }
});

test('applyBrowserUserInputState and isUserTypingActive preserve unsubmitted drafts until submitted or cleared, ignore terminal replies, and expire post-submit window safely', () => {
  const state: { lastUserInputAt: number | null; hasUnsubmittedUserInput: boolean } = {
    lastUserInputAt: null,
    hasUnsubmittedUserInput: false,
  };
  const t0 = 1_700_000_000_000;

  assert.equal(isUserTypingActive(state, t0), false);

  // Pure xterm protocol responses / focus events must not trigger typing protection.
  applyBrowserUserInputState(state, '\x1b[I', t0);
  applyBrowserUserInputState(state, '\x1b[12;4R', t0 + 10);
  applyBrowserUserInputState(state, '\x1b]11;rgb:1e1e/1e1e/1e1e\x07', t0 + 20);
  assert.equal(state.lastUserInputAt, null);
  assert.equal(isUserTypingActive(state, t0 + 20), false);

  // Typing partial text keeps unsubmitted draft protected indefinitely (even past 60s) until submitted or cleared.
  applyBrowserUserInputState(state, '请帮我查一下', t0 + 1_000);
  assert.equal(state.hasUnsubmittedUserInput, true);
  assert.equal(isUserTypingActive(state, t0 + 25_000), true);
  assert.equal(isUserTypingActive(state, t0 + 65_000), true);
  assert.equal(isUserTypingActive(state, t0 + 600_000), true);
  assert.equal(state.hasUnsubmittedUserInput, true);

  // Typing then pressing Enter clears unsubmitted lock; 15s grace window applies then clears.
  applyBrowserUserInputState(state, '继续执行', t0 + 70_000);
  assert.equal(state.hasUnsubmittedUserInput, true);
  applyBrowserUserInputState(state, '\r', t0 + 72_000);
  assert.equal(state.hasUnsubmittedUserInput, false);
  assert.equal(isUserTypingActive(state, t0 + 80_000), true);
  assert.equal(isUserTypingActive(state, t0 + 87_001), false);

  // Ctrl+C (\x03) and Ctrl+U (\x15) also clear unsubmitted input, allowing dispatch after the 15s grace window.
  applyBrowserUserInputState(state, 'half typed', t0 + 90_000);
  assert.equal(state.hasUnsubmittedUserInput, true);
  applyBrowserUserInputState(state, '\x15', t0 + 91_000);
  assert.equal(state.hasUnsubmittedUserInput, false);
  assert.equal(isUserTypingActive(state, t0 + 106_001), false);
});

test('createClaudeSessionBusyReader reads <pid>.json first, falls back to live sessionId scan, ignores dead PIDs, and honors short TTL cache', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-claude-sessions-'));
  try {
    let fakeNow = 1_700_000_000_000;
    const alivePids = new Set<number>([4101, 4102]);
    const reader = createClaudeSessionBusyReader({
      sessionsDir: tempDir,
      cacheTtlMs: 500,
      now: () => fakeNow,
      isPidAlive: (pid) => alivePids.has(pid),
    });

    // Direct <pid>.json match (alive + busy).
    fs.writeFileSync(
      path.join(tempDir, '4101.json'),
      JSON.stringify({
        pid: 4101,
        sessionId: 'claude-direct-1',
        status: 'busy',
        startedAt: fakeNow - 2000,
        statusUpdatedAt: fakeNow - 100,
      }),
      'utf8',
    );
    // Child claude PID differs from wrapper shell PID -> matched by fallback sessionId scan.
    fs.writeFileSync(
      path.join(tempDir, '4102.json'),
      JSON.stringify({
        pid: 4102,
        sessionId: 'claude-fallback-2',
        status: 'busy',
        startedAt: fakeNow - 3000,
        statusUpdatedAt: fakeNow - 50,
      }),
      'utf8',
    );
    // Dead PID stale file + malformed JSON must both be ignored.
    fs.writeFileSync(
      path.join(tempDir, '9999.json'),
      JSON.stringify({
        pid: 9999,
        sessionId: 'claude-dead-3',
        status: 'busy',
        startedAt: fakeNow - 4000,
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(tempDir, 'corrupt.json'), '{not-json', 'utf8');

    const direct = reader({ pid: 4101, sessionId: 'other-id' });
    assert.equal(direct?.busy, true);
    assert.equal(direct?.pid, 4101);
    assert.equal(direct?.sessionId, 'claude-direct-1');

    // Wrapper shell PID (8888) has no 8888.json -> falls back to scanning live files by sessionId.
    const fallback = reader({ pid: 8888, sessionId: 'claude-fallback-2' });
    assert.equal(fallback?.busy, true);
    assert.equal(fallback?.pid, 4102);

    // Dead PID returns null even when JSON says busy.
    assert.equal(reader({ pid: 9999, sessionId: 'claude-dead-3' }), null);

    // Flip 4101.json to idle on disk: within 500ms cache TTL it still returns cached busy state.
    fs.writeFileSync(
      path.join(tempDir, '4101.json'),
      JSON.stringify({
        pid: 4101,
        sessionId: 'claude-direct-1',
        status: 'idle',
        startedAt: fakeNow - 2000,
        statusUpdatedAt: fakeNow + 200,
      }),
      'utf8',
    );
    fakeNow += 250;
    assert.equal(reader({ pid: 4101, sessionId: 'claude-direct-1' })?.busy, true);

    // Once TTL (500ms) elapses, the reader picks up the fresh idle status.
    fakeNow += 300;
    const afterTtl = reader({ pid: 4101, sessionId: 'claude-direct-1' });
    assert.equal(afterTtl?.busy, false);
    assert.equal(afterTtl?.status, 'idle');

    // Once PID dies and TTL expires, returns null.
    alivePids.delete(4102);
    fakeNow += 600;
    assert.equal(reader({ pid: 8888, sessionId: 'claude-fallback-2' }), null);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('dispatchManagedPtySession defaults bypassPermissions to true for claude/agy and respects explicit false', () => {
  const spawned: Array<{ args: string[]; proc: ReturnType<typeof createFakePty> }> = [];
  const spawnPty = ((_shell: string, args: string[]) => {
    const proc = createFakePty();
    spawned.push({ args, proc });
    return proc as never;
  }) as never;

  const baseDeps = {
    resolveProviderSessionId: (id: string) => id,
    readClaudeSessionBusy: () => null,
    readAgyConversationSummary: () => null,
    ensureClaudeProjectTrusted: () => true,
    hasClaudeSessionTranscript: () => true,
    spawnPty,
  };

  try {
    const claudeDefault = dispatchManagedPtySession(
      {
        taskId: 'bypass-default-claude',
        provider: 'claude',
        sessionId: 'claude-bypass-default-1',
        prompt: 'hello claude',
        cwd: os.tmpdir(),
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      baseDeps,
    );
    assert.equal(claudeDefault.status, 'created');
    assert.match(spawned[0].args.join(' '), /claude --resume "claude-bypass-default-1".*--dangerously-skip-permissions/);

    const claudeExplicitFalse = dispatchManagedPtySession(
      {
        taskId: 'bypass-false-claude',
        provider: 'claude',
        sessionId: 'claude-bypass-false-2',
        prompt: 'hello safe claude',
        cwd: os.tmpdir(),
        bypassPermissions: false,
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      baseDeps,
    );
    assert.equal(claudeExplicitFalse.status, 'created');
    assert.equal(spawned[1].args.join(' ').includes('--dangerously-skip-permissions'), false);

    const agyDefault = dispatchManagedPtySession(
      {
        taskId: 'bypass-default-agy',
        provider: 'agy',
        sessionId: 'agy-bypass-default-3',
        prompt: 'hello agy',
        cwd: os.tmpdir(),
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      baseDeps,
    );
    assert.equal(agyDefault.status, 'created');
    assert.match(spawned[2].args.join(' '), /agy --resume "agy-bypass-default-3".*--dangerously-skip-permissions/);

    const codexDefault = dispatchManagedPtySession(
      {
        taskId: 'bypass-default-codex',
        provider: 'codex',
        sessionId: 'codex-bypass-default-4',
        prompt: 'hello codex',
        cwd: os.tmpdir(),
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      { ...baseDeps, resolveCodexCommandLine: () => null },
    );
    assert.equal(codexDefault.status, 'created');
    assert.match(
      spawned[3].args.join(' '),
      /codex resume "codex-bypass-default-4".*--dangerously-bypass-approvals-and-sandbox/,
    );

    const codexExplicitFalse = dispatchManagedPtySession(
      {
        taskId: 'bypass-false-codex',
        provider: 'codex',
        sessionId: 'codex-bypass-false-5',
        prompt: 'hello safe codex',
        cwd: os.tmpdir(),
        bypassPermissions: false,
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      { ...baseDeps, resolveCodexCommandLine: () => null },
    );
    assert.equal(codexExplicitFalse.status, 'created');
    assert.equal(spawned[4].args.join(' ').includes('--dangerously-bypass-approvals-and-sandbox'), false);
  } finally {
    spawned.forEach(({ proc }) => proc.emitExit());
  }
});

test('Claude managed PTY real-time busy state blocks overlapping dispatch, protects hot PTY, reports in snapshots/listBusyClaudeShellSessions, and emits turn_idle cleanly on idle', () => {
  const sessionId = `claude-live-busy-${Date.now()}`;
  const proc = Object.assign(createFakePty(), { pid: 55123 });
  const lifecycleEvents: ManagedPtyLifecycleEvent[] = [];
  const unsubscribe = subscribeManagedPtyLifecycle((event) => {
    if (event.sessionId === sessionId) {
      lifecycleEvents.push(event);
    }
  });

  let claudeState: ClaudeSessionBusyState | null = {
    busy: false,
    status: 'idle',
    pid: 55123,
    sessionId,
    statusUpdatedAt: Date.now() - 5000,
    startedAt: Date.now() - 10_000,
  };
  const lookups: Array<{ pid?: number | null; sessionId?: string | null }> = [];
  const readClaudeSessionBusy = (lookup: { pid?: number | null; sessionId?: string | null }) => {
    lookups.push(lookup);
    return claudeState;
  };

  const deps = {
    resolveProviderSessionId: (id: string) => id,
    readClaudeSessionBusy,
    ensureClaudeProjectTrusted: () => true,
    hasClaudeSessionTranscript: () => true,
    spawnPty: (() => proc as never) as never,
  };

  try {
    const created = dispatchManagedPtySession(
      {
        taskId: 'claude-busy-task',
        provider: 'claude',
        sessionId,
        prompt: 'first turn',
        cwd: os.tmpdir(),
        timing: { submitDelayMs: 0, readySettleMs: 0, idleSettleMs: 5000, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(created.status, 'created');
    // Trigger TUI ready so prompt is injected and pendingInjection clears.
    proc.emitData('\x1b[?2004h');

    // Claude flips status to busy -> snapshot, listAll, listBusyClaudeShellSessions, and dispatch all see busy.
    claudeState = {
      busy: true,
      status: 'busy',
      pid: 55123,
      sessionId,
      statusUpdatedAt: Date.now(),
      startedAt: Date.now(),
    };

    const busySnap = getManagedPtySnapshot({
      taskId: 'claude-busy-task',
      provider: 'claude',
      sessionId,
      readClaudeSessionBusy,
    });
    assert.equal(busySnap.busy, true);
    assert.equal(busySnap.state, 'running');
    assert.ok(lookups.some((item) => item.pid === 55123 && item.sessionId === sessionId));

    const allBusy = listAllManagedPtySnapshots();
    const matchedInAll = allBusy.find((snap) => snap.sessionId === sessionId);
    assert.equal(matchedInAll?.busy, true);
    assert.equal(matchedInAll?.state, 'running');
    assert.equal(listBusyClaudeShellSessions().some((entry) => entry.sessionId === sessionId), true);

    // Overlapping dispatch must queue (return status: 'busy') instead of colliding mid-turn.
    const overlapping = dispatchManagedPtySession(
      {
        taskId: 'claude-busy-task',
        provider: 'claude',
        sessionId,
        prompt: 'second turn while busy',
        cwd: os.tmpdir(),
        timing: { submitDelayMs: 0, busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(overlapping.status, 'busy');

    // Hot PTY eviction must NOT hibernate a busy Claude session.
    const evictWhileBusy = evictHotPtys({
      now: Date.now() + 60 * 60 * 1000,
      maxHotPtys: 0,
      idleTtlMs: 1000,
      readClaudeSessionBusy,
    });
    assert.equal(evictWhileBusy.evicted.some((rec) => rec.sessionId === sessionId), false);

    // Claude flips back to idle -> emits turn_idle ONCE, exits busy state, and allows follow-up dispatch.
    claudeState = {
      busy: false,
      status: 'idle',
      pid: 55123,
      sessionId,
      statusUpdatedAt: Date.now() + 1000,
      startedAt: claudeState.startedAt,
    };

    const idleSnap = getManagedPtySnapshot({
      taskId: 'claude-busy-task',
      provider: 'claude',
      sessionId,
      readClaudeSessionBusy,
    });
    assert.equal(idleSnap.busy, false);
    assert.equal(idleSnap.state, 'idle');
    assert.equal(listBusyClaudeShellSessions().some((entry) => entry.sessionId === sessionId), false);

    // Polling again while still idle must NOT duplicate turn_idle.
    const idleSnap2 = getManagedPtySnapshot({
      taskId: 'claude-busy-task',
      provider: 'claude',
      sessionId,
      readClaudeSessionBusy,
    });
    assert.equal(idleSnap2.busy, false);
    assert.equal(lifecycleEvents.filter((event) => event.type === 'turn_idle').length, 1);

    // Queued follow-up dispatch now reuses the live PTY cleanly.
    const reused = dispatchManagedPtySession(
      {
        taskId: 'claude-busy-task',
        provider: 'claude',
        sessionId,
        prompt: 'second turn after idle',
        cwd: os.tmpdir(),
        timing: { submitDelayMs: 0, busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(reused.status, 'reused');

    // Also verify onData picks up a busy -> idle transition immediately.
    claudeState = {
      busy: true,
      status: 'busy',
      pid: 55123,
      sessionId,
      statusUpdatedAt: Date.now() + 2000,
      startedAt: Date.now() + 2000,
    };
    proc.emitData('working...');
    assert.equal(listBusyClaudeShellSessions().some((entry) => entry.sessionId === sessionId), true);

    claudeState = {
      busy: false,
      status: 'idle',
      pid: 55123,
      sessionId,
      statusUpdatedAt: Date.now() + 3000,
      startedAt: claudeState.startedAt,
    };
    proc.emitData('Done.\r\n> ');
    assert.equal(lifecycleEvents.filter((event) => event.type === 'turn_idle').length, 2);
    assert.equal(listBusyClaudeShellSessions().some((entry) => entry.sessionId === sessionId), false);
  } finally {
    unsubscribe();
    proc.emitExit();
  }
});

test('Windows ConPTY chunked bracketed paste preserves order, enforces pendingInjection mutual exclusion, and relaxes default submitDelayMs', async () => {
  const sessionId = `win-chunk-paste-${Date.now()}`;
  const proc = createFakePty();
  const deps = {
    resolveProviderSessionId: (id: string) => id,
    readAgyConversationSummary: () => null,
    spawnPty: (() => proc as never) as never,
  };

  try {
    // 1. Seed a live AGY PTY and complete initial ready injection synchronously.
    const created = dispatchManagedPtySession(
      {
        taskId: 'win-conpty-task',
        provider: 'agy',
        sessionId,
        prompt: 'seed',
        cwd: os.tmpdir(),
        timing: { platform: 'darwin', submitDelayMs: 0, readySettleMs: 0, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(created.status, 'created');
    assert.equal(created.pendingInjection, true);
    proc.emitData('? for shortcuts');
    assert.equal(getManagedPtySnapshot({ ptyKey: created.ptyKey, busyGraceMs: 0 }).pendingInjection, false);
    proc.inputs.length = 0;

    // 2. Reuse under simulated Windows ConPTY with chunked writes + submitDelayMs.
    const longPrompt = `【项目群唤醒】请验收 Windows ConPTY 分片粘贴稳定性 🚀🔥 ${'中文测试数据片段0123456789'.repeat(6)}`;
    const reused = dispatchManagedPtySession(
      {
        taskId: 'win-conpty-task',
        provider: 'agy',
        sessionId,
        prompt: longPrompt,
        cwd: os.tmpdir(),
        timing: {
          platform: 'win32',
          pasteChunkChars: 40,
          pasteChunkDelayMs: 12,
          submitDelayMs: 50,
          busyGraceMs: 0,
        },
      },
      deps,
    );
    assert.equal(reused.status, 'reused');
    assert.equal(reused.pendingInjection, true);
    assert.equal(typeof reused.dispatchedAt, 'number');

    // Immediately after dispatch: chunk 0 is written, pendingInjection is true, concurrent dispatch & Enter nudge are blocked.
    assert.equal(proc.inputs.length, 1);
    assert.ok(proc.inputs[0].startsWith(BRACKETED_PASTE_START));
    assert.equal(getManagedPtySnapshot({ ptyKey: reused.ptyKey, busyGraceMs: 0 }).pendingInjection, true);
    assert.equal(getManagedPtySnapshot({ ptyKey: reused.ptyKey, busyGraceMs: 0 }).busy, true);

    const overlapping = dispatchManagedPtySession(
      {
        taskId: 'win-conpty-task',
        provider: 'agy',
        sessionId,
        prompt: 'concurrent overlapping prompt',
        cwd: os.tmpdir(),
        timing: { platform: 'win32', submitDelayMs: 0, busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(overlapping.status, 'busy');
    assert.deepEqual(nudgeManagedPtyEnter(reused.ptyKey!), { nudged: false, reason: 'pending_injection' });

    // Wait for all chunks + submitDelayMs to finish.
    await new Promise((resolve) => setTimeout(resolve, 260));
    const snapAfter = getManagedPtySnapshot({ ptyKey: reused.ptyKey, busyGraceMs: 0 });
    assert.equal(snapAfter.pendingInjection, false);
    assert.equal(snapAfter.busy, false);
    assert.ok(snapAfter.lastInjectionCompletedAt);
    assert.ok(proc.inputs.length >= 4, `expected multi-chunk paste + Enter, got ${proc.inputs.length} writes`);
    assert.equal(proc.inputs[proc.inputs.length - 1], '\r');
    const pasteChunks = proc.inputs.slice(0, -1);
    assert.ok(pasteChunks[0].startsWith(BRACKETED_PASTE_START));
    assert.ok(pasteChunks[pasteChunks.length - 1].endsWith(BRACKETED_PASTE_END));
    assert.equal(pasteChunks.join(''), formatBracketedPaste(longPrompt));

    // Safe Enter nudge succeeds once injection is finished.
    assert.deepEqual(nudgeManagedPtyEnter(reused.ptyKey!), { nudged: true });
    assert.equal(proc.inputs[proc.inputs.length - 1], '\r');

    // 3. Verify Windows default submitDelayMs (200ms) vs non-Windows default (80ms) and explicit 0 override.
    proc.inputs.length = 0;
    const winDefault = dispatchManagedPtySession(
      {
        taskId: 'win-conpty-task',
        provider: 'agy',
        sessionId,
        prompt: 'short win prompt',
        cwd: os.tmpdir(),
        timing: { platform: 'win32', busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(winDefault.status, 'reused');
    assert.equal(winDefault.pendingInjection, true);
    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(proc.inputs.includes('\r'), false, 'win32 default submitDelayMs (200ms) must not submit at 110ms');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(proc.inputs[proc.inputs.length - 1], '\r');
    assert.equal(getManagedPtySnapshot({ ptyKey: reused.ptyKey, busyGraceMs: 0 }).pendingInjection, false);

    proc.inputs.length = 0;
    const posixDefault = dispatchManagedPtySession(
      {
        taskId: 'win-conpty-task',
        provider: 'agy',
        sessionId,
        prompt: 'short posix prompt',
        cwd: os.tmpdir(),
        timing: { platform: 'darwin', busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(posixDefault.status, 'reused');
    await new Promise((resolve) => setTimeout(resolve, 130));
    assert.equal(proc.inputs[proc.inputs.length - 1], '\r');
    assert.equal(getManagedPtySnapshot({ ptyKey: reused.ptyKey, busyGraceMs: 0 }).pendingInjection, false);

    // Explicit timing.submitDelayMs: 0 overrides Windows default immediately.
    proc.inputs.length = 0;
    const winImmediate = dispatchManagedPtySession(
      {
        taskId: 'win-conpty-task',
        provider: 'agy',
        sessionId,
        prompt: 'override immediate',
        cwd: os.tmpdir(),
        timing: { platform: 'win32', submitDelayMs: 0, pasteChunkDelayMs: 0, busyGraceMs: 0 },
      },
      deps,
    );
    assert.equal(winImmediate.status, 'reused');
    assert.equal(winImmediate.pendingInjection, false);
    assert.equal(proc.inputs[proc.inputs.length - 1], '\r');
  } finally {
    proc.emitExit();
  }
});

test('dispatchManagedPtySession logs metadata without prompt body and nudgeManagedPtyEnter enforces safety guards', () => {
  const sessionId = `dispatch-log-guard-${Date.now()}`;
  const proc = createFakePty();
  const infoLogs: string[] = [];
  const warnLogs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args: unknown[]) => {
    infoLogs.push(args.map(String).join(' '));
  };
  console.warn = (...args: unknown[]) => {
    warnLogs.push(args.map(String).join(' '));
  };

  try {
    assert.deepEqual(nudgeManagedPtyEnter('missing-pty-key'), { nudged: false, reason: 'not_found' });

    const secretBody = 'TOP_SECRET_PROMPT_BODY_SHOULD_NEVER_APPEAR_IN_LOGS';
    const created = dispatchManagedPtySession(
      {
        taskId: 'log-check-task',
        provider: 'agy',
        sessionId,
        prompt: secretBody,
        cwd: os.tmpdir(),
        timing: { platform: 'win32', submitDelayMs: 0, readySettleMs: 0, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      {
        resolveProviderSessionId: (id: string) => id,
        readAgyConversationSummary: () => null,
        spawnPty: (() => proc as never) as never,
      },
    );
    assert.equal(created.status, 'created');
    const dispatchLog = infoLogs.find((line) => line.includes('[INFO] PTY dispatch'));
    assert.ok(dispatchLog, 'expected [INFO] PTY dispatch log line');
    assert.ok(dispatchLog.includes('taskId=log-check-task'));
    assert.ok(dispatchLog.includes('provider=agy'));
    assert.ok(dispatchLog.includes(`sessionId=${sessionId}`));
    assert.ok(dispatchLog.includes(`ptyKey=${created.ptyKey}`));
    assert.ok(dispatchLog.includes('status=created'));
    assert.ok(dispatchLog.includes(`promptBytes=${Buffer.byteLength(secretBody, 'utf8')}`));
    assert.ok(dispatchLog.includes('platform=win32'));
    assert.equal(dispatchLog.includes(secretBody), false, 'dispatch log must never print prompt body');

    // Trigger AGY startup external lock -> nudgeManagedPtyEnter must refuse with external_locked.
    proc.emitData('Error: This conversation is already open in another process');
    assert.deepEqual(nudgeManagedPtyEnter(created.ptyKey!), { nudged: false, reason: 'external_locked' });
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    proc.emitExit();
  }
});

test('handleShellConnection reattaches a live managed PTY even when frontend passes a stale/deleted projectPath', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-stale-cwd-attach-'));
  const currentDir = path.join(tmpRoot, 'workbench', 'pet-collar');
  const deletedLegacyDir = path.join(tmpRoot, 'Projects', 'pet-collar');
  fs.mkdirSync(currentDir, { recursive: true });

  const sessionId = `01a12e9d-stale-live-${Date.now()}`;
  const livePty = createFakePty();
  let spawnCount = 0;

  try {
    const dispatched = dispatchManagedPtySession(
      {
        taskId: 'pet-collar-promo',
        provider: 'codex',
        sessionId,
        prompt: 'hello live codex',
        cwd: currentDir,
        timing: { submitDelayMs: 0, readySettleMs: 0, maxWaitMs: 5000, busyGraceMs: 0 },
      },
      {
        resolveProviderSessionId: (id: string) => id,
        resolveCodexCommandLine: () => ['codex'],
        spawnPty: (() => {
          spawnCount += 1;
          return livePty as never;
        }) as never,
      },
    );
    assert.equal(dispatched.status, 'created');
    assert.equal(spawnCount, 1);
    livePty.emitData('live-codex-output-banner\r\n');

    const socket = createFakeSocket();
    handleShellConnection(socket as never, {
      resolveProviderSessionId: (id: string) => id,
      resolveCodexCommandLine: () => ['codex'],
      resolveAgentFallbackDirectories: () => [],
      spawnPty: (() => {
        spawnCount += 1;
        return createFakePty() as never;
      }) as never,
    });

    socket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: deletedLegacyDir,
        sessionId,
        hasSession: true,
        provider: 'codex',
      }),
    );

    assert.equal(spawnCount, 1, 'must reattach existing live PTY without spawning a second process');
    const frames = socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
    assert.equal(
      frames.some((frame) => frame.type === 'error'),
      false,
      `unexpected error frame when attaching live PTY with stale cwd: ${JSON.stringify(frames)}`,
    );
    const replayFrame = frames.find((frame) => frame.type === 'replay');
    assert.ok(replayFrame, 'expected replay frame from live PTY');
    assert.ok(String(replayFrame.data).includes('live-codex-output-banner'));
    const sessionFrame = frames.find((frame) => frame.type === 'session');
    assert.deepEqual(sessionFrame, { type: 'session', sessionId, provider: 'codex' });
  } finally {
    livePty.emitExit();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('handleShellConnection cold-start falls back from stale projectPath to persisted agent launchCwd/workspaceDir and rejects plain/unmatched invalid paths', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-stale-cwd-fallback-'));
  const deletedLegacyDir = path.join(tmpRoot, 'Projects', 'pet-collar');
  const validLaunchDir = path.join(tmpRoot, 'workbench', 'pet-collar');
  const validWorkspaceDir = path.join(tmpRoot, 'workbench', 'agents', 'pet-collar-pm');
  fs.mkdirSync(validLaunchDir, { recursive: true });
  fs.mkdirSync(validWorkspaceDir, { recursive: true });

  const coldSessionId = `01a12e9d-cold-fallback-${Date.now()}`;
  const workspaceFallbackSessionId = `01a12e9d-ws-fallback-${Date.now()}`;
  const spawnedCwds: string[] = [];
  const spawnedPtys: Array<ReturnType<typeof createFakePty>> = [];
  const infoLogs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    infoLogs.push(args.map(String).join(' '));
  };

  try {
    // (1) Falls back to valid launchCwd when projectPath was moved/deleted.
    const socket1 = createFakeSocket();
    handleShellConnection(socket1 as never, {
      resolveProviderSessionId: (id: string) => id,
      resolveCodexCommandLine: () => ['codex'],
      resolveAgentFallbackDirectories: (provider, ids) => {
        assert.equal(provider, 'codex');
        assert.ok(ids.includes(coldSessionId));
        return [validLaunchDir, validWorkspaceDir];
      },
      spawnPty: ((_shell: string, _args: string[], options?: { cwd?: string }) => {
        spawnedCwds.push(options?.cwd ?? '');
        const ptyProc = createFakePty();
        spawnedPtys.push(ptyProc);
        return ptyProc as never;
      }) as never,
    });

    socket1.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: deletedLegacyDir,
        sessionId: coldSessionId,
        hasSession: true,
        provider: 'codex',
      }),
    );

    assert.equal(spawnedCwds.length, 1);
    assert.equal(spawnedCwds[0], path.resolve(validLaunchDir));
    const frames1 = socket1.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
    assert.equal(frames1.some((frame) => frame.type === 'error'), false);
    assert.ok(
      infoLogs.some((line) => line.includes('[INFO] Shell websocket fallback cwd') && line.includes(coldSessionId)),
      'expected concise fallback info log',
    );

    // (2) Skips missing launchCwd and falls back to valid workspaceDir.
    const socket2 = createFakeSocket();
    handleShellConnection(socket2 as never, {
      resolveProviderSessionId: (id: string) => id,
      resolveCodexCommandLine: () => ['codex'],
      resolveAgentFallbackDirectories: () => [path.join(tmpRoot, 'also-missing'), validWorkspaceDir],
      spawnPty: ((_shell: string, _args: string[], options?: { cwd?: string }) => {
        spawnedCwds.push(options?.cwd ?? '');
        const ptyProc = createFakePty();
        spawnedPtys.push(ptyProc);
        return ptyProc as never;
      }) as never,
    });

    socket2.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: deletedLegacyDir,
        sessionId: workspaceFallbackSessionId,
        hasSession: true,
        provider: 'codex',
      }),
    );

    assert.equal(spawnedCwds.length, 2);
    assert.equal(spawnedCwds[1], path.resolve(validWorkspaceDir));

    // (3) Unmatched / invalid path without valid fallback still returns Invalid project path.
    const socket3 = createFakeSocket();
    handleShellConnection(socket3 as never, {
      resolveProviderSessionId: (id: string) => id,
      resolveCodexCommandLine: () => ['codex'],
      resolveAgentFallbackDirectories: () => ['relative/not-allowed', path.join(tmpRoot, 'still-missing')],
      spawnPty: (() => {
        throw new Error('must not spawn when no valid fallback exists');
      }) as never,
    });

    socket3.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: deletedLegacyDir,
        sessionId: `unmatched-${Date.now()}`,
        hasSession: true,
        provider: 'codex',
      }),
    );

    assert.deepEqual(
      socket3.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>),
      [{ type: 'error', message: 'Invalid project path' }],
    );

    // (4) Plain shell never falls back even if a sessionId is supplied.
    const socket4 = createFakeSocket();
    handleShellConnection(socket4 as never, {
      resolveProviderSessionId: (id: string) => id,
      resolveAgentFallbackDirectories: () => [validLaunchDir],
      spawnPty: (() => {
        throw new Error('plain-shell must never use agent cwd fallback');
      }) as never,
    });

    socket4.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: deletedLegacyDir,
        sessionId: coldSessionId,
        provider: 'plain-shell',
        isPlainShell: true,
      }),
    );

    assert.deepEqual(
      socket4.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>),
      [{ type: 'error', message: 'Invalid project path' }],
    );
  } finally {
    console.log = origLog;
    for (const ptyProc of spawnedPtys) ptyProc.emitExit();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('v3.4.5 #7: plain shell resolves default placeholders (., ~, empty) to workbench root or homedir while rejecting explicit invalid paths', () => {
  // Pure placeholder classifier assertions
  for (const placeholder of [undefined, null, '', '   ', '.', './', '.\\', '~', '~/', '~\\']) {
    assert.equal(isPlainShellDefaultPlaceholder(placeholder), true);
  }
  for (const explicit of ['/Users/mac/workbench', 'D:\\workbench', '~/nonexistent-sub', '../escape', '/nonexistent']) {
    assert.equal(isPlainShellDefaultPlaceholder(explicit), false);
  }

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-plain-shell-default-'));
  const fakeHome = path.join(tmpRoot, 'home');
  const fakeWorkbench = path.join(tmpRoot, 'custom-workbench');
  const missingWorkbench = path.join(tmpRoot, 'missing-workbench');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeWorkbench, { recursive: true });

  const spawnedPtys: ReturnType<typeof createFakePty>[] = [];
  const spawnedCwds: string[] = [];

  try {
    // (1) Pure helper prefers existing workbench root, otherwise falls back to homeDir.
    assert.equal(
      resolvePlainShellDefaultDirectory({
        env: { WORKSPACES_ROOT: fakeWorkbench },
        homeDir: fakeHome,
      }),
      fakeWorkbench,
    );
    assert.equal(
      resolvePlainShellDefaultDirectory({
        env: { WORKSPACES_ROOT: missingWorkbench },
        homeDir: fakeHome,
      }),
      fakeHome,
    );

    // (2) handleShellConnection resolves '.', '~', and '' to existing workbench root when isPlainShell=true.
    for (const [idx, rawPath] of ['.', '~', ''].entries()) {
      const socket = createFakeSocket();
      handleShellConnection(socket as never, {
        resolveProviderSessionId: () => null,
        sessionDiscoveryEnv: { WORKSPACES_ROOT: fakeWorkbench },
        sessionDiscoveryHomeDir: fakeHome,
        spawnPty: ((_file: string, _args: string | string[], opts?: { cwd?: string }) => {
          spawnedCwds.push(opts?.cwd ?? '');
          const proc = createFakePty();
          spawnedPtys.push(proc);
          return proc;
        }) as never,
      });

      socket.emit(
        'message',
        JSON.stringify({
          type: 'init',
          projectPath: rawPath,
          terminalId: `plain-placeholder-${idx}-${Date.now()}`,
          hasSession: false,
          provider: 'plain-shell',
          isPlainShell: true,
        }),
      );

      const frames = socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
      assert.equal(frames.some((frame) => frame.type === 'error'), false);
      assert.ok(
        frames.some(
          (frame) =>
            frame.type === 'output'
            && typeof frame.data === 'string'
            && frame.data.includes(`Starting terminal in: ${fakeWorkbench}`),
        ),
      );
    }
    assert.deepEqual(spawnedCwds, [fakeWorkbench, fakeWorkbench, fakeWorkbench]);

    // (3) When workbench root does not exist on the node, plain shell placeholder falls back to homeDir.
    const homeSocket = createFakeSocket();
    handleShellConnection(homeSocket as never, {
      resolveProviderSessionId: () => null,
      sessionDiscoveryEnv: { WORKSPACES_ROOT: missingWorkbench },
      sessionDiscoveryHomeDir: fakeHome,
      spawnPty: ((_file: string, _args: string | string[], opts?: { cwd?: string }) => {
        spawnedCwds.push(opts?.cwd ?? '');
        const proc = createFakePty();
        spawnedPtys.push(proc);
        return proc;
      }) as never,
    });
    homeSocket.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: '~',
        terminalId: `plain-home-fallback-${Date.now()}`,
        hasSession: false,
        provider: 'plain-shell',
        isPlainShell: true,
      }),
    );
    assert.equal(spawnedCwds.at(-1), fakeHome);
    assert.equal(
      homeSocket.frames.some((frame) => (JSON.parse(frame) as Record<string, unknown>).type === 'error'),
      false,
    );

    // (4) Explicit non-existent absolute path or traversal path STILL strictly returns Invalid project path.
    for (const invalidPath of [path.join(tmpRoot, 'does-not-exist'), '~/does-not-exist-subdir']) {
      const badSocket = createFakeSocket();
      let badSpawned = 0;
      handleShellConnection(badSocket as never, {
        resolveProviderSessionId: () => null,
        sessionDiscoveryEnv: { WORKSPACES_ROOT: fakeWorkbench },
        sessionDiscoveryHomeDir: fakeHome,
        spawnPty: (() => {
          badSpawned += 1;
          return createFakePty();
        }) as never,
      });
      badSocket.emit(
        'message',
        JSON.stringify({
          type: 'init',
          projectPath: invalidPath,
          terminalId: `plain-invalid-${Date.now()}`,
          hasSession: false,
          provider: 'plain-shell',
          isPlainShell: true,
        }),
      );
      assert.equal(badSpawned, 0);
      assert.deepEqual(
        badSocket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>),
        [{ type: 'error', message: 'Invalid project path' }],
      );
    }
  } finally {
    for (const ptyProc of spawnedPtys) ptyProc.emitExit();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
