import type { GroupMessageRecord } from '@/shared/types.js';

export type FeishuCardHeaderTemplate =
  | 'blue'
  | 'orange'
  | 'indigo'
  | 'purple'
  | 'turquoise'
  | 'red'
  | 'grey'
  | 'green';

export type FeishuInteractiveCard = {
  config?: {
    wide_screen_mode?: boolean;
    enable_forward?: boolean;
  };
  header?: {
    template: FeishuCardHeaderTemplate;
    title: {
      tag: 'plain_text';
      content: string;
    };
    subtitle?: {
      tag: 'plain_text';
      content: string;
    };
  };
  elements: Array<Record<string, unknown>>;
};

export type FeishuInboundMention = {
  key: string;
  openId: string;
  name: string;
};

export const MAX_FEISHU_CARD_MARKDOWN_CHARS = 3_800;

/**
 * Resolves the Feishu card header color template from sender type, message kind, and agent role:
 * - Error / `system_fallback` -> red
 * - Coordinator (`总控` / owner) -> blue
 * - PM (`pm` / 项目经理 / 产品经理) -> orange
 * - Engineering (`工程`) -> indigo
 * - Algorithm (`算法`) -> purple
 * - Operations / QA (`运营` / `验收`) -> turquoise
 * - Desktop user echo -> grey
 */
export function resolveFeishuCardHeaderTemplate(options: {
  senderType: GroupMessageRecord['senderType'];
  kind?: GroupMessageRecord['kind'];
  role?: string | null;
  memberRole?: string | null;
}): FeishuCardHeaderTemplate {
  if (options.kind === 'system_fallback' || options.senderType === 'system') {
    return 'red';
  }
  if (options.senderType === 'user') {
    return 'grey';
  }
  if (options.senderType === 'owner') {
    return 'blue';
  }

  const combinedRole = `${options.role ?? ''} ${options.memberRole ?? ''}`.toLowerCase();
  if (combinedRole.includes('总控')) {
    return 'blue';
  }
  if (
    options.memberRole?.trim().toLowerCase() === 'pm'
    || /\bpm\b/.test(combinedRole)
    || combinedRole.includes('产品')
    || combinedRole.includes('项目经理')
  ) {
    return 'orange';
  }
  if (combinedRole.includes('工程') || combinedRole.includes('前端') || combinedRole.includes('后端') || combinedRole.includes('全栈开发')) {
    return 'indigo';
  }
  if (combinedRole.includes('算法') || combinedRole.includes('模型') || combinedRole.includes('训练') || combinedRole.includes('ai')) {
    return 'purple';
  }
  if (combinedRole.includes('运营') || combinedRole.includes('宣传') || combinedRole.includes('验收') || combinedRole.includes('测试')) {
    return 'turquoise';
  }
  return 'indigo';
}

/**
 * Splits a long Markdown body into chunks `<= maxChars` (default 3800), preferring paragraph/line boundaries
 * so multi-part Feishu cards stay readable and never exceed Feishu's interactive card payload limits.
 */
export function splitMarkdownForFeishuCards(
  markdown: string,
  maxChars: number = MAX_FEISHU_CARD_MARKDOWN_CHARS,
): string[] {
  const normalized = markdown.trim();
  if (!normalized) return [''];
  if (normalized.length <= maxChars) return [normalized];

  const chunks: string[] = [];
  let remaining = normalized;
  while (remaining.length > maxChars) {
    let cut = remaining.lastIndexOf('\n\n', maxChars);
    if (cut < Math.floor(maxChars * 0.5)) {
      cut = remaining.lastIndexOf('\n', maxChars);
    }
    if (cut < Math.floor(maxChars * 0.35)) {
      cut = maxChars;
    }
    const piece = remaining.slice(0, cut).trim();
    if (piece) {
      chunks.push(piece);
    }
    remaining = remaining.slice(cut).trim();
  }
  if (remaining) {
    chunks.push(remaining);
  }
  return chunks.length > 0 ? chunks : [normalized.slice(0, maxChars)];
}

/**
 * Builds one or more Feishu interactive cards representing an outbound FRIDAY group/DM message.
 * Used by `im-bridge.service.ts` when forwarding FRIDAY messages to Feishu.
 */
