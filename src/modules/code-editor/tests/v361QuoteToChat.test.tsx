import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import {
  __resetQuoteToChatStoreForTests,
  dispatchQuoteToChat,
  formatQuoteToChatBlock,
  FRIDAY_QUOTE_TO_CHAT_EVENT,
  QUOTE_FLOAT_SHOW_DELAY_MS,
  type QuoteToChatDetail,
} from '@/modules/code-editor/utils/quoteToChat';
import { GroupChatPanel, GroupChatProvider, useGroupChat } from '@/modules/group-chat';
import { api } from '@/shared/api';
import type { GroupChannelSummary, GroupMemberRecord } from '@/shared/types';
import { getOverlayStackSnapshot } from '@/shared/ui';

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false }),
}));

vi.mock('@/modules/auth', () => ({
  useAuth: () => ({
    isLoading: false,
    token: 'test-token',
    user: { id: 1, username: 'tester' },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    activeNodeId: 'local',
    selfPeerId: 'local',
    nodes: [{ id: 'local', name: 'MacBook', platform: 'darwin', isLocal: true, online: true }],
    getNodeLabel: () => 'MacBook',
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    localFridayTask: null,
    activeNodeId: 'local',
    focusedNodeId: 'local',
    availableRepos: [],
    workbenchRoot: '/workbench',
    selectedTaskId: '_friday',
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    activeRepoDrawer: null,
    toggleRepoDrawer: vi.fn(),
    toggleRepoByName: vi.fn(),
    repoGitSummaries: {},
    updateTask: vi.fn(),
    renameSession: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
      syncSessionTabTitle: vi.fn(),
    },
  }),
}));

const ACTIVE_PROJECT_CHANNEL: GroupChannelSummary = {
  id: 'project:local:task-management',
  kind: 'group',
  title: 'Agent 任务管理系统',
  projectNodeId: 'local',
  projectId: 'task-management',
  participants: [],
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
  lastMessageSortKey: null,
  lastMessagePreview: null,
  lastMessageAt: null,
  lastSenderName: null,
  unreadCount: 0,
};

const ARCHIVED_PROJECT_CHANNEL: GroupChannelSummary = {
  ...ACTIVE_PROJECT_CHANNEL,
  id: 'project:local:archived-demo',
  title: '已归档项目',
  projectId: 'archived-demo',
  projectStatus: 'archived',
};

const TEST_MEMBERS: GroupMemberRecord[] = [
  {
    mentionId: 'agent:local:eng-1',
    key: 'agent:local:eng-1',
    kind: 'task',
    nodeId: 'local',
    nodeName: 'MacBook',
    taskId: 'task-management',
    taskTitle: 'Agent 任务管理系统',
    agentId: 'eng-1',
    label: '工程 1 号',
    displayName: '工程 1 号',
    status: 'idle',
    online: true,
    busy: false,
    avatarPokemonId: 25,
  } as unknown as GroupMemberRecord,
];

