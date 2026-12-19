import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { WorkspaceFileMenu } from '@/modules/file-tree/WorkspaceFileMenu';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkspaceFileMenuTarget } from '@/shared/types';
import { api } from '@/shared/api';

const mocks = vi.hoisted(() => ({ upload: vi.fn(), uploadInitOptions: [] as Array<{ nodeId?: string }> }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback?: string) => typeof fallback === 'string' ? fallback : key }) }));
vi.mock('@/shared/api', () => ({
  readApiErrorMessage: (body: unknown) =>
    body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string'
      ? (body as { error: string }).error
      : null,
  api: {
    createFile: vi.fn(),
    renameFile: vi.fn(),
    deleteFile: vi.fn(),
    browseFilesystem: vi.fn(),
    readFileBlob: vi.fn(),
    getFiles: vi.fn(),
    fileTree: {
      revealInFileManager: vi.fn(),
      getHtmlPreviewUrl: vi.fn(
        (projectId: string, filePath: string, nodeId?: string) =>
          `${nodeId ? `/api/nodes/${encodeURIComponent(nodeId)}/proxy` : ''}/api/file-tree/projects/${encodeURIComponent(projectId)}/files/html-preview?path=${encodeURIComponent(filePath)}`,
      ),
    },
  },
}));
vi.mock('@/modules/file-tree/hooks/useFileTreeUpload', () => ({
  useFileTreeUpload: (options: { nodeId?: string }) => {
    mocks.uploadInitOptions.push(options);
    return { uploadFiles: mocks.upload, operationLoading: false };
  },
}));
const target: WorkspaceFileMenuTarget = { item: { path: 'D:/repo/src/file.bin', name: 'file.bin', type: 'file' }, project: { projectId: 'project', fullPath: 'D:/repo', displayName: 'repo' }, isProjectRoot: false, x: 40, y: 50, key: 1 };
const props = () => ({ target, onClose: vi.fn(), onRefresh: vi.fn(), onOpenFile: vi.fn(), onCollapseAll: vi.fn(), clipboard: null, onCopyFile: vi.fn() });
beforeEach(() => {
  vi.clearAllMocks();
  setCurrentSelfPeerId('node-mac');
  mocks.uploadInitOptions.length = 0;
  vi.mocked(api.createFile).mockResolvedValue({ ok: true } as Response);
  vi.mocked(api.renameFile).mockResolvedValue({ ok: true } as Response);
  vi.mocked(api.deleteFile).mockResolvedValue({ ok: true } as Response);
  vi.mocked(api.browseFilesystem).mockResolvedValue({ ok: true, json: async () => ({ suggestions: [] }) } as Response);
  vi.mocked(api.fileTree.revealInFileManager).mockResolvedValue({ ok: true, json: async () => ({ ok: true }) } as Response);
  mocks.upload.mockResolvedValue(undefined);
});
afterEach(() => {
  setCurrentSelfPeerId('');
});

test('menu omits redundant open/refresh entries and copy selects the clicked resource without mutating it', () => {
  const actions = props();
  render(<WorkspaceFileMenu {...actions} />);
  expect(screen.queryByRole('menuitem', { name: 'explorer.open' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'actions.refresh' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.copyFile' }));
  expect(actions.onCopyFile).toHaveBeenCalledWith({ projectId: 'project', path: target.item.path, name: 'file.bin' });
  expect(api.deleteFile).not.toHaveBeenCalled();
});

test('new files use the clicked file parent, and a successful mutation refreshes the explorer', async () => {
  const actions = props();
  render(<WorkspaceFileMenu {...actions} />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.newFile' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new.md' } });
  fireEvent.click(screen.getByRole('button', { name: 'actions.save' }));
  await waitFor(() => expect(api.createFile).toHaveBeenCalledWith('project', { path: 'D:/repo/src', type: 'file', name: 'new.md' }));
  await waitFor(() => expect(actions.onRefresh).toHaveBeenCalled());
});

test('disk deletion requires confirmation; project-root removal stays a workspace action', async () => {
  const actions = props();
  const first = render(<WorkspaceFileMenu {...actions} />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.delete' }));
  expect(api.deleteFile).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'explorer.delete' }));
  await waitFor(() => expect(api.deleteFile).toHaveBeenCalledWith('project', { path: target.item.path, type: 'file' }));
  first.unmount();
  const remove = vi.fn();
  render(<WorkspaceFileMenu {...actions} target={{ ...target, isProjectRoot: true, item: { name: 'repo', path: 'D:/repo', type: 'directory' } }} onRemoveProject={remove} />);
  expect(screen.queryByRole('menuitem', { name: 'explorer.delete' })).toBeNull();
  fireEvent.click(screen.getByRole('menuitem', { name: 'projects.deleteProject' }));
  expect(remove).toHaveBeenCalledWith(target.project);
  expect(api.deleteFile).toHaveBeenCalledTimes(1);
});

