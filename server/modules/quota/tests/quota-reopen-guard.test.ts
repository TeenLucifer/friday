import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, it } from 'node:test';

import { reopenProviderSessions, type QuotaBoundAgentRecord } from '@/modules/quota/quota.sessions.js';
import type { QuotaAccountVaultPort } from '@/modules/quota/quota.vault-port.js';
import type { PtySessionEntry } from '@/modules/websocket/index.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-reopen-'));
after(() => fs.rmSync(dir, { force: true, recursive: true }));
const cli = path.join(dir, 'codex.cjs');
fs.writeFileSync(cli, `
if (process.argv.slice(2).join(' ') === 'debug models --bundled')
  console.log(JSON.stringify({models:[{slug:'gpt-verified',visibility:'list'}]}));
else if (process.argv.slice(2).join(' ') === '--no-daemon resume --help')
  console.log('--no-daemon -m, --model');
else process.exit(2);
`);

function fixture(name: string) {
  const file = path.join(dir, name + '.jsonl');
  fs.writeFileSync(file, '{"sessionId":"original"}\n');
  const entry = {
    ptyKey: name, agentId: 'owner', taskId: 'owner', provider: 'codex',
    projectPath: dir, sessionId: 'original', providerSessionId: 'original',
    quotaAccountId: 'A', quotaIdentityKey: 'a', quotaAccountRevision: 1,
    pty: { pid: 111 }, exited: false, hibernating: false,
  } as PtySessionEntry;
  const live = new Map([[name, entry]]);
  const target = { activeAccountId: 'B', activeIdentityKey: 'b', activeAccountLabel: 'B', revision: 2 };
  const state = {
    owner: { id: 'owner', provider: 'codex', nodeId: 'self', status: 'active', sessionId: 'original',
      workspaceDir: dir, model: 'gpt-verified' } as QuotaBoundAgentRecord | null,
    busy: false, typing: false, stops: 0, verified: 0, useCli: true, ledgerError: false,
    launch: { accountId: 'B', identityKey: 'b', kind: 'api', model: 'model-B' as string | null, revision: 2, set: {}, unset: [] },
    beforeStop: () => {}, duringProbe: () => {}, afterStart: (_newEntry: PtySessionEntry) => {},
    finalRead: () => {},
  };
  const vault = {
    checkSessionResumeCompatibility: async ({ transcriptPath }: { transcriptPath: string }) => {
      assert.equal(transcriptPath, file);
      state.verified++;
      return { compatible: true };
    },
    getLaunchEnv: () => {
      if (state.ledgerError) throw new Error('private-vault-error');
      return { ...state.launch };
    },
  } as unknown as QuotaAccountVaultPort;
  const run = () => reopenProviderSessions({
    nodeId: 'self', provider: 'codex', active: target, lastSwitch: null, vault,
    deps: {
      listLivePtys: () => live.entries(),
      isPtyBusy: () => state.busy, isPtyTyping: () => state.typing,
      getAgentRecord: () => state.owner, getAgentDisplayName: () => 'owner',
      getBoundResumeRecord: () => null, resolveTranscriptPath: () => file,
      getCurrentActiveMeta: async () => {
        await Promise.resolve();
        if (state.stops) state.finalRead();
        else state.beforeStop();
        return { ...target };
      },
      shellDependencies: {
        resolveProviderSessionId: (value) => value,
        resolveCodexCommandLine: () => {
          state.duringProbe();
          return state.useCli ? [process.execPath, cli] : null;
        },
      },
      stopAndRespawnPty: async (old, input) => {
        state.stops++;
        assert.equal(input.sessionId, 'original');
        const next = { ...old, pty: { pid: 222 }, quotaAccountId: 'B', quotaIdentityKey: 'b', quotaAccountRevision: 2 } as PtySessionEntry;
        live.set(name, next);
        state.afterStart(next);
        return { ok: true };
      },
    },
  });
  return { entry, state, file, run, live };
}

