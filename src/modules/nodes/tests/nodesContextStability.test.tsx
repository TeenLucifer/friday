import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import NodeManagerModal from '@/modules/nodes/NodeManagerModal';
import { NodePillSwitcher } from '@/modules/nodes/NodePillSwitcher';
import {
  ACTIVE_NODE_STORAGE_KEY_V3,
  NodesProvider,
  useNodes,
} from '@/modules/nodes/NodesContext';
import type * as ApiModule from '@/shared/api';
import {
  FRIDAY_NODE_UNPAIRED_EVENT,
  FRIDAY_NODES_UPDATED_EVENT,
  getCurrentSelfPeerId,
  setCurrentSelfPeerId,
} from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo } from '@/shared/types';

const SELF_PEER_ID = 'peer-mac-aaa';
const WIN_PEER_ID = 'peer-win-bbb';
const LINUX_PEER_ID = 'peer-linux-ccc';

const nodesListMock = vi.hoisted(() => vi.fn());
const nodesSelfMock = vi.hoisted(() => vi.fn());
const nodesDiscoveredMock = vi.hoisted(() => vi.fn());
const nodesRemoveMock = vi.hoisted(() => vi.fn());

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      nodes: {
        ...actual.api.nodes,
        list: () => nodesListMock(),
        self: () => nodesSelfMock(),
        discovered: () => nodesDiscoveredMock(),
        remove: (nodeId: string) => nodesRemoveMock(nodeId),
      },
    },
  };
});

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  localStorage.clear();
  setCurrentSelfPeerId('');
  nodesListMock.mockReset();
  nodesSelfMock.mockReset();
  nodesDiscoveredMock.mockReset();
  nodesRemoveMock.mockReset();
  nodesSelfMock.mockResolvedValue(
    jsonResponse({
      id: SELF_PEER_ID,
      peerId: SELF_PEER_ID,
      machineName: 'MacBook',
      hostname: 'mac.local',
      port: 3001,
      nodeToken: 'tok-local',
    }),
  );
  nodesDiscoveredMock.mockResolvedValue(jsonResponse({ peers: [] }));
  nodesRemoveMock.mockResolvedValue(jsonResponse({ success: true, removed: true }));
});

afterEach(() => {
  cleanup();
  setCurrentSelfPeerId('');
});

test('NodesProvider populates selfPeerId, preserves references when unchanged, and updates offline status in 0ms on nodes_updated', async () => {
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: SELF_PEER_ID, peerId: SELF_PEER_ID, name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    { id: WIN_PEER_ID, peerId: WIN_PEER_ID, name: 'Win工作机', displayName: 'Win工作机', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false, platform: 'win32' },
  ];
  nodesListMock.mockImplementation(async () =>
    jsonResponse({
      success: true,
      selfPeerId: SELF_PEER_ID,
      nodes: payloadNodes.map((node) => ({ ...node })),
    }),
  );

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(NodesProvider, null, children);
  const { result } = renderHook(() => useNodes(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.isLoading, false);
    assert.equal(result.current.selfPeerId, SELF_PEER_ID);
  });

  assert.equal(getCurrentSelfPeerId(), SELF_PEER_ID);
  assert.equal(result.current.activeNodeId, SELF_PEER_ID);
  assert.equal(localStorage.getItem(ACTIVE_NODE_STORAGE_KEY_V3), SELF_PEER_ID);
  assert.equal(result.current.isLocalNodeId(SELF_PEER_ID), true);
  assert.equal(result.current.isLocalNodeId(WIN_PEER_ID), false);
  assert.equal(result.current.isNodeOffline(WIN_PEER_ID), false);

  const firstNodesRef = result.current.nodes;
  const firstGetNodeLabelRef = result.current.getNodeLabel;

  await act(async () => {
    await result.current.refreshNodes();
  });
  assert.equal(result.current.nodes, firstNodesRef);
  assert.equal(result.current.getNodeLabel, firstGetNodeLabelRef);

  // 0ms offline transition via `friday:nodes-updated` frame (no HTTP round-trip needed).
  const fetchCountBefore = nodesListMock.mock.calls.length;
  act(() => {
    window.dispatchEvent(
      new CustomEvent(FRIDAY_NODES_UPDATED_EVENT, {
        detail: { nodeId: WIN_PEER_ID, status: 'offline' },
      }),
    );
  });

  assert.equal(result.current.nodes[1]?.status, 'offline');
  assert.equal(result.current.isNodeOffline(WIN_PEER_ID), true);
  assert.deepEqual(result.current.onlineNodes.map((n) => n.id), [SELF_PEER_ID]);
  assert.equal(nodesListMock.mock.calls.length, fetchCountBefore);
});

