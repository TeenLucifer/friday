import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';

import '@/modules/i18n';
import WorkspaceTerminal from '@/modules/project-workspace/WorkspaceTerminal';
import type { Project, ProjectSession } from '@/shared/types';

const selectedProvider = vi.hoisted(() => ({ value: 'codex' }));
vi.mock('@/shared/selectedProvider', () => ({
  readSelectedProvider: () => selectedProvider.value,
  writeSelectedProvider: (value: string) => { selectedProvider.value = value; },
}));
vi.mock('@/modules/standalone-shell', () => ({
  StandaloneShell: (props: Record<string, unknown>) => <div data-testid="native-shell">{JSON.stringify(props)}</div>,
}));
const project: Project = { projectId: 'project', displayName: 'Project', fullPath: 'D:\\projects\\project' };
const shellProps = () => JSON.parse(screen.getByTestId('native-shell').textContent!) as Record<string, unknown>;
const view = (trigger = 1, session: ProjectSession | null = null, isActive = true) => (
  <WorkspaceTerminal key={trigger} project={project} session={session} newSessionTrigger={trigger} isActive={isActive} />
);

beforeEach(() => {
  sessionStorage.clear();
  selectedProvider.value = 'codex';
});

test('the CLI picker selects a native provider without mounting a web chat', () => {
  render(view());
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('codex');
  expect(shellProps()).toMatchObject({ project, session: null, autoConnect: true, isActive: true });
  const terminalId = shellProps().terminalId;
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'claude' } });
  expect(selectedProvider.value).toBe('claude');
  expect(shellProps().terminalId).toBe(terminalId);
});

test('directory selection mounts no CLI; only an explicit new-session action starts one', () => {
  const { rerender } = render(view(0));
  expect(screen.queryByTestId('native-shell')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  rerender(view(1));
  expect(screen.getByTestId('native-shell')).toBeTruthy();
  rerender(view(0));
  expect(screen.queryByTestId('native-shell')).toBeNull();
});

test('each explicit new-session action gets a distinct terminal', () => {
  const first = render(view(1));
  const firstId = shellProps().terminalId;
  first.rerender(view(2));
  expect(shellProps().terminalId).not.toBe(firstId);
});

test('an existing conversation is passed to the CLI resume flow with no provider override', () => {
  const session: ProjectSession = { id: 'existing-session', summary: 'Existing work', __provider: 'claude' };
  render(view(0, session, false));
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText('Claude Code')).toBeNull();
  expect(shellProps()).toMatchObject({ session, isActive: false, provider: 'claude' });
});

test('uses session.provider when __provider is absent so codex/claude sessions never fall back to global agy', () => {
  selectedProvider.value = 'agy';

  const codexSession: ProjectSession = {
    id: '01a23bee-9dea-7ca1-a638-edd3a530fbd2',
    summary: '排查 agy 慢速瓶颈',
    provider: 'codex',
  };
  const { rerender } = render(view(0, codexSession, true));
  expect(shellProps()).toMatchObject({ provider: 'codex', session: codexSession });

  const claudeSession: ProjectSession = {
    id: 'claude-session-123',
    summary: 'Claude refactoring',
    provider: 'claude',
  };
  rerender(view(0, claudeSession, true));
  expect(shellProps()).toMatchObject({ provider: 'claude', session: claudeSession });
});

test('forwards agentId to StandaloneShell for member tabs and strips it for plain shells', () => {
  const { rerender } = render(
    <WorkspaceTerminal
      project={project}
      session={null}
      newSessionTrigger={1}
      isActive={true}
      initialProvider="codex"
      agentId="mew-qa-a"
    />,
  );
  expect(shellProps().agentId).toBe('mew-qa-a');

  rerender(
    <WorkspaceTerminal
      project={project}
      session={null}
      newSessionTrigger={1}
      isActive={true}
      isPlainShell={true}
      agentId="mew-qa-a"
    />,
  );
  expect(shellProps().agentId).toBeUndefined();
});