it('resolves first-bind transcripts, verifies the official employee model, and serializes a concurrent reopen', async () => {
  const { run, state } = fixture('concurrent');
  state.launch.kind = 'official';
  state.launch.model = null;
  const pair = await Promise.all([run(), run()]);
  assert.equal(pair[0].summary.reopened + pair[1].summary.reopened, 1);
  assert.equal(state.stops, 1);
  assert.equal(state.verified, 1);
});

const preconditions: Record<string, (test: ReturnType<typeof fixture>) => void> = {
  busy: ({ state }) => { state.busy = true; },
  draft: ({ entry }) => { entry.hasUnsubmittedUserInput = true; },
  typing: ({ state }) => { state.typing = true; },
  dispatched: ({ entry }) => { entry.pendingInjection = true; },
  input: ({ entry }) => { entry.lastUserInputAt = 123; },
  locked: ({ entry }) => { entry.externalLockDetected = true; },
  exited: ({ entry }) => { entry.exited = true; },
  replaced: ({ live, entry }) => { live.set(entry.ptyKey, { ...entry }); },
  rebound: ({ state }) => { state.owner!.sessionId = 'other'; },
  unbound: ({ state }) => { state.owner!.sessionId = null; },
  archived: ({ state }) => { state.owner!.status = 'archived'; },
  moved: ({ state }) => { state.owner!.nodeId = 'remote'; },
  stale: ({ state }) => { state.launch.revision++; },
  identity: ({ state }) => { state.launch.identityKey = 'c'; },
  account: ({ state }) => { state.launch.accountId = 'C'; },
  transcript: ({ file }) => { fs.appendFileSync(file, 'changed'); },
  lockedVault: ({ state }) => { state.ledgerError = true; },
  missingModel: ({ state }) => { state.launch.model = null; },
  unsupported: ({ state }) => { state.useCli = false; },
};
for (const [name, mutate] of Object.entries(preconditions)) {
  it('does not stop when the last await changes ' + name, async () => {
    const test = fixture(name);
    test.state.beforeStop = () => mutate(test);
    const result = await test.run();
    assert.equal(test.state.verified, 1);
    assert.equal(test.state.stops, 0);
    assert.equal(result.summary.reopened, 0);
    assert.doesNotMatch(result.results[0].message, /private-vault-error/);
  });
}

it('rejects a missing employee record even before compatibility lookup', async () => {
  const { state, run } = fixture('missing');
  state.owner = null;
  assert.equal((await run()).summary.incompatible, 1);
  assert.equal(state.verified, 0);
  assert.equal(state.stops, 0);
});

for (const name of ['busy', 'draft', 'rebound', 'stale', 'replaced']) {
  it('rechecks after the synchronous Codex capability probe for ' + name, async () => {
    const test = fixture('probe-' + name);
    test.state.duringProbe = () => preconditions[name](test);
    await test.run();
    assert.equal(test.state.stops, 0);
  });
}

for (const [name, change] of Object.entries({
  wrongAgent: { agentId: 'other' }, wrongProvider: { provider: 'agy' }, wrongId: { providerSessionId: 'other' },
  wrongAccount: { quotaAccountId: 'C' }, wrongIdentity: { quotaIdentityKey: 'c' },
  wrongVersion: { quotaAccountRevision: 3 }, dead: { exited: true }, wrongCwd: { projectPath: 'other' },
})) {
  it('does not trust a successful executor after ' + name, async () => {
    const { state, run } = fixture(name);
    state.afterStart = (entry) => { Object.assign(entry, change); };
    const result = await run();
    assert.equal(state.stops, 1);
    assert.equal(result.summary.failed, 1);
    assert.equal(result.summary.reopened, 0);
    assert.equal(result.ok, false);
  });
}

for (const name of ['unbound', 'stale', 'replaced']) {
  it('verifies after the final account read for ' + name, async () => {
    const test = fixture('final-' + name);
    test.state.finalRead = () => {
      if (name === 'replaced') {
        const key = test.entry.ptyKey;
        test.live.set(key, { ...test.live.get(key)! });
      } else preconditions[name](test);
    };
    const result = await test.run();
    assert.equal(test.state.stops, 1);
    assert.equal(result.summary.failed, 1);
    if (name === 'unbound') assert.equal(result.results[0].bindingPreserved, false);
  });
}
