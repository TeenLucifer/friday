import type { MutableRefObject } from 'react';
import type { MentionNodeAttrs } from '@tiptap/extension-mention';
import { PluginKey } from '@tiptap/pm/state';
import {
  exitSuggestion,
  type SuggestionKeyDownProps,
  type SuggestionMatch,
  type SuggestionOptions,
  type SuggestionProps,
  type Trigger,
} from '@tiptap/suggestion';

import {
  filterMentionCandidates,
  findActiveMentionQuery,
  type MentionCandidate,
} from '@/modules/group-chat/GroupChatMentionMenu';
import {
  candidateToMentionAttrs,
  FRIDAY_MENTION_NODE_NAME,
  type FridayMentionAttrs,
} from '@/modules/group-chat/tiptap/composerDocCodec';

export const FRIDAY_MENTION_PLUGIN_KEY = new PluginKey('fridayMentionSuggestion');

export type MentionSuggestionControllerState = {
  open: boolean;
  query: string;
  candidates: MentionCandidate[];
  highlightedIndex: number;
};

export const EMPTY_MENTION_SUGGESTION_STATE: MentionSuggestionControllerState = {
  open: false,
  query: '',
  candidates: [],
  highlightedIndex: 0,
};

export type MentionSuggestionBridge = {
  selectCandidate: (candidate: MentionCandidate) => void;
  setHighlightedIndex: (index: number) => void;
  close: () => void;
  isOpen: () => boolean;
};

/**
 * Custom match finder delegating to `findActiveMentionQuery` so `@` triggers after start-of-line,
 * whitespace, or CJK/ASCII punctuation, allows single spaces inside multi-word names (`@Win 工程 4 号`),
 * and rejects email addresses (`foo@bar.com`) or leading spaces (`@ `).
 */
export function findFridayMentionMatch(config: Trigger): SuggestionMatch {
  const nodeBefore = config.$position.nodeBefore;
  if (!nodeBefore || !nodeBefore.isText || !nodeBefore.text) return null;
  const text = nodeBefore.text;
  const matched = findActiveMentionQuery(text, text.length);
  if (!matched) return null;
  const textFrom = config.$position.pos - text.length;
  const from = textFrom + matched.start;
  const to = textFrom + matched.end;
  if (from >= config.$position.pos || to < config.$position.pos) return null;
  return {
    range: { from, to },
    query: matched.query,
    text: text.slice(matched.start, matched.end),
  };
}

