import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { createUserRouter } from '../user.routes.js';
import { createUserService } from '../user.service.js';

const USER_ID = 7;

async function withUserServer(
  run: (baseUrl: string, saved: Array<Record<string, unknown>>) => Promise<void>,
): Promise<void> {
  const saved: Array<Record<string, unknown>> = [];
  let currentPreferences: Record<string, unknown> = { theme: 'dark' };

  const service = createUserService({
    users: {
      hasCompletedOnboarding: (userId) => userId === USER_ID,
    },
    preferences: {
      getPreferences: () => currentPreferences,
      savePreferences: (_userId, updates) => {
        saved.push(updates);
        currentPreferences = { ...currentPreferences, ...updates };
      },
    },
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as express.Request & { user?: { id: number } }).user = { id: USER_ID };
    next();
  });
  app.use('/api/user', createUserRouter(service));
  app.use((error: { statusCode?: number; code?: string }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.statusCode ?? 500).json({ code: error.code });
  });

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`, saved);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('GET /onboarding-status returns the signed-in user onboarding state', async () => {
  await withUserServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/user/onboarding-status`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      success: true,
      hasCompletedOnboarding: true,
    });
  });
});

test('GET and PATCH /preferences read and merge-patch preferences for the signed-in user', async () => {
  await withUserServer(async (baseUrl, saved) => {
    const initial = await fetch(`${baseUrl}/api/user/preferences`);
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), {
      success: true,
      preferences: { theme: 'dark' },
    });

    const patched = await fetch(`${baseUrl}/api/user/preferences`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ theme: 'light' }),
    });
    assert.equal(patched.status, 200);
    assert.deepEqual(await patched.json(), {
      success: true,
      preferences: { theme: 'light' },
    });
    assert.deepEqual(saved, [{ theme: 'light' }]);
  });
});
