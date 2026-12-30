import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

import type { FeishuBridgeMode } from '@/modules/database/index.js';
import type { FeishuInteractiveCard } from '@/modules/im-bridge/feishu.cards.js';
import { resolveFridayDataDir } from '@/shared/index.js';

export type FeishuSetupEventItem = {
  eventType: string;
  title: string;
  deliveryMode: 'websocket';
  required: boolean;
  description: string;
};

export type FeishuSetupStep = {
  step: number;
  title: string;
  description: string;
};

export type FeishuPermissionsImportJson = {
  scopes: {
    tenant: string[];
    user: string[];
  };
};

export type FeishuSetupTemplate = {
  schemaVersion: 'v3.6.2';
  platform: 'feishu';
  positioning: 'coordinator_1v1_only';
  summary: string;
  permissionsJson: FeishuPermissionsImportJson;
  permissionsJsonText: string;
  requiredEvents: FeishuSetupEventItem[];
  steps: FeishuSetupStep[];
  notes: string[];
};

export type FeishuAppIdConflict = {
  scope: 'remote' | 'local';
  appId: string;
  nodeId: string;
  nodeName: string;
  enabled: boolean;
  mode: FeishuBridgeMode;
  detail: string;
};

export type FeishuDiagnosticCheckStatus = 'pass' | 'warn' | 'fail';

export type FeishuDiagnosticCheck = {
  id:
    | 'bridge_enabled'
    | 'credentials_ready'
    | 'coordinator_ready'
    | 'owner_claimed'
    | 'connection_live'
    | 'app_id_uniqueness';
  label: string;
  status: FeishuDiagnosticCheckStatus;
  detail: string;
};

export type FeishuDiagnosticEventEntry = {
  at: string;
  kind: 'lifecycle' | 'config' | 'test_message' | 'conflict' | 'error';
  message: string;
};

export type FeishuDiagnosticsReport = {
  schemaVersion: 'v3.6.2';
  generatedAt: string;
  platform: 'feishu';
  positioning: 'coordinator_1v1_only';
  sanitized: true;
  node: {
    nodeId: string;
    nodeLabel: string;
    osPlatform: NodeJS.Platform;
    nodeVersion: string;
  };
  config: {
    enabled: boolean;
    mode: FeishuBridgeMode;
    appId: string;
    hasAppSecret: boolean;
    appSecretStatus: 'configured' | 'missing';
    ownerBound: boolean;
    ownerName: string;
    ownerOpenIdMasked: string | null;
    p2pChatBound: boolean;
    p2pChatIdMasked: string | null;
    updatedAt: string;
  };
  coordinator: {
    bound: boolean;
    agentId: string | null;
    name: string | null;
    dmChannelBound: boolean;
  };
  runtime: {
    status: string;
    state: string;
    connected: boolean;
    botName: string | null;
    botOpenIdMasked: string | null;
    connectedAt: string | null;
    lastEventAt: string | null;
    lastError: string | null;
    larkCliAvailable: boolean;
    larkCliBotReady: boolean;
  };
  checks: FeishuDiagnosticCheck[];
  conflicts: FeishuAppIdConflict[];
  recentEvents: FeishuDiagnosticEventEntry[];
};

export type FeishuTestMessageResult = {
  messageId: string;
  sentAt: string;
  chatIdMasked: string;
  coordinatorName: string;
  ownerName: string;
};

export type PairedPeerFeishuRecord = {
  nodeId: string;
  nodeName: string;
  appId: string;
  enabled: boolean;
  mode: FeishuBridgeMode;
};

export type PairedPeerDescriptor = {
  id: string;
  name: string;
  url: string;
  token: string;
  insecureTls: boolean;
};

const FEISHU_1V1_PERMISSIONS: FeishuPermissionsImportJson = {
  scopes: {
    tenant: [
      'im:message',
      'im:message.p2p_msg:readonly',
      'im:message:send_as_bot',
      'im:resource',
      'contact:user.base:readonly',
    ],
    user: [],
  },
};

const PEER_PROBE_TIMEOUT_MS = 2_500;

/**
 * Returns the static 1v1-only Feishu Open Platform self-service setup template:
 * batch-importable minimal P2P permission JSON, WebSocket event checklist, and steps.
 */
