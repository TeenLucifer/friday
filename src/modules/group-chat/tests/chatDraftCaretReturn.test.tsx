import { useRef, useState } from 'react';
import type { JSONContent } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  EMPTY_CHANNEL_DRAFT,
  type ChannelComposerDraft,
} from '@/modules/group-chat/context/GroupChatContext';
import {
  clearAllComposerDraftSelections,
  clearComposerDraftSelection,
  computeComposerDocFingerprint,
  getComposerDraftSelection,
  saveComposerDraftSelection,
} from '@/modules/group-chat/tiptap/composerDraftSelectionStore';
import {
  GroupChatTiptapEditor,
  getTiptapEditorForElement,
  type GroupChatComposerEditorHandle,
} from '@/modules/group-chat/tiptap/GroupChatTiptapEditor';
import {
  FRIDAY_MENTION_NODE_NAME,
  type SerializedComposerDoc,
} from '@/modules/group-chat/tiptap/composerDocCodec';

function makePlainDraft(text: string): ChannelComposerDraft {
  return {
    doc: text
      ? {
          type: 'doc',
          content: text.split('\n').map((line) =>
            line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' },
          ),
        }
      : null,
    text,
    mentions: [],
    pendingImages: [],
    replyQuote: null,
  };
}

function makeMentionMultilineDraft(): ChannelComposerDraft {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          {
            type: FRIDAY_MENTION_NODE_NAME,
            attrs: {
              id: 'agent:node-1:agent-pm',
              label: '代欧奇希斯',
              nodeTag: null,
              nodeId: 'node-1',
              taskId: 'agent-pm',
              sessionId: null,
              avatarPokemonId: 386,
              isOwner: false,
              isAll: false,
            },
          },
          { type: 'text', text: ' 第一行中文' },
          { type: 'hardBreak' },
          { type: 'text', text: '第二行继续补充？' },
        ],
      },
    ],
  };
  return {
    doc,
    text: '@{agent:node-1:agent-pm} 第一行中文\n第二行继续补充？',
    mentions: [
      {
        id: 'agent:node-1:agent-pm',
        displayName: '代欧奇希斯',
        nodeTag: null,
        avatarPokemonId: 386,
        nodeId: 'node-1',
        taskId: 'agent-pm',
        sessionId: null,
        isOwner: false,
        isAll: false,
      },
    ],
    pendingImages: [],
    replyQuote: null,
  };
}

function makeTrailingMentionDraft(prefix = '总体来说，感觉收益不是很大？'): ChannelComposerDraft {
  const doc: JSONContent = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: prefix },
          {
            type: FRIDAY_MENTION_NODE_NAME,
            attrs: {
              id: 'agent:node-1:tester',
              label: '测试员',
              nodeTag: null,
              nodeId: 'node-1',
              taskId: 'tester',
              sessionId: null,
              avatarPokemonId: 25,
              isOwner: false,
              isAll: false,
            },
          },
        ],
      },
    ],
  };
  return {
    doc,
    text: `${prefix}@{agent:node-1:tester}`,
    mentions: [
      {
        id: 'agent:node-1:tester',
        displayName: '测试员',
        nodeTag: null,
        avatarPokemonId: 25,
        nodeId: 'node-1',
        taskId: 'tester',
        sessionId: null,
        isOwner: false,
        isAll: false,
      },
    ],
    pendingImages: [],
    replyQuote: null,
  };
}

function setDomRangeInEditor(
  editor: NonNullable<ReturnType<typeof getTiptapEditorForElement>>,
  anchorPos: number,
  headPos: number,
): void {
  const domSel = window.getSelection();
  if (!domSel) return;
  const anchorDom = editor.view.domAtPos(anchorPos, anchorPos > 0 ? -1 : 1);
  const headDom = headPos === anchorPos ? anchorDom : editor.view.domAtPos(headPos, headPos > 0 ? -1 : 1);
  if (typeof domSel.setBaseAndExtent === 'function') {
    domSel.setBaseAndExtent(anchorDom.node, anchorDom.offset, headDom.node, headDom.offset);
  } else {
    const range = document.createRange();
    if (anchorPos <= headPos) {
      range.setStart(anchorDom.node, anchorDom.offset);
      range.setEnd(headDom.node, headDom.offset);
    } else {
      range.setStart(headDom.node, headDom.offset);
      range.setEnd(anchorDom.node, anchorDom.offset);
    }
    domSel.removeAllRanges();
    domSel.addRange(range);
  }
}

