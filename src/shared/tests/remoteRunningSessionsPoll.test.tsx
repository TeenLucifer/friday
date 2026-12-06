import assert from 'node:assert/strict';

import { cleanup, renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type * as ApiModule from '@/shared/api';
import type { WorkbenchNodeInfo } from '@/shared/types';

const mockNodesState = vi.hoisted(() => ({
  nodes: [] as WorkbenchNodeInfo[],
  activeNodeId: 'local',
}));

const runningSessionsMock = vi.hoisted(() => vi.fn());

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: mockNodesState.nodes,
    activeNodeId: mockNodesState.activeNodeId,
    activeNode: mockNodesState.nodes.find((node) => node.id === mockNodesState.activeNodeId) ?? mockNodesState.nodes[0],
    setActiveNodeId: vi.fn(),
    isLoading: false,
    refreshNodes: vi.fn(),
    getSelfPairingInfo: vi.fn(),
    createNode: vi.fn(),
    updateNode: vi.fn(),
    deleteNode: vi.fn(),
    testNode: vi.fn(),
    getNodeLabel: (id?: string | null) => id ?? 'local',
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      runningSessions: (nodeId?: string) => runningSessionsMock(nodeId),
    },
  };
});

beforeEach(() => {
  runningSessionsMock.mockReset();
  mockNodesState.nodes = [
    { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
  ];
  mockNodesState.activeNodeId = 'local';
});

afterEach(() => {
  cleanup();
});

test('SessionProtectionProvider polls local and online remote nodes concurrently and tolerates single-node failures', async () => {
  mockNodesState.nodes = [
    { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'online', isLocal: false },
    { id: 'node-broken', name: '故障机', displayName: '故障机', status: 'online', isLocal: false },
    { id: 'node-offline', name: '离线机', displayName: '离线机', status: 'offline', isLocal: false },
  ];
  mockNodesState.activeNodeId = 'node-win';

  runningSessionsMock.mockImplementation(async (nodeId?: string) => {
    if (!nodeId) {
      return {
        ok: true,
        json: async () => ({
          data: { sessions: [{ sessionId: 'local-running-1', startedAt: 1_700_000_000_000 }] },
        }),
      };
    }
    if (nodeId === 'node-win') {
      return {
        ok: true,
        json: async () => ({
          data: { sessions: [{ sessionId: 'remote-running-1', startedAt: 1_700_000_001_000 }] },
        }),
      };
    }
    if (nodeId === 'node-broken') {
      throw new Error('ECONNREFUSED');
    }
    return { ok: false, status: 502 };
  });

  const { SessionProtectionProvider, useBusySessionIdSet } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useBusySessionIdSet(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.has('local-running-1'), true);
    assert.equal(result.current.has('remote-running-1'), true);
  });

  const requestedNodeIds = runningSessionsMock.mock.calls.map((call) => call[0]);
  assert.deepEqual(requestedNodeIds, [undefined, 'node-broken', 'node-win']);
});

test('SessionProtectionProvider includes activeNodeId even if nodes list marks it offline transiently', async () => {
  mockNodesState.nodes = [
    { id: 'local', name: '本机', displayName: '本机', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'offline', isLocal: false },
  ];
  mockNodesState.activeNodeId = 'node-win';

  runningSessionsMock.mockImplementation(async (nodeId?: string) => {
    if (nodeId === 'node-win') {
      return {
        ok: true,
        json: async () => ({
          data: { sessions: [{ sessionId: 'remote-recovered-1', startedAt: 1_700_000_002_000 }] },
        }),
      };
    }
    return { ok: true, json: async () => ({ data: { sessions: [] } }) };
  });

  const { SessionProtectionProvider, useBusySessionIdSet } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useBusySessionIdSet(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.has('remote-recovered-1'), true);
  });

  assert.deepEqual(
    runningSessionsMock.mock.calls.map((call) => call[0]),
    [undefined, 'node-win'],
  );
});
