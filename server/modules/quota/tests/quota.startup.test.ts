import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';
import { QuotaControlError } from '@/modules/quota/quota.vault-port.js';

function fixture(t: TestContext) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-cold-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  return { homeDir, dataDir: homeDir, env: { HOME: homeDir } };
}

test('default vault checks the ledger on the first synchronous launch without native login access', t => {
  const opts = fixture(t);
  const root = path.join(opts.dataDir, 'quota-accounts');
  const service = createQuotaService(opts);
  t.after(() => service.dispose());
  for (const provider of ['codex', 'agy', 'claude'] as const) {
    assert.equal(service.getLaunchEnv(provider)?.revision, 0);
    assert.equal(fs.existsSync(root), false);
  }
  // Unsafe ledger path fails before the OS keyring is consulted.
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(path.join(root, 'codex.vault'));
  const cold = createQuotaService(opts);
  t.after(() => cold.dispose());
  assert.throws(() => cold.getLaunchEnv('codex'), { code: 'QUOTA_VAULT_PERMISSION_DENIED' });
});

test('construction, unmanaged spawn and uninstalled providers skip vault reads, even after a tick', async t => {
  const opts = fixture(t);
  const calls: string[] = [];
  const vault = createQuotaAccountVault(opts, () => { throw Error('no native storage'); });
  const service = createQuotaService({
    ...opts,
    accountVault: {
      ...vault,
      async prepareQuotaCollection(provider) {
        calls.push(provider);
        throw new QuotaControlError('QUOTA_KEYRING_UNAVAILABLE', 'locked');
      },
      async getProviderPoolState(provider) {
        calls.push(provider);
        throw new QuotaControlError('QUOTA_KEYRING_UNAVAILABLE', 'locked');
      },
      async resolveActiveCollectorTarget(provider) {
        calls.push(provider);
        throw new QuotaControlError('QUOTA_KEYRING_UNAVAILABLE', 'locked');
      },
    },
    isCommandInstalled: cmds => cmds.includes('claude'),
    readTextFile: async () => { throw Object.assign(Error(), { code: 'ENOENT' }); },
  });
  t.after(() => service.dispose());
  assert.equal(service.getLaunchEnv('agy')?.accountId, null);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(calls, []);
  const { items } = await service.getQuota({ scope: 'local' });
  assert.deepEqual(calls, ['claude']);
  assert.deepEqual(items.filter(i => i.installed).map(i => i.provider), ['claude']);
  assert.equal(items.find(i => i.provider === 'claude')?.status, 'error');
  for (const item of items.filter(i => !i.installed)) assert.equal(item.enabled, false);
});

function useProcessDataDir(t: TestContext, dir: string) {
  const previous = process.env.FRIDAY_DATA_DIR;
  process.env.FRIDAY_DATA_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.FRIDAY_DATA_DIR;
    else process.env.FRIDAY_DATA_DIR = previous;
  });
}

function markUnsafe(dir: string) {
  // A directory in place of the ledger fails before any keychain access.
  fs.mkdirSync(path.join(dir, 'quota-accounts', 'codex.vault'), { recursive: true, mode: 0o700 });
}

function firstLaunch(options: Parameters<typeof createQuotaService>[0]) {
  const service = createQuotaService(options);
  try {
    return service.getLaunchEnv('codex')?.revision;
  } finally {
    service.dispose();
  }
}

for (const unsafe of ['process', 'injected'] as const) {
  test('vault isolates injected and process directories when ' + unsafe + ' ledger is unsafe', t => {
    const { homeDir } = fixture(t);
    const a = path.join(homeDir, 'a');
    const b = path.join(homeDir, 'b');
    useProcessDataDir(t, b);
    markUnsafe(unsafe === 'process' ? b : a);
    const opts = { homeDir, env: { HOME: homeDir, FRIDAY_DATA_DIR: a } };
    const denied = { code: 'QUOTA_VAULT_PERMISSION_DENIED' };
    if (unsafe === 'process') {
      assert.equal(firstLaunch(opts), 0);
      assert.throws(() => firstLaunch({ ...opts, dataDir: b }), denied);
    } else {
      assert.throws(() => firstLaunch(opts), denied);
      assert.equal(firstLaunch({ ...opts, dataDir: b }), 0);
    }
  });
}

test('injected home without a data override resolves its own .friday ledger', t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-home-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  useProcessDataDir(t, path.join(homeDir, 'other'));
  markUnsafe(path.join(homeDir, '.friday'));
  assert.throws(() => firstLaunch({ homeDir, env: { HOME: homeDir } }), { code: 'QUOTA_VAULT_PERMISSION_DENIED' });
});

test('test isolation rejects a legacy home path with default and injected environments', t => {
  const { homeDir } = fixture(t);
  const legacy = path.join(homeDir, '.cloudcli');
  markUnsafe(legacy);
  useProcessDataDir(t, legacy);
  assert.equal(firstLaunch({ homeDir }), 0);
  assert.equal(firstLaunch({ homeDir, env: { FRIDAY_DATA_DIR: legacy } }), 0);
});
