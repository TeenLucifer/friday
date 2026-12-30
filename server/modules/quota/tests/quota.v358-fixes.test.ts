import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import type { QuotaPoolProviderId } from '@shared/quota-contract.js';
import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';
import {
  clearSystemProxyCacheForTests,
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
  DEFAULT_AGY_COLLECTOR_TIMEOUT_MS,
  DEFAULT_COLLECTOR_TIMEOUT_MS,
  defaultFetchJson,
  matchesNoProxy,
  parseMacScutilProxyOutput,
  parseWindowsInternetSettingsOutput,
  resolveProxyUrlForTarget,
} from '@/modules/quota/quota.collectors.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';

function createVaultFixture(t: TestContext, provider: QuotaPoolProviderId, platform: NodeJS.Platform = 'linux') {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v358-vault-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dir = path.join(homeDir, 'cli');
  const dataDir = path.join(homeDir, 'data');
  const env = { CODEX_HOME: dir, CLAUDE_CONFIG_DIR: dir, ANTIGRAVITY_CLI_DIR: dir };
  fs.mkdirSync(dir, { recursive: true });
  if (provider === 'agy') fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
  const config = provider === 'agy'
    ? path.join(homeDir, '.gemini', 'config', 'config.json')
    : path.join(dir, provider === 'codex' ? 'config.toml' : 'settings.json');
  const creds = path.join(dir, provider === 'codex' ? 'auth.json' : '.credentials.json');
  const accountFile = path.join(dir, '.claude.json');
  const put = (file: string, data: unknown) =>
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data), { mode: 0o600 });

  const map = new Map<string, string>();
  const ringReads: string[] = [];
  const ring: RingFactory = (service, name) => {
    const id = `${service}:${name}`;
    return {
      read: () => {
        ringReads.push(id);
        return map.get(id) ?? null;
      },
      replace(before, next) {
        if ((map.get(id) ?? null) !== before) throw new Error('ACCOUNT_CHANGED');
        if (next === null) map.delete(id);
        else map.set(id, next);
      },
    };
  };

  if (provider === 'codex') put(config, 'model = "gpt-5"\n');
  if (provider === 'claude') put(config, { env: {} });
  if (provider === 'agy') put(config, { model: 'local', gateway: { enabled: false } });

  const loginCodex = (email: string, sub: string, workspace: string, secret: string) => {
    const claims = Buffer.from(JSON.stringify({ email, sub })).toString('base64url');
    put(creds, {
      auth_mode: 'chatgpt',
      tokens: { id_token: `hdr.${claims}.sig`, account_id: workspace, access_token: secret },
    });
  };
  const loginClaude = (orgName: string, orgId: string, secret: string, email?: string) => {
    put(creds, { claudeAiOauth: { accessToken: secret } });
    put(accountFile, {
      oauthAccount: {
        accountUuid: 'user-' + orgId,
        organizationUuid: orgId,
        organizationName: orgName,
        ...(email ? { emailAddress: email } : {}),
      },
    });
  };
  const loginAgy = (email: string, projectId: string, secret: string) => {
    const raw = JSON.stringify({ access_token: secret, email, project_id: projectId });
    map.set('gemini:antigravity', 'go-keyring-base64:' + Buffer.from(raw).toString('base64'));
  };
  const logout = () => {
    if (provider === 'codex') {
      fs.rmSync(creds, { force: true });
    } else if (provider === 'claude') {
      fs.rmSync(creds, { force: true });
      fs.rmSync(accountFile, { force: true });
    } else {
      map.delete('gemini:antigravity');
      map.delete('gemini:antigravity-unified');
    }
  };

  const options = { homeDir, dataDir, platform, env };
  const vault = createQuotaAccountVault(options, ring);
  const ledgerPath = path.join(dataDir, 'quota-accounts', `${provider}.vault`);

  return {
    homeDir, dataDir, env, config, creds, accountFile, ledgerPath,
    map, ringReads, vault, put, loginCodex, loginClaude, loginAgy, logout,
  };
}

function makeSelfSignedCert(dir: string, cn: string) {
  const keyPath = path.join(dir, 'server.key');
  const certPath = path.join(dir, 'server.crt');
  const cnfPath = path.join(dir, 'server.cnf');
  fs.writeFileSync(
    cnfPath,
    `[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = ${cn}
[ext]
subjectAltName = DNS:${cn},IP:127.0.0.1
`,
  );
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', cnfPath, '-keyout', keyPath, '-out', certPath],
    { stdio: 'ignore', windowsHide: true },
  );
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