export function buildOutboundFeishuCards(options: {
  message: GroupMessageRecord;
  senderDisplayName: string;
  roleLabel?: string | null;
  memberRole?: string | null;
  nodeTag?: string | null;
}): FeishuInteractiveCard[] {
  const { message, senderDisplayName, roleLabel, memberRole, nodeTag } = options;
  const template = resolveFeishuCardHeaderTemplate({
    senderType: message.senderType,
    kind: message.kind,
    role: roleLabel,
    memberRole,
  });

  const isDesktopUser = message.senderType === 'user';
  const baseTitle = isDesktopUser ? `${senderDisplayName || '我'} [电脑端]` : (senderDisplayName || message.senderName || 'FRIDAY');

  const badges: string[] = [];
  if (memberRole?.trim().toLowerCase() === 'pm') {
    badges.push('PM');
  }
  if (roleLabel?.trim() && roleLabel.trim() !== 'PM') {
    badges.push(roleLabel.trim());
  }
  if (nodeTag?.trim()) {
    badges.push(nodeTag.trim());
  }
  const subtitleText = badges.join(' · ');

  const bodyLines: string[] = [];
  if (message.conclusion?.trim()) {
    bodyLines.push(`**结论**：${message.conclusion.trim()}`);
  }
  if (message.content?.trim()) {
    bodyLines.push(message.content.trim());
  }
  if (bodyLines.length === 0 && (message.attachments?.length || message.artifacts?.length)) {
    bodyLines.push('（附图片/附件）');
  }

  const fullMarkdown = bodyLines.join('\n\n') || '（空消息）';
  const parts = splitMarkdownForFeishuCards(fullMarkdown);

  return parts.map((part, index) => {
    const title = parts.length > 1 ? `${baseTitle} (${index + 1}/${parts.length})` : baseTitle;
    const elements: Array<Record<string, unknown>> = [
      {
        tag: 'markdown',
        content: part,
      },
    ];
    if (index === parts.length - 1 && subtitleText) {
      elements.push({
        tag: 'note',
        elements: [
          {
            tag: 'plain_text',
            content: subtitleText,
          },
        ],
      });
    }
    return {
      config: {
        wide_screen_mode: true,
        enable_forward: true,
      },
      header: {
        template,
        title: {
          tag: 'plain_text',
          content: title,
        },
      },
      elements,
    };
  });
}

/** Builds a clean Feishu welcome card posted right after one-click chat creation. */
export function buildFeishuWelcomeCard(options: {
  chatName: string;
  fridayChannelId: string;
  fridayChannelKind: 'group' | 'project' | 'dm';
  syncMode: 'all' | 'important';
}): FeishuInteractiveCard {
  const kindLabel =
    options.fridayChannelKind === 'dm'
      ? '1v1 单聊镜像'
      : options.fridayChannelKind === 'group'
        ? '总工作群镜像'
        : '项目群镜像';
  const syncLabel = options.syncMode === 'important' ? '仅重要提醒' : '全量同步';
  const hint =
    options.fridayChannelKind === 'dm'
      ? '直接在这里发消息或图片，会自动唤醒对应成员并在 FRIDAY 单聊里双向同步。'
      : '直接发消息默认唤醒项目 PM；在正文输入 `@成员名` 可精准点名唤醒对应同事，所有回复与图片实时双向同步。';

  return {
    config: {
      wide_screen_mode: true,
      enable_forward: true,
    },
    header: {
      template: 'blue',
      title: {
        tag: 'plain_text',
        content: `FRIDAY 已连接 · ${options.chatName}`,
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: `已与电脑端 FRIDAY 频道 \`${options.fridayChannelId}\` 建立 **${kindLabel}**（当前推送模式：**${syncLabel}**）。\n\n${hint}`,
      },
    ],
  };
}

/** Builds a status/reply informational card for P2P slash commands (`/dm`, `/sync`, `/status`). */
export function buildFeishuSystemInfoCard(options: {
  title: string;
  markdown: string;
  template?: FeishuCardHeaderTemplate;
}): FeishuInteractiveCard {
  return {
    config: {
      wide_screen_mode: true,
      enable_forward: true,
    },
    header: {
      template: options.template ?? 'blue',
      title: {
        tag: 'plain_text',
        content: options.title,
      },
    },
    elements: [
      {
        tag: 'markdown',
        content: options.markdown,
      },
    ],
  };
}

