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
  nodesListMock.mockReset();
});

afterEach(() => {
  cleanup();
});

test('NodesProvider preserves nodes and getNodeLabel references when refreshNodes returns unchanged content', async () => {
  const payloadNodes: WorkbenchNodeInfo[] = [
    { id: 'local', name: '本机', displayName: 'MacBook', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', url: 'https://10.10.24.218:3443', status: 'online', isLocal: false },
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