test('NodesProvider keeps paired offline nodes selectable in activeNodeId and clears activeNodeId + emits unpair event on deleteNode', async () => {
  localStorage.setItem(ACTIVE_NODE_STORAGE_KEY_V3, WIN_PEER_ID);
  let currentNodes: WorkbenchNodeInfo[] = [
    { id: SELF_PEER_ID, peerId: SELF_PEER_ID, displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    { id: WIN_PEER_ID, peerId: WIN_PEER_ID, displayName: 'Win工作机', platform: 'win32', url: 'https://192.0.2.10:3443', status: 'offline', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () =>
    jsonResponse({ success: true, selfPeerId: SELF_PEER_ID, nodes: currentNodes }),
  );

  const unpairedEvents: string[] = [];
  const onUnpaired = (event: Event) => {
    unpairedEvents.push(String((event as CustomEvent<{ peerId?: string }>).detail?.peerId ?? ''));
  };
  window.addEventListener(FRIDAY_NODE_UNPAIRED_EVENT, onUnpaired);

  try {
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(NodesProvider, null, children);
    const { result } = renderHook(() => useNodes(), { wrapper });

    await waitFor(() => {
      assert.equal(result.current.isLoading, false);
    });

    // Paired offline node remains inspectable (read-only) rather than being hidden/forcibly evicted.
    assert.equal(result.current.activeNodeId, WIN_PEER_ID);
    assert.equal(result.current.isNodeOffline(WIN_PEER_ID), true);

    // A partial inventory refresh must not silently redirect reads or writes to this computer.
    currentNodes = [currentNodes[0]!];
    await act(async () => { await result.current.refreshNodes(); });
    assert.equal(result.current.activeNodeId, WIN_PEER_ID);
    assert.equal(result.current.activeNode, null);
    assert.equal(result.current.isNodeOffline(WIN_PEER_ID), true);
    assert.equal(localStorage.getItem(ACTIVE_NODE_STORAGE_KEY_V3), WIN_PEER_ID);

    // Explicit unpair resets the active machine and broadcasts an unpair event.
    await act(async () => {
      await result.current.deleteNode(WIN_PEER_ID);
    });

    assert.equal(result.current.activeNodeId, SELF_PEER_ID);
    assert.equal(localStorage.getItem(ACTIVE_NODE_STORAGE_KEY_V3), SELF_PEER_ID);
    assert.deepEqual(unpairedEvents, [WIN_PEER_ID]);
  } finally {
    window.removeEventListener(FRIDAY_NODE_UNPAIRED_EVENT, onUnpaired);
  }
});

test('NodePillSwitcher shows all paired nodes (including offline with badge) by default and supports onlineOnly mode', async () => {
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: SELF_PEER_ID, peerId: SELF_PEER_ID, displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    { id: WIN_PEER_ID, peerId: WIN_PEER_ID, displayName: 'Win工作机', platform: 'win32', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false },
    { id: LINUX_PEER_ID, peerId: LINUX_PEER_ID, displayName: '小新 Linux', platform: 'linux', url: 'http://192.0.2.20:3001', status: 'offline', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () =>
    jsonResponse({ success: true, selfPeerId: SELF_PEER_ID, nodes: payloadNodes }),
  );

  const onSelectNode = vi.fn();
  const { rerender } = render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodePillSwitcher, {
        selectedNodeId: SELF_PEER_ID,
        onSelectNode,
      }),
    ),
  );

  await screen.findByTestId(`node-pill-${WIN_PEER_ID}`);
  assert.ok(screen.getByTestId(`node-pill-${SELF_PEER_ID}`));
  const offlinePill = screen.getByTestId(`node-pill-${LINUX_PEER_ID}`);
  assert.equal(offlinePill.getAttribute('data-node-offline'), 'true');
  assert.equal(offlinePill.textContent?.includes('离线'), false);
  assert.ok(offlinePill.getAttribute('title')?.includes('离线'));

  rerender(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodePillSwitcher, {
        selectedNodeId: SELF_PEER_ID,
        onSelectNode,
        onlineOnly: true,
      }),
    ),
  );
  assert.equal(screen.queryByTestId(`node-pill-${LINUX_PEER_ID}`), null);
});

