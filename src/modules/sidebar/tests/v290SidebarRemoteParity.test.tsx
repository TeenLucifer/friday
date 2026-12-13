import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { AgentRecord, ProjectMemberRecord } from '@/modules/agents';
import SidebarRepoFilesPanel from '@/modules/sidebar/SidebarRepoFilesPanel';
import SidebarTaskList from '@/modules/sidebar/SidebarTaskList';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchTask } from '@/shared/types';

const mockOpenFileInEditor = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockGitStatus = vi.fn();
const mockGitBranches = vi.fn();
const mockGitFileWithDiff = vi.fn();

let mockRemoteAgents: AgentRecord[] = [];
let mockMembersByProjectKey: Record<string, ProjectMemberRecord[]> = {};
let mockRemoteTasks: WorkbenchTask[] = [];

vi.mock('@/modules/command-palette', () => ({
  usePaletteOps: () => ({
    openFile: vi.fn(),
    openFileInEditor: mockOpenFileInEditor,
    openDirectory: vi.fn(),
    openSettings: vi.fn(),
    refreshProjects: vi.fn(),
    insertComposerText: vi.fn(),
  }),
}));

vi.mock('@/modules/nodes', () => ({
  isNodeOnline: (node: { isLocal?: boolean; status?: string }) => Boolean(node?.isLocal || node?.status === 'online'),
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    onlineNodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'node-win', displayName: 'Win机', isLocal: false, status: 'online', platform: 'win32' },
    ],
    activeNodeId: 'local',
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === 'local',
    isNodeOffline: () => false,
    getNodeLabel: (nodeId: string) => (nodeId === 'node-win' ? 'Win机' : 'MacBook'),
  }),
}));

beforeEach(() => {
  setCurrentSelfPeerId('local');
});

afterEach(() => {
  setCurrentSelfPeerId('');
});

vi.mock('@/modules/agents', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useAgentsOptional: () => ({
      agents: mockRemoteAgents,
      getProjectMembers: (projectId: string, projectNodeId?: string | null) =>
        mockMembersByProjectKey[`${projectNodeId || 'local'}:${projectId}`] ?? [],
    }),
  };
});

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      members: [],
      refreshChannels: vi.fn(),
      openGroupChat: vi.fn(),
    }),
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/modules/sidebar/SidebarProjectTree', () => ({
  default: () => <div data-testid="mock-project-tree" />,
}));

vi.mock('@/modules/tasks', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useTasks: () => ({
      tasks: [],
      focusedNodeId: 'local',
      availableRepos: [],
      workbenchRoot: '/workbench',
      selectedTaskId: null,
      setSelectedTaskId: vi.fn(),
      setFocusedTask: vi.fn(),
      snapshotsByNode: {
        local: {
          tasks: [],
          availableRepos: [],
          workbenchRoot: '/workbench',
          workbenchProjectId: 'proj-local-root',
          repoGitSummaries: {},
          isLoading: false,
          error: null,
          isOffline: false,
        },
        'node-win': {
          tasks: mockRemoteTasks,
          availableRepos: [{ name: 'win-repo', path: 'D:/workbench/win-repo' }],
          workbenchRoot: 'D:/workbench',
          workbenchProjectId: 'proj-win-root',
          repoGitSummaries: {},
          isLoading: false,
          error: null,
          isOffline: false,
        },
      },
      getNodeSnapshot: (nodeId: string) =>
        nodeId === 'node-win'
          ? {
              tasks: mockRemoteTasks,
              availableRepos: [{ name: 'win-repo', path: 'D:/workbench/win-repo' }],
              workbenchRoot: 'D:/workbench',
              workbenchProjectId: 'proj-win-root',
              repoGitSummaries: {},
              isLoading: false,
              error: null,
              isOffline: false,
            }
          : {
              tasks: [],
              availableRepos: [],
              workbenchRoot: '/workbench',
              workbenchProjectId: 'proj-local-root',
              repoGitSummaries: {},
              isLoading: false,
              error: null,
              isOffline: false,
            },
      activeRepoDrawer: null,
      openRepoDrawer: vi.fn(),
      toggleRepoDrawer: vi.fn(),
      toggleRepoByName: vi.fn(),
      repoGitSummaries: {},
      isLoading: false,
      isLoadingArchived: false,
      includeArchived: false,
      isActiveNodeOffline: false,
      error: null,
      refreshTasks: vi.fn(),
      loadArchivedTasks: vi.fn(),
      createTask: vi.fn(),
      updateTask: vi.fn(),
      deleteTask: vi.fn(),
      workspaceActions: {
        openTaskFile: mockOpenTaskFile,
        openKanban: vi.fn(),
        openTaskSession: vi.fn(),
        launchTaskTerminal: vi.fn(),
      },
    }),
  };
});

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    fetchDeduplicatedGitStatus: async () => mockGitStatus(),
    api: {
      ...(actual.api as Record<string, unknown>),
      git: {
        ...((actual.api as { git: Record<string, unknown> }).git),
        status: (...args: unknown[]) => mockGitStatus(...args),
        branches: (...args: unknown[]) => mockGitBranches(...args),
        fileWithDiff: (...args: unknown[]) => mockGitFileWithDiff(...args),
      },
    },
  };
});

