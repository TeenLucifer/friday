import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import type { QuotaPoolProviderId } from '@shared/quota-contract.js';
import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';

function fixture(t: TestContext, provider: QuotaPoolProviderId, platform: NodeJS.Platform = 'linux') {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-quota-unit-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dir = path.join(homeDir, 'cli');
  const dataDir = path.join(homeDir, 'data');
  const env = { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, ANTIGRAVITY_CLI_DIR: dir };
  fs.mkdirSync(dir);
  if (provider === 'agy') fs.mkdirSync(path.join(homeDir,'.gemini','config'),{ recursive:true });
  const config = provider === 'agy' ? path.join(homeDir,'.gemini','config','config.json') : path.join(dir, provider === 'codex' ? 'config.toml' : 'settings.json');
  const creds = path.join(dir, provider === 'codex' ? 'auth.json' : '.credentials.json');
  const account = path.join(dir, '.claude.json');
  const put = (file: string, data: unknown) => fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });
  const map = new Map<string, string>();
  let fail = false;
  const ring: RingFactory = (service, name) => {
    const id = service + ':' + name;
    return {
      read: () => map.get(id) ?? null,
      replace(before, next) {
        if (fail && next && !service.startsWith('FRIDAY')) {
          fail = false;
          throw new Error('synthetic refusal');
        }
        if ((map.get(id) ?? null) !== before) throw new Error('ACCOUNT_CHANGED');
        if (next === null) map.delete(id);
        else map.set(id, next);
      },
    };
  };
  const options = { homeDir, dataDir, platform, env };
  const make = () => createQuotaAccountVault(options, ring);
  if (provider === 'codex') put(config, '# keep\r\nmodel = "original"\r\n[projects.sample]\r\ntrust_level = "trusted"\r\n');
  if (provider === 'claude') put(config, { env: { KEEP: 'yes' }, hooks: ['preserve'] });
  if (provider === 'agy') put(config, { model: 'local', models: { defaultModelId: 'mine' }, gateway: { enabled: false, customHeaders: { team: 'demo' } }, keep: 1 });
  const login = (workspace: string, secret: string) => {
    if (provider === 'codex') put(creds, { auth_mode: 'chatgpt', tokens: { account_id: workspace, access_token: secret } });
    if (provider === 'claude') {
      put(creds, { other: true, claudeAiOauth: { accessToken: secret } });
      put(account, { installations: 4, oauthAccount: { accountUuid: 'user', organizationUuid: workspace } });
    }
    if (provider === 'agy') {
      const raw = JSON.stringify({ access_token: secret, email: 'same@example.test', project_id: workspace });
      map.set('gemini:antigravity', platform === 'win32' ? raw : 'go-keyring-base64:' + Buffer.from(raw).toString('base64'));
    }
  };
  return { config, creds, account, dataDir, homeDir, login, make, map, put, options, fail: () => { fail = true; } };
}

