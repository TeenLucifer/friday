import assert from 'node:assert/strict';

import { StrictMode, useEffect } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { WorkbenchTask } from '@/shared/types';

const wsListeners = new Set<(message: unknown) => void>();

const taskMocks = vi.hoisted(() => ({
  list: vi.fn(),
  bindSession: vi.fn(),
  gitStatus: vi.fn(),
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({
    subscribe: (listener: (message: unknown) => void) => {
      wsListeners.add(listener);
      return () => wsListeners.delete(listener);
    },
  }),
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' }],
    activeNodeId: 'local',
    activeNode: { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online' },
    setActiveNodeId: vi.fn(),
    refreshNodes: vi.fn(),
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const actualApi = actual.api as Record<string, unknown>;
  const actualTasks = actualApi.tasks as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...actualApi,
      tasks: {
        ...actualTasks,
        list: (...args: unknown[]) => taskMocks.list(...args),
        bindSession: (...args: unknown[]) => taskMocks.bindSession(...args),
      },
      gitStatus: (...args: unknown[]) => taskMocks.gitStatus(...args),
    },
  };
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const ACTIVE_TASK: WorkbenchTask = {
  id: 'task-1',
  title: '任务一',
  status: 'in_progress',
  priority: 'high',
  repos: [],
  sessions: [{ provider: 'agy', id: 'sess-1', label: 'Untitled AGY Session' }],
  createdAt: '2026-12-08T00:00:00.000Z',
  updatedAt: '2026-12-08T00:00:00.000Z',
  checklist: { done: 0, total: 0 },
  taskDir: '/workbench/tasks/task-1',
  readmePath: '/workbench/tasks/task-1/README.md',
  files: [],
};

const ARCHIVED_TASK: WorkbenchTask = {
  ...ACTIVE_TASK,
  id: 'task-archived',
  title: '历史归档任务',
  status: 'archived',
  sessions: [],
};

beforeEach(() => {
  wsListeners.clear();
  taskMocks.list.mockReset();
  taskMocks.bindSession.mockReset();
  taskMocks.gitStatus.mockReset();
  taskMocks.bindSession.mockResolvedValue(jsonResponse({ ok: true }));
  taskMocks.gitStatus.mockResolvedValue(jsonResponse({ branch: 'main', files: [] }));
});

afterEach(() => {
  cleanup();
});

const { TasksProvider, useTasks } = await import('@/modules/tasks/context/TasksContext');

function TasksProbe({ onValue }: { onValue: (val: ReturnType<typeof useTasks>) => void }) {
  const val = useTasks();
  useEffect(() => {
    onValue(val);
  });
  return null;
}

test('TasksProvider performs a single initial local fetch, prevents stale responses from clobbering archived tasks, and reliably persists session title bindings', async () => {
  let resolveSlowInitial: ((res: Response) => void) | null = null;
  taskMocks.list.mockImplementationOnce(
    () =>
      new Promise<Response>((resolve) => {
        resolveSlowInitial = resolve;
      }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };

  render(
    <TasksProvider>
      <TasksProbe
        onValue={(val) => {
          box.ctx = val;
        }}
      />
    </TasksProvider>,
  );

  // 1. Mount with activeNodeId='local' fires ONLY ONE initial local fetch (no duplicate fetch).
  assert.equal(taskMocks.list.mock.calls.length, 1);

  // 2. Newer archived fetch resolves BEFORE the slow initial non-archived fetch.
  taskMocks.list.mockResolvedValueOnce(
    jsonResponse({
      tasks: [ACTIVE_TASK, ARCHIVED_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb',
    }),
  );
  await act(async () => {
    await box.ctx!.loadArchivedTasks('local');
  });
  assert.equal(box.ctx!.tasks.length, 2);

  // Now the older non-archived request resolves late -> per-node sequence guard must discard it!
  await act(async () => {
    resolveSlowInitial?.(
      jsonResponse({
        tasks: [ACTIVE_TASK],
        availableRepos: [],
        workbenchRoot: '/workbench',
        workbenchProjectId: 'wb',
      }),
    );
    await Promise.resolve();
  });
  assert.equal(box.ctx!.tasks.length, 2);
  assert.ok(box.ctx!.tasks.some((t) => t.id === 'task-archived'));

  // 3. Receiving session_upserted with a real title persists bindSession cleanly outside setState updater.
  act(() => {
    for (const listener of wsListeners) {
      listener({
        type: 'projects_updated',
        kind: 'session_upserted',
        sessionId: 'sess-1',
        session: { id: 'sess-1', summary: '前端性能优化' },
      });
    }
  });

  await waitFor(() => {
    assert.equal(box.ctx!.tasks.find((t) => t.id === 'task-1')?.sessions[0]?.label, '前端性能优化');
  });
  assert.equal(taskMocks.bindSession.mock.calls.length, 1);
  assert.deepEqual(taskMocks.bindSession.mock.calls[0], [
    'task-1',
    { provider: 'agy', id: 'sess-1', label: '前端性能优化' },
    'local',
  ]);
});

test('TasksProvider persists session title binding exactly once even under React StrictMode', async () => {
  taskMocks.list.mockImplementation(async () =>
    jsonResponse({
      tasks: [ACTIVE_TASK],
      availableRepos: [],
      workbenchRoot: '/workbench',
      workbenchProjectId: 'wb',
    }),
  );

  const box: { ctx: ReturnType<typeof useTasks> | null } = { ctx: null };

  render(
    <StrictMode>
      <TasksProvider>
        <TasksProbe
          onValue={(val) => {
            box.ctx = val;
          }}
        />
      </TasksProvider>
    </StrictMode>,
  );

  await waitFor(() => {
    assert.equal(box.ctx?.tasks.length, 1);
  });

  act(() => {
    for (const listener of wsListeners) {
      listener({
        type: 'projects_updated',
        kind: 'session_upserted',
        sessionId: 'sess-1',
        session: { id: 'sess-1', summary: '严格模式标题同步' },
      });
    }
  });

  await waitFor(() => {
    assert.equal(box.ctx?.tasks[0]?.sessions[0]?.label, '严格模式标题同步');
  });
  assert.equal(taskMocks.bindSession.mock.calls.length, 1);
});
