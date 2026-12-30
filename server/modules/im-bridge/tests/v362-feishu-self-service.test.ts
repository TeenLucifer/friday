import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { createAgentsService } from '@/modules/agents/index.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createGroupChatRepository,
  createImBridgeRepository,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  IM_BRIDGE_TABLES_SCHEMA_SQL,
  SYNC_V3_TABLES_SCHEMA_SQL,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
  type FeishuBridgeMode,
} from '@/modules/database/index.js';
import { createGroupChatService } from '@/modules/group-chat/index.js';
import {
  createImBridgeRouter,
  createImBridgeService,
  type FeishuBotInfo,
  type FeishuInboundEvent,
  type FeishuInteractiveCard,
  type FeishuTransport,
  type FeishuTransportStatusUpdate,
  type PairedPeerFeishuRecord,
} from '@/modules/im-bridge/index.js';
import { createTasksService } from '@/modules/tasks/index.js';

class MockSelfServiceTransport implements FeishuTransport {
  readonly mode: FeishuBridgeMode;
  readonly appId?: string;
  readonly appSecret?: string;
  public started = false;
  public stopped = false;
  public sentCards: Array<{ chatId: string; card: FeishuInteractiveCard }> = [];
  public failNextSendCardError: string | null = null;
  public onStatusCb: ((update: FeishuTransportStatusUpdate) => void) | null = null;
  private msgSeq = 0;

  constructor(options: { mode: FeishuBridgeMode; appId?: string; appSecret?: string }) {
    this.mode = options.mode;
    this.appId = options.appId;
    this.appSecret = options.appSecret;
  }

  async start(
    _onEvent: (event: FeishuInboundEvent) => void | Promise<void>,
    onStatusChange?: (update: FeishuTransportStatusUpdate) => void,
  ): Promise<void> {
    this.started = true;
    this.onStatusCb = onStatusChange ?? null;
    this.onStatusCb?.({ status: 'connected', error: null });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    return {
      reachable: true,
      appId: this.appId ?? 'cli_local_app',
      botName: '阿尔宙斯 1v1 Bot',
      botOpenId: 'ou_bot_self_service_001',
      ownerOpenId: null,
      ownerName: null,
      larkCliReady: this.mode === 'lark-cli',
    };
  }

  async sendCard(chatId: string, card: FeishuInteractiveCard): Promise<{ messageId: string }> {
    if (this.failNextSendCardError) {
      const msg = this.failNextSendCardError;
      this.failNextSendCardError = null;
      throw new Error(msg);
    }
    this.sentCards.push({ chatId, card });
    this.msgSeq += 1;
    return { messageId: `om_self_test_${this.msgSeq}` };
  }

  async sendImage(): Promise<{ messageId: string; imageKey: string }> {
    return { messageId: 'om_img_1', imageKey: 'img_1' };
  }

  async downloadMessageImage(
    _messageId: string,
    _imageKey: string,
    destPath: string,
  ): Promise<{ path: string }> {
    return { path: destPath };
  }

  emitStatus(update: FeishuTransportStatusUpdate): void {
    this.onStatusCb?.(update);
  }
}

