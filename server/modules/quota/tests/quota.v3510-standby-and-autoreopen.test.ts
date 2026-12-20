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
  type QuotaActivateAccountResponse,
  type QuotaOfficialLoginFlowSnapshot,
  type QuotaRefreshAccountResponse,
  type QuotaPoolProviderId,
} from '@shared/quota-contract.js';
import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';
import type { OfficialLoginProcessHandle } from '@/modules/quota/accounts/official-login.js';
import { createQuotaRouter } from '@/modules/quota/quota.routes.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';
import type { PtySessionEntry, ShellWebSocketDependencies } from '@/modules/websocket/index.js';

function createMemoryRing() {
  const map = new Map<string, string>();
  const ring: RingFactory = (service, account) => {
    const id = `${service}:${account}`;
    return {
      read: () => map.get(id) ?? null,
      replace(before, after) {
        if ((map.get(id) ?? null) !== before) throw new Error('ACCOUNT_CHANGED');
        if (after === null) map.delete(id);
        else map.set(id, after);
      },
    };
  };
  return { map, ring };
}

async function startTestApp(t: TestContext, router: express.Router): Promise<{ baseUrl: string }> {
  const app = express();
  app.use(express.json());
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

function makeFakePtyEntry(overrides: {
  ptyKey: string;
  provider: QuotaPoolProviderId;
  sessionId: string;
  cwd: string;
  agentId?: string | null;
  hasUnsubmittedUserInput?: boolean;
  externalLockDetected?: boolean;
  quotaAccountId?: string | null;
  quotaIdentityKey?: string | null;
  quotaAccountRevision?: number | null;
}): PtySessionEntry {
  return {
    ptyKey: overrides.ptyKey,
    pty: { pid: Math.floor(Math.random() * 100000) + 1000 } as unknown as PtySessionEntry['pty'],
    ws: null,
    provider: overrides.provider,
    projectPath: overrides.cwd,
    sessionId: overrides.sessionId,
    providerSessionId: overrides.sessionId,
    agentId: overrides.agentId ?? null,
    taskId: null,
    exited: false,
    hibernating: false,
    hasUnsubmittedUserInput: Boolean(overrides.hasUnsubmittedUserInput),
    externalLockDetected: Boolean(overrides.externalLockDetected),
    lastUserInputAt: 0,
    pendingInjection: false,
    busyStartedAt: null,
    termCols: 120,
    termRows: 36,
    claudeColorScheme: null,
    bypassPermissions: false,
    onDataHooks: new Set(),
    quotaAccountId: overrides.quotaAccountId ?? null,
    quotaIdentityKey: overrides.quotaIdentityKey ?? null,
    quotaAccountRevision: overrides.quotaAccountRevision ?? null,
  } as unknown as PtySessionEntry;
}

describe('v3.5.10 Requirement 1: Single-account & standby refresh (POST /api/quota/accounts/:accountId/refresh)', () => {
  it('refreshes Codex & Claude standby official/API accounts strictly in-memory without mutating active CLI files, active cachedQuota, or lastKnownLocalItems', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3510-standby-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    const claudeDir = path.join(homeDir, '.claude');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.mkdirSync(claudeDir, { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir, CLAUDE_CONFIG_DIR: claudeDir };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    const codexTokenA = `codex-tok-a-${randomUUID()}`;
    const codexTokenB = `codex-tok-b-${randomUUID()}`;
    const claudeTokenA = `claude-tok-a-${randomUUID()}`;
    const claudeTokenB = `claude-tok-b-${randomUUID()}`;
    const deepseekKey = `sk-ds-${randomUUID()}`;

    // Seed Codex: capture B first, then capture A so A is active and B is standby.
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-b', access_token: codexTokenB } }),
      { mode: 0o600 },
    );
    const codexB = await vault.captureCurrentLogin({ provider: 'codex', label: 'Codex Standby B' });

    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-a', access_token: codexTokenA } }),
      { mode: 0o600 },
    );
    const codexA = await vault.captureCurrentLogin({ provider: 'codex', label: 'Codex Active A' });

    // Seed Claude: capture B (official standby), add C (DeepSeek API standby), then capture A (active).
    fs.writeFileSync(
      path.join(claudeDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: claudeTokenB } }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(claudeDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: 'u-b', emailAddress: 'b@example.test', organizationUuid: 'org-b' } }),
      { mode: 0o600 },
    );
    const claudeB = await vault.captureCurrentLogin({ provider: 'claude', label: 'Claude Standby B' });

    const claudeC = await vault.createApiAccount({
      provider: 'claude',
      label: 'DeepSeek Standby C',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKey: deepseekKey,
      model: 'deepseek-chat',
      activate: false,
    });

    fs.writeFileSync(
      path.join(claudeDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: claudeTokenA } }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(claudeDir, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: 'u-a', emailAddress: 'a@example.test', organizationUuid: 'org-a' } }),
      { mode: 0o600 },
    );
    const claudeA = await vault.captureCurrentLogin({ provider: 'claude', label: 'Claude Active A' });

    const codexAuthBefore = fs.readFileSync(path.join(codexDir, 'auth.json'));
    const claudeCredsBefore = fs.readFileSync(path.join(claudeDir, '.credentials.json'));
    const fetchCalls: Array<{ url: string; auth?: string; accountId?: string }> = [];
    let activeCodexUsedPercent = 12; // 88% remaining initially

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-v3510' },
      isCommandInstalled: (cmds) => cmds.includes('codex') || cmds.includes('claude'),
      fetchJson: async (url, reqOptions) => {
        const auth = reqOptions?.headers?.Authorization;
        const chatgptAcc = reqOptions?.headers?.['ChatGPT-Account-Id'];
        fetchCalls.push({ url, auth, accountId: chatgptAcc });

        if (url.includes('chatgpt.com/backend-api/wham/usage')) {
          if (auth === `Bearer ${codexTokenA}`) {
            return {
              statusCode: 200,
              body: {
                plan_type: 'pro',
                rate_limit: { primary_window: { used_percent: activeCodexUsedPercent, limit_window_seconds: 18000 } },
                credits: { balance: 15, unlimited: false },
              },
            };
          }
          if (auth === `Bearer ${codexTokenB}`) {
            return {
              statusCode: 200,
              body: {
                plan_type: 'plus',
                rate_limit: { primary_window: { used_percent: 77, limit_window_seconds: 18000 } },
                credits: { balance: 3.5, unlimited: false },
              },
            };
          }
          return { statusCode: 401, body: {} };
        }

        if (url.includes('api.anthropic.com/api/oauth/usage')) {
          if (auth === `Bearer ${claudeTokenA}`) {
            return {
              statusCode: 200,
              body: { five_hour: { utilization: 10, resets_at: '2099-01-01T00:00:00Z' } },
            };
          }
          if (auth === `Bearer ${claudeTokenB}`) {
            return { statusCode: 401, body: { error: { message: 'token expired' } } };
          }
        }

        if (url.includes('api.deepseek.com/user/balance') && auth === `Bearer ${deepseekKey}`) {
          return {
            statusCode: 200,
            body: {
              is_available: true,
              balance_infos: [{ currency: 'CNY', total_balance: '42.50' }],
            },
          };
        }

        return { statusCode: 404, body: {} };
      },
    });
    t.after(() => service.dispose());

    const router = createQuotaRouter(service);
    const { baseUrl } = await startTestApp(t, router);

    // Warm up active snapshots (Codex A = 88%, Claude A = 90%).
    const initial = await service.getQuota({ scope: 'local', refresh: true });
    assert.equal(initial.items.find((i) => i.provider === 'codex')?.lowestRemainingPercent, 88);
    assert.equal(initial.items.find((i) => i.provider === 'claude')?.lowestRemainingPercent, 90);

    // 1. Refresh Codex Standby B via HTTP route.
    const resCodexB = await httpJson(`${baseUrl}/api/quota/accounts/${codexB.account.id}/refresh`, {
      method: 'POST',
      headers: { [QUOTA_TARGET_NODE_HEADER]: 'node-v3510' },
      body: { provider: 'codex' },
    });
    assert.equal(resCodexB.status, 200);
    assert.equal(resCodexB.headers['cache-control'], 'no-store');
    const bodyCodexB = resCodexB.body as unknown as QuotaRefreshAccountResponse;
    assert.equal(bodyCodexB.ok, true);
    assert.equal(bodyCodexB.accountId, codexB.account.id);
    assert.equal(bodyCodexB.account.isActive, false);
    assert.equal(bodyCodexB.account.cachedQuota?.status, 'ok');
    assert.equal(bodyCodexB.account.cachedQuota?.lowestRemainingPercent, 23);
    assert.equal(bodyCodexB.account.cachedQuota?.balances[0]?.note, 'Credits');
    // Active Codex A metrics in returned snapshot MUST stay untouched at 88%!
    assert.equal(bodyCodexB.snapshot.activeAccountId, codexA.account.id);
    assert.equal(bodyCodexB.snapshot.lowestRemainingPercent, 88);
    const activeInPool = bodyCodexB.snapshot.accountPool?.accounts.find((a) => a.id === codexA.account.id);
    const standbyInPool = bodyCodexB.snapshot.accountPool?.accounts.find((a) => a.id === codexB.account.id);
    assert.equal(activeInPool?.cachedQuota?.lowestRemainingPercent, 88);
    assert.equal(standbyInPool?.cachedQuota?.lowestRemainingPercent, 23);
    // Live native files MUST be byte-for-byte untouched & zero secret leaks!
    assert.ok(codexAuthBefore.equals(fs.readFileSync(path.join(codexDir, 'auth.json'))));
    assert.ok(!JSON.stringify(bodyCodexB).includes(codexTokenB));
    assert.ok(!JSON.stringify(bodyCodexB).includes(codexTokenA));
    // Verify lastKnownLocalItems was NOT polluted by standby B (clear cache -> fast=1 still sees Active A 88%).
    service.clearCache();
    const fastCheck = await service.getQuota({ scope: 'local', fast: true });
    assert.equal(fastCheck.items.find((i) => i.provider === 'codex')?.lowestRemainingPercent, 88);

    // 2. Refresh Claude Standby B (401 -> auth_expired ONLY on Standby B).
    const resClaudeB = await httpJson(`${baseUrl}/api/quota/accounts/${claudeB.account.id}/refresh`, {
      method: 'POST',
      body: { provider: 'claude' },
    });
    assert.equal(resClaudeB.status, 200);
    const bodyClaudeB = resClaudeB.body as unknown as QuotaRefreshAccountResponse;
    assert.equal(bodyClaudeB.account.cachedQuota?.status, 'auth_expired');
    assert.equal(bodyClaudeB.snapshot.status, 'ok');
    assert.equal(bodyClaudeB.snapshot.lowestRemainingPercent, 90);
    assert.ok(claudeCredsBefore.equals(fs.readFileSync(path.join(claudeDir, '.credentials.json'))));

    // 3. Refresh Claude Standby C (DeepSeek API balance -> ¥42.50 ONLY on Standby C).
    const resClaudeC = await httpJson(`${baseUrl}/api/quota/accounts/${claudeC.account.id}/refresh`, {
      method: 'POST',
      body: { provider: 'claude' },
    });
    assert.equal(resClaudeC.status, 200);
    const bodyClaudeC = resClaudeC.body as unknown as QuotaRefreshAccountResponse;
    assert.equal(bodyClaudeC.account.cachedQuota?.status, 'ok');
    assert.equal(bodyClaudeC.account.cachedQuota?.balances[0]?.display, '¥42.50');
    assert.equal(bodyClaudeC.snapshot.activeAccountId, claudeA.account.id);
    assert.equal(bodyClaudeC.snapshot.lowestRemainingPercent, 90);
    assert.ok(!JSON.stringify(bodyClaudeC).includes(deepseekKey));

    // 4. Refresh ACTIVE Codex A via the same endpoint -> live refreshes active Codex A (now 55% remaining).
    activeCodexUsedPercent = 45;
    const resCodexA = await httpJson(`${baseUrl}/api/quota/accounts/${codexA.account.id}/refresh`, {
      method: 'POST',
      body: { provider: 'codex' },
    });
    assert.equal(resCodexA.status, 200);
    const bodyCodexA = resCodexA.body as unknown as QuotaRefreshAccountResponse;
    assert.equal(bodyCodexA.account.isActive, true);
    assert.equal(bodyCodexA.snapshot.lowestRemainingPercent, 55);
    assert.equal(bodyCodexA.account.cachedQuota?.lowestRemainingPercent, 55);

    // 5. Guards: target node mismatch (409), revision conflict (409), missing account (404).
    const badNode = await httpJson(`${baseUrl}/api/quota/accounts/${codexB.account.id}/refresh`, {
      method: 'POST',
      headers: { [QUOTA_TARGET_NODE_HEADER]: 'node-wrong' },
      body: { provider: 'codex' },
    });
    assert.equal(badNode.status, 409);
    assert.equal((badNode.body.error as { code: string }).code, 'NODE_TARGET_MISMATCH');

    const badRev = await httpJson(`${baseUrl}/api/quota/accounts/${codexB.account.id}/refresh`, {
      method: 'POST',
      body: { provider: 'codex', expectedRevision: 999 },
    });
    assert.equal(badRev.status, 409);
    assert.equal((badRev.body.error as { code: string }).code, 'QUOTA_REVISION_CONFLICT');

    const missingAcc = await httpJson(`${baseUrl}/api/quota/accounts/non-existent/refresh`, {
      method: 'POST',
      body: { provider: 'codex' },
    });
    assert.equal(missingAcc.status, 404);
    assert.equal((missingAcc.body.error as { code: string }).code, 'QUOTA_ACCOUNT_NOT_FOUND');

    // Verify standby B request carried B's own ChatGPT-Account-Id.
    assert.ok(fetchCalls.some((c) => c.auth === `Bearer ${codexTokenB}` && c.accountId === 'ws-b'));
  });

  it('rejects AGY official standby with 400 QUOTA_STANDBY_REFRESH_UNSUPPORTED while allowing AGY API standby balance probe', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3510-agy-standby-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });

    const mem = createMemoryRing();
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env: {} }, mem.ring);

    const agyOfficialStandbyToken = `agy-off-standby-${randomUUID()}`;
    const agyOfficialActiveToken = `agy-off-active-${randomUUID()}`;
    const agyApiKey = `sk-agy-ds-${randomUUID()}`;

    mem.map.set(
      'gemini:antigravity-unified',
      JSON.stringify({ id_token_email: 'standby@example.test', project_id: 'p-s', token: { access_token: agyOfficialStandbyToken } }),
    );
    fs.writeFileSync(path.join(homeDir, '.gemini', 'antigravity-unified-session'), '1\n', { mode: 0o600 });
    const agyStandbyOfficial = await vault.captureCurrentLogin({ provider: 'agy', label: 'AGY Official Standby' });

    const agyStandbyApi = await vault.createApiAccount({
      provider: 'agy',
      label: 'AGY DeepSeek API Standby',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: agyApiKey,
      model: 'deepseek-chat',
      protocol: 'agy-openai',
      activate: false,
    });

    mem.map.set(
      'gemini:antigravity-unified',
      JSON.stringify({ id_token_email: 'active@example.test', project_id: 'p-a', token: { access_token: agyOfficialActiveToken } }),
    );
    await vault.captureCurrentLogin({ provider: 'agy', label: 'AGY Official Active' });

    let execCount = 0;
    const service = createQuotaService({
      homeDir,
      dataDir,
      env: {},
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-agy' },
      isCommandInstalled: (cmds) => cmds.includes('agy'),
      execCommand: async () => {
        execCount += 1;
        return {
          stdout: JSON.stringify({
            buckets: [{ modelId: 'gemini-2.5-pro', remainingFraction: 0.75, resetTime: '2099-01-01T00:00:00Z' }],
          }),
          stderr: '',
        };
      },
      fetchJson: async (url, reqOptions) => {
        if (url.includes('api.deepseek.com/user/balance') && reqOptions?.headers?.Authorization === `Bearer ${agyApiKey}`) {
          return {
            statusCode: 200,
            body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] },
          };
        }
        return { statusCode: 404, body: {} };
      },
    });
    t.after(() => service.dispose());

    const router = createQuotaRouter(service);
    const { baseUrl } = await startTestApp(t, router);

    // 1. AGY official standby MUST return 400 QUOTA_STANDBY_REFRESH_UNSUPPORTED without calling CLI or mutating keychain!
    const officialBefore = mem.map.get('gemini:antigravity-unified');
    const rejected = await httpJson(`${baseUrl}/api/quota/accounts/${agyStandbyOfficial.account.id}/refresh`, {
      method: 'POST',
      body: { provider: 'agy' },
    });
    assert.equal(rejected.status, 400);
    assert.equal((rejected.body.error as { code: string }).code, 'QUOTA_STANDBY_REFRESH_UNSUPPORTED');
    assert.match((rejected.body.error as { message: string }).message, /AGY 官方备用号需切到该号后才能查最新额度/);
    assert.equal(execCount, 0);
    assert.equal(mem.map.get('gemini:antigravity-unified'), officialBefore);

    // 2. AGY API standby MUST succeed purely via HTTP balance probe without calling `agy` CLI!
    const apiRes = await httpJson(`${baseUrl}/api/quota/accounts/${agyStandbyApi.account.id}/refresh`, {
      method: 'POST',
      body: { provider: 'agy' },
    });
    assert.equal(apiRes.status, 200);
    const apiBody = apiRes.body as unknown as QuotaRefreshAccountResponse;
    assert.equal(apiBody.account.cachedQuota?.status, 'ok');
    assert.equal(apiBody.account.cachedQuota?.balances[0]?.display, '¥88.00');
    assert.equal(execCount, 0);
    assert.equal(mem.map.get('gemini:antigravity-unified'), officialBefore);
  });

  it('never falls back to reading live CLI files when standby official token is missing, and preserves sanitized group.description/balance.note/errorMessage in cachedQuota', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3510-no-fallback-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    // Standby B has ONLY refresh_token (no access_token); Active A has live access_token on disk.
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-b-refresh-only', refresh_token: `ref-${randomUUID()}` } }),
      { mode: 0o600 },
    );
    const standbyB = await vault.captureCurrentLogin({ provider: 'codex', label: 'Standby Refresh-Only' });

    const liveTokenA = `live-tok-a-${randomUUID()}`;
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-a-live', access_token: liveTokenA } }),
      { mode: 0o600 },
    );
    const activeA = await vault.captureCurrentLogin({ provider: 'codex', label: 'Active Live A' });

    let fetchCount = 0;
    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-nofb' },
      isCommandInstalled: () => true,
      fetchJson: async () => {
        fetchCount += 1;
        return {
          statusCode: 200,
          body: { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18000 } } },
        };
      },
    });
    t.after(() => service.dispose());

    // Refreshing standby B MUST NOT read live auth.json or call fetchJson with Active A's token!
    const refreshedB = await service.refreshAccount(standbyB.account.id, { provider: 'codex' });
    assert.equal(fetchCount, 0, 'Standby without access_token must never read live auth.json');
    assert.equal(refreshedB.account.cachedQuota?.status, 'auth_expired');
    assert.ok(refreshedB.account.cachedQuota?.errorMessage);

    // Verify cleanSnapshot preserves group.description, balance.note, endpoint, errorMessage while redacting secrets.
    await vault.saveAccountQuotaSnapshot!({
      provider: 'codex',
      accountId: activeA.account.id,
      identityKey: activeA.account.identityKey,
      snapshot: {
        status: 'ok',
        planLabel: 'Pro',
        endpoint: 'chatgpt.com',
        groups: [{
          name: 'Gemini Models',
          description: `Models: gemini-2.5-pro (${liveTokenA})`,
          windows: [{ id: 'w1', label: '5h', remainingPercent: 80, usedPercent: 20, resetAt: null }],
        }],
        balances: [{ currency: 'CREDITS', amount: 12, display: '12', note: 'Credits' }],
        lowestRemainingPercent: 80,
        capturedAt: new Date().toISOString(),
        errorMessage: null,
      },
    });
    const pool = await vault.getProviderPoolState('codex');
    const savedA = pool.accounts.find((a) => a.id === activeA.account.id);
    assert.equal(savedA?.cachedQuota?.endpoint, 'chatgpt.com');
    assert.equal(savedA?.cachedQuota?.balances[0]?.note, 'Credits');
    assert.ok(savedA?.cachedQuota?.groups[0]?.description?.includes('gemini-2.5-pro'));
    assert.ok(!savedA?.cachedQuota?.groups[0]?.description?.includes(liveTokenA));
  });
});

