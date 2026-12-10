import { useEffect, useState } from 'react';

import type { AgentRecord } from '@/modules/agents';
import { formatStructuredMentionPreview, type ResolveStructuredMentionContext } from '@/modules/group-chat/structuredMentions';
import { useTasks, type NodeTaskSnapshot } from '@/modules/tasks';
import { getFreshAgentsSnapshot, subscribeAgentsSnapshot } from '@/shared/api';
import { COORDINATOR_TASK_ID, normalizeNodeId } from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';

export type ComposerReplyQuote = {
  messageId: number;
  senderName: string;
  excerpt: string;
};

const DEFAULT_QUOTE_EXCERPT_MAX_LENGTH = 100;

/** Safely reads `TasksContext` without throwing when a chat component is mounted standalone in tests. */
export function useTasksSafe(): ReturnType<typeof useTasks> | null {
  try {
    // `useTasks()` unconditionally invokes `useContext(TasksContext)` before throwing if provider is absent,
    // so hook call order is strictly preserved across renders.
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useTasks();
  } catch {
    return null;
  }
}

/** Subscribes to the shared `/api/agents` snapshot without statically importing `@/modules/agents` runtime code. */
export function usePublishedAgentsSnapshot(): readonly AgentRecord[] {
  const [agents, setAgents] = useState<readonly AgentRecord[]>(() => {
    const fresh = typeof getFreshAgentsSnapshot === 'function'
      ? getFreshAgentsSnapshot(Number.POSITIVE_INFINITY)
      : null;
    return Array.isArray(fresh) ? (fresh as unknown as AgentRecord[]) : [];
  });

  useEffect(() => {
    if (typeof subscribeAgentsSnapshot !== 'function') return undefined;
    return subscribeAgentsSnapshot((next) => {
      setAgents(Array.isArray(next) ? (next as unknown as AgentRecord[]) : []);
    });
  }, []);

  return agents;
}

/** Identifies coordinator (`总控` / `_friday`) entries which must never be deleted via context menus. */
export function isCoordinatorMemberLike(target: {
  isOwner?: boolean;
  role?: string | null;
  agentId?: string | null;
  taskId?: string | null;
}): boolean {
  if (target.isOwner) return true;
  if (target.role?.trim() === '总控') return true;
  if (target.taskId?.trim() === COORDINATOR_TASK_ID) return true;
  if (target.agentId?.trim() === COORDINATOR_TASK_ID) return true;
  return false;
}