test('NodePillSwitcher returns null when only a single local node exists (v3.4.2)', async () => {
  nodesListMock.mockResolvedValueOnce(
    jsonResponse({
      success: true,
      selfPeerId: SELF_PEER_ID,
      nodes: [
        { id: SELF_PEER_ID, peerId: SELF_PEER_ID, displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
      ] satisfies WorkbenchNodeInfo[],
    }),
  );

  render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodePillSwitcher, {
        selectedNodeId: SELF_PEER_ID,
        onSelectNode: vi.fn(),
      }),
    ),
  );

  await waitFor(() => {
    assert.equal(screen.queryByTestId('node-pill-switcher'), null);
  });
});

test('NodeManagerModal displays paired online/offline nodes, renders LAN discovered unpaired peers with one-click prefill, and handles 404 gracefully', async () => {
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: SELF_PEER_ID, peerId: SELF_PEER_ID, displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    { id: WIN_PEER_ID, peerId: WIN_PEER_ID, displayName: 'Win工作机', platform: 'win32', url: 'https://192.0.2.10:3443', status: 'offline', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () =>
    jsonResponse({ success: true, selfPeerId: SELF_PEER_ID, nodes: payloadNodes }),
  );
  nodesDiscoveredMock.mockResolvedValueOnce(
    jsonResponse({
      peers: [
        {
          peerId: 'node-lan-linux',
          machineName: '小新 Linux',
          platform: 'linux',
          url: 'http://192.168.1.88:3001',
          urls: ['http://192.168.1.88:3001'],
          lastSeenAt: '2026-12-10T03:00:00.000Z',
        },
      ],
    }),
  );

  const { unmount } = render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodeManagerModal, { isOpen: true, onClose: vi.fn() }),
    ),
  );

  await screen.findByText('Win工作机');
  assert.ok(screen.getByTitle('离线'));

  const peerCard = await screen.findByTestId('discovered-peer-node-lan-linux');
  assert.ok(within(peerCard).getByText('LINUX'));
  assert.ok(within(peerCard).getByText('小新 Linux'));
  assert.ok(within(peerCard).getByText('http://192.168.1.88:3001'));

  fireEvent.click(screen.getByTestId('discovered-peer-pair-node-lan-linux'));
  assert.equal((screen.getByDisplayValue('小新 Linux') as HTMLInputElement).value, '小新 Linux');
  assert.equal((screen.getByDisplayValue('http://192.168.1.88:3001') as HTMLInputElement).value, 'http://192.168.1.88:3001');

  unmount();
  nodesDiscoveredMock.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
  render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodeManagerModal, { isOpen: true, onClose: vi.fn() }),
    ),
  );
  await screen.findByText('未发现局域网节点');
});

