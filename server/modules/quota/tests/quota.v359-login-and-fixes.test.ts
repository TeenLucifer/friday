import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it, type TestContext } from 'node:test';

import express from 'express';

import {
  QUOTA_TARGET_NODE_HEADER,
  type ProviderQuotaSnapshot,
  type QuotaOfficialLoginFlowSnapshot,
  type QuotaPoolProviderId,
} from '@shared/quota-contract.js';
import type { AuthenticatedRequest } from '@/modules/auth/index.js';
import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import {
  createDarwinSecurityRing,
  darwinSecurityRing,
  shouldUseDarwinSecurityCli,
  type RingFactory,
  type SecurityCommandResult,
  type SecurityCommandRunner,
} from '@/modules/quota/accounts/keyring.js';
import {
  AGY_GATEWAY_ENABLED_LOGIN_MESSAGE,
  AGY_MULTI_PLAN_LOGIN_MESSAGE,
  extractAllowlistedAuthUrl,
  extractDeviceUserCode,
  validateOfficialAuthUrl,
  type OfficialLoginProcessHandle,
  type OfficialLoginRunner,
  type OfficialLoginSpawnRequest,
} from '@/modules/quota/accounts/official-login.js';
import { createQuotaRouter } from '@/modules/quota/quota.routes.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';

const GO_KEYRING_PREFIX = 'go-keyring-base64:';

function encodeGoKeyring(payload: unknown): string {
  return GO_KEYRING_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function createMemoryRing() {
  const map = new Map<string, string>();
  let failOnSlot: string | null = null;
  let failAnyWrite = false;
  let throwUnavailableOnServicePrefix: string | null = null;

  const ring: RingFactory = (service, account) => {
    const id = `${service}:${account}`;
    return {
      read: () => {
        if (throwUnavailableOnServicePrefix && service.startsWith(throwUnavailableOnServicePrefix)) {
          throw new Error('locked');
        }
        return map.get(id) ?? null;
      },
      replace(before, after) {
        if (throwUnavailableOnServicePrefix && service.startsWith(throwUnavailableOnServicePrefix)) {
          throw new Error('locked');
        }
        if (after !== null && ((failOnSlot && id === failOnSlot) || (failAnyWrite && !service.startsWith('FRIDAY')))) {
          failOnSlot = null;
          failAnyWrite = false;
          throw new Error('synthetic write failure');
        }
        if ((map.get(id) ?? null) !== before) {
          throw new Error('ACCOUNT_CHANGED');
        }
        if (after === null) map.delete(id);
        else map.set(id, after);
      },
    };
  };

  return {
    map,
    ring,
    failNextWriteOn(slotId: string) {
      failOnSlot = slotId;
    },
    failNextWrite() {
      failAnyWrite = true;
    },
    setUnavailablePrefix(prefix: string | null) {
      throwUnavailableOnServicePrefix = prefix;
    },
  };
}

function createMockProcessHandle() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  const stdin = new PassThrough();
  stdin.on('data', (chunk) => {
    stdinChunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
  });

  const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
  const errorListeners: Array<(error: Error) => void> = [];
  let killed = false;
  let exited = false;

  const handle: OfficialLoginProcessHandle = {
    pid: 424242,
    stdout,
    stderr,
    stdin,
    onExit: (listener) => {
      exitListeners.push(listener);
    },
    onError: (listener) => {
      errorListeners.push(listener);
    },
    killTree: () => {
      killed = true;
      if (!exited) {
        exited = true;
        for (const l of exitListeners.splice(0)) l(null, 'SIGTERM');
      }
    },
  };

  return {
    handle,
    stdout,
    stderr,
    stdin,
    stdinChunks,
    wasKilled: () => killed,
    emitExit: (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (exited) return;
      exited = true;
      for (const l of exitListeners.splice(0)) l(code, signal);
    },
    emitError: (err: Error) => {
      for (const l of errorListeners.splice(0)) l(err);
    },
  };
}

