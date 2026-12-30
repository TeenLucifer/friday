import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it, type TestContext } from 'node:test';

import express from 'express';
import { WebSocket } from 'ws';

import type {
  NodeRuntimeHealthSnapshot,
  RuntimeHealthCleanupResponse,
} from '@shared/runtime-ops-contract.js';
import { buildProxyTargetUrl } from '@/modules/nodes/nodes.proxy.js';
import { createNodesRouter } from '@/modules/nodes/nodes.routes.js';
import {
  collectProcessTreeRssBytes,
  createRuntimeHealthService,
  parsePosixPsProcessTable,
  parseWindowsProcessTable,
  sumProcessTreeRssBytes,
} from '@/modules/nodes/runtime-health.service.js';
import {
  createDec2026SyncCoalescer,
  ptySessionsMap,
  registerHotPtyProtectionCheck,
  type PtySessionEntry,
} from '@/modules/websocket/index.js';
import { AppError } from '@/shared/index.js';

function createFakePtyEntry(
  overrides: Partial<PtySessionEntry> & { ptyKey: string; pid: number },
): { entry: PtySessionEntry; killCalls: () => number } {
  let kills = 0;
  const fakePty = {
    pid: overrides.pid,
    cols: 120,
    rows: 36,
    process: 'fake-cli',
    handleFlowControl: false,
    onData: () => ({ dispose: () => undefined }),
    onExit: () => ({ dispose: () => undefined }),
    resize: () => undefined,
    clear: () => undefined,
    write: () => undefined,
    pause: () => undefined,
    resume: () => undefined,
    kill: () => {
      kills += 1;
    },
  };

  const { pid: _pid, ...entryOverrides } = overrides;
  const baseNow = overrides.createdAt ?? Date.now() - 10 * 60_000;
  const entry: PtySessionEntry = {
    pty: fakePty as never,
    ws: null,
    clients: new Set(),
    sharedClients: new Set(),
    clientMeta: new Map(),
    viewportOwnerWs: null,
    viewportOwnerClientId: null,
    buffer: [],
    bufferBytes: 0,
    projectPath: '/tmp/fake-workspace',
    provider: 'claude',
    sessionId: 'sess-default',
    providerSessionId: 'sess-default',
    pendingClaudeSessionId: null,
    sessionIdPrefix: null,
    taskId: 'task-1',
    agentId: 'agent-1',
    createdAt: baseNow,
    lastOutputAt: baseNow,
    lastUserInputAt: null,
    hasUnsubmittedUserInput: false,
    lastDispatchedAt: null,
    activeChannelId: null,
    pendingInjection: false,
    lastInjectionCompletedAt: null,
    exited: false,
    hibernating: false,
    tuiStarted: false,
    onDataHooks: new Set(),
    externalLockDetected: false,
    externalLockNotified: false,
    busyStartedAt: null,
    lastClaudeStatusUpdatedAt: null,
    activityBuffer: '',
    claudeColorScheme: null,
    pendingOutput: '',
    pendingOutputTimer: null,
    pendingOutputStartedAt: 0,
    cursorHiddenDuringCoalesce: false,
    lastOutputSentAt: 0,
    syncCoalescer: createDec2026SyncCoalescer({ onEmit: () => undefined }),
    ...entryOverrides,
  };

  return { entry, killCalls: () => kills };
}

function createFakeOpenWs(): WebSocket {
  return {
    readyState: WebSocket.OPEN,
    send: () => undefined,
    close: () => undefined,
  } as unknown as WebSocket;
}

