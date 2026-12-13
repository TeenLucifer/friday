import {
  parseStructuredMentionId,
  resolveStructuredMentionBadge,
  STRUCTURED_MENTION_TOKEN_REGEX,
  type ResolvedStructuredMentionBadge,
  type ResolveStructuredMentionContext,
} from '@/modules/group-chat/structuredMentions';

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
  badgeById: Map<string, ResolvedStructuredMentionBadge>;
  sortedLabels: string[];
  badgesByLabel: Map<string, ResolvedStructuredMentionBadge[]>;
  ownerBadges: ResolvedStructuredMentionBadge[];
  ownerCursor: number;
  cursorByLabel: Map<string, number>;
  matchedIds: Set<string>;
  context?: ResolveStructuredMentionContext;
};

export type InlineMentionMatchPlan = {
  inlineMatchedIds: Set<string>;
  fallbackBadges: ResolvedStructuredMentionBadge[];
};

const STRUCTURED_TOKEN_AT_START_REGEX = /^\{([A-Za-z0-9:._-]+)(?:\|([^}\n]+))?\}/;

// Matches historical coordinator handles right after `@`, such as `@星期五 · high`,
// `@星期五-high`, `@星期五 · MAC`, or `@星期五`, even after the coordinator was renamed
// (e.g. to `阿尔宙斯`).
const LEGACY_COORDINATOR_MENTION_AT_START_REGEX =
  /^星期五(?:\s*[·•-]\s*[A-Za-z0-9_\u4e00-\u9fa5]+)?/;

function normalizeMentionLookupKey(rawId: string): string {
  const parsed = parseStructuredMentionId(rawId);
  return parsed ? parsed.raw : rawId.trim();
}

