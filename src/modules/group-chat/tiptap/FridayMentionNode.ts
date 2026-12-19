import { mergeAttributes } from '@tiptap/core';
import Mention from '@tiptap/extension-mention';

import {
  FRIDAY_MENTION_NODE_NAME,
  type FridayMentionAttrs,
} from '@/modules/group-chat/tiptap/composerDocCodec';
import { getCurrentSelfPeerId } from '@/shared/nodeRouting';

function parseNullableNumberAttr(raw: string | null): number | null {
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Atomic inline @mention pill node for the FRIDAY group chat composer:
 * - `inline: true`, `atom: true`, `selectable: false`
 * - `deleteTriggerWithBackspace: true` so a single Backspace removes the entire pill cleanly
 * - Preserves structured attributes (`id`, `label`, `nodeTag`, `nodeId`, `taskId`, `sessionId`, etc.)
 *   across copy/paste and draft serialization without polluting plain-text `@name` typing.
 */
export const FridayMentionNode = Mention.extend({
  name: FRIDAY_MENTION_NODE_NAME,
  group: 'inline',
  inline: true,
  atom: true,
  selectable: false,

  addOptions() {
    const parentOptions = this.parent?.();
    return {
      ...parentOptions,
      HTMLAttributes: parentOptions?.HTMLAttributes ?? {},
      suggestions: parentOptions?.suggestions ?? [],
      suggestion: parentOptions?.suggestion ?? {},
      deleteTriggerWithBackspace: true,
      renderText({ node }) {
        const label = typeof node.attrs.label === 'string' && node.attrs.label.trim()
          ? node.attrs.label.trim()
          : typeof node.attrs.id === 'string'
            ? node.attrs.id.trim()
            : '';
        return label ? `@${label}` : '';
      },
      renderHTML({ options, node }) {
        const attrs = node.attrs as Partial<FridayMentionAttrs>;
        const id = typeof attrs.id === 'string' ? attrs.id.trim() : '';
        const label = typeof attrs.label === 'string' && attrs.label.trim() ? attrs.label.trim() : id;
        const nodeTag = typeof attrs.nodeTag === 'string' && attrs.nodeTag.trim() ? attrs.nodeTag.trim() : null;
        const isAll = Boolean(attrs.isAll) || id === 'all';

        const pillToneClass = isAll
          ? 'friday-tiptap-mention-pill--all border-[#E6CFA0] bg-[#FFF4D8] text-[var(--gba-gold-text,#975800)] dark:border-[#FFD16A]/35 dark:bg-[#FFD16A]/15'
          : 'friday-tiptap-mention-pill--member border-[#C6DCF7] bg-[#DFEDFF] text-[#2055AC] dark:border-[color-mix(in_srgb,var(--gba-blue)_32%,transparent)] dark:bg-[color-mix(in_srgb,var(--gba-brand)_22%,transparent)] dark:text-[var(--gba-blue)]';

        const children: Array<string | [string, Record<string, string>, string]> = [
          ['span', { class: 'friday-tiptap-mention-label' }, `@${label}`],
        ];
        if (nodeTag) {
          children.push([
            'span',
            { class: 'friday-tiptap-mention-node-tag font-pixel' },
            `· ${nodeTag}`,
          ]);
        }

        return [
          'span',
          mergeAttributes(options.HTMLAttributes, {
            'data-type': FRIDAY_MENTION_NODE_NAME,
            'data-testid': id ? `composer-mention-pill-${id}` : 'composer-mention-pill',
            'data-mention-id': id,
            'data-mention-all': isAll ? 'true' : 'false',
            contenteditable: 'false',
            class: `friday-tiptap-mention-pill inline-flex max-w-full select-none items-center gap-1 rounded-full border px-1.5 py-[1px] align-baseline text-[12px] font-medium leading-[1.35] ${pillToneClass}`,
          }),
          ...children,
        ];
      },
    };
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      id: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          element.getAttribute('data-mention-id') ?? element.getAttribute('data-id'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.id ? { 'data-id': String(attributes.id) } : {},
      },
      label: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-label'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.label ? { 'data-label': String(attributes.label) } : {},
      },
      nodeTag: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-node-tag'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.nodeTag ? { 'data-node-tag': String(attributes.nodeTag) } : {},
      },
      nodeId: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-node-id') || getCurrentSelfPeerId(),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.nodeId ? { 'data-node-id': String(attributes.nodeId) } : {},
      },
      taskId: {
        default: '',
        parseHTML: (element: HTMLElement) => element.getAttribute('data-task-id') || '',
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.taskId ? { 'data-task-id': String(attributes.taskId) } : {},
      },
      sessionId: {
        default: null,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-session-id'),
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.sessionId ? { 'data-session-id': String(attributes.sessionId) } : {},
      },
      avatarPokemonId: {
        default: null,
        parseHTML: (element: HTMLElement) =>
          parseNullableNumberAttr(element.getAttribute('data-avatar-pokemon-id')),
        renderHTML: (attributes: Record<string, unknown>) =>
          typeof attributes.avatarPokemonId === 'number'
            ? { 'data-avatar-pokemon-id': String(attributes.avatarPokemonId) }
            : {},
      },
      isOwner: {
        default: false,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-is-owner') === 'true',
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.isOwner ? { 'data-is-owner': 'true' } : {},
      },
      isAll: {
        default: false,
        parseHTML: (element: HTMLElement) => element.getAttribute('data-is-all') === 'true',
        renderHTML: (attributes: Record<string, unknown>) =>
          attributes.isAll ? { 'data-is-all': 'true' } : {},
      },
    };
  },
});
