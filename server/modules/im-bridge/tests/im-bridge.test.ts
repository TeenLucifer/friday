import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  buildCanonicalAgentKey,
  buildCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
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
import {
  createGroupChatService,
  MAIN_GROUP_CHANNEL_ID,
} from '@/modules/group-chat/index.js';
import {
  createImBridgeRouter,
  createImBridgeService,
  FeishuLarkCliTransport,
  formatCompactNodeLabel,
  normalizeLarkCliInboundEvent,
  normalizeSdkInboundEvent,
  sanitizeInboundFeishuText,
  splitMarkdownForFeishuCards,
  type FeishuBotInfo,
  type FeishuInboundEvent,
  type FeishuInteractiveCard,
  type FeishuTransport,
  type FeishuTransportStatusUpdate,
} from '@/modules/im-bridge/index.js';
import { createTasksService } from '@/modules/tasks/index.js';

class MockFeishuTransport implements FeishuTransport {
  readonly mode: FeishuBridgeMode;
  readonly appId?: string;
  readonly appSecret?: string;
  public started = false;
  public stopped = false;
  public sentCards: Array<{ chatId: string; card: FeishuInteractiveCard }> = [];
  public sentImages: Array<{ chatId: string; filename: string; size: number }> = [];
  public botInfo: FeishuBotInfo;
  private onEventCb: ((event: FeishuInboundEvent) => void | Promise<void>) | null = null;
  private onStatusCb: ((update: FeishuTransportStatusUpdate) => void) | null = null;
  private msgSeq = 0;

  constructor(options: {
    mode: FeishuBridgeMode;
    appId?: string;
    appSecret?: string;
    botInfo?: Partial<FeishuBotInfo>;
  }) {
    this.mode = options.mode;
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.botInfo = {
      reachable: true,
      appId: options.appId ?? 'cli_mock_app',
      botName: options.botInfo?.botName ?? '阿尔宙斯 Bot',
      botOpenId: options.botInfo?.botOpenId ?? 'ou_bot_1',
      ownerOpenId: options.botInfo?.ownerOpenId ?? null,
      ownerName: options.botInfo?.ownerName ?? null,
      larkCliReady: options.mode === 'lark-cli',
      ...options.botInfo,
    };
  }

  async start(
    onEvent: (event: FeishuInboundEvent) => void | Promise<void>,
    onStatusChange?: (update: FeishuTransportStatusUpdate) => void,
  ): Promise<void> {
    this.onEventCb = onEvent;
    this.onStatusCb = onStatusChange ?? null;
    this.started = true;
    this.onStatusCb?.({ status: 'connected', error: null });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.started = false;
    this.onEventCb = null;
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    return this.botInfo;
  }

  async sendCard(chatId: string, card: FeishuInteractiveCard): Promise<{ messageId: string }> {
    this.sentCards.push({ chatId, card });
    this.msgSeq += 1;
    return { messageId: `om_out_card_${this.msgSeq}` };
  }

  async sendImage(
    chatId: string,
    imageBuffer: Buffer,
    filename: string,
  ): Promise<{ messageId: string; imageKey: string }> {
    this.sentImages.push({ chatId, filename, size: imageBuffer.length });
    this.msgSeq += 1;
    return { messageId: `om_out_img_${this.msgSeq}`, imageKey: `img_out_${this.msgSeq}` };
  }

  async downloadMessageImage(
    _messageId: string,
    imageKey: string,
    destPath: string,
  ): Promise<{ path: string }> {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    await fs.promises.writeFile(destPath, png1x1);
    return { path: destPath || `${imageKey}.png` };
  }

