import assert from 'node:assert/strict';

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useEditorDocument } from '@/modules/code-editor/hooks/useEditorDocument';
import type { CodeEditorFile } from '@/shared/types';

const mockReadFile = vi.fn();
const mockSaveFile = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback?: string) => fallback ?? _key,
  }),
}));

vi.mock('@/shared/hooks/useFileSystemWatch', () => ({
  useFileSystemWatch: () => {},
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const originalApi = actual.api as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...originalApi,
      readFile: (...args: unknown[]) => mockReadFile(...args),
      saveFile: (...args: unknown[]) => mockSaveFile(...args),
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
  mockReadFile.mockReset();
  mockSaveFile.mockReset();
});

afterEach(() => {
  cleanup();
});

test('B23: useEditorDocument remaps open file path on file/folder rename without losing dirty edits and saves strictly to the new path', async () => {
  mockReadFile.mockResolvedValue(jsonResponse({ content: 'initial content' }));
  mockSaveFile.mockResolvedValue(jsonResponse({ success: true }));

  const initialFile: CodeEditorFile = {
    name: 'old-note.txt',
    path: '/wb/repo/old-note.txt',
    projectId: 'wb-local',
    projectPath: '/wb/repo',
    nodeId: 'local',
  };

  const { result } = renderHook(() => useEditorDocument(initialFile));

  await waitFor(() => {
    assert.equal(result.current.loading, false);
    assert.equal(result.current.content, 'initial content');
  });

  // User makes unsaved edits before the file is renamed in the sidebar tree.
  act(() => {
    result.current.change('edited unsaved content');
  });
  assert.equal(result.current.dirty, true);

  // Direct file rename updates path & name in-place without dropping dirty edits.
  act(() => {
    window.dispatchEvent(
      new CustomEvent('workbench:file-renamed', {
        detail: {
          nodeId: 'local',
          oldPath: '/wb/repo/old-note.txt',
          newPath: '/wb/repo/renamed-note.txt',
          newName: 'renamed-note.txt',
          type: 'file',
        },
      }),
    );
  });

  assert.equal(result.current.file.path, '/wb/repo/renamed-note.txt');
  assert.equal(result.current.file.name, 'renamed-note.txt');
  assert.equal(result.current.content, 'edited unsaved content');
  assert.equal(result.current.dirty, true);

  // Parent directory rename also remaps the open file's path cleanly.
  act(() => {
    window.dispatchEvent(
      new CustomEvent('workbench:file-renamed', {
        detail: {
          nodeId: 'local',
          oldPath: '/wb/repo',
          newPath: '/wb/repo-v2',
          newName: 'repo-v2',
          type: 'directory',
        },
      }),
    );
  });

  assert.equal(result.current.file.path, '/wb/repo-v2/renamed-note.txt');
  assert.equal(result.current.file.name, 'renamed-note.txt');

  // Saving writes strictly to the NEW path (never resurrecting /wb/repo/old-note.txt).
  await act(async () => {
    const ok = await result.current.save();
    assert.equal(ok, true);
  });

  assert.equal(mockSaveFile.mock.calls.length, 1);
  assert.equal(mockSaveFile.mock.calls[0]![1], '/wb/repo-v2/renamed-note.txt');
  assert.equal(mockSaveFile.mock.calls[0]![2], 'edited unsaved content');
});