test('NodesContext.isNodeOffline treats unknown third-party relayed peerIds as offline read-only once nodes finish loading', async () => {
  nodesListMock.mockResolvedValue(
    jsonResponse({
      selfPeerId: SELF_PEER_ID,
      nodes: [
        { id: SELF_PEER_ID, name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
        { id: WIN_PEER_ID, name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
        { id: LINUX_PEER_ID, name: '小新Linux', displayName: '小新Linux', status: 'offline', isLocal: false, platform: 'linux' },
      ] satisfies WorkbenchNodeInfo[],
    }),
  );

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(NodesProvider, null, children);
  const { result } = renderHook(() => useNodes(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.isLoading, false);
    assert.equal(result.current.selfPeerId, SELF_PEER_ID);
  });

  // Self and directly paired online peer are online (false).
  assert.equal(result.current.isNodeOffline(SELF_PEER_ID), false);
  assert.equal(result.current.isNodeOffline(WIN_PEER_ID), false);
  // Directly paired offline peer is offline (true).
  assert.equal(result.current.isNodeOffline(LINUX_PEER_ID), true);
  // Unknown third-party relayed peerId (not in direct `nodes` list) defaults to offline read-only (true).
  assert.equal(result.current.isNodeOffline('peer-relayed-third-party'), true);
});

test('NodeManagerModal portals directly to document.body at z-[9900] and closes on Escape (UX-01)', async () => {
  nodesListMock.mockResolvedValue(
    jsonResponse({
      selfPeerId: SELF_PEER_ID,
      nodes: [
        { id: SELF_PEER_ID, name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
      ] satisfies WorkbenchNodeInfo[],
    }),
  );

  const onClose = vi.fn();
  const { container } = render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodeManagerModal, { isOpen: true, onClose }),
    ),
  );

  const modal = await screen.findByTestId('node-manager-modal-backdrop');
  assert.equal(modal.parentElement, document.body);
  assert.equal(container.contains(modal), false);
  assert.ok(modal.className.includes('z-[9900]'));
  assert.equal(modal.hasAttribute('data-escape-layer'), true);

  fireEvent.keyDown(window, { key: 'Escape' });
  assert.equal(onClose.mock.calls.length, 1);
});

test('NodesContext.registerMirroredNodes surfaces 2-hop synced nodes in NodePillSwitcher with offline badge (UX-05)', async () => {
  nodesListMock.mockResolvedValue(
    jsonResponse({
      selfPeerId: SELF_PEER_ID,
      nodes: [
        { id: SELF_PEER_ID, name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
        { id: WIN_PEER_ID, name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false, platform: 'win32' },
      ] satisfies WorkbenchNodeInfo[],
    }),
  );

  function Harness() {
    const { registerMirroredNodes } = useNodes();
    React.useEffect(() => {
      registerMirroredNodes?.([
        { id: 'node-e2e-gamma', displayName: 'Gamma 二跳机', status: 'offline' },
      ]);
    }, [registerMirroredNodes]);
    return React.createElement(
      React.Fragment,
      null,
      React.createElement('div', { 'data-testid': 'switcher-all' }, React.createElement(NodePillSwitcher, { selectedNodeId: SELF_PEER_ID, onSelectNode: vi.fn() })),
      React.createElement('div', { 'data-testid': 'switcher-online' }, React.createElement(NodePillSwitcher, { selectedNodeId: SELF_PEER_ID, onSelectNode: vi.fn(), onlineOnly: true })),
    );
  }

  render(React.createElement(NodesProvider, null, React.createElement(Harness)));

  const allContainer = screen.getByTestId('switcher-all');
  const gammaBtn = await within(allContainer).findByTestId('node-pill-node-e2e-gamma');
  assert.equal(gammaBtn.getAttribute('data-node-offline'), 'true');
  assert.ok(gammaBtn.textContent?.includes('Gamma 二跳机'));
  assert.equal(gammaBtn.textContent?.includes('离线'), false);
  assert.ok(gammaBtn.getAttribute('title')?.includes('离线'));

  // onlineOnly mode still excludes offline 2-hop mirrored nodes.
  const onlineContainer = screen.getByTestId('switcher-online');
  assert.equal(within(onlineContainer).queryByTestId('node-pill-node-e2e-gamma'), null);
});
