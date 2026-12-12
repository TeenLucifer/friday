import assert from 'node:assert/strict';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import express from 'express';

import {
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
  collectGeminiQuota,
  collectOpenCodeQuota,
  collectPiQuota,
  createQuotaModule,
  createQuotaService,
  defaultFetchJson,
  defaultReadTextFile,
  normalizeAggregatedQuotaItems,
  parseFiniteNumber,
  type ProviderQuotaSnapshot,
  type QuotaCollectorContext,
  type QuotaResponse,
} from '@/modules/quota/index.js';

const FIXED_NOW = new Date('2026-12-07T06:00:00.000Z');

function baseCtx(overrides: Partial<QuotaCollectorContext> = {}): QuotaCollectorContext {
  return {
    nodeId: 'local',
    nodeName: 'Dev MacBook',
    platform: 'darwin',
    homeDir: '/mock-home',
    now: () => FIXED_NOW,
    isCommandInstalled: () => true,
    ...overrides,
  };
}

function listenServer(server: http.Server): Promise<number> {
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

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

describe('Coding Agent Quota collectors', () => {
  it('collectAgyQuota parses real agy usage --json groups/buckets and handles unconfigured/auth errors', async () => {
    const sampleStdout = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Models within this group: Gemini 4 Neon',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.792185,
                  reset_time: '2026-12-13T04:19:07Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.86598,
                  reset_time: '2026-12-07T06:51:54Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.97697,
                  reset_time: '2026-12-14T03:39:51Z',
                },
              ],
            },
          ],
        },
      },
    });

    const okSnap = await collectAgyQuota(
      baseCtx({
        execCommand: async (cmd, args) => {
          assert.equal(cmd, 'agy');
          assert.deepEqual(args, ['usage', '--json']);
          return { stdout: sampleStdout, stderr: '' };
        },
      }),
    );

    assert.equal(okSnap.status, 'ok');
    assert.equal(okSnap.installed, true);
    assert.equal(okSnap.provider, 'agy');
    assert.equal(okSnap.groups.length, 2);
    // 5h window ordered before weekly
    assert.equal(okSnap.groups[0]?.windows[0]?.id, 'gemini-5h');
    assert.equal(okSnap.groups[0]?.windows[0]?.remainingPercent, 86.6);
    assert.equal(okSnap.groups[0]?.windows[0]?.usedPercent, 13.4);
    assert.equal(okSnap.groups[0]?.windows[1]?.id, 'gemini-weekly');
    assert.equal(okSnap.groups[0]?.windows[1]?.remainingPercent, 79.2);
    assert.equal(okSnap.lowestRemainingPercent, 79.2);

    const missingSnap = await collectAgyQuota(
      baseCtx({
        execCommand: async () => {
          const err = new Error('spawn agy ENOENT') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        },
      }),
    );
    assert.equal(missingSnap.status, 'unconfigured');
    assert.equal(missingSnap.installed, false);
    assert.equal(missingSnap.lowestRemainingPercent, null);

    let spawnCalled = false;
    const probeUninstalledSnap = await collectAgyQuota(
      baseCtx({
        isCommandInstalled: () => false,
        execCommand: async () => {
          spawnCalled = true;
          return { stdout: '', stderr: '' };
        },
      }),
    );
    assert.equal(spawnCalled, false);
    assert.equal(probeUninstalledSnap.installed, false);
    assert.equal(probeUninstalledSnap.status, 'unconfigured');

    const authExpiredSnap = await collectAgyQuota(
      baseCtx({
        execCommand: async () => {
          const err = new Error('Please login first') as NodeJS.ErrnoException & { stderr?: string };
          err.stderr = 'unauthenticated';
          throw err;
        },
      }),
    );
    assert.equal(authExpiredSnap.status, 'auth_expired');
  });

  it('collectCodexQuota queries WHAM usage without leaking tokens and falls back to session jsonl rate_limits', async () => {
    const secretToken = 'codex-super-secret-jwt-token-do-not-leak';
    const rawAccountId = 'acct-secret-1234567890';
    let capturedAuthHeader = '';
    let capturedAccountHeader = '';

    const primarySnap = await collectCodexQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          assert.ok(filePath.endsWith('.codex/auth.json') || filePath.endsWith('.codex\\auth.json'));
          return JSON.stringify({
            auth_mode: 'chatgpt',
            tokens: {
              access_token: secretToken,
              account_id: rawAccountId,
            },
          });
        },
        fetchJson: async (url, opts) => {
          assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage');
          capturedAuthHeader = opts?.headers?.Authorization ?? '';
          capturedAccountHeader = opts?.headers?.['ChatGPT-Account-Id'] ?? '';
          return {
            statusCode: 200,
            body: {
              plan_type: 'pro',
              rate_limit: {
                primary_window: {
                  used_percent: 5,
                  limit_window_seconds: 604800,
                  reset_at: 1797157410,
                },
                secondary_window: {
                  used_percent: 18.5,
                  limit_window_seconds: 18000,
                  reset_at: 1796635000,
                },
              },
              credits: {
                has_credits: true,
                unlimited: false,
                balance: '37186.5582',
              },
            },
          };
        },
      }),
    );

    assert.equal(capturedAuthHeader, `Bearer ${secretToken}`);
    assert.equal(capturedAccountHeader, rawAccountId);
    assert.equal(primarySnap.status, 'ok');
    assert.equal(primarySnap.source, 'codex-wham-api');
    assert.equal(primarySnap.planLabel, 'Pro');
    assert.equal(primarySnap.stale, undefined);
    assert.ok(primarySnap.accountFingerprint && primarySnap.accountFingerprint.length === 12);
    assert.equal(primarySnap.lowestRemainingPercent, 81.5);
    assert.equal(primarySnap.balances[0]?.display, '37,186.56');
    // Verify zero credential leakage
    const serialized = JSON.stringify(primarySnap);
    assert.equal(serialized.includes(secretToken), false);
    assert.equal(serialized.includes(rawAccountId), false);

    // Fallback when WHAM returns 401 -> reads latest session jsonl `rate_limits` with `stale: true`
    const fallbackSnap = await collectCodexQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('auth.json')) {
            return JSON.stringify({
              tokens: { access_token: secretToken, account_id: rawAccountId },
            });
          }
          return [
            '{"type":"event_msg","payload":{"type":"other"}}',
            JSON.stringify({
              type: 'event_msg',
              payload: {
                type: 'token_count',
                rate_limits: {
                  plan_type: 'pro',
                  primary: { used_percent: 12, window_minutes: 10080, resets_at: 1797157410 },
                  credits: { has_credits: true, unlimited: false, balance: '1200.5' },
                },
              },
            }),
          ].join('\n');
        },
        fetchJson: async () => ({ statusCode: 401, body: { detail: 'expired' } }),
        findRecentCodexSessionFiles: async () => ['/mock-home/.codex/sessions/rollout-1.jsonl'],
      }),
    );

    assert.equal(fallbackSnap.status, 'ok');
    assert.equal(fallbackSnap.source, 'codex-session-log');
    assert.equal(fallbackSnap.stale, true);
    assert.equal(fallbackSnap.lowestRemainingPercent, 88);
    assert.equal(fallbackSnap.balances[0]?.amount, 1200.5);
    assert.equal(JSON.stringify(fallbackSnap).includes(secretToken), false);
  });

  it('collectClaudeQuota handles DeepSeek balance, Anthropic OAuth usage, and graceful OneAPI unsupported fallback', async () => {
    const deepseekSecret = 'sk-deepseek-secret-key-99999';
    const deepseekSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
                ANTHROPIC_AUTH_TOKEN: deepseekSecret,
                ANTHROPIC_MODEL: 'deepseek-flash',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async (url) => {
          assert.equal(url, 'https://api.deepseek.com/user/balance');
          return {
            statusCode: 200,
            body: {
              is_available: true,
              balance_infos: [{ currency: 'CNY', total_balance: '51.89' }],
            },
          };
        },
      }),
    );

    assert.equal(deepseekSnap.status, 'ok');
    assert.equal(deepseekSnap.planLabel, 'DeepSeek');
    assert.equal(deepseekSnap.endpoint, 'api.deepseek.com');
    assert.equal(deepseekSnap.balances[0]?.display, '¥51.89');
    assert.equal(deepseekSnap.balances[0]?.note, 'deepseek-flash');
    assert.equal(JSON.stringify(deepseekSnap).includes(deepseekSecret), false);

    // Official Anthropic OAuth
    const oauthSecret = 'sk-ant-oat01-secret-token';
    const oauthSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('.credentials.json')) {
            return JSON.stringify({ claudeAiOauth: { accessToken: oauthSecret } });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async (url, opts) => {
          assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
          assert.equal(opts?.headers?.['anthropic-beta'], 'oauth-2025-04-20');
          return {
            statusCode: 200,
            body: {
              five_hour: { utilization: 25, resets_at: '2026-12-07T10:00:00Z' },
              seven_day: { utilization: 40, resets_at: '2026-12-14T00:00:00Z' },
            },
          };
        },
      }),
    );

    assert.equal(oauthSnap.status, 'ok');
    assert.equal(oauthSnap.source, 'anthropic-oauth-api');
    assert.equal(oauthSnap.lowestRemainingPercent, 60);
    assert.equal(oauthSnap.groups[0]?.windows.length, 2);
    assert.equal(JSON.stringify(oauthSnap).includes(oauthSecret), false);

    // Custom OneAPI gateway returning 403 -> degrades gracefully to `unsupported` without errorMessage
    const gatewaySnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://gateway.example.com',
                ANTHROPIC_AUTH_TOKEN: 'sk-oneapi-secret',
                ANTHROPIC_MODEL: 'claude-sonnet-4-5',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async () => ({ statusCode: 403, body: { error: 'forbidden' } }),
      }),
    );

    assert.equal(gatewaySnap.status, 'unsupported');
    assert.equal(gatewaySnap.endpoint, 'gateway.example.com');
    assert.equal(gatewaySnap.planLabel, 'claude-sonnet-4-5');
    assert.equal(gatewaySnap.errorMessage, undefined);
    assert.equal(JSON.stringify(gatewaySnap).includes('sk-oneapi-secret'), false);
  });
});

