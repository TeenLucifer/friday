import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  FIRST_RUN_GUIDE_DISMISSED_KEY,
  FirstRunGuideCard,
} from '@/modules/tasks/components/FirstRunGuideCard';
import { FolderPickerModal } from '@/modules/tasks/components/FolderPickerModal';
import type { OpenFolderResult, TaskFolderRecord } from '@/modules/tasks/types';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';

const mockUpdateTask = vi.fn();
const mockUpdateTaskStatus = vi.fn();
const mockCreateTask = vi.fn();
const mockOpenFolder = vi.fn();
const mockDeleteTask = vi.fn();
const mockRefreshTasks = vi.fn();
const mockOpenRepoByName = vi.fn();
const mockSetFocusedTask = vi.fn();
const mockOpenGroupChat = vi.fn();
const mockBrowseFilesystem = vi.fn();
const mockProvidersAvailable = vi.fn();
const mockAuthenticatedFetch = vi.fn();

let mockTasksList: Array<WorkbenchTask & { folders?: TaskFolderRecord[] }> = [];
let mockIsLegacyWorkbench = false;
let mockAvailableRepos: Array<{ name: string; path: string; projectId: string }> = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: () => true,
  NodePillSwitcher: () => null,
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: [{ id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' }],
    mirroredNodes: [],
    onlineNodes: [{ id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' }],
    setActiveNodeId: vi.fn(),
    isNodeOffline: () => false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/tasks/context/TasksContext', () => ({
  useTasks: () => ({
    tasks: mockTasksList,
    activeNodeId: 'local',
    getNodeSnapshot: () => ({
      tasks: mockTasksList,
      availableRepos: mockAvailableRepos,
      workbenchRoot: mockIsLegacyWorkbench ? '/Users/dev/workbench' : '',
      workbenchProjectId: mockIsLegacyWorkbench ? 'wb-local' : null,
      isLegacyWorkbench: mockIsLegacyWorkbench,
      tasksRoot: '/Users/dev/.friday/tasks',
      agentsRoot: '/Users/dev/.friday/agents',
      mountedFolders: [],
      repoGitSummaries: {},
      isLoading: false,
      error: null,
      isOffline: false,
    }),
    availableRepos: mockAvailableRepos,
    workbenchRoot: mockIsLegacyWorkbench ? '/Users/dev/workbench' : '',
    workbenchProjectId: mockIsLegacyWorkbench ? 'wb-local' : null,
    isLegacyWorkbench: mockIsLegacyWorkbench,
    tasksRoot: '/Users/dev/.friday/tasks',
    agentsRoot: '/Users/dev/.friday/agents',
    mountedFolders: [],
    selectedTaskId: null,
    setSelectedTaskId: vi.fn(),
    setFocusedTask: mockSetFocusedTask,
    openRepoByName: mockOpenRepoByName,
    repoGitSummaries: {},
    isLoading: false,
    isLoadingArchived: false,
    includeArchived: true,
    error: null,
    refreshTasks: mockRefreshTasks,
    loadArchivedTasks: vi.fn(async () => undefined),
    createTask: mockCreateTask,
    openFolder: mockOpenFolder,
    updateTask: mockUpdateTask,
    updateTaskStatus: mockUpdateTaskStatus,
    deleteTask: mockDeleteTask,
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskFile: vi.fn(),
      openTaskSession: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  }),
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      channels: [],
      startDmChannel: vi.fn(),
      openGroupChat: mockOpenGroupChat,
    }),
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const createApi = actual.createApi as (fn: (...args: unknown[]) => unknown) => Record<string, unknown>;
  const wrappedFetch = (...args: unknown[]) => mockAuthenticatedFetch(...args);
  const baseApi = createApi(wrappedFetch);
  return {
    ...actual,
    authenticatedFetch: wrappedFetch,
    api: {
      ...baseApi,
      browseFilesystem: (...args: unknown[]) => mockBrowseFilesystem(...args),
      providers: {
        available: (...args: unknown[]) => mockProvidersAvailable(...args),
      },
    },
  };
});

const { default: KanbanBoard } = await import('@/modules/tasks/KanbanBoard');

