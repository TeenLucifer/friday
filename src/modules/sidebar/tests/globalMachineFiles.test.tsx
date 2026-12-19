import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, expect, test, vi } from 'vitest';

import SidebarFilesPanel from '@/modules/sidebar/SidebarFilesPanel';

const state = vi.hoisted(() => ({
  selected: 'mac', online: true, create: vi.fn(), list: vi.fn(), open: vi.fn(), switchNode: vi.fn(),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    activeNodeId: state.selected, selfPeerId: 'mac', getNodeLabel: (id: string) => id,
    setActiveNodeId: state.switchNode, nodes: [{ id: 'mac', isLocal: true }, { id: 'win', isLocal: false }],
  }),
  isNodeOnline: (node?: { isLocal: boolean }) => node?.isLocal || Boolean(node && state.online),
}));
vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    workbenchRoot: '/local', workbenchProjectId: 'mac-root',
    getNodeSnapshot: (id: string) => id === 'win' ? { workbenchRoot: 'D:\\work', workbenchProjectId: 'win-root' } : {},
    workspaceActions: { openTaskFile: state.open },
  }),
}));
vi.mock('@/modules/project-workspace', () => ({
  FRIDAY_ACTIVE_FILE_CHANGED_EVENT: 'friday:active-file-changed', getActiveWorkspaceFile: () => null,
}));
vi.mock('@/modules/file-tree', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    canonicalFilePathKey: (path: string) => path,
    stripMacPrivateAlias: (path: string) => path,
  };
});
vi.mock('@/modules/sidebar/SidebarProjectTree', () => ({
  default: (props: { uploadRootPath: string }) => <div>{props.uploadRootPath}</div>,
}));
vi.mock('@/modules/sidebar/SidebarProjectItem', () => ({ default: () => null }));
vi.mock('@/modules/sidebar/SidebarFileIcon', () => ({ default: () => null }));
vi.mock('@/shared/api', () => ({ api: { getFiles: state.list, createFolder: state.create } }));

const panel = (nonce: number, query = '') => (
  <SidebarFilesPanel projects={[]} searchQuery={query} directoryRefreshVersion={0} collapseAllNonce={0}
    createFolderRequestNonce={nonce} t={vi.fn() as unknown as TFunction} />
);
afterEach(() => {
  cleanup();
  state.online = true;
  state.selected = 'mac';
  vi.clearAllMocks();
});

test('folder drafts belong to the selected machine, late editor events never change it, offline never opens local tree', async () => {
  const { rerender } = render(panel(0));
  rerender(panel(1));
  fireEvent.change(screen.getByLabelText('新建文件夹名称'), { target: { value: 'local-draft' } });
  state.selected = 'win';
  rerender(panel(1));
  expect(screen.queryByLabelText('新建文件夹名称')).toBeNull();
  expect(screen.getByText('D:\\work')).toBeTruthy();
  act(() => { window.dispatchEvent(new CustomEvent('friday:active-file-changed', {
    detail: { nodeId: 'mac', filePath: '/local/old' },
  })); });
  expect(state.switchNode).not.toHaveBeenCalled();
  rerender(panel(2));
  const field = screen.getByLabelText('新建文件夹名称') as HTMLInputElement;
  expect(field.value).toBe('');
  state.create.mockResolvedValue(new Response('{}'));
  fireEvent.change(field, { target: { value: 'remote' } });
  await act(async () => { fireEvent.keyDown(field, { key: 'Enter' }); });
  expect(state.create).toHaveBeenCalledExactlyOnceWith('D:\\work\\remote', 'win');
  state.online = false;
  rerender(panel(3, 'search'));
  expect(screen.getByTestId('sidebar-files-offline')).toBeTruthy();
  expect(screen.queryByText('/local')).toBeNull();
  expect(state.list).not.toHaveBeenCalled();
});

test('old file index responses cannot replace the active search results', async () => {
  let finish!: (value: Response) => void;
  const late = new Promise<Response>((resolve) => { finish = resolve; });
  const files = (name: string) => Response.json([{ name, path: name, type: 'file' }]);
  state.list.mockImplementation((id) => id === 'mac-root' ? late : Promise.resolve(files('remote.md')));
  const { rerender } = render(panel(0, 'md'));
  state.selected = 'win';
  rerender(panel(0, 'md'));
  await screen.findByText('remote.md');
  await act(async () => finish(files('local.md')));
  expect(screen.queryByText('local.md')).toBeNull();
  fireEvent.click(screen.getByText('remote.md'));
  expect(state.open).toHaveBeenCalledExactlyOnceWith('remote.md', 'win');
});
