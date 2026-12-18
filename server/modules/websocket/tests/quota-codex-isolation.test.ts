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
  id: 'qa',
  provider: 'codex',
  nodeId: 'isolated',
  isCoordinator: false,
  model: 'old-agent-model',
} as {
  id: string;
  provider: string;
  nodeId: string;
  isCoordinator: boolean;
  model: string | null;
  reasoningEffort?: string | null;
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
  console.log(JSON.stringify({
    models: [
      { slug: 'official-model', visibility: 'list' },
      {
        slug: 'gpt-6.3-astra',
        visibility: 'list',
        supported_reasoning_levels: [
          { effort: 'low' }, { effort: 'medium' }, { effort: 'high' },
          { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }, { effort: 'persistent' },
        ],
      },
      {
        slug: 'gpt-6.1-sol',
        visibility: 'list',
        supported_reasoning_levels: [
          { effort: 'low' }, { effort: 'medium' }, { effort: 'high' },
          { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' },
        ],
      },
      {
        slug: 'gpt-reserve',
        visibility: 'hide',
        supported_reasoning_levels: [{ effort: 'high' }],
      },
    ],
  }));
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
  codexHome?: string; homeDir?: string;
} = {}) {
  const {
    interactive, resume, command = [process.execPath, shim], provider = 'codex',
    login, plain, codexHome, homeDir = root,
  } = options;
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
        codexHome, sessionDiscoveryHomeDir: homeDir, sessionDiscoveryEnv: {},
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

it('prefers verified official agentModel + compatible reasoningEffort over config.toml default, and supports models_cache.json fallback', () => {
  const cacheHome = fs.mkdtempSync(path.join(root, 'codex-cache-'));
  const cacheOnlyShim = path.join(root, 'codex-no-bundled.cjs');
  fs.writeFileSync(cacheOnlyShim, `
const args = process.argv.slice(2);
if (args.join(' ') === 'debug models --bundled') process.exit(1);
if (!['--no-daemon --help', '--no-daemon resume --help'].includes(args.join(' '))) process.exit(2);
console.log('  --no-daemon\\n  -m, --model <MODEL>');
`);
  fs.writeFileSync(
    path.join(cacheHome, 'models_cache.json'),
    JSON.stringify({
      models: [
        {
          slug: 'gpt-6.4-cache-only',
          visibility: 'list',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'persistent' }],
        },
        {
          slug: 'gpt-hidden-cache',
          visibility: 'hide',
          supported_reasoning_levels: [{ effort: 'high' }],
        },
      ],
    }),
    'utf8',
  );

  const defaultMock = () => ({
    id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false, model: 'old-agent-model',
  });
  try {
    // 1. Official account with config default `gpt-6.1-sol`, agent explicitly selected `gpt-6.3-astra + persistent`
    // MUST preserve `gpt-6.3-astra` and `persistent` instead of overwriting with `gpt-6.1-sol`!
    readAgent.mock.mockImplementation(() => ({
      id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false,
      model: 'gpt-6.3-astra', reasoningEffort: 'persistent',
    }));
    const officialPreferred = launch(
      () => ({ ...managed, kind: 'official', model: 'gpt-6.1-sol' }),
      { resume: true },
    );
    assert.ok(officialPreferred.cmd.includes(' -m ' + quoteShellArgument('gpt-6.3-astra')));
    assert.ok(officialPreferred.cmd.includes(" -c 'model_reasoning_effort=persistent'"));
    assert.doesNotMatch(officialPreferred.cmd, /gpt-6\.1-sol/);

    // 2. Switching to third-party API account pins `patch.model` and strips stale `persistent` effort
    const apiPinned = launch(
      () => ({ ...managed, kind: 'api', model: 'deepseek-chat' }),
      { resume: true },
    );
    assert.ok(apiPinned.cmd.includes(' -m ' + quoteShellArgument('deepseek-chat')));
    assert.doesNotMatch(apiPinned.cmd, /gpt-6\.3-astra|model_reasoning_effort|persistent/);

    // 3. Official account with agent model `gpt-6.1-sol` + unsupported `persistent` strips illegal effort
    readAgent.mock.mockImplementation(() => ({
      id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false,
      model: 'gpt-6.1-sol', reasoningEffort: 'persistent',
    }));
    const incompatibleEffort = launch(
      () => ({ ...managed, kind: 'official', model: 'gpt-6.1-sol' }),
      { resume: true },
    );
    assert.ok(incompatibleEffort.cmd.includes(' -m ' + quoteShellArgument('gpt-6.1-sol')));
    assert.doesNotMatch(incompatibleEffort.cmd, /model_reasoning_effort|persistent/);

    // 4. Official account falling back from non-official / hidden agent model to `config.toml` default clears stale effort
    for (const staleModel of ['deepseek-chat', 'gpt-reserve', 'gpt-hidden-cache']) {
      readAgent.mock.mockImplementation(() => ({
        id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false,
        model: staleModel, reasoningEffort: 'persistent',
      }));
      const fellBack = launch(
        () => ({ ...managed, kind: 'official', model: 'gpt-6.1-sol' }),
        { resume: true, codexHome: cacheHome },
      );
      assert.ok(fellBack.cmd.includes(' -m ' + quoteShellArgument('gpt-6.1-sol')), staleModel);
      assert.doesNotMatch(fellBack.cmd, /model_reasoning_effort|persistent/, staleModel);
    }

    // 5. Official account with `agentModel = null`: keeps compatible effort for `config.toml` default, strips incompatible effort
    readAgent.mock.mockImplementation(() => ({
      id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false,
      model: null, reasoningEffort: 'high',
    }));
    const defaultCompat = launch(
      () => ({ ...managed, kind: 'official', model: 'gpt-6.1-sol' }),
      { resume: true },
    );
    assert.ok(defaultCompat.cmd.includes(' -m ' + quoteShellArgument('gpt-6.1-sol')));
    assert.ok(defaultCompat.cmd.includes(" -c 'model_reasoning_effort=high'"));

    readAgent.mock.mockImplementation(() => ({
      id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false,
      model: null, reasoningEffort: 'persistent',
    }));
    const defaultIncompat = launch(
      () => ({ ...managed, kind: 'official', model: 'gpt-6.1-sol' }),
      { resume: true },
    );
    assert.ok(defaultIncompat.cmd.includes(' -m ' + quoteShellArgument('gpt-6.1-sol')));
    assert.doesNotMatch(defaultIncompat.cmd, /model_reasoning_effort|persistent/);

    // 6. Older CLI without `--bundled` falls back to `$CODEX_HOME/models_cache.json` (`visibility === 'list'`)
    readAgent.mock.mockImplementation(() => ({
      id: 'qa', provider: 'codex', nodeId: 'isolated', isCoordinator: false,
      model: 'gpt-6.4-cache-only', reasoningEffort: 'persistent',
    }));
    const cacheConfirmed = launch(
      () => ({ ...managed, kind: 'official', model: 'gpt-6.1-sol' }),
      { resume: true, command: [process.execPath, cacheOnlyShim], codexHome: cacheHome },
    );
    assert.ok(cacheConfirmed.cmd.includes(' -m ' + quoteShellArgument('gpt-6.4-cache-only')));
    assert.ok(cacheConfirmed.cmd.includes(" -c 'model_reasoning_effort=persistent'"));
  } finally {
    readAgent.mock.mockImplementation(defaultMock);
    fs.rmSync(cacheHome, { recursive: true, force: true });
  }
});