async function startTestApp(
  t: TestContext,
  router: express.Router,
  options?: { isNodeAuth?: boolean },
): Promise<{ baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (options?.isNodeAuth) {
      (req as AuthenticatedRequest).isNodeAuth = true;
    }
    next();
  });
  app.use('/api/quota', router);

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function httpJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: unknown } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: {
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const text = await res.text();
  const headers: http.IncomingHttpHeaders = {};
  res.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  return {
    status: res.status,
    headers,
    body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

describe('v3.5.9 Hotfix 1: AGY dual-slot (slottedTokenStorage) atomic switching', () => {
  it('switches bidirectionally between antigravity-unified, antigravity legacy, and API with marker hygiene', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-dualslot-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    const configDir = path.join(geminiDir, 'config');
    const configFile = path.join(configDir, 'config.json');
    const markerFile = path.join(geminiDir, 'antigravity-unified-session');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ model: 'gemini-2.5-pro', keep: 'yes' }, null, 2), { mode: 0o600 });

    const mem = createMemoryRing();
    const unifiedToken = `tok-unified-${randomUUID()}`;
    const legacyToken = `tok-legacy-${randomUUID()}`;
    const apiKey = `sk-agy-${randomUUID()}`;

    // 1. Seed unified account (with marker) and capture into vault.
    mem.map.set(
      'gemini:antigravity-unified',
      encodeGoKeyring({
        id_token_email: 'unified@example.test',
        project_id: 'proj-unified',
        auth_method: 'oauth',
        token: { access_token: unifiedToken, refresh_token: `ref-u-${randomUUID()}` },
      }),
    );
    fs.writeFileSync(markerFile, '1\n', { mode: 0o600 });

    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env: {} }, mem.ring);
    const unifiedCap = await vault.captureCurrentLogin({ provider: 'agy', label: 'AGY Unified' });

    // 2. Replace native state with legacy account (no marker) and capture into vault.
    mem.map.delete('gemini:antigravity-unified');
    fs.unlinkSync(markerFile);
    mem.map.set(
      'gemini:antigravity',
      encodeGoKeyring({
        email: 'legacy@example.test',
        project_id: 'proj-legacy',
        access_token: legacyToken,
      }),
    );
    const legacyCap = await vault.captureCurrentLogin({ provider: 'agy', label: 'AGY Legacy' });

    // 3. Add an API account.
    const apiCap = await vault.createApiAccount({
      provider: 'agy',
      label: 'AGY Gateway',
      baseUrl: 'https://gateway.example.test/v1',
      apiKey,
      model: 'deepseek-r1',
    });

    // Switch legacy -> unified.
    await vault.activateAccount({ provider: 'agy', accountId: unifiedCap.account.id });
    assert.ok(mem.map.has('gemini:antigravity-unified'), 'unified keychain slot must be written');
    assert.ok(!mem.map.has('gemini:antigravity'), 'legacy keychain slot must be cleared');
    assert.ok(fs.existsSync(markerFile), 'antigravity-unified-session marker must exist');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(markerFile).mode & 0o777, 0o600);
    }
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accessToken, unifiedToken);

    // Switch unified -> legacy.
    await vault.activateAccount({ provider: 'agy', accountId: legacyCap.account.id });
    assert.ok(mem.map.has('gemini:antigravity'), 'legacy keychain slot must be written');
    assert.ok(!mem.map.has('gemini:antigravity-unified'), 'unified keychain slot must be cleared');
    assert.ok(!fs.existsSync(markerFile), 'antigravity-unified-session marker must be removed');
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accessToken, legacyToken);

    // Switch legacy -> API -> unified -> API -> legacy.
    await vault.activateAccount({ provider: 'agy', accountId: apiCap.account.id });
    assert.ok(!mem.map.has('gemini:antigravity') && !mem.map.has('gemini:antigravity-unified'));
    assert.ok(!fs.existsSync(markerFile));
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).apiKey, apiKey);

    await vault.activateAccount({ provider: 'agy', accountId: unifiedCap.account.id });
    assert.ok(mem.map.has('gemini:antigravity-unified') && !mem.map.has('gemini:antigravity'));
    assert.ok(fs.existsSync(markerFile));
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).keep, 'yes');
  });

  it('deterministically reads antigravity-unified when marker exists alongside leftover legacy entry, and refuses dual entries without marker', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-marker-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    fs.mkdirSync(path.join(geminiDir, 'config'), { recursive: true });
    const markerFile = path.join(geminiDir, 'antigravity-unified-session');

    const mem = createMemoryRing();
    const unifiedToken = `tok-u-${randomUUID()}`;
    const staleLegacyToken = `tok-stale-${randomUUID()}`;
    mem.map.set(
      'gemini:antigravity-unified',
      encodeGoKeyring({
        id_token_email: 'u@example.test',
        project_id: 'p-u',
        token: { access_token: unifiedToken },
      }),
    );
    mem.map.set(
      'gemini:antigravity',
      encodeGoKeyring({
        email: 'stale@example.test',
        project_id: 'p-stale',
        access_token: staleLegacyToken,
      }),
    );

    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env: {} }, mem.ring);

    // Without marker: dual entries MUST fail with QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE (EXTERNAL_CONFIG).
    await assert.rejects(
      vault.resolveActiveCollectorTarget('agy'),
      { code: 'QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE' },
    );

    // With marker: MUST deterministically read antigravity-unified and ignore leftover legacy.
    fs.writeFileSync(markerFile, '1\n', { mode: 0o600 });
    const target = await vault.resolveActiveCollectorTarget('agy');
    assert.equal(target.mode, 'official');
    assert.equal(target.accessToken, unifiedToken);
  });

  it('rolls back keychain slots, marker file, and config completely when a cross-slot switch fails mid-flight', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-rollback-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    const configFile = path.join(geminiDir, 'config', 'config.json');
    const markerFile = path.join(geminiDir, 'antigravity-unified-session');
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(configFile, JSON.stringify({ model: 'before-model' }), { mode: 0o600 });

    const mem = createMemoryRing();
    const unifiedRaw = encodeGoKeyring({
      id_token_email: 'u@example.test',
      project_id: 'proj-u',
      token: { access_token: `tok-u-${randomUUID()}` },
    });
    const legacyRaw = encodeGoKeyring({
      email: 'l@example.test',
      project_id: 'proj-l',
      access_token: `tok-l-${randomUUID()}`,
    });

    mem.map.set('gemini:antigravity-unified', unifiedRaw);
    fs.writeFileSync(markerFile, 'marker-original\n', { mode: 0o600 });
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env: {} }, mem.ring);
    const uAcc = await vault.captureCurrentLogin({ provider: 'agy', label: 'Unified' });

    mem.map.delete('gemini:antigravity-unified');
    fs.unlinkSync(markerFile);
    mem.map.set('gemini:antigravity', legacyRaw);
    const lAcc = await vault.captureCurrentLogin({ provider: 'agy', label: 'Legacy' });

    // 1. Fail while switching legacy -> unified on writing unified slot.
    const revBefore1 = (await vault.getProviderPoolState('agy')).revision;
    mem.failNextWriteOn('gemini:antigravity-unified');
    await assert.rejects(vault.activateAccount({ provider: 'agy', accountId: uAcc.account.id }));
    assert.equal(mem.map.get('gemini:antigravity'), legacyRaw);
    assert.ok(!mem.map.has('gemini:antigravity-unified'));
    assert.ok(!fs.existsSync(markerFile));
    assert.equal((await vault.getProviderPoolState('agy')).revision, revBefore1);

    // Succeed switching legacy -> unified.
    await vault.activateAccount({ provider: 'agy', accountId: uAcc.account.id });
    assert.ok(fs.existsSync(markerFile));
    const markerBefore2 = fs.readFileSync(markerFile, 'utf8');
    const revBefore2 = (await vault.getProviderPoolState('agy')).revision;

    // 2. Fail while switching unified -> legacy on writing legacy slot.
    mem.failNextWriteOn('gemini:antigravity');
    await assert.rejects(vault.activateAccount({ provider: 'agy', accountId: lAcc.account.id }));
    assert.equal(mem.map.get('gemini:antigravity-unified'), unifiedRaw);
    assert.ok(!mem.map.has('gemini:antigravity'));
    assert.equal(fs.readFileSync(markerFile, 'utf8'), markerBefore2);
    assert.equal((await vault.getProviderPoolState('agy')).revision, revBefore2);
  });

  it('syncs same-account AGY slot upgrade (legacy -> unified) in prepareQuotaCollection without duplicating accounts', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-upgrade-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    fs.mkdirSync(path.join(geminiDir, 'config'), { recursive: true });
    const markerFile = path.join(geminiDir, 'antigravity-unified-session');

    const mem = createMemoryRing();
    const oldToken = `tok-old-${randomUUID()}`;
    const upgradedToken = `tok-upgraded-${randomUUID()}`;
    mem.map.set(
      'gemini:antigravity',
      encodeGoKeyring({
        email: 'same@example.test',
        project_id: 'proj-1',
        access_token: oldToken,
      }),
    );

    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env: {} }, mem.ring);
    const first = await vault.prepareQuotaCollection!('agy');
    assert.equal(first.autoRecorded, true);
    assert.equal(first.pool.accounts.length, 1);
    const accId = first.pool.accounts[0]!.id;

    // Simulate AGY CLI upgrading the SAME account to antigravity-unified + marker.
    mem.map.delete('gemini:antigravity');
    mem.map.set(
      'gemini:antigravity-unified',
      JSON.stringify({
        id_token_email: 'same@example.test',
        project_id: 'proj-1',
        token: { access_token: upgradedToken },
      }),
    );
    fs.writeFileSync(markerFile, '1\n', { mode: 0o600 });

    const synced = await vault.prepareQuotaCollection!('agy');
    assert.equal(synced.autoRecorded, false);
    assert.equal(synced.pool.accounts.length, 1);
    assert.equal(synced.pool.activeAccountId, accId);

    // Switch away to API and back: account must restore into `antigravity-unified` (raw JSON, encoded: false) + marker!
    await vault.createApiAccount({
      provider: 'agy',
      label: 'Temp API',
      baseUrl: 'https://api.example.test/v1',
      apiKey: `sk-${randomUUID()}`,
      model: 'gpt-x',
      activate: true,
    });
    assert.ok(!mem.map.has('gemini:antigravity-unified') && !fs.existsSync(markerFile));

    await vault.activateAccount({ provider: 'agy', accountId: accId });
    assert.ok(mem.map.has('gemini:antigravity-unified'));
    assert.ok(!mem.map.has('gemini:antigravity'));
    assert.ok(fs.existsSync(markerFile));
    assert.equal(mem.map.get('gemini:antigravity-unified')?.startsWith(GO_KEYRING_PREFIX), false);
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accessToken, upgradedToken);
  });
});