for (const provider of ['codex', 'claude'] as const) {
  test(provider + ' isolated add stores B without changing A, renews B, then switches without upstream calls', async t => {
    const f = fixture(t, provider);
    const a = randomUUID();
    f.login('A', a);
    const vault = f.make();
    const first = await vault.captureCurrentLogin({ provider, label: 'A' });
    const before = fs.readFileSync(f.creds);
    const newHome = fs.mkdtempSync(path.join(f.homeDir, 'isolated-'));
    const sourceEnv = { CODEX_HOME: newHome, CLAUDE_CONFIG_DIR: newHome };
    const add = (token: string) => {
      if (provider === 'codex') {
        f.put(path.join(newHome, 'auth.json'), { tokens: { account_id: 'B', access_token: token } });
      } else {
        f.put(path.join(newHome, '.claude.json'), { oauthAccount: { accountUuid: 'B', organizationUuid: 'work' } });
        f.put(path.join(newHome, '.credentials.json'), { claudeAiOauth: { accessToken: token } });
      }
      return vault.importOfficialProfile!({ provider, addOnly: true, sourceEnv });
    };
    const b = await add(randomUUID());
    const newer = randomUUID();
    const renewed = await add(newer);
    assert.equal(renewed.account.id, b.account.id);
    assert.equal(b.account.isActive, false);
    assert.ok(fs.readFileSync(f.creds).equals(before));
    const pool = await vault.getProviderPoolState(provider);
    assert.equal(pool.accounts.length, 2);
    assert.equal(pool.activeAccountId, first.account.id);
    assert.equal(pool.selectionRevision, first.revision);
    const rotatedA = randomUUID();
    f.login('A', rotatedA);
    let upstream = 0;
    const svc = createQuotaService({
      ...f.options,
      accountVault: vault,
      getLocalPlatform: () => 'darwin',
      isCommandInstalled: () => true,
      fetchJson: async () => { upstream++; throw new Error('unexpected upstream'); },
    });
    t.after(() => svc.dispose());
    const switched = await svc.activateAccount(b.account.id, { provider, expectedRevision: pool.revision });
    assert.equal(switched.snapshot.accountPool?.activeAccountId, b.account.id);
    assert.equal(switched.snapshot.stale, true);
    assert.equal(switched.snapshot.lowestRemainingPercent, null);
    assert.ok((await vault.resolveActiveCollectorTarget(provider)).accessToken === newer);
    await svc.activateAccount(first.account.id, { provider, expectedRevision: switched.revision });
    assert.ok((await vault.resolveActiveCollectorTarget(provider)).accessToken === rotatedA);
    assert.equal(upstream, 0);
  });
}

test('fresh Codex OAuth drops API-only model and endpoint, preserves unrelated config and prior API account', async (t) => {
  const provider = 'codex';
  const { make, homeDir, config, creds, put } = fixture(t, provider);
  const hostConfigBefore = fs.readFileSync(config, 'utf8');
  const vault = make();
  const oldKey = randomUUID();
  const original = await vault.createApiAccount({
    provider, label: 'private', model: 'private-only-model', baseUrl: 'https://api.example.test/v1', apiKey: oldKey, activate: true,
  });
  const apiDir = vault.getLaunchEnv(provider).set.CODEX_HOME;
  assert.ok(apiDir && fs.existsSync(apiDir));
  const isolated = fs.mkdtempSync(path.join(homeDir, 'login-'));
  const freshToken = randomUUID();
  put(path.join(isolated, 'auth.json'), { tokens: { account_id: 'first', access_token: freshToken } });
  const imported = await vault.importOfficialProfile!({
    provider, expectedRevision: original.revision, sourceEnv: { CODEX_HOME: isolated },
  });
  assert.equal(imported.previousAccountId, original.account.id);
  const officialDir = vault.getLaunchEnv(provider).set.CODEX_HOME!;
  assert.ok(officialDir && officialDir !== apiDir);
  const officialConfig = fs.readFileSync(path.join(officialDir, 'config.toml'), 'utf8');
  assert.ok(!officialConfig.includes('private-only-model') && !officialConfig.includes('api.example.test'));
  assert.ok(officialConfig.includes('[projects.sample]'));
  assert.ok(!fs.readFileSync(path.join(officialDir, 'auth.json'), 'utf8').includes(oldKey));
  assert.equal(fs.readFileSync(config, 'utf8'), hostConfigBefore, 'host ~/.codex/config.toml must never be overwritten');
  assert.equal(fs.existsSync(creds), false, 'host ~/.codex/auth.json must never be created');
  assert.ok((await vault.resolveActiveCollectorTarget(provider)).accessToken === freshToken);
  await vault.activateAccount({ provider, accountId: original.account.id });
  const backApiDir = vault.getLaunchEnv(provider).set.CODEX_HOME!;
  assert.equal(backApiDir, apiDir);
  assert.ok(fs.readFileSync(path.join(backApiDir, 'auth.json'), 'utf8').includes(oldKey));
  assert.ok(fs.readFileSync(path.join(backApiDir, 'config.toml'), 'utf8').includes('private-only-model'));
  assert.equal(fs.readFileSync(config, 'utf8'), hostConfigBefore);
});