describe('Quota service caching, cross-node aggregation, and Express routes', () => {
  it('caches for 3 minutes, coalesces concurrent in-flight requests, and bypasses cache on refresh=1', async () => {
    let clockMs = Date.parse('2026-12-07T06:00:00.000Z');
    let collectCount = 0;

    const service = createQuotaService({
      cacheTtlMs: 3 * 60 * 1000,
      now: () => new Date(clockMs),
      collectLocalSnapshots: async (ctx) => {
        collectCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return [
          {
            provider: 'agy',
            displayName: 'AGY',
            nodeId: ctx.nodeId,
            nodeName: ctx.nodeName,
            platform: ctx.platform,
            installed: true,
            status: 'ok',
            source: 'agy-cli',
            groups: [
              {
                name: 'Gemini Models',
                windows: [
                  {
                    id: 'gemini-5h',
                    label: '5h 额度',
                    remainingPercent: 80,
                    usedPercent: 20,
                    resetAt: '2026-12-07T08:00:00.000Z',
                  },
                ],
              },
            ],
            balances: [],
            lowestRemainingPercent: 80,
            fetchedAt: new Date(clockMs).toISOString(),
          },
        ];
      },
    });

    // Two concurrent calls coalesce into a single collector run.
    const [r1, r2] = await Promise.all([
      service.getQuota({ scope: 'local' }),
      service.getQuota({ scope: 'local' }),
    ]);
    assert.equal(collectCount, 1);
    assert.equal(r1.cached, false);
    assert.equal(r2.cached, false);

    // Subsequent call within 3 minutes hits cache.
    clockMs += 60 * 1000;
    const r3 = await service.getQuota({ scope: 'local' });
    assert.equal(collectCount, 1);
    assert.equal(r3.cached, true);

    // Explicit refresh bypasses cache.
    const r4 = await service.getQuota({ scope: 'local', refresh: true });
    assert.equal(collectCount, 2);
    assert.equal(r4.cached, false);

    // Advancing clock beyond 3 minutes expires cache.
    clockMs += 4 * 60 * 1000;
    const r5 = await service.getQuota({ scope: 'local' });
    assert.equal(collectCount, 3);
    assert.equal(r5.cached, false);
  });

  it('aggregates remote node via GET /api/quota?scope=all and preserves all AGY/Codex/Claude cards per node even with shared accounts', async () => {
    const remoteToken = 'win-node-secret-token-12345';
    let capturedRemoteToken = '';

    const remoteApp = express();
    remoteApp.get('/api/quota', (req, res) => {
      capturedRemoteToken = String(req.headers['x-node-token'] ?? '');
      const payload: QuotaResponse = {
        items: [
          {
            provider: 'agy',
            displayName: 'AGY',
            nodeId: 'local',
            nodeName: 'DESKTOP-TAC2FP7',
            platform: 'win32',
            installed: true,
            status: 'ok',
            source: 'agy-cli',
            groups: [
              {
                name: 'Gemini Models',
                windows: [
                  {
                    id: 'gemini-5h',
                    label: '5h 额度',
                    remainingPercent: 86,
                    usedPercent: 14,
                    resetAt: '2026-12-07T06:51:54.000Z',
                  },
                ],
              },
            ],
            balances: [],
            lowestRemainingPercent: 86,
            fetchedAt: FIXED_NOW.toISOString(),
          },
          {
            provider: 'codex',
            displayName: 'Codex',
            nodeId: 'local',
            nodeName: 'DESKTOP-TAC2FP7',
            platform: 'win32',
            installed: true,
            status: 'ok',
            source: 'codex-session-log',
            planLabel: 'Pro',
            accountFingerprint: 'shared-codex-fp',
            stale: true,
            groups: [
              {
                name: 'Codex Pro',
                windows: [
                  {
                    id: 'primary',
                    label: '周额度',
                    remainingPercent: 95,
                    usedPercent: 5,
                    resetAt: '2026-12-13T00:00:00.000Z',
                  },
                ],
              },
            ],
            balances: [],
            lowestRemainingPercent: 95,
            fetchedAt: FIXED_NOW.toISOString(),
          },
          {
            provider: 'claude',
            displayName: 'Claude',
            nodeId: 'local',
            nodeName: 'DESKTOP-TAC2FP7',
            platform: 'win32',
            installed: true,
            status: 'unsupported',
            source: 'claude-custom-gateway',
            planLabel: 'claude-sonnet-4-5',
            endpoint: 'gateway.example.com',
            accountFingerprint: 'win-oneapi-fp',
            groups: [],
            balances: [],
            lowestRemainingPercent: null,
            fetchedAt: FIXED_NOW.toISOString(),
          },
        ],
        lowestRemainingPercent: 86,
        queriedAt: FIXED_NOW.toISOString(),
        cached: false,
      };
      res.json(payload);
    });

    const remoteServer = http.createServer(remoteApp);
    const remotePort = await listenServer(remoteServer);

    const localModule = createQuotaModule({
      getLocalNodeName: () => 'MacBook Air',
      getLocalPlatform: () => 'darwin',
      now: () => FIXED_NOW,
      nodesService: {
        listStoredRemoteNodes: () => [
          {
            id: 'node-win',
            peerId: 'node-win',
            name: 'Win工作机',
            remoteHostname: 'DESKTOP-TAC2FP7',
            platform: 'win32',
            url: `http://127.0.0.1:${remotePort}`,
            token: remoteToken,
            insecureTls: true,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
          {
            id: 'node-offline',
            peerId: 'node-offline',
            name: '离线节点',
            url: 'http://127.0.0.1:1',
            token: 'offline-tok',
            insecureTls: true,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
        ],
      },
      collectLocalSnapshots: async () => [
        {
          provider: 'agy',
          displayName: 'AGY',
          nodeId: 'local',
          nodeName: 'MacBook Air',
          platform: 'darwin',
          installed: true,
          status: 'ok',
          source: 'agy-cli',
          groups: [
            {
              name: 'Gemini Models',
              windows: [
                {
                  id: 'gemini-5h',
                  label: '5h 额度',
                  remainingPercent: 87,
                  usedPercent: 13,
                  resetAt: '2026-12-07T06:51:54.000Z',
                },
              ],
            },
          ],
          balances: [],
          lowestRemainingPercent: 87,
          fetchedAt: FIXED_NOW.toISOString(),
        },
        {
          provider: 'codex',
          displayName: 'Codex',
          nodeId: 'local',
          nodeName: 'MacBook Air',
          platform: 'darwin',
          installed: true,
          status: 'ok',
          source: 'codex-wham-api',
          planLabel: 'Pro',
          accountFingerprint: 'shared-codex-fp',
          groups: [
            {
              name: 'Codex Pro',
              windows: [
                {
                  id: 'primary',
                  label: '周额度',
                  remainingPercent: 18,
                  usedPercent: 82,
                  resetAt: '2026-12-13T00:00:00.000Z',
                },
              ],
            },
          ],
          balances: [{ currency: 'CREDITS', amount: 37186.56, display: '37,186.56', note: 'Credits' }],
          lowestRemainingPercent: 18,
          fetchedAt: FIXED_NOW.toISOString(),
        },
        {
          provider: 'claude',
          displayName: 'Claude',
          nodeId: 'local',
          nodeName: 'MacBook Air',
          platform: 'darwin',
          installed: true,
          status: 'ok',
          source: 'deepseek-balance-api',
          planLabel: 'DeepSeek',
          endpoint: 'api.deepseek.com',
          accountFingerprint: 'mac-deepseek-fp',
          groups: [],
          balances: [{ currency: 'CNY', amount: 51.89, display: '¥51.89' }],
          lowestRemainingPercent: null,
          fetchedAt: FIXED_NOW.toISOString(),
        },
      ],
    });

    const hubApp = express();
    hubApp.use('/api/quota', localModule.router);
    const hubServer = http.createServer(hubApp);
    const hubPort = await listenServer(hubServer);

    try {
      const res = await fetch(`http://127.0.0.1:${hubPort}/api/quota?scope=all&refresh=1`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as QuotaResponse;

      assert.equal(capturedRemoteToken, remoteToken);
      assert.equal(body.cached, false);
      assert.equal(body.lowestRemainingPercent, 18);

      // All 3 providers (AGY / Codex / Claude) are preserved independently for BOTH Mac (`local`) and Win (`node-win`),
      // even though Mac and Win share the same AGY reset window and the same Codex `accountFingerprint`.
      assert.equal(body.items.length, 6);
      assert.deepEqual(
        body.items.map((item) => `${item.provider}:${item.nodeId}`),
        ['agy:local', 'agy:node-win', 'codex:local', 'codex:node-win', 'claude:local', 'claude:node-win'],
      );

      const agyItems = body.items.filter((item) => item.provider === 'agy');
      const codexItems = body.items.filter((item) => item.provider === 'codex');
      const claudeItems = body.items.filter((item) => item.provider === 'claude');
      assert.equal(agyItems.length, 2);
      assert.equal(agyItems[0]?.nodeId, 'local');
      assert.equal(agyItems[1]?.nodeId, 'node-win');
      assert.equal(agyItems[1]?.lowestRemainingPercent, 86);
      assert.equal(codexItems.length, 2);
      assert.equal(codexItems[0]?.nodeId, 'local');
      assert.equal(codexItems[0]?.stale, undefined);
      assert.equal(codexItems[1]?.nodeId, 'node-win');
      assert.equal(codexItems[1]?.stale, true);
      assert.equal(claudeItems.length, 2);
      assert.equal(claudeItems[0]?.endpoint, 'api.deepseek.com');
      assert.equal(claudeItems[1]?.endpoint, 'gateway.example.com');
      assert.equal(claudeItems[1]?.nodeId, 'node-win');
      assert.equal(claudeItems[1]?.platform, 'win32');

      // Remote node token must never leak into API response.
      assert.equal(JSON.stringify(body).includes(remoteToken), false);
    } finally {
      await closeServer(hubServer);
      await closeServer(remoteServer);
    }
  });

  it('normalizeAggregatedQuotaItems keeps per-node status intact across nodes, deduplicates intra-node duplicates by health/freshness, and sorts deterministically', () => {
    const localUnconfigured: ProviderQuotaSnapshot = {
      provider: 'codex',
      displayName: 'Codex',
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      installed: true,
      status: 'unconfigured',
      source: 'codex-auth',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-07T06:00:00.000Z',
    };
    const remoteWinStale: ProviderQuotaSnapshot = {
      provider: 'codex',
      displayName: 'Codex',
      nodeId: 'node-win',
      nodeName: 'Win-B',
      platform: 'win32',
      installed: true,
      status: 'ok',
      stale: true,
      source: 'codex-session-log',
      planLabel: 'Pro',
      groups: [],
      balances: [],
      lowestRemainingPercent: 90,
      fetchedAt: '2026-12-07T06:05:00.000Z',
    };
    const remoteWinFresh: ProviderQuotaSnapshot = {
      ...remoteWinStale,
      stale: undefined,
      source: 'codex-wham-api',
      lowestRemainingPercent: 85,
      fetchedAt: '2026-12-07T06:01:00.000Z',
    };
    const remoteLinuxOlder: ProviderQuotaSnapshot = {
      provider: 'agy',
      displayName: 'AGY',
      nodeId: 'node-linux',
      nodeName: 'Alpha-Linux',
      platform: 'linux',
      installed: true,
      status: 'ok',
      source: 'agy-cli',
      groups: [],
      balances: [],
      lowestRemainingPercent: 70,
      fetchedAt: '2026-12-07T05:55:00.000Z',
    };
    const remoteLinuxNewer: ProviderQuotaSnapshot = {
      ...remoteLinuxOlder,
      lowestRemainingPercent: 68,
      fetchedAt: '2026-12-07T06:02:00.000Z',
    };
    const localClaude: ProviderQuotaSnapshot = {
      provider: 'claude',
      displayName: 'Claude',
      nodeId: 'local',
      nodeName: 'Mac',
      platform: 'darwin',
      installed: true,
      status: 'ok',
      source: 'deepseek-balance-api',
      groups: [],
      balances: [],
      lowestRemainingPercent: null,
      fetchedAt: '2026-12-07T06:00:00.000Z',
    };
    const remoteWinAgy: ProviderQuotaSnapshot = {
      provider: 'agy',
      displayName: 'AGY',
      nodeId: 'node-win',
      nodeName: 'Win-B',
      platform: 'win32',
      installed: true,
      status: 'ok',
      source: 'agy-cli',
      groups: [],
      balances: [],
      lowestRemainingPercent: 75,
      fetchedAt: '2026-12-07T06:00:00.000Z',
    };

    const normalized = normalizeAggregatedQuotaItems([
      localClaude,
      remoteWinStale,
      remoteWinAgy,
      localUnconfigured,
      remoteLinuxOlder,
      remoteWinFresh,
      remoteLinuxNewer,
    ]);

    // 5 unique (nodeId, provider) pairs; local unconfigured Codex is preserved alongside Win ok Codex.
    assert.deepEqual(
      normalized.map((item) => `${item.provider}:${item.nodeId}`),
      ['agy:node-linux', 'agy:node-win', 'codex:local', 'codex:node-win', 'claude:local'],
    );
    // Intra-node tie-break on quality: non-stale `ok` beats `stale` even with earlier fetchedAt.
    const winCodex = normalized.find((item) => item.nodeId === 'node-win' && item.provider === 'codex');
    assert.equal(winCodex?.stale, undefined);
    assert.equal(winCodex?.lowestRemainingPercent, 85);
    // Intra-node tie-break on freshness: newer fetchedAt wins when quality rank is identical.
    const linuxAgy = normalized.find((item) => item.nodeId === 'node-linux' && item.provider === 'agy');
    assert.equal(linuxAgy?.lowestRemainingPercent, 68);
  });

  it('supports env overrides for Codex/Anthropic URLs, beta header, CLI dirs, DeepSeek origin, and tightened AGY auth matching', async () => {
    const requestedUrls: string[] = [];
    const requestedHeaders: Array<Record<string, string> | undefined> = [];
    const readPaths: string[] = [];

    const customEnv: NodeJS.ProcessEnv = {
      CODEX_HOME: '/tmp/custom-codex-home',
      CLAUDE_CONFIG_DIR: '/tmp/custom-claude-dir',
      FRIDAY_CODEX_USAGE_URL: 'https://codex-proxy.example.com/v1/usage',
      FRIDAY_ANTHROPIC_OAUTH_USAGE_URL: 'https://claude-proxy.example.com/oauth/usage',
      FRIDAY_ANTHROPIC_OAUTH_BETA: 'oauth-custom-beta',
    };

    const codexSnap = await collectCodexQuota({
      ...baseCtx(),
      env: customEnv,
      readTextFile: async (filePath) => {
        readPaths.push(filePath);
        return JSON.stringify({ tokens: { access_token: 'tok-x', account_id: 'acct-x' } });
      },
      fetchJson: async (url, opts) => {
        requestedUrls.push(url);
        requestedHeaders.push(opts?.headers);
        return {
          statusCode: 200,
          body: {
            plan_type: 'pro',
            rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 18000 } },
          },
        };
      },
    });
    assert.equal(codexSnap.status, 'ok');
    assert.equal(codexSnap.endpoint, 'codex-proxy.example.com');
    assert.equal(requestedUrls[0], 'https://codex-proxy.example.com/v1/usage');
    assert.ok(readPaths[0]?.endsWith(path.join('custom-codex-home', 'auth.json')));

    const deepseekSnap = await collectClaudeQuota({
      ...baseCtx(),
      env: customEnv,
      readTextFile: async (filePath) => {
        readPaths.push(filePath);
        if (filePath.endsWith('settings.json')) {
          return JSON.stringify({
            env: {
              ANTHROPIC_BASE_URL: 'https://beta.deepseek.com/anthropic',
              ANTHROPIC_AUTH_TOKEN: 'ds-key',
            },
          });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      fetchJson: async (url) => {
        requestedUrls.push(url);
        return {
          statusCode: 200,
          body: { balance_infos: [{ currency: 'CNY', total_balance: '12.50' }] },
        };
      },
    });
    assert.equal(deepseekSnap.status, 'ok');
    assert.equal(deepseekSnap.endpoint, 'beta.deepseek.com');
    assert.equal(requestedUrls[1], 'https://beta.deepseek.com/user/balance');
    assert.ok(readPaths[1]?.endsWith(path.join('custom-claude-dir', 'settings.json')));

    const oauthSnap = await collectClaudeQuota({
      ...baseCtx(),
      env: customEnv,
      readTextFile: async (filePath) => {
        if (filePath.endsWith('.credentials.json')) {
          return JSON.stringify({ claudeAiOauth: { accessToken: 'oa-tok' } });
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      fetchJson: async (url, opts) => {
        requestedUrls.push(url);
        requestedHeaders.push(opts?.headers);
        return {
          statusCode: 200,
          body: { five_hour: { utilization: 10 } },
        };
      },
    });
    assert.equal(oauthSnap.status, 'ok');
    assert.equal(oauthSnap.endpoint, 'claude-proxy.example.com');
    assert.equal(requestedUrls[2], 'https://claude-proxy.example.com/oauth/usage');
    assert.equal(requestedHeaders[1]?.['anthropic-beta'], 'oauth-custom-beta');

    // Non-auth error mentioning "author" must NOT be misclassified as auth_expired.
    const agyAuthorErr = await collectAgyQuota({
      ...baseCtx(),
      execCommand: async () => {
        throw Object.assign(new Error('author metadata corrupted'), { stderr: 'cannot parse author field' });
      },
    });
    assert.equal(agyAuthorErr.status, 'error');
  });

  it('invalidates scope=all cache immediately on node changes/status transitions and fast-fails known-offline nodes', async () => {
    const nodeChangedListeners = new Set<() => void>();
    const nodeStatusListeners = new Set<(ev: { nodeId: string; status: 'online' | 'offline' }) => void>();
    let remoteStatus: 'online' | 'offline' = 'online';
    const capturedTimeouts: number[] = [];
    let localRuns = 0;

    const service = createQuotaService({
      cacheTtlMs: 3 * 60 * 1000,
      remoteTimeoutMs: 10_000,
      offlineRemoteTimeoutMs: 2_000,
      nodesService: {
        listStoredRemoteNodes: () => [
          {
            id: 'node-win-q',
            peerId: 'node-win-q',
            name: 'Win Quota',
            url: 'http://127.0.0.1:3999',
            token: 'tok-q',
            insecureTls: false,
            createdAt: '2026-12-08T00:00:00.000Z',
            updatedAt: '2026-12-08T00:00:00.000Z',
          },
        ],
        onNodesChanged: (listener) => {
          nodeChangedListeners.add(listener as () => void);
          return () => nodeChangedListeners.delete(listener as () => void);
        },
        onNodeStatusChanged: (listener) => {
          nodeStatusListeners.add(listener);
          return () => nodeStatusListeners.delete(listener);
        },
        getLastKnownStatus: () => remoteStatus,
      },
      collectLocalSnapshots: async () => {
        localRuns += 1;
        return [];
      },
      fetchJson: async (_url, opts) => {
        capturedTimeouts.push(opts?.timeoutMs ?? 0);
        return { statusCode: 200, body: { items: [] } };
      },
    });

    try {
      // 1. Online node uses full 10s timeout and populates `all` cache.
      const first = await service.getQuota({ scope: 'all' });
      assert.equal(first.cached, false);
      assert.equal(capturedTimeouts[0], 10_000);
      assert.equal(localRuns, 1);

      // Cached hit within TTL.
      const second = await service.getQuota({ scope: 'all' });
      assert.equal(second.cached, true);
      assert.equal(localRuns, 1);

      // 2. Node transitions to offline -> immediately invalidates `all` cache and uses 2s fast-fail timeout!
      remoteStatus = 'offline';
      for (const listener of nodeStatusListeners) {
        listener({ nodeId: 'node-win-q', status: 'offline' });
      }
      const third = await service.getQuota({ scope: 'all' });
      assert.equal(third.cached, false);
      assert.equal(localRuns, 2);
      assert.equal(capturedTimeouts[1], 2_000);

      // 3. onNodesChanged also clears `all` cache immediately.
      for (const listener of nodeChangedListeners) {
        listener();
      }
      const fourth = await service.getQuota({ scope: 'all' });
      assert.equal(fourth.cached, false);
      assert.equal(localRuns, 3);
    } finally {
      service.dispose();
    }
  });

  it('collectClaudeQuota supports Volcengine Ark Coding/Agent Plan via arkcli, Moonshot/Kimi balance, and Zhipu GLM recognition without leaking keys', async () => {
    const arkSecret = 'ark-super-secret-api-key-12345';
    let capturedArkArgs: string[] = [];
    let capturedArkTimeout = 0;

    const arkSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://ark.cn-beijing.volces.com/api/coding',
                ANTHROPIC_AUTH_TOKEN: arkSecret,
                ANTHROPIC_MODEL: 'doubao-seed-code',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        execCommand: async (cmd, args, opts) => {
          assert.equal(cmd, 'arkcli');
          capturedArkArgs = args;
          capturedArkTimeout = opts.timeoutMs;
          return {
            stdout: JSON.stringify({
              viewer: { account_id: '210000' },
              items: [
                {
                  product: 'coding-plan',
                  edition: 'personal',
                  subscribed: true,
                  periods: [
                    { label: 'weekly', percent: 32, reset_at: '2026-12-14T00:00:00+08:00' },
                    { label: 'session', percent: 15, reset_at: '2026-12-07T19:00:00+08:00' },
                  ],
                },
                {
                  product: 'agent-plan',
                  edition: 'personal',
                  tier: 'medium',
                  subscribed: true,
                  periods: [
                    { label: '5h', used: 250, total: 1000, percent: 25, reset_at: '2026-12-07T20:00:00+08:00' },
                  ],
                },
              ],
            }),
            stderr: '',
          };
        },
      }),
    );

    assert.deepEqual(capturedArkArgs, ['usage', 'plan', '--format', 'json']);
    assert.ok(capturedArkTimeout > 0 && capturedArkTimeout <= 5_000);
    assert.equal(capturedArkArgs.join(' ').includes(arkSecret), false);
    assert.equal(arkSnap.status, 'ok');
    assert.equal(arkSnap.installed, true);
    assert.equal(arkSnap.source, 'arkcli-usage-plan');
    assert.equal(arkSnap.planLabel, '火山方舟 Coding Plan');
    assert.equal(arkSnap.endpoint, 'ark.cn-beijing.volces.com');
    assert.equal(arkSnap.groups.length, 2);
    assert.equal(arkSnap.groups[0]?.name, 'Coding Plan');
    assert.equal(arkSnap.groups[0]?.windows[0]?.label, '会话额度');
    assert.equal(arkSnap.groups[0]?.windows[0]?.remainingPercent, 85);
    assert.equal(arkSnap.groups[0]?.windows[1]?.label, '周额度');
    assert.equal(arkSnap.groups[0]?.windows[1]?.remainingPercent, 68);
    assert.equal(arkSnap.groups[1]?.name, 'Agent Plan · Medium');
    assert.equal(arkSnap.lowestRemainingPercent, 68);
    assert.equal(JSON.stringify(arkSnap).includes(arkSecret), false);

    // Ark without arkcli installed degrades cleanly to unsupported with guidance.
    const arkNoCliSnap = await collectClaudeQuota(
      baseCtx({
        isCommandInstalled: (cmds) => cmds.includes('claude'),
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://ark.cn-beijing.volces.com/api/agent',
                ANTHROPIC_AUTH_TOKEN: arkSecret,
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      }),
    );
    assert.equal(arkNoCliSnap.status, 'unsupported');
    assert.equal(arkNoCliSnap.planLabel, '火山方舟 Agent Plan');
    assert.ok(arkNoCliSnap.errorMessage?.includes('arkcli'));
    assert.equal(JSON.stringify(arkNoCliSnap).includes(arkSecret), false);

    // Moonshot / Kimi balance endpoint
    const moonshotSecret = 'sk-moonshot-secret-key-8888';
    const moonshotSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://api.moonshot.cn/anthropic',
                ANTHROPIC_AUTH_TOKEN: moonshotSecret,
                ANTHROPIC_MODEL: 'kimi-k2-thinking',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async (url, opts) => {
          assert.equal(url, 'https://api.moonshot.cn/v1/users/me/balance');
          assert.equal(opts?.headers?.Authorization, `Bearer ${moonshotSecret}`);
          return {
            statusCode: 200,
            body: {
              code: 0,
              status: true,
              data: { available_balance: 88.5, voucher_balance: 10, cash_balance: 78.5 },
            },
          };
        },
      }),
    );
    assert.equal(moonshotSnap.status, 'ok');
    assert.equal(moonshotSnap.source, 'moonshot-balance-api');
    assert.equal(moonshotSnap.planLabel, 'Moonshot / Kimi');
    assert.equal(moonshotSnap.endpoint, 'api.moonshot.cn');
    assert.equal(moonshotSnap.balances[0]?.currency, 'CNY');
    assert.equal(moonshotSnap.balances[0]?.display, '¥88.50');
    assert.equal(moonshotSnap.balances[0]?.note, 'kimi-k2-thinking');
    assert.equal(JSON.stringify(moonshotSnap).includes(moonshotSecret), false);

    // Zhipu GLM Coding Plan recognition without unnecessary OneAPI probe
    const zhipuSecret = 'zhipu-secret-key-xyz';
    let fetchCalledForZhipu = false;
    const zhipuSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/coding/paas/v4',
                ANTHROPIC_AUTH_TOKEN: zhipuSecret,
                ANTHROPIC_MODEL: 'glm-4.7',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async () => {
          fetchCalledForZhipu = true;
          return { statusCode: 404, body: null };
        },
      }),
    );
    assert.equal(fetchCalledForZhipu, false);
    assert.equal(zhipuSnap.status, 'unsupported');
    assert.equal(zhipuSnap.source, 'zhipu-glm-config');
    assert.equal(zhipuSnap.planLabel, '智谱 GLM Coding Plan');
    assert.equal(zhipuSnap.endpoint, 'open.bigmodel.cn');
    assert.equal(JSON.stringify(zhipuSnap).includes(zhipuSecret), false);
  });

  it('collects OpenCode, Pi, and Gemini CLI installation state and balances/auth cleanly', async () => {
    const dsKey = 'sk-opencode-deepseek-secret';
    // 1. OpenCode uninstalled -> installed=false, unconfigured
    const ocMissing = await collectOpenCodeQuota(
      baseCtx({
        isCommandInstalled: () => false,
        readTextFile: async () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      }),
    );
    assert.equal(ocMissing.installed, false);
    assert.equal(ocMissing.status, 'unconfigured');

    // 2. OpenCode installed with opencode.json {env:...} + auth.json -> reuses DeepSeek balance API
    const ocOk = await collectOpenCodeQuota(
      baseCtx({
        env: { OPENCODE_DS_KEY: dsKey },
        readTextFile: async (filePath) => {
          if (filePath.endsWith(path.join('opencode', 'opencode.json'))) {
            return JSON.stringify({
              model: 'deepseek/deepseek-reasoner',
              provider: {
                deepseek: {
                  options: { baseURL: 'https://api.deepseek.com/v1', apiKey: '{env:OPENCODE_DS_KEY}' },
                },
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async (url, opts) => {
          assert.equal(url, 'https://api.deepseek.com/user/balance');
          assert.equal(opts?.headers?.Authorization, `Bearer ${dsKey}`);
          return {
            statusCode: 200,
            body: { balance_infos: [{ currency: 'CNY', total_balance: '123.45' }] },
          };
        },
      }),
    );
    assert.equal(ocOk.provider, 'opencode');
    assert.equal(ocOk.installed, true);
    assert.equal(ocOk.status, 'ok');
    assert.equal(ocOk.planLabel, 'DeepSeek');
    assert.equal(ocOk.balances[0]?.display, '¥123.45');
    assert.equal(ocOk.balances[0]?.note, 'deepseek-reasoner');
    assert.equal(JSON.stringify(ocOk).includes(dsKey), false);

    // 3. Pi installed with Moonshot auth -> reuses Moonshot balance API
    const piKey = 'sk-pi-moonshot-secret';
    const piOk = await collectPiQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.endsWith(path.join('.pi', 'agent', 'settings.json'))) {
            return JSON.stringify({ defaultProvider: 'moonshot', defaultModel: 'kimi-k2' });
          }
          if (filePath.endsWith(path.join('.pi', 'agent', 'auth.json'))) {
            return JSON.stringify({ moonshot: { type: 'api_key', key: piKey } });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async (url) => {
          assert.equal(url, 'https://api.moonshot.cn/v1/users/me/balance');
          return {
            statusCode: 200,
            body: { data: { available_balance: 42.1 } },
          };
        },
      }),
    );
    assert.equal(piOk.provider, 'pi');
    assert.equal(piOk.installed, true);
    assert.equal(piOk.status, 'ok');
    assert.equal(piOk.balances[0]?.display, '¥42.10');
    assert.equal(piOk.balances[0]?.note, 'kimi-k2');
    assert.equal(JSON.stringify(piOk).includes(piKey), false);

    // 4. Gemini CLI: installed + valid OAuth creds vs expired OAuth creds vs uninstalled
    const geminiToken = 'ya29.gemini-super-secret-oauth-token';
    const geminiOkAuth = await collectGeminiQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.endsWith(path.join('.gemini', 'oauth_creds.json'))) {
            return JSON.stringify({
              access_token: geminiToken,
              refresh_token: '1//refresh-token',
              expiry_date: FIXED_NOW.getTime() + 3600_000,
            });
          }
          if (filePath.endsWith(path.join('.gemini', 'google_accounts.json'))) {
            return JSON.stringify({ active: 'dev@example.com' });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      }),
    );
    assert.equal(geminiOkAuth.provider, 'gemini');
    assert.equal(geminiOkAuth.installed, true);
    assert.equal(geminiOkAuth.status, 'unsupported');
    assert.equal(geminiOkAuth.planLabel, 'Google OAuth');
    assert.ok(geminiOkAuth.accountFingerprint && geminiOkAuth.accountFingerprint.length === 12);
    assert.equal(JSON.stringify(geminiOkAuth).includes(geminiToken), false);
    assert.equal(JSON.stringify(geminiOkAuth).includes('dev@example.com'), false);

    const geminiExpired = await collectGeminiQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.endsWith(path.join('.gemini', 'oauth_creds.json'))) {
            return JSON.stringify({
              access_token: geminiToken,
              expiry_date: FIXED_NOW.getTime() - 60_000,
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
      }),
    );
    assert.equal(geminiExpired.status, 'auth_expired');
    assert.equal(geminiExpired.installed, true);

    // 5. Full service runLocalCollectors executes all 6 providers and marks only installed ones true
    const service = createQuotaService({
      homeDir: '/mock-empty-home',
      now: () => FIXED_NOW,
      isCommandInstalled: (cmds) => cmds.includes('claude'),
      readTextFile: async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });
    try {
      const resp = await service.getQuota({ scope: 'local' });
      assert.deepEqual(
        resp.items.map((i) => `${i.provider}:${i.installed}`),
        ['agy:false', 'codex:false', 'claude:true', 'opencode:false', 'pi:false', 'gemini:false'],
      );
    } finally {
      service.dispose();
    }

    // 6. Remote snapshots require explicit boolean `installed` (pass-through when valid, filtered out when missing)
    const strictRemoteService = createQuotaService({
      now: () => FIXED_NOW,
      nodesService: {
        listStoredRemoteNodes: () => [
          {
            id: 'node-remote-strict',
            peerId: 'node-remote-strict',
            name: 'Remote Linux',
            platform: 'linux',
            url: 'http://127.0.0.1:3998',
            token: 'tok-strict',
            insecureTls: false,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
        ],
      },
      collectLocalSnapshots: async () => [],
      fetchJson: async () => ({
        statusCode: 200,
        body: {
          items: [
            {
              provider: 'agy',
              displayName: 'AGY',
              nodeId: 'local',
              nodeName: 'Remote Linux',
              platform: 'linux',
              installed: false,
              status: 'unconfigured',
              source: 'agy-cli',
              groups: [],
              balances: [],
              lowestRemainingPercent: null,
              fetchedAt: FIXED_NOW.toISOString(),
            },
            {
              provider: 'codex',
              displayName: 'Codex',
              nodeId: 'local',
              nodeName: 'Remote Linux',
              platform: 'linux',
              // Missing `installed` boolean -> must be filtered out strictly
              status: 'unconfigured',
              source: 'codex-auth',
              groups: [],
              balances: [],
              lowestRemainingPercent: null,
              fetchedAt: FIXED_NOW.toISOString(),
            },
            {
              provider: 'claude',
              displayName: 'Claude',
              nodeId: 'local',
              nodeName: 'Remote Linux',
              platform: 'linux',
              installed: true,
              status: 'ok',
              source: 'deepseek-balance-api',
              groups: [],
              balances: [{ currency: 'CNY', amount: 30, display: '¥30.00' }],
              lowestRemainingPercent: null,
              fetchedAt: FIXED_NOW.toISOString(),
            },
          ],
        },
      }),
    });
    try {
      const resp = await strictRemoteService.getQuota({ scope: 'all' });
      assert.deepEqual(
        resp.items.map((i) => `${i.provider}:${i.installed}`),
        ['agy:false', 'claude:true'],
      );
    } finally {
      strictRemoteService.dispose();
    }
  });

  it('Gate 1 P1-1/P1-2/P1-3 regressions: bounded file reading, strict null-safe numeric parsing, and non-HTTP protocol guard', async () => {
    // P1-1: defaultReadTextFile rejects non-regular files & oversized config JSON, while tail-reading large .jsonl
    const tmpDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'friday-quota-p1-'));
    try {
      await assert.rejects(
        () => defaultReadTextFile(tmpDir),
        (err: NodeJS.ErrnoException) => err.code === 'EINVAL',
      );

      const hugeConfigPath = path.join(tmpDir, 'huge.json');
      await fsPromises.writeFile(hugeConfigPath, 'x'.repeat(600 * 1024), 'utf8');
      await assert.rejects(
        () => defaultReadTextFile(hugeConfigPath),
        (err: NodeJS.ErrnoException) => err.code === 'EFBIG',
      );

      const largeJsonlPath = path.join(tmpDir, 'rollout-large.jsonl');
      const paddingLine = `${JSON.stringify({ type: 'pad', payload: 'a'.repeat(1000) })}\n`;
      const tailLine = JSON.stringify({
        type: 'event_msg',
        payload: {
          type: 'token_count',
          rate_limits: { plan_type: 'pro', primary: { used_percent: 33, window_minutes: 300 } },
        },
      });
      await fsPromises.writeFile(largeJsonlPath, paddingLine.repeat(1200) + tailLine, 'utf8');
      const tailContent = await defaultReadTextFile(largeJsonlPath);
      assert.ok(Buffer.byteLength(tailContent, 'utf8') <= 1024 * 1024);
      assert.ok(tailContent.includes('"used_percent":33'));
    } finally {
      await fsPromises.rm(tmpDir, { recursive: true, force: true });
    }

    // P1-2: parseFiniteNumber rejects null/empty/boolean; Ark & Moonshot fall back cleanly instead of coercing null -> 0
    assert.equal(parseFiniteNumber(null), null);
    assert.equal(parseFiniteNumber(undefined), null);
    assert.equal(parseFiniteNumber(''), null);
    assert.equal(parseFiniteNumber('   '), null);
    assert.equal(parseFiniteNumber(false), null);
    assert.equal(parseFiniteNumber(true), null);
    assert.equal(parseFiniteNumber(0), 0);
    assert.equal(parseFiniteNumber(' 42.5 '), 42.5);

    const arkNullPercentSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://ark.cn-beijing.volces.com/api/agent',
                ANTHROPIC_AUTH_TOKEN: 'ark-tok',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        execCommand: async () => ({
          stdout: JSON.stringify({
            items: [
              {
                product: 'agent-plan',
                subscribed: true,
                periods: [{ label: '5h', percent: null, used: 800, total: 1000 }],
              },
            ],
          }),
          stderr: '',
        }),
      }),
    );
    assert.equal(arkNullPercentSnap.status, 'ok');
    assert.equal(arkNullPercentSnap.groups[0]?.windows[0]?.usedPercent, 80);
    assert.equal(arkNullPercentSnap.groups[0]?.windows[0]?.remainingPercent, 20);

    const moonshotFallbackSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://api.moonshot.cn/anthropic',
                ANTHROPIC_AUTH_TOKEN: 'ms-tok',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async () => ({
          statusCode: 200,
          body: { data: { available_balance: null, cash_balance: 50, voucher_balance: 10 } },
        }),
      }),
    );
    assert.equal(moonshotFallbackSnap.status, 'ok');
    assert.equal(moonshotFallbackSnap.balances[0]?.display, '¥60.00');

    const moonshotAllNullSnap = await collectClaudeQuota(
      baseCtx({
        readTextFile: async (filePath) => {
          if (filePath.includes('settings.json')) {
            return JSON.stringify({
              env: {
                ANTHROPIC_BASE_URL: 'https://api.moonshot.cn/anthropic',
                ANTHROPIC_AUTH_TOKEN: 'ms-tok',
              },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async () => ({
          statusCode: 200,
          body: { data: { available_balance: null, cash_balance: null, voucher_balance: '' } },
        }),
      }),
    );
    assert.equal(moonshotAllNullSnap.status, 'error');
    assert.equal(moonshotAllNullSnap.balances.length, 0);

    // P1-3: non-HTTP(S) protocols return graceful error objects and never throw synchronously
    const wsRes = await defaultFetchJson('ws://127.0.0.1:9999/socket');
    assert.equal(wsRes.statusCode, 0);
    assert.equal(wsRes.body, null);
    assert.ok(wsRes.error?.includes('协议'));

    const fileRes = await defaultFetchJson('file:///etc/passwd');
    assert.equal(fileRes.statusCode, 0);
    assert.ok(fileRes.error?.includes('协议'));

    let fetchInvokedForWs = false;
    const ocWsSnap = await collectOpenCodeQuota(
      baseCtx({
        isCommandInstalled: () => false,
        readTextFile: async (filePath) => {
          if (filePath.endsWith(path.join('opencode', 'opencode.json'))) {
            return JSON.stringify({
              provider: { custom: { options: { baseURL: 'ws://127.0.0.1:9999', apiKey: 'k' } } },
            });
          }
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        fetchJson: async () => {
          fetchInvokedForWs = true;
          return { statusCode: 200, body: {} };
        },
      }),
    );
    assert.equal(fetchInvokedForWs, false);
    assert.equal(ocWsSnap.installed, false);
    assert.equal(ocWsSnap.status, 'unsupported');
  });
});