describe('v3.5.9 One-Click Official Login Flow (URL allowlist, local/remote, Claude isolation, guards)', () => {
  it('enforces strict HTTPS URL allowlists, strips ANSI codes, and extracts Codex device codes', () => {
    assert.equal(
      validateOfficialAuthUrl('agy', '\u001b[36mhttps://accounts.google.com/o/oauth2/v2/auth?client_id=1&state=s1\u001b[0m'),
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=1&state=s1',
    );
    assert.equal(validateOfficialAuthUrl('agy', 'https://accounts.google.com/other'), null);
    assert.equal(validateOfficialAuthUrl('agy', 'http://accounts.google.com/o/oauth2/v2/auth'), null);
    assert.equal(validateOfficialAuthUrl('agy', 'https://user:pass@accounts.google.com/o/oauth2/v2/auth'), null);
    assert.equal(validateOfficialAuthUrl('agy', 'https://evil.example/o/oauth2/v2/auth'), null);

    assert.equal(
      validateOfficialAuthUrl('codex', 'https://auth.openai.com/codex/device?foo=1'),
      'https://auth.openai.com/codex/device?foo=1',
    );
    assert.equal(validateOfficialAuthUrl('codex', 'https://evil.openai.com/device'), null);

    assert.equal(validateOfficialAuthUrl('claude', 'https://claude.ai/oauth/authorize?state=abc'), 'https://claude.ai/oauth/authorize?state=abc');
    assert.equal(validateOfficialAuthUrl('claude', 'https://console.anthropic.com/oauth/authorize'), 'https://console.anthropic.com/oauth/authorize');
    assert.equal(validateOfficialAuthUrl('claude', 'https://platform.claude.com/oauth/authorize'), 'https://platform.claude.com/oauth/authorize');
    assert.equal(validateOfficialAuthUrl('claude', 'https://evil-claude.ai/oauth/authorize'), null);

    const mixedOutput = 'Ignore https://evil.example/phish and visit \u001b[4mhttps://auth.openai.com/codex/device\u001b[0m\nEnter this one-time code: WXYZ-12345\n';
    assert.equal(extractAllowlistedAuthUrl('codex', mixedOutput), 'https://auth.openai.com/codex/device');
    assert.equal(extractDeviceUserCode(mixedOutput), 'WXYZ-12345');
  });

  it('runs local browser login for AGY & Codex with browser suppression, proxy env, pre-login backup, and auto-record', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-login-local-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });

    const mem = createMemoryRing();
    const priorToken = `codex-prior-${randomUUID()}`;
    const configPath = path.join(codexDir, 'config.toml');
    const config = 'model = "local-choice"\nmodel_reasoning_effort = "high"\n[mcp_servers.test]\ncommand = "test"\n';
    fs.writeFileSync(configPath, config, { mode: 0o600 });
    const newToken = `codex-new-${randomUUID()}`;
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-prior', access_token: priorToken } }),
      { mode: 0o600 },
    );

    const env: NodeJS.ProcessEnv = {
      CODEX_HOME: codexDir,
      OPENAI_API_KEY: 'sk-should-be-stripped',
      SSH_CONNECTION: '1.2.3.4 1234 5.6.7.8 22',
      SSH_TTY: '/dev/pts/0',
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      PATH: '/usr/bin:/bin',
    };

    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env }, mem.ring);
    const spawned: OfficialLoginSpawnRequest[] = [];
    let activeMock = createMockProcessHandle();

    const spawnLoginProcess: OfficialLoginRunner = (req) => {
      spawned.push(req);
      activeMock = createMockProcessHandle();
      setTimeout(() => {
        if (req.provider === 'codex') {
          activeMock.stdout.write('Open https://auth.openai.com/oauth/authorize?state=codex1\n');
        } else {
          activeMock.stdout.write('Visit https://accounts.google.com/o/oauth2/v2/auth?state=agy1\n');
        }
      }, 10);
      return activeMock.handle;
    };

    const fakeSnapshot = (provider: QuotaPoolProviderId): ProviderQuotaSnapshot => ({
      provider,
      displayName: provider === 'codex' ? 'Codex' : 'AGY',
      nodeId: 'node-local-1',
      nodeName: 'Local Mac',
      platform: 'darwin',
      installed: true,
      enabled: true,
      supportsAccountPool: true,
      status: 'ok',
      source: `${provider}-test`,
      groups: [],
      balances: [],
      lowestRemainingPercent: 85,
      fetchedAt: new Date().toISOString(),
    });

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'darwin',
      nodesService: {
        listStoredRemoteNodes: () => [],
        getSelfId: () => 'node-local-1',
      },
      isCommandInstalled: () => true,
      readSystemProxy: async () => ({ httpsProxy: 'http://127.0.0.1:7890', noProxy: ['localhost'] }),
      collectLocalSnapshots: async () => {
        const pool = await vault.getProviderPoolState('codex');
        return [{
          ...fakeSnapshot('codex'),
          accountPool: {
            ...pool,
            sessions: {
              liveTotal: 0, staleCount: 0, idleReopenableCount: 0, busyCount: 0,
              draftCount: 0, nonResumableCount: 0, pendingSwitchBanner: false, sessions: [],
            },
          },
        }];
      },
      officialLogin: {
        spawnLoginProcess,
        startupCaptureTimeoutMs: 2000,
      },
    });
    t.after(() => service.dispose());

    const router = createQuotaRouter(service);
    const { baseUrl } = await startTestApp(t, router);

    // Verify target-node mismatch guard applies to /login/start.
    const badNode = await httpJson(`${baseUrl}/api/quota/login/start`, {
      method: 'POST',
      headers: { [QUOTA_TARGET_NODE_HEADER]: 'node-wrong' },
      body: { provider: 'codex' },
    });
    assert.equal(badNode.status, 409);
    assert.equal((badNode.body.error as { code: string }).code, 'NODE_TARGET_MISMATCH');

    // Start local Codex browser login.
    const startRes = await httpJson(`${baseUrl}/api/quota/login/start`, {
      method: 'POST',
      headers: { [QUOTA_TARGET_NODE_HEADER]: 'node-local-1' },
      body: { provider: 'codex' },
    });
    assert.equal(startRes.status, 201);
    assert.equal(startRes.headers['cache-control'], 'no-store');
    const started = startRes.body as unknown as QuotaOfficialLoginFlowSnapshot;
    assert.equal(started.mode, 'browser');
    assert.equal(started.state, 'pending');
    assert.equal(started.supportsPaste, false);
    assert.equal(started.authUrl, 'https://auth.openai.com/oauth/authorize?state=codex1');

    // Verify subprocess env hygiene & browser suppression shims.
    assert.equal(spawned.length, 1);
    const req = spawned[0]!;
    const firstLoginHome = req.env.CODEX_HOME!;
    assert.ok(firstLoginHome && firstLoginHome !== codexDir);
    assert.equal(path.dirname(firstLoginHome), path.join(dataDir, 'tmp-auth'));
    assert.match(path.basename(firstLoginHome), /^codex-/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dataDir, 'tmp-auth')).mode & 0o077, 0);
      assert.equal(fs.statSync(firstLoginHome).mode & 0o077, 0);
    }
    assert.equal(fs.existsSync(path.join(firstLoginHome, 'auth.json')), false);
    assert.equal(env.CODEX_HOME, codexDir);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, priorToken);
    assert.equal(req.command, 'codex');
    assert.deepEqual(req.args, ['login']);
    assert.equal(req.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    assert.equal(req.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(req.env.NO_PROXY, 'localhost');
    assert.equal(req.env.OPENAI_API_KEY, undefined);
    assert.equal(req.env.SSH_CONNECTION, undefined);
    assert.equal(req.env.SSH_TTY, undefined);
    assert.equal(req.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
    const shimDir = req.env.PATH!.split(':')[0]!;
    assert.ok(fs.existsSync(path.join(shimDir, 'open')));
    assert.ok(fs.existsSync(path.join(shimDir, 'xdg-open')));
    assert.ok(req.env.BROWSER && fs.existsSync(req.env.BROWSER));

    // Concurrent login for same provider MUST return 409 QUOTA_LOGIN_IN_PROGRESS.
    const dupRes = await httpJson(`${baseUrl}/api/quota/login/start`, {
      method: 'POST',
      body: { provider: 'codex' },
    });
    assert.equal(dupRes.status, 409);
    assert.equal((dupRes.body.error as { code: string }).code, 'QUOTA_LOGIN_IN_PROGRESS');

    // Simulate Codex CLI writing new official auth.json into isolated CODEX_HOME and exiting 0.
    fs.writeFileSync(
      path.join(firstLoginHome, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-new', access_token: newToken } }),
      { mode: 0o600 },
    );
    activeMock.emitExit(0);
    await new Promise((r) => setTimeout(r, 80));

    const pollRes = await httpJson(`${baseUrl}/api/quota/login/${started.flowId}?provider=codex`);
    assert.equal(pollRes.status, 200);
    assert.equal(pollRes.headers['cache-control'], 'no-store');
    const done = pollRes.body as unknown as QuotaOfficialLoginFlowSnapshot;
    assert.equal(done.state, 'completed');
    assert.ok(done.account, 'completed flow must return imported account');
    assert.equal(done.account?.isActive, false, 'adding a second Codex official account must preserve active login');
    assert.ok(done.snapshot, 'completed flow must return refreshed snapshot');
    assert.equal(fs.existsSync(shimDir), false, 'shim temp dir must be cleaned up');

    // Prior account MUST remain active while the new account is saved as standby in the encrypted vault!
    const pool = await vault.getProviderPoolState('codex');
    assert.equal(pool.accounts.length, 2);
    assert.equal(fs.existsSync(firstLoginHome), false);
    assert.match(fs.readFileSync(configPath, 'utf8'), /mcp_servers\.test/);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, priorToken);

    // Explicitly activating the newly saved standby switches credentials cleanly, and switching back restores config.
    await vault.activateAccount({ provider: 'codex', accountId: done.account!.id });
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, newToken);
    const priorId = pool.accounts.find((a) => a.id !== done.account!.id)!.id;
    await vault.activateAccount({ provider: 'codex', accountId: priorId });
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, priorToken);
    assert.equal(fs.readFileSync(configPath, 'utf8'), config);

    // Reauthorize the currently active identity in place without losing its model, effort, or MCP settings.
    const next = await service.startOfficialLogin({ provider: 'codex' });
    const nextHome = spawned.at(-1)!.env.CODEX_HOME!;
    assert.notEqual(nextHome, firstLoginHome);
    assert.equal(fs.existsSync(path.join(nextHome, 'auth.json')), false);
    const renewedToken = randomUUID();
    fs.writeFileSync(
      path.join(nextHome, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-prior', access_token: renewedToken } }),
      { mode: 0o600 },
    );
    activeMock.emitExit(0);
    await new Promise((r) => setTimeout(r, 80));
    const nextDone = service.getOfficialLoginFlow(next.flowId, 'codex');
    assert.equal(nextDone.state, 'completed');
    assert.equal(nextDone.account?.isActive, true);
    assert.equal(fs.existsSync(nextHome), false);
    assert.equal((await vault.getProviderPoolState('codex')).accounts.length, 2);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, renewedToken);
    assert.equal(fs.readFileSync(configPath, 'utf8'), config);

    // A successful CLI exit with no new login must never fall back to the live account.
    const noAuth = await service.startOfficialLogin({ provider: 'codex' });
    const emptyDir = spawned.at(-1)!.env.CODEX_HOME!;
    activeMock.emitExit(0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(service.getOfficialLoginFlow(noAuth.flowId, 'codex').state, 'failed');
    assert.equal(fs.existsSync(emptyDir), false);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, renewedToken);

    // An explicit account switch while the browser is open takes precedence.
    const racing = await service.startOfficialLogin({ provider: 'codex' });
    const racingDir = spawned.at(-1)!.env.CODEX_HOME!;
    await vault.activateAccount({ provider: 'codex', accountId: done.account!.id });
    fs.writeFileSync(
      path.join(racingDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-late', access_token: randomUUID() } }),
      { mode: 0o600 },
    );
    activeMock.emitExit(0);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(service.getOfficialLoginFlow(racing.flowId, 'codex').state, 'failed');
    assert.equal(fs.existsSync(racingDir), false);
    assert.equal((await vault.getProviderPoolState('codex')).accounts.length, 2);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, newToken);
  });

  it('isolates Claude login in temporary CLAUDE_CONFIG_DIR preserving live DeepSeek API config, then imports & cleans up', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-login-claude-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const liveClaudeDir = path.join(homeDir, '.claude');
    fs.mkdirSync(liveClaudeDir, { recursive: true });
    const liveSettingsPath = path.join(liveClaudeDir, 'settings.json');
    const deepseekKey = `sk-deepseek-${randomUUID()}`;
    const originalSettings = JSON.stringify({
      env: {
        ANTHROPIC_AUTH_TOKEN: deepseekKey,
        ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
        ANTHROPIC_MODEL: 'deepseek-chat',
      },
      hooks: ['keep-me'],
    }, null, 2);
    fs.writeFileSync(liveSettingsPath, originalSettings, { mode: 0o600 });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = {
      ANTHROPIC_API_KEY: 'sk-env-conflict',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-env-conflict',
      PATH: '/usr/bin:/bin',
    };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    let capturedTempDir = '';
    let capturedEnv: NodeJS.ProcessEnv = {};
    let activeMock = createMockProcessHandle();
    const cleanedKeyrings: string[] = [];

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-mac' },
      isCommandInstalled: () => true,
      collectLocalSnapshots: async () => {
        const pool = await vault.getProviderPoolState('claude');
        return [{
          provider: 'claude',
          displayName: 'Claude',
          nodeId: 'node-mac',
          nodeName: 'Mac',
          platform: 'linux',
          installed: true,
          enabled: true,
          supportsAccountPool: true,
          status: 'ok',
          source: 'claude-test',
          groups: [],
          balances: [],
          lowestRemainingPercent: 90,
          fetchedAt: new Date().toISOString(),
          accountPool: {
            ...pool,
            sessions: {
              liveTotal: 0, staleCount: 0, idleReopenableCount: 0, busyCount: 0,
              draftCount: 0, nonResumableCount: 0, pendingSwitchBanner: false, sessions: [],
            },
          },
        }];
      },
      officialLogin: {
        startupCaptureTimeoutMs: 2000,
        cleanupTempClaudeKeyring: (dir) => { cleanedKeyrings.push(dir); },
        spawnLoginProcess: (req) => {
          capturedEnv = req.env;
          capturedTempDir = req.env.CLAUDE_CONFIG_DIR ?? '';
          activeMock = createMockProcessHandle();
          // Simulate CLI writing authorize URL ONLY via BROWSER capture file (not stdout).
          setTimeout(() => {
            fs.writeFileSync(
              req.env.FRIDAY_LOGIN_CAPTURE_FILE!,
              'https://claude.ai/oauth/authorize?state=cl-state-1&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback\n',
            );
          }, 15);
          return activeMock.handle;
        },
      },
    });
    t.after(() => service.dispose());

    const started = await service.startOfficialLogin({ provider: 'claude' });
    assert.equal(started.state, 'pending');
    assert.equal(started.mode, 'browser');
    assert.equal(
      started.authUrl,
      'https://claude.ai/oauth/authorize?state=cl-state-1&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback',
    );
    assert.ok(capturedTempDir && capturedTempDir !== liveClaudeDir);
    assert.equal(path.dirname(capturedTempDir), path.join(dataDir, 'tmp-auth'));
    assert.match(path.basename(capturedTempDir), /^claude-/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(dataDir, 'tmp-auth')).mode & 0o077, 0);
      assert.equal(fs.statSync(capturedTempDir).mode & 0o077, 0);
    }
    assert.equal(capturedEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(capturedEnv.CLAUDE_CODE_OAUTH_TOKEN, undefined);

    // While login is pending, live ~/.claude/settings.json MUST be completely untouched!
    assert.equal(fs.readFileSync(liveSettingsPath, 'utf8'), originalSettings);

    // Simulate Claude CLI finishing login into tempDir and exiting 0.
    const officialAccessToken = `claude-oauth-${randomUUID()}`;
    fs.writeFileSync(
      path.join(capturedTempDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: officialAccessToken, refreshToken: 'ref-1' } }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(capturedTempDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: 'acct-uuid-1', emailAddress: 'alice@example.test', organizationUuid: 'org-1' } }),
      { mode: 0o600 },
    );
    activeMock.emitExit(0);
    await new Promise((r) => setTimeout(r, 100));

    const completed = service.getOfficialLoginFlow(started.flowId, 'claude');
    assert.equal(completed.state, 'completed');
    assert.equal(completed.account?.kind, 'official');
    assert.equal(fs.existsSync(capturedTempDir), false, 'temporary CLAUDE_CONFIG_DIR must be deleted');
    assert.deepEqual(cleanedKeyrings, [capturedTempDir]);

    // Pool must contain BOTH the active DeepSeek API account AND the newly added standby Claude official account!
    const pool = await vault.getProviderPoolState('claude');
    assert.equal(pool.accounts.length, 2);
    assert.equal(pool.accounts.filter((a) => a.kind === 'api' && a.isActive).length, 1);
    assert.equal(pool.accounts.filter((a) => a.kind === 'official' && !a.isActive).length, 1);
    // Live DeepSeek settings remain completely untouched until the user explicitly switches.
    assert.equal(fs.readFileSync(liveSettingsPath, 'utf8'), originalSettings);

    // Explicitly activating the newly imported Claude official account switches launch env to its isolated managed dir
    // (removing DeepSeek env keys while preserving hooks) and leaves host ~/.claude/settings.json 100% untouched.
    const switched = await service.activateAccount(completed.account!.id, { provider: 'claude' });
    assert.equal(switched.ok, true);
    assert.equal((await vault.resolveActiveCollectorTarget('claude')).accessToken, officialAccessToken);
    assert.equal(fs.readFileSync(liveSettingsPath, 'utf8'), originalSettings, 'host ~/.claude/settings.json must stay untouched');
    const managedClaudeDir = vault.getLaunchEnv('claude').set.CLAUDE_CONFIG_DIR!;
    assert.ok(managedClaudeDir && managedClaudeDir !== path.dirname(liveSettingsPath));
    const managedSettingsAfter = JSON.parse(fs.readFileSync(path.join(managedClaudeDir, 'settings.json'), 'utf8'));
    assert.deepEqual(managedSettingsAfter.hooks, ['keep-me']);
    assert.equal(managedSettingsAfter.env?.ANTHROPIC_AUTH_TOKEN, undefined);
  });

  it('supports remote cross-node modes (req.isNodeAuth=true): AGY paste_code, Codex device_code, and Claude loopback/code#state paste', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-login-remote-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir, PATH: '/usr/bin:/bin' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    const mocksByProvider = new Map<QuotaPoolProviderId, ReturnType<typeof createMockProcessHandle>>();
    const forwardedUrls: string[] = [];
    const spawnRequests: OfficialLoginSpawnRequest[] = [];

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-win-remote' },
      isCommandInstalled: () => true,
      collectLocalSnapshots: async () => {
        const items: ProviderQuotaSnapshot[] = [];
        for (const p of ['agy', 'codex', 'claude'] as const) {
          const pool = await vault.getProviderPoolState(p);
          items.push({
            provider: p,
            displayName: p,
            nodeId: 'node-win-remote',
            nodeName: 'Remote',
            platform: 'linux',
            installed: true,
            enabled: true,
            supportsAccountPool: true,
            status: 'ok',
            source: 'test',
            groups: [],
            balances: [],
            lowestRemainingPercent: 70,
            fetchedAt: new Date().toISOString(),
            accountPool: {
              ...pool,
              sessions: {
                liveTotal: 0, staleCount: 0, idleReopenableCount: 0, busyCount: 0,
                draftCount: 0, nonResumableCount: 0, pendingSwitchBanner: false, sessions: [],
              },
            },
          });
        }
        return items;
      },
      officialLogin: {
        startupCaptureTimeoutMs: 2000,
        forwardLoopbackCallback: async (url) => {
          forwardedUrls.push(url);
          // Simulate Claude CLI receiving the loopback callback, writing credentials, and exiting 0.
          const claudeReq = spawnRequests.find((r) => r.provider === 'claude');
          const claudeDir = claudeReq?.env.CLAUDE_CONFIG_DIR;
          if (claudeDir) {
            fs.writeFileSync(
              path.join(claudeDir, '.credentials.json'),
              JSON.stringify({ claudeAiOauth: { accessToken: `tok-cl-${randomUUID()}` } }),
              { mode: 0o600 },
            );
            fs.writeFileSync(
              path.join(claudeDir, '.claude.json'),
              JSON.stringify({ oauthAccount: { accountUuid: 'u-remote', emailAddress: 'r@example.test', organizationUuid: 'o-r' } }),
              { mode: 0o600 },
            );
          }
          mocksByProvider.get('claude')?.emitExit(0);
          return { statusCode: 200 };
        },
        spawnLoginProcess: (req) => {
          spawnRequests.push(req);
          const mock = createMockProcessHandle();
          mocksByProvider.set(req.provider, mock);
          setTimeout(() => {
            if (req.provider === 'agy') {
              mock.stdout.write('Go to https://accounts.google.com/o/oauth2/v2/auth?state=agy-st-99\n');
            } else if (req.provider === 'codex') {
              mock.stdout.write('Visit https://auth.openai.com/codex/device\nEnter code: ABCD-98765\n');
            } else {
              mock.stdout.write('Visit https://claude.ai/oauth/authorize?state=cl-st-77&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback\n');
            }
          }, 10);
          return mock.handle;
        },
      },
    });
    t.after(() => service.dispose());

    const router = createQuotaRouter(service);
    const { baseUrl } = await startTestApp(t, router, { isNodeAuth: true });

    // 1. Remote AGY -> paste_code (`agy login --no-browser`).
    const agyStart = await httpJson(`${baseUrl}/api/quota/login/start`, {
      method: 'POST',
      body: { provider: 'agy' },
    });
    assert.equal(agyStart.status, 201);
    const agyFlow = agyStart.body as unknown as QuotaOfficialLoginFlowSnapshot;
    assert.equal(agyFlow.mode, 'paste_code');
    assert.equal(agyFlow.supportsPaste, true);
    assert.deepEqual(spawnRequests.find((r) => r.provider === 'agy')?.args, ['login', '--no-browser']);

    // Reject invalid pastes (whitespace, wrong host, mismatched state) without leaking input.
    for (const badPaste of ['has space', 'line1\nline2', 'https://evil.example/oauth-callback?code=abc&state=agy-st-99', 'https://antigravity.google/oauth-callback?code=abc&state=WRONG']) {
      const bad = await httpJson(`${baseUrl}/api/quota/login/${agyFlow.flowId}/paste`, {
        method: 'POST',
        body: { provider: 'agy', value: badPaste },
      });
      assert.equal(bad.status, 400);
      assert.equal((bad.body.error as { code: string }).code, 'QUOTA_LOGIN_INVALID_PASTE');
      assert.ok(!JSON.stringify(bad.body).includes(badPaste));
    }

    // Valid AGY callback URL with matching state -> extracts code to stdin & completes.
    const agyMock = mocksByProvider.get('agy')!;
    agyMock.stdin.once('data', () => {
      mem.map.set(
        'gemini:antigravity-unified',
        JSON.stringify({ id_token_email: 'remote-agy@example.test', project_id: 'p-r', token: { access_token: `tok-agy-${randomUUID()}` } }),
      );
      fs.writeFileSync(path.join(homeDir, '.gemini', 'antigravity-unified-session'), '1\n', { mode: 0o600 });
      agyMock.emitExit(0);
    });
    const agyPaste = await httpJson(`${baseUrl}/api/quota/login/${agyFlow.flowId}/paste`, {
      method: 'POST',
      body: { provider: 'agy', value: 'https://antigravity.google/oauth-callback?code=4/0AValidCode123&state=agy-st-99' },
    });
    assert.equal(agyPaste.status, 200);
    assert.equal((agyPaste.body as unknown as QuotaOfficialLoginFlowSnapshot).state, 'completed');
    assert.equal(agyMock.stdinChunks.join(''), '4/0AValidCode123\n');

    // 2. Remote Codex -> device_code (`codex login --device-auth`).
    const codexStart = await httpJson(`${baseUrl}/api/quota/login/start`, {
      method: 'POST',
      body: { provider: 'codex' },
    });
    assert.equal(codexStart.status, 201);
    const codexFlow = codexStart.body as unknown as QuotaOfficialLoginFlowSnapshot;
    assert.equal(codexFlow.mode, 'device_code');
    assert.equal(codexFlow.supportsPaste, false);
    assert.equal(codexFlow.userCode, 'ABCD-98765');
    assert.equal(codexFlow.authUrl, 'https://auth.openai.com/codex/device');
    assert.deepEqual(spawnRequests.find((r) => r.provider === 'codex')?.args, ['login', '--device-auth']);
    fs.writeFileSync(
      path.join(spawnRequests.find((r) => r.provider === 'codex')!.env.CODEX_HOME!, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-dev', access_token: `tok-dev-${randomUUID()}` } }),
      { mode: 0o600 },
    );
    mocksByProvider.get('codex')!.emitExit(0);
    await new Promise((r) => setTimeout(r, 80));
    const codexDone = await httpJson(`${baseUrl}/api/quota/login/${codexFlow.flowId}`);
    assert.equal((codexDone.body as unknown as QuotaOfficialLoginFlowSnapshot).state, 'completed');

    // 3. Remote Claude -> paste_code with loopback callback forwarding (strict port + state check).
    const claudeStart = await httpJson(`${baseUrl}/api/quota/login/start`, {
      method: 'POST',
      body: { provider: 'claude' },
    });
    assert.equal(claudeStart.status, 201);
    const claudeFlow = claudeStart.body as unknown as QuotaOfficialLoginFlowSnapshot;
    assert.equal(claudeFlow.mode, 'paste_code');
    assert.equal(claudeFlow.supportsPaste, true);

    // Wrong callback port must be rejected (blocks SSRF to arbitrary local ports!).
    const wrongPort = await httpJson(`${baseUrl}/api/quota/login/${claudeFlow.flowId}/paste`, {
      method: 'POST',
      body: { provider: 'claude', value: 'http://localhost:3001/callback?code=c1&state=cl-st-77' },
    });
    assert.equal(wrongPort.status, 400);
    assert.equal((wrongPort.body.error as { code: string }).code, 'QUOTA_LOGIN_INVALID_PASTE');
    assert.equal(forwardedUrls.length, 0);

    // Matching callback port & state -> forwarded locally & completes.
    const claudePaste = await httpJson(`${baseUrl}/api/quota/login/${claudeFlow.flowId}/paste`, {
      method: 'POST',
      body: { provider: 'claude', value: 'http://localhost:54321/callback?code=c-ok&state=cl-st-77' },
    });
    assert.equal(claudePaste.status, 200);
    assert.equal((claudePaste.body as unknown as QuotaOfficialLoginFlowSnapshot).state, 'completed');
    assert.deepEqual(forwardedUrls, ['http://localhost:54321/callback?code=c-ok&state=cl-st-77']);
  });

  it('handles AGY gateway-enabled fast-fail, AGY multi-plan fast-fail, cancel cleanup/restore, timeout expiry, and Windows suppression env', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-login-guards-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const agyConfigPath = path.join(homeDir, '.gemini', 'config', 'config.json');
    fs.mkdirSync(path.dirname(agyConfigPath), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: path.join(homeDir, '.codex'), PATH: 'C:\\Windows\\System32' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'win32', env }, mem.ring);

    let spawnCount = 0;
    let lastMock = createMockProcessHandle();
    let lastReq: OfficialLoginSpawnRequest | null = null;
    let emitMultiPlan = false;

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'win32',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-win' },
      isCommandInstalled: () => true,
      officialLogin: {
        startupCaptureTimeoutMs: 500,
        flowTimeoutMs: 120,
        spawnLoginProcess: (req) => {
          spawnCount += 1;
          lastReq = req;
          lastMock = createMockProcessHandle();
          if (emitMultiPlan) {
            setTimeout(() => {
              lastMock.stdout.write('Select billing plan:\nEnter plan number (1-2): ');
            }, 10);
          } else {
            setTimeout(() => {
              lastMock.stdout.write(
                req.provider === 'agy'
                  ? 'https://accounts.google.com/o/oauth2/v2/auth?state=s1\n'
                  : 'https://auth.openai.com/oauth/authorize?state=s2\n',
              );
            }, 10);
          }
          return lastMock.handle;
        },
      },
    });
    t.after(() => service.dispose());

    // 1. AGY gateway.enabled === true -> fast-fails with exact contract message without spawning CLI.
    fs.writeFileSync(
      agyConfigPath,
      JSON.stringify({ gateway: { enabled: true, url: 'https://gw.example.test', apiKey: 'sk-123456', wireProtocol: 'openai' } }),
      { mode: 0o600 },
    );
    await assert.rejects(
      service.startOfficialLogin({ provider: 'agy' }),
      { code: 'QUOTA_LOGIN_UNAVAILABLE', message: AGY_GATEWAY_ENABLED_LOGIN_MESSAGE },
    );
    assert.equal(spawnCount, 0);

    // Disable gateway and test AGY Windows rundll32 shim + multi-plan detection.
    fs.writeFileSync(agyConfigPath, JSON.stringify({ gateway: { enabled: false } }), { mode: 0o600 });
    emitMultiPlan = true;
    const multiPlanFlow = await service.startOfficialLogin({ provider: 'agy' });
    assert.equal(multiPlanFlow.state, 'failed');
    assert.equal(multiPlanFlow.message, AGY_MULTI_PLAN_LOGIN_MESSAGE);
    assert.equal(lastMock.wasKilled(), true);
    assert.ok(lastReq!.env.PATH!.includes(';'));
    const winAgyShimDir = lastReq!.env.PATH!.split(';')[0]!;
    assert.equal(fs.existsSync(winAgyShimDir), false, 'failed flow must clean up Windows rundll32 shim dir');

    // 2. Codex on Windows -> isolated login, noop BROWSER, cancel leaves the original alone.
    emitMultiPlan = false;
    const origCodexToken = `orig-codex-${randomUUID()}`;
    const codexAuthFile = path.join(homeDir, '.codex', 'auth.json');
    fs.writeFileSync(codexAuthFile, JSON.stringify({ tokens: { account_id: 'ws-orig', access_token: origCodexToken } }), { mode: 0o600 });
    const codexFlow = await service.startOfficialLogin({ provider: 'codex' });
    assert.equal(codexFlow.state, 'pending');
    assert.match(lastReq!.env.BROWSER ?? '', /friday-noop-browser\.exe$/);
    const isolated = lastReq!.env.CODEX_HOME!;
    assert.notEqual(isolated, env.CODEX_HOME);
    assert.equal(fs.existsSync(path.join(isolated, 'auth.json')), false);
    const priorStat = fs.statSync(codexAuthFile);
    fs.writeFileSync(path.join(isolated, 'auth.json'), 'pending', { mode: 0o600 });
    const cancelled = await service.cancelOfficialLogin(codexFlow.flowId, 'codex');
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(lastMock.wasKilled(), true);
    assert.equal(fs.existsSync(isolated), false);
    assert.equal(fs.statSync(codexAuthFile).ino, priorStat.ino);
    assert.equal(fs.statSync(codexAuthFile).mtimeMs, priorStat.mtimeMs);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, origCodexToken);

    // 3. Flow auto-expiration (timeout) kills child tree and marks state = 'expired'.
    const expiring = await service.startOfficialLogin({ provider: 'codex' });
    assert.equal(expiring.state, 'pending');
    await new Promise((r) => setTimeout(r, 180));
    const expiredSnap = service.getOfficialLoginFlow(expiring.flowId, 'codex');
    assert.equal(expiredSnap.state, 'expired');
    assert.equal(fs.existsSync(lastReq!.env.CODEX_HOME!), false);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, origCodexToken);
    assert.equal(lastMock.wasKilled(), true);

    // 4. Unknown flowId returns 404 QUOTA_LOGIN_NOT_FOUND.
    assert.throws(
      () => service.getOfficialLoginFlow('missing-flow-id'),
      { code: 'QUOTA_LOGIN_NOT_FOUND', status: 404 },
    );
  });

  it('exercises real loopback HTTP callback forwarding (no-proxy), Claude code#state paste, and Unix browser suppression shim + process-group kill', async (t) => {
    // 1. Real ephemeral loopback server receiving Claude paste_code callback URL directly (ignoring HTTPS_PROXY/HTTP_PROXY).
    let receivedCallbackPath = '';
    const cbServer = http.createServer((req, res) => {
      receivedCallbackPath = req.url ?? '';
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => cbServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>((resolve) => cbServer.close(() => resolve())));
    const cbPort = (cbServer.address() as AddressInfo).port;

    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-login-real-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });
    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://127.0.0.1:1', // intentionally broken proxy — loopback forwarder MUST bypass it!
      PATH: process.env.PATH,
    };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    let lastReq: OfficialLoginSpawnRequest | null = null;
    let lastMock = createMockProcessHandle();
    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-real' },
      isCommandInstalled: () => true,
      collectLocalSnapshots: async () => {
        const pool = await vault.getProviderPoolState('claude');
        return [{
          provider: 'claude',
          displayName: 'Claude',
          nodeId: 'node-real',
          nodeName: 'Local',
          platform: 'linux',
          installed: true,
          enabled: true,
          supportsAccountPool: true,
          status: 'ok',
          source: 'test',
          groups: [],
          balances: [],
          lowestRemainingPercent: 95,
          fetchedAt: new Date().toISOString(),
          accountPool: {
            ...pool,
            sessions: {
              liveTotal: 0, staleCount: 0, idleReopenableCount: 0, busyCount: 0,
              draftCount: 0, nonResumableCount: 0, pendingSwitchBanner: false, sessions: [],
            },
          },
        }];
      },
      officialLogin: {
        startupCaptureTimeoutMs: 2000,
        spawnLoginProcess: (req) => {
          lastReq = req;
          lastMock = createMockProcessHandle();
          setTimeout(() => {
            lastMock.stdout.write(
              `Open https://claude.ai/oauth/authorize?state=realst1&redirect_uri=http%3A%2F%2Flocalhost%3A${cbPort}%2Fcb\n`,
            );
          }, 10);
          return lastMock.handle;
        },
      },
    });
    t.after(() => service.dispose());

    // Test real defaultForwardLoopbackCallback against cbServer (even with broken HTTP_PROXY).
    const flow1 = await service.startOfficialLogin({ provider: 'claude', mode: 'paste_code' });
    assert.equal(flow1.mode, 'paste_code');
    const pasteRes1 = await service.submitOfficialLoginPaste(flow1.flowId, {
      provider: 'claude',
      value: `http://localhost:${cbPort}/cb?code=cb-code-1&state=realst1`,
    });
    assert.equal(receivedCallbackPath, '/cb?code=cb-code-1&state=realst1');
    assert.equal(pasteRes1.state, 'pending');
    await service.cancelOfficialLogin(flow1.flowId, 'claude');

    // Test Claude `code#state` stdin paste path.
    const flow2 = await service.startOfficialLogin({ provider: 'claude', mode: 'paste_code' });
    lastMock.stdin.once('data', () => {
      const tempDir = lastReq!.env.CLAUDE_CONFIG_DIR!;
      fs.writeFileSync(
        path.join(tempDir, '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: `tok-hash-${randomUUID()}` } }),
        { mode: 0o600 },
      );
      fs.writeFileSync(
        path.join(tempDir, '.claude.json'),
        JSON.stringify({ oauthAccount: { accountUuid: 'u-hash', emailAddress: 'h@example.test', organizationUuid: 'o-h' } }),
        { mode: 0o600 },
      );
      lastMock.emitExit(0);
    });
    const pasteRes2 = await service.submitOfficialLoginPaste(flow2.flowId, {
      provider: 'claude',
      value: 'authcode123#realst1',
    });
    assert.equal(pasteRes2.state, 'completed');
    assert.equal(lastMock.stdinChunks.join(''), 'authcode123#realst1\n');

    // 2. Real Unix child process with defaultSpawnOfficialLoginProcess: verify `open` shim capture & process-group cancel.
    if (process.platform !== 'win32') {
      const binDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-cli-')));
      t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
      const fakeCodex = path.join(binDir, 'codex');
      fs.writeFileSync(
        fakeCodex,
        [
          '#!/bin/sh',
          'open "https://auth.openai.com/oauth/authorize?state=shim-captured"',
          'sleep 30',
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      const realService = createQuotaService({
        homeDir,
        dataDir: path.join(homeDir, 'data-real-proc'),
        env: { PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
        accountVault: vault,
        getLocalPlatform: () => process.platform,
        nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-real-proc' },
        isCommandInstalled: () => true,
        officialLogin: { startupCaptureTimeoutMs: 3000 },
      });
      t.after(() => realService.dispose());

      const startedReal = await realService.startOfficialLogin({ provider: 'codex' });
      assert.equal(startedReal.state, 'pending');
      assert.equal(startedReal.authUrl, 'https://auth.openai.com/oauth/authorize?state=shim-captured');
      const cancelReal = await realService.cancelOfficialLogin(startedReal.flowId, 'codex');
      assert.equal(cancelReal.state, 'cancelled');
    }
  });

  it('Gate 1 P1 regressions: safe Windows rundll32.cmd, chunk-split OAuth URL reassembly, and concurrent startLogin lock across await', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-login-p1-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.claude'), { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\System32' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'win32', env }, mem.ring);

    // 1. P1-1: Verify Windows AGY rundll32.cmd preserves `=`, `,`, `&` safely via DisableDelayedExpansion + shift + echo(!arg!.
    let capturedRundllScript = '';
    let mockAgy = createMockProcessHandle();
    const winService = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'win32',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-win-p1' },
      isCommandInstalled: () => true,
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        spawnLoginProcess: (req) => {
          const shimDir = req.env.PATH!.split(';')[0]!;
          capturedRundllScript = fs.readFileSync(path.join(shimDir, 'rundll32.cmd'), 'utf8');
          mockAgy = createMockProcessHandle();
          setTimeout(() => {
            mockAgy.stdout.write('https://accounts.google.com/o/oauth2/v2/auth?client_id=1&state=win-ok\n');
          }, 10);
          return mockAgy.handle;
        },
      },
    });
    t.after(() => winService.dispose());

    const winFlow = await winService.startOfficialLogin({ provider: 'agy' });
    assert.equal(winFlow.state, 'pending');
    assert.match(capturedRundllScript, /DisableDelayedExpansion/);
    assert.match(capturedRundllScript, /set "arg=%~1"/);
    assert.match(capturedRundllScript, /EnableDelayedExpansion/);
    assert.match(capturedRundllScript, /echo\(!arg!/);
    assert.match(capturedRundllScript, /\bshift\b/);
    assert.doesNotMatch(capturedRundllScript, /for %%A in \(%\*\)/i);
    assert.doesNotMatch(capturedRundllScript, /\bfindstr\b/i);
    await winService.cancelOfficialLogin(winFlow.flowId, 'agy');

    // 2. P1-2: Streaming stdout split mid-URL must wait for terminator so authUrl + expectedState + callback port are NOT truncated.
    const forwardedUrls: string[] = [];
    let mockClaude = createMockProcessHandle();
    const splitService = createQuotaService({
      homeDir,
      dataDir: path.join(homeDir, 'data-split'),
      env: { PATH: '/usr/bin:/bin' },
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-split' },
      isCommandInstalled: () => true,
      officialLogin: {
        startupCaptureTimeoutMs: 2000,
        forwardLoopbackCallback: async (url) => {
          forwardedUrls.push(url);
          return { statusCode: 200 };
        },
        spawnLoginProcess: () => {
          mockClaude = createMockProcessHandle();
          // Emit the OAuth URL in 3 distinct pipe chunks before the terminating newline.
          setTimeout(() => {
            mockClaude.stdout.write('Open https://claude.ai/oauth/authorize?client_id=abc123');
          }, 10);
          setTimeout(() => {
            mockClaude.stdout.write('&redirect_uri=http%3A%2F%2Flocalhost%3A44112%2Fcallback');
          }, 30);
          setTimeout(() => {
            mockClaude.stdout.write('&state=split-state-42\n');
          }, 50);
          return mockClaude.handle;
        },
      },
    });
    t.after(() => splitService.dispose());

    const splitFlow = await splitService.startOfficialLogin({ provider: 'claude', mode: 'paste_code' });
    assert.equal(
      splitFlow.authUrl,
      'https://claude.ai/oauth/authorize?client_id=abc123&redirect_uri=http%3A%2F%2Flocalhost%3A44112%2Fcallback&state=split-state-42',
    );
    // Verify expectedState and expectedCallbackPort from the 2nd & 3rd chunks were captured accurately!
    await assert.rejects(
      splitService.submitOfficialLoginPaste(splitFlow.flowId, {
        provider: 'claude',
        value: 'http://localhost:44112/callback?code=ok&state=WRONG',
      }),
      { code: 'QUOTA_LOGIN_INVALID_PASTE' },
    );
    await splitService.submitOfficialLoginPaste(splitFlow.flowId, {
      provider: 'claude',
      value: 'http://localhost:44112/callback?code=ok&state=split-state-42',
    });
    assert.deepEqual(forwardedUrls, ['http://localhost:44112/callback?code=ok&state=split-state-42']);
    await splitService.cancelOfficialLogin(splitFlow.flowId, 'claude');

    // 3. P1-3: Concurrent startLogin calls racing across async `await` must spawn ONLY once and reject the second with 409.
    let concurrentSpawns = 0;
    const raceService = createQuotaService({
      homeDir,
      dataDir: path.join(homeDir, 'data-race'),
      env: { PATH: '/usr/bin:/bin' },
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-race' },
      isCommandInstalled: () => true,
      readSystemProxy: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return null;
      },
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        spawnLoginProcess: () => {
          concurrentSpawns += 1;
          const m = createMockProcessHandle();
          setTimeout(() => {
            m.stdout.write('https://auth.openai.com/oauth/authorize?state=race1\n');
          }, 10);
          return m.handle;
        },
      },
    });
    t.after(() => raceService.dispose());

    const [first, second] = await Promise.allSettled([
      raceService.startOfficialLogin({ provider: 'codex' }),
      raceService.startOfficialLogin({ provider: 'codex' }),
    ]);
    assert.equal(concurrentSpawns, 1, 'Only one child process may be spawned on concurrent startLogin');
    const fulfilled = [first, second].filter((r) => r.status === 'fulfilled');
    const rejected = [first, second].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((rejected[0] as PromiseRejectedResult).reason.code, 'QUOTA_LOGIN_IN_PROGRESS');
    assert.equal((rejected[0] as PromiseRejectedResult).reason.status, 409);
  });
});