export function buildFeishuSetupTemplate(): FeishuSetupTemplate {
  const permissionsJson: FeishuPermissionsImportJson = {
    scopes: {
      tenant: [...FEISHU_1V1_PERMISSIONS.scopes.tenant],
      user: [...FEISHU_1V1_PERMISSIONS.scopes.user],
    },
  };
  return {
    schemaVersion: 'v3.6.2',
    platform: 'feishu',
    positioning: 'coordinator_1v1_only',
    summary:
      '严守 1v1 总控直连私聊定位：仅需最小单聊与发卡权限，不申请任何群聊权限；多台 FRIDAY 机器请各自使用独立的飞书应用 App ID。',
    permissionsJson,
    permissionsJsonText: JSON.stringify(permissionsJson, null, 2),
    requiredEvents: [
      {
        eventType: 'im.message.receive_v1',
        title: '接收消息 v2.0',
        deliveryMode: 'websocket',
        required: true,
        description:
          '在「事件与回调」中选择「使用长连接接收事件（WebSocket）」并订阅此事件；无需公网域名，非单聊（群聊）消息将被静默丢弃。',
      },
    ],
    steps: [
      {
        step: 1,
        title: '创建独立自建应用并开启机器人',
        description:
          '在飞书开放平台为当前机器创建独立的企业自建应用，在「添加应用能力」中开启「机器人」。切勿多台 FRIDAY 机器共用同一个 App ID。',
      },
      {
        step: 2,
        title: '批量导入最小 1v1 权限 JSON',
        description:
          '进入「权限管理 → 批量导入/导出权限」，粘贴下方一键复制的权限 JSON，开通单聊收发与图片资源权限（无需任何群聊权限）。',
      },
      {
        step: 3,
        title: '配置长连接事件订阅并发布版本',
        description:
          '进入「事件与回调 → 事件配置」，订阅方式选「使用长连接接收事件」，添加 im.message.receive_v1 后在「版本管理与发布」创建版本并发布生效。',
      },
      {
        step: 4,
        title: '填入凭据并完成 1v1 认主与自检',
        description:
          '在下方填入 App ID 与 App Secret 点击「测试并保存」，打开总开关后在飞书给机器人发一条私聊自动认主，最后点击「发送自检消息」验证双向连通。',
      },
    ],
    notes: [
      '飞书同一 App ID 仅支持单一长连接消费，多台机器重复绑定同一 App ID 会导致彼此踢线或漏消息。',
      '所有群聊消息与非主人私聊会被服务端直接丢弃，不写库、不认主、不跨机转发。',
    ],
  };
}

/**
 * Builds a lightweight interactive card strictly for 1v1 P2P self-test verification.
 */
export function buildFeishuSelfTestCard(options: {
  coordinatorName: string;
  nodeLabel: string;
  mode: FeishuBridgeMode;
  sentAtIso: string;
}): FeishuInteractiveCard {
  const modeLabel = options.mode === 'lark-cli' ? '本机 lark-cli' : '飞书自建应用 (SDK)';
  return {
    config: {
      wide_screen_mode: true,
      enable_forward: false,
    },
    header: {
      template: 'green',
      title: {
        tag: 'plain_text',
        content: 'FRIDAY 1v1 飞书直连自检通过',
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: [
          `已成功连通当前节点的 **${options.coordinatorName}** 1v1 总控私聊通道。`,
          `- **节点**：${options.nodeLabel}`,
          `- **接入方式**：${modeLabel}`,
          `- **自检时间**：${options.sentAtIso}`,
        ].join('\n'),
      },
      {
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: '本卡片仅发送至已认主老板 1v1 私聊，不会广播至任何群聊。',
          },
        ],
      },
    ],
  };
}

