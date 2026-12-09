import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import SidebarTaskList from '@/modules/sidebar/SidebarTaskList';
import { ACTIVE_DOCK_PANEL_EVENT, type ActiveDockPanelState } from '@/shared/hooks/useActiveDockPanel';
import type { Project, WorkbenchTask } from '@/shared/types';

let mockActiveNodeId = 'local';
let mockSelectedTaskId: string | null = 'task-main';

const LOCAL_FRIDAY_TASK: WorkbenchTask = {
  id: '_friday',
  title: '星期五',
  status: 'in_progress',
  priority: 'high',
  repos: [],
  sessions: [
    { provider: 'agy', id: 'sess-friday-high', label: '星期五 · high' },
    { provider: 'agy', id: 'sess-friday-med', label: '星期五 · medium' },
  ],
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  checklist: { done: 0, total: 0 },
  taskDir: '/Users/dev/workbench/tasks/_friday',
  readmePath: '/Users/dev/workbench/tasks/_friday/README.md',
  files: [],
};

const SAMPLE_TASKS: WorkbenchTask[] = [
  LOCAL_FRIDAY_TASK,
  {
    id: 'task-main',
    title: 'Agent 任务管理系统',
    status: 'in_progress',
    priority: 'medium',
    repos: ['friday'],
    sessions: [{ provider: 'agy', id: 'sess-task-main', label: '工程 2 号' }],
    createdAt: '2026-12-07T00:00:00.000Z',
    updatedAt: '2026-12-07T00:00:00.000Z',
    checklist: { done: 0, total: 0 },
    taskDir: '/Users/dev/workbench/tasks/task-main',
    readmePath: '/Users/dev/workbench/tasks/task-main/README.md',
    files: [],
  },
];

const SAMPLE_PROJECTS: Project[] = [
  {
    projectId: 'proj-1',
    name: 'friday',
    displayName: 'friday',
    path: '/Users/dev/workbench/friday',
    fullPath: '/Users/dev/workbench/friday',
    sessions: [
      {
        id: 'sess-inbox-1',
        __provider: 'codex',
        provider: 'codex',
        summary: '未归类排查会话',
      },
    ],
  },
];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
      { id: 'win-1', displayName: 'Win工作机', isLocal: false, status: 'online' },
    ],
    activeNodeId: mockActiveNodeId,
    activeNode:
      mockActiveNodeId === 'win-1'
        ? { id: 'win-1', displayName: 'Win工作机', isLocal: false, status: 'online' }
        : { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/group-chat', () => ({
  PixelBusyMatrix: () => null,
  PokemonAvatar: () => null,
  resolveParticipantStatus: () => null,
  useGroupChatOptional: () => null,
}));

vi.mock('@/modules/agents', () => ({
  AgentCreateModal: () => null,
  ProjectMembersPopover: () => null,
  useAgentsOptional: () => null,
}));

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: SAMPLE_TASKS,
    localFridayTask: LOCAL_FRIDAY_TASK,
    availableRepos: [],
    selectedTaskId: mockSelectedTaskId,
    setSelectedTaskId: vi.fn(),
    setFocusedTask: vi.fn(),
    isLoading: false,
    isLoadingArchived: false,
    includeArchived: false,
    isActiveNodeOffline: false,
    error: null,
    refreshTasks: vi.fn(),
    loadArchivedTasks: vi.fn(),
    createTask: vi.fn(),
    updateTask: vi.fn(),
    bindSession: vi.fn(),
    workspaceActions: {
      openKanban: vi.fn(),
      openTaskSession: vi.fn(),
      openTaskFile: vi.fn(),
      openNewTerminal: vi.fn(),
      launchTaskTerminal: vi.fn(),
    },
  }),
  TaskFormModal: () => null,
}));

function emitActiveDockPanel(detail: ActiveDockPanelState): void {
  act(() => {
    window.dispatchEvent(new CustomEvent<ActiveDockPanelState>(ACTIVE_DOCK_PANEL_EVENT, { detail }));
  });
}

