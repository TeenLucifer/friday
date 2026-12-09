import type { ResolvedStructuredMentionBadge } from '@/modules/group-chat/structuredMentions';

type HastTextNode = {
  type: 'text';
  value: string;
};

type HastElementNode = {
  type: 'element';
  tagName: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

type HastRootNode = {
  type: 'root';
  children?: HastNode[];
};

type HastNode = HastRootNode | HastElementNode | HastTextNode | { type: string; children?: HastNode[] };

const SKIPPED_TAG_NAMES = new Set([
  'code',
  'pre',
  'a',
  'kbd',
  'samp',
  'math',
  'script',
  'style',
]);

type TextSegment =
  | { kind: 'text'; value: string }
  | { kind: 'mention'; badge: ResolvedStructuredMentionBadge };

type MentionMatcherState = {
  sortedLabels: string[];
  badgesByLabel: Map<string, ResolvedStructuredMentionBadge[]>;
  cursorByLabel: Map<string, number>;
  matchedIds: Set<string>;
};

function createMatcherState(badges: readonly ResolvedStructuredMentionBadge[]): MentionMatcherState {
  const badgesByLabel = new Map<string, ResolvedStructuredMentionBadge[]>();
  for (const badge of badges) {
    const label = badge.displayName.trim();
    if (!label) continue;
    const list = badgesByLabel.get(label);
    if (list) {
      list.push(badge);
    } else {
      badgesByLabel.set(label, [badge]);
    }
  }

  // Sort longest label first so `@星期五 · high` matches ahead of `@星期五`.
  const sortedLabels = Array.from(badgesByLabel.keys()).sort((a, b) => b.length - a.length);
  return {
    sortedLabels,
    badgesByLabel,
    cursorByLabel: new Map<string, number>(),
    matchedIds: new Set<string>(),
  };
}

function isValidLeadingBoundary(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  return !/[A-Za-z0-9._%+-]/.test(text[atIndex - 1]);
}

function isValidTrailingBoundary(text: string, endIndex: number, label: string): boolean {
  if (endIndex >= text.length) return true;
  // When a label ends with an ASCII alphanumeric char (e.g. `all` or `eng-1`),
  // avoid matching prefixes like `@all-hands` or `@eng-10`.
  if (/[A-Za-z0-9]$/.test(label)) {
    return !/[A-Za-z0-9_-]/.test(text[endIndex]);
  }
  return true;
}

function splitTextWithInlineMentions(
  text: string,
  state: MentionMatcherState,
): TextSegment[] | null {
  if (!text.includes('@') || state.sortedLabels.length === 0) return null;

  const segments: TextSegment[] = [];
  let cursor = 0;
  let searchFrom = 0;
  let matchedAny = false;

  while (searchFrom < text.length) {
    const atIndex = text.indexOf('@', searchFrom);
    if (atIndex === -1) break;

    if (!isValidLeadingBoundary(text, atIndex)) {
      searchFrom = atIndex + 1;
      continue;
    }

    let matchedLabel: string | null = null;
    for (const label of state.sortedLabels) {
      const endIndex = atIndex + 1 + label.length;
      if (
        text.startsWith(label, atIndex + 1)
        && isValidTrailingBoundary(text, endIndex, label)
      ) {
        matchedLabel = label;
        break;
      }
    }

    if (!matchedLabel) {
      searchFrom = atIndex + 1;
      continue;
    }

    const queue = state.badgesByLabel.get(matchedLabel);
    if (!queue || queue.length === 0) {
      searchFrom = atIndex + 1;
      continue;
    }

    const nextIdx = state.cursorByLabel.get(matchedLabel) ?? 0;
    const badge = queue[Math.min(nextIdx, queue.length - 1)];
    if (nextIdx < queue.length) {
      state.cursorByLabel.set(matchedLabel, nextIdx + 1);
    }
    state.matchedIds.add(badge.id);

    if (atIndex > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, atIndex) });
    }
    segments.push({ kind: 'mention', badge });
    matchedAny = true;

    const endIndex = atIndex + 1 + matchedLabel.length;
    cursor = endIndex;
    searchFrom = endIndex;
  }

  if (!matchedAny) return null;
  if (cursor < text.length) {
    segments.push({ kind: 'text', value: text.slice(cursor) });
  }
  return segments;
}

/**
 * Strips fenced code blocks, inline code spans, and Markdown links from raw content so
 * pre-scanning for inline mention matches aligns with the HAST rehype transform.
 */
