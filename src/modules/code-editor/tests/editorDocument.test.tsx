import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import { useEditorDocument } from '@/modules/code-editor/hooks/useEditorDocument';
import type { CodeEditorFile } from '@/shared/types';
import { api } from '@/shared/api';

const watch = vi.hoisted(() => ({ changed: (_paths: string[]) => {} }));
vi.mock('@/shared/hooks/useFileSystemWatch', () => ({ useFileSystemWatch: (_paths: string[], callback: (paths: string[]) => void) => { watch.changed = callback; } }));
vi.mock('@/shared/api', async (original) => ({ ...await original<object>(), api: { readFile: vi.fn(), saveFile: vi.fn(), readFileBlob: vi.fn() } }));
const file: CodeEditorFile = { name: 'a.md', path: 'D:/one/a.md', projectId: 'one', projectPath: 'D:/one' };
const response = (content: string) => new Response(JSON.stringify({ content }), { status: 200, headers: { 'Content-Type': 'application/json' } });
beforeEach(() => {
  vi.mocked(api.readFile).mockReset().mockImplementation(async () => response('original'));
  vi.mocked(api.saveFile).mockReset().mockImplementation(async () => new Response('{}', { status: 200 }));
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

test('saving uses the file owner and a snapshot of the edited content', async () => {
  const view = renderHook(() => useEditorDocument(file));
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  expect(api.readFile).toHaveBeenCalledWith('one', 'D:/one/a.md');
  act(() => view.result.current.change('edited'));
  await act(() => view.result.current.save());
  expect(api.saveFile).toHaveBeenCalledWith('one', 'D:/one/a.md', 'edited');
  expect(view.result.current.dirty).toBe(false);
});

test('save can flush the Markdown library before its debounced input notification', async () => {
  const view = renderHook(() => useEditorDocument(file));
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  await act(() => view.result.current.save('last keystroke'));
  expect(api.saveFile).toHaveBeenCalledWith('one', file.path, 'last keystroke');
  expect(view.result.current.content).toBe('last keystroke');
  expect(view.result.current.dirty).toBe(false);
});

test('disk events refresh a clean file and preserve dirty edits until explicit overwrite or reload', async () => {
  const view = renderHook(() => useEditorDocument(file));
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  vi.mocked(api.readFile).mockResolvedValue(response('agent update'));
  act(() => watch.changed(['D:\\one\\a.md']));
  await waitFor(() => expect(view.result.current.content).toBe('agent update'));
  act(() => view.result.current.change('my edits'));
  act(() => watch.changed([file.path]));
  expect(view.result.current.content).toBe('my edits');
  expect(view.result.current.externalChanged).toBe(true);
  await act(() => view.result.current.save());
  expect(api.saveFile).not.toHaveBeenCalled();
  await act(() => view.result.current.save(undefined, { forceOverwrite: true }));
  expect(api.saveFile).toHaveBeenCalledWith('one', file.path, 'my edits');
  expect(view.result.current.externalChanged).toBe(false);
});

test('an old file read cannot replace a newly opened file', async () => {
  let finish!: (response: Response) => void;
  vi.mocked(api.readFile).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; })).mockResolvedValue(response('second'));
  const view = renderHook(({ target }) => useEditorDocument(target), { initialProps: { target: file } });
  view.rerender({ target: { ...file, name: 'b.md', path: 'D:/one/b.md' } });
  await waitFor(() => expect(view.result.current.content).toBe('second'));
  await act(async () => { finish(response('stale first')); });
  expect(view.result.current.content).toBe('second');
});

test('an external refresh cannot discard typing that started during its request', async () => {
  const view = renderHook(() => useEditorDocument(file));
  await waitFor(() => expect(view.result.current.loading).toBe(false));
  let finish!: (response: Response) => void;
  vi.mocked(api.readFile).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  act(() => watch.changed([file.path]));
  act(() => view.result.current.change('typed during read'));
  await act(async () => { finish(response('external')); });
  expect(view.result.current.content).toBe('typed during read');
  expect(view.result.current.externalChanged).toBe(true);
});