type HarnessProps = {
  initialChannelId?: string;
  initialDrafts?: Record<string, ChannelComposerDraft>;
  onSend?: () => void;
};

function ComposerSelectionHarness({
  initialChannelId = 'chan-a',
  initialDrafts = {},
  onSend = () => undefined,
}: HarnessProps) {
  const [channelId, setChannelId] = useState(initialChannelId);
  const [mounted, setMounted] = useState(true);
  const [syncVersion, setSyncVersion] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, ChannelComposerDraft>>(initialDrafts);
  const editorRef = useRef<GroupChatComposerEditorHandle | null>(null);

  const activeDraft = drafts[channelId] ?? EMPTY_CHANNEL_DRAFT;

  const handleDocChange = (doc: JSONContent, serialized: SerializedComposerDoc) => {
    setDrafts((prev) => ({
      ...prev,
      [channelId]: {
        ...(prev[channelId] ?? EMPTY_CHANNEL_DRAFT),
        doc: serialized.hasContent ? doc : null,
        text: serialized.content,
        mentions: serialized.mentions,
      },
    }));
  };

  return (
    <div>
      <input data-testid="external-focus-input" aria-label="外部输入框" />
      <div data-testid="external-message">外部历史消息内容</div>
      <button type="button" data-testid="switch-a" onClick={() => setChannelId('chan-a')}>
        A
      </button>
      <button type="button" data-testid="switch-b" onClick={() => setChannelId('chan-b')}>
        B
      </button>
      <button type="button" data-testid="unmount-editor" onClick={() => setMounted(false)}>
        Unmount
      </button>
      <button type="button" data-testid="mount-editor" onClick={() => setMounted(true)}>
        Mount
      </button>
      <button
        type="button"
        data-testid="clear-editor"
        onClick={() => {
          editorRef.current?.clear();
          setDrafts((prev) => {
            const next = { ...prev };
            delete next[channelId];
            return next;
          });
        }}
      >
        Clear
      </button>
      <button
        type="button"
        data-testid="replace-a-draft"
        onClick={() => {
          setDrafts((prev) => ({
            ...prev,
            'chan-a': makePlainDraft('另一份全新的草稿'),
          }));
          setSyncVersion((v) => v + 1);
        }}
      >
        ReplaceA
      </button>
      <button
        type="button"
        data-testid="bump-sync"
        onClick={() => setSyncVersion((v) => v + 1)}
      >
        Sync
      </button>
      {mounted && (
        <GroupChatTiptapEditor
          ref={editorRef}
          channelId={channelId}
          draft={activeDraft}
          syncVersion={syncVersion}
          placeholder="发消息…"
          mentionCandidates={[]}
          extractImageFiles={() => []}
          onDocChange={handleDocChange}
          onSuggestionStateChange={() => undefined}
          onPasteImages={() => undefined}
          onDropImages={() => undefined}
          onSend={onSend}
        />
      )}
    </div>
  );
}