function stripNonMentionMarkdownSpans(markdown: string): string {
  // 1. Replace fenced code blocks (```...``` or ~~~...~~~) with newlines.
  let masked = markdown.replace(/(^|\n)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\2[ \t]*(?=\n|$)|$)/g, '$1\n');
  // 2. Replace inline code spans (`...`).
  masked = masked.replace(/(`+)([\s\S]*?)\1/g, ' ');
  // 3. Replace Markdown links `[text](url)` completely so link anchors are not treated as inline mentions.
  masked = masked.replace(/\[[^\]]*\]\([^)]*\)/g, ' ');
  // 4. Replace autolinks `<https://...>` / `<mailto:...>`.
  masked = masked.replace(/<(?:https?:\/\/|mailto:)[^>]+>/gi, ' ');
  return masked;
}

/**
 * Pre-scans `content` against resolved structured `mentionBadges` to identify which
 * structured mentions will render in-place inside the message body and which unmatched
 * mentions should still be displayed in the fallback top strip (e.g. Agent MCP messages).
 */
export function partitionInlineAndFallbackMentions(
  content: string,
  badges: readonly ResolvedStructuredMentionBadge[],
): {
  inlineMatchedIds: Set<string>;
  fallbackBadges: ResolvedStructuredMentionBadge[];
} {
  if (badges.length === 0 || !content.includes('@')) {
    return {
      inlineMatchedIds: new Set<string>(),
      fallbackBadges: [...badges],
    };
  }

  const state = createMatcherState(badges);
  const scannable = stripNonMentionMarkdownSpans(content);
  splitTextWithInlineMentions(scannable, state);

  return {
    inlineMatchedIds: state.matchedIds,
    fallbackBadges: badges.filter((badge) => !state.matchedIds.has(badge.id)),
  };
}

function hasClassName(node: HastElementNode, targetClass: string): boolean {
  const raw = node.properties?.className;
  if (Array.isArray(raw)) {
    return raw.some((item) => String(item) === targetClass);
  }
  if (typeof raw === 'string') {
    return raw.split(/\s+/).includes(targetClass);
  }
  return false;
}

function buildInlineMentionHastNode(
  badge: ResolvedStructuredMentionBadge,
  isUserBubble: boolean,
): HastElementNode {
  const toneClass = badge.isAll
    ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30'
    : badge.isUser || isUserBubble
      ? 'bg-primary/20 text-primary border-primary/30'
      : 'bg-primary/10 text-primary border-primary/25';

  const children: HastNode[] = [
    {
      type: 'element',
      tagName: 'span',
      properties: {},
      children: [{ type: 'text', value: `@${badge.displayName}` }],
    },
  ];

  if (badge.nodeTag) {
    children.push({
      type: 'element',
      tagName: 'span',
      properties: {
        className: ['font-pixel', 'text-[8px]', 'opacity-80'],
      },
      children: [{ type: 'text', value: `· ${badge.nodeTag}` }],
    });
  }

  return {
    type: 'element',
    tagName: 'span',
    properties: {
      'data-testid': `group-message-inline-mention-${badge.id}`,
      'data-mention-id': badge.id,
      'data-inline-mention': 'true',
      className: [
        'friday-bubble-mention-pill',
        'inline-flex',
        'items-center',
        'gap-1',
        'rounded-full',
        'border',
        'px-1.5',
        'py-[1px]',
        'text-[11px]',
        'font-medium',
        'leading-[1.35]',
        ...toneClass.split(' '),
      ],
    },
    children,
  };
}

/**
 * Rehype plugin that replaces exact `@displayName` occurrences matching structured
 * `message.mentions` with inline highlight pills in-place, while skipping code blocks,
 * inline code, links, and KaTeX math subtrees.
 */
export function createRehypeInlineMentionsPlugin(
  badges: readonly ResolvedStructuredMentionBadge[],
  isUserBubble: boolean,
) {
  return function rehypeInlineMentions() {
    if (badges.length === 0) {
      return () => undefined;
    }

    return (tree: HastRootNode) => {
      const state = createMatcherState(badges);

      const walk = (node: HastNode): void => {
        if (node.type === 'element') {
          const el = node as HastElementNode;
          const tag = el.tagName?.toLowerCase() ?? '';
          if (
            SKIPPED_TAG_NAMES.has(tag)
            || hasClassName(el, 'katex')
            || hasClassName(el, 'friday-bubble-mention-pill')
          ) {
            return;
          }
        }

        if (!('children' in node) || !Array.isArray(node.children)) return;

        const nextChildren: HastNode[] = [];
        let changed = false;

        for (const child of node.children) {
          if (child.type === 'text') {
            const textNode = child as HastTextNode;
            const segments = splitTextWithInlineMentions(textNode.value, state);
            if (!segments) {
              nextChildren.push(child);
              continue;
            }
            changed = true;
            for (const segment of segments) {
              if (segment.kind === 'text') {
                nextChildren.push({ type: 'text', value: segment.value });
              } else {
                nextChildren.push(buildInlineMentionHastNode(segment.badge, isUserBubble));
              }
            }
          } else {
            walk(child);
            nextChildren.push(child);
          }
        }

        if (changed) {
          node.children = nextChildren;
        }
      };

      walk(tree);
    };
  };
}
