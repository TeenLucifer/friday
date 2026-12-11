import assert from 'node:assert/strict';

import { cleanup, renderHook, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type * as ApiModule from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { WorkbenchNodeInfo } from '@/shared/types';

const SELF_PEER_ID = 'peer-mac-self';

const mockNodesState = vi.hoisted(() => ({
  selfPeerId: 'peer-mac-self',
  nodes: [] as WorkbenchNodeInfo[],
  activeNodeId: 'peer-mac-self',
}));

const runningSessionsMock = vi.hoisted(() => vi.fn());

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: mockNodesState.selfPeerId,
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
    getNodeLabel: (id?: string | null) => id ?? mockNodesState.selfPeerId,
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
  setCurrentSelfPeerId(SELF_PEER_ID);
  runningSessionsMock.mockReset();
  mockNodesState.selfPeerId = SELF_PEER_ID;
  mockNodesState.nodes = [
    { id: SELF_PEER_ID, name: '本机', displayName: '本机', status: 'online', isLocal: true },
  ];
  mockNodesState.activeNodeId = SELF_PEER_ID;
});

afterEach(() => {
  cleanup();
});

test('SessionProtectionProvider polls local and online remote nodes concurrently and tolerates single-node failures', async () => {
  mockNodesState.nodes = [
    { id: SELF_PEER_ID, name: '本机', displayName: '本机', status: 'online', isLocal: true },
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

test('SessionProtectionProvider never polls an offline remote activeNodeId and only keeps local running sessions', async () => {
  mockNodesState.nodes = [
    { id: SELF_PEER_ID, name: '本机', displayName: '本机', status: 'online', isLocal: true },
    { id: 'node-win', name: 'Win工作机', displayName: 'Win工作机', status: 'offline', isLocal: false },
  ];
  mockNodesState.activeNodeId = 'node-win';

  runningSessionsMock.mockImplementation(async (nodeId?: string) => {
    if (!nodeId) {
      return {
        ok: true,
        json: async () => ({
          data: { sessions: [{ sessionId: 'local-running-only', startedAt: 1_700_000_000_000 }] },
        }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        data: { sessions: [{ sessionId: 'should-never-be-polled', startedAt: 1_700_000_002_000 }] },
      }),
    };
  });

  const { SessionProtectionProvider, useBusySessionIdSet } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useBusySessionIdSet(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.has('local-running-only'), true);
  });

  assert.equal(result.current.has('should-never-be-polled'), false);
  assert.deepEqual(
    runningSessionsMock.mock.calls.map((call) => call[0]),
    [undefined],
  );
});

test('SessionProtectionProvider skips remote proxy polling during cold start when selfPeerId is not hydrated yet', async () => {
  // Cold start: localStorage restored activeNodeId before GET /api/nodes resolves (selfPeerId === '' & nodes === []).
  setCurrentSelfPeerId('');
  mockNodesState.selfPeerId = '';
  mockNodesState.nodes = [];
  mockNodesState.activeNodeId = SELF_PEER_ID;

  runningSessionsMock.mockImplementation(async (nodeId?: string) => {
    if (!nodeId) {
      return {
        ok: true,
        json: async () => ({
          data: { sessions: [{ sessionId: 'cold-start-local', startedAt: 1_700_000_000_000 }] },
        }),
      };
    }
    return { ok: false, status: 404 };
  });

  const { SessionProtectionProvider, useBusySessionIdSet } = await import('@/shared/context/SessionProtectionContext');
  const wrapper = ({ children }: { children: React.ReactNode }) =>
    React.createElement(SessionProtectionProvider, null, children);
  const { result } = renderHook(() => useBusySessionIdSet(), { wrapper });

  await waitFor(() => {
    assert.equal(result.current.has('cold-start-local'), true);
  });

  assert.deepEqual(
    runningSessionsMock.mock.calls.map((call) => call[0]),
    [undefined],
  );
});