/** Masks an opaque Feishu identifier (`ou_...` / `oc_...`) while preserving prefix & tail for troubleshooting. */
export function maskFeishuIdentifier(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****`;
  return `${trimmed.slice(0, 6)}…${trimmed.slice(-4)}`;
}

const SENSITIVE_KEY_PATTERN =
  '(?:app_?secret|client_?secret|access_?token|tenant_?access_?token|user_?access_?token|refresh_?token|x-node-token|x-dispatch-token|authorization|password|secret)';

const SENSITIVE_QUOTED_KV_RE = new RegExp(
  `(\\b${SENSITIVE_KEY_PATTERN}\\b["']?\\s*[:=]\\s*)(["'])((?:\\\\.|[^"'\\\\]|(?!\\2)["']){4,})\\2`,
  'gi',
);

const SENSITIVE_ESCAPED_JSON_KV_RE = new RegExp(
  `(\\b${SENSITIVE_KEY_PATTERN}\\b\\\\"\\s*[:=]\\s*\\\\")((?:(?!\\\\").){4,})(\\\\")`,
  'gi',
);

const SENSITIVE_UNQUOTED_KV_RE = new RegExp(
  `(\\b${SENSITIVE_KEY_PATTERN}\\b["']?\\s*[:=]\\s*)([^"'\\s,;}\\]&]{4,})`,
  'gi',
);

function expandKnownSecretVariants(
  knownSecrets: readonly (string | null | undefined)[],
): string[] {
  const variants = new Set<string>();
  for (const secret of knownSecrets) {
    const clean = typeof secret === 'string' ? secret.trim() : '';
    if (clean.length < 4) continue;
    variants.add(clean);
    const jsonEscaped = JSON.stringify(clean).slice(1, -1);
    if (jsonEscaped.length >= 4) {
      variants.add(jsonEscaped);
      const doubleEscaped = JSON.stringify(jsonEscaped).slice(1, -1);
      if (doubleEscaped.length >= 4) {
        variants.add(doubleEscaped);
      }
    }
    try {
      const urlEncoded = encodeURIComponent(clean);
      if (urlEncoded.length >= 4) {
        variants.add(urlEncoded);
      }
    } catch {
      // Ignore malformed surrogate sequences during URI encoding.
    }
  }
  return Array.from(variants).sort((a, b) => b.length - a.length);
}

/**
 * Single unified string redactor shared by `sanitizeDiagnosticText` and `deepRedactSecrets`.
 * Redacts raw / JSON-escaped / double-escaped / URL-encoded `knownSecrets`, `Bearer` tokens,
 * JSON & plain key-value secrets (`app_secret`, `tenant_access_token`, `x-node-token`,
 * `x-dispatch-token`, `authorization`, etc.), and Feishu `t-` / `u-` access tokens.
 */
function redactSensitiveText(value: string, secretVariants: readonly string[]): string {
  if (!value) return value;
  let result = value;

  for (const variant of secretVariants) {
    if (result.includes(variant)) {
      result = result.split(variant).join('[REDACTED]');
    }
  }

  result = result
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(SENSITIVE_QUOTED_KV_RE, '$1$2[REDACTED]$2')
    .replace(SENSITIVE_ESCAPED_JSON_KV_RE, '$1[REDACTED]$3')
    .replace(SENSITIVE_UNQUOTED_KV_RE, '$1[REDACTED]')
    .replace(/\b(?:t|u)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');

  return result;
}

/**
 * Strictly redacts plaintext secrets, bearer tokens, node tokens, and Feishu access tokens from
 * arbitrary diagnostic strings before export.
 */
export function sanitizeDiagnosticText(
  raw: string | null | undefined,
  knownSecrets: readonly (string | null | undefined)[] = [],
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const secretVariants = expandKnownSecretVariants(knownSecrets);
  const result = redactSensitiveText(trimmed, secretVariants);
  return result.length > 500 ? `${result.slice(0, 500)}…` : result;
}

/**
 * Deeply walks a diagnostic payload and redacts every string leaf against both known plaintext
 * secrets (including JSON-escaped & URL-encoded forms) and token/secret patterns so secrets can
 * never leak anywhere in the exported report.
 */
export function deepRedactSecrets<T>(
  payload: T,
  knownSecrets: readonly (string | null | undefined)[],
): T {
  const secretVariants = expandKnownSecretVariants(knownSecrets);

  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return redactSensitiveText(node, secretVariants);
    if (Array.isArray(node)) return node.map((item) => walk(item));
    if (node && typeof node === 'object') {
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        next[k] = walk(v);
      }
      return next;
    }
    return node;
  };

  return walk(payload) as T;
}

/** Reads paired remote peers from `~/.friday/nodes.json` (read-only) for cross-node App ID conflict checks. */
export function readPairedPeersFromNodesFile(nodesFilePath?: string): PairedPeerDescriptor[] {
  const targetPath =
    nodesFilePath
    || process.env.FRIDAY_NODES_PATH?.trim()
    || path.join(resolveFridayDataDir(), 'nodes.json');
  try {
    if (!fs.existsSync(targetPath)) return [];
    const raw = fs.readFileSync(targetPath, 'utf8');
    const parsed = JSON.parse(raw) as { nodes?: unknown };
    if (!Array.isArray(parsed?.nodes)) return [];
    const peers: PairedPeerDescriptor[] = [];
    for (const item of parsed.nodes) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const id =
        (typeof rec.peerId === 'string' && rec.peerId.trim())
        || (typeof rec.id === 'string' && rec.id.trim())
        || '';
      const url = typeof rec.url === 'string' ? rec.url.trim().replace(/\/+$/, '') : '';
      const token = typeof rec.token === 'string' ? rec.token.trim() : '';
      if (!id || !url || !token) continue;
      const name =
        (typeof rec.name === 'string' && rec.name.trim())
        || (typeof rec.remoteHostname === 'string' && rec.remoteHostname.trim())
        || id;
      peers.push({
        id,
        name,
        url,
        token,
        insecureTls: Boolean(rec.insecureTls),
      });
    }
    return peers;
  } catch {
    return [];
  }
}

