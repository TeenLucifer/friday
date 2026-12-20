import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, expect, test, vi } from 'vitest';

import SidebarFilesPanel from '@/modules/sidebar/SidebarFilesPanel';

const state = vi.hoisted(() => ({
  selected: 'mac',
  online: true,
  isLegacyWorkbench: true,
  workbenchRoot: '/local',
  tasksRoot: '/Users/dev/.friday/tasks',
  agentsRoot: '/Users/dev/.friday/agents',
  mountedFolders: [] as Array<{
    path: string;
    name: string;
    exists: boolean;
    projectId: string;
    taskId: string;
    taskTitle: string;
  }>,
  winIsLegacyWorkbench: true,
  winWorkbenchRoot: 'D:\\work',
  winTasksRoot: 'D:\\work\\tasks',
  winAgentsRoot: 'D:\\work\\agents',
  winMountedFolders: [] as Array<{
    path: string;
    name: string;
    exists: boolean;
    projectId: string;
    taskId: string;
    taskTitle: string;
  }>,
  create: vi.fn(),
  list: vi.fn(),
  open: vi.fn(),
  switchNode: vi.fn(),
  requestOpenFolderPicker: vi.fn(),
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
    workbenchRoot: state.workbenchRoot,
    workbenchProjectId: 'mac-root',
    isLegacyWorkbench: state.isLegacyWorkbench,
    tasksRoot: state.tasksRoot,
    agentsRoot: state.agentsRoot,
    mountedFolders: state.mountedFolders,
    isLoading: false,
    requestOpenFolderPicker: state.requestOpenFolderPicker,
    getNodeSnapshot: (id: string) =>
      id === 'win'
        ? {
            workbenchRoot: state.winWorkbenchRoot,
            workbenchProjectId: 'win-root',
            isLegacyWorkbench: state.winIsLegacyWorkbench,
            tasksRoot: state.winTasksRoot,
            agentsRoot: state.winAgentsRoot,
            mountedFolders: state.winMountedFolders,
            isLoading: false,
          }
        : {
            workbenchRoot: state.workbenchRoot,
            workbenchProjectId: 'mac-root',
            isLegacyWorkbench: state.isLegacyWorkbench,
            tasksRoot: state.tasksRoot,
            agentsRoot: state.agentsRoot,
            mountedFolders: state.mountedFolders,
            isLoading: false,
          },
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
  default: (props: { uploadRootPath: string; projects: Array<{ path?: string; fullPath?: string; name?: string }> }) => (
    <div data-testid="mock-tree-roots" data-roots={props.projects.map((p) => p.fullPath || p.path).join('|')}>
      {props.uploadRootPath}
    </div>
  ),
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
  state.isLegacyWorkbench = true;
  state.workbenchRoot = '/local';
  state.tasksRoot = '/Users/dev/.friday/tasks';
  state.agentsRoot = '/Users/dev/.friday/agents';
  state.mountedFolders = [];
  state.winIsLegacyWorkbench = true;
  state.winWorkbenchRoot = 'D:\\work';
  state.winTasksRoot = 'D:\\work\\tasks';
  state.winAgentsRoot = 'D:\\work\\agents';
  state.winMountedFolders = [];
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

test('v3.5.21 fresh ~/.friday mode hides ~/.friday root, shows empty Open Folder CTA, and renders/searches multiple mounted folders cleanly', async () => {
  state.isLegacyWorkbench = false;
  state.workbenchRoot = '/Users/dev/.friday';
  state.mountedFolders = [];

  const { rerender } = render(panel(0));
  // Empty fresh layout MUST show Open Folder empty state and NEVER expose ~/.friday root!
  expect(screen.getByTestId('sidebar-files-empty')).toBeTruthy();
  expect(screen.queryByTestId('mock-tree-roots')).toBeNull();
  fireEvent.click(screen.getByTestId('sidebar-files-open-folder-btn'));
  expect(state.requestOpenFolderPicker).toHaveBeenCalledWith({ nodeId: 'mac' });

  // Mount two external folders (+ an erroneous ~/.friday root entry that MUST be filtered out!)
  state.mountedFolders = [
    { path: '/Users/dev/.friday', name: '.friday', exists: true, projectId: 'bad-friday', taskId: 'bad', taskTitle: 'bad' },
    { path: '/Users/dev/Code/shop', name: 'shop', exists: true, projectId: 'proj-shop', taskId: 'shop', taskTitle: 'shop' },
    { path: '/Users/dev/Code/docs', name: 'docs', exists: true, projectId: 'proj-docs', taskId: 'docs', taskTitle: 'docs' },
  ];
  rerender(panel(0));
  const rootsEl = screen.getByTestId('mock-tree-roots');
  expect(rootsEl.getAttribute('data-roots')).toBe('/Users/dev/Code/shop|/Users/dev/Code/docs');

  // Legacy mode retains workbenchRoot and appends external mounted folders without duplicating internal ones.
  state.isLegacyWorkbench = true;
  state.workbenchRoot = '/local';
  state.mountedFolders = [
    { path: '/local/inside', name: 'inside', exists: true, projectId: 'proj-in', taskId: 'in', taskTitle: 'in' },
    { path: '/Users/dev/Code/shop', name: 'shop', exists: true, projectId: 'proj-shop', taskId: 'shop', taskTitle: 'shop' },
  ];
  rerender(panel(0));
  expect(screen.getByTestId('mock-tree-roots').getAttribute('data-roots')).toBe('/local|/Users/dev/Code/shop');

  // Multi-root search queries both legacy workbench and external mounted folder.
  state.list.mockImplementation((id: string) => {
    if (id === 'mac-root') {
      return Promise.resolve(Response.json([{ name: 'legacy-note.md', path: '/local/legacy-note.md', type: 'file' }]));
    }
    if (id === 'proj-shop') {
      return Promise.resolve(Response.json([{ name: 'shop-note.md', path: '/Users/dev/Code/shop/shop-note.md', type: 'file' }]));
    }
    return Promise.resolve(Response.json([]));
  });
  rerender(panel(0, 'note'));
  expect(await screen.findByText('legacy-note.md')).toBeTruthy();
  expect(await screen.findByText('shop-note.md')).toBeTruthy();
});

test('P0 regression: legacy workbenchRoot matching parent of tasksRoot/agentsRoot renders normally, while custom non-legacy FRIDAY_DATA_DIR root stays blocked', () => {
  // Real legacy layout: workbenchRoot === parent(tasksRoot) === parent(agentsRoot)
  state.isLegacyWorkbench = true;
  state.workbenchRoot = '/Users/dev/workbench';
  state.tasksRoot = '/Users/dev/workbench/tasks';
  state.agentsRoot = '/Users/dev/workbench/agents';
  state.mountedFolders = [];

  const { rerender } = render(panel(0));
  expect(screen.getByTestId('mock-tree-roots').getAttribute('data-roots')).toBe('/Users/dev/workbench');

  // Even on legacy machines, an explicit ~/.friday mounted folder entry is still blocked.
  state.mountedFolders = [
    { path: '/Users/dev/.friday', name: '.friday', exists: true, projectId: 'bad-friday', taskId: 'bad', taskTitle: 'bad' },
    { path: '/Users/dev/Code/shop', name: 'shop', exists: true, projectId: 'proj-shop', taskId: 'shop', taskTitle: 'shop' },
  ];
  rerender(panel(0));
  expect(screen.getByTestId('mock-tree-roots').getAttribute('data-roots')).toBe('/Users/dev/workbench|/Users/dev/Code/shop');

  // Non-legacy custom FRIDAY_DATA_DIR (e.g. /srv/custom-data with /srv/custom-data/tasks) MUST block /srv/custom-data.
  state.isLegacyWorkbench = false;
  state.workbenchRoot = '/srv/custom-data';
  state.tasksRoot = '/srv/custom-data/tasks';
  state.agentsRoot = '/srv/custom-data/agents';
  state.mountedFolders = [
    { path: '/srv/custom-data', name: 'custom-data', exists: true, projectId: 'bad-custom', taskId: 'bad', taskTitle: 'bad' },
    { path: '/srv/projects/shop', name: 'shop', exists: true, projectId: 'proj-shop', taskId: 'shop', taskTitle: 'shop' },
  ];
  rerender(panel(0));
  expect(screen.getByTestId('mock-tree-roots').getAttribute('data-roots')).toBe('/srv/projects/shop');
});

test('P1 regression: unmounting last folder or changing roots while searching never leaves stale items from previous roots or nodes', async () => {
  state.isLegacyWorkbench = false;
  state.workbenchRoot = '/Users/dev/.friday';
  state.mountedFolders = [
    { path: '/Users/dev/Code/shop', name: 'shop', exists: true, projectId: 'proj-shop', taskId: 'shop', taskTitle: 'shop' },
  ];

  let finishApiFetch!: (value: Response) => void;
  const pendingApiFetch = new Promise<Response>((resolve) => {
    finishApiFetch = resolve;
  });

  state.list.mockImplementation((id: string) => {
    if (id === 'proj-shop') {
      return Promise.resolve(Response.json([{ name: 'shop-note.md', path: '/Users/dev/Code/shop/shop-note.md', type: 'file' }]));
    }
    if (id === 'proj-api') {
      return pendingApiFetch;
    }
    return Promise.resolve(Response.json([]));
  });

  const { rerender } = render(panel(0, 'note'));
  expect(await screen.findByText('shop-note.md')).toBeTruthy();

  // Swap mounted folder to proj-api whose fetch is still pending -> old shop-note.md must NOT flash while loading!
  state.mountedFolders = [
    { path: '/Users/dev/Code/api', name: 'api', exists: true, projectId: 'proj-api', taskId: 'api', taskTitle: 'api' },
  ];
  rerender(panel(0, 'note'));
  expect(screen.queryByText('shop-note.md')).toBeNull();
  expect(screen.getByText('检索文件中…')).toBeTruthy();

  await act(async () => {
    finishApiFetch(Response.json([{ name: 'api-note.md', path: '/Users/dev/Code/api/api-note.md', type: 'file' }]));
  });
  expect(await screen.findByText('api-note.md')).toBeTruthy();

  // Unmount the last folder while search query is still active -> stale api-note.md must disappear immediately!
  state.mountedFolders = [];
  rerender(panel(0, 'note'));
  expect(screen.queryByText('api-note.md')).toBeNull();
  expect(screen.getByText(/未找到匹配「note」的文件/)).toBeTruthy();

  // Switch to a 0-mount remote fresh node with active search -> zero cross-node leakage.
  state.mountedFolders = [
    { path: '/Users/dev/Code/shop', name: 'shop', exists: true, projectId: 'proj-shop', taskId: 'shop', taskTitle: 'shop' },
  ];
  rerender(panel(0, 'note'));
  expect(await screen.findByText('shop-note.md')).toBeTruthy();

  state.selected = 'win';
  state.winIsLegacyWorkbench = false;
  state.winWorkbenchRoot = 'C:\\Users\\win\\.friday';
  state.winMountedFolders = [];
  rerender(panel(0, 'note'));
  expect(screen.queryByText('shop-note.md')).toBeNull();
});