function makeTask(
  overrides: Partial<WorkbenchTask> & { id: string; title: string; folders?: TaskFolderRecord[] },
): WorkbenchTask & { folders?: TaskFolderRecord[] } {
  const { id, title, ...rest } = overrides;
  return {
    id,
    nodeId: 'local',
    title,
    status: 'in_progress',
    priority: 'medium',
    repos: [],
    sessions: [],
    createdAt: '2026-12-19T10:00:00.000Z',
    updatedAt: '2026-12-19T10:00:00.000Z',
    checklist: { done: 0, total: 0 },
    checklistItems: [],
    artifacts: [],
    taskDir: `/Users/dev/.friday/tasks/${id}`,
    readmePath: `/Users/dev/.friday/tasks/${id}/README.md`,
    files: [],
    ...rest,
  };
}

beforeEach(() => {
  setCurrentSelfPeerId('local');
  localStorage.clear();
  mockTasksList = [];
  mockIsLegacyWorkbench = false;
  mockAvailableRepos = [];
  mockUpdateTask.mockReset().mockImplementation(async (id: string, patch: { repos?: string[] }) => {
    const existing = mockTasksList.find((t) => t.id === id);
    const updated = { ...(existing ?? makeTask({ id, title: id })), ...patch };
    mockTasksList = mockTasksList.map((t) => (t.id === id ? updated : t));
    return updated;
  });
  mockUpdateTaskStatus.mockReset();
  mockCreateTask.mockReset().mockImplementation(async (input: { title: string; repos?: string[] }) =>
    makeTask({ id: 'empty-proj', title: input.title, repos: input.repos ?? [] }),
  );
  mockOpenFolder.mockReset();
  mockDeleteTask.mockReset();
  mockRefreshTasks.mockReset();
  mockOpenRepoByName.mockReset();
  mockSetFocusedTask.mockReset();
  mockOpenGroupChat.mockReset();
  mockBrowseFilesystem.mockReset().mockImplementation(async (dirPath: string | null) => {
    const clean = (dirPath ?? '').replace(/\/+$/, '');
    if (!clean || clean === '/Users/dev') {
      return jsonResponse({
        path: '/Users/dev',
        suggestions: [
          { path: '/Users/dev/Code', name: 'Code', type: 'directory' },
          { path: '/Users/dev/Notes', name: 'Notes', type: 'directory' },
        ],
      });
    }
    if (clean === '/Users/dev/Code') {
      return jsonResponse({
        path: '/Users/dev/Code',
        suggestions: [
          { path: '/Users/dev/Code/shop', name: 'shop', type: 'directory', isGitRepository: true },
          { path: '/Users/dev/Code/docs', name: 'docs', type: 'directory' },
        ],
      });
    }
    if (clean === '/Users/dev/Code/shop') {
      return jsonResponse({ path: '/Users/dev/Code/shop', suggestions: [] });
    }
    if (clean === '/Users/dev/Code/docs') {
      return jsonResponse({ path: '/Users/dev/Code/docs', suggestions: [] });
    }
    if (clean === '/Users/dev/.friday') {
      return jsonResponse({ error: '禁止挂载 ~/.friday 敏感根目录', code: 'PATH_OUTSIDE_PROJECT' }, 403);
    }
    return jsonResponse({ error: '目录不存在', code: 'DIRECTORY_NOT_ACCESSIBLE' }, 404);
  });
  mockProvidersAvailable.mockReset().mockResolvedValue(
    jsonResponse({
      data: {
        providers: [
          { provider: 'claude', installed: true, supportsManagedAgent: true },
          { provider: 'codex', installed: true, supportsManagedAgent: true },
          { provider: 'agy', installed: false, supportsManagedAgent: true },
        ],
      },
    }),
  );
  mockAuthenticatedFetch.mockReset().mockImplementation(async (url: string) => {
    if (url.includes('/api/agents')) return jsonResponse({ agents: [] });
    if (url.includes('/members')) return jsonResponse({ members: [] });
    return jsonResponse({});
  });
});

afterEach(() => {
  cleanup();
});

