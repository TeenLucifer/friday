import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { FileReadOnlyViewer } from '@/modules/code-editor';
import { clearReadOnlyViewerProjectCache } from '@/modules/code-editor/utils/fileReader';
import {
  FRIDAY_REVEAL_FILE_IN_TREE_EVENT,
  __resetRevealFileInTreeForTests,
  type RevealFileInTreeRequest,
} from '@/modules/file-tree';
import { api } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

vi.mock('@/shared/context/ThemeContext', () => ({ useTheme: () => ({ isDarkMode: false }) }));

const SAMPLE_HTML = '<!doctype html><html><body><h1>FRIDAY HTML Preview</h1><script>window.x=1</script></body></html>';

beforeEach(() => {
  clearReadOnlyViewerProjectCache();
  __resetRevealFileInTreeForTests();
  setCurrentSelfPeerId('node-mac');
  localStorage.setItem('auth-token', 'jwt-demo-token');
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  __resetRevealFileInTreeForTests();
  setCurrentSelfPeerId('');
  localStorage.clear();
});

test('HTML files render in sandboxed iframe preview (STRICTLY without allow-same-origin), toggle 源码|预览, and open safe browser preview URL', async () => {
  vi.spyOn(api, 'readFile').mockResolvedValue(
    new Response(JSON.stringify({ content: SAMPLE_HTML, fileRev: 'rev-1' }), { status: 200 }),
  );
  vi.spyOn(api.git, 'fileGutter').mockResolvedValue(
    new Response(JSON.stringify({ isGitRepo: false }), { status: 200 }),
  );
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

  render(
    <FileReadOnlyViewer
      file={{
        name: 'report.html',
        path: '/Users/dev/workbench/demo/report.html',
        projectName: 'demo-proj',
      }}
      nodeId="node-mac"
    />,
  );

  // Defaults to sandboxed preview when no targetLine is provided.
  const iframe = await screen.findByTestId('file-viewer-html-preview') as HTMLIFrameElement;
  const sandboxAttr = iframe.getAttribute('sandbox') ?? '';
  expect(sandboxAttr).toBe('allow-scripts allow-forms allow-downloads');
  expect(sandboxAttr).not.toContain('allow-same-origin');
  expect(iframe.getAttribute('srcdoc')).toBe(SAMPLE_HTML);
  expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');

  const previewBtn = screen.getByTestId('file-viewer-html-preview-btn');
  const sourceBtn = screen.getByTestId('file-viewer-html-source-btn');
  expect(previewBtn.getAttribute('aria-pressed')).toBe('true');
  expect(sourceBtn.getAttribute('aria-pressed')).toBe('false');

  // Clicking 源码 switches to highlighted code view; clicking 预览 returns to sandboxed iframe.
  fireEvent.click(sourceBtn);
  expect(await screen.findByTestId('file-viewer-code-body')).toBeTruthy();
  expect(screen.queryByTestId('file-viewer-html-preview')).toBeNull();
  expect(sourceBtn.getAttribute('aria-pressed')).toBe('true');

  fireEvent.click(previewBtn);
  expect(await screen.findByTestId('file-viewer-html-preview')).toBeTruthy();

  // Clicking 在浏览器中预览 opens the authenticated html-preview route in a detached tab.
  fireEvent.click(screen.getByTestId('file-viewer-html-browser-btn'));
  expect(openSpy).toHaveBeenCalledWith(
    expect.stringMatching(/^\/api\/file-tree\/projects\/demo-proj\/files\/html-preview\?path=.*token=jwt-demo-token/),
    '_blank',
    'noopener,noreferrer',
  );
});

test('HTML file with explicit targetLine starts in 源码 mode, remote node uses proxy preview URL, and non-HTML omits HTML controls', async () => {
  vi.spyOn(api, 'readFile').mockImplementation(async (_proj, filePath) =>
    new Response(
      JSON.stringify({
        content: filePath.endsWith('.ts') ? 'export const ok = true;\n' : SAMPLE_HTML,
        fileRev: 'rev-1',
      }),
      { status: 200 },
    ),
  );
  vi.spyOn(api.git, 'fileGutter').mockResolvedValue(
    new Response(JSON.stringify({ isGitRepo: false }), { status: 200 }),
  );
  const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);

  const { rerender } = render(
    <FileReadOnlyViewer
      file={{
        name: 'index.HTM',
        path: 'D:/workbench/site/index.HTM',
        projectName: 'site-proj',
      }}
      nodeId="node-win"
      targetLine={2}
    />,
  );

  // Explicit targetLine opens in source mode directly.
  expect(await screen.findByTestId('file-viewer-code-body')).toBeTruthy();
  expect(screen.getByTestId('file-viewer-html-source-btn').getAttribute('aria-pressed')).toBe('true');

  // Browser preview on remote node routes through /api/nodes/<nodeId>/proxy.
  fireEvent.click(screen.getByTestId('file-viewer-html-browser-btn'));
  expect(openSpy).toHaveBeenCalledWith(
    expect.stringMatching(/^\/api\/nodes\/node-win\/proxy\/api\/file-tree\/projects\/site-proj\/files\/html-preview\?/),
    '_blank',
    'noopener,noreferrer',
  );

  // Non-HTML files must not render HTML toggle or browser preview button.
  rerender(
    <FileReadOnlyViewer
      file={{
        name: 'main.ts',
        path: '/Users/dev/workbench/demo/main.ts',
        projectName: 'demo-proj',
      }}
      nodeId="node-mac"
    />,
  );
  await screen.findByTestId('file-viewer-code-body');
  await waitFor(() => expect(screen.queryByTestId('file-viewer-html-preview-btn')).toBeNull());
  expect(screen.queryByTestId('file-viewer-html-browser-btn')).toBeNull();
});

test('viewer header and overflow menu "在文件树中定位" actions dispatch friday:reveal-file-in-tree', async () => {
  vi.spyOn(api, 'readFile').mockResolvedValue(
    new Response(JSON.stringify({ content: 'const x = 1;\n', fileRev: 'rev-1' }), { status: 200 }),
  );
  vi.spyOn(api.git, 'fileGutter').mockResolvedValue(
    new Response(JSON.stringify({ isGitRepo: false }), { status: 200 }),
  );

  const received: RevealFileInTreeRequest[] = [];
  const onReveal = (event: Event) => {
    received.push((event as CustomEvent<RevealFileInTreeRequest>).detail);
  };
  window.addEventListener(FRIDAY_REVEAL_FILE_IN_TREE_EVENT, onReveal);

  try {
    render(
      <FileReadOnlyViewer
        file={{
          name: 'app.ts',
          path: '/Users/dev/workbench/demo/src/app.ts',
          projectName: 'demo-proj',
        }}
        nodeId="node-mac"
      />,
    );
    await screen.findByTestId('file-viewer-code-body');

    fireEvent.click(screen.getByTestId('file-viewer-locate-in-tree-btn'));
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      filePath: '/Users/dev/workbench/demo/src/app.ts',
      nodeId: 'node-mac',
    });

    fireEvent.click(screen.getByTestId('file-viewer-more-btn'));
    fireEvent.click(screen.getByTestId('file-viewer-more-locate-btn'));
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({
      filePath: '/Users/dev/workbench/demo/src/app.ts',
      nodeId: 'node-mac',
    });
  } finally {
    window.removeEventListener(FRIDAY_REVEAL_FILE_IN_TREE_EVENT, onReveal);
  }
});