for (const provider of ['codex','claude','agy'] as const) {
  test(provider + ' official and API bidirectional rotation, latest token writeback, deletion and isolation', async t => {
    const f = fixture(t, provider);
    const [a, b, d, refreshed] = Array.from({ length: 4 }, () => randomUUID());
    const hostConfigBefore = fs.readFileSync(f.config, 'utf8');
    f.login('one', a);
    const vault = f.make();
    const accountA = (await vault.captureCurrentLogin({ provider, label: 'A' })).account.id;
    f.login('two', b);
    const accountB = (await vault.captureCurrentLogin({ provider, label: 'B' })).account.id;
    assert.notEqual(accountB, accountA);
    const create = { provider, label: 'D', apiKey: d, model: 'deepseek-flash', baseUrl: 'http://127.0.0.1:10101/v1' };
    const accountD = (await vault.createApiAccount(create)).account.id;
    f.login('two', refreshed);
    const expected = new Map([[accountA,a],[accountB,refreshed],[accountD,d]]);
    for (const id of [accountA,accountB,accountD,accountA,accountD,accountB,accountA]) {
      const result = await vault.activateAccount({ provider, accountId: id });
      const current = await f.make().resolveActiveCollectorTarget(provider);
      assert.equal(current.accountId,id);
      assert.ok((current.apiKey ?? current.accessToken) === expected.get(id));
      const pool = await vault.getProviderPoolState(provider);
      assert.equal(pool.accounts.length,3);
      assert.equal(pool.accounts.filter(item => item.isActive).length,1);
      const launch = vault.getLaunchEnv(provider);
      const publicData = JSON.stringify([pool,result,launch]);
      const encrypted = fs.readFileSync(path.join(f.dataDir,'quota-accounts',provider+'.vault'),'utf8');
      for (const secret of [a,b,d,refreshed]) assert.ok(!publicData.includes(secret) && !encrypted.includes(secret));
      if (provider === 'codex') {
        assert.equal(fs.readFileSync(f.config, 'utf8'), hostConfigBefore, 'host codex config must stay untouched');
        const activeDir = launch.set.CODEX_HOME;
        const activeCfg = fs.readFileSync(activeDir ? path.join(activeDir, 'config.toml') : f.config, 'utf8');
        assert.ok(activeCfg.includes('# keep\r\n') && activeCfg.includes('[projects.sample]\r\ntrust_level = "trusted"'));
        assert.equal(activeCfg.includes('openai_base_url'), id === accountD);
      } else if (provider === 'claude') {
        assert.equal(fs.readFileSync(f.config, 'utf8'), hostConfigBefore, 'host claude settings must stay untouched');
        const activeDir = launch.set.CLAUDE_CONFIG_DIR;
        const activeCfg = fs.readFileSync(activeDir ? path.join(activeDir, 'settings.json') : f.config, 'utf8');
        const activeAcct = fs.readFileSync(activeDir ? path.join(activeDir, '.claude.json') : f.account, 'utf8');
        assert.equal(JSON.parse(activeCfg).env.KEEP, 'yes');
        assert.equal(JSON.parse(activeAcct).installations, 4);
        assert.equal(Boolean(JSON.parse(activeCfg).env.ANTHROPIC_AUTH_TOKEN), id === accountD);
      } else {
        const config = fs.readFileSync(f.config,'utf8');
        assert.equal(JSON.parse(config).keep,1);
        assert.equal(JSON.parse(config).models.defaultModelId,id===accountD?'deepseek-flash':'mine');
        assert.equal(JSON.parse(config).gateway.customHeaders?.team,id===accountD?undefined:'demo');
      }
    }
    const before = fs.readFileSync(f.config);
    await vault.deleteAccount({provider,accountId:accountA});
    assert.ok(before.equals(fs.readFileSync(f.config)));
    if (provider === 'agy') {
      const login = await vault.resolveActiveCollectorTarget(provider);
      assert.ok(login.accessToken === a && login.accountId === null);
      assert.ok((await vault.getProviderPoolState(provider)).currentUnmanaged?.canCapture);
    } else {
      // Account A was converted to managed_dir when B became system_default; deleting A removes its managed dir
      // while leaving host `~/.codex` / `~/.claude` (account B) intact.
      const poolAfterDelete = await vault.getProviderPoolState(provider);
      assert.equal(poolAfterDelete.accounts.length, 2);
      assert.equal(poolAfterDelete.activeAccountId, accountB);
    }
  });
}

