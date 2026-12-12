import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
} from 'react';
import type { Editor, JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { Placeholder } from '@tiptap/extensions/placeholder';
import { UndoRedo } from '@tiptap/extensions/undo-redo';
import { EditorContent, useEditor } from '@tiptap/react';

import type { ChannelComposerDraft } from '@/modules/group-chat/context/GroupChatContext';
import type { MentionCandidate } from '@/modules/group-chat/GroupChatMentionMenu';
import {
  buildComposerDocFromDraft,
  createEmptyComposerDoc,
  FRIDAY_MENTION_NODE_NAME,
  plainTextToComposerDoc,
  serializeComposerDoc,
  type FridayMentionAttrs,
  type SerializedComposerDoc,
} from '@/modules/group-chat/tiptap/composerDocCodec';
import { FridayMentionNode } from '@/modules/group-chat/tiptap/FridayMentionNode';
import {
  createMentionSuggestionConfig,
  EMPTY_MENTION_SUGGESTION_STATE,
  type MentionSuggestionBridge,
  type MentionSuggestionControllerState,
} from '@/modules/group-chat/tiptap/mentionSuggestion';

export type GroupChatComposerEditorHandle = {
  focus: () => void;
  insertAtTrigger: () => void;
  insertText: (text: string) => void;
  insertMentionAttrs: (attrs: FridayMentionAttrs) => void;
  selectMentionCandidate: (candidate: MentionCandidate) => void;
  highlightMentionIndex: (index: number) => void;
  closeMentionMenu: () => void;
  syncFromDraft: (draft: ChannelComposerDraft) => void;
  clear: () => void;
  getDoc: () => JSONContent;
  getSerialized: () => SerializedComposerDoc;
  getEditor: () => Editor | null;
};

const tiptapEditorsByDom = new WeakMap<HTMLElement, Editor>();

/** Looks up the active Tiptap `Editor` mounted on a given ProseMirror root element (used by tests/tools). */
export function getTiptapEditorForElement(element: Element | null | undefined): Editor | null {
  if (!element || !(element instanceof HTMLElement)) return null;
  const direct = tiptapEditorsByDom.get(element);
  if (direct && !direct.isDestroyed) return direct;
  const nested = element.querySelector<HTMLElement>('[data-testid="group-chat-tiptap-editor"]');
  if (nested) {
    const found = tiptapEditorsByDom.get(nested);
    if (found && !found.isDestroyed) return found;
  }
  return null;
}

type GroupChatTiptapEditorProps = {
  channelId: string;
  draft: ChannelComposerDraft;
  /** Bumped externally when draft is restored (channel switch, send failure rollback, or clear). */
  syncVersion: number;
  placeholder: string;
  /** Disables editing, paste/drop, mention insertion, and Enter submission (e.g. archived read-only project group). */
  disabled?: boolean;
  mentionCandidates: MentionCandidate[];
  extractImageFiles: (transfer: DataTransfer | null | undefined) => File[];
  onDocChange: (doc: JSONContent, serialized: SerializedComposerDoc) => void;
  onSuggestionStateChange: (state: MentionSuggestionControllerState) => void;
  onPasteImages: (files: File[]) => void;
  onDropImages: (files: File[]) => void;
  onSend: () => void;
};

function resolveDraftDoc(draft: ChannelComposerDraft): JSONContent {
  if (draft.doc && draft.doc.type === 'doc') {
    return draft.doc;
  }
  return buildComposerDocFromDraft(draft.text, draft.mentions);
}

/**
 * Tiptap v3 rich inline-mention composer editor:
 * - Minimal schema (Document, Paragraph, Text, HardBreak, UndoRedo, Placeholder, FridayMentionNode)
 * - Atomic inline mention pills with single-Backspace removal & CJK IME protection
 * - Enter sends, Shift+Enter inserts newline, plain-text paste strips external HTML formatting,
 *   while preserving internal Friday mention pills on copy/paste and intercepting image paste/drop.
 */
export const GroupChatTiptapEditor = forwardRef<
  GroupChatComposerEditorHandle,
  GroupChatTiptapEditorProps
>(function GroupChatTiptapEditor(
  {
    channelId,
    draft,
    syncVersion,
    placeholder,
    disabled = false,
    mentionCandidates,
    extractImageFiles,
    onDocChange,
    onSuggestionStateChange,
    onPasteImages,
    onDropImages,
    onSend,
  },
  ref,
) {
  const candidatesRef = useRef<MentionCandidate[]>(mentionCandidates);
  const placeholderRef = useRef<string>(placeholder);
  const disabledRef = useRef<boolean>(disabled);
  const extractImageFilesRef = useRef(extractImageFiles);
  const onDocChangeRef = useRef(onDocChange);
  const onSuggestionStateChangeRef = useRef(onSuggestionStateChange);
  const onPasteImagesRef = useRef(onPasteImages);
  const onDropImagesRef = useRef(onDropImages);
  const onSendRef = useRef(onSend);
  const isComposingRef = useRef<boolean>(false);
  const suppressUpdateRef = useRef<boolean>(false);
  const lastSyncKeyRef = useRef<string>(`${channelId}:${syncVersion}`);

  const suggestionBridgeRef = useRef<MentionSuggestionBridge>({
    selectCandidate: () => undefined,
    setHighlightedIndex: () => undefined,
    close: () => undefined,
    isOpen: () => false,
  });

  useEffect(() => {
    candidatesRef.current = mentionCandidates;
  }, [mentionCandidates]);

  useEffect(() => {
    extractImageFilesRef.current = extractImageFiles;
  }, [extractImageFiles]);

  useEffect(() => {
    onDocChangeRef.current = onDocChange;
  }, [onDocChange]);

  useEffect(() => {
    onSuggestionStateChangeRef.current = onSuggestionStateChange;
  }, [onSuggestionStateChange]);

  useEffect(() => {
    onPasteImagesRef.current = onPasteImages;
  }, [onPasteImages]);

  useEffect(() => {
    onDropImagesRef.current = onDropImages;
  }, [onDropImages]);

  useEffect(() => {
    onSendRef.current = onSend;
  }, [onSend]);

  const extensions = useMemo(
    () => [
      Document,
      Paragraph,
      Text,
      HardBreak.configure({
        keepMarks: false,
      }),
      UndoRedo,
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
        emptyEditorClass: 'is-editor-empty',
      }),
      FridayMentionNode.configure({
        suggestion: createMentionSuggestionConfig({
          candidatesRef,
          isComposingRef,
          onStateChange: (next) => {
            onSuggestionStateChangeRef.current(next);
          },
          bridgeRef: suggestionBridgeRef,
        }),
      }),
    ],
    [],
  );

  const initialDocRef = useRef<JSONContent>(resolveDraftDoc(draft));

  const editor = useEditor({
    extensions,
    content: initialDocRef.current,
    editable: !disabled,
    immediatelyRender: true,
    editorProps: {
      attributes: {
        'aria-label': '发送工作群消息',
        role: 'textbox',
        'aria-multiline': 'true',
        'aria-disabled': disabled ? 'true' : 'false',
        'data-testid': 'group-chat-tiptap-editor',
        class:
          'friday-tiptap-editor max-h-[220px] min-h-[88px] w-full overflow-y-auto bg-transparent px-4 pb-2 pt-4 text-sm leading-relaxed text-foreground focus:outline-none',
      },
      handleDOMEvents: {
        compositionstart: () => {
          isComposingRef.current = true;
          return false;
        },
        compositionend: () => {
          isComposingRef.current = false;
          return false;
        },
        keydown: (view, event) => {
          if (disabledRef.current) {
            return false;
          }
          // Protect CJK IME composition from premature submission or candidate selection.
          if (isComposingRef.current || event.isComposing || event.keyCode === 229) {
            return false;
          }

          // Let the Mention Suggestion plugin handle navigation / selection / dismissal while menu is open.
          if (
            suggestionBridgeRef.current.isOpen()
            && (
              event.key === 'ArrowDown'
              || event.key === 'ArrowUp'
              || event.key === 'Enter'
              || event.key === 'Tab'
              || event.key === 'Escape'
            )
          ) {
            return false;
          }

          // Handle Enter / Shift+Enter in `handleDOMEvents.keydown` so fast CJK typists who press Enter
          // immediately after `compositionend` are never swallowed by ProseMirror's 50ms post-IME window.
          if (event.key === 'Enter') {
            if (event.shiftKey) {
              event.preventDefault();
              const hardBreakType = view.state.schema.nodes.hardBreak;
              if (hardBreakType) {
                view.dispatch(view.state.tr.replaceSelectionWith(hardBreakType.create()).scrollIntoView());
              }
              return true;
            }
            if (!event.ctrlKey && !event.metaKey && !event.altKey) {
              event.preventDefault();
              onSendRef.current();
              return true;
            }
          }

          return false;
        },
        paste: (view, event) => {
          if (disabledRef.current) {
            event.preventDefault();
            return true;
          }
          const clipboard = event.clipboardData;
          const files = extractImageFilesRef.current(clipboard);
          if (files.length > 0) {
            event.preventDefault();
            onPasteImagesRef.current(files);
            return true;
          }

          if (!clipboard || typeof clipboard.getData !== 'function') {
            return true;
          }

          // Preserve internal FRIDAY mention pills when copy/pasting within the composer.
          const html = clipboard.getData('text/html') ?? '';
          if (html.includes(`data-type="${FRIDAY_MENTION_NODE_NAME}"`)) {
            return false;
          }

          // Strip arbitrary web HTML styling on external paste so only clean plain text enters the composer.
          const plain = clipboard.getData('text/plain');
          if (typeof plain === 'string' && plain.length > 0) {
            event.preventDefault();
            const normalized = plain.replace(/\r\n/g, '\n');
            const lines = normalized.split('\n');
            if (lines.length === 1) {
              view.dispatch(view.state.tr.insertText(normalized).scrollIntoView());
              return true;
            }
            const hardBreakType = view.state.schema.nodes.hardBreak;
            let currentTr = view.state.tr.deleteSelection();
            for (let i = 0; i < lines.length; i += 1) {
              if (lines[i]) {
                currentTr = currentTr.insertText(lines[i]);
              }
              if (i < lines.length - 1 && hardBreakType) {
                currentTr = currentTr.replaceSelectionWith(hardBreakType.create());
              }
            }
            view.dispatch(currentTr.scrollIntoView());
            return true;
          }

          return false;
        },
      },
      handleDrop: (_view, event) => {
        if (disabledRef.current) {
          event.preventDefault();
          return true;
        }
        const files = extractImageFilesRef.current(event.dataTransfer);
        if (files.length > 0) {
          event.preventDefault();
          onDropImagesRef.current(files);
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: currentEditor }) => {
      if (suppressUpdateRef.current) return;
      const doc = currentEditor.getJSON();
      onDocChangeRef.current(doc, serializeComposerDoc(doc));
    },
  });

  // Register ProseMirror DOM root in WeakMap for clean inspection/testing without DOM pollution.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return undefined;
    const dom = editor.view?.dom;
    if (!dom) return undefined;
    tiptapEditorsByDom.set(dom, editor);
    return () => {
      tiptapEditorsByDom.delete(dom);
    };
  }, [editor]);

  // Sync disabled/read-only state onto ProseMirror editable flag and aria-disabled attribute.
  useEffect(() => {
    disabledRef.current = disabled;
    if (!editor || editor.isDestroyed) return;
    if (disabled) {
      suggestionBridgeRef.current.close();
      onSuggestionStateChangeRef.current(EMPTY_MENTION_SUGGESTION_STATE);
    }
    editor.setEditable(!disabled, false);
    editor.view?.dom?.setAttribute('aria-disabled', disabled ? 'true' : 'false');
  }, [disabled, editor]);

  // Update dynamic placeholder without recreating the editor instance.
  useEffect(() => {
    placeholderRef.current = placeholder;
    if (!editor || editor.isDestroyed) return;
    // Dispatch a no-op metadata transaction so Placeholder decorations re-evaluate the latest string.
    editor.view.dispatch(editor.state.tr.setMeta('placeholderUpdate', true));
  }, [editor, placeholder]);

  // Synchronize editor document when switching channels or applying an external draft reset/rollback.
  useEffect(() => {
    const nextSyncKey = `${channelId}:${syncVersion}`;
    if (!editor || editor.isDestroyed) return;
    if (lastSyncKeyRef.current === nextSyncKey) return;
    lastSyncKeyRef.current = nextSyncKey;

    suggestionBridgeRef.current.close();
    const targetDoc = resolveDraftDoc(draft);
    suppressUpdateRef.current = true;
    try {
      editor.commands.setContent(targetDoc, { emitUpdate: false });
    } finally {
      suppressUpdateRef.current = false;
    }
    onSuggestionStateChangeRef.current(EMPTY_MENTION_SUGGESTION_STATE);
  }, [channelId, draft, editor, syncVersion]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => {
        if (!editor || editor.isDestroyed) return;
        editor.commands.focus('end');
      },
      insertAtTrigger: () => {
        if (disabledRef.current || !editor || editor.isDestroyed) return;
        const { from } = editor.state.selection;
        const textBefore = editor.state.doc.textBetween(Math.max(0, from - 1), from, '\n', '\0');
        const needsLeadingSpace =
          Boolean(textBefore)
          && !/[\s(（[【,，。:：;；\0]/.test(textBefore);
        const prefix = needsLeadingSpace ? ' @' : '@';
        editor.chain().focus().insertContent(prefix).run();
      },
      insertText: (rawText: string) => {
        if (disabledRef.current || !editor || editor.isDestroyed) return;
        const trimmed = rawText.trim();
        if (!trimmed) return;
        const { from } = editor.state.selection;
        const textBefore = editor.state.doc.textBetween(Math.max(0, from - 1), from, '\n', '\0');
        const needsLeadingSpace = Boolean(textBefore) && !/[\s\0]/.test(textBefore);
        const content = `${needsLeadingSpace ? ' ' : ''}${trimmed} `;
        editor.chain().focus().insertContent({ type: 'text', text: content }).run();
      },
      insertMentionAttrs: (attrs: FridayMentionAttrs) => {
        if (disabledRef.current || !editor || editor.isDestroyed) return;
        suggestionBridgeRef.current.close();
        const { from } = editor.state.selection;
        const textBefore = editor.state.doc.textBetween(Math.max(0, from - 1), from, '\n', '\0');
        const needsLeadingSpace = Boolean(textBefore) && !/[\s\0]/.test(textBefore);
        const nodes: JSONContent[] = [];
        if (needsLeadingSpace) {
          nodes.push({ type: 'text', text: ' ' });
        }
        nodes.push(
          { type: FRIDAY_MENTION_NODE_NAME, attrs },
          { type: 'text', text: ' ' },
        );
        editor.chain().focus().insertContent(nodes).run();
      },
      selectMentionCandidate: (candidate) => {
        suggestionBridgeRef.current.selectCandidate(candidate);
      },
      highlightMentionIndex: (index) => {
        suggestionBridgeRef.current.setHighlightedIndex(index);
      },
      closeMentionMenu: () => {
        suggestionBridgeRef.current.close();
      },
      syncFromDraft: (nextDraft) => {
        if (!editor || editor.isDestroyed) return;
        const targetDoc = resolveDraftDoc(nextDraft);
        suppressUpdateRef.current = true;
        try {
          editor.commands.setContent(targetDoc, { emitUpdate: false });
        } finally {
          suppressUpdateRef.current = false;
        }
      },
      clear: () => {
        if (!editor || editor.isDestroyed) return;
        suggestionBridgeRef.current.close();
        suppressUpdateRef.current = true;
        try {
          editor.commands.setContent(createEmptyComposerDoc(), { emitUpdate: false });
        } finally {
          suppressUpdateRef.current = false;
        }
      },
      getDoc: () => {
        if (!editor || editor.isDestroyed) return plainTextToComposerDoc('');
        return editor.getJSON();
      },
      getSerialized: () => {
        if (!editor || editor.isDestroyed) {
          return { content: '', mentions: [], mentionIds: [], hasContent: false };
        }
        return serializeComposerDoc(editor.getJSON());
      },
      getEditor: () => (editor && !editor.isDestroyed ? editor : null),
    }),
    [editor],
  );

  return <EditorContent editor={editor} />;
});
