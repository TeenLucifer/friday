import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import SidebarNodeSwitcherMenu, { formatUltraCompactNodeLabel } from '@/modules/sidebar/SidebarNodeSwitcherMenu';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo } from '@/shared/types';

const TEST_SELF_PEER_ID = 'peer-mac-local';

type MockNodesContext = {
  selfPeerId: string;
  nodes: WorkbenchNodeInfo[];
  onlineNodes: WorkbenchNodeInfo[];
  activeNodeId: string;
  activeNode: WorkbenchNodeInfo;
  setActiveNodeId: ReturnType<typeof vi.fn>;
  isLocalNodeId: (nodeId?: string | null) => boolean;
  isNodeOffline: (nodeId?: string | null) => boolean;
  isLoading: boolean;
  refreshNodes: ReturnType<typeof vi.fn>;
  getSelfPairingInfo: ReturnType<typeof vi.fn>;
  createNode: ReturnType<typeof vi.fn>;
  updateNode: ReturnType<typeof vi.fn>;
  deleteNode: ReturnType<typeof vi.fn>;
  testNode: ReturnType<typeof vi.fn>;
  getNodeLabel: (nodeId?: string | null) => string;
};

let mockNodesContext: MockNodesContext;

vi.mock('@/modules/nodes', () => ({
  useNodes: () => mockNodesContext,
  NodeManagerModal: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="node-manager-modal" /> : null),
}));

function setupNodes(options: {
  nodes: WorkbenchNodeInfo[];
  activeNodeId: string;
}) {
  const activeNode = options.nodes.find((n) => n.id === options.activeNodeId) ?? options.nodes[0]!;
  mockNodesContext = {
    selfPeerId: TEST_SELF_PEER_ID,
    nodes: options.nodes,
    onlineNodes: options.nodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: options.activeNodeId,
    activeNode,
    setActiveNodeId: vi.fn(),
    isLocalNodeId: (nodeId?: string | null) => !nodeId || nodeId === TEST_SELF_PEER_ID,
    isNodeOffline: (nodeId?: string | null) => {
      if (!nodeId || nodeId === TEST_SELF_PEER_ID) return false;
      const matched = options.nodes.find((n) => n.id === nodeId);
      return Boolean(matched && !matched.isLocal && matched.status !== 'online');
    },
    isLoading: false,
    refreshNodes: vi.fn().mockResolvedValue(options.nodes),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (nodeId?: string | null) =>
      options.nodes.find((n) => n.id === (nodeId || TEST_SELF_PEER_ID))?.displayName ?? '本机',
  };
}

beforeEach(() => {
  setCurrentSelfPeerId(TEST_SELF_PEER_ID);
  setupNodes({
    nodes: [{ id: TEST_SELF_PEER_ID, displayName: '本机', status: 'online', isLocal: true }],
    activeNodeId: TEST_SELF_PEER_ID,
  });
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
});

test('default variant renders compact machine capsule, switches activeNodeId, and opens NodeManagerModal', () => {
  setupNodes({
    nodes: [
      { id: TEST_SELF_PEER_ID, displayName: '测试用户的MacBook Air', machineName: '测试用户的MacBook Air', status: 'online', isLocal: true },
      { id: 'node-win', displayName: 'DESKTOP-TAC2FP7', remoteHostname: 'DESKTOP-TAC2FP7', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false, hasToken: true },
    ],
    activeNodeId: 'node-win',
  });

  render(<SidebarNodeSwitcherMenu />);

  const trigger = screen.getByTestId('node-switcher-trigger');
  assert.ok(trigger.querySelector('[data-pixel-icon="pokeball"]'));
  assert.ok(trigger.textContent?.includes('Win'));
  assert.equal(screen.queryByTestId('node-switcher-menu'), null);
  fireEvent.click(trigger);

  const menu = screen.getByTestId('node-switcher-menu');
  assert.ok(menu.className.includes('friday-gba-menu'));
  assert.ok(menu.textContent?.includes('测试用户的MacBook Air'));
  assert.ok(menu.textContent?.includes('DESKTOP-TAC2FP7'));

  fireEvent.click(screen.getByRole('menuitem', { name: /管理机器/ }));
  assert.ok(screen.getByTestId('node-manager-modal'));

  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole('menuitemradio', { name: /测试用户的MacBook Air/ }));
  assert.equal(mockNodesContext.setActiveNodeId.mock.calls.at(-1)?.[0], TEST_SELF_PEER_ID);
});

test('rail-brand variant renders the color pixel Poké Ball brand button and opens downward-right node menu', () => {
  setupNodes({
    nodes: [
      { id: TEST_SELF_PEER_ID, displayName: '测试用户的MacBook Air', machineName: '测试用户的MacBook Air', status: 'online', isLocal: true },
      { id: 'node-win', displayName: 'Win工作机', remoteHostname: 'DESKTOP-TAC2FP7', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false, hasToken: true },
    ],
    activeNodeId: TEST_SELF_PEER_ID,
  });

  render(<SidebarNodeSwitcherMenu variant="rail-brand" />);

  const trigger = screen.getByTestId('node-switcher-trigger');
  assert.equal(trigger.textContent?.trim(), '');
  assert.ok(trigger.getAttribute('title')?.includes('测试用户的MacBook Air'));
  assert.equal(trigger.getAttribute('aria-label'), 'FRIDAY · 切换机器：Mac');

  fireEvent.click(trigger);
  const menu = screen.getByTestId('node-switcher-menu');
  assert.ok(menu.className.includes('friday-gba-menu'));
  assert.ok(menu.textContent?.includes('Win工作机'));
});

test('SidebarNodeSwitcherMenu keeps paired offline remote nodes visible with offline badge and formats platform labels symmetrically', () => {
  assert.equal(
    formatUltraCompactNodeLabel({ id: TEST_SELF_PEER_ID, displayName: '我的台式机', status: 'online', isLocal: true, platform: 'win32' }),
    'Win',
  );
  assert.equal(
    formatUltraCompactNodeLabel({ id: 'node-mac', displayName: '远端开发机', status: 'online', isLocal: false, platform: 'darwin' }),
    'Mac',
  );
  assert.equal(
    formatUltraCompactNodeLabel({ id: 'node-linux', displayName: '小新服务器', status: 'online', isLocal: false, platform: 'linux' }),
    'Linux',
  );

  setupNodes({
    nodes: [
      { id: TEST_SELF_PEER_ID, displayName: 'MacBook Air', status: 'online', isLocal: true, platform: 'darwin' },
      { id: 'node-win', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      { id: 'node-offline', displayName: '小新 Linux', status: 'offline', isLocal: false, platform: 'linux' },
    ],
    activeNodeId: TEST_SELF_PEER_ID,
  });

  render(<SidebarNodeSwitcherMenu />);
  fireEvent.click(screen.getByTestId('node-switcher-trigger'));
  const menu = screen.getByTestId('node-switcher-menu');
  assert.ok(menu.textContent?.includes('MacBook Air'));
  assert.ok(menu.textContent?.includes('Win工作机'));
  assert.ok(menu.textContent?.includes('小新 Linux'));
  assert.ok(menu.textContent?.includes('离线'));
});