test('unmanaged stash, idempotent retry, race, metadata-only edit, stale quota and secret rotation', async t => {
  const f=fixture(t,'codex');
  const provider='codex';
  f.login('old',randomUUID());
  const vault=f.make();
  const apiKey=randomUUID();
  const input={provider, label:'demo',apiKey,baseUrl:'https://example.test',model:'m'} as const;
  const created=await vault.createApiAccount(input);
  const accountId=created.account.id;
  const activate={provider:'codex',accountId,expectedRevision:created.revision,idempotencyKey:'once'} as const;
  const switched=await vault.activateAccount(activate);
  assert.ok(switched.previousAccountId);
  assert.ok((await vault.activateAccount(activate)).alreadyActive);
  await assert.rejects(vault.activateAccount({...activate,idempotencyKey:'new'}),{code:'QUOTA_REVISION_CONFLICT'});
  await assert.rejects(vault.createApiAccount(input),{code:'QUOTA_ACCOUNT_DUPLICATE'});
  const reads=await Promise.allSettled(['a','b'].map(label=>f.make().updateAccount({provider,accountId,label,apiKey:'',expectedRevision:switched.revision})));
  assert.equal(reads.filter(r=>r.status==='fulfilled').length,1);
  assert.ok((await vault.resolveActiveCollectorTarget(provider)).apiKey===apiKey);
  const snapshot={capturedAt:new Date().toISOString(),groups:[],balances:[],status:'ok',lowestRemainingPercent:20,planLabel:apiKey} as const;
  const save=()=>vault.saveActiveQuotaSnapshot({provider,accountId,identityKey:created.account.identityKey,snapshot:{...snapshot,groups:[],balances:[]}});
  await save();
  const pool=await vault.getProviderPoolState(provider);
  assert.ok(pool.accounts[0].cachedQuota);
  assert.ok(!JSON.stringify(pool).includes(apiKey));
  await assert.rejects(vault.updateAccount({provider,accountId,baseUrl:'https://other.test',apiKey:''}),{code:'QUOTA_INVALID_REQUEST'});
  await assert.rejects(vault.updateAccount({provider,accountId,baseUrl:'https://example.test:444'}),{code:'QUOTA_INVALID_REQUEST'});
  await vault.updateAccount({provider,accountId,baseUrl:'https://example.test/v1',apiKey:''});
  assert.ok((await vault.resolveActiveCollectorTarget(provider)).apiKey===apiKey);
  const next=randomUUID();
  await vault.updateAccount({provider,accountId,apiKey:next});
  assert.ok((await vault.resolveActiveCollectorTarget(provider)).apiKey===next);
  await save();
  assert.equal((await vault.getProviderPoolState(provider)).accounts[0].cachedQuota,null);
});

test('locked ring, malformed settings and symlinks never mutate credentials or leak failures', async t => {
  const f=fixture(t,'claude');
  const provider='claude';
  const key=randomUUID();
  f.login('team',key);
  const vault=createQuotaAccountVault(f.options,()=>{throw new Error(key)});
  await assert.rejects(vault.captureCurrentLogin({provider}),err=>!String(err).includes(key) && (err as { code:string }).code==='QUOTA_KEYRING_UNAVAILABLE');
  const previous=fs.readFileSync(f.creds);
  f.put(f.config, '{'+key);
  await assert.rejects(f.make().captureCurrentLogin({provider}),e=>!String(e).includes(key));
  assert.ok(previous.equals(fs.readFileSync(f.creds)));
  if (process.platform==='win32') return;
  fs.unlinkSync(f.config);fs.symlinkSync(f.creds,f.config);
  await assert.rejects(f.make().captureCurrentLogin({provider}),{code:'QUOTA_VAULT_PERMISSION_DENIED'});
  fs.unlinkSync(f.config);f.put(f.config,{});
  fs.chmodSync(f.creds,0o644);
  await assert.rejects(f.make().captureCurrentLogin({provider}),{code:'QUOTA_VAULT_PERMISSION_DENIED'});
  assert.ok(previous.equals(fs.readFileSync(f.creds)));
});