test('paste refuses an existing destination rather than overwriting it', async () => {
  vi.mocked(api.browseFilesystem).mockResolvedValue({ ok: true, json: async () => ({ suggestions: [{ name: 'file copy.bin' }] }) } as Response);
  render(<WorkspaceFileMenu {...props()} clipboard={{ projectId: 'source', path: 'D:/source/file.bin', name: 'file.bin' }} />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.pasteFile' }));
  fireEvent.click(screen.getByRole('button', { name: 'actions.save' }));
  await screen.findByRole('alert');
  expect(api.readFileBlob).not.toHaveBeenCalled();
  expect(mocks.upload).not.toHaveBeenCalled();
});

test('paste transfers raw binary bytes to the destination project and leaves the source alone', async () => {
  vi.mocked(api.readFileBlob).mockResolvedValue({ ok: true, blob: async () => new Blob([new Uint8Array([0, 255, 128, 45])], { type: 'application/octet-stream' }) } as Response);
  render(<WorkspaceFileMenu {...props()} clipboard={{ projectId: 'source', path: 'D:/source/file.bin', name: 'file.bin' }} />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.pasteFile' }));
  fireEvent.click(screen.getByRole('button', { name: 'actions.save' }));
  await waitFor(() => expect(mocks.upload).toHaveBeenCalled());
  const file = mocks.upload.mock.calls[0][0][0] as File;
  expect(file.name).toBe('file copy.bin');
  const bytes = await new Promise<ArrayBuffer>((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.readAsArrayBuffer(file); });
  expect([...new Uint8Array(bytes)]).toEqual([0, 255, 128, 45]);
  expect(mocks.upload.mock.calls[0][1]).toBe('D:/repo/src');
  expect(api.deleteFile).not.toHaveBeenCalled();
});

test('WorkspaceFileMenu forwards remote nodeId to create, rename, delete, download, paste, and upload hooks', async () => {
  vi.mocked(api.getFiles).mockResolvedValue({ ok: true, json: async () => [] } as Response);
  vi.mocked(api.readFileBlob).mockResolvedValue({ ok: true, blob: async () => new Blob(['hi']) } as Response);

  // 1. Create file on remote node forwards nodeId="node-win".
  const first = render(<WorkspaceFileMenu {...props()} nodeId="node-win" />);
  expect(mocks.uploadInitOptions.some((opt) => opt.nodeId === 'node-win')).toBe(true);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.newFile' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'remote.ts' } });
  fireEvent.click(screen.getByRole('button', { name: 'actions.save' }));
  await waitFor(() =>
    expect(api.createFile).toHaveBeenCalledWith(
      'project',
      { path: 'D:/repo/src', type: 'file', name: 'remote.ts' },
      'node-win',
    ),
  );
  first.unmount();

  // 2. Rename file on remote node forwards nodeId="node-win".
  const second = render(<WorkspaceFileMenu {...props()} nodeId="node-win" />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.rename' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'renamed.bin' } });
  fireEvent.click(screen.getByRole('button', { name: 'actions.save' }));
  await waitFor(() =>
    expect(api.renameFile).toHaveBeenCalledWith(
      'project',
      { oldPath: target.item.path, newName: 'renamed.bin' },
      'node-win',
    ),
  );
  second.unmount();

  // 3. Delete file on remote node forwards nodeId="node-win".
  const third = render(<WorkspaceFileMenu {...props()} nodeId="node-win" />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.delete' }));
  fireEvent.click(screen.getByRole('button', { name: 'explorer.delete' }));
  await waitFor(() =>
    expect(api.deleteFile).toHaveBeenCalledWith(
      'project',
      { path: target.item.path, type: 'file' },
      'node-win',
    ),
  );
  third.unmount();

  // 4. Paste on remote node forwards nodeId="node-win" to browseFilesystem and readFileBlob.
  render(
    <WorkspaceFileMenu
      {...props()}
      nodeId="node-win"
      clipboard={{ projectId: 'source', path: 'D:/source/file.bin', name: 'file.bin' }}
    />,
  );
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.pasteFile' }));
  fireEvent.click(screen.getByRole('button', { name: 'actions.save' }));
  await waitFor(() => expect(api.browseFilesystem).toHaveBeenCalledWith('D:/repo/src', true, 'node-win'));
  await waitFor(() => expect(api.readFileBlob).toHaveBeenCalledWith('source', 'D:/source/file.bin', {}, 'node-win'));
});

test('v3.5.20 shows OS file manager reveal only on local node, shows HTML browser preview only for .html/.htm, and triggers onLocateInTree', async () => {
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const locateSpy = vi.fn();

  try {
    // 1. Local non-HTML file: shows OS reveal, hides HTML browser preview, supports locate-in-tree.
    const actions = props();
    const localNonHtml = render(<WorkspaceFileMenu {...actions} nodeId="node-mac" onLocateInTree={locateSpy} />);
    expect(screen.queryByTestId('workspace-menu-preview-html-browser')).toBeNull();
    const locateBtn = screen.getByTestId('workspace-menu-locate-in-tree');
    fireEvent.click(locateBtn);
    expect(locateSpy).toHaveBeenCalledWith(target.item.path, 'file');
    localNonHtml.unmount();

    // 2. Local HTML file: shows both OS reveal and HTML browser preview; clicking OS reveal invokes revealInFileManager.
    const htmlTarget: WorkspaceFileMenuTarget = {
      ...target,
      item: { path: '/Users/dev/repo/report.html', name: 'report.html', type: 'file' },
      project: { projectId: 'project', fullPath: '/Users/dev/repo', displayName: 'repo' },
    };
    const localHtml = render(<WorkspaceFileMenu {...props()} target={htmlTarget} nodeId="node-mac" />);
    const revealBtn = screen.getByTestId('workspace-menu-reveal-os');
    expect(revealBtn.textContent).toMatch(/在\s*(Finder|资源管理器|文件管理器)\s*中显示/);
    fireEvent.click(revealBtn);
    await waitFor(() =>
      expect(api.fileTree.revealInFileManager).toHaveBeenCalledWith({
        path: '/Users/dev/repo/report.html',
        type: 'file',
        projectId: 'project',
      }),
    );
    localHtml.unmount();

    // 3. Remote HTML file (`node-win`): HIDES OS reveal completely, but KEEPS HTML browser preview pointing at remote proxy URL.
    const remoteHtml = render(<WorkspaceFileMenu {...props()} target={htmlTarget} nodeId="node-win" />);
    expect(screen.queryByTestId('workspace-menu-reveal-os')).toBeNull();
    const browserPreviewBtn = screen.getByTestId('workspace-menu-preview-html-browser');
    fireEvent.click(browserPreviewBtn);
    expect(api.fileTree.getHtmlPreviewUrl).toHaveBeenCalledWith('project', '/Users/dev/repo/report.html', 'node-win');
    expect(openSpy).toHaveBeenCalledWith(
      expect.stringContaining('/api/nodes/node-win/proxy/api/file-tree/projects/project/files/html-preview?path='),
      '_blank',
      'noopener,noreferrer',
    );
    remoteHtml.unmount();

    // 4. Local directory shows "打开" wording for OS reveal.
    const dirTarget: WorkspaceFileMenuTarget = {
      ...target,
      item: { path: '/Users/dev/repo/src', name: 'src', type: 'directory' },
    };
    const localDir = render(<WorkspaceFileMenu {...props()} target={dirTarget} nodeId="node-mac" />);
    expect(screen.getByTestId('workspace-menu-reveal-os').textContent).toMatch(/在\s*(Finder|资源管理器|文件管理器)\s*中打开/);
    localDir.unmount();
  } finally {
    openSpy.mockRestore();
  }
});
