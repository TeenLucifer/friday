import assert from 'node:assert/strict';

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { NodesProvider, useNodes } from '@/modules/nodes/NodesContext';
import type * as ApiModule from '@/shared/api';
import type { WorkbenchNodeInfo } from '@/shared/types';

const nodesListMock = vi.hoisted(() => vi.fn());

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      nodes: {
        ...actual.api.nodes,
        list: () => nodesListMock(),
      },
    },
  };
});

beforeEach(() => {
  localStorage.clear();
  nodesListMock.mockReset();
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

test('NodesProvider preserves persisted online remote node on initial boot and keeps user-selected offline node during session until deleted', async () => {
  localStorage.setItem('cloudcli.active-node-id', 'node-win-online');
  const initialNodes: WorkbenchNodeInfo[] = [
    { id: 'local', name: '本机', displayName: 'MacBook', status: 'online', isLocal: true },
    { id: 'node-win-online', name: 'Win工作机', displayName: 'Win工作机', url: 'https://192.0.2.10:3443', status: 'online', isLocal: false },
    { id: 'node-linux-offline', name: '小新 Linux', displayName: '小新 Linux', url: 'http://192.0.2.20:3001', status: 'offline', isLocal: false },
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

  // Online persisted remote node stays active on initial boot
  assert.equal(result.current.activeNodeId, 'node-win-online');

  // User explicitly clicks an offline remote node during the session
  act(() => {
    result.current.setActiveNodeId('node-linux-offline');
  });
  assert.equal(result.current.activeNodeId, 'node-linux-offline');
  assert.equal(localStorage.getItem('cloudcli.active-node-id'), 'node-linux-offline');

  // Subsequent periodic refresh does NOT hijack back to local while the offline node still exists
  await act(async () => {
    await result.current.refreshNodes();
  });
  assert.equal(result.current.activeNodeId, 'node-linux-offline');
  assert.equal(localStorage.getItem('cloudcli.active-node-id'), 'node-linux-offline');

  // If that remote node is removed from inventory, activeNodeId falls back to local and syncs storage
  nodesListMock.mockImplementationOnce(async () => new Response(JSON.stringify({
    nodes: [initialNodes[0]],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

  await act(async () => {
    await result.current.refreshNodes();
  });
  assert.equal(result.current.activeNodeId, 'local');
  assert.equal(localStorage.getItem('cloudcli.active-node-id'), 'local');
});
