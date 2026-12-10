import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import NodeManagerModal from '@/modules/nodes/NodeManagerModal';
import { NodePillSwitcher } from '@/modules/nodes/NodePillSwitcher';
import { NodesProvider, useNodes } from '@/modules/nodes/NodesContext';
import type * as ApiModule from '@/shared/api';
import type { WorkbenchNodeInfo } from '@/shared/types';

const nodesListMock = vi.hoisted(() => vi.fn());
const nodesSelfMock = vi.hoisted(() => vi.fn());
const nodesDiscoveredMock = vi.hoisted(() => vi.fn());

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
      },
    },
  };
});

beforeEach(() => {
  localStorage.clear();
  nodesListMock.mockReset();
  nodesSelfMock.mockReset();
  nodesDiscoveredMock.mockReset();
  nodesSelfMock.mockResolvedValue(
    new Response(
      JSON.stringify({ id: 'local', machineName: 'MacBook', hostname: 'mac.local', port: 3001, nodeToken: 'tok-local' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
  nodesDiscoveredMock.mockResolvedValue(
    new Response(JSON.stringify({ peers: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
});

afterEach(() => {
  cleanup();
});

test('NodesProvider preserves nodes and getNodeLabel references when refreshNodes returns unchanged content', async () => {
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: 'local', name: '本机', displayName: 'MacBook', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () => new Response(JSON.stringify({
    nodes: payloadNodes.map((node) => ({ ...node })),
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(NodesProvider, null, children);
  const { result } = renderHook(() => useNodes(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.nodes.length, 2);
  });

  const firstNodesRef = result.current.nodes;
  const firstGetNodeLabelRef = result.current.getNodeLabel;

  await act(async () => {
    await result.current.refreshNodes();
  });

  assert.equal(result.current.nodes, firstNodesRef);
  assert.equal(result.current.getNodeLabel, firstGetNodeLabelRef);

  // When a node actually changes status, nodes updates to reflect the new state.
  nodesListMock.mockImplementationOnce(async () => new Response(JSON.stringify({
    nodes: [
      payloadNodes[0],
      { ...payloadNodes[1], status: 'offline' },
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  await act(async () => {
    await result.current.refreshNodes();
  });

  assert.notEqual(result.current.nodes, firstNodesRef);
  assert.equal(result.current.nodes[1]?.status, 'offline');
});

test('NodesProvider falls back to local on initial boot when persisted activeNodeId is an offline remote node', async () => {
  localStorage.setItem('cloudcli.active-node-id', 'node-linux-offline');
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: 'local', name: '本机', displayName: 'MacBook', status: 'online', isLocal: true },
    { id: 'node-linux-offline', name: '小新 Linux', displayName: '小新 Linux', url: 'http://192.0.2.20:3001', status: 'offline', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () => new Response(JSON.stringify({
    nodes: payloadNodes,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(NodesProvider, null, children);
  const { result } = renderHook(() => useNodes(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.isLoading, false);
    assert.equal(result.current.activeNodeId, 'local');
  });

  assert.equal(result.current.activeNode.id, 'local');
  assert.equal(localStorage.getItem('cloudcli.active-node-id'), 'local');
});

test('NodesProvider exports onlineNodes and automatically falls back activeNodeId to local when an active remote node goes offline or is deleted', async () => {
  localStorage.setItem('cloudcli.active-node-id', 'node-win-online');
  const initialNodes: WorkbenchNodeInfo[] = [
    { id: 'local', name: '本机', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    { id: 'node-win-online', name: 'Win工作机', displayName: 'Win工作机', platform: 'win32', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false },
    { id: 'node-linux-offline', name: '小新 Linux', displayName: '小新 Linux', platform: 'linux', url: 'http://192.0.2.20:3001', status: 'offline', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () => new Response(JSON.stringify({
    nodes: initialNodes,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(NodesProvider, null, children);
  const { result } = renderHook(() => useNodes(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.isLoading, false);
  });

  // Online persisted remote node stays active on initial boot; onlineNodes excludes offline Linux node.
  assert.equal(result.current.activeNodeId, 'node-win-online');
  assert.deepEqual(
    result.current.onlineNodes.map((n) => n.id),
    ['local', 'node-win-online'],
  );

  // When the active remote node transitions to offline on refresh, activeNodeId gracefully falls back to local.
  nodesListMock.mockImplementationOnce(async () => new Response(JSON.stringify({
    nodes: [
      initialNodes[0],
      { ...initialNodes[1], status: 'offline' },
      initialNodes[2],
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  await act(async () => {
    await result.current.refreshNodes();
  });
  assert.equal(result.current.activeNodeId, 'local');
  assert.equal(localStorage.getItem('cloudcli.active-node-id'), 'local');
  assert.deepEqual(result.current.onlineNodes.map((n) => n.id), ['local']);
});

test('NodePillSwitcher renders only onlineNodes and omits offline remote machines', async () => {
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: 'local', name: '本机', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', platform: 'win32', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false },
    { id: 'node-linux-offline', name: '小新 Linux', displayName: '小新 Linux', platform: 'linux', url: 'http://192.0.2.20:3001', status: 'offline', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () => new Response(JSON.stringify({
    nodes: payloadNodes,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  const onSelectNode = vi.fn();
  render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodePillSwitcher, {
        selectedNodeId: 'local',
        onSelectNode,
      }),
    ),
  );

  await screen.findByTestId('node-pill-node-win');
  assert.ok(screen.getByTestId('node-pill-local'));
  assert.equal(screen.queryByTestId('node-pill-node-linux-offline'), null);
});

test('NodeManagerModal displays paired online/offline nodes, renders LAN discovered unpaired peers with one-click prefill, and handles 404 gracefully', async () => {
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: 'local', name: '本机', displayName: 'MacBook', platform: 'darwin', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', platform: 'win32', url: 'https://192.0.2.10:3443', status: 'offline', isLocal: false },
  ];
  nodesListMock.mockImplementation(async () => new Response(JSON.stringify({
    nodes: payloadNodes,
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  nodesDiscoveredMock.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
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
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );

  const { unmount } = render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodeManagerModal, { isOpen: true, onClose: vi.fn() }),
    ),
  );

  // Paired offline node remains visible in NodeManagerModal for management.
  await screen.findByText('Win工作机');
  assert.ok(screen.getByText('离线'));

  // LAN discovered unpaired peer renders with platform badge, machine name, URL, and one-click pair button.
  const peerCard = await screen.findByTestId('discovered-peer-node-lan-linux');
  assert.ok(within(peerCard).getByText('LINUX'));
  assert.ok(within(peerCard).getByText('小新 Linux'));
  assert.ok(within(peerCard).getByText('http://192.168.1.88:3001'));

  fireEvent.click(screen.getByTestId('discovered-peer-pair-node-lan-linux'));
  assert.equal((screen.getByDisplayValue('小新 Linux') as HTMLInputElement).value, '小新 Linux');
  assert.equal((screen.getByDisplayValue('http://192.168.1.88:3001') as HTMLInputElement).value, 'http://192.168.1.88:3001');

  // Legacy backend 404 on /api/nodes/discovered degrades silently without crashing.
  unmount();
  nodesDiscoveredMock.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
  render(
    React.createElement(
      NodesProvider,
      null,
      React.createElement(NodeManagerModal, { isOpen: true, onClose: vi.fn() }),
    ),
  );
  await screen.findByText('暂未发现同局域网内未配对的 FRIDAY 节点');
});
