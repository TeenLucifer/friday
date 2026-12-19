import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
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
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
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
import {
  clearComposerDraftSelection,
  computeComposerDocFingerprint,
  getComposerDraftSelection,
  saveComposerDraftSelection,
} from '@/modules/group-chat/tiptap/composerDraftSelectionStore';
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

export const FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT = 'friday:chat-restore-composer-focus';

export type ComposerFocusSnapshot = {
  editorEl: HTMLElement;
  channelId: string;
  anchor: number;
  head: number;
  hasContent?: boolean;
};

export type CaptureComposerFocusOptions = {
  /** Allow falling back to a recent (<= 600ms) blur snapshot caused by trigger `mousedown`. Default `true`. */
  allowRecentBlur?: boolean;
  /** Require non-empty composer content (text or mention pills). Default `false`. */
  requireContent?: boolean;
};

type BlurredComposerSnapshot = ComposerFocusSnapshot & {
  hasContent: boolean;
  blurredAt: number;
};

const COMPOSER_BLUR_HANDOFF_WINDOW_MS = 600;
const tiptapEditorsByDom = new WeakMap<HTMLElement, Editor>();
const tiptapChannelIdByDom = new WeakMap<HTMLElement, string>();
let lastBlurredComposerSnapshot: BlurredComposerSnapshot | null = null;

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

function readLiveSelectionPositions(
  editor: Editor,
  editorEl: HTMLElement,
): { anchor: number; head: number } {
  const view = editor.view;
  const doc = editor.state.doc;
  const maxPos = doc.content.size;
  const domSel = editorEl.ownerDocument.defaultView?.getSelection();
  if (
    view
    && !view.isDestroyed
    && domSel
    && domSel.rangeCount > 0
    && domSel.anchorNode
    && domSel.focusNode
    && editorEl.contains(domSel.anchorNode)
    && editorEl.contains(domSel.focusNode)
  ) {
    try {
      const domAnchor = view.posAtDOM(domSel.anchorNode, domSel.anchorOffset);
      const domHead = view.posAtDOM(domSel.focusNode, domSel.focusOffset);
      if (Number.isFinite(domAnchor) && Number.isFinite(domHead)) {
        return {
          anchor: Math.max(0, Math.min(domAnchor, maxPos)),
          head: Math.max(0, Math.min(domHead, maxPos)),
        };
      }
    } catch {
      // Fall back to ProseMirror state selection when DOM node is mid-transition.
    }
  }
  return {
    anchor: Math.max(0, Math.min(editor.state.selection.anchor, maxPos)),
    head: Math.max(0, Math.min(editor.state.selection.head, maxPos)),
  };
}

/**
 * Captures the currently focused chat composer element and its exact ProseMirror/DOM caret position
 * right before opening a transient overlay (such as `ChatAgentQuickCard`).
 * Falls back to a very recent `blur` snapshot (<= 600ms) when a trigger's `mousedown` blurred the
 * composer right before `click` fired.
 */