test('native write failure restores previous gateway, account and revision', async t => {
  const f=fixture(t,'agy','win32');
  const provider='agy';
  f.login('team',randomUUID());
  const vault=f.make();
  const {account}=await vault.captureCurrentLogin({provider});
  const {revision}=await vault.createApiAccount({provider,label:'API',apiKey:randomUUID(),model:'example',baseUrl:'https://example.test',activate:true});
  const original=fs.readFileSync(f.config);
  f.fail();
  await assert.rejects(vault.activateAccount({provider,accountId:account.id}));
  assert.ok(fs.readFileSync(f.config).equals(original));
  assert.equal((await vault.getProviderPoolState(provider)).revision,revision);
  assert.equal((await vault.resolveActiveCollectorTarget(provider)).mode,'api');
  assert.equal((await vault.activateAccount({provider,accountId:account.id})).activeAccount.id,account.id);
});

test('Linux unified AGY preserves nested credentials, raw encoding and slot across reboots', async t => {
  const f = fixture(t, 'agy');
  const provider = 'agy';
  const slot = 'gemini:antigravity-unified';
  const original = { id_token_email: 'first@example.test', auth_method: 'oauth',
    token: { access_token: randomUUID(), refresh_token: randomUUID(), token_type: 'Bearer', expiry: '2099-01-01T00:00:00Z' } };
  f.map.set(slot, JSON.stringify(original));
  const vault = f.make();
  const { account } = await vault.captureCurrentLogin({ provider });
  const updated = { ...original, token: { ...original.token, access_token: randomUUID() } };
  f.map.set(slot, JSON.stringify(updated));
  const api = await vault.createApiAccount({ provider, label:'D', baseUrl:'https://example.test', model:'deepseek-flash',
    apiKey:randomUUID(), activate:true });
  assert.ok(!f.map.has(slot) && !f.map.has('gemini:antigravity'));
  const launch = f.make().getLaunchEnv(provider);
  assert.equal(launch.accountId, api.account.id);
  assert.equal((launch as { model?: string }).model, 'deepseek-flash');
  await f.make().activateAccount({ provider, accountId: account.id });
  assert.ok(f.map.get(slot) === JSON.stringify(updated));
  assert.ok((await f.make().resolveActiveCollectorTarget(provider)).accessToken === updated.token.access_token);
  await assert.rejects(f.make().updateAccount({ provider, accountId: account.id, label: original.token.refresh_token }),
    { code: 'QUOTA_INVALID_REQUEST' });
});

test('refuse mixed logins, unsafe origins and broken encrypted ledger without replacing native data', async t => {
  const f = fixture(t, 'claude');
  const provider = 'claude';
  f.login('workspace', randomUUID());
  const vault = f.make();
  const { account } = await vault.captureCurrentLogin({ provider });
  const key = randomUUID();
  for (const baseUrl of ['http://example.test', 'https://user@example.test', 'https://example.test/?a=b', 'https://example.test/'+key]) {
    await assert.rejects(vault.createApiAccount({ provider, baseUrl, label: 'invalid', apiKey: key }), { code: 'QUOTA_INVALID_REQUEST' });
  }
  const native = fs.readFileSync(f.creds);
  f.put(f.config, {env:{ANTHROPIC_AUTH_TOKEN:key}});
  await assert.rejects(vault.activateAccount({ provider, accountId: account.id }), { code: 'QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE' });
  f.put(f.config, {});
  const file = path.join(f.dataDir, 'quota-accounts', provider+'.vault');
  const encrypted = Buffer.from(fs.readFileSync(file,'utf8'),'base64');
  encrypted[40] ^= 1;
  f.put(file, encrypted.toString('base64'));
  await assert.rejects(vault.deleteAccount({ provider, accountId: account.id }), {code:'QUOTA_VAULT_UNAVAILABLE'});
  assert.ok(native.equals(fs.readFileSync(f.creds)));
});