function createMatcherState(
  badges: readonly ResolvedStructuredMentionBadge[],
  context?: ResolveStructuredMentionContext,
): MentionMatcherState {
  const badgeById = new Map<string, ResolvedStructuredMentionBadge>();
  const badgesByLabel = new Map<string, ResolvedStructuredMentionBadge[]>();
  const ownerBadges: ResolvedStructuredMentionBadge[] = [];

  const pushLabel = (rawLabel: string, badge: ResolvedStructuredMentionBadge) => {
    const label = rawLabel.trim();
    if (!label) return;
    const list = badgesByLabel.get(label);
    if (list) {
      if (!list.some((existing) => existing.id === badge.id)) {
        list.push(badge);
      }
    } else {
      badgesByLabel.set(label, [badge]);
    }
  };

  for (const badge of badges) {
    badgeById.set(normalizeMentionLookupKey(badge.id), badge);
    pushLabel(badge.displayName, badge);
    if (badge.isOwner) {
      ownerBadges.push(badge);
    }
  }

  for (const badge of badges) {
    if (Array.isArray(badge.matchAliases)) {
      for (const alias of badge.matchAliases) {
        pushLabel(alias, badge);
      }
    }
  }

  // Sort longest label first so `@星期五 · high` matches ahead of `@星期五`.
  const sortedLabels = Array.from(badgesByLabel.keys()).sort((a, b) => b.length - a.length);
  return {
    badgeById,
    sortedLabels,
    badgesByLabel,
    ownerBadges,
    ownerCursor: 0,
    cursorByLabel: new Map<string, number>(),
    matchedIds: new Set<string>(),
    context,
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

function resolveTokenBadge(
  rawId: string,
  fallbackLabel: string | undefined,
  state: MentionMatcherState,
): ResolvedStructuredMentionBadge | null {
  const parsed = parseStructuredMentionId(rawId);
  if (!parsed) return null;

  const existing = state.badgeById.get(parsed.raw);
  if (existing) return existing;

  const resolved = resolveStructuredMentionBadge(parsed.raw, state.context ?? {});
  if (resolved) {
    if (
      fallbackLabel?.trim()
      && resolved.displayName === (
        parsed.kind === 'agent'
          ? parsed.agentId
          : parsed.kind === 'task' || parsed.kind === 'session'
            ? parsed.taskId
            : resolved.displayName
      )
    ) {
      return { ...resolved, displayName: fallbackLabel.trim() };
    }
    return resolved;
  }

  if (fallbackLabel?.trim()) {
    return {
      id: parsed.raw,
      displayName: fallbackLabel.trim(),
      nodeTag: null,
      isAll: parsed.kind === 'all',
      isUser: parsed.kind === 'user',
      isOwner: false,
    };
  }
  return null;
}

function pickBadgeForLabel(
  label: string,
  state: MentionMatcherState,
): ResolvedStructuredMentionBadge | null {
  const queue = state.badgesByLabel.get(label);
  if (!queue || queue.length === 0) return null;

  const nextIdx = state.cursorByLabel.get(label) ?? 0;
  if (nextIdx < queue.length) {
    const candidateAtCursor = queue[nextIdx];
    if (!state.matchedIds.has(candidateAtCursor.id)) {
      state.cursorByLabel.set(label, nextIdx + 1);
      return candidateAtCursor;
    }
  }

  const unmatchedExact = queue.find(
    (candidate) => candidate.displayName.trim() === label && !state.matchedIds.has(candidate.id),
  );
  if (unmatchedExact) {
    return unmatchedExact;
  }

  const firstUnmatched = queue.find((candidate) => !state.matchedIds.has(candidate.id));
  if (firstUnmatched) {
    return firstUnmatched;
  }

  return queue[Math.min(nextIdx, queue.length - 1)];
}

function pickOwnerBadge(state: MentionMatcherState): ResolvedStructuredMentionBadge | null {
  if (state.ownerBadges.length === 0) return null;
  if (state.ownerCursor < state.ownerBadges.length) {
    const candidate = state.ownerBadges[state.ownerCursor];
    if (!state.matchedIds.has(candidate.id)) {
      state.ownerCursor += 1;
      return candidate;
    }
  }
  const firstUnmatched = state.ownerBadges.find((candidate) => !state.matchedIds.has(candidate.id));
  if (firstUnmatched) return firstUnmatched;
  return state.ownerBadges[Math.min(state.ownerCursor, state.ownerBadges.length - 1)];
}

function splitTextWithInlineMentions(
  text: string,
  state: MentionMatcherState,
): TextSegment[] | null {
  if (!text.includes('@')) return null;
  if (state.sortedLabels.length === 0 && state.ownerBadges.length === 0 && !text.includes('@{')) {
    return null;
  }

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

    // Pass 0: Structured inline mention placeholder `@{<structuredId>}` (highest priority).
    if (text[atIndex + 1] === '{') {
      const tokenMatch = STRUCTURED_TOKEN_AT_START_REGEX.exec(text.slice(atIndex + 1));
      if (tokenMatch) {
        const badge = resolveTokenBadge(tokenMatch[1], tokenMatch[2], state);
        if (badge) {
          state.matchedIds.add(badge.id);
          if (atIndex > cursor) {
            segments.push({ kind: 'text', value: text.slice(cursor, atIndex) });
          }
          segments.push({ kind: 'mention', badge });
          matchedAny = true;

          const endIndex = atIndex + 1 + tokenMatch[0].length;
          cursor = endIndex;
          searchFrom = endIndex;
          continue;
        }
      }
    }

    // Pass 1a: Historical coordinator `@星期五 · <suffix>` / `@星期五-<suffix>` when an owner badge is present
    // (evaluated before bare `@星期五` so `@星期五 · high` is consumed completely without leaving ` · high`).
    if (state.ownerBadges.length > 0 && text.startsWith('星期五', atIndex + 1)) {
      const ownerMatch = LEGACY_COORDINATOR_MENTION_AT_START_REGEX.exec(text.slice(atIndex + 1));
      if (ownerMatch) {
        const matchedText = ownerMatch[0];
        const endIndex = atIndex + 1 + matchedText.length;
        // Only take the coordinator regex path if it extends beyond plain `星期五` or if `星期五` has an owner badge.
        if (
          matchedText.length > '星期五'.length
          && isValidTrailingBoundary(text, endIndex, matchedText)
        ) {
          const ownerBadge = pickOwnerBadge(state);
          if (ownerBadge) {
            state.matchedIds.add(ownerBadge.id);
            if (atIndex > cursor) {
              segments.push({ kind: 'text', value: text.slice(cursor, atIndex) });
            }
            segments.push({ kind: 'mention', badge: ownerBadge });
            matchedAny = true;

            cursor = endIndex;
            searchFrom = endIndex;
            continue;
          }
        }
      }
    }

    // Pass 1b: Exact current displayName & known aliases (longest first).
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

    const badge = pickBadgeForLabel(matchedLabel, state);
    if (!badge) {
      searchFrom = atIndex + 1;
      continue;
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
 * Escapes underscores inside `@{<structuredId>}` outside code spans so Markdown emphasis
 * (`_..._`) never splits structured mention placeholders such as `@{agent:local:_friday}`.
 */
export function escapeStructuredMentionTokensForMarkdown(markdown: string): string {
  if (!markdown || !markdown.includes('@{')) return markdown;

  // Split by fenced code blocks and inline code spans so code blocks remain verbatim.
  const codePattern = /((?:^|\n)(?:`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n(?:`{3,}|~{3,})[ \t]*(?=\n|$)|$)|`+[\s\S]*?`+)/g;
  const parts = markdown.split(codePattern);
  for (let i = 0; i < parts.length; i += 2) {
    const chunk = parts[i];
    if (!chunk || !chunk.includes('@{')) continue;
    STRUCTURED_MENTION_TOKEN_REGEX.lastIndex = 0;
    parts[i] = chunk.replace(STRUCTURED_MENTION_TOKEN_REGEX, (fullMatch, rawId: string) => {
      if (!parseStructuredMentionId(rawId) || !fullMatch.includes('_')) {
        return fullMatch;
      }
      return fullMatch.replace(/_/g, '\\_');
    });
  }
  return parts.join('');
}

/**
 * Computes which structured `mentionBadges` render in-place inside `content`
 * (via `@{<structuredId>}` placeholders, exact current displayName, known aliases, or legacy
 * `@星期五 · <suffix>` coordinator mentions) and which unmatched mentions stay in the top strip.
 */
export function buildInlineMentionPlan(
  content: string,
  badges: readonly ResolvedStructuredMentionBadge[],
  context?: ResolveStructuredMentionContext,
): InlineMentionMatchPlan {
  const hasPlaceholder = content.includes('@{');
  if (badges.length === 0 && !hasPlaceholder) {
    return {
      inlineMatchedIds: new Set<string>(),
      fallbackBadges: [],
    };
  }
  if (!content.includes('@')) {
    return {
      inlineMatchedIds: new Set<string>(),
      fallbackBadges: [...badges],
    };
  }

  const scannable = stripNonMentionMarkdownSpans(content);
  const state = createMatcherState(badges, context);
  splitTextWithInlineMentions(scannable, state);

  return {
    inlineMatchedIds: state.matchedIds,
    fallbackBadges: badges.filter((badge) => !state.matchedIds.has(badge.id)),
  };
}

/**
 * Pre-scans `content` against resolved structured `mentionBadges` to identify which
 * structured mentions will render in-place inside the message body and which unmatched
 * mentions should still be displayed in the fallback top strip (e.g. Agent MCP messages).
 */
export function partitionInlineAndFallbackMentions(
  content: string,
  badges: readonly ResolvedStructuredMentionBadge[],
  context?: ResolveStructuredMentionContext,
): {
  inlineMatchedIds: Set<string>;
  fallbackBadges: ResolvedStructuredMentionBadge[];
} {
  return buildInlineMentionPlan(content, badges, context);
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
    ? 'border-[#E6CFA0] bg-[#FFF4D8] text-[var(--gba-gold-text,#975800)] dark:border-[#FFD16A]/35 dark:bg-[#FFD16A]/15'
    : isUserBubble
      ? 'border-[#B7D3F5] bg-white text-[#2055AC] dark:border-primary/30 dark:bg-primary/20 dark:text-primary'
      : 'border-[#C6DCF7] bg-[#DFEDFF] text-[#2055AC] dark:border-primary/25 dark:bg-primary/10 dark:text-primary';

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
 * Rehype plugin that replaces structured placeholders (`@{<id>}`), exact `@displayName` / alias
 * occurrences, and legacy `@星期五 · <suffix>` coordinator handles with live inline highlight pills
 * using the latest authoritative display names, while skipping code blocks, inline code, links,
 * and KaTeX math subtrees.
 */
export function createRehypeInlineMentionsPlugin(
  badges: readonly ResolvedStructuredMentionBadge[],
  isUserBubble: boolean,
  context?: ResolveStructuredMentionContext,
) {
  return function rehypeInlineMentions() {
    return (tree: HastRootNode) => {
      const state = createMatcherState(badges, context);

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
