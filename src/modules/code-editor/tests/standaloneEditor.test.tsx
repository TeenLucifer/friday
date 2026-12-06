import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, test, vi } from 'vitest';

import StandaloneEditor from '@/modules/code-editor/StandaloneEditor';

vi.mock('@/modules/code-editor/CodeEditor', () => ({ default: (props: { file: unknown }) => <pre data-testid="file">{JSON.stringify(props.file)}</pre> }));

test('restores the exact file ownership and line from an independent editor URL', () => {
  const params = new URLSearchParams({ path: 'D:/repo/a # 文档.md', projectPath: 'D:/repo', projectId: 'p1', line: '3' });
  render(<MemoryRouter initialEntries={[`/editor?${params}`]}><StandaloneEditor /></MemoryRouter>);
  expect(JSON.parse(screen.getByTestId('file').textContent!)).toEqual({ path: 'D:/repo/a # 文档.md', name: 'a # 文档.md', projectPath: 'D:/repo', projectId: 'p1', line: 3 });
});

test('an incomplete URL reports the missing file instead of opening the workspace', () => {
  render(<MemoryRouter initialEntries={['/editor']}><StandaloneEditor /></MemoryRouter>);
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.queryByTestId('file')).toBeNull();
});
