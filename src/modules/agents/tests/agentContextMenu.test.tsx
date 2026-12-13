import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  buildAgentContextMenuItems,
  isCoordinatorAgent,
} from '@/modules/agents/agentContextMenu';
import type { AgentRecord } from '@/modules/agents/types';

const mockUpdateAgent = vi.fn();
const mockResetAgentSession = vi.fn();
const mockDeleteAgent = vi.fn();
const mockRefreshAgents = vi.fn();
const mockStartDmChannel = vi.fn();
const mockOpenRepoDrawer = vi.fn();
const mockOpenTaskSession = vi.fn();
const mockLaunchTaskTerminal = vi.fn();
const mockOpenTaskFile = vi.fn();
const mockOpenKanban = vi.fn();
const mockSetFocusedTask = vi.fn();

let mockAgentsList: AgentRecord[] = [];
let mockNodesList: Array<{
  id: string;
  name: string;
  displayName: string;
  status: 'online' | 'offline';
  isLocal: boolean;
  platform?: string;
}> = [];

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodesList,
    activeNodeId: 'local',
    activeNode: mockNodesList[0]!,
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/modules/agents/AgentsContext', () => ({
  useAgentsOptional: () => ({
    agents: mockAgentsList,
    isLoading: false,
    error: null,
    globalTemplate: null,

    isLoadingTemplates: false,
    refreshTemplates: vi.fn(),
    refreshAgents: mockRefreshAgents,
    updateAgent: mockUpdateAgent,
    resetAgentSession: mockResetAgentSession,
    deleteAgent: mockDeleteAgent,
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    availableRepos: [],
    openRepoDrawer: mockOpenRepoDrawer,
    setFocusedTask: mockSetFocusedTask,
    workspaceActions: {
      openKanban: mockOpenKanban,
      openTaskFile: mockOpenTaskFile,
      openTaskSession: mockOpenTaskSession,
      launchTaskTerminal: mockLaunchTaskTerminal,
    },
  }),
}));

vi.mock('@/modules/group-chat', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    useGroupChatOptional: () => ({
      startDmChannel: mockStartDmChannel,
      openGroupChat: vi.fn(),
    }),
  };
});

vi.mock('@/shared/context/SessionProtectionContext', () => ({
  useBusySessionIdSet: () => new Set<string>(),
  useBusySessionIdSetOptional: () => new Set<string>(),
}));

vi.mock('@/modules/agents/AgentEditModal', () => ({
  default: ({ open, agent, onClose }: { open: boolean; agent: AgentRecord; onClose: () => void }) => {
    if (!open) return null;
    return (
      <div data-testid="mock-agent-edit-modal" data-agent-id={agent.id} data-node-id={agent.nodeId}>
        <span>编辑：{agent.name}</span>
        <button type="button" onClick={onClose}>关闭</button>
      </div>
    );
  },
}));

const { default: SidebarAgentsPanel } = await import('@/modules/agents/SidebarAgentsPanel');
const { default: TeamBoard } = await import('@/modules/agents/TeamBoard');

function makeAgent(overrides: Partial<AgentRecord> & Pick<AgentRecord, 'id' | 'name' | 'isCoordinator'>): AgentRecord {
  return {
    nodeId: 'local',
    nodeName: 'MacBook',
    provider: 'agy',
    sessionId: 'sess-default',
    avatarPokemonId: 7,
    workspaceDir: `/workbench/agents/${overrides.id}`,
    launchCwd: `/workbench/agents/${overrides.id}`,
    status: 'active',
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
    projects: [],
    archivedProjects: [],
    assignedTasks: [],
    alive: true,
    busy: false,
    ptyState: 'idle',
    ...overrides,
  };
}