/**
 * Extracts plain text and Feishu image keys from either raw Feishu JSON message content
 * (`{"text":"..."}`, `{"image_key":"img_..."}`, `post` rich text) or `lark-cli`'s pre-rendered content string.
 */
export function parseFeishuMessagePayload(options: {
  messageType: string;
  rawContent: string;
}): { text: string; imageKeys: string[] } {
  const messageType = (options.messageType || 'text').trim().toLowerCase();
  const raw = typeof options.rawContent === 'string' ? options.rawContent : '';
  const imageKeys = new Set<string>();
  let text = '';

  const collectImageKey = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) {
      imageKeys.add(value.trim());
    }
  };

  let parsed: unknown = null;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (messageType === 'text' && typeof obj.text === 'string') {
      text = obj.text;
    } else if (messageType === 'image') {
      collectImageKey(obj.image_key);
    } else if (messageType === 'post') {
      const postBody =
        (obj.zh_cn as Record<string, unknown> | undefined)
        ?? (obj.en_us as Record<string, unknown> | undefined)
        ?? obj;
      const lines: string[] = [];
      if (typeof postBody.title === 'string' && postBody.title.trim()) {
        lines.push(postBody.title.trim());
      }
      const contentRows = Array.isArray(postBody.content) ? postBody.content : [];
      for (const row of contentRows) {
        if (!Array.isArray(row)) continue;
        const parts: string[] = [];
        for (const node of row) {
          if (!node || typeof node !== 'object') continue;
          const item = node as Record<string, unknown>;
          if (item.tag === 'text' && typeof item.text === 'string') {
            parts.push(item.text);
          } else if (item.tag === 'a' && typeof item.text === 'string') {
            parts.push(typeof item.href === 'string' ? `${item.text} (${item.href})` : item.text);
          } else if (item.tag === 'at') {
            const atName = typeof item.user_name === 'string' ? item.user_name : '';
            if (atName) parts.push(`@${atName}`);
          } else if (item.tag === 'img') {
            collectImageKey(item.image_key);
          }
        }
        const joined = parts.join('').trim();
        if (joined) lines.push(joined);
      }
      text = lines.join('\n');
    } else {
      if (typeof obj.text === 'string') text = obj.text;
      collectImageKey(obj.image_key);
    }
  } else {
    // lark-cli event consume pre-renders text/post/image content as readable text, e.g.
    // `<image key="img_v3_xxx"/>` or `[image: img_v3_xxx]` or raw text.
    const imgKeyMatches = raw.match(/\bimg_[a-zA-Z0-9_-]+\b/g) ?? [];
    for (const key of imgKeyMatches) {
      imageKeys.add(key);
    }
    text = raw
      .replace(/<image\b[^>]*\/?>/gi, '')
      .replace(/\[image:\s*img_[a-zA-Z0-9_-]+\]/gi, '')
      .trim();
  }

  return {
    text: text.trim(),
    imageKeys: [...imageKeys],
  };
}

/**
 * Strips Feishu's bot mention placeholder tokens (e.g. `@_user_1`) from inbound text while
 * preserving real hand-typed `@成员名` mentions intended for FRIDAY agents.
 */
export function sanitizeInboundFeishuText(
  rawText: string,
  options?: {
    mentions?: FeishuInboundMention[];
    botOpenId?: string | null;
    botName?: string | null;
  },
): string {
  let result = rawText ?? '';
  const mentions = options?.mentions ?? [];
  const botOpenId = options?.botOpenId?.trim() || '';
  const botNameLower = options?.botName?.trim().toLowerCase() || '';

  for (const mention of mentions) {
    if (!mention.key) continue;
    const isBotMention =
      (botOpenId && mention.openId === botOpenId)
      || (botNameLower && mention.name.trim().toLowerCase() === botNameLower)
      || !mention.name.trim();
    if (isBotMention) {
      result = result.split(mention.key).join('');
    } else {
      result = result.split(mention.key).join(`@${mention.name.trim()}`);
    }
  }

  // Strip any leftover raw Feishu placeholder tokens (`@_user_1`, `@_all` only if literal placeholder)
  result = result.replace(/@_user_\d+\b/g, '');
  return result.replace(/[ \t]{2,}/g, ' ').trim();
}
