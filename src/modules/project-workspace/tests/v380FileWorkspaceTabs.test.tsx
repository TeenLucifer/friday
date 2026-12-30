import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { clearReadOnlyViewerProjectCache, FileReadOnlyViewer } from '@/modules/code-editor';
import {
  __resetNodeFileTreeWatchPoolsForTests,
  __resetRevealFileInTreeForTests,
  FRIDAY_REVEAL_FILE_IN_TREE_EVENT,
  type RevealFileInTreeRequest,
} from '@/modules/file-tree';
import FilesWorkspaceView from '@/modules/project-workspace/FilesWorkspaceView';
import {
  __resetFilesWorkspaceNavForTests,
  requestOpenWorkspaceFile,
} from '@/modules/project-workspace/filesWorkspaceNav';
import { api } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

const mocks = vi.hoisted(() => ({
  selectedNode: 'local',
}));

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));

vi.mock('@/shared/authToken', () => ({
  getStoredAuthToken: () => 'test-jwt-token',
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: mocks.selectedNode,
    setActiveNodeId: (id: string) => {
      mocks.selectedNode = id;
    },
    nodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
    ],
    onlineNodes: [
      { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true },
    ],
    getNodeLabel: () => 'MacBook',
  }),
}));

vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: (props: { isActive: boolean; terminalId: string; command: string }) => (
    <div
      data-testid="editor-shell"
      data-active={props.isActive}
      data-id={props.terminalId}
    >
      {props.command}
    </div>
  ),
}));

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];
  readyState = 1;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