describe('v3.5.9 Section 6.1: macOS /usr/bin/security keyring adapter (zero password prompt)', () => {
  it('routes ONLY darwin gemini and Claude Code-credentials* to /usr/bin/security and keeps FRIDAY vault master key on @napi-rs/keyring', () => {
    assert.equal(shouldUseDarwinSecurityCli('gemini', 'darwin'), true);
    assert.equal(shouldUseDarwinSecurityCli('Claude Code-credentials', 'darwin'), true);
    assert.equal(shouldUseDarwinSecurityCli('Claude Code-credentials-1a2b3c4d', 'darwin'), true);
    // CRITICAL: FRIDAY vault master key and Codex MUST stay on @napi-rs/keyring.
    assert.equal(shouldUseDarwinSecurityCli('FRIDAY Quota Vault', 'darwin'), false);
    assert.equal(shouldUseDarwinSecurityCli('Codex Auth', 'darwin'), false);
    // Non-darwin platforms MUST NOT use /usr/bin/security.
    assert.equal(shouldUseDarwinSecurityCli('gemini', 'linux'), false);
    assert.equal(shouldUseDarwinSecurityCli('gemini', 'win32'), false);
    assert.equal(shouldUseDarwinSecurityCli('Claude Code-credentials', 'linux'), false);
  });

  it('covers read/not-found/locked/write-stdin/write-stderr-fail/claude-hex/long-fallback/delete-44 via mock runner', () => {
    type Call = { cmd: string; args: readonly string[]; input?: string };
    const calls: Call[] = [];
    let nextResult: SecurityCommandResult = { status: 0, stdout: '', stderr: '', error: undefined };
    const queue: SecurityCommandResult[] = [];

    const runner: SecurityCommandRunner = (cmd, args, options) => {
      calls.push({ cmd, args: [...args], input: typeof options.input === 'string' ? options.input : undefined });
      return queue.shift() ?? nextResult;
    };

    const ring = createDarwinSecurityRing(runner);

    // 1. Read: normal AGY value strips trailing newline.
    nextResult = { status: 0, stdout: 'go-keyring-base64:YWJj\n', stderr: '', error: undefined };
    const agySlot = ring('gemini', 'antigravity-unified');
    assert.equal(agySlot.read(), 'go-keyring-base64:YWJj');
    assert.equal(calls.at(-1)?.cmd, '/usr/bin/security');
    assert.deepEqual(calls.at(-1)?.args, ['find-generic-password', '-s', 'gemini', '-a', 'antigravity-unified', '-w']);

    // 2. Read: exit 44 (errSecItemNotFound) -> null; empty stdout -> null.
    nextResult = { status: 44, stdout: '', stderr: 'The specified item could not be found in the keychain.', error: undefined };
    assert.equal(agySlot.read(), null);
    nextResult = { status: 0, stdout: '\n', stderr: '', error: undefined };
    assert.equal(agySlot.read(), null);

    // 3. Read: locked / other non-zero exit -> STORE_UNAVAILABLE.
    nextResult = { status: 36, stdout: '', stderr: 'User interaction is not allowed.', error: undefined };
    assert.throws(() => agySlot.read(), { message: 'STORE_UNAVAILABLE' });

    // 4. Read Claude: even-length hex UTF-8 JSON object automatically decoded.
    const claudeJson = JSON.stringify({ claudeAiOauth: { accessToken: 'tok-中文-123' } });
    const claudeHex = Buffer.from(claudeJson, 'utf8').toString('hex');
    const claudeSlot = ring('Claude Code-credentials', 'alice');
    nextResult = { status: 0, stdout: `${claudeHex}\n`, stderr: '', error: undefined };
    assert.equal(claudeSlot.read(), claudeJson);

    // Non-JSON hex string is returned as-is without crashing.
    nextResult = { status: 0, stdout: 'deadbeef\n', stderr: '', error: undefined };
    assert.equal(claudeSlot.read(), 'deadbeef');

    // 5. Write AGY (stdin via `security -i` with -U -w).
    queue.push(
      { status: 44, stdout: '', stderr: '', error: undefined }, // checked() pre-read === null
      { status: 0, stdout: '', stderr: '', error: undefined },  // security -i write
    );
    agySlot.replace(null, 'go-keyring-base64:ZXhhbXBsZQ==');
    assert.deepEqual(calls.at(-1)?.args, ['-i']);
    assert.equal(
      calls.at(-1)?.input,
      'add-generic-password -U -s gemini -a antigravity-unified -w "go-keyring-base64:ZXhhbXBsZQ=="\n',
    );

    // 6. Write Claude (stdin via `security -i` with quoted service + -X hex).
    queue.push(
      { status: 44, stdout: '', stderr: '', error: undefined },
      { status: 0, stdout: '', stderr: '', error: undefined },
    );
    claudeSlot.replace(null, claudeJson);
    assert.deepEqual(calls.at(-1)?.args, ['-i']);
    assert.equal(
      calls.at(-1)?.input,
      `add-generic-password -U -s "Claude Code-credentials" -a alice -X ${claudeHex}\n`,
    );

    // 7. Write fails when `security -i` exits 0 BUT prints error to stderr.
    queue.push(
      { status: 44, stdout: '', stderr: '', error: undefined },
      { status: 0, stdout: '', stderr: 'security: SecKeychainItemCreateFromContent: error', error: undefined },
    );
    assert.throws(() => agySlot.replace(null, 'go-keyring-base64:ZmFpbA=='), { message: 'STORE_UNAVAILABLE' });

    // 8. Long payload (> 4000 chars) falls back cleanly to direct args.
    const longVal = 'go-keyring-base64:' + 'A'.repeat(4020);
    queue.push(
      { status: 44, stdout: '', stderr: '', error: undefined },
      { status: 0, stdout: '', stderr: '', error: undefined },
    );
    agySlot.replace(null, longVal);
    assert.deepEqual(calls.at(-1)?.args, [
      'add-generic-password', '-U', '-s', 'gemini', '-a', 'antigravity-unified', '-w', longVal,
    ]);

    // 9. Delete: exit 44 maps to ACCOUNT_CHANGED; other non-zero maps to STORE_UNAVAILABLE.
    queue.push(
      { status: 0, stdout: 'old-val\n', stderr: '', error: undefined },
      { status: 44, stdout: '', stderr: '', error: undefined },
    );
    assert.throws(() => agySlot.replace('old-val', null), { message: 'ACCOUNT_CHANGED' });
    assert.deepEqual(calls.at(-1)?.args, ['delete-generic-password', '-s', 'gemini', '-a', 'antigravity-unified']);

    queue.push(
      { status: 0, stdout: 'old-val\n', stderr: '', error: undefined },
      { status: 36, stdout: '', stderr: 'locked', error: undefined },
    );
    assert.throws(() => agySlot.replace('old-val', null), { message: 'STORE_UNAVAILABLE' });

    // 10. Rejects unsafe account/service containing quotes or whitespace on write.
    const badSlot = darwinSecurityRing('gemini', 'bad account', runner);
    queue.push({ status: 44, stdout: '', stderr: '', error: undefined });
    assert.throws(() => badSlot.replace(null, 'go-keyring-base64:YQ=='), { message: 'INVALID_CONFIG' });
  });
});