beforeEach(() => {
  mockActiveNodeId = 'local';
  mockSelectedTaskId = 'task-main';
});

afterEach(() => {
  cleanup();
});

test('SidebarTaskList omits legacy Friday shortcut row and highlights project cards & Inbox rows strictly when the matching (nodeId, sessionId) terminal or Kanban is active', () => {
  // Even with a stale selectedSession prop, zero rows are highlighted before a matching terminal is active.
  render(
    <SidebarTaskList
      projects={SAMPLE_PROJECTS}
      selectedSession={{ id: 'sess-task-main', __provider: 'agy' }}
      searchFilter=""
    />,
  );

  assert.equal(screen.queryByTestId('sidebar-friday-row'), null);
  assert.equal(screen.queryByTestId('friday-session-pill-sess-friday-high'), null);
  const taskCard = screen.getByTestId('sidebar-task-card-task-main');
  assert.equal(taskCard.getAttribute('data-selected'), 'false');

  // Focusing local terminal for task-main highlights taskCard.
  emitActiveDockPanel({
    component: 'terminal',
    panelId: 'session:sess-task-main',
    sessionId: 'sess-task-main',
    nodeId: 'local',
  });
  assert.equal(taskCard.getAttribute('data-selected'), 'true');

  // Remote terminal with the exact same sessionId MUST NOT highlight local taskCard (no cross-node false highlight).
  emitActiveDockPanel({
    component: 'terminal',
    panelId: 'session:win-1:sess-task-main',
    sessionId: 'sess-task-main',
    nodeId: 'win-1',
  });
  assert.equal(taskCard.getAttribute('data-selected'), 'false');

  // Switching back to local terminal restores highlight; switching to non-terminal / non-kanban panels clears it immediately.
  emitActiveDockPanel({
    component: 'terminal',
    panelId: 'session:sess-task-main',
    sessionId: 'sess-task-main',
    nodeId: 'local',
  });
  assert.equal(taskCard.getAttribute('data-selected'), 'true');

  for (const nonTerminalComponent of ['quota-board', 'pokedex-board', 'groupChat', 'team-board', 'file', 'home']) {
    emitActiveDockPanel({ component: nonTerminalComponent, panelId: nonTerminalComponent, sessionId: null, nodeId: null });
    assert.equal(taskCard.getAttribute('data-selected'), 'false');
  }

  // Switching to Kanban highlights only the selected project card.
  emitActiveDockPanel({ component: 'kanban', panelId: 'kanban', sessionId: null, nodeId: null });
  assert.equal(taskCard.getAttribute('data-selected'), 'true');

  // Open Inbox popover and verify Inbox session row follows the exact same (nodeId, sessionId) terminal rule.
  fireEvent.click(screen.getByTitle('查看未归类会话'));
  const inboxRow = screen.getByTestId('inbox-session-row-sess-inbox-1');
  assert.equal(inboxRow.getAttribute('data-active'), 'false');

  emitActiveDockPanel({
    component: 'terminal',
    panelId: 'session:sess-inbox-1',
    sessionId: 'sess-inbox-1',
    nodeId: 'local',
  });
  assert.equal(inboxRow.getAttribute('data-active'), 'true');

  // Remote node terminal with same ID must not highlight local inbox row.
  emitActiveDockPanel({
    component: 'terminal',
    panelId: 'session:win-1:sess-inbox-1',
    sessionId: 'sess-inbox-1',
    nodeId: 'win-1',
  });
  assert.equal(inboxRow.getAttribute('data-active'), 'false');

  // Closing terminal -> 'home' clears inbox row highlight immediately.
  emitActiveDockPanel({ component: 'home', panelId: null, sessionId: null, nodeId: null });
  assert.equal(inboxRow.getAttribute('data-active'), 'false');
});
