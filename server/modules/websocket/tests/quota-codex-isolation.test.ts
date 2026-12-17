import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, it, mock } from 'node:test';

import type { WebSocket } from 'ws';

import { workbenchAgentsDb } from '@/modules/database/index.js';
import {
  cleanupSessionResources,
  ptySessionsMap,
  registerQuotaLaunchEnvProvider,
  spawnManagedPtyEntry,
  type QuotaLaunchEnvProvider,
} from '@/modules/websocket/services/pty-pool.service.js';
import { quoteShellArgument } from '@/modules/websocket/services/shell-command-builder.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota launch-'));
const cwd = path.join(root, 'agents', 'qa');
const readAgent = mock.method(workbenchAgentsDb, 'getAgent', () => ({
  id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false, model: 'old-agent-model',
}));
const previousRoot = process.env.WORKBENCH_ROOT;
process.env.WORKBENCH_ROOT = root;
fs.mkdirSync(cwd, { recursive: true });
after(() => {
  readAgent.mock.restore();
  if (previousRoot === undefined) delete process.env.WORKBENCH_ROOT;
  else process.env.WORKBENCH_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

const sid = '00000000-1111-4222-8333-444444444444';
const shim = path.join(root, 'codex wrapper.cjs');
fs.writeFileSync(shim, `
const args = process.argv.slice(2);
if (args.join(' ') === 'debug models --bundled') {
  console.log(JSON.stringify({ models: [{ slug: 'official-model', visibility: 'list' }] }));
  process.exit(0);
}
if (!['--no-daemon --help', '--no-daemon resume --help'].includes(args.join(' '))) process.exit(2);
console.log('  --no-daemon\\n  -m, --model <MODEL>');
`);
const managed = {
  kind: 'api' as const, accountId: 'B', identityKey: 'identity-B', revision: 5,
  model: 'target-B', set: { OPENAI_API_KEY: 'must-be-removed' }, unset: ['OPENAI_BASE_URL'],
};
let spawns = 0;

function launch(snapshot: QuotaLaunchEnvProvider, options: {
  interactive?: boolean; resume?: boolean; command?: string[] | null;
  provider?: string; login?: boolean; plain?: boolean; invalidId?: boolean;
} = {}) {
  const { interactive, resume, command = [process.execPath, shim], provider = 'codex', login, plain } = options;
  const unregister = registerQuotaLaunchEnvProvider(snapshot);
  let cmd = '';
  try {
    const { sessionEntry } = spawnManagedPtyEntry({
      agentId: 'qa', taskId: 'qa', ptyKey: 'test', provider,
      ws: interactive ? { readyState: 0 } as WebSocket : null, isLoginCommand: !!login, colorScheme: null,
      sessionId: resume ? sid : null, resumeSessionId: resume ? sid : '',
      resolvedProjectPath: cwd, displayProjectPath: cwd,
      message: {
        type: 'init', provider, agentId: 'qa', hasSession: resume,
        sessionId: resume && !options.invalidId ? sid : undefined, projectPath: cwd,
        isPlainShell: plain, initialCommand: login ? 'codex login' : undefined,
      },
      dependencies: {
        getLocalNodeId: () => 'isolated',
        getAgentById: () => ({
          id: 'qa', workspaceDir: cwd, nodeId: 'isolated', status: 'active', provider, model: 'old-agent-model',
        }),
        resolveProviderSessionId: (v) => v, resolveCodexCommandLine: () => command,
        sessionDiscoveryHomeDir: root, sessionDiscoveryEnv: {},
        spawnPty: (_shell, args, opts) => {
          spawns++;
          cmd = Array.isArray(args) ? args.join(' ') : String(args);
          assert.notEqual(opts?.env?.OPENAI_API_KEY, 'must-be-removed');
          return { pid: 42424242, onData() {}, onExit() {}, kill() {}, write() {}, resize() {} } as never;
        },
      },
    });
    cleanupSessionResources(sessionEntry);
    ptySessionsMap.delete('test');
    return { cmd, account: sessionEntry.quotaAccountId, version: sessionEntry.quotaAccountRevision };
  } finally {
    unregister();
  }
}

for (const interactive of [true, false]) {
  for (const resume of [true, false]) {
    it(`pins managed Codex argv and rejects vault errors (interactive=${interactive}, resume=${resume})`, () => {
      let reads = 0;
      const options = { interactive, resume };
      const { cmd, account, version } = launch(() => { reads++; return managed; }, options);
      assert.equal(reads, 2);
      assert.equal(account, 'B');
      assert.equal(version, 5);
      assert.equal(cmd.match(/--no-daemon/g)?.length, 1);
      assert.equal(cmd.match(/ -m /g)?.length, 1);
      assert.ok(cmd.includes(quoteShellArgument(shim)));
      assert.ok(cmd.includes(' -C ' + quoteShellArgument(cwd)));
      assert.ok(cmd.includes(' -m ' + quoteShellArgument(managed.model)));
      assert.doesNotMatch(cmd, /old-agent-model|must-be-removed/);
      assert.equal(cmd.includes(' resume "' + sid + '"'), resume);
      const before = spawns;
      assert.throws(() => launch(() => { throw new Error('private exception'); }, options),
        (e: Error) => e.message.includes('号池') && !e.message.includes('private exception'));
      assert.equal(spawns, before);
    });
  }
}

it('re-reads the account and model across A → B → D → A and the reverse sequence', () => {
  for (const accountId of ['A', 'B', 'D', 'A', 'D', 'B', 'A']) {
    const model = 'model-' + accountId;
    const launchEnv = { ...managed, kind: accountId === 'A' ? 'official' as const : managed.kind, accountId, model };
    const { cmd, account } = launch(() => launchEnv, { resume: true });
    assert.equal(account, accountId);
    assert.ok(cmd.includes('--no-daemon'));
    assert.ok(cmd.includes(' -m ' + quoteShellArgument(model)));
    assert.ok(cmd.includes(sid));
  }
});

it('can resume an official account without a config model using an explicit verified agent selection', () => {
  readAgent.mock.mockImplementation(() => ({
    id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false, model: 'official-model',
  }));
  try {
    const { cmd } = launch(() => ({ ...managed, kind: 'official', model: null }), { resume: true });
    assert.ok(cmd.includes(' -m ' + quoteShellArgument('official-model')));
    assert.ok(cmd.includes(sid));
    assert.match(cmd, /--no-daemon/);
  } finally {
    readAgent.mock.mockImplementation(() => ({
      id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false, model: 'old-agent-model',
    }));
  }
});

it('rejects changes between CLI preflight and spawn instead of launching a stale identity', () => {
  const before = spawns;
  for (const changed of [
    null, { ...managed, accountId: 'C' }, { ...managed, revision: 6 }, { ...managed, identityKey: 'other' },
    { ...managed, model: 'different' }, { ...managed, kind: 'official' as const },
  ]) {
    let reads = 0;
    assert.throws(() => launch(() => reads++ ? changed : managed), /已变化/);
  }
  assert.equal(spawns, before);
});

it('fails closed on unsupported CLI, bad model, missing identity and ambiguous resume', () => {
  const before = spawns;
  for (const command of [null, [process.execPath, '-e', 'process.exit(0)', '--'], [path.join(root, 'absent')]]) {
    assert.throws(() => launch(() => managed, { command }), /--no-daemon/);
  }
  for (const model of [null, '--other-flag', 'bad model', 'unsafe;command']) {
    assert.throws(() => launch(() => ({ ...managed, model })), /模型/);
  }
  assert.throws(() => launch(() => ({ ...managed, identityKey: null })), /身份/);
  assert.throws(() => launch(() => managed, { resume: true, invalidId: true }), /原会话/);
  assert.throws(() => launch(() => ({ ...managed, kind: 'official', model: null }), { resume: true }), /模型/);
  assert.equal(spawns, before);
});

it('keeps unpooled Codex, plain shells, login and other engines independent', () => {
  const unpooled = { ...managed, accountId: null, model: null };
  const { cmd } = launch(() => unpooled, { resume: true });
  assert.doesNotMatch(cmd, /--no-daemon/);
  assert.match(cmd, /old-agent-model/);
  const official = launch(() => ({ ...managed, kind: 'official', model: null }));
  assert.match(official.cmd, /--no-daemon/);
  assert.doesNotMatch(official.cmd, / -m |old-agent-model/);
  let reads = 0;
  for (const options of [{ plain: true }, { login: true }, { provider: 'gemini' }]) {
    launch(() => { reads++; return managed; }, options);
  }
  assert.equal(reads, 0);
  assert.doesNotMatch(launch(() => managed, { provider: 'agy' }).cmd, /--no-daemon|target-B/);
});
