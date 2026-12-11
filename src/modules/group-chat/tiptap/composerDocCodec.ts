import type { JSONContent } from '@tiptap/core';

import type { SelectedComposerMention } from '@/modules/group-chat/context/GroupChatContext';
import type { MentionCandidate } from '@/modules/group-chat/GroupChatMentionMenu';
import { formatStructuredMentionToken } from '@/modules/group-chat/structuredMentions';
import { getCurrentSelfPeerId } from '@/shared/nodeRouting';

export const FRIDAY_MENTION_NODE_NAME = 'fridayMention' as const;

export type FridayMentionAttrs = {
  id: string;
  label: string;
  nodeTag: string | null;
  nodeId: string;
  taskId: string;
  sessionId: string | null;
  avatarPokemonId: number | null;
  isOwner: boolean;
  isAll: boolean;
};

export type SerializedComposerDoc = {
  content: string;
  mentions: SelectedComposerMention[];
  mentionIds: string[];
  hasContent: boolean;
};

export function candidateToMentionAttrs(candidate: MentionCandidate): FridayMentionAttrs {
  return {
    id: candidate.mentionTarget,
    label: candidate.displayName,
    nodeTag: candidate.nodeTag ?? null,
    nodeId: candidate.nodeId,
    taskId: candidate.taskId,
    sessionId: candidate.sessionId ?? null,
    avatarPokemonId: candidate.avatarPokemonId ?? null,
    isOwner: Boolean(candidate.isOwner),
    isAll: Boolean(candidate.isAll),
  };
}

export function mentionAttrsToSelectedMention(
  raw: Record<string, unknown> | null | undefined,
): SelectedComposerMention | null {
  if (!raw) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id;
  const nodeTag = typeof raw.nodeTag === 'string' && raw.nodeTag.trim() ? raw.nodeTag.trim() : null;
  const nodeId = typeof raw.nodeId === 'string' && raw.nodeId.trim() ? raw.nodeId.trim() : getCurrentSelfPeerId();
  const taskId = typeof raw.taskId === 'string' && raw.taskId.trim() ? raw.taskId.trim() : '';
  const sessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : null;
  const avatarPokemonId =
    typeof raw.avatarPokemonId === 'number' && Number.isFinite(raw.avatarPokemonId)
      ? raw.avatarPokemonId
      : null;

  return {
    id,
    displayName: label,
    nodeTag,
    avatarPokemonId,
    nodeId,
    taskId,
    sessionId,
    isOwner: Boolean(raw.isOwner),
    isAll: Boolean(raw.isAll) || id === 'all',
  };
}

export function createEmptyComposerDoc(): JSONContent {
  return {
    type: 'doc',
    content: [{ type: 'paragraph' }],
  };
}

/** Converts plain text with `\n` line breaks into a Tiptap document with paragraph nodes. */
export function plainTextToComposerDoc(text: string): JSONContent {
  if (!text) return createEmptyComposerDoc();
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  return {
    type: 'doc',
    content: lines.map((line) =>
      line.length > 0
        ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
        : { type: 'paragraph' },
    ),
  };
}

