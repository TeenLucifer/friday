import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';

import express from 'express';

import {
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
  createQuotaModule,
  createQuotaService,
  normalizeAggregatedQuotaItems,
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
    assert.equal(missingSnap.lowestRemainingPercent, null);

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
});
