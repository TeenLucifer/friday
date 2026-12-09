import { act, fireEvent } from '@testing-library/react';

import { serializeComposerDoc } from '@/modules/group-chat/tiptap/composerDocCodec';
import { getTiptapEditorForElement } from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';

function requireEditor(element: Element) {
  const editor = getTiptapEditorForElement(element);
  if (!editor) {
    throw new Error('Expected element to host a mounted GroupChatTiptapEditor instance');
  }
  return editor;
}

/** Replaces the Tiptap composer content with plain text and places caret at the end (firing real ProseMirror/Suggestion transactions). */
export function setComposerText(element: Element, text: string): void {
  const editor = requireEditor(element);
  act(() => {
    editor.chain().focus().clearContent(false).run();
    if (text.length > 0) {
      const lines = text.replace(/\r\n/g, '\n').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i]) {
          editor.chain().focus().insertContent(lines[i]).run();
        }
        if (i < lines.length - 1) {
          editor.chain().focus().setHardBreak().run();
        }
      }
    }
  });
}

/** Appends text at the current end of the Tiptap composer (preserving existing inline mention pills). */
export function appendComposerText(element: Element, text: string): void {
  const editor = requireEditor(element);
  act(() => {
    editor.chain().focus('end').insertContent(text).run();
  });
}

/** Reads the serialized plain-text representation of the Tiptap composer document. */
export function getComposerText(element: Element): string {
  const editor = requireEditor(element);
  return serializeComposerDoc(editor.getJSON()).content;
}

/** Returns all structured mention IDs currently embedded as inline mention pills in the composer. */
export function getComposerMentionIds(element: Element): string[] {
  const editor = requireEditor(element);
  return serializeComposerDoc(editor.getJSON()).mentionIds;
}

/** Dispatches a keydown event on the composer editor root wrapped in React `act`. */
export function pressComposerKey(
  element: Element,
  init: Parameters<typeof fireEvent.keyDown>[1],
): void {
  act(() => {
    fireEvent.keyDown(element, init);
  });
}

/**
 * Simulates pressing Backspace at the current caret:
 * - First dispatches a real `keydown: 'Backspace'` event so Tiptap/ProseMirror keyboard shortcuts
 *   (such as `FridayMentionNode`'s atomic pill deletion) run for real.
 * - Only if unhandled (plain character deletion, which jsdom's contenteditable does not perform natively),
 *   deletes the single character immediately preceding the caret.
 */
export function pressComposerBackspace(element: Element): void {
  const editor = requireEditor(element);
  act(() => {
    const beforeDoc = editor.state.doc;
    const keyEvent = new KeyboardEvent('keydown', {
      key: 'Backspace',
      code: 'Backspace',
      bubbles: true,
      cancelable: true,
    });
    element.dispatchEvent(keyEvent);
    // If Tiptap/ProseMirror already mutated the document (e.g. atomic pill removal), do not delete again.
    if (editor.state.doc !== beforeDoc || keyEvent.defaultPrevented) {
      return;
    }
    const { from, to, empty } = editor.state.selection;
    if (!empty) {
      editor.commands.deleteSelection();
    } else if (from > 1) {
      editor.commands.deleteRange({ from: from - 1, to: from });
    }
  });
}