async function startExpressServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function createHarness(options?: {
  peerId?: string;
  nodeName?: string;
  seedCoordinator?: boolean;
  nodesFilePath?: string;
  larkCliAppId?: string;
  listLocalDuplicateBindings?: (
    candidateAppId: string,
    mode: FeishuBridgeMode,
  ) => PairedPeerFeishuRecord[];
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-im-v362-'));
  const assetsDir = path.join(tmpDir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
  db.exec(IM_BRIDGE_TABLES_SCHEMA_SQL);

  const peerId = options?.peerId ?? 'node-mac-v362';
  const nodeName = options?.nodeName ?? 'MacBook-Air';
  const tasksRepo = createWorkbenchTasksRepository(() => db);
  const agentsRepo = createWorkbenchAgentsRepository(() => db);
  const groupRepo = createGroupChatRepository(() => db);
  const imRepo = createImBridgeRepository(() => db);

  let groupService!: ReturnType<typeof createGroupChatService>;
  const tasksService = createTasksService({
    workbenchRoot: tmpDir,
    repository: tasksRepo,
    agentsRepository: agentsRepo,
    nodeId: peerId,
    nodeName,
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getEnsureProjectGroupChannel: () => (input) => groupService.ensureProjectGroupChannel(input),
    getSyncProjectGroupChannel: () => (input) => groupService.syncProjectGroupChannel(input),
  });

  const agentsService = createAgentsService({
    workbenchRoot: tmpDir,
    agentsRepository: agentsRepo,
    tasksRepository: tasksRepo,
    nodeId: peerId,
    broadcast: () => undefined,
    listAllPtySnapshots: () => [],
  });

  groupService = createGroupChatService({
    repository: groupRepo,
    agentsRepository: agentsRepo,
    tasksService,
    getNodeId: () => peerId,
    getNodeName: () => nodeName,
    getUserDisplayName: () => '黄皮耗子',
    isPeerOnline: () => true,
    workbenchRoot: tmpDir,
    assetsDir,
  });

  if (options?.seedCoordinator !== false) {
    agentsRepo.createAgent({
      id: 'friday-high',
      nodeId: peerId,
      name: '阿尔宙斯',
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'sess-coord-v362',
      avatarPokemonId: 493,
      status: 'active',
    });
  }

  const transports: MockSelfServiceTransport[] = [];
  const defaultNodesFilePath = options?.nodesFilePath ?? path.join(tmpDir, 'nodes.json');

  const service = createImBridgeService({
    repository: imRepo,
    groupChatService: groupService,
    agentsService,
    assetsDir,
    nodesFilePath: defaultNodesFilePath,
    getUserDisplayName: () => '黄皮耗子',
    transportFactory: (opts) => {
      const transport = new MockSelfServiceTransport({
        mode: opts.mode,
        appId: opts.appId,
        appSecret: opts.appSecret,
      });
      transports.push(transport);
      return transport;
    },
    probeLarkCli: async () => ({
      installed: true,
      botReady: true,
      appId: options?.larkCliAppId ?? 'cli_lark_cli_unique',
      ownerOpenId: null,
      ownerName: null,
    }),
    listLocalDuplicateBindings: options?.listLocalDuplicateBindings,
  });

  const app = express();
  app.use(express.json());
  app.use('/api/im/feishu', createImBridgeRouter(service));

  return {
    tmpDir,
    db,
    imRepo,
    service,
    app,
    transports,
    getActiveTransport: () => transports[transports.length - 1],
    cleanup: async () => {
      await service.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('FRIDAY v3.6.2 Feishu 1v1 Self-Service APIs', () => {
  it('GET /api/im/feishu/setup-template returns minimal 1v1 permissions JSON with zero group scopes and WebSocket event checklist', async () => {
    const h = createHarness();
    const server = await startExpressServer(h.app);
    try {
      const res = await fetch(`${server.baseUrl}/api/im/feishu/setup-template`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        ok: boolean;
        template: {
          schemaVersion: string;
          platform: string;
          positioning: string;
          permissionsJson: { scopes: { tenant: string[]; user: string[] } };
          permissionsJsonText: string;
          requiredEvents: Array<{ eventType: string; deliveryMode: string; required: boolean }>;
          steps: Array<{ step: number; title: string }>;
        };
      };

      assert.equal(body.ok, true);
      assert.equal(body.template.schemaVersion, 'v3.6.2');
      assert.equal(body.template.platform, 'feishu');
      assert.equal(body.template.positioning, 'coordinator_1v1_only');

      const parsedJson = JSON.parse(body.template.permissionsJsonText) as {
        scopes: { tenant: string[]; user: string[] };
      };
      assert.deepEqual(parsedJson, body.template.permissionsJson);
      assert.ok(parsedJson.scopes.tenant.includes('im:message'));
      assert.ok(parsedJson.scopes.tenant.includes('im:message.p2p_msg:readonly'));
      assert.ok(parsedJson.scopes.tenant.includes('im:message:send_as_bot'));
      assert.ok(parsedJson.scopes.tenant.includes('im:resource'));
      assert.ok(parsedJson.scopes.tenant.includes('contact:user.base:readonly'));

      // Strict red line: ZERO group-chat scopes in batch-import permissions JSON.
      for (const scope of [...parsedJson.scopes.tenant, ...parsedJson.scopes.user]) {
        assert.equal(scope.includes('group'), false, `unexpected group scope: ${scope}`);
        assert.equal(scope.startsWith('im:chat'), false, `unexpected chat management scope: ${scope}`);
      }

      const receiveEvent = body.template.requiredEvents.find(
        (ev) => ev.eventType === 'im.message.receive_v1',
      );
      assert.ok(receiveEvent);
      assert.equal(receiveEvent.deliveryMode, 'websocket');
      assert.equal(receiveEvent.required, true);
      assert.ok(body.template.steps.length >= 4);
    } finally {
      await server.close();
      await h.cleanup();
    }
  });

  it('PUT /api/im/feishu/config detects paired remote peer same-appId conflict (409) across subpaths, skips self HTTP probe & invalid schemes, allows lark-cli switch, and honors force=true', async () => {
    const receivedTokens: string[] = [];
    const selfProbeHits: string[] = [];
    const peerApp = express();
    peerApp.get('/friday/api/im/feishu/status', (req, res) => {
      const token = String(req.headers['x-node-token'] ?? '');
      if (token === 'self_ignored_token') {
        selfProbeHits.push(token);
      }
      receivedTokens.push(token);
      res.json({
        ok: true,
        config: {
          enabled: true,
          mode: 'sdk',
          appId: 'cli_shared_conflict_999',
        },
      });
    });
    const peerServer = await startExpressServer(peerApp);

    const tmpNodesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-nodes-v362-'));
    const nodesFilePath = path.join(tmpNodesDir, 'nodes.json');
    fs.writeFileSync(
      nodesFilePath,
      JSON.stringify({
        nodes: [
          {
            id: 'node-win-peer',
            peerId: 'node-win-peer',
            name: 'Win 工作机',
            url: `${peerServer.baseUrl}/friday`,
            token: 'node_secret_token_alpha_1234',
          },
          {
            id: 'node-mac-v362',
            peerId: 'node-mac-v362',
            name: 'Self Mirror Should Be Ignored',
            url: `${peerServer.baseUrl}/friday`,
            token: 'self_ignored_token',
          },
          {
            id: 'node-bad-scheme',
            peerId: 'node-bad-scheme',
            name: 'Invalid Scheme Peer',
            url: 'ftp://invalid.example.local/friday',
            token: 'bad_scheme_token',
          },
        ],
      }),
      'utf8',
    );

    const h = createHarness({
      peerId: 'node-mac-v362',
      nodesFilePath,
      larkCliAppId: 'cli_unique_lark_cli_001',
    });
    const server = await startExpressServer(h.app);

    try {
      // 1. Attempting to bind same appId as paired Win peer -> 409 Conflict, DB untouched.
      const conflictRes = await fetch(`${server.baseUrl}/api/im/feishu/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'sdk',
          appId: 'cli_shared_conflict_999',
          appSecret: 'sec_initial_not_persisted',
          enabled: true,
        }),
      });
      assert.equal(conflictRes.status, 409);
      const conflictBody = (await conflictRes.json()) as {
        ok: boolean;
        code: string;
        conflicts: Array<{ scope: string; nodeId: string; nodeName: string; appId: string }>;
        details: { conflicts: Array<{ nodeId: string }> };
      };
      assert.equal(conflictBody.ok, false);
      assert.equal(conflictBody.code, 'FEISHU_APP_ID_CONFLICT');
      assert.equal(conflictBody.conflicts.length, 1);
      assert.equal(conflictBody.conflicts[0]?.scope, 'remote');
      assert.equal(conflictBody.conflicts[0]?.nodeId, 'node-win-peer');
      assert.equal(conflictBody.conflicts[0]?.nodeName, 'Win 工作机');
      assert.equal(conflictBody.details.conflicts.length, 1);
      assert.ok(receivedTokens.includes('node_secret_token_alpha_1234'));
      assert.equal(selfProbeHits.length, 0, 'selfPeerId must be skipped before HTTP probe');

      // Verify DB was NOT mutated on 409.
      const storedAfterConflict = h.imRepo.getSettings('feishu');
      assert.equal(storedAfterConflict.appId, '');
      assert.equal(storedAfterConflict.enabled, false);

      // 2. Explicit force=true bypasses 409 and persists cleanly.
      const forcedRes = await fetch(`${server.baseUrl}/api/im/feishu/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'sdk',
          appId: 'cli_shared_conflict_999',
          appSecret: 'sec_forced_secret_val',
          enabled: true,
          force: true,
        }),
      });
      assert.equal(forcedRes.status, 200);
      assert.equal(h.imRepo.getSettings('feishu').appId, 'cli_shared_conflict_999');

      // 3. Disabling bridge never triggers conflict even while appId matches peer.
      const disableRes = await fetch(`${server.baseUrl}/api/im/feishu/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      assert.equal(disableRes.status, 200);
      assert.equal(h.imRepo.getSettings('feishu').enabled, false);

      // 4. Switching to lark-cli checks lark-cli's own unique appId, NOT the stale unused SDK appId.
      const larkCliSwitchRes = await fetch(`${server.baseUrl}/api/im/feishu/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'lark-cli', enabled: true }),
      });
      assert.equal(larkCliSwitchRes.status, 200);
      assert.equal(h.imRepo.getSettings('feishu').mode, 'lark-cli');
    } finally {
      await server.close();
      await peerServer.close();
      await h.cleanup();
      fs.rmSync(tmpNodesDir, { recursive: true, force: true });
    }
  });

  it('PUT /api/im/feishu/config detects local duplicate App ID bindings and allows force override', async () => {
    const h = createHarness({
      listLocalDuplicateBindings: (candidateAppId) =>
        candidateAppId === 'cli_local_dup_777'
          ? [
              {
                nodeId: 'local-secondary-instance',
                nodeName: '本机辅助实例',
                appId: 'cli_local_dup_777',
                enabled: true,
                mode: 'sdk',
              },
            ]
          : [],
    });
    const server = await startExpressServer(h.app);
    try {
      const res = await fetch(`${server.baseUrl}/api/im/feishu/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'sdk', appId: 'cli_local_dup_777', enabled: true }),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as {
        code: string;
        conflicts: Array<{ scope: string; nodeName: string }>;
      };
      assert.equal(body.code, 'FEISHU_APP_ID_CONFLICT');
      assert.equal(body.conflicts[0]?.scope, 'local');
      assert.equal(body.conflicts[0]?.nodeName, '本机辅助实例');

      const forceRes = await fetch(`${server.baseUrl}/api/im/feishu/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'sdk', appId: 'cli_local_dup_777', enabled: true, force: true }),
      });
      assert.equal(forceRes.status, 200);
    } finally {
      await server.close();
      await h.cleanup();
    }
  });

  it('POST /api/im/feishu/test-message enforces disabled/unbound preconditions and sends green 1v1 card strictly to p2pChatId', async () => {
    const h = createHarness();
    const server = await startExpressServer(h.app);
    try {
      // 1. Disabled -> 400 FEISHU_BRIDGE_DISABLED
      const disabledRes = await fetch(`${server.baseUrl}/api/im/feishu/test-message`, {
        method: 'POST',
      });
      assert.equal(disabledRes.status, 400);
      const disabledBody = (await disabledRes.json()) as { code: string };
      assert.equal(disabledBody.code, 'FEISHU_BRIDGE_DISABLED');

      // 2. Enabled without owner/p2pChatId -> 400 FEISHU_OWNER_NOT_BOUND
      await h.service.updateConfig({
        mode: 'sdk',
        appId: 'cli_selftest_123',
        appSecret: 'sec_selftest_secret_456',
        enabled: true,
      });
      const unboundRes = await fetch(`${server.baseUrl}/api/im/feishu/test-message`, {
        method: 'POST',
      });
      assert.equal(unboundRes.status, 400);
      const unboundBody = (await unboundRes.json()) as { code: string };
      assert.equal(unboundBody.code, 'FEISHU_OWNER_NOT_BOUND');

      // 3. Bound owner + p2pChatId -> sends green interactive self-test card strictly to p2pChatId.
      h.imRepo.claimOwnerIfUnset({
        ownerOpenId: 'ou_owner_boss_999999',
        ownerName: '黄皮耗子',
        p2pChatId: 'oc_p2p_private_chat_8888',
      });

      const okRes = await fetch(`${server.baseUrl}/api/im/feishu/test-message`, {
        method: 'POST',
      });
      assert.equal(okRes.status, 200);
      const okBody = (await okRes.json()) as {
        ok: boolean;
        messageId: string;
        chatIdMasked: string;
        coordinatorName: string;
        ownerName: string;
      };
      assert.equal(okBody.ok, true);
      assert.match(okBody.messageId, /^om_self_test_/);
      assert.equal(okBody.coordinatorName, '阿尔宙斯');
      assert.equal(okBody.ownerName, '黄皮耗子');
      assert.equal(okBody.chatIdMasked.includes('oc_p2p_private_chat_8888'), false);

      const transport = h.getActiveTransport();
      assert.ok(transport);
      assert.equal(transport.sentCards.length, 1);
      assert.equal(transport.sentCards[0]?.chatId, 'oc_p2p_private_chat_8888');
      assert.equal(transport.sentCards[0]?.card.header?.template, 'green');
    } finally {
      await server.close();
      await h.cleanup();
    }
  });

  it('GET /api/im/feishu/diagnostics exports strictly sanitized report with zero plaintext appSecret or token leakage', async () => {
    const rawSecret = 'sec_SUPER"SECRET\\RAW_987654321';
    const rawBearer = 'sk_live_bearer_secret_987654321';
    const rawNodeToken = 'nt_peer_node_secret_654321';
    const rawTenantToken = 't-feishuTenantToken1234567890abcdef';

    const h = createHarness();
    const server = await startExpressServer(h.app);
    try {
      await h.service.updateConfig({
        mode: 'sdk',
        appId: 'cli_diag_app_101',
        appSecret: rawSecret,
        enabled: true,
      });
      h.imRepo.claimOwnerIfUnset({
        ownerOpenId: 'ou_owner_secret_id_123456',
        ownerName: '黄皮耗子',
        p2pChatId: 'oc_p2p_chat_secret_654321',
      });

      const transport = h.getActiveTransport();
      assert.ok(transport);
      // Inject sensitive tokens + raw/JSON-escaped/URL-encoded appSecret into runtime error & JSON payload error paths.
      const jsonSecretPayload = JSON.stringify({
        app_secret: rawSecret,
        tenant_access_token: 'tok_plain_987654',
        access_token: 'acc_plain_334455',
        'x-node-token': 'nt_plain_654321',
        'x-dispatch-token': 'dt_plain_112233',
        authorization: `Bearer ${rawBearer}`,
      });
      transport.emitStatus({
        status: 'error',
        error: `SDK JSON request failed: ${jsonSecretPayload} url=${encodeURIComponent(rawSecret)} tenant=${rawTenantToken} x-node-token=${rawNodeToken}`,
      });
      transport.failNextSendCardError = `send failed with ${rawSecret} and ${rawTenantToken} payload=${jsonSecretPayload}`;
      const failedTestRes = await fetch(`${server.baseUrl}/api/im/feishu/test-message`, {
        method: 'POST',
      });
      assert.equal(failedTestRes.status, 502);
      const failedBodyText = await failedTestRes.text();
      assert.equal(failedBodyText.includes(rawSecret), false);
      assert.equal(failedBodyText.includes(JSON.stringify(rawSecret).slice(1, -1)), false);
      assert.equal(failedBodyText.includes('tok_plain_987654'), false);
      assert.equal(failedBodyText.includes('nt_plain_654321'), false);
      assert.equal(failedBodyText.includes('dt_plain_112233'), false);
      assert.equal(failedBodyText.includes(rawTenantToken), false);

      const diagRes = await fetch(`${server.baseUrl}/api/im/feishu/diagnostics`);
      assert.equal(diagRes.status, 200);
      const diagPayload = (await diagRes.json()) as {
        ok: boolean;
        diagnostics: {
          sanitized: boolean;
          positioning: string;
          config: {
            hasAppSecret: boolean;
            appSecretStatus: string;
            ownerOpenIdMasked: string | null;
            p2pChatIdMasked: string | null;
          };
          runtime: { lastError: string | null };
          checks: Array<{ id: string; status: string }>;
          recentEvents: Array<{ kind: string; message: string }>;
        };
      };

      assert.equal(diagPayload.ok, true);
      assert.equal(diagPayload.diagnostics.sanitized, true);
      assert.equal(diagPayload.diagnostics.positioning, 'coordinator_1v1_only');
      assert.equal(diagPayload.diagnostics.config.hasAppSecret, true);
      assert.equal(diagPayload.diagnostics.config.appSecretStatus, 'configured');
      assert.ok(diagPayload.diagnostics.config.ownerOpenIdMasked?.includes('…'));
      assert.ok(diagPayload.diagnostics.config.p2pChatIdMasked?.includes('…'));
      assert.equal(diagPayload.diagnostics.checks.length, 6);
      assert.ok(diagPayload.diagnostics.recentEvents.length >= 2);

      // Strict red line: ZERO plaintext/JSON-escaped/URL-encoded secrets or tokens anywhere in serialized response.
      const serialized = JSON.stringify(diagPayload);
      assert.equal(serialized.includes(rawSecret), false, 'raw appSecret leaked!');
      assert.equal(serialized.includes(JSON.stringify(rawSecret).slice(1, -1)), false, 'JSON-escaped appSecret leaked!');
      assert.equal(serialized.includes(encodeURIComponent(rawSecret)), false, 'URL-encoded appSecret leaked!');
      assert.equal(serialized.includes('SUPER'), false, 'partial appSecret leaked!');
      assert.equal(serialized.includes('RAW_987654321'), false, 'tail of escaped appSecret leaked!');
      assert.equal(serialized.includes(rawBearer), false, 'Bearer token leaked!');
      assert.equal(serialized.includes(rawNodeToken), false, 'x-node-token leaked!');
      assert.equal(serialized.includes('tok_plain_987654'), false, 'JSON tenant_access_token leaked!');
      assert.equal(serialized.includes('acc_plain_334455'), false, 'JSON access_token leaked!');
      assert.equal(serialized.includes('nt_plain_654321'), false, 'JSON x-node-token leaked!');
      assert.equal(serialized.includes('dt_plain_112233'), false, 'JSON x-dispatch-token leaked!');
      assert.equal(serialized.includes(rawTenantToken), false, 'Feishu tenant token leaked!');
      assert.equal(serialized.includes('ou_owner_secret_id_123456'), false, 'raw ownerOpenId leaked!');
      assert.equal(serialized.includes('oc_p2p_chat_secret_654321'), false, 'raw p2pChatId leaked!');
      assert.ok(serialized.includes('[REDACTED]'));
    } finally {
      await server.close();
      await h.cleanup();
    }
  });

  it('Preserves JSON 404 for retired group-binding routes alongside new self-service endpoints', async () => {
    const h = createHarness();
    const server = await startExpressServer(h.app);
    try {
      for (const retiredPath of ['/api/im/feishu/chats', '/api/im/feishu/bindings', '/api/im/feishu/sync-channel']) {
        const res = await fetch(`${server.baseUrl}${retiredPath}`);
        assert.equal(res.status, 404);
        const body = (await res.json()) as { ok: boolean; code: string };
        assert.equal(body.ok, false);
        assert.equal(body.code, 'IM_ROUTE_NOT_FOUND');
      }
    } finally {
      await server.close();
      await h.cleanup();
    }
  });
});