function selectDomElements(startEl: Node, endEl: Node) {
  const range = document.createRange();
  range.setStartBefore(startEl);
  range.setEndAfter(endEl);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function selectDomRange(startNode: Node, startOffset: number, endNode: Node, endOffset: number) {
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function makeJsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('v3.6.1 Track 2 — Code/Diff/Markdown Quote-to-Chat & Staged Annotation Tray', () => {
  beforeEach(() => {
    __resetQuoteToChatStoreForTests();
    localStorage.clear();
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.restoreAllMocks();
    __resetQuoteToChatStoreForTests();
    localStorage.clear();
    window.getSelection()?.removeAllRanges();
  });

  test('formatQuoteToChatBlock formats filePath:start-end, single line, plain path, and optional note cleanly', () => {
    expect(
      formatQuoteToChatBlock({
        filePath: 'src/demo.ts',
        startLine: 10,
        endLine: 12,
        text: 'const a = 1;\nreturn a;',
      }),
    ).toBe('> `src/demo.ts:10-12`\n> const a = 1;\n> return a;');

    expect(
      formatQuoteToChatBlock({
        filePath: 'src/demo.ts',
        startLine: 5,
        endLine: 5,
        text: 'export default 42;',
        note: '请核对返回值',
      }),
    ).toBe('> `src/demo.ts:5`\n> export default 42;\n请核对返回值');

    expect(
      formatQuoteToChatBlock({
        filePath: 'README.md',
        text: '核心架构说明',
      }),
    ).toBe('> `README.md`\n> 核心架构说明');
  });

  test('Code viewer delays floating quote bar on selection, suppresses it on double-click, and dispatches Contract D event', async () => {
    const code = [
      'const first = 1;',
      'const second = 2;',
      'const third = first + second;',
    ].join('\n');
    vi.spyOn(api, 'readFile').mockResolvedValue(
      new Response(JSON.stringify({ content: code, fileRev: 'rev-code-1' }), { status: 200 }),
    );

    const receivedQuotes: QuoteToChatDetail[] = [];
    const onQuote = (event: Event) => {
      const detail = (event as CustomEvent<QuoteToChatDetail>).detail;
      receivedQuotes.push(detail);
      event.preventDefault();
    };
    window.addEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, onQuote);

    const onOpenInTerminal = vi.fn();
    render(
      <FileReadOnlyViewer
        file={{ name: 'calc.ts', path: '/repo/src/calc.ts', projectName: 'friday' }}
        onOpenInTerminal={onOpenInTerminal}
      />,
    );

    const codeBody = await screen.findByTestId('file-viewer-code-body');
    const reader = screen.getByTestId('file-viewer-reader');

    vi.useFakeTimers();

    // 1. Select across line 2 and line 3.
    const row2 = codeBody.querySelector<HTMLElement>('tr[data-source-line="2"] td:last-child')!;
    const row3 = codeBody.querySelector<HTMLElement>('tr[data-source-line="3"] td:last-child')!;
    selectDomElements(row2.firstChild!, row3.lastChild!);

    fireEvent.mouseUp(reader, { detail: 1 });
    // Debounce guard: must NOT appear immediately before delay.
    expect(screen.queryByTestId('code-quote-floating-bar')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(QUOTE_FLOAT_SHOW_DELAY_MS + 10);
    });

    expect(screen.getByTestId('code-quote-floating-bar')).toBeTruthy();
    expect(screen.getByTestId('code-quote-line-badge').textContent).toBe('L2-L3');

    fireEvent.click(screen.getByTestId('code-quote-send-btn'));
    expect(receivedQuotes).toHaveLength(1);
    expect(receivedQuotes[0]!.filePath).toBe('/repo/src/calc.ts');
    expect(receivedQuotes[0]!.startLine).toBe(2);
    expect(receivedQuotes[0]!.endLine).toBe(3);
    expect(receivedQuotes[0]!.text).toContain('second');
    expect(screen.queryByTestId('code-quote-floating-bar')).toBeNull();

    // 2. Double-click guard: double-clicking jumps to terminal and NEVER flashes floating quote bar.
    selectDomElements(row2.firstChild!, row2.firstChild!);
    fireEvent.mouseDown(reader, { detail: 2 });
    fireEvent.mouseUp(reader, { detail: 2 });
    fireEvent.doubleClick(row2);

    act(() => {
      vi.advanceTimersByTime(QUOTE_FLOAT_SHOW_DELAY_MS + 100);
    });

    expect(screen.queryByTestId('code-quote-floating-bar')).toBeNull();
    expect(onOpenInTerminal).toHaveBeenCalledWith({
      filePath: '/repo/src/calc.ts',
      line: 2,
      source: 'dblclick',
    });

    window.removeEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, onQuote);
  });

  test('Code & Diff line-range selection quotes selected lines while preserving plain line-number terminal jump', async () => {
    const code = ['line 1', 'line 2', 'line 3', 'line 4'].join('\n');
    vi.spyOn(api, 'readFile').mockResolvedValue(
      new Response(JSON.stringify({ content: code, fileRev: 'rev-lines-1' }), { status: 200 }),
    );

    const receivedQuotes: QuoteToChatDetail[] = [];
    const onQuote = (event: Event) => {
      receivedQuotes.push((event as CustomEvent<QuoteToChatDetail>).detail);
      event.preventDefault();
    };
    window.addEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, onQuote);

    const onOpenInTerminal = vi.fn();
    const { rerender } = render(
      <FileReadOnlyViewer
        file={{ name: 'lines.ts', path: '/repo/src/lines.ts', projectName: 'friday' }}
        onOpenInTerminal={onOpenInTerminal}
      />,
    );

    await screen.findByTestId('file-viewer-code-body');

    // Plain click on line number STILL jumps to terminal.
    fireEvent.click(screen.getByTestId('code-line-number-2'));
    expect(onOpenInTerminal).toHaveBeenCalledWith({
      filePath: '/repo/src/lines.ts',
      line: 2,
      source: 'line-number',
    });

    // Click line 2 select button, then Shift+Click line 4 to select L2-L4.
    fireEvent.click(screen.getByTestId('code-line-select-2'));
    fireEvent.click(screen.getByTestId('code-line-select-4'), { shiftKey: true });

    expect(screen.getByTestId('code-quote-floating-bar')).toBeTruthy();
    expect(screen.getByTestId('code-quote-line-badge').textContent).toBe('L2-L4');
    fireEvent.click(screen.getByTestId('code-quote-send-btn'));

    expect(receivedQuotes).toHaveLength(1);
    expect(receivedQuotes[0]).toMatchObject({
      filePath: '/repo/src/lines.ts',
      startLine: 2,
      endLine: 4,
      text: 'line 2\nline 3\nline 4',
    });

    // Diff mode: select changed rows via diff-line-select + Shift+Click, while plain diff-line-number still jumps.
    rerender(
      <FileReadOnlyViewer
        file={{
          name: 'patch.ts',
          path: '/repo/src/patch.ts',
          diffInfo: {
            oldContent: 'const a = 1;\nconst b = 2;',
            newContent: 'const a = 1;\nconst b = 99;\nconst c = 3;',
          },
        }}
        onOpenInTerminal={onOpenInTerminal}
      />,
    );

    await screen.findByTestId('file-viewer-diff-body');
    fireEvent.click(screen.getByTestId('diff-line-number-3'));
    expect(onOpenInTerminal).toHaveBeenLastCalledWith({
      filePath: '/repo/src/patch.ts',
      line: 3,
      source: 'line-number',
    });

    fireEvent.click(screen.getByTestId('diff-line-select-1'));
    fireEvent.click(screen.getByTestId('diff-line-select-2'), { shiftKey: true });
    expect(screen.getByTestId('code-quote-floating-bar')).toBeTruthy();
    fireEvent.click(screen.getByTestId('code-quote-send-btn'));

    expect(receivedQuotes).toHaveLength(2);
    expect(receivedQuotes[1]!.filePath).toBe('/repo/src/patch.ts');
    expect(receivedQuotes[1]!.text).toContain('-const b = 2;');
    expect(receivedQuotes[1]!.text).toContain('+const b = 99;');

    window.removeEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, onQuote);
  });

  test('Markdown selection shows floating quote bar and Escape dismisses it cleanly via overlayStack', async () => {
    const md = '# 标题\n\n这是一段需要评审的说明文本。\n';
    vi.spyOn(api, 'readFile').mockResolvedValue(
      new Response(JSON.stringify({ content: md, fileRev: 'rev-md-1' }), { status: 200 }),
    );

    render(
      <FileReadOnlyViewer
        file={{ name: 'SPEC.md', path: '/repo/docs/SPEC.md', projectName: 'friday' }}
      />,
    );

    const mdBody = await screen.findByTestId('file-viewer-markdown-body');
    const reader = screen.getByTestId('file-viewer-reader');
    const para = mdBody.querySelector<HTMLElement>('p[data-source-line="3"]')!;

    vi.useFakeTimers();
    selectDomRange(para.firstChild!, 0, para.firstChild!, para.firstChild!.textContent!.length);
    fireEvent.mouseUp(reader, { detail: 1 });
    act(() => {
      vi.advanceTimersByTime(QUOTE_FLOAT_SHOW_DELAY_MS + 10);
    });

    expect(screen.getByTestId('code-quote-floating-bar')).toBeTruthy();
    expect(screen.getByTestId('code-quote-line-badge').textContent).toBe('L3');

    // Escape closes the top floating bar cleanly via Wave 1 overlayStack.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('code-quote-floating-bar')).toBeNull();
  });

  test('Local staged annotation tray persists across file switches, supports notes + Escape close, and batch dispatches to chat', async () => {
    vi.spyOn(api, 'readFile').mockImplementation(async (_projectId, filePath) => {
      if (filePath === '/repo/a.ts') {
        return new Response(JSON.stringify({ content: 'const alpha = 1;\nconst beta = 2;', fileRev: 'r1' }), { status: 200 });
      }
      return new Response(JSON.stringify({ content: 'export const gamma = 3;', fileRev: 'r2' }), { status: 200 });
    });

    const receivedQuotes: QuoteToChatDetail[] = [];
    const onQuote = (event: Event) => {
      receivedQuotes.push((event as CustomEvent<QuoteToChatDetail>).detail);
      event.preventDefault();
    };
    window.addEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, onQuote);

    const { rerender } = render(
      <FileReadOnlyViewer
        file={{ name: 'a.ts', path: '/repo/a.ts', projectName: 'friday' }}
      />,
    );

    await screen.findByTestId('file-viewer-code-body');
    fireEvent.click(screen.getByTestId('code-line-select-2'));
    fireEvent.click(screen.getByTestId('code-quote-stage-btn'));

    expect(screen.getByTestId('code-staged-quotes-count').textContent).toBe('1');

    // Switch to another file: staged quote MUST survive across file switch.
    rerender(
      <FileReadOnlyViewer
        file={{ name: 'b.ts', path: '/repo/b.ts', projectName: 'friday' }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('file-viewer-code-body').textContent).toContain('gamma');
    });
    expect(screen.getByTestId('code-staged-quotes-count').textContent).toBe('1');

    // Stage a second quote from b.ts.
    fireEvent.click(screen.getByTestId('code-line-select-1'));
    fireEvent.click(screen.getByTestId('code-quote-stage-btn'));
    expect(screen.getByTestId('code-staged-quotes-count').textContent).toBe('2');

    // Open tray popover, add annotation note, verify Escape closes popover & restores focus.
    const trigger = screen.getByTestId('code-staged-quotes-trigger');
    fireEvent.click(trigger);
    expect(screen.getByTestId('code-staged-quotes-popover')).toBeTruthy();

    const noteInputs = screen.getAllByPlaceholderText(/可选批注说明/);
    expect(noteInputs).toHaveLength(2);
    fireEvent.change(noteInputs[0]!, { target: { value: '这里变量名可更语义化' } });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('code-staged-quotes-popover')).toBeNull();

    // Re-open and batch send all staged quotes to chat.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByTestId('code-staged-quotes-send-all-btn'));

    expect(receivedQuotes).toHaveLength(2);
    expect(receivedQuotes[0]).toMatchObject({
      filePath: '/repo/a.ts',
      startLine: 2,
      endLine: 2,
      text: 'const beta = 2;',
      note: '这里变量名可更语义化',
    });
    expect(receivedQuotes[1]).toMatchObject({
      filePath: '/repo/b.ts',
      startLine: 1,
      endLine: 1,
      text: 'export const gamma = 3;',
    });
    expect(screen.queryByTestId('code-staged-quotes-tray')).toBeNull();

    window.removeEventListener(FRIDAY_QUOTE_TO_CHAT_EVENT, onQuote);
  });

  test('GroupChatComposer appends Contract D quote without overwriting existing draft, drains pending queue, and skips read-only channels', async () => {
    // Seed an existing persisted draft (with text + structured mention) for the active channel!
    localStorage.setItem(
      'friday.v3.groupChat.activeChannelId',
      ACTIVE_PROJECT_CHANNEL.id,
    );
    localStorage.setItem(
      'friday.v3.groupChat.drafts',
      JSON.stringify({
        [ACTIVE_PROJECT_CHANNEL.id]: {
          text: '帮我看下这段逻辑',
          mentions: [
            {
              id: 'agent:local:eng-1',
              displayName: '工程 1 号',
              nodeTag: null,
              avatarPokemonId: 25,
              nodeId: 'local',
              taskId: 'task-management',
              sessionId: null,
              isOwner: false,
              isAll: false,
            },
          ],
        },
      }),
    );

    vi.spyOn(api.groupChat, 'listChannels').mockResolvedValue(
      makeJsonResponse({ channels: [ACTIVE_PROJECT_CHANNEL, ARCHIVED_PROJECT_CHANNEL], totalUnreadCount: 0 }),
    );
    vi.spyOn(api.groupChat, 'listMembers').mockResolvedValue(
      makeJsonResponse({ members: TEST_MEMBERS, nodes: [] }),
    );
    vi.spyOn(api.groupChat, 'listMessages').mockResolvedValue(
      makeJsonResponse({ messages: [], hasMore: false }),
    );
    vi.spyOn(api.groupChat, 'markRead').mockResolvedValue(makeJsonResponse({ ok: true }));
    const sendSpy = vi.spyOn(api.groupChat, 'sendMessage').mockResolvedValue(
      makeJsonResponse({
        ok: true,
        message: {
          uid: 'msg-1',
          channelId: ACTIVE_PROJECT_CHANNEL.id,
          content: 'ok',
          createdAt: '2026-12-29T00:00:01.000Z',
        },
      }),
    );
    vi.spyOn(api.agents, 'list').mockResolvedValue(makeJsonResponse({ agents: [] }));

    let selectChannelHandle: ((channelId: string) => void) | null = null;
    function ChannelBridge() {
      const { selectChannel } = useGroupChat();
      useEffect(() => {
        selectChannelHandle = selectChannel;
      }, [selectChannel]);
      return null;
    }

    // Mount GroupChatProvider first so channels hydrate (matching app root layout),
    // then toggle GroupChatPanel off -> dispatch queued quote -> mount GroupChatPanel!
    const { rerender } = render(
      <GroupChatProvider>
        <ChannelBridge />
        <div data-testid="files-view-placeholder" />
      </GroupChatProvider>,
    );

    await waitFor(() => {
      expect(api.groupChat.listChannels).toHaveBeenCalled();
    });

    // Dispatch a queued quote while GroupChatPanel is unmounted (user on Files view).
    dispatchQuoteToChat({
      filePath: 'src/queued.ts',
      startLine: 4,
      text: 'const queued = 123;',
    });

    rerender(
      <GroupChatProvider>
        <ChannelBridge />
        <GroupChatPanel />
      </GroupChatProvider>,
    );

    // Wait for composer to mount & drain the queued quote on top of the existing draft!
    const editorEl = await screen.findByTestId('group-chat-tiptap-editor');
    await waitFor(() => {
      expect(editorEl.textContent).toContain('> `src/queued.ts:4`');
    });
    expect(editorEl.textContent).toContain('帮我看下这段逻辑');
    expect(editorEl.textContent).toContain('工程 1 号');

    // Dispatch a live Contract D quote while mounted -> MUST append without overwriting existing draft + first quote!
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_QUOTE_TO_CHAT_EVENT, {
          detail: {
            filePath: 'src/modules/code-editor/FileReadOnlyViewer.tsx',
            startLine: 18,
            endLine: 20,
            text: 'const ok = true;\nreturn ok;',
          },
          cancelable: true,
        }),
      );
    });

    await waitFor(() => {
      expect(editorEl.textContent).toContain(
        '> `src/modules/code-editor/FileReadOnlyViewer.tsx:18-20`',
      );
    });
    expect(editorEl.textContent).toContain('帮我看下这段逻辑');
    expect(editorEl.textContent).toContain('> const queued = 123;');
    expect(editorEl.textContent).toContain('> const ok = true;');
    expect(editorEl.textContent).toContain('> return ok;');

    // Send message and verify structured mention AND both quotes survived intact!
    fireEvent.click(screen.getByLabelText('发送消息'));
    await waitFor(() => {
      expect(sendSpy).toHaveBeenCalledTimes(1);
    });
    const sentPayload = sendSpy.mock.calls[0]![0] as { content: string; mentions?: string[] };
    expect(sentPayload.content).toContain('帮我看下这段逻辑');
    expect(sentPayload.content).toContain('> `src/queued.ts:4`');
    expect(sentPayload.content).toContain('> `src/modules/code-editor/FileReadOnlyViewer.tsx:18-20`');
    expect(sentPayload.mentions).toContain('agent:local:eng-1');

    // Switch to archived (read-only) channel and confirm Contract D events are safely ignored
    // (and NOT left buffered to leak into the active channel on switch-back).
    act(() => {
      selectChannelHandle?.(ARCHIVED_PROJECT_CHANNEL.id);
    });
    await screen.findByTestId('group-chat-archived-readonly-banner');
    act(() => {
      dispatchQuoteToChat({ filePath: 'src/blocked.ts', startLine: 1, text: 'blocked' });
    });
    expect(screen.queryByTestId('group-chat-tiptap-editor')).toBeNull();

    act(() => {
      selectChannelHandle?.(ACTIVE_PROJECT_CHANNEL.id);
    });
    const restoredEditor = await screen.findByTestId('group-chat-tiptap-editor');
    expect(restoredEditor.textContent).not.toContain('src/blocked.ts');

    // R2 P1-2: Unmount GroupChatPanel while parked on read-only archived channel -> dispatch quote
    // while unmounted -> remount on read-only archived channel -> queue MUST be discarded so
    // switching later to the editable channel NEVER leaks the stale quote!
    act(() => {
      selectChannelHandle?.(ARCHIVED_PROJECT_CHANNEL.id);
    });
    await screen.findByTestId('group-chat-archived-readonly-banner');

    rerender(
      <GroupChatProvider>
        <ChannelBridge />
        <div data-testid="files-view-placeholder" />
      </GroupChatProvider>,
    );

    dispatchQuoteToChat({
      filePath: 'src/should-not-leak.ts',
      startLine: 9,
      text: 'const leaked = true;',
    });

    rerender(
      <GroupChatProvider>
        <ChannelBridge />
        <GroupChatPanel />
      </GroupChatProvider>,
    );
    await screen.findByTestId('group-chat-archived-readonly-banner');

    act(() => {
      selectChannelHandle?.(ACTIVE_PROJECT_CHANNEL.id);
    });
    const afterSwitchEditor = await screen.findByTestId('group-chat-tiptap-editor');
    expect(afterSwitchEditor.textContent).not.toContain('src/should-not-leak.ts');
  });

  test('R2 P1-1 & P2-2: background FileReadOnlyViewer (isActive=false) releases overlayStack cleanly and never resurrects stale floating bars on view toggle', async () => {
    vi.spyOn(api, 'readFile').mockResolvedValue(
      new Response(JSON.stringify({ content: 'const a = 1;\nconst b = 2;', fileRev: 'rev-bg-1' }), { status: 200 }),
    );
    vi.spyOn(api.git, 'fileGutter').mockResolvedValue(
      new Response(
        JSON.stringify({
          isGitRepo: true,
          status: 'modified',
          addedLines: [2],
          modifiedLines: [],
          deletedAfterLines: [],
          additions: 1,
          deletions: 0,
          headContent: 'const a = 1;',
        }),
        { status: 200 },
      ),
    );

    const { rerender } = render(
      <FileReadOnlyViewer
        file={{ name: 'bg.ts', path: '/repo/bg.ts', projectName: 'friday' }}
        isActive
      />,
    );

    await screen.findByTestId('file-viewer-code-body');

    // Open floating bar via line selection -> overlayStack has 1 layer.
    fireEvent.click(screen.getByTestId('code-line-select-1'));
    expect(screen.getByTestId('code-quote-floating-bar')).toBeTruthy();
    expect(getOverlayStackSnapshot().length).toBeGreaterThan(0);

    // Stage quote and open StagedQuotesTray popover -> overlayStack holds popover.
    fireEvent.click(screen.getByTestId('code-quote-stage-btn'));
    fireEvent.click(screen.getByTestId('code-staged-quotes-trigger'));
    expect(screen.getByTestId('code-staged-quotes-popover')).toBeTruthy();
    expect(getOverlayStackSnapshot().length).toBe(1);

    // Panel becomes inactive (background keep-alive tab) -> MUST release overlayStack completely!
    rerender(
      <FileReadOnlyViewer
        file={{ name: 'bg.ts', path: '/repo/bg.ts', projectName: 'friday' }}
        isActive={false}
      />,
    );
    expect(screen.queryByTestId('code-staged-quotes-popover')).toBeNull();
    expect(getOverlayStackSnapshot()).toHaveLength(0);

    // Re-activate -> select line -> toggle Git Diff on and back off -> stale floating bar MUST NOT resurrect!
    rerender(
      <FileReadOnlyViewer
        file={{ name: 'bg.ts', path: '/repo/bg.ts', projectName: 'friday' }}
        isActive
      />,
    );
    fireEvent.click(screen.getByTestId('code-line-select-2'));
    expect(screen.getByTestId('code-quote-floating-bar')).toBeTruthy();

    const diffToggle = await screen.findByTestId('file-viewer-git-diff-toggle');
    fireEvent.click(diffToggle);
    expect(screen.queryByTestId('code-quote-floating-bar')).toBeNull();

    fireEvent.click(diffToggle);
    expect(screen.queryByTestId('code-quote-floating-bar')).toBeNull();
    expect(getOverlayStackSnapshot()).toHaveLength(0);
  });
});
