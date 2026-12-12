import assert from 'node:assert/strict';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, test, vi } from 'vitest';

const mockReadFile = vi.fn();
const mockSaveFile = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : _key) }),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({ isDarkMode: false }),
}));

vi.mock('@/shared/hooks/useFileSystemWatch', () => ({
  useFileSystemWatch: () => undefined,
}));

vi.mock('@/modules/code-editor/hooks/useCodeEditorSettings', () => ({
  useCodeEditorSettings: () => ({ fontSize: 14, vimMode: false }),
}));

vi.mock('@/modules/code-editor/VditorMarkdown', () => ({
  default: ({ value }: { value: string }) => <div data-testid="mock-vditor-markdown">{value}</div>,
}));

vi.mock('@/modules/code-editor/SourceEditor', () => ({
  default: ({ value }: { value: string }) => <div data-testid="mock-source-editor">{value}</div>,
}));

vi.mock('@/shared/api', () => ({
  api: {
    readFile: (...args: unknown[]) => mockReadFile(...args),
    saveFile: (...args: unknown[]) => mockSaveFile(...args),
    readFileBlob: vi.fn(),
  },
  readApiJson: async (response: Response) => {
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Request failed');
    return data;
  },
}));

const { default: CodeEditor } = await import('@/modules/code-editor/CodeEditor');

describe('FRIDAY v3.1.0 Track C (UX-04): missing file friendly create CTA', () => {
  beforeEach(() => {
    mockReadFile.mockReset();
    mockSaveFile.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  test('renders one-click create CTA instead of red File not found alert on 404 README.md and opens editor after creation', async () => {
    mockReadFile.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'File not found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    mockSaveFile.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    render(
      <CodeEditor
        file={{
          name: 'README.md',
          path: '/workbench/tasks/new-proj/README.md',
          projectId: 'proj-workbench',
          projectPath: '/workbench',
          nodeId: 'local',
        }}
      />,
    );

    const missingState = await screen.findByTestId('code-editor-missing-file-state');
    assert.ok(missingState.textContent?.includes('文件尚不存在：README.md'));
    assert.equal(screen.queryByRole('alert'), null);

    fireEvent.click(screen.getByTestId('code-editor-create-missing-file'));

    await waitFor(() => {
      assert.equal(mockSaveFile.mock.calls.length, 1);
      assert.equal(mockSaveFile.mock.calls[0]?.[1], '/workbench/tasks/new-proj/README.md');
      assert.ok(screen.getByTestId('mock-vditor-markdown').textContent?.includes('# README'));
    });
    assert.equal(screen.queryByTestId('code-editor-missing-file-state'), null);
  });
});