async function startTestServer(
  t: TestContext,
  router: express.Router,
): Promise<{ baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api/nodes', router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral HTTP port');
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('v3.6.1 runtime-health service & /api/nodes/local/runtime-health* routes', () => {
  it('parses POSIX and Windows process tables, sums descendant RSS trees safely, and degrades gracefully on OS errors', async () => {
    const posixTable = parsePosixPsProcessTable([
      '  100    1   2048',
      '  101  100  50000',
      '  102  101  10000',
      '  200    1   4096',
      '  bad line ignored',
    ].join('\n'));
    assert.equal(sumProcessTreeRssBytes(100, posixTable), (2048 + 50000 + 10000) * 1024);
    assert.equal(sumProcessTreeRssBytes(200, posixTable), 4096 * 1024);
    assert.equal(sumProcessTreeRssBytes(99999, posixTable), null);

    // Cycle guard: malformed cyclic ppid graph must never loop forever.
    const cyclic = new Map([
      [10, { ppid: 20, rssBytes: 100 }],
      [20, { ppid: 10, rssBytes: 200 }],
    ]);
    assert.equal(sumProcessTreeRssBytes(10, cyclic), 300);

    const winTable = parseWindowsProcessTable([
      '500 10 1048576',
      '501 500 2097152',
    ].join('\r\n'));
    assert.equal(sumProcessTreeRssBytes(500, winTable), 3145728);

    // Non-blocking async batch query returns exact map on win32 & falls back to null on failure.
    const winResult = await collectProcessTreeRssBytes([500, 999], {
      platform: 'win32',
      execProcessTable: async () => ({ stdout: '500 10 1048576\r\n501 500 2097152\r\n' }),
    });
    assert.equal(winResult.get(500), 3145728);
    assert.equal(winResult.get(999), null);

    const failedResult = await collectProcessTreeRssBytes([100], {
      platform: 'darwin',
      execProcessTable: async () => {
        throw new Error('ps timed out');
      },
    });
    assert.equal(failedResult.get(100), null);
  });

  it('reports runtime health inventory and enforces anti-miskill live safety re-checks during cleanup', async (t) => {
    const baseNow = Date.now();
    const prefix = `rt-health-test-${baseNow}-`;
    const addedKeys: string[] = [];
    t.after(() => {
      for (const key of addedKeys) {
        ptySessionsMap.delete(key);
      }
    });

    const unregisterCustomProtection = registerHotPtyProtectionCheck(
      (session) => session.ptyKey === `${prefix}custom-protected`,
    );
    t.after(() => unregisterCustomProtection());

    const openWs = createFakeOpenWs();
    const orphanA = createFakePtyEntry({
      ptyKey: `${prefix}orphan-a`,
      pid: 41001,
      provider: 'claude',
      agentId: 'agent-alpha',
      taskId: 'proj-1',
      sessionId: 'sess-a',
      providerSessionId: 'sess-a',
      lastOutputAt: baseNow - 120_000,
    });
    const orphanB = createFakePtyEntry({
      ptyKey: `${prefix}orphan-b`,
      pid: 41002,
      provider: 'codex',
      agentId: 'agent-beta',
      taskId: 'proj-1',
      sessionId: 'sess-b',
      providerSessionId: 'sess-b',
      lastOutputAt: baseNow - 60_000,
    });
    const attached = createFakePtyEntry({
      ptyKey: `${prefix}attached`,
      pid: 41003,
      ws: openWs,
      clients: new Set([openWs]),
      lastOutputAt: baseNow - 30_000,
    });
    const busy = createFakePtyEntry({
      ptyKey: `${prefix}busy`,
      pid: 41004,
      busyStartedAt: baseNow - 5_000,
      lastOutputAt: baseNow - 1_000,
      readClaudeSessionBusy: () => true,
    });
    const draft = createFakePtyEntry({
      ptyKey: `${prefix}draft`,
      pid: 41005,
      hasUnsubmittedUserInput: true,
      lastOutputAt: baseNow - 120_000,
    });
    const claimed = createFakePtyEntry({
      ptyKey: `${prefix}claimed`,
      pid: 41006,
      lastDispatchedAt: baseNow - 2_000,
      lastOutputAt: baseNow - 120_000,
    });
    const coordinator = createFakePtyEntry({
      ptyKey: `${prefix}friday`,
      pid: 41007,
      taskId: '_friday',
      lastOutputAt: baseNow - 180_000,
    });
    const customProtected = createFakePtyEntry({
      ptyKey: `${prefix}custom-protected`,
      pid: 41008,
      lastOutputAt: baseNow - 180_000,
    });
    const plainShellUnrecoverable = createFakePtyEntry({
      ptyKey: `${prefix}plain-shell`,
      pid: 41009,
      provider: 'plain-shell',
      sessionId: null,
      providerSessionId: null,
      lastOutputAt: baseNow - 180_000,
    });
    const coldStarting = createFakePtyEntry({
      ptyKey: `${prefix}cold-start`,
      pid: 41010,
      provider: 'claude',
      sessionId: 'sess-cold',
      providerSessionId: 'sess-cold',
      tuiStarted: false,
      createdAt: baseNow - 1_500,
      lastOutputAt: baseNow - 1_500,
      lastDispatchedAt: null,
      pendingInjection: false,
    });

    const fixtures = [
      orphanA,
      orphanB,
      attached,
      busy,
      draft,
      claimed,
      coordinator,
      customProtected,
      plainShellUnrecoverable,
      coldStarting,
    ];
    for (const item of fixtures) {
      ptySessionsMap.set(item.entry.ptyKey, item.entry);
      addedKeys.push(item.entry.ptyKey);
    }

    const fakeNodesService = {
      getSelfId: () => 'node-local-test',
      getSelfDisplayName: () => 'MacBook Test',
      getLocalPlatform: () => 'darwin',
    };

    const runtimeHealth = createRuntimeHealthService({
      nodesService: fakeNodesService,
      now: () => new Date(baseNow),
      readProcessMemory: () => ({
        rssBytes: 256 * 1024 * 1024,
        heapUsedBytes: 80 * 1024 * 1024,
        heapTotalBytes: 120 * 1024 * 1024,
        externalBytes: 4 * 1024 * 1024,
      }),
      collectProcessRss: async (pids) => {
        const map = new Map<number, number | null>();
        for (const pid of pids) {
          map.set(pid, (pid - 41000) * 10 * 1024 * 1024);
        }
        return map;
      },
      resolveAgentName: (id) => (id === 'agent-alpha' ? '工程 1 号' : id === 'agent-beta' ? '工程 2 号' : null),
    });

    const router = createNodesRouter(fakeNodesService as never, { runtimeHealth });
    const { baseUrl } = await startTestServer(t, router);

    // 1. GET /api/nodes/local/runtime-health returns full Contract C snapshot.
    const healthRes = await fetch(`${baseUrl}/api/nodes/local/runtime-health`);
    assert.equal(healthRes.status, 200);
    const snapshot = (await healthRes.json()) as NodeRuntimeHealthSnapshot;
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.nodeId, 'node-local-test');
    assert.equal(snapshot.nodeName, 'MacBook Test');
    assert.equal(snapshot.platform, 'darwin');
    assert.equal(snapshot.processMemory.rssBytes, 256 * 1024 * 1024);
    assert.equal(snapshot.summary.totalPtys, 10);
    assert.equal(snapshot.summary.activeWsPtys, 1);
    assert.equal(snapshot.summary.busyPtys, 2); // busy + freshly dispatched claimed within busyGraceMs
    assert.equal(snapshot.summary.orphanPtys, 2);
    assert.equal(snapshot.summary.totalPtyRssBytes, (1 + 2 + 3 + 4 + 5 + 6 + 7 + 8 + 9 + 10) * 10 * 1024 * 1024);

    const plainShellItem = snapshot.ptys.find((p) => p.ptyKey === plainShellUnrecoverable.entry.ptyKey);
    assert.equal(plainShellItem?.protected, true);
    assert.equal(plainShellItem?.protectedReason, 'unrecoverable');
    assert.equal(plainShellItem?.isOrphan, false);

    const coldStartItem = snapshot.ptys.find((p) => p.ptyKey === coldStarting.entry.ptyKey);
    assert.equal(coldStartItem?.protected, true);
    assert.equal(coldStartItem?.protectedReason, 'claimed');
    assert.equal(coldStartItem?.isOrphan, false);

    const alphaItem = snapshot.ptys.find((p) => p.ptyKey === orphanA.entry.ptyKey);
    assert.ok(alphaItem);
    assert.equal(alphaItem.agentName, '工程 1 号');
    assert.equal(alphaItem.isOrphan, true);
    assert.equal(alphaItem.protected, false);
    assert.equal(alphaItem.rssBytes, 10 * 1024 * 1024);

    const fridayItem = snapshot.ptys.find((p) => p.ptyKey === coordinator.entry.ptyKey);
    assert.equal(fridayItem?.protected, true);
    assert.equal(fridayItem?.protectedReason, 'coordinator');
    assert.equal(fridayItem?.isOrphan, false);

    // 2. Race simulation: right BEFORE cleanup, a browser WS attaches to orphanB!
    const lateWs = createFakeOpenWs();
    orphanB.entry.ws = lateWs;
    orphanB.entry.clients = new Set([lateWs]);

    // 3. POST /cleanup-ptys { mode: 'orphans' } kills ONLY orphanA and skips every protected/attached PTY.
    const cleanupRes = await fetch(`${baseUrl}/api/nodes/local/runtime-health/cleanup-ptys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'orphans' }),
    });
    assert.equal(cleanupRes.status, 200);
    const cleanup = (await cleanupRes.json()) as RuntimeHealthCleanupResponse;
    assert.equal(cleanup.ok, true);
    assert.equal(cleanup.nodeId, 'node-local-test');
    assert.deepEqual(cleanup.terminated, [orphanA.entry.ptyKey]);
    assert.equal(orphanA.killCalls(), 1);
    assert.equal(orphanB.killCalls(), 0, 'newly attached PTY must NOT be killed');
    assert.equal(attached.killCalls(), 0);
    assert.equal(busy.killCalls(), 0);
    assert.equal(draft.killCalls(), 0);
    assert.equal(claimed.killCalls(), 0);
    assert.equal(coordinator.killCalls(), 0);
    assert.equal(customProtected.killCalls(), 0);
    assert.equal(plainShellUnrecoverable.killCalls(), 0, 'unrecoverable plain-shell PTY must NOT be killed');
    assert.equal(coldStarting.killCalls(), 0, 'cold-starting PTY before tuiStarted must NOT be killed');

    const skippedByKey = new Map(cleanup.skipped.map((item) => [item.ptyKey, item.reason]));
    assert.equal(skippedByKey.get(orphanB.entry.ptyKey), 'attached');
    assert.equal(skippedByKey.get(attached.entry.ptyKey), 'attached');
    assert.equal(skippedByKey.get(busy.entry.ptyKey), 'busy');
    assert.equal(skippedByKey.get(draft.entry.ptyKey), 'has_draft');
    assert.equal(skippedByKey.get(claimed.entry.ptyKey), 'claimed');
    assert.equal(skippedByKey.get(coordinator.entry.ptyKey), 'protected');
    assert.equal(skippedByKey.get(customProtected.entry.ptyKey), 'protected');
    assert.equal(skippedByKey.get(plainShellUnrecoverable.entry.ptyKey), 'protected');
    assert.equal(skippedByKey.get(coldStarting.entry.ptyKey), 'claimed');
    assert.equal(cleanup.snapshot.summary.orphanPtys, 0);
    assert.equal(cleanup.snapshot.summary.totalPtys, 9);

    // 4. POST /cleanup-ptys { mode: 'selected' } handles missing keys & protects selected busy/coordinator PTYs.
    const selectedRes = await fetch(`${baseUrl}/api/nodes/local/runtime-health/cleanup-ptys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'selected',
        ptyKeys: [busy.entry.ptyKey, coordinator.entry.ptyKey, 'non-existent-pty'],
      }),
    });
    assert.equal(selectedRes.status, 200);
    const selectedBody = (await selectedRes.json()) as RuntimeHealthCleanupResponse;
    assert.deepEqual(selectedBody.terminated, []);
    const selectedSkipped = new Map(selectedBody.skipped.map((item) => [item.ptyKey, item.reason]));
    assert.equal(selectedSkipped.get(busy.entry.ptyKey), 'busy');
    assert.equal(selectedSkipped.get(coordinator.entry.ptyKey), 'protected');
    assert.equal(selectedSkipped.get('non-existent-pty'), 'not_found');

    // 5. Validation rejects invalid mode or empty selected ptyKeys with 400.
    const badModeRes = await fetch(`${baseUrl}/api/nodes/local/runtime-health/cleanup-ptys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'invalid' }),
    });
    assert.equal(badModeRes.status, 400);

    const emptySelectedRes = await fetch(`${baseUrl}/api/nodes/local/runtime-health/cleanup-ptys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'selected', ptyKeys: [] }),
    });
    assert.equal(emptySelectedRes.status, 400);

    // 6. Verify nodes.proxy.ts allows cross-node proxy forwarding for all Contract C routes without changes.
    assert.equal(
      buildProxyTargetUrl('https://10.0.0.2:3443', '/api/nodes/local/runtime-health').pathname,
      '/api/nodes/local/runtime-health',
    );
    assert.equal(
      buildProxyTargetUrl('https://10.0.0.2:3443', '/api/nodes/local/runtime-health/cleanup-ptys').pathname,
      '/api/nodes/local/runtime-health/cleanup-ptys',
    );
    assert.equal(
      buildProxyTargetUrl('https://10.0.0.2:3443', '/api/providers/readiness').pathname,
      '/api/providers/readiness',
    );
    assert.equal(
      buildProxyTargetUrl('https://10.0.0.2:3443', '/api/providers/readiness/repair').pathname,
      '/api/providers/readiness/repair',
    );
  });
});