describe('v3.5.9 Section 6.2: Server instant-open SWR (GET /api/quota?scope=local&fast=1)', () => {
  it('returns <50ms stale=true from .vault cachedQuota while deduplicating background refresh, falls back synchronously on empty install, and prevents post-switch crosstalk', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-quota-swr-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    // 1. Brand-new install (no cachedQuota, no lastKnown): fast=1 MUST fall back to synchronous collection (`stale: false`).
    let slowDelayMs = 15;
    let collectorCalls = 0;
    let currentPercent = 82;
    let nowMs = Date.parse('2026-12-15T06:00:00.000Z');

    const buildService = () => createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      now: () => new Date(nowMs),
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-swr' },
      isCommandInstalled: (cmds) => cmds.includes('codex'),
      fetchJson: async () => {
        collectorCalls += 1;
        await new Promise((r) => setTimeout(r, slowDelayMs));
        return {
          statusCode: 200,
          body: {
            plan_type: 'pro',
            rate_limit: {
              primary_window: { used_percent: 100 - currentPercent, limit_window_seconds: 18000 },
            },
          },
        };
      },
    });

    const tokenA = `tok-swr-a-${randomUUID()}`;
    const tokenB = `tok-swr-b-${randomUUID()}`;
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-a', access_token: tokenA } }),
      { mode: 0o600 },
    );

    const svc1 = buildService();
    t.after(() => svc1.dispose());
    const router1 = createQuotaRouter(svc1);
    const { baseUrl: baseUrl1 } = await startTestApp(t, router1);

    // First cold query on brand-new vault -> falls back to sync, returns stale: false, persists cachedQuota in .vault.
    const coldBrandNew = await httpJson(`${baseUrl1}/api/quota?scope=local&fast=1`);
    assert.equal(coldBrandNew.status, 200);
    assert.equal(coldBrandNew.body.stale, false);
    assert.equal(coldBrandNew.body.cached, false);
    assert.equal(collectorCalls, 1);
    const codexBrandNew = (coldBrandNew.body.items as ProviderQuotaSnapshot[]).find((i) => i.provider === 'codex');
    assert.equal(codexBrandNew?.lowestRemainingPercent, 82);

    // Warm cache hit with fast=1 -> immediate cached: true, stale: false, zero new collector calls.
    const warmHit = await httpJson(`${baseUrl1}/api/quota?scope=local&fast=1`);
    assert.equal(warmHit.status, 200);
    assert.equal(warmHit.body.cached, true);
    assert.equal(warmHit.body.stale, false);
    assert.equal(collectorCalls, 1);

    // 2. Simulate server restart (brand-new QuotaService instance with empty in-memory cache & lastKnownLocalItems,
    //    but .vault already holds Account A's cachedQuota = 82%).
    slowDelayMs = 220;
    currentPercent = 64;
    const svc2 = buildService();
    t.after(() => svc2.dispose());
    const router2 = createQuotaRouter(svc2);
    const { baseUrl: baseUrl2 } = await startTestApp(t, router2);

    const t0 = Date.now();
    const fastSwr = await httpJson(`${baseUrl2}/api/quota?scope=local&fast=1`);
    const elapsedMs = Date.now() - t0;
    assert.equal(fastSwr.status, 200);
    assert.equal(fastSwr.body.stale, true);
    assert.equal(fastSwr.body.cached, true);
    assert.ok(elapsedMs < 150, `Expected fast SWR < 150ms, got ${elapsedMs}ms`);
    const codexSwr = (fastSwr.body.items as ProviderQuotaSnapshot[]).find((i) => i.provider === 'codex');
    assert.equal(codexSwr?.lowestRemainingPercent, 82);

    // Follow-up silent full fetch WITHOUT fast=1 MUST join the already-running background inFlight promise (no duplicate call!).
    const liveFollowup = await httpJson(`${baseUrl2}/api/quota?scope=local`);
    assert.equal(liveFollowup.status, 200);
    assert.equal(liveFollowup.body.stale, undefined);
    assert.equal(collectorCalls, 2, 'Background SWR + follow-up fetch must deduplicate to 1 collector call');
    const codexLive = (liveFollowup.body.items as ProviderQuotaSnapshot[]).find((i) => i.provider === 'codex');
    assert.equal(codexLive?.lowestRemainingPercent, 64);

    // 3. Switch to Account B (which has NO cachedQuota yet): fast=1 MUST NOT serve Account A's 64% snapshot!
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-b', access_token: tokenB } }),
      { mode: 0o600 },
    );
    const capB = await vault.captureCurrentLogin({ provider: 'codex', label: 'Codex B' });
    // Advance clock past TTL and switch via service (or external CLI switch already bumped vault revision).
    nowMs += 5 * 60 * 1000;
    slowDelayMs = 15;
    currentPercent = 41;
    const afterSwitch = await httpJson(`${baseUrl2}/api/quota?scope=local&fast=1`);
    assert.equal(afterSwitch.status, 200);
    // Because Codex is the only installed provider and Account B has NO cachedQuota yet,
    // fast=1 MUST NOT leak Account A's 64% — it falls back synchronously and fetches Account B's 41%!
    assert.equal(afterSwitch.body.stale, false);
    const codexB = (afterSwitch.body.items as ProviderQuotaSnapshot[]).find((i) => i.provider === 'codex');
    assert.equal(codexB?.activeAccountId, capB.account.id);
    assert.equal(codexB?.lowestRemainingPercent, 41);
  });
});