const stubT = ((key: string) => key) as unknown as TFunction;

beforeEach(() => {
  mockOpenFileInEditor.mockReset();
  mockOpenTaskFile.mockReset();
  mockGitStatus.mockReset();
  mockGitBranches.mockReset();
  mockGitFileWithDiff.mockReset();
  mockRemoteAgents = [];
  mockMembersByProjectKey = {};
  mockRemoteTasks = [];
});

afterEach(() => {
  cleanup();
});

test('SidebarRepoFilesPanel fetches git diff via api.git.fileWithDiff for remote modified files instead of short-circuiting', async () => {
  mockGitStatus.mockResolvedValue({
    branch: 'main',
    repositoryRoot: 'D:/workbench/win-repo',
    modified: ['src/app.ts'],
    added: [],
    untracked: [],
    deleted: [],
  });
  mockGitBranches.mockResolvedValue(
    new Response(JSON.stringify({ localBranches: ['main'], remoteBranches: [] }), { status: 200 }),
  );
  mockGitFileWithDiff.mockResolvedValue(
    new Response(
      JSON.stringify({ oldContent: 'const a = 1;\n', currentContent: 'const a = 2;\n' }),
      { status: 200 },
    ),
  );

  render(
    <SidebarRepoFilesPanel
      target={{ name: 'win-repo', path: 'D:/workbench/win-repo', nodeId: 'node-win' }}
      projects={[]}
      workbenchProjectId="proj-local-root"
      directoryRefreshVersion={0}
      width={300}
      onClose={vi.fn()}
      t={stubT}
    />,
  );

  const changesTab = await screen.findByRole('tab', { name: /变更/ });
  fireEvent.click(changesTab);

  const modifiedRow = await screen.findByRole('button', { name: /app\.ts/ });
  fireEvent.click(modifiedRow);

  await waitFor(() => {
    assert.equal(mockGitFileWithDiff.mock.calls.length, 1);
  });
  assert.deepEqual(mockGitFileWithDiff.mock.calls[0], [
    'proj-win-root',
    'src/app.ts',
    'D:/workbench/win-repo',
    'node-win',
  ]);
  await waitFor(() => {
    assert.equal(mockOpenFileInEditor.mock.calls.length, 1);
  });
  assert.equal(mockOpenFileInEditor.mock.calls[0]?.[0], 'D:/workbench/win-repo/src/app.ts');
  assert.deepEqual(mockOpenFileInEditor.mock.calls[0]?.[3], {
    old_string: 'const a = 1;\n',
    new_string: 'const a = 2;\n',
  });
  assert.equal(mockOpenTaskFile.mock.calls.length, 0);
});

test('SidebarTaskList merges remote bound agent busy status so running remote projects display the busy matrix symmetrically', () => {
  mockRemoteTasks = [
    {
      id: 'proj-win-gpu',
      title: 'Win GPU 训练',
      status: 'in_progress',
      priority: 'medium',
      repos: ['win-repo'],
      sessions: [],
      checklist: { done: 0, total: 0 },
      artifacts: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      taskDir: 'D:/workbench/tasks/proj-win-gpu',
      readmePath: 'D:/workbench/tasks/proj-win-gpu/README.md',
      files: [],
    },
    {
      id: 'proj-win-idle',
      title: 'Win 待命项目',
      status: 'in_progress',
      priority: 'medium',
      repos: [],
      sessions: [],
      checklist: { done: 0, total: 0 },
      artifacts: [],
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      taskDir: 'D:/workbench/tasks/proj-win-idle',
      readmePath: 'D:/workbench/tasks/proj-win-idle/README.md',
      files: [],
    },
  ];
  mockMembersByProjectKey = {
    'node-win:proj-win-gpu': [
      {
        projectNodeId: 'node-win',
        projectId: 'proj-win-gpu',
        agentId: 'win-alg-1',
        agentNodeId: 'node-win',
        memberRole: 'dev',
        joinedAt: '2026-12-10T00:00:00.000Z',
        unboundAt: null,
        agent: {
          id: 'win-alg-1',
          nodeId: 'node-win',
          name: 'Win 算法 1 号',
          isCoordinator: false,
          provider: 'codex',
          sessionId: 'sess-win-alg-1',
          avatarPokemonId: 25,
          workspaceDir: 'D:/workbench/agents/win-alg-1',
          launchCwd: 'D:/workbench/win-repo',
          status: 'active',
          alive: true,
          busy: true,
        },
      },
    ],
  };

  render(
    <SidebarTaskList
      projects={[]}
      selectedSession={null}
      searchFilter=""
    />,
  );

  const busyCard = screen.getByTestId('sidebar-task-card-proj-win-gpu');
  assert.ok(busyCard.querySelector('[data-running-indicator="task:proj-win-gpu"]'));

  const idleCard = screen.getByTestId('sidebar-task-card-proj-win-idle');
  assert.equal(idleCard.querySelector('[data-running-indicator="task:proj-win-idle"]'), null);
});