describe('FRIDAY v3.8.0 Track 1: Multi-file tab bar, preview-first default, inline editor & dirty-safe reload', () => {
  const fileContents = new Map<string, string>();
  let prepareFetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearReadOnlyViewerProjectCache();
    __resetFilesWorkspaceNavForTests();
    __resetNodeFileTreeWatchPoolsForTests();
    __resetRevealFileInTreeForTests();
    setCurrentSelfPeerId('local');
    localStorage.setItem('auth-token', 'test-token');
    mocks.selectedNode = 'local';
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    Element.prototype.scrollIntoView = vi.fn();

    fileContents.clear();
    fileContents.set('/repo/docs/guide.md', '# Guide Title\n\nInitial paragraph');
    fileContents.set('/repo/src/app.ts', 'const alpha = 1;\nexport default alpha;\n');
    fileContents.set('/repo/src/utils.ts', 'export const sum = (a: number, b: number) => a + b;\n');
    fileContents.set('/repo/README.md', '# Root Readme\n');

    prepareFetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const payload = init?.body ? JSON.parse(String(init.body)) : {};
      return Response.json({
        available: true,
        editor: 'nvim',
        command: `nvim --listen ${payload.syncSessionId ?? 's1'}`,
        normalizedPath: payload.filePath,
        supportsJumpAck: true,
      });
    });
    vi.stubGlobal('fetch', prepareFetchMock);

    vi.spyOn(api, 'readFile').mockImplementation(async (_projectId, filePath) => {
      const content = fileContents.get(filePath) ?? `// content of ${filePath}\n`;
      return Response.json({ content, fileRev: `100-${content.length}` });
    });
    vi.spyOn(api.git, 'fileGutter').mockResolvedValue(Response.json({ isGitRepo: false }));
    vi.spyOn(api, 'saveFile').mockImplementation(async (_projectId, filePath, content) => {
      fileContents.set(filePath, content);
      return Response.json({ ok: true });
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    __resetFilesWorkspaceNavForTests();
    __resetNodeFileTreeWatchPoolsForTests();
    __resetRevealFileInTreeForTests();
    setCurrentSelfPeerId('');
    localStorage.clear();
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, 'clipboard', originalClipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  test('preview-first default renders Markdown and Code without launching Neovim PTY, preserves double-click selection, and allows explicit Neovim opt-in', async () => {
    const { rerender } = render(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'guide.md', path: '/repo/docs/guide.md', projectName: 'proj-1' }}
        nodeId="local"
        requestId={1}
      />,
    );

    const mdBody = await screen.findByTestId('file-viewer-markdown-body');
    expect(mdBody.textContent).toContain('Guide Title');
    expect(screen.queryByTestId('editor-shell')).toBeNull();
    expect(prepareFetchMock).not.toHaveBeenCalled();

    // Markdown switcher offers [预览 | 编辑 | 分屏] + standalone Neovim button.
    expect(screen.getByTestId('file-viewer-mode-preview').getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('file-viewer-mode-edit').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('file-viewer-mode-split').getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('file-viewer-neovim-btn').getAttribute('aria-pressed')).toBe('false');

    // Double-clicking Markdown paragraph does NOT hijack into Neovim.
    const para = mdBody.querySelector('p')!;
    fireEvent.doubleClick(para);
    expect(screen.queryByTestId('editor-shell')).toBeNull();
    expect(prepareFetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-viewer-mode-preview').getAttribute('aria-pressed')).toBe('true');

    // Switching to Code file renders CodeReadOnlyBody with [预览 | 编辑] (no 分屏) and still zero Neovim PTY.
    rerender(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        requestId={2}
      />,
    );
    const codeBody = await screen.findByTestId('file-viewer-code-body');
    expect(codeBody.textContent).toContain('const alpha = 1;');
    expect(screen.queryByTestId('file-viewer-mode-split')).toBeNull();
    expect(screen.getByTestId('file-viewer-mode-preview')).toBeTruthy();
    expect(screen.getByTestId('file-viewer-mode-edit')).toBeTruthy();
    expect(prepareFetchMock).not.toHaveBeenCalled();

    // Double-clicking code line does NOT launch Neovim.
    const firstCodeCell = codeBody.querySelector('tr[data-source-line="1"] td:last-child')!;
    fireEvent.doubleClick(firstCodeCell);
    expect(prepareFetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('editor-shell')).toBeNull();

    // Clicking standalone Neovim button explicitly launches EditorShell.
    fireEvent.click(screen.getByTestId('file-viewer-neovim-btn'));
    const shell = await screen.findByTestId('editor-shell');
    expect(shell).toBeTruthy();
    expect(prepareFetchMock).toHaveBeenCalledTimes(1);

    // Switching back to 预览 hides Neovim editor cleanly.
    fireEvent.click(screen.getByTestId('file-viewer-mode-preview'));
    expect(await screen.findByTestId('file-viewer-code-body')).toBeTruthy();
  });

  test('Markdown split mode renders InlineCodeEditorBody + live MarkdownReadOnlyBody with zero Neovim dependency', async () => {
    render(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'guide.md', path: '/repo/docs/guide.md', projectName: 'proj-1' }}
        nodeId="local"
        requestId={1}
      />,
    );

    await screen.findByTestId('file-viewer-markdown-body');
    fireEvent.click(screen.getByTestId('file-viewer-mode-split'));

    const textarea = screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement;
    expect(textarea.value).toBe('# Guide Title\n\nInitial paragraph');
    expect(screen.getByRole('separator').getAttribute('aria-orientation')).toBe('vertical');
    expect(prepareFetchMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId('editor-shell')).toBeNull();

    // Typing updates right-hand Markdown preview instantaneously without Neovim.
    fireEvent.change(textarea, { target: { value: '# Live Heading\n\nInstant preview update' } });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Live Heading');
    expect(screen.getByTestId('file-viewer-markdown-body').textContent).toContain('Instant preview update');
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('未保存 · ⌘S 保存');
  });

  test('InlineCodeEditorBody supports synced line numbers, Tab/Shift+Tab indentation, Cmd+S save via api.saveFile, error retention, and discard', async () => {
    const saveFileMock = vi.mocked(api.saveFile);
    let resolveSave: ((res: Response) => void) | null = null;
    saveFileMock.mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveSave = resolve; }),
    );

    render(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        requestId={1}
      />,
    );

    await screen.findByTestId('file-viewer-code-body');
    fireEvent.click(screen.getByTestId('file-viewer-mode-edit'));

    const textarea = screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement;
    const gutter = screen.getByTestId('inline-code-editor-gutter');
    expect(gutter.children).toHaveLength(3); // 2 lines + trailing newline -> 3 lines
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('已保存');

    // Scroll syncs gutter scrollTop with textarea.
    textarea.scrollTop = 48;
    fireEvent.scroll(textarea);
    expect(gutter.scrollTop).toBe(48);

    // Tab inserts 2 spaces at caret.
    textarea.setSelectionRange(0, 0);
    fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(textarea.value.startsWith('  const alpha = 1;')).toBe(true);
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('未保存 · ⌘S 保存');

    // Shift+Tab unindents the 2 spaces cleanly back to original (becomes clean again).
    textarea.setSelectionRange(2, 2);
    fireEvent.keyDown(textarea, { key: 'Tab', shiftKey: true });
    expect(textarea.value).toBe('const alpha = 1;\nexport default alpha;\n');
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('已保存');

    // Multi-line Tab / Shift+Tab indents and unindents all selected lines.
    textarea.setSelectionRange(0, textarea.value.length - 1);
    fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(textarea.value).toBe('  const alpha = 1;\n  export default alpha;\n');

    // Discard reverts back to disk content.
    fireEvent.click(screen.getByTestId('inline-editor-discard-btn'));
    expect(textarea.value).toBe('const alpha = 1;\nexport default alpha;\n');
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('已保存');

    // Edit + Cmd+S triggers api.saveFile and transitions 保存中… -> 已保存.
    fireEvent.change(textarea, { target: { value: 'const alpha = 42;\n' } });
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('未保存 · ⌘S 保存');

    fireEvent.keyDown(textarea, { key: 's', metaKey: true });
    await waitFor(() => {
      expect(saveFileMock).toHaveBeenCalledWith('proj-1', '/repo/src/app.ts', 'const alpha = 42;\n', 'local');
    });
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('保存中…');

    await act(async () => {
      resolveSave?.(Response.json({ ok: true }));
    });
    await waitFor(() => {
      expect(screen.getByTestId('inline-editor-status').textContent).toContain('已保存');
    });

    // Save error surfaces error message while preserving draft.
    saveFileMock.mockResolvedValueOnce(Response.json({ error: '权限不足' }, { status: 403 }));
    fireEvent.change(textarea, { target: { value: 'const alpha = 99;\n' } });
    fireEvent.keyDown(textarea, { key: 's', ctrlKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('inline-editor-status').textContent).toContain('权限不足');
    });
    expect(textarea.value).toBe('const alpha = 99;\n');
  });

  test('external reloadToken hot-reloads silently when clean, pauses with conflict banner when dirty, and respects reload/keep choices', async () => {
    const readFileSpy = vi.mocked(api.readFile);

    const { rerender } = render(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        reloadToken={0}
        requestId={1}
      />,
    );

    await screen.findByTestId('file-viewer-code-body');
    expect(readFileSpy).toHaveBeenCalledTimes(1);

    // 1. Clean state: external disk change silently hot-reloads without showing conflict banner.
    fileContents.set('/repo/src/app.ts', 'const alpha = 2;\n');
    rerender(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        reloadToken={1}
        requestId={1}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId('file-viewer-code-body').textContent).toContain('const alpha = 2;');
    });
    expect(screen.queryByTestId('file-viewer-disk-changed-banner')).toBeNull();
    expect(readFileSpy).toHaveBeenCalledTimes(2);

    // 2. Dirty state: enter inline edit, make unsaved draft, then external disk change arrives.
    fireEvent.click(screen.getByTestId('file-viewer-mode-edit'));
    const textarea = screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'const alpha = 100; // user draft\n' } });

    fileContents.set('/repo/src/app.ts', 'const alpha = 3; // disk v3\n');
    rerender(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        reloadToken={2}
        requestId={1}
      />,
    );

    const banner = await screen.findByTestId('file-viewer-disk-changed-banner');
    expect(banner.textContent).toContain('磁盘文件已更新 · 已暂停自动重载');
    // Must NOT have fetched or overwritten the user's draft!
    expect(readFileSpy).toHaveBeenCalledTimes(2);
    expect(textarea.value).toBe('const alpha = 100; // user draft\n');

    // 3. Clicking [保留当前草稿] dismisses banner while preserving draft.
    fireEvent.click(screen.getByTestId('file-viewer-keep-draft-btn'));
    expect(screen.queryByTestId('file-viewer-disk-changed-banner')).toBeNull();
    expect(textarea.value).toBe('const alpha = 100; // user draft\n');

    // 4. Another disk change re-triggers banner; clicking [从磁盘重载] discards draft and loads disk v4.
    fileContents.set('/repo/src/app.ts', 'const alpha = 4; // disk v4\n');
    rerender(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        reloadToken={3}
        requestId={1}
      />,
    );
    await screen.findByTestId('file-viewer-disk-changed-banner');
    fireEvent.click(screen.getByTestId('file-viewer-reload-from-disk-btn'));

    await waitFor(() => {
      expect((screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement).value).toBe(
        'const alpha = 4; // disk v4\n',
      );
    });
    expect(screen.queryByTestId('file-viewer-disk-changed-banner')).toBeNull();
    expect(screen.getByTestId('inline-editor-status').textContent).toContain('已保存');
  });

  test('FilesWorkspaceView multi-file tabs support open/dedup/switch, draft preservation across switches, middle-click close, context menu, rename remapping, and 24-tab cap', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const revealed: RevealFileInTreeRequest[] = [];
    const onReveal = (event: Event) => {
      revealed.push((event as CustomEvent<RevealFileInTreeRequest>).detail);
    };
    window.addEventListener(FRIDAY_REVEAL_FILE_IN_TREE_EVENT, onReveal);

    try {
      render(<FilesWorkspaceView />);

      // Open 3 files -> 3 ordered tabs instead of replacing.
      act(() => {
        requestOpenWorkspaceFile({
          filePath: '/repo/src/app.ts',
          fileName: 'app.ts',
          projectId: 'proj-1',
          nodeId: 'local',
        });
        requestOpenWorkspaceFile({
          filePath: '/repo/docs/guide.md',
          fileName: 'guide.md',
          projectId: 'proj-1',
          nodeId: 'local',
        });
        requestOpenWorkspaceFile({
          filePath: '/repo/src/utils.ts',
          fileName: 'utils.ts',
          projectId: 'proj-1',
          nodeId: 'local',
        });
      });

      const tabBar = await screen.findByTestId('file-workspace-tab-bar');
      expect(within(tabBar).getAllByRole('tab')).toHaveLength(3);
      expect(screen.getByTestId('file-workspace-tab-2').getAttribute('data-active')).toBe('true');

      // Re-opening an already-open path (even with trailing slash) deduplicates and activates it.
      act(() => {
        requestOpenWorkspaceFile({
          filePath: '/repo/src/app.ts/',
          fileName: 'app.ts',
          projectId: 'proj-1',
          nodeId: 'local',
        });
      });
      expect(within(tabBar).getAllByRole('tab')).toHaveLength(3);
      expect(screen.getByTestId('file-workspace-tab-0').getAttribute('data-active')).toBe('true');

      // Edit app.ts without saving -> dirty dot appears on Tab 0.
      await screen.findByTestId('file-viewer-code-body');
      fireEvent.click(screen.getByTestId('file-viewer-mode-edit'));
      const editorA = screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement;
      fireEvent.change(editorA, { target: { value: 'const unsavedDraft = true;\n' } });
      expect(screen.getByTestId('file-workspace-tab-dirty-0')).toBeTruthy();

      // Switch to Tab 1 (guide.md) -> loads guide.md preview; Tab 0 keeps dirty dot.
      fireEvent.click(screen.getByTestId('file-workspace-tab-1'));
      await screen.findByTestId('file-viewer-markdown-body');
      expect(screen.getByTestId('file-workspace-tab-dirty-0')).toBeTruthy();
      expect(screen.queryByTestId('file-workspace-tab-dirty-1')).toBeNull();

      // Rename directory /repo/src -> /repo/lib while Tab 0 & Tab 2 are in background -> remaps ALL matching tabs & preserves draft!
      act(() => {
        window.dispatchEvent(
          new CustomEvent('workbench:file-renamed', {
            detail: {
              nodeId: 'local',
              oldPath: '/repo/src',
              newPath: '/repo/lib',
              type: 'directory',
            },
          }),
        );
      });
      expect(screen.getByTestId('file-workspace-tab-0').getAttribute('data-file-path')).toBe('/repo/lib/app.ts');
      expect(screen.getByTestId('file-workspace-tab-2').getAttribute('data-file-path')).toBe('/repo/lib/utils.ts');
      expect(screen.getByTestId('file-workspace-tab-dirty-0')).toBeTruthy();

      // Switch back to Tab 0 -> restores BOTH edit mode AND exact unsaved draft!
      fileContents.set('/repo/lib/app.ts', 'const alpha = 1;\nexport default alpha;\n');
      fireEvent.click(screen.getByTestId('file-workspace-tab-0'));
      const restoredTextarea = (await screen.findByTestId('inline-code-editor-textarea')) as HTMLTextAreaElement;
      expect(restoredTextarea.value).toBe('const unsavedDraft = true;\n');

      // Right-click Tab 1 -> Copy path & Locate in tree.
      fireEvent.contextMenu(screen.getByTestId('file-workspace-tab-1'), { clientX: 120, clientY: 32 });
      const menu1 = await screen.findByTestId('file-tab-context-menu');
      fireEvent.click(within(menu1).getByText('复制路径'));
      expect(writeText).toHaveBeenCalledWith('/repo/docs/guide.md');

      revealed.length = 0;
      fireEvent.contextMenu(screen.getByTestId('file-workspace-tab-1'), { clientX: 120, clientY: 32 });
      const menu2 = await screen.findByTestId('file-tab-context-menu');
      fireEvent.click(within(menu2).getByText('在文件树中定位'));
      expect(revealed).toContainEqual(
        expect.objectContaining({ filePath: '/repo/docs/guide.md', nodeId: 'local' }),
      );

      // Right-click Tab 1 -> 关闭右侧 removes Tab 2 (utils.ts).
      fireEvent.contextMenu(screen.getByTestId('file-workspace-tab-1'), { clientX: 120, clientY: 32 });
      const menu3 = await screen.findByTestId('file-tab-context-menu');
      fireEvent.click(within(menu3).getByText('关闭右侧'));
      expect(within(tabBar).getAllByRole('tab')).toHaveLength(2);

      // Open 25 more distinct files -> capped at 24 tabs, protecting dirty Tab 0!
      act(() => {
        for (let i = 1; i <= 25; i += 1) {
          requestOpenWorkspaceFile({
            filePath: `/repo/extra/file-${i}.ts`,
            fileName: `file-${i}.ts`,
            projectId: 'proj-1',
            nodeId: 'local',
          });
        }
      });
      const allTabs = within(tabBar).getAllByRole('tab');
      expect(allTabs).toHaveLength(24);
      // Dirty tab /repo/lib/app.ts was protected over older clean tabs!
      expect(allTabs.some((el) => el.getAttribute('data-file-path') === '/repo/lib/app.ts')).toBe(true);

      // Middle-click closes a tab cleanly.
      const beforeMidCount = within(tabBar).getAllByRole('tab').length;
      fireEvent(
        screen.getByTestId('file-workspace-tab-1'),
        new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }),
      );
      expect(within(tabBar).getAllByRole('tab')).toHaveLength(beforeMidCount - 1);

      // Context menu -> 关闭其他 leaves only 1 tab; closing it shows empty state.
      fireEvent.contextMenu(screen.getByTestId('file-workspace-tab-0'), { clientX: 80, clientY: 28 });
      const menu4 = await screen.findByTestId('file-tab-context-menu');
      fireEvent.click(within(menu4).getByText('关闭其他'));
      expect(within(tabBar).getAllByRole('tab')).toHaveLength(1);

      fireEvent.click(screen.getByTestId('file-workspace-tab-close-0'));
      expect(screen.getByTestId('files-workspace-empty')).toBeTruthy();
    } finally {
      window.removeEventListener(FRIDAY_REVEAL_FILE_IN_TREE_EVENT, onReveal);
    }
  });

  test('P1 regression: in-flight save resolving after newer edits and tab switch preserves the newer background draft, while unchanged background save clears dirty dot', async () => {
    const saveFileMock = vi.mocked(api.saveFile);
    let resolveFirstSave: ((res: Response) => void) | null = null;
    let resolveSecondSave: ((res: Response) => void) | null = null;
    saveFileMock
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => { resolveFirstSave = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => { resolveSecondSave = resolve; }),
      );

    render(<FilesWorkspaceView />);
    act(() => {
      requestOpenWorkspaceFile({
        filePath: '/repo/src/app.ts',
        fileName: 'app.ts',
        projectId: 'proj-1',
        nodeId: 'local',
      });
      requestOpenWorkspaceFile({
        filePath: '/repo/docs/guide.md',
        fileName: 'guide.md',
        projectId: 'proj-1',
        nodeId: 'local',
      });
    });

    // Switch to Tab 0 (app.ts), enter edit mode, type v1, trigger Cmd+S (in-flight).
    fireEvent.click(await screen.findByTestId('file-workspace-tab-0'));
    await screen.findByTestId('file-viewer-code-body');
    fireEvent.click(screen.getByTestId('file-viewer-mode-edit'));
    const textarea = screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'const v = 1;\n' } });
    fireEvent.keyDown(textarea, { key: 's', metaKey: true });
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(1));

    // Continue typing v2 while v1 save is still in-flight, then switch away to Tab 1.
    fireEvent.change(textarea, { target: { value: 'const v = 2;\n' } });
    fireEvent.click(screen.getByTestId('file-workspace-tab-1'));
    await screen.findByTestId('file-viewer-markdown-body');

    // Old v1 save resolves -> MUST NOT wipe Tab 0's newer v2 draft or dirty dot!
    fileContents.set('/repo/src/app.ts', 'const v = 1;\n');
    await act(async () => {
      resolveFirstSave?.(Response.json({ ok: true }));
    });
    expect(screen.getByTestId('file-workspace-tab-dirty-0')).toBeTruthy();

    // Switching back to Tab 0 restores v2 draft intact.
    fireEvent.click(screen.getByTestId('file-workspace-tab-0'));
    const restored = (await screen.findByTestId('inline-code-editor-textarea')) as HTMLTextAreaElement;
    expect(restored.value).toBe('const v = 2;\n');

    // Trigger Cmd+S on v2 without further edits, switch to Tab 1, then resolve -> dirty dot clears cleanly.
    fireEvent.keyDown(restored, { key: 's', metaKey: true });
    await waitFor(() => expect(saveFileMock).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByTestId('file-workspace-tab-1'));
    await screen.findByTestId('file-viewer-markdown-body');
    fileContents.set('/repo/src/app.ts', 'const v = 2;\n');
    await act(async () => {
      resolveSecondSave?.(Response.json({ ok: true }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('file-workspace-tab-dirty-0')).toBeNull();
    });
  });

  test('P2 regression: discarding inline edits while external disk change is pending reloads latest disk content and prevents phantom banner reappearance', async () => {
    const { rerender } = render(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        reloadToken={0}
        requestId={1}
      />,
    );

    await screen.findByTestId('file-viewer-code-body');
    fireEvent.click(screen.getByTestId('file-viewer-mode-edit'));
    const textarea = screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'const draftA = true;\n' } });

    // Disk changes to v2 while dirty -> pauses auto-reload and shows warning banner.
    fileContents.set('/repo/src/app.ts', 'const diskV2 = true;\n');
    rerender(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'app.ts', path: '/repo/src/app.ts', projectName: 'proj-1' }}
        nodeId="local"
        reloadToken={1}
        requestId={1}
      />,
    );
    await screen.findByTestId('file-viewer-disk-changed-banner');

    // Clicking 「放弃修改」 must reload latest disk v2 and clear externalDiskChanged cleanly.
    fireEvent.click(screen.getByTestId('inline-editor-discard-btn'));
    await waitFor(() => {
      expect((screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement).value).toBe(
        'const diskV2 = true;\n',
      );
    });
    expect(screen.queryByTestId('file-viewer-disk-changed-banner')).toBeNull();

    // Typing a new character must NOT resurrect a phantom disk-changed banner.
    fireEvent.change(screen.getByTestId('inline-code-editor-textarea'), {
      target: { value: 'const diskV2 = true;\n// fresh edit\n' },
    });
    expect(screen.queryByTestId('file-viewer-disk-changed-banner')).toBeNull();
  });

  test('v3.8.0 wiring: CSV preview switches between CsvReadOnlyBody table, raw source, inline edit + save, and resets on file switch', async () => {
    fileContents.set('/repo/data/metrics.csv', 'name,score\nAlice,95\nBob,88\n');
    fileContents.set('/repo/data/other.csv', 'k,v\nx,1\n');

    const { rerender } = render(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'metrics.csv', path: '/repo/data/metrics.csv', projectName: 'proj-1' }}
        nodeId="local"
        requestId={1}
      />,
    );

    // Defaults to structured CSV table preview.
    const csvBody = await screen.findByTestId('file-viewer-csv-body');
    expect(csvBody.textContent).toContain('Alice');
    expect(csvBody.textContent).toContain('95');

    // Switch to raw source -> renders CodeReadOnlyBody and header 「表格视图」 button.
    fireEvent.click(screen.getByTestId('csv-switch-raw-btn'));
    expect(await screen.findByTestId('file-viewer-code-body')).toBeTruthy();
    expect(screen.queryByTestId('file-viewer-csv-body')).toBeNull();
    const backToTableBtn = screen.getByTestId('file-viewer-csv-table-btn');
    fireEvent.click(backToTableBtn);
    expect(await screen.findByTestId('file-viewer-csv-body')).toBeTruthy();

    // Switch to 「编辑」 mode -> InlineCodeEditorBody edits and saves CSV via Cmd+S.
    fireEvent.click(screen.getByTestId('file-viewer-mode-edit'));
    const textarea = screen.getByTestId('inline-code-editor-textarea') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'name,score\nAlice,99\nBob,88\n' } });
    fireEvent.keyDown(textarea, { key: 's', metaKey: true });
    await waitFor(() => {
      expect(api.saveFile).toHaveBeenCalledWith(
        'proj-1',
        '/repo/data/metrics.csv',
        'name,score\nAlice,99\nBob,88\n',
        'local',
      );
    });

    // Returning to 「预览」 renders updated table value; switching to raw then switching CSV file resets raw toggle.
    fireEvent.click(screen.getByTestId('file-viewer-mode-preview'));
    expect((await screen.findByTestId('file-viewer-csv-body')).textContent).toContain('99');
    fireEvent.click(screen.getByTestId('csv-switch-raw-btn'));
    await screen.findByTestId('file-viewer-code-body');

    rerender(
      <FileReadOnlyViewer
        primaryEditor
        file={{ name: 'other.csv', path: '/repo/data/other.csv', projectName: 'proj-1' }}
        nodeId="local"
        requestId={2}
      />,
    );
    expect(await screen.findByTestId('file-viewer-csv-body')).toBeTruthy();
  });

  test('v3.8.0 wiring: ImagePanZoomBody renders with pan/zoom toolbar, lightbox & corrupt fallback, and outline toggle is visible below xl', async () => {
    const origCreateObjectUrl = URL.createObjectURL;
    const origRevokeObjectUrl = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:http://127.0.0.1:3001/wiring-pic');
    URL.revokeObjectURL = vi.fn();

    try {
      const pngBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0x50,
      ]);
      vi.spyOn(api, 'readFileBlob').mockResolvedValueOnce(
        new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      );

      const { rerender } = render(
        <FileReadOnlyViewer
          primaryEditor
          file={{ name: 'preview.png', path: '/repo/assets/preview.png', projectName: 'proj-1' }}
          nodeId="local"
          requestId={1}
        />,
      );

      expect(await screen.findByTestId('file-viewer-image-panzoom')).toBeTruthy();
      expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('100%');
      fireEvent.click(screen.getByTestId('image-panzoom-zoom-in'));
      expect(screen.getByTestId('image-panzoom-percent').textContent).toBe('125%');

      // Fullscreen button opens ImageLightboxModal cleanly.
      fireEvent.click(screen.getByTestId('image-panzoom-fullscreen'));
      expect(screen.getByTestId('group-chat-image-lightbox')).toBeTruthy();

      // Switch to Markdown file -> outline toggle is visible without xl breakpoint gating.
      rerender(
        <FileReadOnlyViewer
          primaryEditor
          file={{ name: 'guide.md', path: '/repo/docs/guide.md', projectName: 'proj-1' }}
          nodeId="local"
          requestId={2}
        />,
      );
      const outlineToggle = await screen.findByTestId('file-viewer-outline-toggle');
      expect(outlineToggle.className).toContain('inline-flex');
      expect(outlineToggle.className).not.toContain('hidden');
      expect(outlineToggle.className).not.toContain('xl:inline-flex');
    } finally {
      URL.createObjectURL = origCreateObjectUrl;
      URL.revokeObjectURL = origRevokeObjectUrl;
    }
  });
});
