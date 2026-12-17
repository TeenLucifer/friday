import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import {
  collectAgyQuota, collectClaudeQuota, collectCodexQuota, type HttpJsonResponse,
} from '@/modules/quota/quota.collectors.js';

const providers = { codex: collectCodexQuota, agy: collectAgyQuota, claude: collectClaudeQuota };
for (const provider of ['agy', 'codex', 'claude'] as const) {
  test(provider + ' billing requires an explicit nonnegative usage, including zero', async () => {
    const cases: Array<[HttpJsonResponse, number | null]> = [
      [{ statusCode: 200, body: '<html>home</html>' }, null],
      [{ statusCode: 503, body: { total_usage: 0 } }, null],
      [{ statusCode: 200, body: {} }, null],
      ...[null, false, '', 'NaN', -1, Infinity].map((total_usage): [HttpJsonResponse, null] =>
        [{ statusCode: 200, body: { total_usage } }, null]),
      [{ statusCode: 200, body: { total_usage: 0 } }, 42],
      [{ statusCode: 200, body: { total_usage: '500' } }, 37],
    ];
    for (const [usage, amount] of cases) {
      let calls = 0;
      const snap = await providers[provider]({
        nodeId: 'local', nodeName: 'test', platform: 'linux', env: {},
        isCommandInstalled: () => true,
        activeTarget: {
          provider, mode: 'api', accountId: 'current', revision: 2,
          apiKey: randomUUID(), baseUrl: 'https://oneapi.invalid/v1', model: 'sample',
        },
        fetchJson: async url => {
          calls++;
          return url.endsWith('/subscription') ? { statusCode: 200, body: { hard_limit_usd: 42 } } : usage;
        },
      });
      assert.equal(calls, 2);
      assert.equal(snap.activeAccountId, 'current');
      if (amount === null) {
        assert.equal(snap.status, 'unsupported');
        assert.equal(snap.lowestRemainingPercent, null);
        assert.deepEqual(snap.groups, []);
        assert.deepEqual(snap.balances, []);
      } else {
        assert.equal(snap.status, 'ok');
        assert.equal(snap.balances[0]?.amount, amount);
      }
    }
  });
}
