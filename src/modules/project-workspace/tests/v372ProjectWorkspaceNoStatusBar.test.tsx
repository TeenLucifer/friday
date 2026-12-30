import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import ProjectWorkspaceShell from '@/modules/project-workspace/ProjectWorkspaceShell';

vi.mock('@/modules/agents', () => ({
  GlobalAutoEvolutionWatcher: () => null,
}));

vi.mock('@/modules/command-palette', () => ({
  PaletteOpsProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/modules/group-chat', () => ({
  GroupChatToastContainer: () => null,
}));

vi.mock('@/modules/im-bridge', () => ({
  ImBridgeProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/modules/tasks', () => ({
  TasksProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/modules/project-workspace/ProjectCommandPalette', () => ({
  default: () => null,
}));

vi.mock('@/modules/project-workspace/controllers/ProjectEffects', () => ({
  default: () => null,
}));

vi.mock('@/modules/project-workspace/ProjectMainRegion', () => ({
  default: () => <div data-testid="stub-project-main-region" />,
}));

vi.mock('@/modules/project-workspace/ProjectSidebarRegion', () => ({
  default: () => <div data-testid="stub-project-sidebar-region" />,
}));

describe('v3.7.2 — ProjectWorkspaceShell removes bottom DesktopStatusBar', () => {
  afterEach(() => {
    cleanup();
  });

  test('does not render desktop-status-bar on desktop or mobile layouts', () => {
    const baseProps = {
      isMobile: false,
      navigate: vi.fn(),
      ws: null,
      sendMessage: vi.fn(),
      latestMessage: null,
      isConnected: true,
    };

    const { rerender } = render(<ProjectWorkspaceShell {...baseProps} />);
    expect(screen.getByTestId('stub-project-sidebar-region')).toBeTruthy();
    expect(screen.getByTestId('stub-project-main-region')).toBeTruthy();
    expect(screen.queryByTestId('desktop-status-bar')).toBeNull();

    rerender(<ProjectWorkspaceShell {...baseProps} isMobile />);
    expect(screen.queryByTestId('desktop-status-bar')).toBeNull();
  });
});