beforeEach(() => {
  mockUpdateAgent.mockReset().mockResolvedValue({});
  mockResetAgentSession.mockReset().mockResolvedValue({});
  mockDeleteAgent.mockReset().mockResolvedValue(undefined);
  mockRefreshAgents.mockReset().mockResolvedValue([]);
  mockStartDmChannel.mockReset().mockResolvedValue(null);
  mockOpenRepoDrawer.mockReset();
  mockOpenTaskSession.mockReset();
  mockLaunchTaskTerminal.mockReset();
  mockOpenTaskFile.mockReset();
  mockOpenKanban.mockReset();
  mockSetFocusedTask.mockReset();

  mockNodesList = [
    { id: 'local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
  ];

  mockAgentsList = [
    makeAgent({
      id: 'friday-high',
      name: '阿尔宙斯',
      isCoordinator: true,
      avatarPokemonId: 493,
      sessionId: 'sess-arceus',
    }),
    makeAgent({
      id: 'win-eng-4',
      name: 'Win 工程 4 号',
      isCoordinator: false,
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      provider: 'codex',
      sessionId: 'sess-win-4',
      avatarPokemonId: 991,
      workspaceDir: 'D:/workbench/agents/win-eng-4',
      launchCwd: 'D:/workbench/agents/win-eng-4',
    }),
    makeAgent({
      id: 'archived-eng',
      name: '老兵 1 号',
      isCoordinator: false,
      nodeId: 'node-win',
      nodeName: 'Win工作机',
      status: 'archived',
      sessionId: null,
      alive: false,
      avatarPokemonId: 133,
    }),
    makeAgent({
      id: 'archived-coord',
      name: '旧总控',
      isCoordinator: true,
      status: 'archived',
      sessionId: null,
      alive: false,
      avatarPokemonId: 483,
    }),
  ];
});

afterEach(() => {
  cleanup();
});

test('buildAgentContextMenuItems enforces coordinator archive+delete lock, non-red archive, and offline archived read-only inspection', () => {
  const noop = () => undefined;
  const onViewAgent = vi.fn();
  const baseHandlers = {
    onOpenTerminal: noop,
    onStartDm: noop,
    onViewAgent,
    onEditAgent: noop,
    onOpenWorkspace: noop,
    onRequestResetSession: noop,
    onRequestArchive: noop,
    onRestoreAgent: noop,
    onRequestDelete: noop,
  };

  const coord = mockAgentsList[0]!;
  assert.equal(isCoordinatorAgent(coord), true);
  const coordItems = buildAgentContextMenuItems(coord, baseHandlers);
  const coordArchive = coordItems.find((item) => item.id === 'archive-agent');
  assert.ok(coordArchive && coordArchive.type !== 'separator' && coordArchive.type !== 'label');
  assert.equal(coordArchive.disabled, true);
  assert.equal(Boolean(coordArchive.danger), false);
  const coordDelete = coordItems.find((item) => item.id === 'delete-agent');
  assert.ok(coordDelete && coordDelete.type !== 'separator' && coordDelete.type !== 'label');
  assert.equal(coordDelete.disabled, true);
  assert.equal(coordDelete.danger, true);

  const winAgent = mockAgentsList[1]!;
  const onlineWinItems = buildAgentContextMenuItems(winAgent, baseHandlers);
  const onlineArchive = onlineWinItems.find((item) => item.id === 'archive-agent');
  assert.ok(onlineArchive && onlineArchive.type !== 'separator' && onlineArchive.type !== 'label');
  assert.equal(Boolean(onlineArchive.danger), false);

  const offlineItems = buildAgentContextMenuItems(winAgent, { ...baseHandlers, isNodeOffline: true });
  for (const id of ['open-terminal', 'open-workspace', 'reset-session', 'archive-agent', 'delete-agent']) {
    const item = offlineItems.find((entry) => entry.id === id);
    assert.ok(item && item.type !== 'separator' && item.type !== 'label', `Expected item ${id}`);
    assert.equal(item.disabled, true, `Expected ${id} disabled when node is offline`);
  }
  const offlineDmItem = offlineItems.find((entry) => entry.id === 'start-dm');
  assert.ok(offlineDmItem && offlineDmItem.type !== 'separator' && offlineDmItem.type !== 'label');
  assert.equal(Boolean(offlineDmItem.disabled), false, 'Expected start-dm enabled for read-only DM history when offline');
  assert.equal(offlineDmItem.label, '查看私聊历史（离线只读）');

  const archivedWorker = mockAgentsList[2]!;
  const archivedItems = buildAgentContextMenuItems(archivedWorker, baseHandlers);
  const archivedIds = archivedItems.filter((item) => item.type !== 'separator').map((item) => item.id);
  assert.deepEqual(archivedIds, ['view-agent', 'restore-agent', 'delete-agent']);
  const archivedDelete = archivedItems.find((item) => item.id === 'delete-agent');
  assert.ok(archivedDelete && archivedDelete.type !== 'separator' && archivedDelete.type !== 'label');
  assert.equal(archivedDelete.disabled, false);

  // Offline archived agent still allows clicking 「查看员工详情（离线只读）」!
  const offlineArchivedItems = buildAgentContextMenuItems(archivedWorker, { ...baseHandlers, isNodeOffline: true });
  const offlineArchivedView = offlineArchivedItems.find((item) => item.id === 'view-agent');
  assert.ok(offlineArchivedView && offlineArchivedView.type !== 'separator' && offlineArchivedView.type !== 'label');
  assert.equal(offlineArchivedView.label, '查看员工详情（离线只读）');
  assert.equal(Boolean(offlineArchivedView.disabled), false);
  void offlineArchivedView.onSelect();
  assert.equal(onViewAgent.mock.calls.length, 1);
});

test('SidebarAgentsPanel right-click menu supports remote nodeId actions, 2-step confirm reset/archive/delete, coordinator guard, and archived restore', async () => {
  render(<SidebarAgentsPanel />);

  // 1. Right-click active Win agent -> open workspace forwards `nodeId: 'node-win'`.
  const winRow = screen.getByTestId('agent-row-win-eng-4');
  fireEvent.contextMenu(winRow, { clientX: 120, clientY: 160 });
  const menu = screen.getByTestId('sidebar-agent-context-menu');
  assert.ok(within(menu).getByText('打开终端'));
  assert.ok(within(menu).getByText('发起私聊'));
  assert.ok(within(menu).getByText('编辑员工信息'));
  assert.ok(within(menu).getByText('查看员工工作目录'));
  assert.ok(within(menu).getByText('重置会话（新开对话）'));
  assert.ok(within(menu).getByText('归档员工'));
  assert.ok(within(menu).getByText('删除员工'));

  fireEvent.click(within(menu).getByText('查看员工工作目录'));
  assert.equal(mockOpenRepoDrawer.mock.calls.length, 1);
  assert.equal(mockOpenRepoDrawer.mock.calls[0]?.[0]?.nodeId, 'node-win');
  assert.equal(mockOpenRepoDrawer.mock.calls[0]?.[0]?.path, 'D:/workbench/agents/win-eng-4');

  // 2. Right-click Win agent -> Reset session requires 2-step confirmation and forwards `node-win`.
  fireEvent.contextMenu(winRow, { clientX: 120, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('sidebar-agent-context-menu')).getByText('重置会话（新开对话）'));
  const resetModal = screen.getByTestId('agent-context-confirm-modal');
  assert.ok(resetModal.querySelector('[data-confirm-kind="reset-session"]'));
  assert.equal(mockResetAgentSession.mock.calls.length, 0);
  fireEvent.click(screen.getByTestId('agent-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.equal(mockResetAgentSession.mock.calls.length, 1);
  });
  assert.deepEqual(mockResetAgentSession.mock.calls[0], ['win-eng-4', 'node-win']);

  // 3. Right-click Win agent -> Edit opens AgentEditModal directly.
  fireEvent.contextMenu(winRow, { clientX: 120, clientY: 160 });
  fireEvent.click(within(screen.getByTestId('sidebar-agent-context-menu')).getByText('编辑员工信息'));
  const editModal = screen.getByTestId('mock-agent-edit-modal');
  assert.equal(editModal.getAttribute('data-agent-id'), 'win-eng-4');
  assert.equal(editModal.getAttribute('data-node-id'), 'node-win');
  fireEvent.click(within(editModal).getByText('关闭'));

  // 4. Right-click Coordinator (`总控`) -> delete item is disabled.
  fireEvent.contextMenu(screen.getByTestId('agent-row-friday-high'), { clientX: 100, clientY: 100 });
  const coordMenu = screen.getByTestId('sidebar-agent-context-menu');
  const deleteCoordBtn = within(coordMenu).getByRole('menuitem', { name: /删除员工/ });
  assert.equal(deleteCoordBtn.hasAttribute('disabled'), true);
  fireEvent.keyDown(document, { key: 'Escape' });

  // 5. Expand Win node's archived agents and right-click archived Win agent -> Restore & Delete with 2-step confirm.
  fireEvent.click(screen.getByTestId('agents-node-archived-toggle-node-win'));
  const archivedRow = screen.getByTestId('agent-archived-row-archived-eng');
  fireEvent.contextMenu(archivedRow, { clientX: 140, clientY: 200 });
  const archivedMenu = screen.getByTestId('sidebar-agent-context-menu');
  assert.equal(within(archivedMenu).queryByText('打开终端'), null);
  fireEvent.click(within(archivedMenu).getByText('恢复员工'));
  await waitFor(() => {
    assert.equal(mockUpdateAgent.mock.calls.length, 1);
  });
  assert.deepEqual(mockUpdateAgent.mock.calls[0], ['archived-eng', { status: 'active' }, 'node-win']);

  // Delete archived Win agent with 2-step confirm.
  fireEvent.contextMenu(archivedRow, { clientX: 140, clientY: 200 });
  fireEvent.click(within(screen.getByTestId('sidebar-agent-context-menu')).getByText('删除员工'));
  fireEvent.click(screen.getByTestId('agent-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.equal(mockDeleteAgent.mock.calls.length, 1);
  });
  assert.deepEqual(mockDeleteAgent.mock.calls[0], ['archived-eng', 'node-win']);
});

test('TeamBoard right-click menu works on active & archived cards, respects Shift+Right-Click escape hatch, and confirms archive', async () => {
  render(<TeamBoard />);

  // Shift+Right-Click leaves native browser menu unintercepted (custom menu does NOT open).
  const winCard = screen.getByTestId('team-agent-card-win-eng-4');
  fireEvent.contextMenu(winCard, { clientX: 200, clientY: 180, shiftKey: true });
  assert.equal(screen.queryByTestId('team-agent-context-menu'), null);

  // Normal right-click opens TeamBoard context menu; confirm archive calls updateAgent with `node-win`.
  fireEvent.contextMenu(winCard, { clientX: 200, clientY: 180 });
  const menu = screen.getByTestId('team-agent-context-menu');
  fireEvent.click(within(menu).getByText('归档员工'));
  const archiveModal = screen.getByTestId('agent-context-confirm-modal');
  assert.ok(archiveModal.querySelector('[data-confirm-kind="archive"]'));
  assert.equal(mockUpdateAgent.mock.calls.length, 0);
  fireEvent.click(screen.getByTestId('agent-context-confirm-modal-confirm'));
  await waitFor(() => {
    assert.equal(mockUpdateAgent.mock.calls.length, 1);
  });
  assert.deepEqual(mockUpdateAgent.mock.calls[0], ['win-eng-4', { status: 'archived' }, 'node-win']);

  // Expand archived section on TeamBoard and verify archived coordinator cannot be deleted.
  fireEvent.click(screen.getByTestId('team-archived-toggle'));
  fireEvent.contextMenu(screen.getByTestId('team-agent-card-archived-coord'), { clientX: 240, clientY: 300 });
  const archivedCoordMenu = screen.getByTestId('team-agent-context-menu');
  const deleteCoordBtn = within(archivedCoordMenu).getByRole('menuitem', { name: /删除员工/ });
  assert.equal(deleteCoordBtn.hasAttribute('disabled'), true);
});