describe('v3.5.10 Requirement 2: Auto-reopen on switch & background idle watcher with 2-tick debounce', () => {
  it('immediately reopens idle PTYs on activateAccount, createApiAccount(activate:true), and officialLogin without interrupting busy/draft/locked PTYs or failing the switch', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3510-autoreopen-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cwd = path.join(homeDir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir, PATH: '/usr/bin:/bin' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    // Create two accounts A (active) and B (standby) with a valid bundled official model in config.toml.
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-5"\n', { mode: 0o600 });
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-a', access_token: `tok-a-${randomUUID()}` } }),
      { mode: 0o600 },
    );
    const accA = await vault.captureCurrentLogin({ provider: 'codex', label: 'Codex A' });

    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-b', access_token: `tok-b-${randomUUID()}` } }),
      { mode: 0o600 },
    );
    const accB = await vault.captureCurrentLogin({ provider: 'codex', label: 'Codex B' });
    await vault.activateAccount({ provider: 'codex', accountId: accA.account.id });

    // Prepare real readable transcript files for preflight compatibility checks.
    const fakeCodexCli = path.join(homeDir, 'fake-codex-cli.cjs');
    fs.writeFileSync(
      fakeCodexCli,
      [
        "if (process.argv.slice(2).join(' ') === 'debug models --bundled')",
        "  console.log(JSON.stringify({ models: [{ slug: 'gpt-5', visibility: 'list' }] }));",
        "else if (process.argv.slice(2).join(' ') === '--no-daemon resume --help')",
        "  console.log('--no-daemon -m, --model');",
        'else process.exit(0);',
      ].join('\n'),
    );
    const transcripts = new Map<string, string>();
    for (const sid of ['sess-idle', 'sess-busy', 'sess-draft', 'sess-locked']) {
      const file = path.join(homeDir, `${sid}.jsonl`);
      fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id: sid, model_provider: 'openai' } }) + '\n');
      transcripts.set(sid, file);
    }

    const livePtys = new Map<string, PtySessionEntry>([
      ['pty-idle', makeFakePtyEntry({
        ptyKey: 'pty-idle', provider: 'codex', sessionId: 'sess-idle', cwd,
        quotaAccountId: accA.account.id, quotaIdentityKey: accA.account.identityKey, quotaAccountRevision: 1,
      })],
      ['pty-busy', makeFakePtyEntry({
        ptyKey: 'pty-busy', provider: 'codex', sessionId: 'sess-busy', cwd,
        quotaAccountId: accA.account.id, quotaIdentityKey: accA.account.identityKey, quotaAccountRevision: 1,
      })],
      ['pty-draft', makeFakePtyEntry({
        ptyKey: 'pty-draft', provider: 'codex', sessionId: 'sess-draft', cwd,
        hasUnsubmittedUserInput: true,
        quotaAccountId: accA.account.id, quotaIdentityKey: accA.account.identityKey, quotaAccountRevision: 1,
      })],
      ['pty-locked', makeFakePtyEntry({
        ptyKey: 'pty-locked', provider: 'codex', sessionId: 'sess-locked', cwd,
        externalLockDetected: true,
        quotaAccountId: accA.account.id, quotaIdentityKey: accA.account.identityKey, quotaAccountRevision: 1,
      })],
    ]);

    const reopenedLog: string[] = [];
    let busyKeys = new Set<string>(['pty-busy']);
    let forceFailKeys = new Set<string>();

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-auto' },
      isCommandInstalled: () => true,
      autoReopenPollIntervalMs: 30,
      autoReopenIdleDebounceTicks: 2,
      fetchJson: async () => ({
        statusCode: 200,
        body: { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } } },
      }),
      sessionsDeps: {
        listLivePtys: () => livePtys.entries(),
        isPtyBusy: (entry) => busyKeys.has(entry.ptyKey),
        isPtyTyping: () => false,
        resolveTranscriptPath: (_provider, sessionId) => transcripts.get(sessionId) ?? null,
        stopAndRespawnPty: async (oldEntry, input) => {
          reopenedLog.push(input.ptyKey);
          if (forceFailKeys.has(input.ptyKey)) {
            return { ok: false, incompatible: true, message: 'synthetic incompatible resume' };
          }
          const launch = vault.getLaunchEnv('codex');
          const replacement = makeFakePtyEntry({
            ptyKey: input.ptyKey,
            provider: 'codex',
            sessionId: input.sessionId,
            cwd: input.cwd,
            quotaAccountId: launch.accountId,
            quotaIdentityKey: launch.identityKey,
            quotaAccountRevision: launch.revision,
          });
          // Ensure distinct pty object reference from oldEntry.
          assert.notEqual(replacement.pty, oldEntry.pty);
          livePtys.set(input.ptyKey, replacement);
          return { ok: true };
        },
        shellDependencies: {
          resolveProviderSessionId: (v: string) => v,
          resolveCodexCommandLine: () => [process.execPath, fakeCodexCli],
        } as unknown as ShellWebSocketDependencies,
      },
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        spawnLoginProcess: (req) => {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
          const handle: OfficialLoginProcessHandle = {
            pid: 99999,
            stdout,
            stderr,
            stdin,
            onExit: (l) => exitListeners.push(l),
            onError: () => {},
            killTree: () => {},
          };
          setTimeout(() => {
            stdout.write('Open https://auth.openai.com/oauth/authorize?state=s-auto\n');
            fs.writeFileSync(
              path.join(req.env.CODEX_HOME!, 'auth.json'),
              JSON.stringify({ tokens: { account_id: 'ws-official-new', access_token: `tok-new-${randomUUID()}` } }),
              { mode: 0o600 },
            );
            for (const l of exitListeners.splice(0)) l(0, null);
          }, 15);
          return handle;
        },
      },
    });
    t.after(() => service.dispose());

    // 1. Switch A -> B: pty-idle MUST reopen immediately; busy/draft/locked MUST be untouched.
    const activated: QuotaActivateAccountResponse = await service.activateAccount(accB.account.id, {
      provider: 'codex',
    });
    assert.equal(activated.ok, true);
    assert.equal(
      activated.autoReopen?.summary.reopened,
      1,
      `Unexpected autoReopen results: ${JSON.stringify(activated.autoReopen?.results)}`,
    );
    assert.deepEqual(reopenedLog, ['pty-idle']);
    assert.equal(activated.sessions.idleReopenableCount, 0);
    assert.equal(activated.sessions.busyCount, 1);
    assert.equal(activated.sessions.draftCount, 1);
    assert.equal(activated.sessions.nonResumableCount, 1);
    assert.equal(livePtys.get('pty-idle')?.quotaAccountId, accB.account.id);
    assert.equal(livePtys.get('pty-busy')?.quotaAccountId, accA.account.id);

    // 2. Background watcher 2-tick debounce:
    //    Flip pty-busy idle for ~1 tick (20ms), then busy again -> MUST NOT reopen!
    busyKeys.delete('pty-busy');
    await new Promise((r) => setTimeout(r, 20));
    busyKeys.add('pty-busy');
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(reopenedLog, ['pty-idle'], 'Brief 1-tick idle blip must NOT trigger background reopen');

    //    Now keep pty-busy genuinely idle for >= 2 ticks -> MUST auto-reopen in background!
    busyKeys.delete('pty-busy');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(reopenedLog, ['pty-idle', 'pty-busy']);
    assert.equal(livePtys.get('pty-busy')?.quotaAccountId, accB.account.id);

    // 3. Single failure / incompatible in background watcher MUST enter ignore-set (NO infinite retry loop!).
    forceFailKeys.add('pty-draft');
    livePtys.get('pty-draft')!.hasUnsubmittedUserInput = false;
    await new Promise((r) => setTimeout(r, 180));
    const draftAttemptsAfterFirstFail = reopenedLog.filter((k) => k === 'pty-draft').length;
    assert.equal(draftAttemptsAfterFirstFail, 1, 'Failed/incompatible PTY must be attempted only once per switch round');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(
      reopenedLog.filter((k) => k === 'pty-draft').length,
      1,
      'Ignored PTY must NEVER be retried in an infinite loop',
    );
    forceFailKeys.clear();

    // 4. Adding a new API account while accB is active saves as standby (without interrupting PTYs);
    //    explicitly activating it overwrites old watcher and immediately auto-reopens idle PTYs!
    const createdApi = await service.createApiAccount({
      provider: 'codex',
      label: 'Codex API New',
      baseUrl: 'https://api.example.test/v1',
      apiKey: `sk-api-${randomUUID()}`,
      model: 'gpt-5',
      activate: true,
    });
    assert.equal(createdApi.ok, true);
    assert.equal(createdApi.account.isActive, false, 'adding API account while active exists keeps standby');
    assert.equal(livePtys.get('pty-idle')?.quotaAccountId, accB.account.id);

    const activatedApi = await service.activateAccount(createdApi.account.id, { provider: 'codex' });
    assert.equal(activatedApi.ok, true);
    assert.ok((activatedApi.autoReopen?.summary.reopened ?? 0) >= 2, 'idle PTYs should reopen when activating new API account');
    assert.equal(livePtys.get('pty-idle')?.quotaAccountId, createdApi.account.id);

    // 5. Isolated Codex officialLogin adds new official account as standby while API account is active,
    //    and activating it strips API base URL while preserving safe official model and auto-reopening idle PTYs!
    const loginFlow: QuotaOfficialLoginFlowSnapshot = await service.startOfficialLogin({ provider: 'codex' });
    assert.equal(loginFlow.state, 'completed');
    assert.equal(loginFlow.account?.isActive, false);
    assert.equal(livePtys.get('pty-idle')?.quotaAccountId, createdApi.account.id);

    const activatedOfficial = await service.activateAccount(loginFlow.account!.id, { provider: 'codex' });
    assert.equal(activatedOfficial.ok, true);
    const postLoginConfig = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
    assert.match(postLoginConfig, /model = "gpt-5"/);
    assert.doesNotMatch(postLoginConfig, /openai_base_url|api\.example\.test/);
    assert.ok((activatedOfficial.autoReopen?.summary.reopened ?? 0) >= 2, 'activating official account must auto-reopen idle PTYs');
    assert.equal(livePtys.get('pty-idle')?.quotaAccountId, loginFlow.account?.id);

    // 6. dispose() cleanly stops any pending background watcher.
    livePtys.get('pty-busy')!.quotaAccountId = 'stale-account';
    livePtys.get('pty-busy')!.quotaAccountRevision = 0;
    busyKeys.add('pty-busy');
    await service.activateAccount(accA.account.id, { provider: 'codex' });
    service.dispose();
    const countBeforeDispose = reopenedLog.length;
    busyKeys.delete('pty-busy');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(reopenedLog.length, countBeforeDispose, 'No background reopen may fire after service.dispose()');
  });

  it('serves live sessions on getQuota(refresh=false) cache hits after switch & auto-reopen with strictly 1 upstream collector call', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3510-cache-sessions-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cwd = path.join(homeDir, 'workspace');
    fs.mkdirSync(cwd, { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir, PATH: '/usr/bin:/bin' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'linux', env }, mem.ring);

    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "gpt-5"\n', { mode: 0o600 });
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-a', access_token: `tok-a-${randomUUID()}` } }),
      { mode: 0o600 },
    );
    const accA = await vault.captureCurrentLogin({ provider: 'codex', label: 'Codex A' });

    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-b', access_token: `tok-b-${randomUUID()}` } }),
      { mode: 0o600 },
    );
    const accB = await vault.captureCurrentLogin({ provider: 'codex', label: 'Codex B' });
    await vault.activateAccount({ provider: 'codex', accountId: accA.account.id });

    const fakeCodexCli = path.join(homeDir, 'fake-codex-cli.cjs');
    fs.writeFileSync(
      fakeCodexCli,
      [
        "if (process.argv.slice(2).join(' ') === 'debug models --bundled')",
        "  console.log(JSON.stringify({ models: [{ slug: 'gpt-5', visibility: 'list' }] }));",
        "else if (process.argv.slice(2).join(' ') === '--no-daemon resume --help')",
        "  console.log('--no-daemon -m, --model');",
        'else process.exit(0);',
      ].join('\n'),
    );
    const transcriptFile = path.join(homeDir, 'sess-busy.jsonl');
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'sess-busy', model_provider: 'openai' } }) + '\n',
    );

    const livePtys = new Map<string, PtySessionEntry>([
      ['pty-busy', makeFakePtyEntry({
        ptyKey: 'pty-busy',
        provider: 'codex',
        sessionId: 'sess-busy',
        cwd,
        quotaAccountId: accA.account.id,
        quotaIdentityKey: accA.account.identityKey,
        quotaAccountRevision: 1,
      })],
    ]);
    const busyKeys = new Set<string>(['pty-busy']);
    let forceIncompatible = false;
    let upstreamCalls = 0;

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-local' },
      getLocalNodeName: () => 'Local Mac',
      getLocalPlatform: () => 'linux',
      isCommandInstalled: (names) => names.includes('codex'),
      readSystemProxy: async () => null,
      fetchJson: async () => {
        upstreamCalls += 1;
        return {
          statusCode: 200,
          body: {
            plan_type: 'plus',
            rate_limit: {
              primary_window: { used_percent: 25, limit_window_seconds: 18000, reset_at: 1800000000 },
            },
          },
        };
      },
      autoReopenPollIntervalMs: 30,
      autoReopenIdleDebounceTicks: 2,
      autoReopenMaxDurationMs: 5_000,
      sessionsDeps: {
        listLivePtys: () => livePtys.entries(),
        isPtyBusy: (entry) => busyKeys.has(entry.ptyKey),
        isPtyTyping: () => false,
        resolveTranscriptPath: () => transcriptFile,
        stopAndRespawnPty: async (oldEntry, input) => {
          if (forceIncompatible) {
            return { ok: false, incompatible: true, message: 'synthetic incompatible resume' };
          }
          const launch = vault.getLaunchEnv('codex');
          const replacement = makeFakePtyEntry({
            ptyKey: input.ptyKey,
            provider: 'codex',
            sessionId: input.sessionId,
            cwd: input.cwd,
            quotaAccountId: launch.accountId,
            quotaIdentityKey: launch.identityKey,
            quotaAccountRevision: launch.revision,
          });
          assert.notEqual(replacement.pty, oldEntry.pty);
          livePtys.set(input.ptyKey, replacement);
          return { ok: true };
        },
        shellDependencies: {
          resolveProviderSessionId: (v: string) => v,
          resolveCodexCommandLine: () => [process.execPath, fakeCodexCli],
        } as unknown as ShellWebSocketDependencies,
      },
    });
    t.after(() => service.dispose());

    // 1. Switch to B while pty-busy is busy -> returns immediate local snapshot (0 upstream calls inside lock),
    //    then a single outside-lock refresh warms local:codex cache with strictly 1 upstream call.
    const switched = await service.activateAccount(accB.account.id, { provider: 'codex' });
    assert.equal(switched.ok, true);
    assert.equal(switched.snapshot.stale, true);
    assert.equal(upstreamCalls, 0, 'activateAccount must return local snapshot without blocking on upstream');
    assert.equal(switched.sessions.busyCount, 1);
    assert.equal(switched.sessions.staleCount, 1);
    assert.equal(switched.sessions.autoReopenActive, true, 'watcher should report autoReopenActive=true while busy');

    const refreshed = await service.getQuota({ scope: 'local', refresh: true, provider: 'codex' });
    assert.equal(refreshed.cached, false);
    assert.equal(upstreamCalls, 1, 'single post-switch refresh warms cache with exactly 1 upstream call');

    // 2. Repeated silent-style polls (refresh: false) while busy MUST hit cache (0 extra upstream calls)
    //    and return live sessions counts.
    const poll1 = await service.getQuota({ scope: 'local', refresh: false, provider: 'codex' });
    const poll2 = await service.getQuota({ scope: 'local', refresh: false, provider: 'codex' });
    assert.equal(poll1.cached, true);
    assert.equal(poll2.cached, true);
    assert.equal(upstreamCalls, 1, 'refresh=false polls must NOT re-call upstream collector');
    assert.equal(poll1.items[0]?.accountPool?.sessions?.busyCount, 1);
    assert.equal(poll2.items[0]?.accountPool?.sessions?.staleCount, 1);
    assert.equal(poll2.items[0]?.accountPool?.sessions?.autoReopenActive, true);

    // 3. Even a mid-state transition (busy -> draft) is reflected live on cache hit with 0 upstream calls!
    busyKeys.delete('pty-busy');
    livePtys.get('pty-busy')!.hasUnsubmittedUserInput = true;
    const pollDraft = await service.getQuota({ scope: 'local', refresh: false, provider: 'codex' });
    assert.equal(pollDraft.cached, true);
    assert.equal(upstreamCalls, 1);
    assert.equal(pollDraft.items[0]?.accountPool?.sessions?.busyCount, 0);
    assert.equal(pollDraft.items[0]?.accountPool?.sessions?.draftCount, 1);
    assert.equal(pollDraft.items[0]?.accountPool?.sessions?.staleCount, 1);
    assert.equal(pollDraft.items[0]?.accountPool?.sessions?.autoReopenActive, true);

    // 4. RC2 W4C race: Clear draft -> immediately poll inside the 2-tick debounce window
    //    where busy=0, draft=0, idle=1 -> autoReopenActive MUST stay true so UI keeps polling!
    livePtys.get('pty-busy')!.hasUnsubmittedUserInput = false;
    const pollDebounce = await service.getQuota({ scope: 'local', refresh: false, provider: 'codex' });
    assert.equal(pollDebounce.cached, true);
    assert.equal(upstreamCalls, 1);
    assert.equal(pollDebounce.items[0]?.accountPool?.sessions?.busyCount, 0);
    assert.equal(pollDebounce.items[0]?.accountPool?.sessions?.draftCount, 0);
    assert.equal(pollDebounce.items[0]?.accountPool?.sessions?.idleReopenableCount, 1);
    assert.equal(
      pollDebounce.items[0]?.accountPool?.sessions?.autoReopenActive,
      true,
      'autoReopenActive must remain true during 2-tick debounce window (busy=0, draft=0, idle=1)',
    );

    // 5. Wait for background watcher to auto-reopen after 2 idle ticks without clearing quota cache ->
    //    next refresh=false poll STILL hits cache (upstreamCalls stays strictly 1!) and sees staleCount=0 + autoReopenActive=false!
    const deadline = Date.now() + 1500;
    while (livePtys.get('pty-busy')?.quotaAccountId !== accB.account.id && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(livePtys.get('pty-busy')?.quotaAccountId, accB.account.id);

    const pollAfterReopen = await service.getQuota({ scope: 'local', refresh: false, provider: 'codex' });
    assert.equal(pollAfterReopen.cached, true, 'background auto-reopen must keep warm quota cache intact');
    assert.equal(upstreamCalls, 1, 'total upstream collector calls across switch + polls + auto-reopen must remain strictly 1');
    assert.equal(pollAfterReopen.items[0]?.accountPool?.sessions?.staleCount, 0);
    assert.equal(pollAfterReopen.items[0]?.accountPool?.sessions?.busyCount, 0);
    assert.equal(pollAfterReopen.items[0]?.accountPool?.sessions?.draftCount, 0);
    assert.equal(
      pollAfterReopen.items[0]?.accountPool?.sessions?.autoReopenActive,
      false,
      'autoReopenActive must turn false immediately once background reopen completes',
    );

    // 6. When watcher fails/incompatible and enters ignore-set -> watcher stops and autoReopenActive turns false!
    forceIncompatible = true;
    busyKeys.add('pty-busy');
    const switchedBack = await service.activateAccount(accA.account.id, { provider: 'codex' });
    assert.equal(switchedBack.sessions.autoReopenActive, true);
    busyKeys.delete('pty-busy');
    const ignoreDeadline = Date.now() + 1500;
    let pollAfterIgnored = await service.getQuota({ scope: 'local', refresh: false, provider: 'codex' });
    while (pollAfterIgnored.items[0]?.accountPool?.sessions?.autoReopenActive !== false && Date.now() < ignoreDeadline) {
      await new Promise((r) => setTimeout(r, 20));
      pollAfterIgnored = await service.getQuota({ scope: 'local', refresh: false, provider: 'codex' });
    }
    assert.equal(pollAfterIgnored.items[0]?.accountPool?.sessions?.staleCount, 1);
    assert.equal(
      pollAfterIgnored.items[0]?.accountPool?.sessions?.autoReopenActive,
      false,
      'autoReopenActive must turn false once watcher stops after adding failed/incompatible PTY to ignore-set',
    );
  });
});