function listenServer(server: http.Server | https.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server | https.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

describe('Quota v3.5.8 auto-record, anti-zombie suppression, and 2-lock refresh', () => {
  it('auto-records live login with friendly redacted labels, never writes native files, zero disk write in steady state, and keeps getLaunchEnv read-only', async (t) => {
    const f = createVaultFixture(t, 'codex');
    const secretA = 'tok-secret-alpha-' + randomUUID();
    f.loginCodex('alice@example.test', 'sub-a', 'ws-a', secretA);
    const configBefore = fs.readFileSync(f.config);
    const credsBefore = fs.readFileSync(f.creds);

    // 1. Before any refresh, getLaunchEnv MUST stay 100% read-only without creating ledger or touching keyring.
    const launchBefore = f.vault.getLaunchEnv('codex');
    assert.equal(launchBefore.accountId, null);
    assert.equal(fs.existsSync(f.ledgerPath), false);
    assert.equal(f.ringReads.length, 0);

    // 2. First prepareQuotaCollection auto-records live login with full email label and zero native CLI mutation.
    const first = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(first.autoRecorded, true);
    assert.equal(first.pool.accounts.length, 1);
    assert.equal(first.pool.accounts[0]?.label, 'alice@example.test');
    assert.equal(first.pool.accounts[0]?.accountEmailMasked, 'alice@example.test');
    assert.equal(first.pool.activeAccountId, first.pool.accounts[0]?.id);
    assert.equal(first.target.accountId, first.pool.activeAccountId);
    assert.equal(first.pool.revision, first.target.revision);
    assert.equal(first.pool.currentUnmanaged, null);
    assert.ok(!JSON.stringify(first.pool).includes(secretA));
    assert.ok(configBefore.equals(fs.readFileSync(f.config)));
    assert.ok(credsBefore.equals(fs.readFileSync(f.creds)));

    // 3. Steady-state second prepareQuotaCollection performs ZERO disk writes (ciphertext identical, revision unchanged).
    const ledgerAfterFirst = fs.readFileSync(f.ledgerPath, 'utf8');
    const second = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(second.autoRecorded, false);
    assert.equal(second.pool.revision, first.pool.revision);
    assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), ledgerAfterFirst);

    // 4. Claude workspaceName default label + secret redaction fallback when orgName leaks token.
    const cf = createVaultFixture(t, 'claude');
    const claudeSecret = 'sk-ant-oat01-' + randomUUID();
    cf.loginClaude('Acme Workspace', 'org-1', claudeSecret);
    const claudePrep = await cf.vault.prepareQuotaCollection!('claude');
    assert.equal(claudePrep.pool.accounts[0]?.label, 'Acme Workspace');

    const cfLeak = createVaultFixture(t, 'claude');
    const leakToken = 'sk-ant-oat01-verysecretvalue12345';
    cfLeak.loginClaude(`Team ${leakToken}`, 'org-2', leakToken);
    const leakPrep = await cfLeak.vault.prepareQuotaCollection!('claude');
    assert.ok(!leakPrep.pool.accounts[0]!.label.includes(leakToken));
    assert.ok(leakPrep.pool.accounts[0]!.label.startsWith('本机登录 '));

    // 5. API account default label uses endpoint hostname (not raw secret).
    const apiFix = createVaultFixture(t, 'codex');
    const apiKey = 'sk-api-secret-' + randomUUID();
    apiFix.put(apiFix.config, 'model = "deepseek-chat"\nopenai_base_url = "https://api.deepseek.com/v1"\n');
    apiFix.put(apiFix.creds, { OPENAI_API_KEY: apiKey });
    const apiPrep = await apiFix.vault.prepareQuotaCollection!('codex');
    assert.equal(apiPrep.pool.accounts[0]?.label, 'api.deepseek.com');
    assert.ok(!JSON.stringify(apiPrep.pool).includes(apiKey));
  });

  it('prevents zombie resurrection after deleteAccount on active login, and clears suppression on switch, CLI identity change, logout/relogin, or explicit capture', async (t) => {
    const f = createVaultFixture(t, 'codex');
    const secretA = 'tok-a-' + randomUUID();
    const secretB = 'tok-b-' + randomUUID();
    f.loginCodex('alpha@example.test', 'sub-a', 'ws-a', secretA);

    // Auto-record A
    const prepA = await f.vault.prepareQuotaCollection!('codex');
    const idA = prepA.pool.activeAccountId!;
    assert.ok(idA);

    // Also create standby API account B (inactive)
    const createdB = await f.vault.createApiAccount({
      provider: 'codex',
      label: 'Standby API',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-standby-' + randomUUID(),
      model: 'deepseek-chat',
      activate: false,
    });

    // User deletes active account A -> recorded in dismissed + lastObservedLiveKey
    await f.vault.deleteAccount({ provider: 'codex', accountId: idA });
    const ledgerAfterDelete = fs.readFileSync(f.ledgerPath, 'utf8');

    // Continuous online refresh MUST NOT resurrect A and performs zero ledger write
    const suppressed = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(suppressed.autoRecorded, false);
    assert.equal(suppressed.pool.activeAccountId, null);
    assert.equal(suppressed.pool.accounts.length, 1);
    assert.equal(suppressed.pool.accounts[0]?.id, createdB.account.id);
    assert.equal(suppressed.target.accountId, null);
    assert.equal(suppressed.target.accessToken, secretA);
    assert.equal(fs.readFileSync(f.ledgerPath, 'utf8'), ledgerAfterDelete);

    // Case 1: Switching via activateAccount(B) does NOT resurrect dismissed A as rollback stash, and clears suppression!
    const switched = await f.vault.activateAccount({ provider: 'codex', accountId: createdB.account.id });
    assert.equal(switched.previousAccountId, null);
    assert.equal((await f.vault.getProviderPoolState('codex')).accounts.length, 1);

    // Under directory isolation, B (managed_dir) stays active even when host ~/.codex logs back into A;
    // suppression is cleared so A is exposed as capturable and explicitly capturing A restores it as system_default.
    f.put(f.config, 'model = "gpt-5"\n');
    f.loginCodex('alpha@example.test', 'sub-a', 'ws-a', secretA);
    const poolWhileBActive = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(poolWhileBActive.pool.activeAccountId, createdB.account.id);
    assert.equal(poolWhileBActive.pool.currentUnmanaged?.canCapture, true);
    const reCapturedAfterSwitch = await f.vault.captureCurrentLogin({ provider: 'codex' });
    assert.equal((await f.vault.getProviderPoolState('codex')).accounts.length, 2);
    const idA2 = reCapturedAfterSwitch.account.id;

    // Case 2: Delete A again, then log into B externally in CLI -> clears suppression & auto-records B, then back to A auto-records A!
    await f.vault.deleteAccount({ provider: 'codex', accountId: idA2 });
    f.loginCodex('beta@example.test', 'sub-b', 'ws-b', secretB);
    const prepB = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(prepB.autoRecorded, true);
    assert.equal(prepB.pool.accounts.find((a) => a.id === prepB.pool.activeAccountId)?.label, 'beta@example.test');
    f.loginCodex('alpha@example.test', 'sub-a', 'ws-a', secretA);
    const prepAAgain = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(prepAAgain.autoRecorded, true);
    const idA3 = prepAAgain.pool.activeAccountId!;

    // Case 3: Delete A, log out in CLI, refresh once (clears dismissal), re-login A -> auto-records A!
    await f.vault.deleteAccount({ provider: 'codex', accountId: idA3 });
    f.logout();
    const loggedOut = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(loggedOut.target.mode, 'unconfigured');
    f.loginCodex('alpha@example.test', 'sub-a', 'ws-a', secretA);
    const afterRelogin = await f.vault.prepareQuotaCollection!('codex');
    assert.equal(afterRelogin.autoRecorded, true);
    const idA4 = afterRelogin.pool.activeAccountId!;

    // Case 4: Delete A, then explicitly call captureCurrentLogin -> clears dismissal & captures A!
    await f.vault.deleteAccount({ provider: 'codex', accountId: idA4 });
    const captured = await f.vault.captureCurrentLogin({ provider: 'codex', label: 'Manual A' });
    assert.equal(captured.account.label, 'Manual A');
    assert.equal((await f.vault.getProviderPoolState('codex')).activeAccountId, captured.account.id);
  });

  it('merges pre/post vault locks to exactly 2 openNative calls per refresh with zero attempt=1 spurious retries', async (t) => {
    const f = createVaultFixture(t, 'agy');
    f.loginAgy('user@example.test', 'proj-1', 'agy-tok-' + randomUUID());

    let prepareCalls = 0;
    let completeCalls = 0;
    let legacyPoolCalls = 0;
    let legacyTargetCalls = 0;
    let legacySaveCalls = 0;
    let agyExecCalls = 0;
    let clockMs = Date.parse('2026-12-15T04:00:00.000Z');

    const wrappedVault = {
      ...f.vault,
      async prepareQuotaCollection(provider: QuotaPoolProviderId) {
        prepareCalls += 1;
        return f.vault.prepareQuotaCollection!(provider);
      },
      async completeQuotaCollection(input: Parameters<NonNullable<typeof f.vault.completeQuotaCollection>>[0]) {
        completeCalls += 1;
        return f.vault.completeQuotaCollection!(input);
      },
      async getProviderPoolState(provider: QuotaPoolProviderId) {
        legacyPoolCalls += 1;
        return f.vault.getProviderPoolState(provider);
      },
      async resolveActiveCollectorTarget(provider: QuotaPoolProviderId) {
        legacyTargetCalls += 1;
        return f.vault.resolveActiveCollectorTarget(provider);
      },
      async saveActiveQuotaSnapshot(input: Parameters<typeof f.vault.saveActiveQuotaSnapshot>[0]) {
        legacySaveCalls += 1;
        return f.vault.saveActiveQuotaSnapshot(input);
      },
    };

    const service = createQuotaService({
      accountVault: wrappedVault,
      isCommandInstalled: (cmds) => cmds.includes('agy'),
      now: () => new Date(clockMs),
      execCommand: async () => {
        agyExecCalls += 1;
        return {
          stdout: JSON.stringify({
            command: {
              data: {
                groups: [{ name: 'Gemini', buckets: [{ id: '5h', window: '5h', remaining_fraction: 0.9 }] }],
              },
            },
          }),
          stderr: '',
        };
      },
    });
    t.after(() => service.dispose());

    // Refresh 1 (includes first-time auto-record): must execute collector ONCE, 1 prepare + 1 complete (2 openNative total)!
    f.ringReads.length = 0;
    const r1 = await service.getQuota({ scope: 'local', provider: 'agy', refresh: true });
    assert.equal(r1.items[0]?.status, 'ok');
    assert.equal(r1.items[0]?.activeAccountLabel, 'user@example.test');
    assert.equal(agyExecCalls, 1, 'First refresh with auto-record must NOT trigger attempt=1 retry');
    assert.equal(prepareCalls, 1);
    assert.equal(completeCalls, 1);
    assert.equal(legacyPoolCalls, 0);
    assert.equal(legacyTargetCalls, 0);
    assert.equal(legacySaveCalls, 0);

    // Refresh 2 (steady-state): advance clock so snapshot updates, still 1 prepare + 1 complete, 1 collector run!
    clockMs += 60_000;
    const r2 = await service.getQuota({ scope: 'local', provider: 'agy', refresh: true });
    assert.equal(r2.items[0]?.status, 'ok');
    assert.equal(agyExecCalls, 2);
    assert.equal(prepareCalls, 2);
    assert.equal(completeCalls, 2);
  });

  it('degrades passive auto-record gracefully when keyring is unavailable on fresh file-backed Codex/Claude, while keeping existing-ledger & explicit writes fail-closed', async (t) => {
    for (const provider of ['codex', 'claude'] as const) {
      const f = createVaultFixture(t, provider);
      const secret = `tok-${provider}-${randomUUID()}`;
      if (provider === 'codex') {
        f.loginCodex('alice@example.test', 'sub-a', 'ws-a', secret);
      } else {
        f.loginClaude('Acme Workspace', 'org-1', secret);
      }

      const brokenRing: RingFactory = () => ({
        read: () => { throw new Error('keyring locked / LogonType=3'); },
        replace: () => { throw new Error('keyring locked / LogonType=3'); },
      });
      const degradedVault = createQuotaAccountVault(
        { homeDir: f.homeDir, dataDir: f.dataDir, platform: 'linux', env: f.env },
        brokenRing,
      );

      // 1. No existing .vault + unavailable keyring -> passive prepareQuotaCollection degrades gracefully (zero plaintext file written)
      const prep = await degradedVault.prepareQuotaCollection!(provider);
      assert.equal(prep.autoRecorded, false);
      assert.equal(prep.pool.revision, 0);
      assert.equal(prep.pool.activeAccountId, null);
      assert.equal(prep.pool.accounts.length, 0);
      assert.equal(prep.pool.currentUnmanaged?.kind, 'official');
      assert.equal(prep.target.mode, 'official');
      assert.equal(prep.target.accountId, null);
      assert.equal(prep.target.accessToken, secret);
      assert.equal(fs.existsSync(f.ledgerPath), false, 'Must NEVER fall back to plaintext ledger on disk');

      // 2. End-to-end getQuota returns healthy status=ok card despite unavailable keyring
      const service = createQuotaService({
        accountVault: degradedVault,
        isCommandInstalled: (cmds) => cmds.includes(provider),
        fetchJson: async () => (
          provider === 'codex'
            ? { statusCode: 200, body: { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } } }
            : { statusCode: 200, body: { five_hour: { utilization: 25, resets_at: '2026-12-15T12:00:00Z' } } }
        ),
      });
      t.after(() => service.dispose());

      const quotaRes = await service.getQuota({ scope: 'local', provider, refresh: true });
      assert.equal(quotaRes.items[0]?.status, 'ok');
      assert.equal(quotaRes.items[0]?.lowestRemainingPercent, provider === 'codex' ? 80 : 75);
      assert.equal(fs.existsSync(f.ledgerPath), false);

      // 3. Explicit write operations MUST still fail closed with QUOTA_KEYRING_UNAVAILABLE
      await assert.rejects(
        () => degradedVault.captureCurrentLogin({ provider }),
        { code: 'QUOTA_KEYRING_UNAVAILABLE' },
      );
      await assert.rejects(
        () => degradedVault.createApiAccount({
          provider,
          label: 'Blocked API',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-blocked-' + randomUUID(),
          model: 'deepseek-chat',
        }),
        { code: 'QUOTA_KEYRING_UNAVAILABLE' },
      );

      // 4. Once a .vault ledger DOES exist (created when keyring worked), locking keyring MUST fail closed on read & getQuota!
      await f.vault.prepareQuotaCollection!(provider);
      assert.equal(fs.existsSync(f.ledgerPath), true);
      await assert.rejects(
        () => degradedVault.prepareQuotaCollection!(provider),
        { code: 'QUOTA_KEYRING_UNAVAILABLE' },
      );
      const lockedRes = await service.getQuota({ scope: 'local', provider, refresh: true });
      assert.equal(lockedRes.items[0]?.status, 'error');
      assert.ok(lockedRes.items[0]?.errorMessage?.includes('密钥环'));
    }

    // 5. ACCOUNT_CHANGED during passive auto-record MUST NOT be swallowed!
    const raceFix = createVaultFixture(t, 'codex');
    raceFix.loginCodex('race@example.test', 'sub-r', 'ws-r', 'tok-r-' + randomUUID());
    const racingRing: RingFactory = () => ({
      read: () => null,
      replace: () => { throw new Error('ACCOUNT_CHANGED'); },
    });
    const racingVault = createQuotaAccountVault(
      { homeDir: raceFix.homeDir, dataDir: raceFix.dataDir, platform: 'linux', env: raceFix.env },
      racingRing,
    );
    await assert.rejects(
      () => racingVault.prepareQuotaCollection!('codex'),
      { code: 'QUOTA_REVISION_CONFLICT' },
    );
  });
});

