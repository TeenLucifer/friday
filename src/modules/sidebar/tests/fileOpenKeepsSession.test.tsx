import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';

import { PaletteOpsProvider, usePaletteOpsRegister } from '@/modules/command-palette';
import SidebarProjectList from '@/modules/sidebar/SidebarProjectList';
import type { Project, SidebarProjectListProps } from '@/shared/types';

vi.mock('@/modules/sidebar/SidebarProjectTree', () => ({
  default: ({ onOpenFile }: { onOpenFile: (path: string) => void }) => <button onClick={() => onOpenFile('D:/projects/agent/tools/script.ps1')}>Open file</button>,
}));

const terminalProject: Project = { projectId: 'workbench', displayName: 'Workbench', path: 'D:/workbench', fullPath: 'D:/workbench' };
const fileProject: Project = { projectId: 'agent', displayName: 'agent', path: 'D:/projects/agent', fullPath: 'D:/projects/agent' };
const open = vi.fn();
function EditorRegistration() {
  usePaletteOpsRegister({ openFileInEditor: open });
  return null;
}
const props = (selectedProject: Project | null, onProjectSelect: ReturnType<typeof vi.fn>) => ({
  projects: [terminalProject, fileProject], filteredProjects: [terminalProject, fileProject],
  selectedProject, selectedSession: { id: 'running-session' }, isLoading: false, loadingProgress: null,
  onProjectSelect, t: (key: string) => key,
}) as unknown as SidebarProjectListProps;

test('opening another project file passes its owner to the editor without switching the terminal project', () => {
  open.mockClear();
  const selectProject = vi.fn();
  render(<PaletteOpsProvider><EditorRegistration /><SidebarProjectList {...props(terminalProject, selectProject)} /></PaletteOpsProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Open file' }));
  expect(selectProject).not.toHaveBeenCalled();
  expect(open).toHaveBeenCalledWith('D:/projects/agent/tools/script.ps1', undefined, fileProject);
});

test('a file can still initialize an empty workspace before opening', async () => {
  open.mockClear();
  const selectProject = vi.fn();
  const view = render(<PaletteOpsProvider><EditorRegistration /><SidebarProjectList {...props(null, selectProject)} /></PaletteOpsProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Open file' }));
  expect(selectProject).toHaveBeenCalledWith(fileProject);
  expect(open).not.toHaveBeenCalled();
  view.rerender(<PaletteOpsProvider><EditorRegistration /><SidebarProjectList {...props(fileProject, selectProject)} /></PaletteOpsProvider>);
  await waitFor(() => expect(open).toHaveBeenCalledWith('D:/projects/agent/tools/script.ps1', undefined, undefined));
});