test('preflight reads the original session, rejecting incompatible identities, thinking, and workspaces', async t => {
  for (const provider of ['codex', 'claude', 'agy'] as const) {
    const f = fixture(t, provider);
    f.login('team', randomUUID());
    const vault = f.make();
    const sessionId = randomUUID();
    const transcriptPath = path.join(f.homeDir, 'transcript.jsonl');
    const verify = () => vault.checkSessionResumeCompatibility!({provider, sessionId, transcriptPath, cwd: f.homeDir});
    const row = provider === 'codex' ? { type: 'session_meta', payload: { id: sessionId, model_provider: 'openai' } }
      : provider === 'claude' ? { sessionId } : { conversationId: sessionId, cwd: f.homeDir };
    const original = JSON.stringify(row);
    f.put(transcriptPath, original);
    assert.ok((await verify()).compatible);
    const invalid = provider === 'codex' ? { payload: { encrypted_content: {} } }
      : provider === 'claude' ? { message: { content: [{ type: 'thinking' }] } } : { cwd: path.dirname(f.homeDir) };
    const raw = original+'\n'+JSON.stringify(invalid);
    f.put(transcriptPath, raw);
    assert.ok(!(await verify()).compatible);
    assert.ok(fs.readFileSync(transcriptPath, 'utf8') === raw);
    f.put(transcriptPath, original.replace(sessionId, randomUUID()));
    assert.ok(!(await verify()).compatible);
  }
});

test('launch re-reads the managed identity after a second process switches, without caching stale data', async t => {
  const f = fixture(t, 'codex');
  const provider = 'codex';
  const first = f.make();
  const second = f.make();
  assert.equal(first.getLaunchEnv(provider).accountId, null);
  assert.equal(fs.existsSync(f.dataDir), false);
  const record = (model: string) => second.createApiAccount({
    provider, label:model, apiKey:randomUUID(), model, baseUrl:'https://example.test', activate:true,
  });
  const one = await record('model-1');
  assert.equal(first.getLaunchEnv(provider).accountId, one.account.id);
  const two = await record('model-2');
  assert.equal(first.getLaunchEnv(provider).accountId, two.account.id);
  assert.equal((first.getLaunchEnv(provider) as {model?:string}).model, 'model-2');
  await assert.rejects(record('--bad-option'), { code: 'QUOTA_INVALID_REQUEST' });
  // Under directory isolation, an external CLI login in host ~/.codex does NOT hijack an active managed_dir account.
  f.login('external', randomUUID());
  assert.equal(first.getLaunchEnv(provider).accountId, two.account.id);
  assert.ok(first.getLaunchEnv(provider).set.CODEX_HOME);
  // Once captured as system_default, a subsequent external host change IS detected immediately.
  const hostAcc = await second.captureCurrentLogin({ provider, label: 'host-default' });
  assert.equal(first.getLaunchEnv(provider).accountId, hostAcc.account.id);
  assert.equal(first.getLaunchEnv(provider).set.CODEX_HOME, undefined);
  f.login('external-2', randomUUID());
  assert.equal(first.getLaunchEnv(provider).accountId, null);
  assert.equal((first.getLaunchEnv(provider) as {model?:string}).model, null);
  f.map.clear();
  assert.throws(() => first.getLaunchEnv(provider), {code:'QUOTA_KEYRING_UNAVAILABLE'});
});