describe('Quota v3.5.8 timeouts, proxy/CONNECT tunnel, transient retry, and error messages', () => {
  it('enforces updated timeout defaults (AGY 25s, default 15s, remote 28s, offline 2s) while respecting explicit overrides and injects AGY subprocess env/proxy/cwd', async (t) => {
    assert.equal(DEFAULT_COLLECTOR_TIMEOUT_MS, 15_000);
    assert.equal(DEFAULT_AGY_COLLECTOR_TIMEOUT_MS, 25_000);

    let capturedDirectAgyTimeout = 0;
    let capturedAgyEnv: NodeJS.ProcessEnv | undefined;
    let capturedAgyCwd: string | undefined;
    await collectAgyQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      env: {},
      readSystemProxy: async () => ({
        httpsProxy: 'http://127.0.0.1:7891/',
        httpProxy: 'http://127.0.0.1:7890/',
        noProxy: ['localhost', '*.local'],
      }),
      isCommandInstalled: () => true,
      execCommand: async (_cmd, _args, opts) => {
        capturedDirectAgyTimeout = opts.timeoutMs;
        capturedAgyEnv = opts.env;
        capturedAgyCwd = opts.cwd;
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.8}]}]}}}', stderr: '' };
      },
    });
    assert.equal(capturedDirectAgyTimeout, 25_000);
    assert.equal(capturedAgyEnv?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(capturedAgyEnv?.HTTPS_PROXY, 'http://127.0.0.1:7891');
    assert.equal(capturedAgyEnv?.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(capturedAgyEnv?.NO_PROXY, 'localhost,*.local');
    assert.equal(capturedAgyCwd, os.tmpdir());

    // Caller-supplied env proxy must NOT be overwritten by system proxy.
    let preservedProxyEnv: NodeJS.ProcessEnv | undefined;
    await collectAgyQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      env: { HTTPS_PROXY: 'http://127.0.0.1:9999', NO_PROXY: 'corp.internal' },
      readSystemProxy: async () => ({
        httpsProxy: 'http://127.0.0.1:7891/',
        noProxy: ['*.local'],
      }),
      isCommandInstalled: () => true,
      execCommand: async (_cmd, _args, opts) => {
        preservedProxyEnv = opts.env;
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.8}]}]}}}', stderr: '' };
      },
    });
    assert.equal(preservedProxyEnv?.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(preservedProxyEnv?.HTTPS_PROXY, 'http://127.0.0.1:9999');
    assert.equal(preservedProxyEnv?.NO_PROXY, 'corp.internal');

    // Single-protocol HTTP_PROXY or non-HTTP(S) ALL_PROXY (e.g. socks5) must still fill missing HTTPS_PROXY from system proxy!
    let singleProtoEnv: NodeJS.ProcessEnv | undefined;
    await collectAgyQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      env: { HTTP_PROXY: 'http://127.0.0.1:8080' },
      readSystemProxy: async () => ({
        httpsProxy: 'http://127.0.0.1:7891/',
        httpProxy: 'http://127.0.0.1:7890/',
        noProxy: ['*.local'],
      }),
      isCommandInstalled: () => true,
      execCommand: async (_cmd, _args, opts) => {
        singleProtoEnv = opts.env;
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.8}]}]}}}', stderr: '' };
      },
    });
    assert.equal(singleProtoEnv?.HTTP_PROXY, 'http://127.0.0.1:8080');
    assert.equal(singleProtoEnv?.HTTPS_PROXY, 'http://127.0.0.1:7891');
    assert.equal(singleProtoEnv?.NO_PROXY, '*.local');

    let socksAllProxyEnv: NodeJS.ProcessEnv | undefined;
    await collectAgyQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      env: { ALL_PROXY: 'socks5://127.0.0.1:7891' },
      readSystemProxy: async () => ({
        httpsProxy: 'http://127.0.0.1:7890/',
        httpProxy: 'http://127.0.0.1:7890/',
      }),
      isCommandInstalled: () => true,
      execCommand: async (_cmd, _args, opts) => {
        socksAllProxyEnv = opts.env;
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.8}]}]}}}', stderr: '' };
      },
    });
    assert.equal(socksAllProxyEnv?.ALL_PROXY, 'socks5://127.0.0.1:7891');
    assert.equal(socksAllProxyEnv?.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(socksAllProxyEnv?.HTTP_PROXY, 'http://127.0.0.1:7890');

    // Valid HTTP(S) ALL_PROXY covers both protocols without overriding from system proxy.
    let validAllProxyEnv: NodeJS.ProcessEnv | undefined;
    let sysProxyReadCount = 0;
    await collectAgyQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      env: { ALL_PROXY: 'http://127.0.0.1:8888' },
      readSystemProxy: async () => {
        sysProxyReadCount += 1;
        return { httpsProxy: 'http://127.0.0.1:7890/' };
      },
      isCommandInstalled: () => true,
      execCommand: async (_cmd, _args, opts) => {
        validAllProxyEnv = opts.env;
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.8}]}]}}}', stderr: '' };
      },
    });
    assert.equal(sysProxyReadCount, 0);
    assert.equal(validAllProxyEnv?.ALL_PROXY, 'http://127.0.0.1:8888');
    assert.equal(validAllProxyEnv?.HTTPS_PROXY, undefined);

    let capturedExplicitAgyTimeout = 0;
    await collectAgyQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      timeoutMs: 4_321,
      isCommandInstalled: () => true,
      execCommand: async (_cmd, _args, opts) => {
        capturedExplicitAgyTimeout = opts.timeoutMs;
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.8}]}]}}}', stderr: '' };
      },
    });
    assert.equal(capturedExplicitAgyTimeout, 4_321);

    const timeoutsByProvider = new Map<string, number>();
    const remoteCalls: Array<{ url: string; timeoutMs?: number; bypassProxy?: boolean }> = [];
    const svc = createQuotaService({
      disableDefaultAccountVault: true,
      isCommandInstalled: (cmds) => cmds.includes('agy') || cmds.includes('codex'),
      nodesService: {
        listStoredRemoteNodes: () => [
          {
            id: 'node-online',
            peerId: 'node-online',
            name: 'Online',
            url: 'http://10.0.0.218:3443',
            token: 't1',
            insecureTls: false,
            createdAt: '2026-12-15T00:00:00.000Z',
            updatedAt: '2026-12-15T00:00:00.000Z',
          },
          {
            id: 'node-offline',
            peerId: 'node-offline',
            name: 'Offline',
            url: 'http://10.0.0.219:3443',
            token: 't2',
            insecureTls: false,
            createdAt: '2026-12-15T00:00:00.000Z',
            updatedAt: '2026-12-15T00:00:00.000Z',
          },
        ],
        getLastKnownStatus: (id) => (id === 'node-offline' ? 'offline' : 'online'),
      },
      readTextFile: async (p) => {
        if (p.endsWith('auth.json')) {
          return JSON.stringify({ tokens: { access_token: 'tok-codex', account_id: 'acct-1' } });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      execCommand: async (cmd, _args, opts) => {
        timeoutsByProvider.set(cmd, opts.timeoutMs);
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.7}]}]}}}', stderr: '' };
      },
      fetchJson: async (url, opts) => {
        if (url.includes('/api/quota')) {
          remoteCalls.push({ url, timeoutMs: opts?.timeoutMs, bypassProxy: opts?.bypassProxy });
          return { statusCode: 200, body: { items: [] } };
        }
        timeoutsByProvider.set('codex-http', opts?.timeoutMs ?? 0);
        return { statusCode: 200, body: { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } } } };
      },
    });
    t.after(() => svc.dispose());

    await svc.getQuota({ scope: 'all', refresh: true });
    assert.equal(timeoutsByProvider.get('agy'), 25_000);
    assert.equal(timeoutsByProvider.get('codex-http'), 15_000);
    assert.equal(remoteCalls.find((c) => c.url.includes('218'))?.timeoutMs, 28_000);
    assert.equal(remoteCalls.find((c) => c.url.includes('219'))?.timeoutMs, 2_000);
    assert.equal(remoteCalls.every((c) => c.bypassProxy === true), true);

    // Explicit collectorTimeoutMs overrides AGY default too
    let overriddenAgyTimeout = 0;
    const svcOverride = createQuotaService({
      disableDefaultAccountVault: true,
      collectorTimeoutMs: 6_500,
      isCommandInstalled: (cmds) => cmds.includes('agy'),
      execCommand: async (_cmd, _args, opts) => {
        overriddenAgyTimeout = opts.timeoutMs;
        return { stdout: '{"command":{"data":{"groups":[{"name":"G","buckets":[{"id":"5h","window":"5h","remaining_fraction":0.7}]}]}}}', stderr: '' };
      },
    });
    t.after(() => svcOverride.dispose());
    await svcOverride.getQuota({ scope: 'local', provider: 'agy', refresh: true });
    assert.equal(overriddenAgyTimeout, 6_500);
  });

  it('parses macOS scutil --proxy and Windows Internet Settings accurately and matches NO_PROXY/ExceptionsList/ProxyOverride', async () => {
    clearSystemProxyCacheForTests();
    const macParsed = parseMacScutilProxyOutput(`
<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : 127.0.0.1
    3 : intranet.corp
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
}
`);
    assert.equal(macParsed.httpProxy, 'http://127.0.0.1:7890/');
    assert.equal(macParsed.httpsProxy, 'http://127.0.0.1:7891/');
    assert.deepEqual(macParsed.noProxy, ['*.local', '169.254/16', '127.0.0.1', 'intranet.corp']);

    assert.equal(matchesNoProxy(new URL('https://printer.local/api'), macParsed.noProxy), true);
    assert.equal(matchesNoProxy(new URL('http://169.254.10.2/meta'), macParsed.noProxy), true);
    assert.equal(matchesNoProxy(new URL('https://sub.intranet.corp/v1'), macParsed.noProxy), true);
    assert.equal(matchesNoProxy(new URL('https://evil-intranet.corp/v1'), macParsed.noProxy), false);
    assert.equal(matchesNoProxy(new URL('https://chatgpt.com/backend-api/wham/usage'), macParsed.noProxy), false);

    const winSingle = parseWindowsInternetSettingsOutput(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7890
    ProxyOverride    REG_SZ    localhost;127.*;10.*;*.lan;<local>
`);
    assert.equal(winSingle.httpProxy, 'http://127.0.0.1:7890/');
    assert.equal(winSingle.httpsProxy, 'http://127.0.0.1:7890/');
    assert.equal(matchesNoProxy(new URL('http://win-workstation/api'), winSingle.noProxy), true);
    assert.equal(matchesNoProxy(new URL('http://10.0.0.218:3443/api'), winSingle.noProxy), true);
    assert.equal(matchesNoProxy(new URL('https://api.anthropic.com/api/oauth/usage'), winSingle.noProxy), false);

    const winSplit = parseWindowsInternetSettingsOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443
    ProxyOverride    REG_SZ    <local>
`);
    assert.equal(winSplit.httpProxy, 'http://127.0.0.1:8080/');
    assert.equal(winSplit.httpsProxy, 'http://127.0.0.1:8443/');

    const winDisabled = parseWindowsInternetSettingsOutput(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`);
    assert.deepEqual(winDisabled, {});

    // Precedence: loopback always direct, bypassProxy always direct, env beats system proxy, NO_PROXY respected
    const resolvedEnv = await resolveProxyUrlForTarget(new URL('https://chatgpt.com/usage'), {
      env: { HTTPS_PROXY: 'http://127.0.0.1:9001' },
      readSystemProxy: async () => ({ httpsProxy: 'http://127.0.0.1:9999' }),
    });
    assert.equal(resolvedEnv?.href, 'http://127.0.0.1:9001/');

    const resolvedBypass = await resolveProxyUrlForTarget(new URL('https://chatgpt.com/usage'), {
      bypassProxy: true,
      env: { HTTPS_PROXY: 'http://127.0.0.1:9001' },
    });
    assert.equal(resolvedBypass, null);

    const resolvedLoopback = await resolveProxyUrlForTarget(new URL('http://127.0.0.1:3001/api/quota'), {
      env: { HTTP_PROXY: 'http://127.0.0.1:9001', ALL_PROXY: 'http://127.0.0.1:9001' },
    });
    assert.equal(resolvedLoopback, null);

    const resolvedSys = await resolveProxyUrlForTarget(new URL('https://chatgpt.com/usage'), {
      env: {},
      readSystemProxy: async () => macParsed,
    });
    assert.equal(resolvedSys?.href, 'http://127.0.0.1:7891/');

    // Default test environment without readSystemProxy MUST NOT shell out to host OS.
    const resolvedDefaultTest = await resolveProxyUrlForTarget(new URL('https://chatgpt.com/usage'), { env: {} });
    assert.equal(resolvedDefaultTest, null);

    // Single-protocol HTTP_PROXY or non-HTTP(S) ALL_PROXY (socks5) MUST fall back to system proxy for HTTPS,
    // while NO_PROXY remains highest priority!
    const resolvedSingleProtoFallback = await resolveProxyUrlForTarget(new URL('https://chatgpt.com/usage'), {
      env: { HTTP_PROXY: 'http://127.0.0.1:8080' },
      readSystemProxy: async () => ({ httpsProxy: 'http://127.0.0.1:7891/' }),
    });
    assert.equal(resolvedSingleProtoFallback?.href, 'http://127.0.0.1:7891/');

    const resolvedSocksFallback = await resolveProxyUrlForTarget(new URL('https://chatgpt.com/usage'), {
      env: { ALL_PROXY: 'socks5://127.0.0.1:7891' },
      readSystemProxy: async () => ({ httpsProxy: 'http://127.0.0.1:7890/' }),
    });
    assert.equal(resolvedSocksFallback?.href, 'http://127.0.0.1:7890/');

    const resolvedSocksNoProxy = await resolveProxyUrlForTarget(new URL('https://chatgpt.com/usage'), {
      env: { ALL_PROXY: 'socks5://127.0.0.1:7891', NO_PROXY: 'chatgpt.com' },
      readSystemProxy: async () => ({ httpsProxy: 'http://127.0.0.1:7890/' }),
    });
    assert.equal(resolvedSocksNoProxy, null);
  });

  it('tunnels HTTPS via real loopback HTTP CONNECT proxy, enforces master timeout, redacts proxy credentials, retries transient disconnect once, and never retries 4xx', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-proxy-test-'));
    t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
    const cert = makeSelfSignedCert(tmpDir, 'codex-target.test');

    let targetMode: 'ok' | 'reset-once' | 'mid-body-drop-once' | 'html-200' | 'status-401' | 'stall' = 'ok';
    let targetHits = 0;
    const httpsTarget = https.createServer(cert, (req, res) => {
      targetHits += 1;
      if (targetMode === 'reset-once' && targetHits === 1) {
        req.socket.destroy();
        return;
      }
      if (targetMode === 'mid-body-drop-once' && targetHits === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
        res.write('{"partial":');
        req.socket.destroy();
        return;
      }
      if (targetMode === 'html-200') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body>not json</body></html>');
        return;
      }
      if (targetMode === 'status-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (targetMode === 'stall') {
        // Intentionally never respond to test master timeout timer.
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hit: targetHits, path: req.url }));
    });
    const targetPort = await listenServer(httpsTarget);
    t.after(() => closeServer(httpsTarget));

    let proxyMode: 'tunnel' | 'reject-407' | 'stall-connect' = 'tunnel';
    let proxyConnects = 0;
    let lastProxyAuth = '';
    const openProxySockets = new Set<net.Socket>();
    const trackSocket = (sock: net.Socket) => {
      openProxySockets.add(sock);
      sock.once('close', () => openProxySockets.delete(sock));
    };
    const proxyServer = http.createServer((_req, res) => {
      res.writeHead(405);
      res.end();
    });
    proxyServer.on('connect', (req, clientSocket, head) => {
      trackSocket(clientSocket as net.Socket);
      proxyConnects += 1;
      lastProxyAuth = String(req.headers['proxy-authorization'] ?? '');
      if (proxyMode === 'reject-407') {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }
      if (proxyMode === 'stall-connect') {
        return;
      }
      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      trackSocket(upstream);
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.on('close', () => upstream.destroy());
    });
    const proxyPort = await listenServer(proxyServer);
    t.after(async () => {
      for (const s of openProxySockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await closeServer(proxyServer);
    });

    const targetUrl = `https://codex-target.test:${targetPort}/backend-api/wham/usage`;
    const proxySecretPass = 'super-secret-proxy-pass-9876';
    const proxyUrlWithAuth = `http://proxyuser:${proxySecretPass}@127.0.0.1:${proxyPort}`;

    // 1. Successful HTTPS request through real HTTP CONNECT proxy (with Proxy-Authorization)
    const okRes = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: proxyUrlWithAuth },
      insecureTls: true,
      timeoutMs: 3_000,
      retryDelayMs: 10,
    });
    assert.equal(okRes.statusCode, 200, `okRes failed: ${okRes.error}`);
    assert.deepEqual(okRes.body, { ok: true, hit: 1, path: '/backend-api/wham/usage' });
    assert.equal(proxyConnects, 1);
    assert.ok(lastProxyAuth.startsWith('Basic '));

    // 2. Transient disconnect (ECONNRESET on attempt 1) -> retries ONCE and succeeds on attempt 2!
    targetHits = 0;
    proxyConnects = 0;
    targetMode = 'reset-once';
    const retryOk = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      insecureTls: true,
      timeoutMs: 3_000,
      retryDelayMs: 10,
    });
    assert.equal(retryOk.statusCode, 200);
    assert.equal(targetHits, 2);
    assert.equal(proxyConnects, 2);

    // 2b. Mid-body drop retries once and succeeds; complete non-JSON 200 body does NOT retry!
    targetHits = 0;
    proxyConnects = 0;
    targetMode = 'mid-body-drop-once';
    const midDropOk = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      insecureTls: true,
      timeoutMs: 3_000,
      retryDelayMs: 10,
    });
    assert.equal(midDropOk.statusCode, 200);
    assert.equal(targetHits, 2);

    targetHits = 0;
    proxyConnects = 0;
    targetMode = 'html-200';
    const html200 = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      insecureTls: true,
      timeoutMs: 3_000,
      retryDelayMs: 10,
    });
    assert.equal(html200.statusCode, 200);
    assert.equal(html200.body, null);
    assert.equal(targetHits, 1, 'Complete non-JSON 200 response must NOT be retried');

    // 3. HTTP 401 -> ZERO retries!
    targetHits = 0;
    proxyConnects = 0;
    targetMode = 'status-401';
    const authFail = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      insecureTls: true,
      timeoutMs: 3_000,
      retryDelayMs: 10,
    });
    assert.equal(authFail.statusCode, 401);
    assert.equal(targetHits, 1, '4xx must NEVER be retried');
    assert.equal(proxyConnects, 1);

    // 4. Proxy 407 -> ZERO retries and ZERO proxy credential leakage!
    proxyConnects = 0;
    proxyMode = 'reject-407';
    const proxy407 = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: proxyUrlWithAuth },
      insecureTls: true,
      timeoutMs: 3_000,
      retryDelayMs: 10,
    });
    assert.equal(proxy407.statusCode, 0);
    assert.equal(proxyConnects, 1, 'Proxy 407 must NOT be retried');
    assert.ok(proxy407.error?.includes('407'));
    assert.ok(!proxy407.error?.includes(proxySecretPass));
    assert.ok(!proxy407.error?.includes('proxyuser'));

    // 5. Master timeout covers stalled CONNECT handshake AND stalled HTTPS response after CONNECT!
    proxyMode = 'stall-connect';
    const connectTimeout = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      insecureTls: true,
      timeoutMs: 120,
      retryDelayMs: 10,
    });
    assert.equal(connectTimeout.statusCode, 0);
    assert.ok(connectTimeout.error?.includes('超时'));

    proxyMode = 'tunnel';
    targetMode = 'stall';
    const responseTimeout = await defaultFetchJson(targetUrl, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      insecureTls: true,
      timeoutMs: 120,
      retryDelayMs: 10,
    });
    assert.equal(responseTimeout.statusCode, 0);
    assert.ok(responseTimeout.error?.includes('超时'));

    // 6. System proxy fallback via readSystemProxy works end-to-end through CONNECT tunnel!
    targetHits = 0;
    proxyConnects = 0;
    targetMode = 'ok';
    const viaSysProxy = await defaultFetchJson(targetUrl, {
      env: {},
      readSystemProxy: async () => ({ httpsProxy: `http://127.0.0.1:${proxyPort}` }),
      insecureTls: true,
      timeoutMs: 3_000,
      retryDelayMs: 10,
    });
    assert.equal(viaSysProxy.statusCode, 200);
    assert.equal(proxyConnects, 1);

    // 7. Loopback direct target always bypasses proxy even when HTTPS_PROXY is configured!
    proxyConnects = 0;
    const directLoopback = await defaultFetchJson(`https://127.0.0.1:${targetPort}/direct`, {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` },
      insecureTls: true,
      timeoutMs: 3_000,
    });
    assert.equal(directLoopback.statusCode, 200);
    assert.equal(proxyConnects, 0);

    // 8. NO_PROXY matching target host bypasses proxy (proxy receives 0 CONNECT calls)!
    proxyConnects = 0;
    const noProxySkipped = await resolveProxyUrlForTarget(new URL(targetUrl), {
      env: { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: 'codex-target.test' },
    });
    assert.equal(noProxySkipped, null);
    assert.equal(proxyConnects, 0);

    // 9. createQuotaService({ readSystemProxy, getLocalPlatform }) forwards readSystemProxy + platform to Codex & Claude HTTP collectors!
    const receivedFetchOpts: Array<{ url: string; hasReadSysProxy: boolean; platform?: string }> = [];
    const proxiedService = createQuotaService({
      disableDefaultAccountVault: true,
      getLocalPlatform: () => 'win32',
      env: {
        FRIDAY_CODEX_USAGE_URL: `https://codex-target.test:${targetPort}/codex-usage`,
        FRIDAY_ANTHROPIC_OAUTH_USAGE_URL: `https://codex-target.test:${targetPort}/claude-usage`,
      },
      readSystemProxy: async () => ({ httpsProxy: `http://127.0.0.1:${proxyPort}` }),
      isCommandInstalled: (cmds) => cmds.includes('codex') || cmds.includes('claude'),
      readTextFile: async (filePath) => {
        if (filePath.endsWith('auth.json')) {
          return JSON.stringify({ tokens: { access_token: 'tok-c', account_id: 'acct-c' } });
        }
        if (filePath.endsWith('.credentials.json')) {
          return JSON.stringify({ claudeAiOauth: { accessToken: 'tok-cl' } });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      fetchJson: async (url, opts) => {
        receivedFetchOpts.push({
          url,
          hasReadSysProxy: typeof opts?.readSystemProxy === 'function',
          platform: opts?.platform,
        });
        const real = await defaultFetchJson(url, { ...opts, insecureTls: true, timeoutMs: 3_000 });
        assert.equal(real.statusCode, 200);
        if (url.includes('/codex-usage')) {
          return { statusCode: 200, body: { rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } } } };
        }
        return { statusCode: 200, body: { five_hour: { utilization: 30, resets_at: '2026-12-15T12:00:00Z' } } };
      },
    });
    t.after(() => proxiedService.dispose());

    proxyConnects = 0;
    const svcRes = await proxiedService.getQuota({ scope: 'local', refresh: true });
    assert.equal(svcRes.items.find((i) => i.provider === 'codex')?.status, 'ok');
    assert.equal(svcRes.items.find((i) => i.provider === 'claude')?.status, 'ok');
    assert.equal(receivedFetchOpts.length, 2);
    assert.equal(receivedFetchOpts.every((item) => item.hasReadSysProxy && item.platform === 'win32'), true);
    assert.equal(proxyConnects, 2, 'Both Codex and Claude HTTP collectors must route through injected readSystemProxy');
  });

  it('distinguishes timeout, disconnect, and HTTP status in sanitized collector errorMessage', async () => {
    const secretTok = 'sk-codex-secret-token-999999';
    const timeoutSnap = await collectCodexQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      isCommandInstalled: () => true,
      activeTarget: {
        provider: 'codex',
        mode: 'official',
        revision: 1,
        accessToken: secretTok,
        workspaceId: 'ws-1',
      },
      fetchJson: async () => ({ statusCode: 0, body: null, error: `请求超时 (15000ms) for ${secretTok}` }),
    });
    assert.equal(timeoutSnap.status, 'error');
    assert.ok(timeoutSnap.errorMessage?.includes('超时'));
    assert.ok(!timeoutSnap.errorMessage?.includes(secretTok));

    const resetSnap = await collectClaudeQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      isCommandInstalled: () => true,
      activeTarget: {
        provider: 'claude',
        mode: 'official',
        revision: 1,
        accessToken: secretTok,
      },
      fetchJson: async () => ({ statusCode: 0, body: null, error: '网络连接中断 (ECONNRESET)' }),
    });
    assert.equal(resetSnap.status, 'error');
    assert.ok(resetSnap.errorMessage?.includes('ECONNRESET'));

    const http502Snap = await collectClaudeQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      isCommandInstalled: () => true,
      activeTarget: {
        provider: 'claude',
        mode: 'official',
        revision: 1,
        accessToken: secretTok,
      },
      fetchJson: async () => ({ statusCode: 502, body: null }),
    });
    assert.equal(http502Snap.status, 'error');
    assert.ok(http502Snap.errorMessage?.includes('HTTP 502'));

    // Codex used_percent === 0 ignores placeholder reset_at while non-zero preserves reset_at.
    const codexZeroUsed = await collectCodexQuota({
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      isCommandInstalled: () => true,
      activeTarget: {
        provider: 'codex',
        mode: 'official',
        revision: 1,
        accessToken: secretTok,
        workspaceId: 'ws-1',
      },
      fetchJson: async () => ({
        statusCode: 200,
        body: {
          plan_type: 'pro',
          rate_limit: {
            primary_window: { used_percent: 0, limit_window_seconds: 18000, reset_at: 1797157410 },
            secondary_window: { used_percent: 15, limit_window_seconds: 604800, reset_at: 1797157410 },
          },
        },
      }),
    });
    assert.equal(codexZeroUsed.status, 'ok');
    assert.equal(codexZeroUsed.groups[0]?.windows[0]?.remainingPercent, 100);
    assert.equal(codexZeroUsed.groups[0]?.windows[0]?.resetAt, null);
    assert.equal(codexZeroUsed.groups[0]?.windows[1]?.remainingPercent, 85);
    assert.ok(codexZeroUsed.groups[0]?.windows[1]?.resetAt !== null);
  });
});