export function captureComposerFocusSnapshot(
  expectedChannelId?: string | null,
  options?: CaptureComposerFocusOptions,
): ComposerFocusSnapshot | null {
  if (typeof document === 'undefined') return null;
  const allowRecentBlur = options?.allowRecentBlur ?? true;
  const requireContent = options?.requireContent ?? false;
  const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const activeEditorEl =
    activeEl?.closest<HTMLElement>('[data-testid="group-chat-tiptap-editor"], .friday-tiptap-editor')
    ?? null;
  if (activeEditorEl && activeEditorEl.isConnected) {
    const editor = getTiptapEditorForElement(activeEditorEl);
    if (editor && !editor.isDestroyed && editor.isEditable) {
      const editorChannelId = tiptapChannelIdByDom.get(activeEditorEl) ?? expectedChannelId ?? '';
      if (!expectedChannelId || !editorChannelId || editorChannelId === expectedChannelId) {
        const hasContent = serializeComposerDoc(editor.getJSON()).hasContent;
        if (requireContent && !hasContent) {
          return null;
        }
        const { anchor, head } = readLiveSelectionPositions(editor, activeEditorEl);
        return {
          editorEl: activeEditorEl,
          channelId: editorChannelId,
          anchor,
          head,
          hasContent,
        };
      }
    }
  }

  if (
    allowRecentBlur
    && lastBlurredComposerSnapshot
    && lastBlurredComposerSnapshot.editorEl.isConnected
    && Date.now() - lastBlurredComposerSnapshot.blurredAt <= COMPOSER_BLUR_HANDOFF_WINDOW_MS
    && (!expectedChannelId
      || !lastBlurredComposerSnapshot.channelId
      || lastBlurredComposerSnapshot.channelId === expectedChannelId)
  ) {
    const editor = getTiptapEditorForElement(lastBlurredComposerSnapshot.editorEl);
    if (editor && !editor.isDestroyed && editor.isEditable) {
      const hasContent =
        lastBlurredComposerSnapshot.hasContent && serializeComposerDoc(editor.getJSON()).hasContent;
      if (requireContent && !hasContent) {
        return null;
      }
      return {
        editorEl: lastBlurredComposerSnapshot.editorEl,
        channelId: lastBlurredComposerSnapshot.channelId,
        anchor: lastBlurredComposerSnapshot.anchor,
        head: lastBlurredComposerSnapshot.head,
        hasContent,
      };
    }
  }

  return null;
}

/**
 * Restores focus AND exact ProseMirror + browser DOM selection back into the chat composer without
 * scrolling, so typing immediately after dismissing a transient popover inserts at the original caret.
 */