/** Probes a single paired remote node's `/api/im/feishu/status` with bounded timeout and strict error isolation. */
export function probePairedPeerFeishuStatus(
  peer: PairedPeerDescriptor,
  timeoutMs: number = PEER_PROBE_TIMEOUT_MS,
): Promise<PairedPeerFeishuRecord | null> {
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const baseUrl = new URL(peer.url);
      if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
        resolve(null);
        return;
      }
      const basePath = baseUrl.pathname.replace(/\/+$/, '');
      baseUrl.pathname = `${basePath}/api/im/feishu/status`;
      baseUrl.search = '';
      baseUrl.hash = '';
      targetUrl = baseUrl;
    } catch {
      resolve(null);
      return;
    }

    const client = targetUrl.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (value: PairedPeerFeishuRecord | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = client.request(
      targetUrl,
      {
        method: 'GET',
        timeout: timeoutMs,
        headers: {
          Accept: 'application/json',
          'X-Node-Token': peer.token,
        },
        ...(targetUrl.protocol === 'https:' && peer.insecureTls
          ? { rejectUnauthorized: false }
          : {}),
      },
      (res) => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          finish(null);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 64 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              config?: {
                appId?: string;
                enabled?: boolean;
                mode?: FeishuBridgeMode;
              };
            };
            const mode: FeishuBridgeMode = parsed?.config?.mode === 'lark-cli' ? 'lark-cli' : 'sdk';
            const appId =
              mode === 'sdk' && typeof parsed?.config?.appId === 'string'
                ? parsed.config.appId.trim()
                : '';
            if (!appId) {
              finish(null);
              return;
            }
            finish({
              nodeId: peer.id,
              nodeName: peer.name,
              appId,
              enabled: Boolean(parsed.config?.enabled),
              mode,
            });
          } catch {
            finish(null);
          }
        });
        res.on('error', () => finish(null));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

/**
 * Detects duplicate Feishu `appId` bindings against paired remote peers and optional local duplicates,
 * strictly excluding `selfPeerId` so a node never conflicts with itself.
 */
export function evaluateFeishuAppIdConflicts(options: {
  candidateAppId: string;
  selfPeerId: string;
  peerRecords: readonly PairedPeerFeishuRecord[];
  localDuplicateRecords?: readonly PairedPeerFeishuRecord[];
}): FeishuAppIdConflict[] {
  const cleanCandidate = options.candidateAppId.trim();
  if (!cleanCandidate) return [];
  const normalizedCandidate = cleanCandidate.toLowerCase();
  const cleanSelfId = options.selfPeerId.trim();

  const conflicts: FeishuAppIdConflict[] = [];
  const seenKeys = new Set<string>();

  for (const peer of options.peerRecords) {
    if (!peer.appId?.trim()) continue;
    if (peer.nodeId.trim() === cleanSelfId) continue;
    if (peer.appId.trim().toLowerCase() !== normalizedCandidate) continue;
    const dedupeKey = `remote:${peer.nodeId}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    conflicts.push({
      scope: 'remote',
      appId: cleanCandidate,
      nodeId: peer.nodeId,
      nodeName: peer.nodeName || peer.nodeId,
      enabled: peer.enabled,
      mode: peer.mode,
      detail: peer.enabled
        ? `远端节点「${peer.nodeName || peer.nodeId}」已启用并绑定相同 App ID（${cleanCandidate}），共用会导致飞书长连接互踢或漏消息`
        : `远端节点「${peer.nodeName || peer.nodeId}」已配置相同 App ID（${cleanCandidate}），建议为每台机器创建独立飞书应用`,
    });
  }

  for (const localDup of options.localDuplicateRecords ?? []) {
    if (!localDup.appId?.trim()) continue;
    if (localDup.appId.trim().toLowerCase() !== normalizedCandidate) continue;
    const dedupeKey = `local:${localDup.nodeId}:${localDup.mode}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);
    conflicts.push({
      scope: 'local',
      appId: cleanCandidate,
      nodeId: localDup.nodeId,
      nodeName: localDup.nodeName || '本机',
      enabled: localDup.enabled,
      mode: localDup.mode,
      detail: `本机已存在相同 App ID（${cleanCandidate}）的重复绑定（${localDup.nodeName || localDup.mode}），请勿同时运行两个长连接实例`,
    });
  }

  return conflicts;
}