export function createMentionSuggestionConfig(options: {
  candidatesRef: MutableRefObject<MentionCandidate[]>;
  isComposingRef: MutableRefObject<boolean>;
  onStateChange: (state: MentionSuggestionControllerState) => void;
  bridgeRef: MutableRefObject<MentionSuggestionBridge>;
}): Omit<SuggestionOptions<MentionCandidate, MentionNodeAttrs>, 'editor'> {
  const { candidatesRef, isComposingRef, onStateChange, bridgeRef } = options;

  let activeProps: SuggestionProps<MentionCandidate, MentionNodeAttrs> | null = null;
  let currentState: MentionSuggestionControllerState = EMPTY_MENTION_SUGGESTION_STATE;

  const publish = (next: MentionSuggestionControllerState) => {
    currentState = next;
    onStateChange(next);
  };

  const computeCandidates = (query: string): MentionCandidate[] =>
    filterMentionCandidates(candidatesRef.current, query);

  const findNextSelectableIndex = (
    list: readonly MentionCandidate[],
    startIndex: number,
    direction: 1 | -1,
  ): number => {
    if (list.length === 0) return 0;
    for (let step = 0; step < list.length; step += 1) {
      const idx = (startIndex + direction * step + list.length * 2) % list.length;
      if (!list[idx]?.disabled) {
        return idx;
      }
    }
    return Math.max(0, Math.min(startIndex, list.length - 1));
  };

  const selectCandidate = (candidate: MentionCandidate) => {
    if (candidate.disabled) return;
    const props = activeProps;
    if (!props) return;
    const attrs: FridayMentionAttrs = candidateToMentionAttrs(candidate);
    props.command(attrs as unknown as MentionNodeAttrs);
  };

  const setHighlightedIndex = (index: number) => {
    if (!currentState.open || currentState.candidates.length === 0) return;
    const clamped = Math.max(0, Math.min(index, currentState.candidates.length - 1));
    if (currentState.candidates[clamped]?.disabled) return;
    if (clamped === currentState.highlightedIndex) return;
    publish({ ...currentState, highlightedIndex: clamped });
  };

  const close = () => {
    const props = activeProps;
    if (props) {
      try {
        exitSuggestion(props.editor.view, FRIDAY_MENTION_PLUGIN_KEY);
      } catch {
        // Ignore if view is already torn down.
      }
    }
    activeProps = null;
    if (currentState.open) {
      publish(EMPTY_MENTION_SUGGESTION_STATE);
    }
  };

  bridgeRef.current = {
    selectCandidate,
    setHighlightedIndex,
    close,
    isOpen: () => currentState.open && currentState.candidates.length > 0,
  };

  return {
    char: '@',
    pluginKey: FRIDAY_MENTION_PLUGIN_KEY,
    allowSpaces: true,
    findSuggestionMatch: findFridayMentionMatch,
    command: ({ editor, range, props }) => {
      const nodeAfter = editor.view.state.selection.$to.nodeAfter;
      const overrideSpace = nodeAfter?.text?.startsWith(' ');
      const targetRange = overrideSpace ? { from: range.from, to: range.to + 1 } : range;
      editor
        .chain()
        .focus()
        .insertContentAt(targetRange, [
          {
            type: FRIDAY_MENTION_NODE_NAME,
            attrs: {
              ...props,
              mentionSuggestionChar: '@',
            },
          },
          {
            type: 'text',
            text: ' ',
          },
        ])
        .run();
      try {
        const selection = editor.view.dom.ownerDocument.defaultView?.getSelection();
        if (selection && selection.rangeCount > 0) {
          selection.collapseToEnd();
        }
      } catch {
        // Ignore selection collapse errors when DOM selection is detached (e.g. headless / jsdom).
      }
    },
    allow: ({ state, range }) => {
      if (isComposingRef.current) return false;
      const $from = state.doc.resolve(range.from);
      const mentionType = state.schema.nodes[FRIDAY_MENTION_NODE_NAME];
      return Boolean(mentionType && $from.parent.type.contentMatch.matchType(mentionType));
    },
    items: ({ query }) => computeCandidates(query),
    render: () => ({
      onStart: (props) => {
        activeProps = props;
        const candidates = computeCandidates(props.query);
        publish({
          open: candidates.length > 0,
          query: props.query,
          candidates,
          highlightedIndex: findNextSelectableIndex(candidates, 0, 1),
        });
      },
      onUpdate: (props) => {
        activeProps = props;
        const candidates = computeCandidates(props.query);
        const clamped =
          candidates.length > 0
            ? Math.min(currentState.highlightedIndex, candidates.length - 1)
            : 0;
        const safeIndex =
          candidates[clamped]?.disabled
            ? findNextSelectableIndex(candidates, clamped, 1)
            : clamped;
        publish({
          open: candidates.length > 0,
          query: props.query,
          candidates,
          highlightedIndex: safeIndex,
        });
      },
      onKeyDown: ({ event }: SuggestionKeyDownProps) => {
        // Protect CJK IME composition from premature candidate selection or dismissal.
        if (isComposingRef.current || event.isComposing || event.keyCode === 229) {
          return false;
        }
        if (!currentState.open || currentState.candidates.length === 0) {
          return false;
        }

        if (event.key === 'ArrowDown') {
          event.preventDefault();
          const nextIndex = findNextSelectableIndex(
            currentState.candidates,
            currentState.highlightedIndex + 1,
            1,
          );
          publish({ ...currentState, highlightedIndex: nextIndex });
          return true;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          const nextIndex = findNextSelectableIndex(
            currentState.candidates,
            currentState.highlightedIndex - 1,
            -1,
          );
          publish({ ...currentState, highlightedIndex: nextIndex });
          return true;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          const highlighted = currentState.candidates[currentState.highlightedIndex];
          const chosen = highlighted && !highlighted.disabled
            ? highlighted
            : currentState.candidates.find((item) => !item.disabled);
          if (chosen) {
            selectCandidate(chosen);
          }
          return true;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
          return true;
        }
        return false;
      },
      onExit: () => {
        activeProps = null;
        if (currentState.open || currentState.candidates.length > 0) {
          publish(EMPTY_MENTION_SUGGESTION_STATE);
        }
      },
    }),
  };
}