export function restoreComposerFocusSnapshot(
  snapshot: ComposerFocusSnapshot | null | undefined,
): boolean {
  if (!snapshot || !snapshot.editorEl.isConnected) return false;
  const editor = getTiptapEditorForElement(snapshot.editorEl);
  if (!editor || editor.isDestroyed || !editor.isEditable || !editor.view) {
    snapshot.editorEl.focus({ preventScroll: true });
    return true;
  }
  const currentChannelId = tiptapChannelIdByDom.get(snapshot.editorEl);
  if (snapshot.channelId && currentChannelId && currentChannelId !== snapshot.channelId) {
    return false;
  }

  const view = editor.view;
  const doc = view.state.doc;
  const prevScrollTop = view.dom.scrollTop;
  const maxPos = doc.content.size;
  const anchor = Math.max(0, Math.min(snapshot.anchor, maxPos));
  const head = Math.max(0, Math.min(snapshot.head, maxPos));

  try {
    const nextSelection = TextSelection.create(doc, anchor, head);
    if (!view.state.selection.eq(nextSelection)) {
      view.dispatch(view.state.tr.setSelection(nextSelection).setMeta('addToHistory', false));
    }
  } catch {
    const fallbackSel = Selection.near(doc.resolve(head));
    if (!view.state.selection.eq(fallbackSel)) {
      view.dispatch(view.state.tr.setSelection(fallbackSel).setMeta('addToHistory', false));
    }
  }

  view.dom.focus({ preventScroll: true });
  syncDomSelectionIfOutOfSync(view, { allowNonEmpty: true });
  if (view.dom.scrollTop !== prevScrollTop) {
    view.dom.scrollTop = prevScrollTop;
  }
  return true;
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

function resolveRestoredSelection(doc: ProseMirrorNode, channelId: string): Selection {
  const docJson = doc.toJSON() as JSONContent;
  if (!serializeComposerDoc(docJson).hasContent) {
    clearComposerDraftSelection(channelId);
    return Selection.atStart(doc);
  }
  const fingerprint = computeComposerDocFingerprint(docJson);
  const saved = getComposerDraftSelection(channelId, fingerprint);
  if (saved) {
    const maxPos = doc.content.size;
    const anchor = Math.max(0, Math.min(saved.anchor, maxPos));
    const head = Math.max(0, Math.min(saved.head, maxPos));
    try {
      return TextSelection.create(doc, anchor, head);
    } catch {
      return Selection.near(doc.resolve(head));
    }
  }
  return Selection.atEnd(doc);
}

/**
 * Clears a stale browser DOM Selection left inside `.ProseMirror` when the editor's content
 * is swapped while unfocused (e.g. clicking a channel button after selecting a range in another
 * channel with an identical draft). Never touches selections outside the editor, and never runs
 * while focused or during IME composition.
 */
function clearStaleUnfocusedEditorDomSelection(view: EditorView): void {
  if (view.isDestroyed || view.composing || view.hasFocus()) return;
  const domSel = view.dom.ownerDocument.defaultView?.getSelection();
  if (!domSel || domSel.rangeCount === 0) return;
  if (
    domSel.anchorNode
    && domSel.focusNode
    && view.dom.contains(domSel.anchorNode)
    && view.dom.contains(domSel.focusNode)
  ) {
    try {
      domSel.removeAllRanges();
    } catch {
      // Ignore detached DOM / jsdom environments where removeAllRanges is unavailable.
    }
  }
}

/**
 * Synchronizes the browser DOM Selection to ProseMirror's current `view.state.selection`
 * when the editor has focus, guarding against prosemirror-view edge cases where:
 * - clicking back into an unfocused editor at the exact same offset as `prev.selection`
 *   skips `domSel.sync()` while a stale DOM selection (empty, outside the editor, or a
 *   non-collapsed range left over from another channel) remains active;
 * - keyboard/programmatic focus lands while `domSel.synced` is stale.
 */
function syncDomSelectionIfOutOfSync(
  view: EditorView,
  options?: { allowNonEmpty?: boolean },
): void {
  if (view.isDestroyed || view.composing || !view.hasFocus()) return;
  const doc = view.dom.ownerDocument;
  const domSel = doc.defaultView?.getSelection();
  if (!domSel) return;

  const { anchor, head, empty } = view.state.selection;
  if (!empty && !options?.allowNonEmpty) {
    return;
  }

  const selectionInsideEditor =
    domSel.rangeCount > 0
    && Boolean(domSel.anchorNode)
    && Boolean(domSel.focusNode)
    && view.dom.contains(domSel.anchorNode)
    && view.dom.contains(domSel.focusNode);

  if (selectionInsideEditor) {
    try {
      const domAnchorPos = view.posAtDOM(domSel.anchorNode!, domSel.anchorOffset);
      const domHeadPos = view.posAtDOM(domSel.focusNode!, domSel.focusOffset);
      if (domSel.isCollapsed === empty && domAnchorPos === anchor && domHeadPos === head) {
        return;
      }
    } catch {
      // Fall through and re-sync DOM selection to ProseMirror state.
    }
  }

  try {
    const anchorDom = view.domAtPos(anchor, anchor > 0 ? -1 : 1);
    const headDom = head === anchor ? anchorDom : view.domAtPos(head, head > 0 ? -1 : 1);
    if (typeof domSel.setBaseAndExtent === 'function') {
      domSel.setBaseAndExtent(anchorDom.node, anchorDom.offset, headDom.node, headDom.offset);
    } else {
      const range = doc.createRange();
      if (anchor <= head) {
        range.setStart(anchorDom.node, anchorDom.offset);
        range.setEnd(headDom.node, headDom.offset);
      } else {
        range.setStart(headDom.node, headDom.offset);
        range.setEnd(anchorDom.node, anchorDom.offset);
      }
      domSel.removeAllRanges();
      domSel.addRange(range);
    }
  } catch {
    // Ignore detached DOM / jsdom environments where range/domAtPos is unavailable.
  }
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
  const pointerDownFocusRef = useRef<boolean>(false);
  const suppressUpdateRef = useRef<boolean>(false);
  const currentChannelIdRef = useRef<string>(channelId);
  const initialSelectionRestoredRef = useRef<boolean>(false);
  const lastSyncKeyRef = useRef<string>(`${channelId}:${syncVersion}`);
  const editorInstanceRef = useRef<Editor | null>(null);

  const captureChannelSelection = (targetChannelId: string, targetEditor: Editor | null) => {
    if (!targetEditor || targetEditor.isDestroyed || suppressUpdateRef.current || isComposingRef.current) {
      return;
    }
    const docJson = targetEditor.state.doc.toJSON() as JSONContent;
    if (!serializeComposerDoc(docJson).hasContent) {
      clearComposerDraftSelection(targetChannelId);
      return;
    }
    const fingerprint = computeComposerDocFingerprint(docJson);
    const { anchor, head } = targetEditor.state.selection;
    saveComposerDraftSelection(targetChannelId, {
      docFingerprint: fingerprint,
      anchor,
      head,
    });
  };

  const applyRestoredSelectionToEditor = (targetEditor: Editor, targetChannelId: string) => {
    if (targetEditor.isDestroyed || !targetEditor.view) return;
    const restored = resolveRestoredSelection(targetEditor.state.doc, targetChannelId);
    if (!targetEditor.state.selection.eq(restored)) {
      targetEditor.view.dispatch(
        targetEditor.state.tr.setSelection(restored).setMeta('addToHistory', false),
      );
    }
  };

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
          queueMicrotask(() => {
            if (!isComposingRef.current) {
              captureChannelSelection(currentChannelIdRef.current, editorInstanceRef.current);
            }
          });
          return false;
        },
        mousedown: (view, event) => {
          // When clicking back into an unfocused editor, ensure the browser DOM selection
          // actually moves to ProseMirror's clicked position even when the clicked offset
          // equals the previously stored state.selection (e.g. clicking the end of the last char,
          // trailing blank space, or right after a trailing @mention pill).
          if (!view.hasFocus()) {
            pointerDownFocusRef.current = true;
            const shouldSyncCollapsedClick =
              !disabledRef.current && !isComposingRef.current && event.button === 0;
            queueMicrotask(() => {
              pointerDownFocusRef.current = false;
              if (shouldSyncCollapsedClick && !isComposingRef.current) {
                syncDomSelectionIfOutOfSync(view);
              }
            });
          }
          return false;
        },
        focus: (view) => {
          if (disabledRef.current || isComposingRef.current || pointerDownFocusRef.current) {
            return false;
          }
          queueMicrotask(() => {
            if (!isComposingRef.current && !pointerDownFocusRef.current) {
              syncDomSelectionIfOutOfSync(view, { allowNonEmpty: true });
            }
          });
          return false;
        },
        blur: (view) => {
          const wasComposing = isComposingRef.current || view.composing;
          isComposingRef.current = false;
          if (!wasComposing) {
            const currentEditor = editorInstanceRef.current;
            captureChannelSelection(currentChannelIdRef.current, currentEditor);
            if (currentEditor && !currentEditor.isDestroyed && currentEditor.isEditable && view.dom) {
              const { anchor, head } = readLiveSelectionPositions(currentEditor, view.dom);
              const hasContent = serializeComposerDoc(currentEditor.getJSON()).hasContent;
              lastBlurredComposerSnapshot = {
                editorEl: view.dom,
                channelId: currentChannelIdRef.current,
                anchor,
                head,
                hasContent,
                blurredAt: Date.now(),
              };
            }
          }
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
      const serialized = serializeComposerDoc(doc);
      if (!isComposingRef.current) {
        if (serialized.hasContent) {
          saveComposerDraftSelection(currentChannelIdRef.current, {
            docFingerprint: computeComposerDocFingerprint(currentEditor.state.doc.toJSON() as JSONContent),
            anchor: currentEditor.state.selection.anchor,
            head: currentEditor.state.selection.head,
          });
        } else {
          clearComposerDraftSelection(currentChannelIdRef.current);
        }
      }
      onDocChangeRef.current(doc, serialized);
    },
    onSelectionUpdate: ({ editor: currentEditor }) => {
      captureChannelSelection(currentChannelIdRef.current, currentEditor);
    },
  });

  // Synchronously restore remembered caret/selection on initial mount/remount BEFORE paint,
  // without stealing focus or clobbering an already-focused pointer interaction.
  useLayoutEffect(() => {
    editorInstanceRef.current = editor;
    if (!editor || editor.isDestroyed || !editor.view) return undefined;
    if (!initialSelectionRestoredRef.current) {
      initialSelectionRestoredRef.current = true;
      if (!editor.view.hasFocus()) {
        suppressUpdateRef.current = true;
        try {
          applyRestoredSelectionToEditor(editor, currentChannelIdRef.current);
          if (!isComposingRef.current) {
            clearStaleUnfocusedEditorDomSelection(editor.view);
          }
        } finally {
          suppressUpdateRef.current = false;
        }
      }
    }
    return () => {
      if (editorInstanceRef.current === editor) {
        editorInstanceRef.current = null;
      }
    };
  }, [editor]);

  // Register ProseMirror DOM root in WeakMap for clean inspection/testing without DOM pollution.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return undefined;
    const dom = editor.view?.dom;
    if (!dom) return undefined;
    tiptapEditorsByDom.set(dom, editor);
    tiptapChannelIdByDom.set(dom, channelId);
    return () => {
      tiptapEditorsByDom.delete(dom);
      tiptapChannelIdByDom.delete(dom);
      if (lastBlurredComposerSnapshot?.editorEl === dom) {
        lastBlurredComposerSnapshot = null;
      }
    };
  }, [channelId, editor]);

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
  useLayoutEffect(() => {
    const nextSyncKey = `${channelId}:${syncVersion}`;
    if (!editor || editor.isDestroyed) return;
    if (lastSyncKeyRef.current === nextSyncKey) {
      currentChannelIdRef.current = channelId;
      return;
    }

    // Snapshot outgoing channel's selection before swapping content.
    if (isComposingRef.current && !editor.view?.composing) {
      isComposingRef.current = false;
    }
    captureChannelSelection(currentChannelIdRef.current, editor);
    lastSyncKeyRef.current = nextSyncKey;
    currentChannelIdRef.current = channelId;
    if (editor.view?.dom) {
      tiptapChannelIdByDom.set(editor.view.dom, channelId);
      if (lastBlurredComposerSnapshot?.editorEl === editor.view.dom) {
        lastBlurredComposerSnapshot = null;
      }
    }

    suggestionBridgeRef.current.close();
    const targetDoc = resolveDraftDoc(draft);
    suppressUpdateRef.current = true;
    try {
      if (!isComposingRef.current && editor.view) {
        clearStaleUnfocusedEditorDomSelection(editor.view);
      }
      editor.commands.setContent(targetDoc, { emitUpdate: false });
      applyRestoredSelectionToEditor(editor, channelId);
      if (!isComposingRef.current && editor.view) {
        clearStaleUnfocusedEditorDomSelection(editor.view);
      }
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
          if (!isComposingRef.current && editor.view) {
            clearStaleUnfocusedEditorDomSelection(editor.view);
          }
          editor.commands.setContent(targetDoc, { emitUpdate: false });
          applyRestoredSelectionToEditor(editor, currentChannelIdRef.current);
          if (!isComposingRef.current && editor.view) {
            clearStaleUnfocusedEditorDomSelection(editor.view);
          }
        } finally {
          suppressUpdateRef.current = false;
        }
      },
      clear: () => {
        if (!editor || editor.isDestroyed) return;
        clearComposerDraftSelection(currentChannelIdRef.current);
        if (editor.view?.dom && lastBlurredComposerSnapshot?.editorEl === editor.view.dom) {
          lastBlurredComposerSnapshot = null;
        }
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
