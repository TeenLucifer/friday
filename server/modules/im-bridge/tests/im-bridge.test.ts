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
  closeConnection,
  createGroupChatRepository,
  createImBridgeRepository,
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  getConnection,
  GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL,
  GROUP_MESSAGES_TABLE_SCHEMA_SQL,
  IM_BRIDGE_TABLES_SCHEMA_SQL,
  initializeDatabase,
  SYNC_V3_TABLES_SCHEMA_SQL,
  userPreferencesDb,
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
  type FeishuChatSummary,
  type FeishuCreateChatInput,
  type FeishuCreatedChat,
  type FeishuInboundEvent,
  type FeishuInteractiveCard,
  type FeishuTransport,
  type FeishuTransportStatusUpdate,
} from '@/modules/im-bridge/index.js';
import { createTasksService } from '@/modules/tasks/index.js';

class MockFeishuTransport implements FeishuTransport {
  readonly mode: FeishuBridgeMode;
  started = false;
  stoppedCount = 0;
  onEvent: ((event: FeishuInboundEvent) => void | Promise<void>) | null = null;
  onStatusChange: ((update: FeishuTransportStatusUpdate) => void) | null = null;

  botInfo: FeishuBotInfo = {
    reachable: true,
    appId: 'cli_mock_app',
    botName: 'FRIDAY 飞书助手',
    botOpenId: 'ou_bot_friday',
    ownerOpenId: 'ou_owner_boss',
    ownerName: 'Alice',
    larkCliReady: true,
  };

  existingChats: FeishuChatSummary[] = [
    { chatId: 'oc_existing_1', name: '已有研发群', description: 'Existing group' },
  ];

  createdChats: Array<FeishuCreateChatInput & { chatId: string }> = [];
  sentCards: Array<{ chatId: string; card: FeishuInteractiveCard; messageId: string }> = [];
  sentImages: Array<{ chatId: string; filename: string; size: number; messageId: string }> = [];
  downloadedImages: Array<{ messageId: string; imageKey: string; destPath: string }> = [];

  private nextChatSeq = 1;
  private nextMsgSeq = 1;

  constructor(mode: FeishuBridgeMode = 'lark-cli') {
    this.mode = mode;
  }

  async start(
    onEvent: (event: FeishuInboundEvent) => void | Promise<void>,
    onStatusChange?: (update: FeishuTransportStatusUpdate) => void,
  ): Promise<void> {
    this.started = true;
    this.onEvent = onEvent;
    this.onStatusChange = onStatusChange ?? null;
    this.onStatusChange?.({ status: 'connected', error: null });
  }

  async stop(): Promise<void> {
    this.started = false;
    this.stoppedCount += 1;
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    return { ...this.botInfo };
  }

  async listChats(): Promise<FeishuChatSummary[]> {
    return [...this.existingChats];
  }

  async createChat(input: FeishuCreateChatInput): Promise<FeishuCreatedChat> {
    const chatId = `oc_created_${this.nextChatSeq++}`;
    this.createdChats.push({ ...input, chatId });
    this.existingChats.push({ chatId, name: input.name, description: input.description });
    return {
      chatId,
      name: input.name,
      avatarUploaded: Boolean(input.avatarBuffer && input.avatarBuffer.length > 0),
    };
  }

  async sendCard(chatId: string, card: FeishuInteractiveCard): Promise<{ messageId: string }> {
    const messageId = `om_out_card_${this.nextMsgSeq++}`;
    this.sentCards.push({ chatId, card, messageId });
    return { messageId };
  }

  async sendImage(
    chatId: string,
    imageBuffer: Buffer,
    filename: string,
  ): Promise<{ messageId: string; imageKey: string }> {
    const messageId = `om_out_img_${this.nextMsgSeq++}`;
    this.sentImages.push({ chatId, filename, size: imageBuffer.length, messageId });
    return { messageId, imageKey: `img_out_${this.nextMsgSeq}` };
  }

  async downloadMessageImage(messageId: string, imageKey: string, destPath: string): Promise<{ path: string }> {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    // Minimal 1x1 PNG header bytes so asset resolution recognizes it cleanly.
    const pngBytes = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    await fs.promises.writeFile(destPath, pngBytes);
    this.downloadedImages.push({ messageId, imageKey, destPath });
    return { path: destPath };
  }

  async emitInbound(event: FeishuInboundEvent): Promise<void> {
    assert.ok(this.onEvent, 'Transport must be started before emitting inbound events');
    await this.onEvent(event);
  }
}

async function createTestHarness(options?: {
  getUserDisplayName?: () => string | null | undefined;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-im-bridge-'));
  const assetsDir = path.join(root, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });

  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
  db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
  db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
  db.exec(IM_BRIDGE_TABLES_SCHEMA_SQL);

  const tasksRepo = createWorkbenchTasksRepository(() => db);
  const agentsRepo = createWorkbenchAgentsRepository(() => db);
  const groupRepo = createGroupChatRepository(() => db);
  const imRepo = createImBridgeRepository(() => db);

  let groupService: ReturnType<typeof createGroupChatService> | null = null;
  const tasksService = createTasksService({
    workbenchRoot: root,
    repository: tasksRepo,
    agentsRepository: agentsRepo,
    nodeName: 'MacBook-Pro',
    broadcast: () => undefined,
    ensureWorkbenchProject: () => 'proj-wb',
    resolveRepoProjectId: () => null,
    listAllPtySnapshots: () => [],
    getEnsureProjectGroupChannel: () => (input) => groupService!.ensureProjectGroupChannel(input),
    getSyncProjectGroupChannel: () => (input) => groupService!.syncProjectGroupChannel(input),
  });
  groupService = createGroupChatService({
    repository: groupRepo,
    agentsRepository: agentsRepo,
    tasksService,
    workbenchRoot: root,
    assetsDir,
  });
  const agentsService = createAgentsService({
    workbenchRoot: root,
    agentsRepository: agentsRepo,
    tasksRepository: tasksRepo,
    broadcast: () => undefined,
    listAllPtySnapshots: () => [],
  });

  const transports: MockFeishuTransport[] = [];
  let activeMockTransport = new MockFeishuTransport('lark-cli');
  transports.push(activeMockTransport);

  const service = createImBridgeService({
    groupChatService: groupService,
    agentsService,
    repository: imRepo,
    assetsDir,
    appRoot: root,
    transportFactory: (opts) => {
      activeMockTransport = new MockFeishuTransport(opts.mode);
      transports.push(activeMockTransport);
      return activeMockTransport;
    },
    probeLarkCli: async () => ({
      installed: true,
      botReady: true,
      appId: 'cli_mock_app',
      ownerOpenId: 'ou_owner_boss',
      ownerName: 'Alice',
    }),
    getUserDisplayName: options?.getUserDisplayName ?? (() => null),
  });

  const app = express();
  app.use(express.json());
  app.use('/api/im/feishu', createImBridgeRouter(service));
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    root,
    assetsDir,
    db,
    tasksService,
    agentsService,
    groupService,
    groupRepo,
    imRepo,
    service,
    baseUrl,
    getMockTransport: () => activeMockTransport,
    close: async () => {
      await service.stop();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 25));