  async emitInbound(event: FeishuInboundEvent): Promise<void> {
    if (!this.onEventCb) {
      throw new Error('MockFeishuTransport is not started');
    }
    await this.onEventCb(event);
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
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
  coordId?: string;
  coordName?: string;
  coordAvatar?: number;
  seedCoordinator?: boolean;
  botInfo?: Partial<FeishuBotInfo>;
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-im-v320-'));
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

  const peerId = options?.peerId ?? 'node-mac-v320';
  const nodeName = options?.nodeName ?? 'Mac-v320';
  const coordId = options?.coordId ?? 'friday-high';
  const coordName = options?.coordName ?? '阿尔宙斯';
  const coordAvatar = options?.coordAvatar ?? 493;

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
      id: coordId,
      nodeId: peerId,
      name: coordName,
      isCoordinator: true,
      provider: 'agy',
      sessionId: 'sess-coord-1',
      avatarPokemonId: coordAvatar,
      status: 'active',
    });
  }

  agentsRepo.createAgent({
    id: 'eng-1',
    nodeId: peerId,
    name: '工程 1 号',
    isCoordinator: false,
    provider: 'agy',
    sessionId: 'sess-eng-1',
    avatarPokemonId: 8,
    status: 'active',
  });

  const transports: MockFeishuTransport[] = [];
  const service = createImBridgeService({
    repository: imRepo,
    groupChatService: groupService,
    agentsService,
    assetsDir,
    getUserDisplayName: () => '黄皮耗子',
    transportFactory: (opts) => {
      const t = new MockFeishuTransport({
        mode: opts.mode,
        appId: opts.appId,
        appSecret: opts.appSecret,
        botInfo: options?.botInfo,
      });
      transports.push(t);
      return t;
    },
    probeLarkCli: async () => ({
      installed: true,
      botReady: true,
      appId: 'cli_mock_app',
      ownerOpenId: null,
      ownerName: null,
    }),
  });

  const coordDmChannelId = buildCanonicalDmChannelId(buildCanonicalAgentKey(peerId, coordId), USER_GLOBAL_ID);

  return {
    tmpDir,
    assetsDir,
    db,
    peerId,
    coordId,
    coordDmChannelId,
    tasksRepo,
    agentsRepo,
    groupRepo,
    imRepo,
    tasksService,
    agentsService,
    groupService,
    service,
    getActiveTransport: () => transports[transports.length - 1],
    transports,
    cleanup: async () => {
      await service.stop();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe('FRIDAY v3.2.0 Feishu Coordinator-1v1 Bridge (Red Lines 1-7)', () => {
  it('Red Line 1: lossless in-place migration clears 5 legacy group bindings, preserves credentials/owner/dedupe history, and returns 404 JSON on all retired group routes', async () => {
    const h = createHarness();
    try {
      // Seed realistic Mac legacy state: 5 group bindings, p2pTargetChannelId='group', defaultSyncMode='important',
      // existing credentials, owner, p2pChatId, and historical im_message_map dedupe rows.
      h.imRepo.updateSettings({
        enabled: true,
        mode: 'sdk',
        appId: 'cli_mac_existing',
        appSecret: 'sec_mac_super_secret_888',
        ownerOpenId: 'ou_mac_boss',
        ownerName: '黄皮耗子',
        defaultSyncMode: 'important',
        p2pTargetChannelId: 'group',
        p2pChatId: 'oc_mac_p2p_1',
      });
      const legacyTs = new Date().toISOString();
      const insertLegacyBinding = h.db.prepare(`
        INSERT INTO im_channel_bindings (
          platform, friday_channel_id, friday_channel_title, friday_channel_kind,
          external_chat_id, external_chat_name, sync_mode, enabled, created_at, updated_at
        ) VALUES ('feishu', ?, ?, 'project', ?, ?, 'important', 1, ?, ?)
      `);
      for (let i = 1; i <= 5; i += 1) {
        insertLegacyBinding.run(
          `project:legacy-${i}`,
          `旧项目群 ${i}`,
          `oc_legacy_group_${i}`,
          `飞书旧群 ${i}`,
          legacyTs,
          legacyTs,
        );
      }
      h.imRepo.recordMessageMap({
        platform: 'feishu',
        fridayMsgUid: 'hist-uid-1',
        externalMsgId: 'om_hist_1',
        direction: 'out',
      });
      assert.equal(h.imRepo.listBindings('feishu').length, 5);

      // Boot bridge -> triggers lossless v3.2.0 cleanup!
      await h.service.startIfEnabled();

      // 1. All 5 legacy bindings cleared; credentials/owner/p2pChatId/dedupe history 100% preserved.
      assert.equal(h.imRepo.listBindings('feishu').length, 0);
      assert.equal('createBinding' in h.imRepo, false);
      assert.equal('updateBinding' in h.imRepo, false);
      assert.equal('deleteBinding' in h.imRepo, false);
      assert.equal(typeof h.imRepo.listBindings, 'function');
      assert.equal(typeof h.imRepo.migrateLegacyV320CoordinatorOnly, 'function');
      const rawSettings = h.imRepo.getSettings('feishu');
      assert.equal(rawSettings.enabled, true);
      assert.equal(rawSettings.mode, 'sdk');
      assert.equal(rawSettings.appId, 'cli_mac_existing');
      assert.equal(rawSettings.appSecret, 'sec_mac_super_secret_888');
      assert.equal(rawSettings.ownerOpenId, 'ou_mac_boss');
      assert.equal(rawSettings.ownerName, '黄皮耗子');
      assert.equal(rawSettings.p2pChatId, 'oc_mac_p2p_1');
      assert.equal(rawSettings.p2pTargetChannelId, h.coordDmChannelId);
      assert.equal(h.imRepo.hasFridayMessage('hist-uid-1', { platform: 'feishu' }), true);

      // 2. REST API contract & 404 on every retired group/binding endpoint.
      const app = express();
      app.use(express.json());
      app.use('/api/im/feishu', createImBridgeRouter(h.service));
      const srv = await startExpressServer(app);

      try {
        const statusRes = await fetch(`${srv.baseUrl}/api/im/feishu/status`);
        assert.equal(statusRes.status, 200);
        const statusJson = (await statusRes.json()) as any;
        assert.equal(statusJson.ok, true);
        assert.equal(statusJson.config.appId, 'cli_mac_existing');
        assert.equal(statusJson.config.hasAppSecret, true);
        assert.equal(statusJson.config.appSecretMasked.includes('sec_mac_super_secret_888'), false);
        assert.equal('appSecret' in statusJson.config, false);
        assert.equal('bindings' in statusJson, false);
        assert.equal('p2pTargetChannelId' in statusJson.config, false);
        assert.equal('defaultSyncMode' in statusJson.config, false);
        assert.deepEqual(statusJson.coordinator, {
          agentId: 'friday-high',
          name: '阿尔宙斯',
          avatarPokemonId: 493,
          dmChannelId: h.coordDmChannelId,
        });
        assert.equal(statusJson.runtime.status, 'connected');
        assert.equal(statusJson.runtime.botName, '阿尔宙斯 Bot');
        assert.ok(typeof statusJson.runtime.connectedAt === 'string');

        for (const [method, endpoint] of [
          ['GET', '/api/im/feishu/chats'],
          ['POST', '/api/im/feishu/bindings'],
          ['PATCH', '/api/im/feishu/bindings/1'],
          ['DELETE', '/api/im/feishu/bindings/1'],
          ['POST', '/api/im/feishu/sync-channel'],
          ['POST', '/api/im/feishu/sync-all-projects'],
        ] as const) {
          const res = await fetch(`${srv.baseUrl}${endpoint}`, {
            method,
            headers: { 'Content-Type': 'application/json' },
            ...(method !== 'GET' ? { body: '{}' } : {}),
          });
          assert.equal(res.status, 404, `Retired route ${method} ${endpoint} must return 404`);
          const body = (await res.json()) as { ok?: boolean; code?: string };
          assert.equal(body.ok, false);
          assert.equal(body.code, 'IM_ROUTE_NOT_FOUND');
        }
      } finally {
        await srv.close();
      }
    } finally {
      await h.cleanup();
    }
  });

  it('Red Line 2 & 3: ignores all Feishu group messages, atomically claims owner on first P2P (race-safe), blocks strangers, auto-creates coordinator DM, passes slash text verbatim, and supports POST /reset-owner', async () => {
    const h = createHarness({
      peerId: 'node-win-fresh',
      nodeName: 'Win-Fresh',
      coordId: 'groudon',
      coordName: '固拉多',
      coordAvatar: 383,
    });
    try {
      // Fresh node (like Win): enabled with SDK credentials, NO ownerOpenId, NO p2pChatId, NO DM channel yet.
      await h.service.updateConfig({
        enabled: true,
        mode: 'sdk',
        appId: 'cli_win_new',
        appSecret: 'sec_win_secret_123',
      });
      const transport = h.getActiveTransport();
      assert.ok(transport?.started);
      assert.equal(h.groupRepo.getChannelById(h.coordDmChannelId), null);

      // 1. Red Line 2: Inbound Feishu GROUP message while unclaimed -> 0 write, 0 owner claim!
      await transport.emitInbound({
        messageId: 'om_group_ignored_1',
        chatId: 'oc_some_feishu_group',
        chatType: 'group',
        senderOpenId: 'ou_group_sender',
        senderType: 'user',
        messageType: 'text',
        text: '群里发一条消息，绝不能写入或认主',
        rawContent: '{"text":"群里发一条消息，绝不能写入或认主"}',
        imageKeys: [],
        mentions: [],
      });
      assert.equal(h.imRepo.getSettings('feishu').ownerOpenId, '');
      assert.equal(h.imRepo.getSettings('feishu').p2pChatId, null);
      assert.equal(h.groupRepo.getChannelById(h.coordDmChannelId), null);

      // 2. Red Line 3: Concurrent first-P2P atomic claim race — only ONE winner claims ownership!
      await Promise.all([
        transport.emitInbound({
          messageId: 'om_p2p_boss_first',
          chatId: 'oc_p2p_boss',
          chatType: 'p2p',
          senderOpenId: 'ou_real_boss',
          senderType: 'user',
          messageType: 'text',
          text: '/dm 帮我看下 /plan 和 /sync 进度',
          rawContent: '{"text":"/dm 帮我看下 /plan 和 /sync 进度"}',
          imageKeys: [],
          mentions: [],
        }),
        transport.emitInbound({
          messageId: 'om_p2p_stranger_race',
          chatId: 'oc_p2p_stranger',
          chatType: 'p2p',
          senderOpenId: 'ou_stranger_race',
          senderType: 'user',
          messageType: 'text',
          text: '陌生人抢注尝试',
          rawContent: '{"text":"陌生人抢注尝试"}',
          imageKeys: [],
          mentions: [],
        }),
      ]);

      const afterClaim = h.imRepo.getSettings('feishu');
      assert.equal(afterClaim.ownerOpenId, 'ou_real_boss');
      assert.equal(afterClaim.p2pChatId, 'oc_p2p_boss');

      // Auto-created coordinator DM exists with both participants, contains ONLY boss's message (slash text verbatim!).
      const createdDm = h.groupRepo.getChannelById(h.coordDmChannelId);
      assert.ok(createdDm, 'first inbound P2P must auto-create coordinator 1v1 DM via ensureDmChannel');
      assert.equal(createdDm.participants.some((p) => p.key === USER_GLOBAL_ID), true);
      assert.equal(
        createdDm.participants.some((p) => p.key === buildCanonicalAgentKey(h.peerId, 'groudon')),
        true,
      );
      const dmMsgs = h.groupRepo.listMessages({ channelId: h.coordDmChannelId }).messages;
      assert.equal(dmMsgs.length, 1);
      assert.equal(dmMsgs[0].content, '/dm 帮我看下 /plan 和 /sync 进度');
      assert.equal(transport.sentCards.length, 0, 'no slash command reply or inbound echo to Feishu');

      // 3. Subsequent stranger P2P -> strictly blocked (0 write).
      await transport.emitInbound({
        messageId: 'om_p2p_stranger_2',
        chatId: 'oc_p2p_stranger',
        chatType: 'p2p',
        senderOpenId: 'ou_stranger_2',
        senderType: 'user',
        messageType: 'text',
        text: '越权刺探',
        rawContent: '{"text":"越权刺探"}',
        imageKeys: [],
        mentions: [],
      });
      assert.equal(h.groupRepo.listMessages({ channelId: h.coordDmChannelId }).messages.length, 1);

      // 4. POST /api/im/feishu/reset-owner clears ONLY owner & p2pChatId, preserving credentials & enabled!
      const app = express();
      app.use(express.json());
      app.use('/api/im/feishu', createImBridgeRouter(h.service));
      const srv = await startExpressServer(app);
      try {
        const resetRes = await fetch(`${srv.baseUrl}/api/im/feishu/reset-owner`, { method: 'POST' });
        assert.equal(resetRes.status, 200);
        const resetJson = (await resetRes.json()) as any;
        assert.equal(resetJson.ok, true);
        assert.equal(resetJson.config.ownerOpenId, '');
        assert.equal(resetJson.config.ownerName, '');
        assert.equal(resetJson.config.p2pChatId, null);
        assert.equal(resetJson.config.enabled, true);
        assert.equal(resetJson.config.appId, 'cli_win_new');
        assert.equal(resetJson.config.hasAppSecret, true);
        assert.equal(h.imRepo.getSettings('feishu').appSecret, 'sec_win_secret_123');
      } finally {
        await srv.close();
      }

      // 5. After reset-owner, new owner P2P can claim ownership cleanly.
      await transport.emitInbound({
        messageId: 'om_p2p_new_owner',
        chatId: 'oc_p2p_new_owner',
        chatType: 'p2p',
        senderOpenId: 'ou_new_owner',
        senderType: 'user',
        messageType: 'text',
        text: '新主人上线',
        rawContent: '{"text":"新主人上线"}',
        imageKeys: [],
        mentions: [],
      });
      assert.equal(h.imRepo.getSettings('feishu').ownerOpenId, 'ou_new_owner');
      assert.equal(h.imRepo.getSettings('feishu').p2pChatId, 'oc_p2p_new_owner');
      assert.equal(h.groupRepo.listMessages({ channelId: h.coordDmChannelId }).messages.length, 2);
    } finally {
      await h.cleanup();
    }
  });

  it('Red Line 4, 5 & 6: bidirectional text+image with 0 loop/echo, 0 important-mode drop, 0 cross-node/group/worker bleed, and 0 disconnect on coordinator rename & sessionId switch', async () => {
    const h = createHarness();
    try {
      // Even if legacy DB column had `defaultSyncMode: 'important'`, v3.2.0 coordinator 1v1 pushes 100% of replies!
      h.imRepo.updateSettings({
        enabled: true,
        mode: 'sdk',
        appId: 'cli_mac_test',
        appSecret: 'sec_mac_test',
        ownerOpenId: 'ou_boss',
        ownerName: '黄皮耗子',
        defaultSyncMode: 'important',
        p2pChatId: 'oc_p2p_mac',
      });
      await h.service.startIfEnabled();
      const transport = h.getActiveTransport();
      const coordKey = buildCanonicalAgentKey(h.peerId, h.coordId);

      // 1. Inbound Feishu P2P image + text -> writes to coordinator DM, 0 echo back to Feishu!
      await transport.emitInbound({
        messageId: 'om_in_img_1',
        chatId: 'oc_p2p_mac',
        chatType: 'p2p',
        senderOpenId: 'ou_boss',
        senderType: 'user',
        messageType: 'image',
        text: '看下这张截图',
        rawContent: '{"image_key":"img_in_1"}',
        imageKeys: ['img_in_1'],
        mentions: [],
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, 0);
      assert.equal(transport.sentImages.length, 0);
      const inboundMsgs = h.groupRepo.listMessages({ channelId: h.coordDmChannelId }).messages;
      assert.equal(inboundMsgs.length, 1);
      assert.equal(inboundMsgs[0].attachments?.length, 1);

      // Duplicate inbound externalMsgId -> 0 duplicate write.
      await transport.emitInbound({
        messageId: 'om_in_img_1',
        chatId: 'oc_p2p_mac',
        chatType: 'p2p',
        senderOpenId: 'ou_boss',
        senderType: 'user',
        messageType: 'image',
        text: '看下这张截图',
        rawContent: '{"image_key":"img_in_1"}',
        imageKeys: ['img_in_1'],
        mentions: [],
      });
      assert.equal(h.groupRepo.listMessages({ channelId: h.coordDmChannelId }).messages.length, 1);

      // 2. Web UI boss message (`senderType: 'user'`) & system message -> 0 echo to Feishu!
      await h.groupService.sendMessage({
        channelId: h.coordDmChannelId,
        senderType: 'user',
        callerActorKey: USER_GLOBAL_ID,
        content: '电脑端老板自发消息，不应回显飞书',
      });
      h.groupService.postSystemFallback({
        channelId: h.coordDmChannelId,
        content: '系统内部提示，不应推飞书',
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, 0);

      // 3. Local coordinator ordinary reply + image attachment -> 100% pushed directly to Feishu (NOT dropped by important)!
      const outboundImgPath = path.join(h.assetsDir, 'coord-chart.png');
      fs.writeFileSync(
        outboundImgPath,
        Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
          'base64',
        ),
      );
      const coordReply = await h.groupService.sendMessage({
        channelId: h.coordDmChannelId,
        senderType: 'owner',
        callerActorKey: coordKey,
        nodeId: h.peerId,
        agentId: h.coordId,
        content: '收到！普通 1v1 文字和图片回复必须 100% 直推飞书。',
        artifacts: [outboundImgPath],
      });
      await waitForCondition(() => transport.sentCards.length === 1 && transport.sentImages.length === 1);
      assert.equal(transport.sentCards.length, 1);
      assert.equal(transport.sentCards[0].chatId, 'oc_p2p_mac');
      assert.equal(transport.sentCards[0].card.header?.title.content, '阿尔宙斯');
      assert.equal(transport.sentImages.length, 1);
      assert.equal(transport.sentImages[0].chatId, 'oc_p2p_mac');

      // Replaying the exact same msgUid -> 0 duplicate push!
      await h.service.handleOutboundMessage(coordReply.message, { origin: 'local', isReplay: false });
      assert.equal(transport.sentCards.length, 1);
      assert.equal(transport.sentImages.length, 1);

      // 4. Red Line 5: Zero cross-node bleed & zero group/project/other-worker bleed!
      //    a) Remote-synced / replayed message on same channelId or remote coordinator DM -> 0 push!
      await h.service.handleOutboundMessage(
        {
          ...coordReply.message,
          msgUid: 'remote-synced-uid-1',
          nodeId: 'node-xiaoxin',
          senderName: '骑拉帝纳',
        },
        { origin: 'remote', isReplay: false },
      );
      await h.service.handleOutboundMessage(
        {
          ...coordReply.message,
          msgUid: 'local-replay-uid-1',
        },
        { origin: 'local', isReplay: true },
      );
      //    b) Main group, Project group, and other local worker DM -> 0 push!
      await h.groupService.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'owner',
        callerActorKey: coordKey,
        nodeId: h.peerId,
        agentId: h.coordId,
        content: '总群发言不推飞书',
      });
      const workerDm = await h.groupService.ensureDmChannel({
        toAgentId: 'eng-1',
        toNodeId: h.peerId,
        callerActorKey: USER_GLOBAL_ID,
      });
      await h.groupService.sendMessage({
        channelId: workerDm.channel.id,
        senderType: 'member',
        callerActorKey: buildCanonicalAgentKey(h.peerId, 'eng-1'),
        nodeId: h.peerId,
        agentId: 'eng-1',
        content: '其他员工单聊不推飞书',
      });
      await h.tasksService.createTask({ id: 'proj-isolated', title: '隔离项目', status: 'in_progress' });
      await h.tasksService.bindTaskMember('proj-isolated', { agentId: h.coordId, memberRole: 'pm' });
      const projCh = h.groupRepo.findProjectChannel(h.peerId, 'proj-isolated')!;
      await h.groupService.sendMessage({
        channelId: projCh.id,
        senderType: 'owner',
        callerActorKey: coordKey,
        nodeId: h.peerId,
        agentId: h.coordId,
        content: '项目群发言不推飞书',
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, 1, 'Red Line 5: zero bleed from remote/replay/group/project/worker-DM');

      // 5. Red Line 6: Coordinator rename & sessionId switch -> 0 disconnect!
      await h.agentsService.updateAgent(h.coordId, {
        name: '超级阿尔宙斯',
        sessionId: 'sess-coord-rotated-999',
      });
      assert.equal(h.service.resolveLocalCoordinator().name, '超级阿尔宙斯');
      assert.equal(h.service.resolveLocalCoordinator().dmChannelId, h.coordDmChannelId);

      await transport.emitInbound({
        messageId: 'om_after_rename',
        chatId: 'oc_p2p_mac',
        chatType: 'p2p',
        senderOpenId: 'ou_boss',
        senderType: 'user',
        messageType: 'text',
        text: '改名换会话后继续发',
        rawContent: '{"text":"改名换会话后继续发"}',
        imageKeys: [],
        mentions: [],
      });
      const afterRenameReply = await h.groupService.sendMessage({
        channelId: h.coordDmChannelId,
        senderType: 'owner',
        callerActorKey: coordKey,
        nodeId: h.peerId,
        agentId: h.coordId,
        sessionId: 'sess-coord-rotated-999',
        content: '改名换会话后零断链回复！',
      });
      await flushMicrotasks();
      assert.ok(afterRenameReply.message.msgUid);
      assert.equal(transport.sentCards.length, 2);
      assert.equal(transport.sentCards[1].card.header?.title.content, '超级阿尔宙斯');
    } finally {
      await h.cleanup();
    }
  });

  it('Red Line 7 & transport resilience: config toggle preserves appSecret without leaking plaintext, POST /test reuses stored secret, and normalizers/cards/LarkCli paths stay intact', async () => {
    const h = createHarness();
    try {
      const app = express();
      app.use(express.json());
      app.use('/api/im/feishu', createImBridgeRouter(h.service));
      const srv = await startExpressServer(app);

      try {
        // Save initial credentials with appSecret.
        const put1 = await fetch(`${srv.baseUrl}/api/im/feishu/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: true,
            mode: 'sdk',
            appId: 'cli_secret_test',
            appSecret: 'sec_never_leak_9999',
          }),
        });
        assert.equal(put1.status, 200);
        const put1Json = (await put1.json()) as any;
        assert.equal(put1Json.config.hasAppSecret, true);
        assert.equal(JSON.stringify(put1Json).includes('sec_never_leak_9999'), false);

        // Toggle enabled=false with empty appSecret -> existing secret MUST remain intact!
        const put2 = await fetch(`${srv.baseUrl}/api/im/feishu/config`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: false,
            appSecret: '',
          }),
        });
        assert.equal(put2.status, 200);
        assert.equal(h.imRepo.getSettings('feishu').appSecret, 'sec_never_leak_9999');

        // POST /test with only mode + appId (no appSecret) reuses stored appSecret cleanly!
        const testRes = await fetch(`${srv.baseUrl}/api/im/feishu/test`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ mode: 'sdk', appId: 'cli_secret_test' }),
        });
        assert.equal(testRes.status, 200);
        const testJson = (await testRes.json()) as any;
        assert.equal(testJson.ok, true);
        assert.equal(testJson.reachable, true);
        assert.equal(h.getActiveTransport().appSecret, 'sec_never_leak_9999');
      } finally {
        await srv.close();
      }

      // Utility checks: normalizers, markdown split, mention sanitize, node labels, and FeishuLarkCliTransport safe cwd.
      const cliEvt = normalizeLarkCliInboundEvent(JSON.stringify({
        message_id: 'om_cli_1',
        chat_id: 'oc_p2p_1',
        chat_type: 'p2p',
        sender_id: 'ou_owner_1',
        sender_type: 'user',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello from lark-cli' }),
      }));
      assert.equal(cliEvt?.chatType, 'p2p');
      assert.equal(cliEvt?.text, 'hello from lark-cli');

      const sdkEvt = normalizeSdkInboundEvent({
        message: {
          message_id: 'om_sdk_1',
          chat_id: 'oc_p2p_2',
          chat_type: 'p2p',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 你好' }),
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot_1' }, name: '阿尔宙斯 Bot' }],
        },
        sender: {
          sender_type: 'user',
          sender_id: { open_id: 'ou_owner_2' },
        },
      });
      assert.equal(sdkEvt?.chatType, 'p2p');
      assert.equal(
        sanitizeInboundFeishuText(sdkEvt!.text, {
          mentions: sdkEvt!.mentions,
          botOpenId: 'ou_bot_1',
          botName: '阿尔宙斯 Bot',
        }),
        '你好',
      );

      const longMd = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 段：${'测试内容'.repeat(12)}`).join('\n\n');
      const chunks = splitMarkdownForFeishuCards(longMd);
      assert.ok(chunks.length > 1);
      assert.ok(chunks.every((c) => c.length <= 3_800));

      assert.equal(formatCompactNodeLabel('node-a', 'My MacBook', 'darwin', 'node-a'), 'Mac');
      assert.equal(formatCompactNodeLabel('node-b', 'DESKTOP-WIN', 'darwin', 'node-a'), 'Win');
      assert.equal(formatCompactNodeLabel('node-c', 'Ubuntu Box', 'linux', 'node-c'), 'Linux');

      // FeishuLarkCliTransport passes relative path + explicit cwd for downloadMessageImage.
      const recordedCalls: Array<{ args: string[]; cwd?: string }> = [];
      const cliTransport = new FeishuLarkCliTransport({
        execCli: async (args, opts) => {
          recordedCalls.push({ args, cwd: opts?.cwd });
          return { code: 0, stdout: JSON.stringify({ ok: true }), stderr: '' };
        },
      });
      const dlDest = path.join(h.assetsDir, 'safe-img.png');
      await cliTransport.downloadMessageImage('om_1', 'img_1', dlDest);
      assert.equal(recordedCalls.length, 1);
      assert.equal(recordedCalls[0].cwd, h.assetsDir);
      assert.equal(recordedCalls[0].args.includes('./safe-img.png'), true);
    } finally {
      await h.cleanup();
    }
  });

  it('Gate 1 P1-1, P1-2 & P2 regressions: reset-owner never resurrects lark-cli owner, non-matching first P2P never inherits wrong name, override testConnection does not pollute runtime, archived+active coordinators resolve active only, and same-owner concurrent double P2P delivers both', async () => {
    let probeCalls = 0;
    const h = createHarness({
      coordId: 'friday-active',
      coordName: '活跃总控',
      coordAvatar: 493,
      botInfo: {
        botName: '现网正式 Bot',
        botOpenId: 'ou_bot_live',
        ownerOpenId: 'ou_lark_old',
        ownerName: '旧Lark主人',
      },
    });
    try {
      // Seed an archived coordinator alongside the active coordinator -> must always pick active!
      h.agentsRepo.createAgent({
        id: '_friday',
        nodeId: h.peerId,
        name: '已归档旧总控',
        isCoordinator: true,
        provider: 'agy',
        sessionId: 'sess-coord-old-archived',
        avatarPokemonId: 150,
        status: 'archived',
      });
      assert.equal(h.service.resolveLocalCoordinator().agentId, 'friday-active');
      assert.equal(h.service.resolveLocalCoordinator().name, '活跃总控');

      // Build a dedicated service with non-empty probeLarkCli returning old lark-cli owner.
      const transports: MockFeishuTransport[] = [];
      const svc = createImBridgeService({
        repository: h.imRepo,
        groupChatService: h.groupService,
        agentsService: h.agentsService,
        assetsDir: h.assetsDir,
        getUserDisplayName: () => '黄皮耗子',
        transportFactory: (opts) => {
          const isTemp = opts.appId === 'cli_temp_probe';
          const t = new MockFeishuTransport({
            mode: opts.mode,
            appId: opts.appId,
            appSecret: opts.appSecret,
            botInfo: isTemp
              ? { botName: '临时测试 Bot', botOpenId: 'ou_bot_temp' }
              : {
                  botName: '现网正式 Bot',
                  botOpenId: 'ou_bot_live',
                  ownerOpenId: 'ou_lark_old',
                  ownerName: '旧Lark主人',
                },
          });
          transports.push(t);
          return t;
        },
        probeLarkCli: async () => {
          probeCalls += 1;
          return {
            installed: true,
            botReady: true,
            appId: 'cli_lark',
            ownerOpenId: 'ou_lark_old',
            ownerName: '旧Lark主人',
          };
        },
      });

      try {
        // 1. Enable lark-cli -> auto-populates ou_lark_old initially.
        await svc.updateConfig({ enabled: true, mode: 'lark-cli' });
        const beforeReset = await svc.getStatus();
        assert.equal(beforeReset.config.ownerOpenId, 'ou_lark_old');
        assert.equal(beforeReset.runtime.ownerOpenId, 'ou_lark_old');
        assert.equal(beforeReset.runtime.botName, '现网正式 Bot');

        // P2: Temporary credential override testConnection MUST NOT overwrite live runtime.botName/botOpenId!
        const tempTest = await svc.testConnection({
          mode: 'sdk',
          appId: 'cli_temp_probe',
          appSecret: 'sec_temp',
        });
        assert.equal(tempTest.botName, '临时测试 Bot');
        assert.equal((await svc.getStatus()).runtime.botName, '现网正式 Bot');

        // 2. P1-1: resetOwner() clears DB + larkCli cache; subsequent GET /status NEVER resurrects old owner!
        const afterResetImmediate = svc.resetOwner();
        assert.equal(afterResetImmediate.config.ownerOpenId, '');
        assert.equal(afterResetImmediate.runtime.ownerOpenId, null);
        assert.equal(afterResetImmediate.runtime.ownerName, null);

        const afterResetStatus = await svc.getStatus();
        assert.equal(afterResetStatus.config.ownerOpenId, '');
        assert.equal(afterResetStatus.runtime.ownerOpenId, null);
        assert.equal(afterResetStatus.runtime.ownerName, null);

        // 3. P1-2: Different user sends first P2P after reset -> claims ownership with ownerName='' (NOT '旧Lark主人')!
        const activeTransport = transports.find((t) => t.started)!;
        await activeTransport.emitInbound({
          messageId: 'om_other_user_claim',
          chatId: 'oc_p2p_other',
          chatType: 'p2p',
          senderOpenId: 'ou_other_person',
          senderType: 'user',
          messageType: 'text',
          text: '异人首次私聊认主',
          rawContent: '{"text":"异人首次私聊认主"}',
          imageKeys: [],
          mentions: [],
        });
        const afterOtherClaim = h.imRepo.getSettings('feishu');
        assert.equal(afterOtherClaim.ownerOpenId, 'ou_other_person');
        assert.equal(afterOtherClaim.ownerName, '', 'P1-2: must NOT stamp unrelated lark-cli ownerName onto different senderOpenId');

        // 4. P1-1 (SDK mode): switching to sdk mode does NOT invoke refreshLarkCliProbe on getStatus().
        await svc.updateConfig({ enabled: true, mode: 'sdk', appId: 'cli_sdk_live', appSecret: 'sec_sdk' });
        svc.resetOwner();
        const probeCallsBeforeSdkStatus = probeCalls;
        const sdkStatus = await svc.getStatus();
        assert.equal(probeCalls, probeCallsBeforeSdkStatus, 'P1-1: sdk mode getStatus must not invoke lark-cli probe');
        assert.equal(sdkStatus.runtime.ownerOpenId, null);
        assert.equal(sdkStatus.runtime.ownerName, null);

        // 5. P2: Same-owner concurrent double P2P messages on first-time claim -> BOTH messages delivered!
        const sdkTransport = transports[transports.length - 1];
        const msgsBefore = h.groupRepo.listMessages({ channelId: h.coordDmChannelId }).messages.length;
        await Promise.all([
          sdkTransport.emitInbound({
            messageId: 'om_same_boss_1',
            chatId: 'oc_p2p_same_boss',
            chatType: 'p2p',
            senderOpenId: 'ou_same_boss',
            senderType: 'user',
            messageType: 'text',
            text: '并发第一条',
            rawContent: '{"text":"并发第一条"}',
            imageKeys: [],
            mentions: [],
          }),
          sdkTransport.emitInbound({
            messageId: 'om_same_boss_2',
            chatId: 'oc_p2p_same_boss',
            chatType: 'p2p',
            senderOpenId: 'ou_same_boss',
            senderType: 'user',
            messageType: 'text',
            text: '并发第二条',
            rawContent: '{"text":"并发第二条"}',
            imageKeys: [],
            mentions: [],
          }),
        ]);
        const msgsAfter = h.groupRepo.listMessages({ channelId: h.coordDmChannelId }).messages;
        assert.equal(msgsAfter.length, msgsBefore + 2, 'same-owner concurrent double first P2P must deliver both messages');
        assert.equal(h.imRepo.getSettings('feishu').ownerOpenId, 'ou_same_boss');
        assert.equal(h.imRepo.getSettings('feishu').ownerName, '');
      } finally {
        await svc.stop();
      }
    } finally {
      await h.cleanup();
    }
  });

  it('feishu-win-img regression: FeishuLarkCliTransport.sendImage uploads via --data - and stdin without bare JSON quotes in args and cleans up temp files', async () => {
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const calls: Array<{ args: string[]; cwd?: string; stdin?: string }> = [];
    let uploadedTmpPath = '';

    const transport = new FeishuLarkCliTransport({
      execCli: async (args, opts) => {
        calls.push({ args: [...args], cwd: opts?.cwd, stdin: opts?.stdin });
        if (args[0] === 'im' && args[1] === 'images' && args[2] === 'create') {
          const fileFlagIdx = args.indexOf('--file');
          assert.ok(fileFlagIdx >= 0 && typeof args[fileFlagIdx + 1] === 'string');
          const relFile = args[fileFlagIdx + 1];
          assert.ok(relFile.startsWith('./friday-feishu-img-') && relFile.endsWith('.png'));
          uploadedTmpPath = path.resolve(opts?.cwd ?? '', relFile);
          assert.equal(fs.existsSync(uploadedTmpPath), true, 'temp image file must exist during upload');
          assert.deepEqual(fs.readFileSync(uploadedTmpPath), pngBytes);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { image_key: 'img_v3_win_stdin_ok' } }),
            stderr: '',
          };
        }
        if (args[0] === 'im' && args[1] === '+messages-send') {
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { message_id: 'om_win_img_sent_1' } }),
            stderr: '',
          };
        }
        throw new Error(`Unexpected lark-cli args: ${args.join(' ')}`);
      },
    });

    const sent = await transport.sendImage('oc_win_p2p_1', pngBytes, 'screenshot.png');
    assert.deepEqual(sent, {
      messageId: 'om_win_img_sent_1',
      imageKey: 'img_v3_win_stdin_ok',
    });
    assert.equal(calls.length, 2);

    // 1. Upload call must pass `--data -` + stdin JSON, with zero bare JSON / double quotes in argv (immune to Windows cmd.exe stripping).
    const uploadCall = calls[0];
    const dataFlagIdx = uploadCall.args.indexOf('--data');
    assert.ok(dataFlagIdx >= 0, 'upload must pass --data flag');
    assert.equal(uploadCall.args[dataFlagIdx + 1], '-', 'upload must use --data - to read JSON from stdin');
    assert.equal(uploadCall.stdin, JSON.stringify({ image_type: 'message' }));
    assert.equal(uploadCall.cwd, os.tmpdir());
    for (const arg of uploadCall.args) {
      assert.equal(arg.includes('"'), false, `upload argv must not contain double quotes: ${arg}`);
      assert.equal(arg.includes('{') || arg.includes('}'), false, `upload argv must not contain bare JSON: ${arg}`);
    }

    // 2. Send call must pass returned image_key and chat_id with zero bare JSON / double quotes in argv.
    const sendCall = calls[1];
    assert.deepEqual(sendCall.args, [
      'im',
      '+messages-send',
      '--as',
      'bot',
      '--chat-id',
      'oc_win_p2p_1',
      '--image',
      'img_v3_win_stdin_ok',
      '--format',
      'json',
    ]);
    assert.equal(sendCall.stdin, undefined);

    // 3. Temp file must be removed after upload completes.
    assert.ok(uploadedTmpPath);
    assert.equal(fs.existsSync(uploadedTmpPath), false, 'temp image file must be cleaned up after sendImage');

    // 4. Temp file must also be cleaned up if upload fails.
    let failedTmpPath = '';
    const failingTransport = new FeishuLarkCliTransport({
      execCli: async (args, opts) => {
        const fileFlagIdx = args.indexOf('--file');
        failedTmpPath = path.resolve(opts?.cwd ?? '', args[fileFlagIdx + 1]);
        assert.equal(fs.existsSync(failedTmpPath), true);
        return {
          code: 1,
          stdout: JSON.stringify({ ok: false, error: 'upload failed' }),
          stderr: 'upload failed',
        };
      },
    });
    await assert.rejects(
      () => failingTransport.sendImage('oc_win_p2p_1', pngBytes, 'fail.webp'),
      /upload failed/,
    );
    assert.ok(failedTmpPath.endsWith('.webp'));
    assert.equal(fs.existsSync(failedTmpPath), false, 'temp image file must be cleaned up even on upload error');
  });
});