describe('chat-draft-caret-return (per-channel selection restore, remount, click priority, IME & mentions)', () => {
  beforeEach(() => {
    clearAllComposerDraftSelections();
  });

  afterEach(() => {
    cleanup();
    clearAllComposerDraftSelections();
  });

  it('stores per-channel selections strictly keyed by canonical doc fingerprint and evicts stale entries', () => {
    const docA = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '草稿A' }] }] };
    const docB = { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '草稿B' }] }] };
    const fpA = computeComposerDocFingerprint(docA);
    const fpB = computeComposerDocFingerprint(docB);

    saveComposerDraftSelection('chan-1', { docFingerprint: fpA, anchor: 3, head: 3 });
    expect(getComposerDraftSelection('chan-1', fpA)).toEqual({ anchor: 3, head: 3 });

    // Mismatched fingerprint returns null AND evicts the stale entry.
    expect(getComposerDraftSelection('chan-1', fpB)).toBeNull();
    expect(getComposerDraftSelection('chan-1', fpA)).toBeNull();

    saveComposerDraftSelection('chan-2', { docFingerprint: fpB, anchor: 4, head: 1 });
    clearComposerDraftSelection('chan-2');
    expect(getComposerDraftSelection('chan-2', fpB)).toBeNull();
  });

  it('restores exact caret and range selection (including backward ranges) across channel switches without stealing focus', () => {
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makePlainDraft('总体来说，感觉收益不是很大？'),
          'chan-b': makePlainDraft('频道B的草稿文本'),
        }}
      />,
    );

    const externalInput = screen.getByTestId('external-focus-input');
    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    const editor = getTiptapEditorForElement(editorEl)!;

    // Non-empty draft without prior memory defaults cleanly to end (15), not start (1), without stealing focus.
    expect(editor.state.selection.anchor).toBe(15);
    expect(editor.state.selection.head).toBe(15);
    expect(document.activeElement).not.toBe(editorEl);

    // Move caret in chan-a to backward range (anchor=10, head=4).
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 10, 4)));
    });
    expect(editor.state.selection.anchor).toBe(10);
    expect(editor.state.selection.head).toBe(4);

    // Focus external input before switching to chan-b; switching must NOT steal focus into the editor.
    act(() => {
      externalInput.focus();
    });
    expect(document.activeElement).toBe(externalInput);

    fireEvent.click(screen.getByTestId('switch-b'));
    expect(document.activeElement).not.toBe(editorEl);

    // Move caret in chan-b to middle position 4.
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4, 4)));
    });

    // Switch back to chan-a -> exact backward range (10, 4) restored, no focus stolen.
    act(() => {
      externalInput.focus();
    });
    fireEvent.click(screen.getByTestId('switch-a'));
    expect(editor.state.selection.anchor).toBe(10);
    expect(editor.state.selection.head).toBe(4);
    expect(document.activeElement).not.toBe(editorEl);

    // Switch back to chan-b -> exact middle caret (4, 4) restored.
    fireEvent.click(screen.getByTestId('switch-b'));
    expect(editor.state.selection.anchor).toBe(4);
    expect(editor.state.selection.head).toBe(4);
  });

  it('preserves caret/selection across editor unmount and remount for the same draft, and never steals focus', () => {
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makePlainDraft('总体来说，感觉收益不是很大？'),
        }}
      />,
    );

    const externalInput = screen.getByTestId('external-focus-input');
    const firstEl = screen.getByTestId('group-chat-tiptap-editor');
    const firstEditor = getTiptapEditorForElement(firstEl)!;

    // Place caret at end (15), unmount, and remount -> MUST stay at 15 (never reset to 1!).
    act(() => {
      firstEditor.view.dispatch(
        firstEditor.state.tr.setSelection(TextSelection.create(firstEditor.state.doc, 15, 15)),
      );
      externalInput.focus();
    });
    fireEvent.click(screen.getByTestId('unmount-editor'));
    expect(screen.queryByTestId('group-chat-tiptap-editor')).toBeNull();

    fireEvent.click(screen.getByTestId('mount-editor'));
    const remountedEl = screen.getByTestId('group-chat-tiptap-editor');
    const remountedEditor = getTiptapEditorForElement(remountedEl)!;
    expect(remountedEditor.state.selection.anchor).toBe(15);
    expect(remountedEditor.state.selection.head).toBe(15);
    expect(document.activeElement).toBe(externalInput);

    // Now set a middle caret (8, 8), unmount, and remount -> MUST restore (8, 8).
    act(() => {
      remountedEditor.view.dispatch(
        remountedEditor.state.tr.setSelection(TextSelection.create(remountedEditor.state.doc, 8, 8)),
      );
    });
    fireEvent.click(screen.getByTestId('unmount-editor'));
    fireEvent.click(screen.getByTestId('mount-editor'));
    const thirdEditor = getTiptapEditorForElement(screen.getByTestId('group-chat-tiptap-editor'))!;
    expect(thirdEditor.state.selection.anchor).toBe(8);
    expect(thirdEditor.state.selection.head).toBe(8);
  });

  it('clears saved selection on clear/empty draft and ignores stale selection when draft content changes', () => {
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makePlainDraft('总体来说，感觉收益不是很大？'),
        }}
      />,
    );

    const editor = getTiptapEditorForElement(screen.getByTestId('group-chat-tiptap-editor'))!;
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6, 6)));
    });
    expect(editor.state.selection.anchor).toBe(6);

    // External replacement with a DIFFERENT draft MUST NOT apply stale offset 6; defaults to end of new draft (9).
    fireEvent.click(screen.getByTestId('replace-a-draft'));
    expect(editor.state.selection.anchor).toBe(9);
    expect(editor.state.selection.head).toBe(9);

    // Clear removes draft & clears saved selection cleanly.
    fireEvent.click(screen.getByTestId('clear-editor'));
    expect(editor.state.selection.anchor).toBe(1);
    expect(editor.state.selection.head).toBe(1);

    // Remounting empty draft stays at start (1).
    fireEvent.click(screen.getByTestId('unmount-editor'));
    fireEvent.click(screen.getByTestId('mount-editor'));
    const freshEditor = getTiptapEditorForElement(screen.getByTestId('group-chat-tiptap-editor'))!;
    expect(freshEditor.state.selection.anchor).toBe(1);
    expect(freshEditor.state.selection.head).toBe(1);
  });

  it('preserves caret across multi-line drafts with inline @mention pills and respects CJK IME composition', async () => {
    const onSend = vi.fn();
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makeMentionMultilineDraft(),
          'chan-b': makePlainDraft('另一群'),
        }}
        onSend={onSend}
      />,
    );

    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    const editor = getTiptapEditorForElement(editorEl)!;
    const endPos = editor.state.doc.content.size - 1;
    expect(editor.state.selection.anchor).toBe(endPos);

    // Place caret on line 2 middle (2 chars before end) and switch A -> B -> A.
    const line2Mid = endPos - 2;
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, line2Mid, line2Mid)));
    });
    fireEvent.click(screen.getByTestId('switch-b'));
    fireEvent.click(screen.getByTestId('switch-a'));
    expect(editor.state.selection.anchor).toBe(line2Mid);
    expect(editor.state.selection.head).toBe(line2Mid);

    // Simulate CJK IME composition: mid-composition transient selection must NOT overwrite remembered caret,
    // and blur clears a stuck composing guard so Enter still sends cleanly after returning.
    fireEvent.compositionStart(editorEl);
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2, 2)));
    });
    fireEvent.blur(editorEl);
    fireEvent.keyDown(editorEl, { key: 'Enter' });
    expect(onSend).toHaveBeenCalledTimes(1);

    // Remounting right after abandoned composition still restores line2Mid (NOT transient mid-IME pos 2!).
    fireEvent.click(screen.getByTestId('unmount-editor'));
    fireEvent.click(screen.getByTestId('mount-editor'));
    const afterAbandonedIme = getTiptapEditorForElement(screen.getByTestId('group-chat-tiptap-editor'))!;
    expect(afterAbandonedIme.state.selection.anchor).toBe(line2Mid);
    expect(afterAbandonedIme.state.selection.head).toBe(line2Mid);

    // After normal compositionEnd, updated caret IS captured and survives remount.
    const nextEditorEl = screen.getByTestId('group-chat-tiptap-editor');
    fireEvent.compositionStart(nextEditorEl);
    act(() => {
      afterAbandonedIme.view.dispatch(
        afterAbandonedIme.state.tr.setSelection(TextSelection.create(afterAbandonedIme.state.doc, endPos, endPos)),
      );
    });
    fireEvent.compositionEnd(nextEditorEl);
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId('unmount-editor'));
    fireEvent.click(screen.getByTestId('mount-editor'));
    const rebuilt = getTiptapEditorForElement(screen.getByTestId('group-chat-tiptap-editor'))!;
    expect(rebuilt.state.selection.anchor).toBe(endPos);
    expect(rebuilt.state.selection.head).toBe(endPos);
  });

  it('gives first pointer click priority and re-syncs DOM selection when clicking same offset from external DOM selection', async () => {
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makePlainDraft('总体来说，感觉收益不是很大？'),
        }}
      />,
    );

    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    const externalMsg = screen.getByTestId('external-message');
    const editor = getTiptapEditorForElement(editorEl)!;

    // Editor restored at end (15) while unfocused.
    expect(editor.state.selection.anchor).toBe(15);

    // Simulate external DOM selection outside editor (e.g., selecting chat history text).
    const domSel = window.getSelection();
    if (domSel && externalMsg.firstChild) {
      const extRange = document.createRange();
      extRange.selectNodeContents(externalMsg.firstChild);
      domSel.removeAllRanges();
      domSel.addRange(extRange);
      expect(editorEl.contains(domSel.anchorNode)).toBe(false);
    }

    // 1. First mouse click hitting pos 15 (same offset as restored end) while browser DOM selection
    //    sits outside the editor MUST snap DOM selection into the editor at pos 15 (offset 14).
    const posAtCoordsSpy = vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 15, inside: 0, affinity: 0 });
    act(() => {
      fireEvent.mouseDown(editorEl, { button: 0 });
      editorEl.focus();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const syncedSel = window.getSelection();
    expect(syncedSel && syncedSel.anchorNode && editorEl.contains(syncedSel.anchorNode)).toBe(true);
    expect(editor.view.posAtDOM(syncedSel!.focusNode!, syncedSel!.focusOffset)).toBe(15);

    // Inserting text now appends cleanly at the end of the last character.
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('X'));
    });
    expect(editor.getText()).toBe('总体来说，感觉收益不是很大？X');

    // 2. First mouse click at a DIFFERENT position (pos 1) after returning MUST take priority over restored selection!
    fireEvent.click(screen.getByTestId('unmount-editor'));
    fireEvent.click(screen.getByTestId('mount-editor'));
    const rebuiltEl = screen.getByTestId('group-chat-tiptap-editor');
    const rebuiltEditor = getTiptapEditorForElement(rebuiltEl)!;
    expect(rebuiltEditor.state.selection.anchor).toBe(16);

    const rebuiltPosSpy = vi.spyOn(rebuiltEditor.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: 0, affinity: 0 });
    act(() => {
      fireEvent.mouseDown(rebuiltEl, { button: 0 });
      rebuiltEl.focus();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(rebuiltEditor.state.selection.anchor).toBe(1);
    expect(rebuiltEditor.state.selection.head).toBe(1);
    posAtCoordsSpy.mockRestore();
    rebuiltPosSpy.mockRestore();
  });

  it('clears stale in-editor DOM range on unfocused channel switch with identical drafts (forward/backward/select-all) without touching external DOM selection', async () => {
    const identicalText = '总体来说，感觉收益不是很大？';
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makePlainDraft(identicalText),
          'chan-b': makePlainDraft(identicalText),
        }}
      />,
    );

    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    const externalMsg = screen.getByTestId('external-message');
    const externalInput = screen.getByTestId('external-focus-input');
    const editor = getTiptapEditorForElement(editorEl)!;

    // Channel A starts with caret at end (15, 15).
    expect(editor.state.selection.anchor).toBe(15);
    expect(editor.state.selection.head).toBe(15);

    const cases: Array<{ name: string; anchor: number; head: number }> = [
      { name: 'forward 4..10', anchor: 4, head: 10 },
      { name: 'backward 10..4', anchor: 10, head: 4 },
      { name: 'select-all 1..15', anchor: 1, head: 15 },
    ];

    for (let idx = 0; idx < cases.length; idx += 1) {
      const c = cases[idx];
      // Switch to Channel B and select a non-collapsed range in BOTH ProseMirror state and browser DOM.
      fireEvent.click(screen.getByTestId('switch-b'));
      act(() => {
        editorEl.focus();
        editor.view.dispatch(
          editor.state.tr.setSelection(TextSelection.create(editor.state.doc, c.anchor, c.head)),
        );
        setDomRangeInEditor(editor, c.anchor, c.head);
      });
      const selInB = window.getSelection()!;
      expect(selInB.isCollapsed).toBe(false);
      expect(editorEl.contains(selInB.anchorNode)).toBe(true);

      // Blur editor while keeping browser DOM selection inside `.ProseMirror`
      // (matching Chromium's real behavior when clicking a sidebar channel <button>).
      act(() => {
        editorEl.blur();
        setDomRangeInEditor(editor, c.anchor, c.head);
      });
      expect(document.activeElement).not.toBe(editorEl);
      expect(window.getSelection()!.isCollapsed).toBe(false);
      expect(editorEl.contains(window.getSelection()!.anchorNode)).toBe(true);

      fireEvent.click(screen.getByTestId('switch-a'));

      // 1. ProseMirror restored Channel A's collapsed end (15, 15) AND cleared stale in-editor DOM range!
      expect(editor.state.selection.anchor).toBe(15);
      expect(editor.state.selection.head).toBe(15);
      expect(window.getSelection()!.rangeCount).toBe(0);

      // 2. Even if a stale non-collapsed DOM range somehow lingered inside `.ProseMirror` before first click,
      //    first unfocused mousedown at pos 15 MUST still collapse & snap DOM selection to pos 15!
      act(() => {
        setDomRangeInEditor(editor, c.anchor, c.head);
      });
      expect(window.getSelection()!.isCollapsed).toBe(false);

      const posAtCoordsSpy = vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 15, inside: 0, affinity: 0 });
      act(() => {
        // Distinct clientX per case prevents ProseMirror from treating consecutive clicks <500ms apart as doubleClick.
        fireEvent.mouseDown(editorEl, { button: 0, clientX: 100 + idx * 50, clientY: 20 });
        editorEl.focus();
      });
      await act(async () => {
        await Promise.resolve();
      });
      posAtCoordsSpy.mockRestore();

      const syncedSel = window.getSelection()!;
      expect(syncedSel.isCollapsed, `case ${c.name} must collapse DOM selection`).toBe(true);
      expect(editorEl.contains(syncedSel.anchorNode)).toBe(true);
      expect(editor.view.posAtDOM(syncedSel.focusNode!, syncedSel.focusOffset)).toBe(15);
    }

    // 3. Switching channels unfocused must NEVER clear an external DOM selection outside the editor.
    act(() => {
      editorEl.blur();
      const domSel = window.getSelection()!;
      const extRange = document.createRange();
      extRange.selectNodeContents(externalMsg.firstChild!);
      domSel.removeAllRanges();
      domSel.addRange(extRange);
    });
    expect(document.activeElement).not.toBe(editorEl);
    fireEvent.click(screen.getByTestId('switch-b'));
    const afterSwitchSel = window.getSelection()!;
    expect(afterSwitchSel.rangeCount).toBe(1);
    expect(externalMsg.contains(afterSwitchSel.anchorNode)).toBe(true);
    expect(externalInput).toBeTruthy();
  });

  it('snaps DOM selection after trailing @mention pill on first click when opposite channel had identical draft select-all', async () => {
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makeTrailingMentionDraft(),
          'chan-b': makeTrailingMentionDraft(),
        }}
      />,
    );

    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    const externalInput = screen.getByTestId('external-focus-input');
    const editor = getTiptapEditorForElement(editorEl)!;
    const endPos = editor.state.doc.content.size - 1;
    expect(endPos).toBe(16);
    expect(editor.state.selection.anchor).toBe(endPos);

    // Switch to Channel B and select-all (1..16, covering text + trailing @mention pill).
    fireEvent.click(screen.getByTestId('switch-b'));
    act(() => {
      editorEl.focus();
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, endPos)));
      setDomRangeInEditor(editor, 1, endPos);
    });
    expect(window.getSelection()!.isCollapsed).toBe(false);

    // Blur editor while keeping browser DOM select-all range inside `.ProseMirror`,
    // then switch back to Channel A.
    act(() => {
      editorEl.blur();
      setDomRangeInEditor(editor, 1, endPos);
    });
    expect(document.activeElement).not.toBe(editorEl);
    expect(window.getSelection()!.isCollapsed).toBe(false);
    expect(editorEl.contains(window.getSelection()!.anchorNode)).toBe(true);

    fireEvent.click(screen.getByTestId('switch-a'));
    expect(editor.state.selection.anchor).toBe(endPos);
    expect(editor.state.selection.head).toBe(endPos);
    expect(window.getSelection()!.rangeCount).toBe(0);
    expect(externalInput).toBeTruthy();

    // First click after @mention pill (pos 16) snaps DOM selection to collapsed pos 16,
    // and inserting text/IME commits cleanly after the @mention without wiping it or jumping to start.
    const posAtCoordsSpy = vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: endPos, inside: 0, affinity: 0 });
    act(() => {
      fireEvent.mouseDown(editorEl, { button: 0 });
      editorEl.focus();
    });
    await act(async () => {
      await Promise.resolve();
    });
    posAtCoordsSpy.mockRestore();

    const syncedSel = window.getSelection()!;
    expect(syncedSel.isCollapsed).toBe(true);
    expect(editorEl.contains(syncedSel.anchorNode)).toBe(true);
    expect(editor.view.posAtDOM(syncedSel.focusNode!, syncedSel.focusOffset)).toBe(endPos);

    act(() => {
      editor.view.dispatch(editor.state.tr.insertText('测'));
    });
    expect(editor.getText()).toBe('总体来说，感觉收益不是很大？@测试员测');
  });

  it('syncs restored non-collapsed range on keyboard/programmatic focus without breaking subsequent drag selection', async () => {
    render(
      <ComposerSelectionHarness
        initialDrafts={{
          'chan-a': makePlainDraft('总体来说，感觉收益不是很大？'),
          'chan-b': makePlainDraft('总体来说，感觉收益不是很大？'),
        }}
      />,
    );

    const editorEl = screen.getByTestId('group-chat-tiptap-editor');
    const externalInput = screen.getByTestId('external-focus-input');
    const editor = getTiptapEditorForElement(editorEl)!;

    // Save a range selection (4..10) in Channel A, switch A -> B -> A unfocused.
    act(() => {
      editorEl.focus();
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 4, 10)));
    });
    act(() => {
      externalInput.focus();
    });
    fireEvent.click(screen.getByTestId('switch-b'));
    fireEvent.click(screen.getByTestId('switch-a'));
    expect(editor.state.selection.anchor).toBe(4);
    expect(editor.state.selection.head).toBe(10);

    // Programmatic/Tab focus (without mousedown) syncs DOM selection to the restored range (4..10).
    act(() => {
      editorEl.focus();
    });
    await act(async () => {
      await Promise.resolve();
    });
    const domSel = window.getSelection()!;
    expect(domSel.isCollapsed).toBe(false);
    expect(editor.view.posAtDOM(domSel.anchorNode!, domSel.anchorOffset)).toBe(4);
    expect(editor.view.posAtDOM(domSel.focusNode!, domSel.focusOffset)).toBe(10);
  });
});
