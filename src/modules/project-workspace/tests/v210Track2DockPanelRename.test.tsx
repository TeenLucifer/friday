import assert from 'node:assert/strict';

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, test, vi } from 'vitest';

import type { CodeEditorFile } from '@/shared/types';

vi.mock('@/modules/agents', () => ({
  PokedexPanel: () => null,
  TeamBoard: () => null,
}));

vi.mock('@/modules/code-editor', () => ({
  CodeEditor: (props: { file: CodeEditorFile; onDirtyChange?: (dirty: boolean) => void }) => (
    <div data-testid="mock-code-editor" data-file-path={props.file.path} data-file-name={props.file.name}>
      <button type="button" data-testid="mark-editor-dirty" onClick={() => props.onDirtyChange?.(true)}>
        dirty
      </button>
    </div>
  ),
}));

vi.mock('@/modules/group-chat', () => ({
  GroupChatPanel: () => null,
  useGroupChatOptional: () => null,
}));

vi.mock('@/modules/nodes', () => ({
  NodePillSwitcher: () => null,
  useNodes: () => ({
    nodes: [],
    onlineNodes: [],
    activeNodeId: 'local',
    activeNode: null,
    setActiveNodeId: vi.fn(),
    isLoading: false,
    getNodeLabel: () => 'local',
  }),
}));

vi.mock('@/modules/sidebar', () => ({
  QuotaBoardPanel: () => null,
}));

vi.mock('@/modules/tasks', () => ({
  KanbanBoard: () => null,
  useTasks: () => ({}),
}));

const { FileDockPanel } = await import('@/modules/project-workspace/WorkspaceDockPanels');

afterEach(() => {
  cleanup();
});

test('B23: FileDockPanel updates open tab title, dirty marker, and panel params on workbench:file-renamed', () => {
  const initialFile: CodeEditorFile = {
    name: 'old-note.txt',
    path: 'D:\\wb\\repo\\old-note.txt',
    projectId: 'wb-beta',
    projectPath: 'D:\\wb\\repo',
    nodeId: 'node-e2e-beta',
  };

  const setTitle = vi.fn();
  const updateParameters = vi.fn();

  render(
    <FileDockPanel
      api={{
        id: 'file:node-e2e-beta:wb-beta:D:/wb/repo/old-note.txt',
        isGroupActive: true,
        setActive: vi.fn(),
        setTitle,
        updateParameters,
        close: vi.fn(),
      } as never}
      containerApi={{} as never}
      params={{
        kind: 'file',
        file: initialFile,
        projectPath: 'D:\\wb\\repo',
        nodeId: 'node-e2e-beta',
        baseTitle: '[Node B] old-note.txt',
      }}
    />,
  );

  fireEvent.click(screen.getByTestId('mark-editor-dirty'));
  assert.equal(setTitle.mock.calls.at(-1)?.[0], '[Node B] old-note.txt ●');

  act(() => {
    window.dispatchEvent(
      new CustomEvent('workbench:file-renamed', {
        detail: {
          nodeId: 'node-e2e-beta',
          oldPath: 'D:\\wb\\repo\\old-note.txt',
          newPath: 'D:\\wb\\repo\\renamed-note.txt',
          newName: 'renamed-note.txt',
          type: 'file',
        },
      }),
    );
  });

  const editor = screen.getByTestId('mock-code-editor');
  assert.equal(editor.getAttribute('data-file-path'), 'D:\\wb\\repo\\renamed-note.txt');
  assert.equal(editor.getAttribute('data-file-name'), 'renamed-note.txt');
  assert.equal(setTitle.mock.calls.at(-1)?.[0], '[Node B] renamed-note.txt ●');
  assert.equal(updateParameters.mock.calls.length, 1);
  assert.equal(updateParameters.mock.calls[0]![0].file.path, 'D:\\wb\\repo\\renamed-note.txt');
});
