import * as sharedApi from '@/shared/api';
import { getStoredAuthToken } from '@/shared/authToken';
import { withNodeApiPrefix } from '@/shared/nodeRouting';
import type { FeishuBridgeMode } from '@/shared/types';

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

export type FeishuSetupTemplate = {
  schemaVersion: 'v3.6.2';
  platform: 'feishu';
  positioning: 'coordinator_1v1_only';
  summary: string;
  permissionsJson: {
    scopes: {
      tenant: string[];
      user: string[];
    };
  };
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

export type FeishuTestMessageResponse = {
  ok: true;
  messageId: string;
  sentAt: string;
  chatIdMasked: string;
  coordinatorName: string;
  ownerName: string;
};

export type FeishuDiagnosticCheckStatus = 'pass' | 'warn' | 'fail';

export type FeishuDiagnosticCheck = {
  id: string;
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
    osPlatform: string;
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

const DEFAULT_PERMISSIONS_JSON = {
  scopes: {
    tenant: [
      'im:message',
      'im:message.p2p_msg:readonly',
      'im:message:send_as_bot',
      'im:resource',
      'contact:user.base:readonly',
    ],
    user: [] as string[],
  },
};

export const DEFAULT_FEISHU_SETUP_TEMPLATE: FeishuSetupTemplate = {
  schemaVersion: 'v3.6.2',
  platform: 'feishu',
  positioning: 'coordinator_1v1_only',
  summary:
    '严守 1v1 总控直连私聊定位：仅需最小单聊与发卡权限，不申请任何群聊权限；多台 FRIDAY 机器请各自使用独立的飞书应用 App ID。',
  permissionsJson: DEFAULT_PERMISSIONS_JSON,
  permissionsJsonText: JSON.stringify(DEFAULT_PERMISSIONS_JSON, null, 2),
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

async function requestFeishuEndpoint(
  url: string,
  options: { method?: 'GET' | 'POST'; body?: string; signal?: AbortSignal } = {},
): Promise<Response> {
  if (typeof sharedApi.authenticatedFetch === 'function') {
    return sharedApi.authenticatedFetch(url, options);
  }
  const token = getStoredAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return fetch(url, {
    ...options,
    cache: 'no-store',
    headers,
  });
}

/** Fetches the Feishu 1v1 self-service setup template (permissions JSON & event checklist). */
export async function fetchFeishuSetupTemplate(
  nodeId?: string,
  signal?: AbortSignal,
): Promise<FeishuSetupTemplate> {
  const url = withNodeApiPrefix('/api/im/feishu/setup-template', nodeId);
  const response = await requestFeishuEndpoint(url, { method: 'GET', signal });
  const payload = await sharedApi.readApiJson<{ ok?: boolean; template?: FeishuSetupTemplate }>(
    response,
  );
  if (!payload?.template?.permissionsJsonText) {
    throw new Error('飞书接入模板响应格式异常');
  }
  return payload.template;
}

/** Sends a lightweight 1v1 P2P self-test interactive card to the bound owner. */
export async function sendFeishuTestMessage(
  nodeId?: string,
  signal?: AbortSignal,
): Promise<FeishuTestMessageResponse> {
  const url = withNodeApiPrefix('/api/im/feishu/test-message', nodeId);
  const response = await requestFeishuEndpoint(url, {
    method: 'POST',
    body: JSON.stringify({}),
    signal,
  });
  const payload = await sharedApi.readApiJson<FeishuTestMessageResponse>(response);
  if (!payload || payload.ok !== true || !payload.messageId) {
    throw new Error('飞书自检消息响应格式异常');
  }
  return payload;
}

/** Fetches the strictly sanitized Feishu 1v1 diagnostics bundle for a node. */
export async function fetchFeishuDiagnostics(
  nodeId?: string,
  signal?: AbortSignal,
): Promise<FeishuDiagnosticsReport> {
  const url = withNodeApiPrefix('/api/im/feishu/diagnostics', nodeId);
  const response = await requestFeishuEndpoint(url, { method: 'GET', signal });
  const payload = await sharedApi.readApiJson<{
    ok?: boolean;
    diagnostics?: FeishuDiagnosticsReport;
  }>(response);
  if (!payload?.diagnostics || payload.diagnostics.sanitized !== true) {
    throw new Error('飞书诊断报告响应格式异常');
  }
  return payload.diagnostics;
}

/** Extracts structured App ID conflict items from a 409 `FEISHU_APP_ID_CONFLICT` API error. */
export function parseFeishuConflictFromError(err: unknown): FeishuAppIdConflict[] {
  if (!err || typeof err !== 'object') return [];
  const rec = err as { code?: string; status?: number; details?: unknown; conflicts?: unknown };
  if (rec.code !== 'FEISHU_APP_ID_CONFLICT' && rec.status !== 409) {
    return [];
  }
  const detailsList =
    rec.details && typeof rec.details === 'object' && 'conflicts' in rec.details
      ? (rec.details as { conflicts?: unknown }).conflicts
      : undefined;
  const candidate = Array.isArray(detailsList)
    ? detailsList
    : Array.isArray(rec.conflicts)
      ? rec.conflicts
      : [];
  return candidate.filter(
    (item): item is FeishuAppIdConflict =>
      Boolean(item && typeof item === 'object' && typeof (item as FeishuAppIdConflict).appId === 'string'),
  );
}

/** Copies plain text to clipboard safely across secure and fallback browser contexts. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback.
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand?.('copy') ?? false;
    textarea.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

/** Triggers a browser download of the strictly sanitized Feishu diagnostics JSON file. */
export function downloadSanitizedDiagnosticsJson(
  report: FeishuDiagnosticsReport,
  nodeLabel: string,
): string {
  const safeNode = (nodeLabel || report.node.nodeId || 'local')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'local';
  const stamp = report.generatedAt.replace(/[:.]/g, '-');
  const filename = `friday-feishu-diagnostics-${safeNode}-${stamp}.json`;
  const jsonText = JSON.stringify(report, null, 2);

  if (typeof document !== 'undefined' && typeof URL?.createObjectURL === 'function') {
    const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    window.setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Ignore revoke cleanup errors.
      }
    }, 1_000);
  }
  return filename;
}