describe('FRIDAY <-> Feishu IM bridge (backend full pipeline)', () => {
  it('enforces owner whitelist, strips bot mention placeholders, relays inbound/outbound bidirectionally with 100% loop guard, and respects all vs important sync modes', async () => {
    const h = await createTestHarness();
    try {
      // Seed an active project + agents so role/PM card colors & project channel exist.
      await h.tasksService.createTask({
        id: 'adas-dev',
        title: 'ADAS 开发',
        status: 'in_progress',
        priority: 'high',
      });
      await h.agentsService.createAgent({
        id: 'adas-pm',
        name: 'ADAS PM',
        role: '项目验收',
        sessionId: 'sess-adas-pm',
        initialProjects: [{ projectId: 'adas-dev', memberRole: 'pm' }],
      });
      await h.agentsService.createAgent({
        id: 'eng-2',
        name: '工程 2 号',
        role: '工程全栈',
        sessionId: 'sess-eng-2',
        initialProjects: [{ projectId: 'adas-dev', memberRole: 'member' }],
      });
      await h.tasksService.syncProjectGroupChat('adas-dev', { onlyIfExists: false });
      const projectChannelId =
        h.groupRepo.findProjectChannel(h.groupService.getNodeId(), 'adas-dev')?.id
        ?? 'project:fallback-adas-dev';

      // Enable bridge via config -> auto-detects ownerOpenId from lark-cli & starts transport.
      const cfgRes = await h.service.updateConfig({
        enabled: true,
        mode: 'lark-cli',
        defaultSyncMode: 'all',
      });
      assert.equal(cfgRes.config.enabled, true);
      assert.equal(cfgRes.config.ownerOpenId, 'ou_owner_boss');
      assert.equal(cfgRes.runtime.connected, true);

      const transport = h.getMockTransport();

      // Bind ADAS project channel with syncMode='all'.
      const binding = await h.service.createBinding({
        fridayChannelId: projectChannelId,
        externalChatId: 'oc_adas_group',
        externalChatName: 'ADAS 开发',
        syncMode: 'all',
      });

      // 1. Strict whitelist: intruder user and bot sender MUST be dropped silently.
      await transport.emitInbound({
        messageId: 'om_intruder_1',
        chatId: 'oc_adas_group',
        chatType: 'group',
        senderOpenId: 'ou_stranger_999',
        senderType: 'user',
        messageType: 'text',
        text: '越权指令',
        rawContent: '{"text":"越权指令"}',
        imageKeys: [],
        mentions: [],
      });
      await transport.emitInbound({
        messageId: 'om_bot_echo_1',
        chatId: 'oc_adas_group',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'bot',
        messageType: 'text',
        text: '机器人回声',
        rawContent: '{"text":"机器人回声"}',
        imageKeys: [],
        mentions: [],
      });
      assert.equal(h.groupRepo.listMessages({ channelId: projectChannelId }).messages.length, 0);

      // 2. Owner inbound message with bot placeholder `@_user_1` + real hand-typed `@工程 2 号`
      //    -> lands in FRIDAY with cleaned text AND NEVER echoes back to Feishu (loop guard!).
      await transport.emitInbound({
        messageId: 'om_owner_in_1',
        chatId: 'oc_adas_group',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '@_user_1 @工程 2 号 帮我看下车道线',
        rawContent: '{"text":"@_user_1 @工程 2 号 帮我看下车道线"}',
        imageKeys: [],
        mentions: [{ key: '@_user_1', openId: 'ou_bot_friday', name: 'FRIDAY 飞书助手' }],
      });
      await flushMicrotasks();

      const afterInbound = h.groupRepo.listMessages({ channelId: projectChannelId }).messages;
      assert.equal(afterInbound.length, 1);
      assert.equal(afterInbound[0].senderType, 'user');
      assert.equal(afterInbound[0].content, '@工程 2 号 帮我看下车道线');
      assert.equal(transport.sentCards.length, 0, 'inbound Feishu message must NOT echo back to Feishu');

      // Duplicate delivery of the same external messageId is ignored.
      await transport.emitInbound({
        messageId: 'om_owner_in_1',
        chatId: 'oc_adas_group',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '@_user_1 @工程 2 号 帮我看下车道线',
        rawContent: '{"text":"@_user_1 @工程 2 号 帮我看下车道线"}',
        imageKeys: [],
        mentions: [],
      });
      assert.equal(h.groupRepo.listMessages({ channelId: projectChannelId }).messages.length, 1);

      // 3. Outbound FRIDAY -> Feishu in `all` mode:
      //    a) Desktop user message gets `[电脑端]` badge so mobile stays in sync.
      await h.groupService.sendMessage({
        channelId: projectChannelId,
        senderType: 'user',
        content: '电脑端补充一句',
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, 1);
      assert.equal(transport.sentCards[0].chatId, 'oc_adas_group');
      assert.match(transport.sentCards[0].card.header?.title.content ?? '', /\[电脑端\]/);

      //    b) PM agent reply gets orange header & PM badge.
      await h.groupService.sendMessage({
        channelId: projectChannelId,
        senderType: 'member',
        taskId: 'adas-dev',
        sessionId: 'sess-adas-pm',
        content: '收到，已经安排推进。',
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, 2);
      assert.equal(transport.sentCards[1].card.header?.template, 'orange');
      assert.equal(transport.sentCards[1].card.header?.title.content, 'ADAS PM');

      // 4. Switch binding to `important` mode:
      //    Reset user timer by testing a fresh channel without recent user message.
      await h.tasksService.createTask({
        id: 'quiet-proj',
        title: '静默测试项目',
        status: 'in_progress',
      });
      await h.tasksService.bindTaskMember('quiet-proj', { agentId: 'eng-2', memberRole: 'member' });
      await h.tasksService.syncProjectGroupChat('quiet-proj', { onlyIfExists: false });
      const quietChannelId =
        h.groupRepo.findProjectChannel(h.groupService.getNodeId(), 'quiet-proj')?.id
        ?? 'project:fallback-quiet-proj';
      await h.service.createBinding({
        fridayChannelId: quietChannelId,
        externalChatId: 'oc_quiet_group',
        externalChatName: '静默测试项目',
        syncMode: 'important',
      });

      const cardsBeforeQuiet = transport.sentCards.length;
      // Routine member chatter without user mention / needsUserAttention -> filtered out!
      await h.groupService.sendMessage({
        channelId: quietChannelId,
        senderType: 'member',
        taskId: 'quiet-proj',
        sessionId: 'sess-eng-2',
        content: '内部同步一下接口字段细节',
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, cardsBeforeQuiet);

      // Important message (needsUserAttention: true OR owner OR mentions user) -> forwarded!
      await h.groupService.sendMessage({
        channelId: quietChannelId,
        senderType: 'member',
        taskId: 'quiet-proj',
        sessionId: 'sess-eng-2',
        content: '请老板拍板方案 A 还是 B',
        needsUserAttention: true,
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, cardsBeforeQuiet + 1);
      assert.equal(transport.sentCards[cardsBeforeQuiet].chatId, 'oc_quiet_group');
      assert.ok(binding.id > 0);
    } finally {
      await h.close();
    }
  });

  it('relays images bidirectionally (Feishu -> assets/ & FRIDAY attachments -> Feishu sendImage) and handles P2P slash commands (/dm, /sync, /status)', async () => {
    const h = await createTestHarness();
    try {
      await h.tasksService.createTask({
        id: 'pet-collar',
        title: '宠物项圈宣传',
        status: 'in_progress',
      });
      await h.agentsService.createAgent({
        id: 'ops-1',
        name: '运营 1 号',
        role: '运营宣传',
        sessionId: 'sess-ops-1',
        avatarPokemonId: 133,
        initialProjects: [{ projectId: 'pet-collar', memberRole: 'member' }],
      });
      await h.tasksService.syncProjectGroupChat('pet-collar', { onlyIfExists: false });

      await h.service.updateConfig({
        enabled: true,
        mode: 'lark-cli',
        ownerOpenId: 'ou_owner_boss',
        ownerName: 'Alice',
      });
      const transport = h.getMockTransport();

      // 1. P2P inbound image message -> remembers p2pChatId, downloads image into assetsDir, posts to 'group'.
      await transport.emitInbound({
        messageId: 'om_p2p_img_1',
        chatId: 'oc_p2p_boss',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'image',
        text: '',
        rawContent: '{"image_key":"img_v3_boss_snap"}',
        imageKeys: ['img_v3_boss_snap'],
        mentions: [],
      });
      await flushMicrotasks();

      assert.equal(h.imRepo.getSettings('feishu').p2pChatId, 'oc_p2p_boss');
      assert.equal(transport.downloadedImages.length, 1);
      assert.equal(transport.downloadedImages[0].imageKey, 'img_v3_boss_snap');

      const mainMsgs = h.groupRepo.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages;
      assert.equal(mainMsgs.length, 1);
      assert.equal(mainMsgs[0].attachments?.length, 1);
      assert.equal(mainMsgs[0].attachments?.[0]?.kind, 'image');
      assert.equal(fs.existsSync(transport.downloadedImages[0].destPath), true);

      // 2. Outbound owner reply with local image artifact in 'group' -> forwarded to remembered P2P chat!
      const localImgPath = path.join(h.assetsDir, 'chart-demo.png');
      fs.writeFileSync(localImgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      await h.groupService.sendMessage({
        channelId: MAIN_GROUP_CHANNEL_ID,
        senderType: 'owner',
        taskId: '_friday',
        content: '趋势图已经生成好了',
        artifacts: [localImgPath],
      });
      await flushMicrotasks();

      assert.ok(transport.sentCards.some((c) => c.chatId === 'oc_p2p_boss' && c.card.header?.template === 'blue'));
      assert.equal(transport.sentImages.length, 1);
      assert.equal(transport.sentImages[0].chatId, 'oc_p2p_boss');
      assert.match(transport.sentImages[0].filename, /chart-demo\.png$/);

      // 3. P2P `/dm 运营 1 号` creates 2-person private Feishu group bound to the FRIDAY DM channel!
      await transport.emitInbound({
        messageId: 'om_cmd_dm',
        chatId: 'oc_p2p_boss',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '/私聊 运营 1 号',
        rawContent: '{"text":"/私聊 运营 1 号"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();

      const dmBinding = h.imRepo.listBindings('feishu').find((b) => b.fridayChannelKind === 'dm');
      assert.ok(dmBinding, 'DM binding should be created by /私聊');
      assert.equal(dmBinding.externalChatName, '运营 1 号');

      // 4. P2P `/sync` syncs all active project channels.
      await transport.emitInbound({
        messageId: 'om_cmd_sync',
        chatId: 'oc_p2p_boss',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '/sync',
        rawContent: '{"text":"/sync"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();

      const projectChannelId =
        h.groupRepo.findProjectChannel(h.groupService.getNodeId(), 'pet-collar')?.id
        ?? 'project:fallback-pet-collar';
      const projectBinding = h.imRepo.getBindingByFridayChannelId(projectChannelId, 'feishu');
      assert.ok(projectBinding, 'active project should be bound by /sync');
      assert.equal(projectBinding.externalChatName, '宠物项圈宣传');

      // 5. P2P `/status` returns node/member status card in P2P chat.
      const cardsBeforeStatus = transport.sentCards.length;
      await transport.emitInbound({
        messageId: 'om_cmd_status',
        chatId: 'oc_p2p_boss',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '/状态',
        rawContent: '{"text":"/状态"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, cardsBeforeStatus + 1);
      assert.match(transport.sentCards[cardsBeforeStatus].card.header?.title.content ?? '', /双机实时状态/);
    } finally {
      await h.close();
    }
  });

  it('exposes all 9 /api/im/feishu/* REST endpoints with secret masking, preserved secret on empty patch, binding CRUD, sync-channel, and sync-all-projects', async () => {
    const h = await createTestHarness();
    try {
      await h.tasksService.createTask({ id: 'proj-a', title: '项目 A', status: 'in_progress' });
      await h.tasksService.createTask({ id: 'proj-b', title: '项目 B', status: 'in_progress' });
      await h.agentsService.createAgent({
        id: 'dev-rest-1',
        name: '开发 1 号',
        role: '工程全栈',
        sessionId: 'sess-dev-rest-1',
        initialProjects: ['proj-a', 'proj-b'],
      });
      await h.tasksService.syncProjectGroupChat('proj-a', { onlyIfExists: false });
      await h.tasksService.syncProjectGroupChat('proj-b', { onlyIfExists: false });

      const reqJson = async (method: string, urlPath: string, body?: unknown) => {
        const res = await fetch(`${h.baseUrl}${urlPath}`, {
          method,
          headers: { 'Content-Type': 'application/json' },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return { status: res.status, data: (await res.json()) as any };
      };

      // 1. GET /status
      const status1 = await reqJson('GET', '/api/im/feishu/status');
      assert.equal(status1.status, 200);
      assert.equal(status1.data.ok, true);
      assert.equal(status1.data.config.enabled, false);
      assert.equal(status1.data.runtime.detectedLarkCliReady, true);
      assert.equal('appSecret' in status1.data.config, false);

      // 2. PUT /config (saves secret masked & preserves secret when later updated with empty string)
      const put1 = await reqJson('PUT', '/api/im/feishu/config', {
        enabled: true,
        mode: 'sdk',
        appId: 'cli_custom_123',
        appSecret: 'sec_super_secret_xyz',
        ownerOpenId: 'ou_owner_boss',
        defaultSyncMode: 'all',
      });
      assert.equal(put1.status, 200);
      assert.equal(put1.data.ok, true);
      assert.equal(put1.data.config.hasAppSecret, true);
      assert.equal(put1.data.config.appSecretMasked, 'sec••••xyz');
      assert.equal('appSecret' in put1.data.config, false);

      const put2 = await reqJson('PUT', '/api/im/feishu/config', {
        appSecret: '',
        defaultSyncMode: 'important',
      });
      assert.equal(put2.status, 200);
      assert.equal(put2.data.config.hasAppSecret, true);
      assert.equal(put2.data.config.appSecretMasked, 'sec••••xyz');
      assert.equal(put2.data.config.defaultSyncMode, 'important');

      // 3. POST /test
      const testRes = await reqJson('POST', '/api/im/feishu/test', { mode: 'lark-cli' });
      assert.equal(testRes.status, 200);
      assert.equal(testRes.data.ok, true);
      assert.equal(testRes.data.reachable, true);
      assert.equal(testRes.data.botName, 'FRIDAY 飞书助手');
      assert.equal(testRes.data.ownerOpenId, 'ou_owner_boss');

      // 4. GET /chats
      const chatsRes = await reqJson('GET', '/api/im/feishu/chats');
      assert.equal(chatsRes.status, 200);
      assert.equal(chatsRes.data.ok, true);
      assert.equal(chatsRes.data.chats.length, 1);
      assert.equal(chatsRes.data.chats[0].chatId, 'oc_existing_1');

      // 5. POST /bindings -> PATCH /bindings/:id -> DELETE /bindings/:id
      const createBind = await reqJson('POST', '/api/im/feishu/bindings', {
        fridayChannelId: MAIN_GROUP_CHANNEL_ID,
        externalChatId: 'oc_existing_1',
        externalChatName: '已有研发群',
        syncMode: 'all',
      });
      assert.equal(createBind.status, 201);
      assert.equal(createBind.data.ok, true);
      const bindingId: number = createBind.data.binding.id;

      const patchBind = await reqJson('PATCH', `/api/im/feishu/bindings/${bindingId}`, {
        syncMode: 'important',
        enabled: false,
      });
      assert.equal(patchBind.status, 200);
      assert.equal(patchBind.data.binding.syncMode, 'important');
      assert.equal(patchBind.data.binding.enabled, false);

      const delBind = await reqJson('DELETE', `/api/im/feishu/bindings/${bindingId}`);
      assert.equal(delBind.status, 200);
      assert.equal(delBind.data.ok, true);

      // 6. POST /sync-channel (idempotent on second call)
      const projAChannel =
        h.groupRepo.findProjectChannel(h.groupService.getNodeId(), 'proj-a')?.id
        ?? 'project:fallback-proj-a';
      const syncOne1 = await reqJson('POST', '/api/im/feishu/sync-channel', {
        fridayChannelId: projAChannel,
        syncMode: 'all',
      });
      assert.equal(syncOne1.status, 200);
      assert.equal(syncOne1.data.ok, true);
      assert.equal(syncOne1.data.created, true);
      assert.equal(syncOne1.data.binding.externalChatName, '项目 A');

      const syncOne2 = await reqJson('POST', '/api/im/feishu/sync-channel', {
        fridayChannelId: projAChannel,
      });
      assert.equal(syncOne2.status, 200);
      assert.equal(syncOne2.data.created, false);
      assert.equal(syncOne2.data.binding.id, syncOne1.data.binding.id);

      // 7. POST /sync-all-projects (reuses proj-a and creates proj-b)
      const syncAll = await reqJson('POST', '/api/im/feishu/sync-all-projects', { syncMode: 'all' });
      assert.equal(syncAll.status, 200);
      assert.equal(syncAll.data.ok, true);
      assert.equal(syncAll.data.errors.length, 0);
      assert.equal(syncAll.data.synced.length, 2);
      assert.equal(syncAll.data.synced.filter((s: { created: boolean }) => s.created).length, 1);
    } finally {
      await h.close();
    }
  });

  it('normalizes both lark-cli NDJSON and SDK v2 inbound payloads, splits >3800-char Markdown, and sanitizes bot mentions', () => {
    const cliEvt = normalizeLarkCliInboundEvent(
      JSON.stringify({
        type: 'im.message.receive_v1',
        message_id: 'om_cli_1',
        chat_id: 'oc_1',
        chat_type: 'group',
        sender_id: 'ou_boss',
        sender_type: 'user',
        message_type: 'text',
        content: '@_user_1 @工程 1 号 查一下状态',
        mentions: [{ id: 'ou_bot', key: '@_user_1', name: 'FRIDAY' }],
      }),
    );
    assert.ok(cliEvt);
    assert.equal(cliEvt.messageId, 'om_cli_1');
    assert.equal(
      sanitizeInboundFeishuText(cliEvt.text, { mentions: cliEvt.mentions, botOpenId: 'ou_bot' }),
      '@工程 1 号 查一下状态',
    );

    const sdkEvt = normalizeSdkInboundEvent({
      sender: { sender_id: { open_id: 'ou_boss' }, sender_type: 'user' },
      message: {
        message_id: 'om_sdk_1',
        chat_id: 'oc_2',
        chat_type: 'p2p',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '截屏反馈',
            content: [
              [{ tag: 'text', text: '看这张图' }, { tag: 'img', image_key: 'img_v3_post_1' }],
            ],
          },
        }),
      },
    });
    assert.ok(sdkEvt);
    assert.equal(sdkEvt.chatType, 'p2p');
    assert.deepEqual(sdkEvt.imageKeys, ['img_v3_post_1']);
    assert.match(sdkEvt.text, /截屏反馈/);
    assert.match(sdkEvt.text, /看这张图/);

    const longBody = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 行：这是一段用于测试超过三千八百字自动分段卡片输出的长文本内容。`).join('\n');
    const chunks = splitMarkdownForFeishuCards(longBody, 3800);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks.every((chunk) => chunk.length <= 3800));
  });

  it('defers SQLite reads until after migrations so createImBridgeService never throws on an empty DB, and exposes frontend-aligned runtime contract fields', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-im-bridge-lazy-'));
    // Deliberately create an empty SQLite database with ZERO tables before constructing the service!
    const emptyDb = new Database(':memory:');
    const imRepo = createImBridgeRepository(() => emptyDb);
    const groupRepo = createGroupChatRepository(() => emptyDb);
    const tasksRepo = createWorkbenchTasksRepository(() => emptyDb);
    const agentsRepo = createWorkbenchAgentsRepository(() => emptyDb);
    const tasksService = createTasksService({
      workbenchRoot: root,
      repository: tasksRepo,
      agentsRepository: agentsRepo,
      nodeName: 'Win-Node',
      broadcast: () => undefined,
      ensureWorkbenchProject: () => 'proj-wb',
      resolveRepoProjectId: () => null,
      listAllPtySnapshots: () => [],
    });
    const groupService = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      tasksService,
      workbenchRoot: root,
    });

    // Must NOT throw `no such table: im_bridge_settings` at factory construction time!
    const service = createImBridgeService({
      groupChatService: groupService,
      repository: imRepo,
      transportFactory: (opts) => new MockFeishuTransport(opts.mode),
      probeLarkCli: async () => ({
        installed: true,
        botReady: true,
        appId: 'cli_lazy_app',
        ownerOpenId: 'ou_lazy_owner',
        ownerName: 'Alice',
      }),
    });

    try {
      // Now apply migrations (matching `server/index.ts` calling `initializeDatabase()` later).
      emptyDb.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
      emptyDb.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
      emptyDb.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
      emptyDb.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
      emptyDb.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
      emptyDb.exec(SYNC_V3_TABLES_SCHEMA_SQL);
      emptyDb.exec(IM_BRIDGE_TABLES_SCHEMA_SQL);

      await service.startIfEnabled();
      const statusBeforeEnable = await service.getStatus();
      assert.equal(statusBeforeEnable.runtime.state, 'disconnected');
      assert.equal(statusBeforeEnable.runtime.connected, false);
      assert.equal(statusBeforeEnable.runtime.larkCliAvailable, true);
      assert.equal(statusBeforeEnable.runtime.larkCliBotReady, true);
      assert.equal(statusBeforeEnable.runtime.larkCliOwnerOpenId, 'ou_lazy_owner');
      assert.equal(statusBeforeEnable.runtime.larkCliOwnerName, 'Alice');

      const enabledRes = await service.updateConfig({ enabled: true, mode: 'lark-cli' });
      assert.equal(enabledRes.runtime.state, 'connected');
      assert.equal(enabledRes.runtime.connected, true);
      assert.equal(enabledRes.runtime.larkCliAvailable, true);
      assert.equal(enabledRes.runtime.larkCliBotReady, true);
      assert.equal(enabledRes.runtime.larkCliOwnerOpenId, 'ou_owner_boss');
      assert.equal(enabledRes.runtime.larkCliOwnerName, 'Alice');
    } finally {
      await service.stop();
      emptyDb.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('FeishuLarkCliTransport passes safe relative paths with explicit cwd for image upload and message resource download', async () => {
    const calls: Array<{ args: string[]; cwd?: string; fileExistedDuringCall?: boolean }> = [];
    let uploadedTempAbsPath = '';
    const destDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-feishu-dl-test-'));
    const destPath = path.join(destDir, 'saved-shot.png');

    const transport = new FeishuLarkCliTransport({
      execCli: async (args, options) => {
        const entry: { args: string[]; cwd?: string; fileExistedDuringCall?: boolean } = {
          args: [...args],
          cwd: options?.cwd,
        };
        if (args[0] === 'im' && args[1] === 'images' && args[2] === 'create') {
          const fileFlagIdx = args.indexOf('--file');
          const relFile = fileFlagIdx >= 0 ? args[fileFlagIdx + 1] : '';
          uploadedTempAbsPath = options?.cwd ? path.resolve(options.cwd, relFile) : '';
          entry.fileExistedDuringCall = Boolean(uploadedTempAbsPath && fs.existsSync(uploadedTempAbsPath));
          calls.push(entry);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { image_key: 'img_v3_uploaded_rel' } }),
            stderr: '',
          };
        }
        if (args[0] === 'im' && args[1] === '+messages-send') {
          calls.push(entry);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { message_id: 'om_sent_img_rel' } }),
            stderr: '',
          };
        }
        if (args[0] === 'im' && args[1] === '+messages-resources-download') {
          const outIdx = args.indexOf('--output');
          const relOut = outIdx >= 0 ? args[outIdx + 1] : '';
          if (options?.cwd && relOut) {
            fs.writeFileSync(path.resolve(options.cwd, relOut), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
          }
          calls.push(entry);
          return {
            code: 0,
            stdout: JSON.stringify({ ok: true, data: { output: relOut } }),
            stderr: '',
          };
        }
        calls.push(entry);
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });

    try {
      const sent = await transport.sendImage('oc_chat_1', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'shot.png');
      assert.equal(sent.imageKey, 'img_v3_uploaded_rel');
      assert.equal(sent.messageId, 'om_sent_img_rel');

      const uploadCall = calls[0];
      assert.equal(uploadCall.cwd, os.tmpdir());
      const fileArg = uploadCall.args[uploadCall.args.indexOf('--file') + 1];
      assert.match(fileArg, /^\.\/friday-feishu-img-[0-9a-f-]+\.png$/i);
      assert.equal(path.isAbsolute(fileArg), false);
      assert.equal(uploadCall.fileExistedDuringCall, true);
      // Temp file must be cleaned up after upload completes.
      assert.equal(fs.existsSync(uploadedTempAbsPath), false);

      const dl = await transport.downloadMessageImage('om_in_1', 'img_v3_in_1', destPath);
      assert.equal(dl.path, destPath);
      assert.equal(fs.existsSync(destPath), true);

      const dlCall = calls[2];
      assert.equal(dlCall.cwd, destDir);
      const outArg = dlCall.args[dlCall.args.indexOf('--output') + 1];
      assert.equal(outArg, './saved-shot.png');
      assert.equal(path.isAbsolute(outArg), false);
    } finally {
      fs.rmSync(destDir, { recursive: true, force: true });
    }
  });

  it('supports global immutable project:<uuid> channel IDs end-to-end (sync, legacy alias resolution, syncAllProjects, and bidirectional relay)', async () => {
    const h = await createTestHarness();
    try {
      await h.tasksService.createTask({
        id: 'mars-rover',
        title: '火星探索',
        status: 'in_progress',
      });
      await h.agentsService.createAgent({
        id: 'mars-pm',
        name: '火星 PM',
        role: '项目验收',
        sessionId: 'sess-mars-pm',
        initialProjects: [{ projectId: 'mars-rover', memberRole: 'pm' }],
      });

      const marsChannelId = 'project:550e8400-e29b-41d4-a716-446655440001';
      const lunarChannelId = 'project:550e8400-e29b-41d4-a716-446655440002';

      const selfId = h.groupService.getNodeId();
      h.groupRepo.upsertChannel({
        id: marsChannelId,
        kind: 'group',
        title: '火星探索 · 项目群',
        projectNodeId: selfId,
        projectId: 'mars-rover',
        participants: [
          {
            key: `session:${selfId}:mars-rover:sess-mars-pm`,
            kind: 'session',
            nodeId: selfId,
            taskId: 'mars-rover',
            sessionId: 'sess-mars-pm',
            sessionLabel: '火星 PM',
            agentId: 'mars-pm',
            memberRole: 'pm',
            label: '火星 PM',
          },
          { key: 'user:global', kind: 'user', nodeId: selfId, label: '我' },
        ],
      });
      h.groupRepo.upsertChannel({
        id: lunarChannelId,
        kind: 'group',
        title: '月球基地 · 项目群',
        projectNodeId: selfId,
        projectId: 'lunar-base',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: selfId, label: '我' },
        ],
      });

      await h.service.updateConfig({
        enabled: true,
        mode: 'lark-cli',
        ownerOpenId: 'ou_owner_boss',
        ownerName: 'Alice',
        defaultSyncMode: 'all',
      });
      const transport = h.getMockTransport();

      // 1. One-click sync on global immutable `project:<uuid>` recognizes kind='project' & clean title.
      const synced1 = await h.service.syncChannel({
        fridayChannelId: marsChannelId,
        syncMode: 'all',
      });
      assert.equal(synced1.created, true);
      assert.equal(synced1.binding.fridayChannelId, marsChannelId);
      assert.equal(synced1.binding.fridayChannelKind, 'project');
      assert.equal(synced1.binding.externalChatName, '火星探索');
      assert.equal(transport.createdChats.length, 1);
      assert.equal(transport.createdChats[0].name, '火星探索');

      // 2. Legacy `project:<selfId>:mars-rover` call resolves to the canonical UUID binding without duplicating.
      const syncedLegacyAlias = await h.service.syncChannel({
        fridayChannelId: `project:${selfId}:mars-rover`,
      });
      assert.equal(syncedLegacyAlias.created, false);
      assert.equal(syncedLegacyAlias.binding.id, synced1.binding.id);
      assert.equal(syncedLegacyAlias.binding.fridayChannelId, marsChannelId);
      assert.equal(transport.createdChats.length, 1);

      // 3. syncAllProjects picks up all `project:<uuid>` channels, reuses mars-rover, creates lunar-base.
      const allResult = await h.service.syncAllProjects({ syncMode: 'all' });
      assert.equal(allResult.errors.length, 0);
      const marsEntry = allResult.synced.find((s) => s.fridayChannelId === marsChannelId);
      const lunarEntry = allResult.synced.find((s) => s.fridayChannelId === lunarChannelId);
      assert.ok(marsEntry);
      assert.equal(marsEntry.created, false);
      assert.ok(lunarEntry);
      assert.equal(lunarEntry.created, true);
      assert.equal(lunarEntry.binding.fridayChannelKind, 'project');
      assert.equal(lunarEntry.binding.externalChatName, '月球基地');

      // 4. Bidirectional relay on `project:<uuid>`: Feishu inbound -> FRIDAY UUID channel; FRIDAY agent -> Feishu.
      const cardsBeforeInbound = transport.sentCards.length;
      await transport.emitInbound({
        messageId: 'om_uuid_in_1',
        chatId: synced1.binding.externalChatId,
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '火星车进展如何？',
        rawContent: '{"text":"火星车进展如何？"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();

      const marsMsgs = h.groupRepo.listMessages({ channelId: marsChannelId }).messages;
      assert.equal(marsMsgs.length, 1);
      assert.equal(marsMsgs[0].channelId, marsChannelId);
      assert.equal(marsMsgs[0].content, '火星车进展如何？');
      assert.equal(transport.sentCards.length, cardsBeforeInbound, 'inbound must not echo back');

      await h.groupService.sendMessage({
        channelId: marsChannelId,
        senderType: 'member',
        taskId: 'mars-rover',
        sessionId: 'sess-mars-pm',
        content: '遥测已上线，全部正常。',
      });
      await flushMicrotasks();

      assert.equal(transport.sentCards.length, cardsBeforeInbound + 1);
      const outboundCard = transport.sentCards[cardsBeforeInbound];
      assert.equal(outboundCard.chatId, synced1.binding.externalChatId);
      assert.equal(outboundCard.card.header?.template, 'orange');
      assert.equal(outboundCard.card.header?.title.content, '火星 PM');
    } finally {
      await h.close();
    }
  });

  it('reads userDisplayName from userPreferencesDb for inbound senderName, outbound user card title, and @mention matching with settings.ownerName -> 我 fallback', async () => {
    const previousDatabasePath = process.env.DATABASE_PATH;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-im-bridge-prefs-'));
    const databasePath = path.join(tempDir, 'auth.db');
    const assetsDir = path.join(tempDir, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });

    closeConnection();
    process.env.DATABASE_PATH = databasePath;
    fs.writeFileSync(databasePath, '');
    await initializeDatabase();

    // Seed first active user in the real singleton DB.
    getConnection()
      .prepare('INSERT INTO users (id, username, password_hash, is_active) VALUES (?, ?, ?, 1)')
      .run(1, 'boss', 'hash');

    const groupRepo = createGroupChatRepository();
    const imRepo = createImBridgeRepository();
    const tasksRepo = createWorkbenchTasksRepository();
    const agentsRepo = createWorkbenchAgentsRepository();
    const tasksService = createTasksService({
      workbenchRoot: tempDir,
      repository: tasksRepo,
      agentsRepository: agentsRepo,
      nodeName: 'MacBook-Air',
      broadcast: () => undefined,
      ensureWorkbenchProject: () => 'proj-wb',
      resolveRepoProjectId: () => null,
      listAllPtySnapshots: () => [],
    });
    const groupService = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      tasksService,
      workbenchRoot: tempDir,
      assetsDir,
    });

    let activeTransport = new MockFeishuTransport('lark-cli');
    // Intentionally omit `getUserDisplayName` to exercise the real `userDb` + `userPreferencesDb` reader!
    const service = createImBridgeService({
      groupChatService: groupService,
      repository: imRepo,
      assetsDir,
      appRoot: tempDir,
      transportFactory: (opts) => {
        activeTransport = new MockFeishuTransport(opts.mode);
        return activeTransport;
      },
      probeLarkCli: async () => ({
        installed: true,
        botReady: true,
        appId: 'cli_pref_app',
        ownerOpenId: 'ou_owner_boss',
        ownerName: 'Alice',
      }),
    });

    try {
      const uuidChannelId = 'project:660e8400-e29b-41d4-a716-446655440099';
      groupRepo.upsertChannel({
        id: uuidChannelId,
        kind: 'group',
        title: '皮卡丘实验室 · 项目群',
        projectNodeId: 'local',
        projectId: 'pika-lab',
        participants: [{ key: 'user:local', kind: 'user', nodeId: 'local', label: '我' }],
      });

      await service.updateConfig({
        enabled: true,
        mode: 'lark-cli',
        ownerOpenId: 'ou_owner_boss',
        ownerName: 'Alice',
        defaultSyncMode: 'all',
      });
      await service.createBinding({
        fridayChannelId: uuidChannelId,
        externalChatId: 'oc_pika_group',
        externalChatName: '皮卡丘实验室',
        syncMode: 'all',
      });

      // Case 1: `userDisplayName = "小明"` in userPreferencesDb overrides `settings.ownerName` ("Alice").
      userPreferencesDb.savePreferences(1, { userDisplayName: '小明' });

      await activeTransport.emitInbound({
        messageId: 'om_pref_in_group_1',
        chatId: 'oc_pika_group',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '测试群消息昵称',
        rawContent: '{"text":"测试群消息昵称"}',
        imageKeys: [],
        mentions: [],
      });
      await activeTransport.emitInbound({
        messageId: 'om_pref_in_p2p_1',
        chatId: 'oc_pika_p2p',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '测试私聊昵称',
        rawContent: '{"text":"测试私聊昵称"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();

      const groupMsgs1 = groupRepo.listMessages({ channelId: uuidChannelId }).messages;
      assert.equal(groupMsgs1[0].senderName, '小明');
      const mainMsgs1 = groupRepo.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages;
      assert.equal(mainMsgs1[0].senderName, '小明');

      // Outbound desktop user message uses `小明 [电脑端]` even if raw message.senderName was '我'.
      await groupService.sendMessage({
        channelId: uuidChannelId,
        senderType: 'user',
        senderName: '我',
        content: '电脑端发一条',
      });
      await flushMicrotasks();
      assert.equal(activeTransport.sentCards.length, 1);
      assert.equal(activeTransport.sentCards[0].card.header?.title.content, '小明 [电脑端]');

      // In `important` mode, plain body `@小明` does NOT forward; only structured `mentions: ['user:local']` forwards.
      const quietUuidChannelId = 'project:660e8400-e29b-41d4-a716-446655440100';
      groupRepo.upsertChannel({
        id: quietUuidChannelId,
        kind: 'group',
        title: '重要提醒群 · 项目群',
        projectNodeId: groupService.getNodeId(),
        projectId: 'quiet-pika',
        participants: [
          { key: 'user:global', kind: 'user', nodeId: groupService.getNodeId(), label: '我' },
          {
            key: `agent:${groupService.getNodeId()}:eng-1`,
            kind: 'task',
            nodeId: groupService.getNodeId(),
            agentId: 'eng-1',
            label: '工程 1 号',
          },
        ],
      });
      await service.createBinding({
        fridayChannelId: quietUuidChannelId,
        externalChatId: 'oc_quiet_pika',
        externalChatName: '重要提醒群',
        syncMode: 'important',
      });
      const cardsBeforeMention = activeTransport.sentCards.length;
      await groupService.sendMessage({
        channelId: quietUuidChannelId,
        senderType: 'member',
        agentId: 'eng-1',
        senderName: '工程 1 号',
        content: '@小明 这个方案麻烦确认下（未传 structured mentions）',
      });
      await flushMicrotasks();
      assert.equal(activeTransport.sentCards.length, cardsBeforeMention);

      await groupService.sendMessage({
        channelId: quietUuidChannelId,
        senderType: 'member',
        agentId: 'eng-1',
        senderName: '工程 1 号',
        content: '@小明 这个方案麻烦确认下',
        mentions: ['user:global'],
      });
      await flushMicrotasks();
      assert.equal(activeTransport.sentCards.length, cardsBeforeMention + 1);
      assert.equal(activeTransport.sentCards[cardsBeforeMention].chatId, 'oc_quiet_pika');

      // Case 2: Removing `userDisplayName` falls back to `settings.ownerName` ("Alice").
      userPreferencesDb.savePreferences(1, { userDisplayName: undefined });
      await activeTransport.emitInbound({
        messageId: 'om_pref_in_group_2',
        chatId: 'oc_pika_group',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '回退 ownerName',
        rawContent: '{"text":"回退 ownerName"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();
      const groupMsgs2 = groupRepo.listMessages({ channelId: uuidChannelId }).messages;
      assert.equal(groupMsgs2[groupMsgs2.length - 1].senderName, 'Alice');

      const cardsBeforeFallback1 = activeTransport.sentCards.length;
      await groupService.sendMessage({
        channelId: uuidChannelId,
        senderType: 'user',
        senderName: '我',
        content: '回退 ownerName 出站',
      });
      await flushMicrotasks();
      assert.equal(activeTransport.sentCards[cardsBeforeFallback1].card.header?.title.content, 'Alice [电脑端]');

      // Case 3: Clearing `settings.ownerName` falls back to `'我'`.
      imRepo.updateSettings({ ownerName: '' }, 'feishu');
      await activeTransport.emitInbound({
        messageId: 'om_pref_in_group_3',
        chatId: 'oc_pika_group',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '最终回退到我',
        rawContent: '{"text":"最终回退到我"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();
      const groupMsgs3 = groupRepo.listMessages({ channelId: uuidChannelId }).messages;
      assert.equal(groupMsgs3[groupMsgs3.length - 1].senderName, '我');

      const cardsBeforeFallback2 = activeTransport.sentCards.length;
      await groupService.sendMessage({
        channelId: uuidChannelId,
        senderType: 'user',
        senderName: '',
        content: '最终回退到我 出站',
      });
      await flushMicrotasks();
      assert.equal(activeTransport.sentCards[cardsBeforeFallback2].card.header?.title.content, '我 [电脑端]');
    } finally {
      await service.stop();
      closeConnection();
      if (previousDatabasePath === undefined) {
        delete process.env.DATABASE_PATH;
      } else {
        process.env.DATABASE_PATH = previousDatabasePath;
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces pure structured user:local forwarding in important mode and scopes agent lookup strictly by nodeId for remote Feishu cards and DMs', async () => {
    const h = await createTestHarness({ getUserDisplayName: () => '小明' });
    try {
      // Create a local Mac agent whose id (`shared-dev`) collides with a remote Win agent's id.
      const macAgent = await h.agentsService.createAgent({
        id: 'shared-dev',
        name: 'Mac 工程',
        role: '工程',
        provider: 'codex',
        avatarPokemonId: 7,
      });
      h.agentsService.repository.updateAgent(macAgent.id, { sessionId: 'sess-mac-shared' });

      // Stub cross-node `listAgents({ scope: 'all' })` so remote Win agent is returned under `node-win`.
      const origListAgents = h.agentsService.listAgents.bind(h.agentsService);
      (h.agentsService as { listAgents: typeof origListAgents }).listAgents = async (
        opts?: Parameters<typeof origListAgents>[0],
      ) => {
        const base = await origListAgents(opts);
        if (opts?.scope === 'all') {
          return {
            ...base,
            agents: [
              ...base.agents,
              {
                ...base.agents[0],
                id: 'shared-dev',
                nodeId: 'node-win',
                name: 'Win 算法',
                role: '算法',
                sessionId: 'sess-win-shared',
                avatarPokemonId: 445,
              },
            ],
          };
        }
        return base;
      };

      await h.service.updateConfig({ enabled: true, mode: 'lark-cli', defaultSyncMode: 'important' });
      const transport = h.getMockTransport();

      // 1. Bind a quiet (`important`) project group to verify pure structured `user:local` forwarding + remote role badge.
      const proj = h.groupService.ensureProjectGroupChannel({
        projectId: 'feishu-cross-node',
        projectTitle: '跨机飞书测试',
        members: [
          {
            agentId: 'shared-dev',
            agentNodeId: 'node-win',
            sessionId: 'sess-win-shared',
            name: 'Win 算法',
            memberRole: 'member',
          },
        ],
      });
      await h.service.createBinding({
        fridayChannelId: proj.channel.id,
        externalChatId: 'oc_cross_node_proj',
        externalChatName: '跨机飞书测试',
        syncMode: 'important',
      });

      // 1a. Plain body `@小明` / backticked `@小明` / fenced code block / CJK substrings MUST NOT forward without `mentions: ['user:local']`.
      const cardsStart = transport.sentCards.length;
      for (const content of [
        '@小明 纯文本点名不再触发转发',
        '文档示例：`@小明` 不会触发提醒',
        '```md\n@小明 代码块里不触发\n```',
        '@小明大王 只是重名前缀',
        '@小明 1 号 编号后缀也不该误中',
      ]) {
        await h.groupService.sendMessage({
          channelId: proj.channel.id,
          senderType: 'member',
          nodeId: 'node-win',
          nodeName: 'DESKTOP-TAC2FP7',
          agentId: 'shared-dev',
          taskId: 'feishu-cross-node',
          sessionId: 'sess-win-shared',
          senderName: 'Win 算法',
          content,
        });
      }
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, cardsStart, 'Plain body @displayName must not forward in important mode');

      // 1b. Structured `mentions: ['user:global']` from remote Win agent forwards with Win's role (`算法`, NOT local Mac's `工程` / `Mac 工程`!).
      await h.groupService.sendMessage({
        channelId: proj.channel.id,
        senderType: 'member',
        nodeId: 'node-win',
        nodeName: 'DESKTOP-TAC2FP7',
        agentId: 'shared-dev',
        taskId: 'feishu-cross-node',
        sessionId: 'sess-win-shared',
        senderName: 'Win 算法',
        content: '@小明 请确认模型评测结论',
        mentions: ['user:global'],
      });
      await flushMicrotasks();
      assert.equal(transport.sentCards.length, cardsStart + 1);
      const sentWinCard = transport.sentCards[cardsStart].card;
      assert.ok(
        sentWinCard.header?.title.content.includes('Win 算法'),
        `Expected remote Win agent name, got: ${sentWinCard.header?.title.content}`,
      );
      assert.ok(
        sentWinCard.header?.title.content.includes('算法'),
        `Expected remote Win agent role badge '算法', got: ${sentWinCard.header?.title.content}`,
      );
      assert.ok(
        !sentWinCard.header?.title.content.includes('Mac 工程'),
        `Must never hijack same-id local Mac agent, got: ${sentWinCard.header?.title.content}`,
      );

      // 2. Syncing a DM channel with remote Win agent (`shared-dev` on `node-win`) resolves Win's name (`Win 算法`),
      //    never hijacking local Mac's `shared-dev` (`Mac 工程`, avatar 7)!
      const winDm = await h.groupService.ensureDmChannel({
        toAgentId: 'shared-dev',
        toNodeId: 'node-win',
      });
      const syncedDm = await h.service.syncChannel({ fridayChannelId: winDm.channel.id });
      assert.equal(syncedDm.binding.externalChatName, 'Win 算法');
    } finally {
      await h.close();
    }
  });

  it('rolls back failed start(), serializes concurrent start(), writes im_message_map only after sendMessage succeeds, and formats local node labels by actual platform', async () => {
    // 1. formatCompactNodeLabel uses actual platform rather than hardcoding local to Mac
    assert.equal(formatCompactNodeLabel('local', 'DESKTOP-WIN', 'win32'), 'Win');
    assert.equal(formatCompactNodeLabel('local', 'ubuntu-box', 'linux'), 'Linux');
    assert.equal(formatCompactNodeLabel('local', 'MacBook', 'darwin'), 'Mac');
    assert.equal(formatCompactNodeLabel('node-win-1', 'DESKTOP-WIN', 'win32'), 'Win');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-im-bridge-lifecycle-'));
    const assetsDir = path.join(root, 'assets');
    fs.mkdirSync(assetsDir, { recursive: true });
    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
    db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
    db.exec(GROUP_CHANNELS_TABLE_SCHEMA_SQL);
    db.exec(GROUP_MESSAGES_TABLE_SCHEMA_SQL);
    db.exec(GROUP_CURSORS_TABLE_SCHEMA_SQL);
  db.exec(SYNC_V3_TABLES_SCHEMA_SQL);
    db.exec(IM_BRIDGE_TABLES_SCHEMA_SQL);

    const tasksRepo = createWorkbenchTasksRepository(() => db);
    const agentsRepo = createWorkbenchAgentsRepository(() => db);
    const groupRepo = createGroupChatRepository(() => db);
    const imRepo = createImBridgeRepository(() => db);

    const tasksService = createTasksService({
      workbenchRoot: root,
      repository: tasksRepo,
      agentsRepository: agentsRepo,
      nodeName: 'Test-Node',
      broadcast: () => undefined,
      ensureWorkbenchProject: () => 'proj-wb',
      resolveRepoProjectId: () => null,
      listAllPtySnapshots: () => [],
    });
    const groupService = createGroupChatService({
      repository: groupRepo,
      agentsRepository: agentsRepo,
      tasksService,
      workbenchRoot: root,
      assetsDir,
    });

    let startAttempt = 0;
    const createdTransports: MockFeishuTransport[] = [];
    const service = createImBridgeService({
      groupChatService: groupService,
      repository: imRepo,
      assetsDir,
      appRoot: root,
      transportFactory: (opts) => {
        const attempt = ++startAttempt;
        const transport = new MockFeishuTransport(opts.mode);
        const origStart = transport.start.bind(transport);
        transport.start = async (onEvent, onStatus) => {
          if (attempt === 1) {
            throw new Error('simulated transport boot failure');
          }
          await new Promise((resolve) => setTimeout(resolve, 15));
          await origStart(onEvent, onStatus);
        };
        createdTransports.push(transport);
        return transport;
      },
      probeLarkCli: async () => ({
        installed: true,
        botReady: true,
        appId: 'cli_mock_app',
        ownerOpenId: 'ou_owner_boss',
        ownerName: 'Alice',
      }),
    });

    try {
      imRepo.updateSettings({
        enabled: true,
        mode: 'lark-cli',
        ownerOpenId: 'ou_owner_boss',
        ownerName: 'Alice',
      });

      // 2. First start fails -> rolls back cleanly (transport stopped, started=false)
      await service.start();
      assert.equal(createdTransports.length, 1);
      assert.equal(createdTransports[0].stoppedCount, 1);
      const statusAfterFail = await service.getStatus();
      assert.equal(statusAfterFail.runtime.connected, false);
      assert.match(statusAfterFail.runtime.lastError ?? '', /simulated transport boot failure/);

      // 3. Concurrent retry start() serializes -> only ONE new transport created and connected
      await Promise.all([service.start(), service.start()]);
      assert.equal(createdTransports.length, 2);
      assert.equal(createdTransports[1].started, true);
      const statusAfterRetry = await service.getStatus();
      assert.equal(statusAfterRetry.runtime.connected, true);

      // 4. Failed groupChatService.sendMessage does NOT record im_message_map, so redelivery succeeds
      const transport = createdTransports[1];
      const origSendMessage = groupService.sendMessage.bind(groupService);
      let failOnce = true;
      (groupService as { sendMessage: typeof origSendMessage }).sendMessage = async (input) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('transient db write failure');
        }
        return origSendMessage(input);
      };

      const inboundEvent: FeishuInboundEvent = {
        messageId: 'om_retryable_1',
        chatId: 'oc_p2p_retry',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '测试失败后可重试投递',
        rawContent: '{"text":"测试失败后可重试投递"}',
        imageKeys: [],
        mentions: [],
      };

      await assert.rejects(() => transport.emitInbound(inboundEvent), /transient db write failure/);
      assert.equal(imRepo.hasExternalMessage('om_retryable_1'), false);
      assert.equal(groupRepo.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages.length, 0);

      // Redeliver exact same messageId -> now succeeds and records mapping
      await transport.emitInbound(inboundEvent);
      assert.equal(imRepo.hasExternalMessage('om_retryable_1'), true);
      assert.equal(groupRepo.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages.length, 1);
    } finally {
      await service.stop();
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('injects local coordinator structured mentionId for Feishu P2P and bound Main Group @bot messages', async () => {
    const h = await createTestHarness();
    try {
      await h.agentsService.createAgent({
        id: 'friday-high',
        name: '星期五 · high',
        role: '总控',
        provider: 'agy',
        avatarPokemonId: 493,
      });

      await h.service.updateConfig({ enabled: true, mode: 'lark-cli', defaultSyncMode: 'all' });
      const transport = h.getMockTransport();

      // Bind a Feishu group directly to Main Group (`group`).
      await h.service.createBinding({
        fridayChannelId: MAIN_GROUP_CHANNEL_ID,
        externalChatId: 'oc_main_group_feishu',
        externalChatName: '飞书总群',
        syncMode: 'all',
      });

      // 1. Feishu P2P -> Main Group automatically injects `agent:local:friday-high`.
      await transport.emitInbound({
        messageId: 'om_p2p_inject_1',
        chatId: 'oc_p2p_chat_1',
        chatType: 'p2p',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '查一下当前任务进度',
        rawContent: '{"text":"查一下当前任务进度"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();

      // 2. Feishu bound Main Group WITHOUT `@bot` -> `mentions: []` (stays silent, no collision).
      await transport.emitInbound({
        messageId: 'om_group_no_bot_1',
        chatId: 'oc_main_group_feishu',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '飞书总群里闲聊一句，没有艾特机器人',
        rawContent: '{"text":"飞书总群里闲聊一句，没有艾特机器人"}',
        imageKeys: [],
        mentions: [],
      });
      await flushMicrotasks();

      // 2b. Feishu bound Main Group mentioning another human (NOT the bot) -> `mentions: []`.
      await transport.emitInbound({
        messageId: 'om_group_other_human_1',
        chatId: 'oc_main_group_feishu',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '@_user_2 同事你看下这个链接',
        rawContent: '{"text":"@_user_2 同事你看下这个链接"}',
        imageKeys: [],
        mentions: [{ key: '@_user_2', name: '同事张三', openId: 'ou_other_human' }],
      });
      await flushMicrotasks();

      // 3. Feishu bound Main Group WITH `@bot` (`ou_bot_friday`) -> injects `agent:local:friday-high`.
      await transport.emitInbound({
        messageId: 'om_group_at_bot_1',
        chatId: 'oc_main_group_feishu',
        chatType: 'group',
        senderOpenId: 'ou_owner_boss',
        senderType: 'user',
        messageType: 'text',
        text: '@_user_1 麻烦安排一下回归测试',
        rawContent: '{"text":"@_user_1 麻烦安排一下回归测试"}',
        imageKeys: [],
        mentions: [{ key: '@_user_1', name: 'FRIDAY 飞书助手', openId: 'ou_bot_friday' }],
      });
      await flushMicrotasks();

      const mainMsgs = h.groupRepo.listMessages({ channelId: MAIN_GROUP_CHANNEL_ID }).messages;
      const selfPeerId = h.groupService.getNodeId();
      assert.equal(mainMsgs.length, 4);
      assert.deepEqual(mainMsgs[0].mentions, [`agent:${selfPeerId}:friday-high`]);
      assert.deepEqual(mainMsgs[1].mentions, []);
      assert.deepEqual(mainMsgs[2].mentions, []);
      assert.deepEqual(mainMsgs[3].mentions, [`agent:${selfPeerId}:friday-high`]);
    } finally {
      await h.close();
    }
  });
});
