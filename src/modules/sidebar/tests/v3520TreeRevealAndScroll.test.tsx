import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import {
  __resetRevealFileInTreeForTests,
  requestRevealFileInTree,
} from '@/modules/file-tree';
import SidebarProjectTree from '@/modules/sidebar/SidebarProjectTree';
import { api } from '@/shared/api';
import type { Project } from '@/shared/types';

vi.mock('@/modules/file-tree', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    useNodeFileTreeWatch: () => undefined,
  };
});

vi.mock('@/shared/api', () => ({
  api: {
    browseFilesystem: vi.fn(),
    uploadFilesUrl: (id: string) => `/uploads/${id}`,
    git: {
      status: vi.fn(async () => ({
        ok: true,
        json: async () => ({ notGitRepository: true, error: 'Not a git repository' }),
      })),
    },
  },
}));

const t = ((_key: string, options?: { defaultValue?: string }) => options?.defaultValue || _key) as TFunction;

const rootProject: Project = {
  projectId: 'wb-local',
  fullPath: '/Users/dev/workbench',
  displayName: 'workbench',
};

const renderProjectRow = (item: Project, toggle: () => void) => (
  <button type="button" data-testid={`root-${item.projectId}`} onClick={toggle}>
    {item.displayName}
  </button>
);

beforeEach(() => {
  localStorage.clear();
  __resetRevealFileInTreeForTests();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(300);
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    cb(0);
    return 1;
  });
  vi.mocked(api.browseFilesystem).mockReset().mockImplementation(async (dirPath) => {
    const clean = String(dirPath ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (clean === '/Users/dev/workbench') {
      return {
        ok: true,
        json: async () => ({
          suggestions: [{ name: 'reports', path: '/Users/dev/workbench/reports', type: 'directory' }],
        }),
      } as Response;
    }
    if (clean === '/Users/dev/workbench/reports') {
      return {
        ok: true,
        json: async () => ({
          suggestions: [{ name: 'sub', path: '/Users/dev/workbench/reports/sub', type: 'directory' }],
        }),
      } as Response;
    }
    if (clean === '/Users/dev/workbench/reports/sub') {
      return {
        ok: true,
        json: async () => ({
          suggestions: [{ name: 'demo.html', path: '/Users/dev/workbench/reports/sub/demo.html', type: 'file' }],
        }),
      } as Response;
    }
    return { ok: true, json: async () => ({ suggestions: [] }) } as Response;
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  __resetRevealFileInTreeForTests();
});

test('SidebarProjectTree auto-expands nested ancestors, highlights active file, and scrolls row into view on open and explicit locate re-trigger', async () => {
  const scrollIntoViewSpy = vi.fn();
  Element.prototype.scrollIntoView = scrollIntoViewSpy;

  const targetFile = '/Users/dev/workbench/reports/sub/demo.html';
  const { rerender } = render(
    <SidebarProjectTree
      projects={[rootProject]}
      selectedProject={rootProject}
      revealMatches={false}
      activeFilePath={targetFile}
      activeFileRevealNonce={1}
      renderProject={renderProjectRow}
      t={t}
    />,
  );

  // Ancestor folders expand automatically and nested file row appears with active highlight.
  const fileBtn = await screen.findByRole('button', { name: 'demo.html' });
  const rowEl = fileBtn.closest<HTMLElement>('[data-directory-path]');
  expect(rowEl?.getAttribute('data-directory-path')).toBe(targetFile);
  expect(rowEl?.getAttribute('data-active-file')).toBe('true');

  // Target row is scrolled into visible viewport via scrollIntoView({ block: 'nearest' }).
  await waitFor(() => {
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({ block: 'nearest' });
  });

  // Re-triggering locate (incrementing activeFileRevealNonce) on the SAME active file re-scrolls it into view.
  const callsBefore = scrollIntoViewSpy.mock.calls.length;
  rerender(
    <SidebarProjectTree
      projects={[rootProject]}
      selectedProject={rootProject}
      revealMatches={false}
      activeFilePath={targetFile}
      activeFileRevealNonce={2}
      renderProject={renderProjectRow}
      t={t}
    />,
  );
  await waitFor(() => {
    expect(scrollIntoViewSpy.mock.calls.length).toBeGreaterThan(callsBefore);
  });
});

test('requestRevealFileInTree dispatches custom event and respects openWorkspace option', () => {
  const revealed: Array<{ filePath: string; nodeId?: string }> = [];
  const openEvents: number[] = [];
  const onReveal = (event: Event) => {
    const detail = (event as CustomEvent<{ filePath: string; nodeId?: string }>).detail;
    revealed.push({ filePath: detail.filePath, nodeId: detail.nodeId });
  };
  const onOpen = () => openEvents.push(1);
  window.addEventListener('friday:reveal-file-in-tree', onReveal);
  window.addEventListener('friday:open-files-workspace', onOpen);

  try {
    act(() => {
      requestRevealFileInTree({ filePath: '/Users/dev/workbench/a.html', nodeId: 'node-mac', openWorkspace: false });
      requestRevealFileInTree({ filePath: '/Users/dev/workbench/b.html', nodeId: 'node-mac' });
    });
    expect(revealed).toEqual([
      { filePath: '/Users/dev/workbench/a.html', nodeId: 'node-mac' },
      { filePath: '/Users/dev/workbench/b.html', nodeId: 'node-mac' },
    ]);
    expect(openEvents).toHaveLength(1);
  } finally {
    window.removeEventListener('friday:reveal-file-in-tree', onReveal);
    window.removeEventListener('friday:open-files-workspace', onOpen);
  }
});