describe('Quota v3.5.8 error cache exclusion and single-provider cache sync', () => {
  it('never caches responses containing an installed enabled error provider, and syncs/invalidates local:* on single-provider refresh', async (t) => {
    let clockMs = Date.parse('2026-12-15T05:00:00.000Z');
    let agyState: 'error' | 'ok-80' | 'ok-55' = 'error';
    let agyRuns = 0;
    let codexRuns = 0;

    const service = createQuotaService({
      disableDefaultAccountVault: true,
      cacheTtlMs: 3 * 60 * 1000,
      now: () => new Date(clockMs),
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-self' },
      isCommandInstalled: (cmds) => cmds.includes('agy') || cmds.includes('codex'),
      execCommand: async () => {
        agyRuns += 1;
        if (agyState === 'error') {
          throw Object.assign(new Error('timeout'), { killed: true });
        }
        const frac = agyState === 'ok-80' ? 0.8 : 0.55;
        return {
          stdout: JSON.stringify({
            command: { data: { groups: [{ name: 'Gemini', buckets: [{ id: '5h', window: '5h', remaining_fraction: frac }] }] } },
          }),
          stderr: '',
        };
      },
      readTextFile: async (p) => {
        if (p.endsWith('auth.json')) {
          return JSON.stringify({ tokens: { access_token: 'tok-ok', account_id: 'acct-ok' } });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      fetchJson: async () => {
        codexRuns += 1;
        return {
          statusCode: 200,
          body: { rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18000 } } },
        };
      },
    });
    t.after(() => service.dispose());

    // 1. Full query with AGY error -> MUST NOT enter 3-min cache!
    const r1 = await service.getQuota({ scope: 'local' });
    assert.equal(r1.cached, false);
    assert.equal(r1.items.find((i) => i.provider === 'agy')?.status, 'error');
    assert.equal(agyRuns, 1);
    assert.equal(codexRuns, 1);

    // 2. Immediate next non-refresh call MUST re-run (not served from cache); now AGY recovers to 80% -> enters cache!
    agyState = 'ok-80';
    clockMs += 5_000;
    const r2 = await service.getQuota({ scope: 'local' });
    assert.equal(r2.cached, false);
    assert.equal(r2.items.find((i) => i.provider === 'agy')?.lowestRemainingPercent, 80);
    assert.equal(agyRuns, 2);
    assert.equal(codexRuns, 2);

    // 3. Subsequent non-refresh call hits cache!
    const r3 = await service.getQuota({ scope: 'local' });
    assert.equal(r3.cached, true);
    assert.equal(agyRuns, 2);
    assert.equal(codexRuns, 2);

    // 4. Single-provider refresh on AGY (80% -> 55%) updates ONLY AGY and syncs into cached local:*!
    agyState = 'ok-55';
    clockMs += 5_000;
    const singleOk = await service.getQuota({ scope: 'local', provider: 'agy', refresh: true });
    assert.equal(singleOk.items.length, 1);
    assert.equal(singleOk.items[0]?.lowestRemainingPercent, 55);
    assert.equal(agyRuns, 3);
    assert.equal(codexRuns, 2, 'Single-provider refresh must NOT re-run Codex');

    const r4 = await service.getQuota({ scope: 'local' });
    assert.equal(r4.cached, true);
    assert.equal(r4.items.find((i) => i.provider === 'agy')?.lowestRemainingPercent, 55);
    assert.equal(r4.lowestRemainingPercent, 55);
    assert.equal(agyRuns, 3);
    assert.equal(codexRuns, 2);

    // 5. Single-provider refresh on AGY returning error invalidates local:* cache!
    agyState = 'error';
    clockMs += 5_000;
    const singleErr = await service.getQuota({ scope: 'local', provider: 'agy', refresh: true });
    assert.equal(singleErr.items[0]?.status, 'error');
    assert.equal(agyRuns, 4);

    // Next non-refresh local:* MUST miss cache and re-collect fresh!
    agyState = 'ok-80';
    const r5 = await service.getQuota({ scope: 'local' });
    assert.equal(r5.cached, false);
    assert.equal(r5.items.find((i) => i.provider === 'agy')?.lowestRemainingPercent, 80);
    assert.equal(agyRuns, 5);
    assert.equal(codexRuns, 3);
  });
});
