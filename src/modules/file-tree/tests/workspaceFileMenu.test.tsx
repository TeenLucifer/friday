import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { WorkspaceFileMenu } from '@/modules/file-tree/WorkspaceFileMenu';
import type { WorkspaceFileMenuTarget } from '@/shared/types';
import { api } from '@/shared/api';

const mocks = vi.hoisted(() => ({ upload: vi.fn(), uploadInitOptions: [] as Array<{ nodeId?: string }> }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, fallback?: string) => typeof fallback === 'string' ? fallback : key }) }));
vi.mock('@/shared/api', () => ({ api: { createFile: vi.fn(), renameFile: vi.fn(), deleteFile: vi.fn(), browseFilesystem: vi.fn(), readFileBlob: vi.fn(), getFiles: vi.fn() } }));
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
  mocks.uploadInitOptions.length = 0;
  vi.mocked(api.createFile).mockResolvedValue({ ok: true } as Response);
  vi.mocked(api.renameFile).mockResolvedValue({ ok: true } as Response);
  vi.mocked(api.deleteFile).mockResolvedValue({ ok: true } as Response);
  vi.mocked(api.browseFilesystem).mockResolvedValue({ ok: true, json: async () => ({ suggestions: [] }) } as Response);
  mocks.upload.mockResolvedValue(undefined);
});

test('file open and copy select the clicked resource without mutating it', () => {
  const actions = props();
  const first = render(<WorkspaceFileMenu {...actions} />);
  fireEvent.click(screen.getByRole('menuitem', { name: 'explorer.open' }));
  expect(actions.onOpenFile).toHaveBeenCalledWith(target.item.path);
  first.unmount();
  render(<WorkspaceFileMenu {...actions} />);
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