/** Collapses message content into a clean single-line excerpt for the composer quote bar and Markdown blockquote prefix. */
export function buildQuoteExcerpt(
  rawContent: string,
  options?: {
    isReport?: boolean;
    conclusion?: string | null;
    background?: string | null;
    hasImages?: boolean;
    mentionContext?: ResolveStructuredMentionContext;
    maxLength?: number;
  },
): string {
  const maxLength = options?.maxLength ?? DEFAULT_QUOTE_EXCERPT_MAX_LENGTH;
  const source = options?.isReport
    ? (options.conclusion?.trim() || options.background?.trim() || rawContent)
    : rawContent;
  const rendered = options?.mentionContext
    ? formatStructuredMentionPreview(source, options.mentionContext)
    : source;

  // Strip Markdown headings/quote markers/fences lightly so the single-line summary stays readable.
  const collapsed = rendered
    .replace(/```[\s\S]*?```/g, (block) => {
      const inner = block.replace(/^```[^\n]*\n?/, '').replace(/```$/, '').trim();
      return inner ? `[代码] ${inner}` : '[代码]';
    })
    .replace(/\r?\n+/g, ' ')
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!collapsed) {
    return options?.hasImages ? '[图片]' : '…';
  }
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`;
}

/** Formats the Phase 1 pure-frontend Markdown quote prefix prepended to outgoing messages. */
export function formatQuotedReplyPrefix(quote: ComposerReplyQuote): string {
  const safeSender = quote.senderName.replace(/\r?\n+/g, ' ').replace(/\*/g, '').trim() || '成员';
  const safeExcerpt = quote.excerpt.replace(/\r?\n+/g, ' ').trim() || '…';
  return `> **${safeSender}**: ${safeExcerpt}\n\n`;
}

/** Copies plain text to clipboard via Navigator Clipboard API with an execCommand fallback. */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea copy fallback.
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

async function convertBlobToPngIfNeeded(blob: Blob): Promise<Blob> {
  if (blob.type === 'image/png' || typeof document === 'undefined' || typeof createImageBitmap !== 'function') {
    return blob;
  }
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close?.();
      return blob;
    }
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((out) => resolve(out), 'image/png');
    });
    return pngBlob ?? blob;
  } catch {
    return blob;
  }
}

/**
 * Copies an image attachment into the system clipboard using ClipboardItem when supported,
 * gracefully falling back to copying the image path/URL when unsupported.
 */
export async function copyImageAttachmentToClipboard(options: {
  blobUrl: string;
  fallbackText: string;
}): Promise<'image' | 'fallback-text' | 'failed'> {
  const { blobUrl, fallbackText } = options;
  try {
    const ClipboardItemCtor =
      typeof window !== 'undefined'
        ? (window as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem
        : undefined;
    if (
      blobUrl
      && ClipboardItemCtor
      && typeof navigator !== 'undefined'
      && navigator.clipboard
      && typeof navigator.clipboard.write === 'function'
      && typeof fetch === 'function'
    ) {
      const response = await fetch(blobUrl);
      if (response.ok) {
        const rawBlob = await response.blob();
        const writableBlob = await convertBlobToPngIfNeeded(rawBlob);
        const mimeType = writableBlob.type || 'image/png';
        const clipboardItem = new ClipboardItemCtor({ [mimeType]: writableBlob });
        await navigator.clipboard.write([clipboardItem]);
        return 'image';
      }
    }
  } catch {
    // Fall back to copying image path/URL below.
  }

  const copiedText = await copyTextToClipboard(fallbackText || blobUrl);
  return copiedText ? 'fallback-text' : 'failed';
}

/** Triggers a browser download for a loaded image blob URL. */
export function downloadImageBlobUrl(blobUrl: string, filename: string): void {
  if (!blobUrl || typeof document === 'undefined' || !document.body) return;
  const link = document.createElement('a');
  link.href = blobUrl;
  link.download = filename.trim() || 'image.png';
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

/** Safely reads non-empty text currently selected in the browser window. */
export function readCurrentWindowSelectionText(): string {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') {
    return '';
  }
  try {
    return window.getSelection()?.toString().trim() ?? '';
  } catch {
    return '';
  }
}

/** Finds a live `AgentRecord` matching a chat member / DM peer by `(nodeId, agentId | sessionId | coordinator)`. */
export function findMatchingAgentRecord(
  agents: readonly AgentRecord[] | undefined | null,
  target: {
    nodeId?: string | null;
    agentId?: string | null;
    sessionId?: string | null;
    taskId?: string | null;
    isOwner?: boolean;
  },
): AgentRecord | null {
  if (!Array.isArray(agents) || agents.length === 0) return null;
  const normNode = normalizeNodeId(target.nodeId);
  const cleanAgentId = target.agentId?.trim() || '';
  const cleanSessionId = target.sessionId?.trim().toLowerCase() || '';
  const isOwner = Boolean(target.isOwner || target.taskId?.trim() === COORDINATOR_TASK_ID);

  if (cleanAgentId) {
    const exact = agents.find(
      (a) => normalizeNodeId(a.nodeId) === normNode && a.id === cleanAgentId,
    );
    if (exact) return exact;
  }
  if (cleanSessionId) {
    const bySession = agents.find(
      (a) =>
        normalizeNodeId(a.nodeId) === normNode
        && (a.sessionId?.trim().toLowerCase() ?? '') === cleanSessionId,
    );
    if (bySession) return bySession;
  }
  if (isOwner) {
    const coordinator =
      agents.find(
        (a) => normalizeNodeId(a.nodeId) === normNode && a.role?.trim() === '总控' && a.status !== 'archived',
      )
      ?? agents.find((a) => normalizeNodeId(a.nodeId) === normNode && a.role?.trim() === '总控');
    if (coordinator) return coordinator;
  }
  return null;
}

/** Resolves a best-effort directory path for opening a project folder in the workspace repo drawer. */
export function resolveProjectDirectoryPath(
  taskId: string,
  task: WorkbenchTask | null | undefined,
  snapshot: NodeTaskSnapshot | null | undefined,
): string | null {
  const directTaskDir = task?.taskDir?.trim();
  if (directTaskDir) return directTaskDir;
  const firstRepo = task?.repos?.[0]?.trim();
  if (firstRepo) {
    if (/^(\/|[A-Za-z]:[\\/]|~[\\/]|~$)/.test(firstRepo)) {
      return firstRepo;
    }
    const matchedRepo = snapshot?.availableRepos?.find(
      (repo) => repo.name.toLowerCase() === firstRepo.toLowerCase(),
    );
    if (matchedRepo?.path?.trim()) {
      return matchedRepo.path.trim();
    }
    if (snapshot?.workbenchRoot?.trim()) {
      const root = snapshot.workbenchRoot.trim().replace(/[\\/]+$/, '');
      return `${root}/${firstRepo}`;
    }
  }
  if (snapshot?.workbenchRoot?.trim()) {
    const root = snapshot.workbenchRoot.trim().replace(/[\\/]+$/, '');
    return `${root}/tasks/${taskId}`;
  }
  return null;
}
