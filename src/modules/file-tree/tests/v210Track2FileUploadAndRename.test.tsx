import assert from 'node:assert/strict';

import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  useFileTreeOperations,
  WORKBENCH_FILE_RENAMED_EVENT,
  type WorkbenchFileRenamedDetail,
} from '@/modules/file-tree/hooks/useFileTreeOperations';
import { useFileTreeUpload } from '@/modules/file-tree/hooks/useFileTreeUpload';
import type { Project } from '@/shared/types';

const mockRenameFile = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const originalApi = actual.api as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...originalApi,
      renameFile: (...args: unknown[]) => mockRenameFile(...args),
    },
  };
});

beforeEach(() => {
  mockRenameFile.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('B22: useFileTreeUpload preserves sub-repo targetPath when uploadRootPath is the owning workbench root', async () => {
  const capturedFormData: FormData[] = [];

  class MockXMLHttpRequest {
    status = 200;
    responseText = JSON.stringify({ uploadedCount: 1, requestedFileCount: 1 });
    upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    open = vi.fn();
    setRequestHeader = vi.fn();
    getResponseHeader = vi.fn(() => null);
    send = (body: FormData) => {
      capturedFormData.push(body);
      this.onload?.();
    };
  }

  vi.stubGlobal('XMLHttpRequest', MockXMLHttpRequest);

  const subRepoProject: Project = {
    projectId: 'wb-beta',
    path: 'D:\\friday-e2e-lab\\nodes\\b\\workbench\\第二仓库 space',
    fullPath: 'D:\\friday-e2e-lab\\nodes\\b\\workbench\\第二仓库 space',
    displayName: '第二仓库 space',
  };

  const { result } = renderHook(() =>
    useFileTreeUpload({
      selectedProject: subRepoProject,
      nodeId: 'node-e2e-beta',
      uploadRootPath: 'D:\\friday-e2e-lab\\nodes\\b\\workbench',
      onRefresh: vi.fn(),
      showToast: vi.fn(),
    }),
  );

  const file = new File(['hello'], 'upload-check.txt', { type: 'text/plain' });
  await act(async () => {
    await result.current.uploadFiles([file], 'D:\\friday-e2e-lab\\nodes\\b\\workbench\\第二仓库 space');
  });

  assert.equal(capturedFormData.length, 1);
  assert.equal(
    capturedFormData[0]!.get('targetPath'),
    'D:\\friday-e2e-lab\\nodes\\b\\workbench\\第二仓库 space',
  );
});

test('B23: useFileTreeOperations dispatches workbench:file-renamed with oldPath and newPath after renameFile succeeds', async () => {
  mockRenameFile.mockResolvedValue(
    new Response(JSON.stringify({ success: true, newPath: '/wb/repo/renamed-note.txt' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  );

  const received: WorkbenchFileRenamedDetail[] = [];
  const listener = (event: Event) => {
    received.push((event as CustomEvent<WorkbenchFileRenamedDetail>).detail);
  };
  window.addEventListener(WORKBENCH_FILE_RENAMED_EVENT, listener);

  try {
    const project: Project = { projectId: 'wb-local', path: '/wb/repo', fullPath: '/wb/repo', displayName: 'repo' };
    const { result } = renderHook(() =>
      useFileTreeOperations({
        selectedProject: project,
        nodeId: 'local',
        onRefresh: vi.fn(),
        showToast: vi.fn(),
      }),
    );

    act(() => {
      result.current.handleStartRename({ name: 'old-note.txt', path: '/wb/repo/old-note.txt', type: 'file' });
    });
    act(() => {
      result.current.setRenameValue('renamed-note.txt');
    });
    await act(async () => {
      await result.current.handleConfirmRename();
    });

    assert.equal(received.length, 1);
    assert.deepEqual(received[0], {
      nodeId: 'local',
      oldPath: '/wb/repo/old-note.txt',
      newPath: '/wb/repo/renamed-note.txt',
      newName: 'renamed-note.txt',
      type: 'file',
    });
  } finally {
    window.removeEventListener(WORKBENCH_FILE_RENAMED_EVENT, listener);
  }
});