describe('v3.5.21 Track 3: FolderPickerModal', () => {
  test('browses subdirectories, supports breadcrumbs, parent navigation, error alerts, and confirms selected folder', async () => {
    const onConfirm = vi.fn(async () => undefined);
    const onClose = vi.fn();

    render(
      <FolderPickerModal
        mode="open-project"
        nodeId="local"
        selfPeerId="local"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );

    // Initial browse starts with null path (backend decides homedir vs legacy workbenchRoot).
    await screen.findByTestId('folder-picker-entry-Code');
    expect(mockBrowseFilesystem).toHaveBeenCalledWith(null, false, undefined);

    // Navigate into Code -> shop
    fireEvent.click(screen.getByTestId('folder-picker-entry-Code'));
    await screen.findByTestId('folder-picker-entry-shop');
    fireEvent.click(screen.getByTestId('folder-picker-entry-shop'));
    await waitFor(() => {
      expect(screen.getByTestId('folder-picker-selected-path').textContent).toBe('/Users/dev/Code/shop');
    });

    // Breadcrumb click returns to /Users/dev/Code
    fireEvent.click(screen.getByTestId('folder-picker-crumb-3'));
    await screen.findByTestId('folder-picker-entry-shop');

    // Manual forbidden path displays error alert without closing modal
    fireEvent.change(screen.getByTestId('folder-picker-path-input'), {
      target: { value: '/Users/dev/.friday' },
    });
    fireEvent.click(screen.getByTestId('folder-picker-go-btn'));
    const alert = await screen.findByTestId('folder-picker-error');
    expect(alert.textContent).toContain('~/.friday');
    expect(onClose).not.toHaveBeenCalled();

    // Recover by navigating via path input to /Users/dev/Code/shop and confirming with custom title
    fireEvent.change(screen.getByTestId('folder-picker-path-input'), {
      target: { value: '/Users/dev/Code/shop' },
    });
    fireEvent.click(screen.getByTestId('folder-picker-go-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('folder-picker-selected-path').textContent).toBe('/Users/dev/Code/shop');
    });
    fireEvent.change(screen.getByTestId('folder-picker-title-input'), {
      target: { value: '我的商店' },
    });
    fireEvent.click(screen.getByTestId('folder-picker-confirm-btn'));

    await waitFor(() => {
      expect(onConfirm).toHaveBeenCalledWith({
        folderPath: '/Users/dev/Code/shop',
        title: '我的商店',
      });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('v3.5.21 Track 3: KanbanBoard Open Folder + FirstRunGuideCard + Project Folder Management', () => {
  test('fresh install shows dismissible 3-step FirstRunGuideCard, read-only engines, opens folder via POST /open-folder, and stays hidden for users with active projects', async () => {
    const shopTask = makeTask({
      id: 'shop',
      title: 'shop',
      repos: ['/Users/dev/Code/shop'],
      folders: [
        {
          path: '/Users/dev/Code/shop',
          name: 'shop',
          exists: true,
          projectId: 'proj-shop',
          isLegacyRepo: false,
        },
      ],
    });
    mockOpenFolder.mockResolvedValueOnce({
      ok: true,
      created: false,
      task: shopTask,
    } satisfies OpenFolderResult);

    const { rerender } = render(<KanbanBoard embedded />);

    // Fresh install (isLegacyWorkbench=false, 0 active projects) displays FirstRunGuideCard & read-only engines.
    const guide = screen.getByTestId('first-run-guide-card');
    expect(await within(guide).findByTestId('first-run-engine-pill-claude')).toBeTruthy();
    expect(within(guide).getByTestId('first-run-engine-pill-codex')).toBeTruthy();
    expect(within(guide).queryByTestId('first-run-engine-pill-agy')).toBeNull();

    // Primary「打开文件夹」button opens FolderPickerModal and calls openFolder.
    fireEvent.click(screen.getByTestId('kanban-open-folder-btn'));
    await screen.findByTestId('folder-picker-entry-Code');
    fireEvent.click(screen.getByTestId('folder-picker-entry-Code'));
    await screen.findByTestId('folder-picker-entry-shop');
    fireEvent.click(screen.getByTestId('folder-picker-entry-shop'));
    await waitFor(() => {
      expect(screen.getByTestId('folder-picker-selected-path').textContent).toBe('/Users/dev/Code/shop');
    });
    fireEvent.click(screen.getByTestId('folder-picker-confirm-btn'));

    await waitFor(() => {
      expect(mockOpenFolder).toHaveBeenCalledWith({ folderPath: '/Users/dev/Code/shop' }, 'local');
    });
    // Deduplicated existing project notice is shown cleanly.
    expect(screen.getByTestId('kanban-open-folder-notice').textContent).toContain('已有对应项目');

    // Once an active project exists, FirstRunGuideCard is silently hidden.
    mockTasksList = [shopTask];
    rerender(<KanbanBoard embedded />);
    expect(screen.queryByTestId('first-run-guide-card')).toBeNull();

    // Verify dismissing FirstRunGuideCard persists to localStorage.
    mockTasksList = [];
    mockProvidersAvailable.mockClear();
    rerender(<KanbanBoard embedded />);
    expect(screen.getByTestId('first-run-guide-card')).toBeTruthy();
    fireEvent.click(screen.getByTestId('first-run-guide-dismiss'));
    expect(screen.queryByTestId('first-run-guide-card')).toBeNull();
    expect(localStorage.getItem(FIRST_RUN_GUIDE_DISMISSED_KEY)).toBe('1');
  });

  test('TaskDetailDrawer mounts additional folders even when availableRepos is empty, shows basename + full path tooltip, and removes folder with non-destructive notice', async () => {
    const project = makeTask({
      id: 'proj-shop',
      title: '商城重构',
      repos: ['/Users/dev/Code/shop'],
      folders: [
        {
          path: '/Users/dev/Code/shop',
          name: 'shop',
          exists: true,
          projectId: 'proj-shop-root',
          isLegacyRepo: false,
        },
      ],
    });
    mockTasksList = [project];
    mockAvailableRepos = [];

    const { rerender } = render(<KanbanBoard embedded />);
    // Existing project -> FirstRunGuideCard must NOT appear and must NOT even probe providers.
    expect(screen.queryByTestId('first-run-guide-card')).toBeNull();
    expect(mockProvidersAvailable).not.toHaveBeenCalled();

    fireEvent.click(document.querySelector('[data-kanban-card="proj-shop"]') as HTMLElement);
    const drawer = await screen.findByTestId('task-detail-drawer');

    // Left metadata row displays basename with full path tooltip.
    const metaFolderBtn = within(drawer).getByTestId('drawer-meta-folders-btn');
    expect(metaFolderBtn.textContent).toBe('shop');
    expect(metaFolderBtn.getAttribute('title')).toBe('/Users/dev/Code/shop');

    // Switch to 产物 tab -> shows basename chip + full path tooltip +「添加文件夹」even though availableRepos is empty!
    fireEvent.click(within(drawer).getByTestId('task-summary-tab-artifacts'));
    const folderChip = within(drawer).getByTestId('drawer-folder-chip-0');
    expect(folderChip.textContent).toContain('shop');
    expect(folderChip.getAttribute('title')).toBe('/Users/dev/Code/shop');

    // Add a second folder via FolderPickerModal -> calls PATCH updateTask with appended repos.
    fireEvent.click(within(drawer).getByTestId('drawer-add-folder-btn'));
    await screen.findByTestId('folder-picker-entry-Code');
    fireEvent.click(screen.getByTestId('folder-picker-entry-Code'));
    await screen.findByTestId('folder-picker-entry-docs');
    fireEvent.click(screen.getByTestId('folder-picker-entry-docs'));
    await waitFor(() => {
      expect(screen.getByTestId('folder-picker-selected-path').textContent).toBe('/Users/dev/Code/docs');
    });
    fireEvent.click(screen.getByTestId('folder-picker-confirm-btn'));

    await waitFor(() => {
      expect(mockUpdateTask).toHaveBeenCalledWith(
        'proj-shop',
        { repos: ['/Users/dev/Code/shop', '/Users/dev/Code/docs'] },
        'local',
      );
    });

    // Re-render with updated folders and verify removal shows non-destructive notice and updates repos.
    rerender(<KanbanBoard embedded />);
    fireEvent.click(within(drawer).getByTestId('drawer-edit-repos-toggle'));
    expect(within(drawer).getByTestId('drawer-remove-folder-note').textContent).toContain('不会删除磁盘上的任何原文件');
    fireEvent.click(within(drawer).getByTestId('drawer-remove-folder-0'));
    await waitFor(() => {
      expect(mockUpdateTask).toHaveBeenCalledWith(
        'proj-shop',
        { repos: ['/Users/dev/Code/docs'] },
        'local',
      );
    });
  });

  test('TaskFormModal (创建空项目) lets user attach/remove folders with non-destructive caption', async () => {
    render(<KanbanBoard embedded />);
    fireEvent.click(screen.getByTestId('kanban-create-empty-project-btn'));

    await screen.findByTestId('task-form-modal-backdrop');
    fireEvent.click(screen.getByTestId('task-form-add-folder-btn'));
    await screen.findByTestId('folder-picker-entry-Code');
    fireEvent.click(screen.getByTestId('folder-picker-entry-Code'));
    await screen.findByTestId('folder-picker-entry-shop');
    fireEvent.click(screen.getByTestId('folder-picker-entry-shop'));
    await waitFor(() => {
      expect(screen.getByTestId('folder-picker-selected-path').textContent).toBe('/Users/dev/Code/shop');
    });
    fireEvent.click(screen.getByTestId('folder-picker-confirm-btn'));

    const chip = await screen.findByTestId('task-form-folder-chip-0');
    expect(chip.textContent).toContain('shop');
    expect(chip.getAttribute('title')).toBe('/Users/dev/Code/shop');
    expect(screen.getByTestId('task-form-remove-folder-note').textContent).toContain('不会删除磁盘原文件');

    // Removing the folder clears it from the form before submission.
    fireEvent.click(screen.getByTestId('task-form-remove-folder-0'));
    expect(screen.queryByTestId('task-form-folder-chip-0')).toBeNull();
  });

  test('FirstRunGuideCard step 3 invokes onOpenGroupChat cleanly and resets provider pills when nodeId changes', async () => {
    const onOpenChat = vi.fn();
    let resolveRemote!: (resp: Response) => void;
    const remotePending = new Promise<Response>((resolve) => {
      resolveRemote = resolve;
    });

    mockProvidersAvailable.mockImplementation((targetNode?: string) => {
      if (targetNode === 'node-remote') {
        return remotePending;
      }
      return Promise.resolve(
        jsonResponse({
          data: {
            providers: [{ provider: 'claude', installed: true, supportsManagedAgent: true }],
          },
        }),
      );
    });

    const { rerender } = render(
      <FirstRunGuideCard
        nodeId="local"
        selfPeerId="local"
        onOpenFolder={vi.fn()}
        onCreateEmptyProject={vi.fn()}
        onOpenGroupChat={onOpenChat}
        onDismiss={vi.fn()}
      />,
    );
    expect(await screen.findByTestId('first-run-engine-pill-claude')).toBeTruthy();
    fireEvent.click(screen.getByTestId('first-run-open-chat-btn'));
    expect(onOpenChat).toHaveBeenCalledTimes(1);

    // Switching nodeId immediately hides previous node's engine pills and displays loading state until remote resolves.
    rerender(
      <FirstRunGuideCard
        nodeId="node-remote"
        selfPeerId="local"
        onOpenFolder={vi.fn()}
        onCreateEmptyProject={vi.fn()}
        onOpenGroupChat={onOpenChat}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('first-run-engine-pill-claude')).toBeNull();
    expect(screen.getByText('正在检测本机 CLI 引擎…')).toBeTruthy();

    resolveRemote(
      jsonResponse({
        data: {
          providers: [{ provider: 'codex', installed: true, supportsManagedAgent: true }],
        },
      }),
    );
    expect(await screen.findByTestId('first-run-engine-pill-codex')).toBeTruthy();
    expect(screen.queryByTestId('first-run-engine-pill-claude')).toBeNull();
  });
});