/** Builds a Tiptap doc from a legacy `{ text, mentions }` draft that has no stored `JSONContent`. */
export function buildComposerDocFromDraft(
  text: string,
  mentions?: readonly SelectedComposerMention[] | null,
): JSONContent {
  const validMentions = Array.isArray(mentions) ? mentions.filter((entry) => Boolean(entry?.id?.trim())) : [];
  if (validMentions.length === 0) {
    return plainTextToComposerDoc(text);
  }

  const lines = text ? text.replace(/\r\n/g, '\n').split('\n') : [''];
  const firstLineContent: JSONContent[] = [];
  for (const mention of validMentions) {
    firstLineContent.push({
      type: FRIDAY_MENTION_NODE_NAME,
      attrs: {
        id: mention.id,
        label: mention.displayName,
        nodeTag: mention.nodeTag ?? null,
        nodeId: mention.nodeId,
        taskId: mention.taskId,
        sessionId: mention.sessionId ?? null,
        avatarPokemonId: mention.avatarPokemonId ?? null,
        isOwner: Boolean(mention.isOwner),
        isAll: Boolean(mention.isAll) || mention.id === 'all',
      } satisfies FridayMentionAttrs,
    });
    firstLineContent.push({ type: 'text', text: ' ' });
  }
  if (lines[0]) {
    firstLineContent.push({ type: 'text', text: lines[0] });
  }

  const paragraphs: JSONContent[] = [{ type: 'paragraph', content: firstLineContent }];
  for (let i = 1; i < lines.length; i += 1) {
    paragraphs.push(
      lines[i]
        ? { type: 'paragraph', content: [{ type: 'text', text: lines[i] }] }
        : { type: 'paragraph' },
    );
  }

  return {
    type: 'doc',
    content: paragraphs,
  };
}

function isMentionNodeType(type: string | undefined): boolean {
  return type === FRIDAY_MENTION_NODE_NAME || type === 'mention';
}

/**
 * Serializes a Tiptap composer document into:
 * - `content`: human-readable message text (`@显示名` inline for mention nodes, `\n` for line breaks)
 * - `mentions` / `mentionIds`: deduplicated ordered structured mention targets ONLY from mention nodes
 *   (hand-typed `@name` plain text NEVER enters `mentions` or `mentionIds`).
 */
export function serializeComposerDoc(doc: JSONContent | null | undefined): SerializedComposerDoc {
  if (!doc || !Array.isArray(doc.content) || doc.content.length === 0) {
    return { content: '', mentions: [], mentionIds: [], hasContent: false };
  }

  const mentions: SelectedComposerMention[] = [];
  const seenMentionIds = new Set<string>();
  const paragraphStrings: string[] = [];

  const collectInline = (nodes: JSONContent[] | undefined, parts: string[]): void => {
    if (!Array.isArray(nodes)) return;
    for (const node of nodes) {
      if (!node) continue;
      if (node.type === 'text') {
        if (typeof node.text === 'string') {
          parts.push(node.text);
        }
        continue;
      }
      if (node.type === 'hardBreak') {
        parts.push('\n');
        continue;
      }
      if (isMentionNodeType(node.type)) {
        const selected = mentionAttrsToSelectedMention(node.attrs as Record<string, unknown> | undefined);
        const rawLabel =
          selected?.displayName
          || (typeof node.attrs?.label === 'string' ? node.attrs.label.trim() : '')
          || (typeof node.attrs?.id === 'string' ? node.attrs.id.trim() : '');
        const token = selected
          ? formatStructuredMentionToken(selected.id, rawLabel)
          : (rawLabel ? `@${rawLabel}` : '');
        if (token) {
          parts.push(token);
        }
        if (selected && !seenMentionIds.has(selected.id)) {
          seenMentionIds.add(selected.id);
          mentions.push(selected);
        }
        continue;
      }
      if (Array.isArray(node.content)) {
        collectInline(node.content, parts);
      }
    }
  };

  for (const block of doc.content) {
    if (!block) continue;
    const parts: string[] = [];
    if (block.type === 'paragraph') {
      collectInline(block.content, parts);
      paragraphStrings.push(parts.join(''));
    } else {
      collectInline([block], parts);
      paragraphStrings.push(parts.join(''));
    }
  }

  const content = paragraphStrings.join('\n');
  const mentionIds = mentions.map((entry) => entry.id);
  const hasContent = content.trim().length > 0 || mentionIds.length > 0;

  return {
    content,
    mentions,
    mentionIds,
    hasContent,
  };
}

export function isComposerDocEmpty(doc: JSONContent | null | undefined): boolean {
  return !serializeComposerDoc(doc).hasContent;
}
