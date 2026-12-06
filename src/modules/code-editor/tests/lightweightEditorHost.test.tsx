import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import CodeEditor from '@/modules/code-editor/CodeEditor';
import { api } from '@/shared/api';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: true }) }));
vi.mock('@/shared/hooks/useFileSystemWatch', () => ({ useFileSystemWatch: vi.fn() }));
vi.mock('@/modules/code-editor/hooks/useCodeEditorSettings', () => ({ useCodeEditorSettings: () => ({ fontSize: 14, wordWrap: true, minimapEnabled: false, showLineNumbers: true, vimMode: true }) }));
vi.mock('@/shared/api', async (original) => ({ ...await original<object>(), api: { readFile: vi.fn(), saveFile: vi.fn() } }));
vi.mock('@/modules/code-editor/VditorMarkdown', () => ({ default: (props: { value: string; onChange: (value: string) => void }) => <textarea aria-label="rendered Markdown" value={props.value} onChange={(event) => props.onChange(event.target.value)} /> }));
vi.mock('@/modules/code-editor/SourceEditor', () => ({ default: (props: { value: string; onChange: (value: string) => void }) => <textarea aria-label="source" value={props.value} onChange={(event) => props.onChange(event.target.value)} /> }));

const file = { name: 'a.md', path: 'D:/repo/a.md', projectId: 'p1', projectPath: 'D:/repo' };

beforeEach(() => {
  vi.mocked(api.readFile).mockImplementation(async () => new Response(JSON.stringify({ content: '# original' }), { status: 200 }));
  vi.mocked(api.saveFile).mockReset().mockImplementation(async () => new Response('{}', { status: 200 }));
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
  globalThis.ResizeObserver = class { observe() {} disconnect() {} unobserve() {} } as unknown as typeof ResizeObserver;
});

test('Markdown works over HTTP and switches to source without losing unsaved text', async () => {
  render(<CodeEditor file={file} onClose={vi.fn()} isSidebar />);
  const markdown = await screen.findByRole('textbox', { name: 'rendered Markdown' });
  fireEvent.change(markdown, { target: { value: '# edited' } });
  fireEvent.click(screen.getByRole('button', { name: 'actions.markdownSource' }));
  expect((await screen.findByRole('textbox', { name: 'source' }) as HTMLTextAreaElement).value).toBe('# edited');
  fireEvent.click(screen.getByRole('button', { name: 'actions.save' }));
  await waitFor(() => expect(api.saveFile).toHaveBeenCalledWith('p1', file.path, '# edited'));
});

test('closing a dirty document shows an inline confirmation bar instead of window.confirm', async () => {
  const close = vi.fn();
  render(<CodeEditor file={file} onClose={close} isSidebar />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'rendered Markdown' }), { target: { value: 'unsaved' } });
  fireEvent.click(screen.getByRole('button', { name: 'actions.close' }));
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  expect(close).toHaveBeenCalledOnce();
});

test('independent opening encodes the exact file owner without replacing the current editor', async () => {
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  render(<CodeEditor file={{ ...file, path: 'D:/repo/a # 文档.md' }} onClose={vi.fn()} isSidebar />);
  const markdown = await screen.findByRole('textbox', { name: 'rendered Markdown' });
  fireEvent.click(screen.getByRole('button', { name: 'Open in new tab' }));
  const url = new URL(String(open.mock.calls[0][0]));
  expect(url.pathname).toBe('/editor');
  expect(url.searchParams.get('path')).toBe('D:/repo/a # 文档.md');
  expect(url.searchParams.get('projectId')).toBe('p1');
  expect(screen.getByRole('textbox', { name: 'rendered Markdown' })).toBe(markdown);
});