test('full email display, legacy masked label restoration, and distinct Codex identities in the same workspace', async t => {
  const f = fixture(t, 'codex');
  const provider = 'codex';
  const vault = f.make();
  const capturedIds: string[] = [];
  for (const name of ['alpha','beta']) {
    const email = name+'@example.test';
    const token = 'tok-' + randomUUID();
    const claims = Buffer.from(JSON.stringify({email, sub:name})).toString('base64url');
    f.put(f.creds, {tokens:{id_token:'header.'+claims+'.signature', account_id:'team', access_token:token}});
    const {account} = await vault.captureCurrentLogin({provider});
    assert.equal(account.accountEmailMasked, email);
    assert.equal(account.label, email);
    assert.equal(account.secretHint, '••••');
    assert.ok(!JSON.stringify(account).includes(token));
    capturedIds.push(account.id);
  }
  const result = await vault.getProviderPoolState(provider);
  assert.equal(result.accounts.length,2);
  assert.notEqual(result.accounts[0].identityKey,result.accounts[1].identityKey);

  // Legacy auto-masked labels (both plain `a***@domain` and disambiguated `b***@domain (1a2b)`)
  // automatically restore to full email without re-login, while user-customized aliases stay untouched.
  await vault.updateAccount({ provider, accountId: capturedIds[0], label: 'a***@example.test' });
  await vault.updateAccount({ provider, accountId: capturedIds[1], label: 'b***@example.test (1a2b)' });
  const restored = await vault.getProviderPoolState(provider);
  assert.equal(restored.accounts.find(a => a.id === capturedIds[0])?.label, 'alpha@example.test');
  assert.equal(restored.accounts.find(a => a.id === capturedIds[1])?.label, 'beta@example.test');
  const activeTarget = await vault.resolveActiveCollectorTarget(provider);
  assert.equal(activeTarget.label, 'beta@example.test');

  // Same-email multi-workspace disambiguation suffix is preserved when two accounts share the same email.
  const dupClaims = Buffer.from(JSON.stringify({ email: 'beta@example.test', sub: 'beta-ws2' })).toString('base64url');
  f.put(f.creds, { tokens: { id_token: 'header.' + dupClaims + '.signature', account_id: 'team-2', access_token: 'tok-' + randomUUID() } });
  const dup = await vault.captureCurrentLogin({ provider, label: 'b***@example.test (cafe)' });
  assert.equal(dup.account.label, 'beta@example.test (cafe)');

  // Manually customized alias is preserved untouched.
  const custom = await vault.updateAccount({ provider, accountId: capturedIds[0], label: '主力 Pro' });
  assert.equal(custom.account.label, '主力 Pro');
  const afterCustom = await vault.getProviderPoolState(provider);
  assert.equal(afterCustom.accounts.find(a => a.id === capturedIds[0])?.label, '主力 Pro');
});

test('Codex official and internal Responses /v1 preserve live web search, MCP and project settings', async t => {
  const provider = 'codex';
  const f = fixture(t, provider);
  const vault = f.make();
  const keep = [
    'web_search = "live" # personal preference',
    '[mcp_servers.local]',
    'command = "sample-mcp"',
    'args = ["serve", "--stdio"]',
    '[projects."/example"]',
    'trust_level = "trusted"',
    '',
  ].join('\r\n');
  f.put(f.config, 'model = "official-before"\r\n'+keep);
  f.login('alpha', randomUUID());
  const official = await vault.captureCurrentLogin({provider});
  const input = {
    provider, label: 'Internal', baseUrl: 'https://intranet.example.test/v1', model: 'gpt-6.1-sol',
    apiKey: randomUUID(), activate: true,
  } as const;
  const created = await vault.createApiAccount(input);
  assert.equal(created.account.protocol,'codex-responses');
  assert.equal(created.account.wireProtocol,'responses');
  assert.equal(created.account.model,input.model);
  const hostConfig = () => fs.readFileSync(f.config,'utf8');
  const apiDir = vault.getLaunchEnv(provider).set.CODEX_HOME!;
  assert.ok(apiDir);
  const apiConfig = () => fs.readFileSync(path.join(apiDir, 'config.toml'), 'utf8');
  assert.ok(hostConfig().endsWith(keep), 'host config.toml must stay untouched');
  assert.ok(!hostConfig().includes(input.baseUrl));
  assert.ok(apiConfig().endsWith(keep));
  assert.ok(apiConfig().includes('openai_base_url = "'+input.baseUrl+'"'));
  assert.ok(!apiConfig().includes(input.apiKey));
  const updated = keep.replace('sample-mcp','adjusted-mcp');
  f.put(f.config, hostConfig().replace(keep,updated));
  await vault.activateAccount({provider,accountId:official.account.id});
  assert.ok(hostConfig().endsWith(updated));
  assert.ok(!hostConfig().includes(input.baseUrl));
  assert.ok(!fs.readFileSync(f.creds,'utf8').includes(input.apiKey));
  assert.equal((vault.getLaunchEnv(provider) as {model?:string}).model,'official-before');
  await vault.activateAccount({provider,accountId:created.account.id});
  assert.ok(apiConfig().endsWith(updated), 'reactivating managed dir re-syncs latest host MCP/projects');
  assert.ok((await vault.resolveActiveCollectorTarget(provider)).apiKey === input.apiKey);
});

test('Codex explicit legacy provider explains the history restriction without rewriting native files', async t => {
  const provider = 'codex';
  const f = fixture(t,provider);
  const key = randomUUID();
  f.put(f.config, 'model_provider="custom"\n[model_providers.custom]\nwire_api="responses"\n');
  f.put(f.creds, {OPENAI_API_KEY:key});
  const before = [f.config,f.creds].map(file=>fs.readFileSync(file));
  const vault = f.make();
  await assert.rejects(vault.captureCurrentLogin({provider}), error =>
    error instanceof Error && error.message.includes('model_provider') && !error.message.includes(key));
  for (const [index,file] of [f.config,f.creds].entries()) assert.ok(fs.readFileSync(file).equals(before[index]));
});

for (const provider of ['codex', 'claude'] as const) {
  test(provider + ' only chooses the default when the CLI has no live identity, including a standby-only list', async t => {
    const f = fixture(t, provider);
    const vault = f.make();
    const dir = fs.mkdtempSync(path.join(f.homeDir, 'login-'));
    const add = (id: string, choose = true) => {
      const token = randomUUID();
      if (provider === 'codex') {
        f.put(path.join(dir, 'auth.json'), { tokens: { account_id: id, access_token: token } });
      } else {
        f.put(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: id, organizationUuid: 'team' } });
        f.put(path.join(dir, '.credentials.json'), { claudeAiOauth: { accessToken: token } });
      }
      return vault.importOfficialProfile!({
        provider, sourceEnv: { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir }, addOnly: true, activateIfUnconfigured: choose,
      });
    };
    const saved = await add('A', false);
    assert.equal(saved.account.isActive, false);
    const current = await add('B');
    assert.equal(current.account.isActive, true);
    const other = await add('C');
    assert.equal(other.account.isActive, false);
    const renew = await add('B');
    assert.equal(renew.account.id, current.account.id);
    const pool = await vault.getProviderPoolState(provider);
    assert.equal(pool.activeAccountId, current.account.id);
    assert.equal(pool.accounts.length, 3);
  });

  test(provider + ' first official grant becomes the default when allowed and a second leaves it intact', async t => {
    const f = fixture(t, provider);
    const vault = f.make();
    const dir = fs.mkdtempSync(path.join(f.homeDir, 'first-'));
    const add = (id: string) => {
      if (provider === 'codex') {
        f.put(path.join(dir, 'auth.json'), { tokens: { account_id: id, access_token: randomUUID() } });
      } else {
        f.put(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: id, organizationUuid: 'team' } });
        f.put(path.join(dir, '.credentials.json'), { claudeAiOauth: { accessToken: randomUUID() } });
      }
      return vault.importOfficialProfile!({
        provider, sourceEnv: { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir }, addOnly: true, activateIfUnconfigured: true,
      });
    };
    const first = await add('A');
    assert.equal(first.account.isActive, true);
    const other = await add('B');
    assert.equal(other.account.isActive, false);
    assert.equal((await vault.getProviderPoolState(provider)).activeAccountId, first.account.id);
  });
}

test('rename and removing a standby account keep active session bindings valid on all platforms (zero env vars)', async t => {
  const f = fixture(t, 'codex');
  const provider = 'codex';
  const vault = f.make();
  f.login('A', randomUUID());
  const first = await vault.captureCurrentLogin({ provider });
  const second = await vault.createApiAccount({
    provider, label: 'backup', baseUrl: 'https://unit.invalid/v1', apiKey: randomUUID(), activate: false,
  });
  const before = fs.readFileSync(f.creds);
  const svc = createQuotaService({
    ...f.options, accountVault: vault, getLocalPlatform: () => 'darwin', isCommandInstalled: () => true,
  });
  t.after(() => svc.dispose());
  const renamed = await svc.updateAccount(second.account.id, { provider, label: 'renamed', expectedRevision: second.revision });
  const removed = await svc.deleteAccount({ provider, accountId: second.account.id, expectedRevision: renamed.revision });
  const state = await vault.getProviderPoolState(provider);
  assert.equal(state.selectionRevision, first.revision);
  assert.equal(state.accounts.length, 1);
  assert.equal(removed.snapshot.accountPool?.activeAccountId, first.account.id);
  assert.ok(fs.readFileSync(f.creds).equals(before));
});
