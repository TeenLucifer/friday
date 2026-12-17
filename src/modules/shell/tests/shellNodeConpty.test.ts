import assert from 'node:assert/strict';

import { describe, test, vi } from 'vitest';

import { shouldUseWindowsConpty, TERMINAL_FONT_FAMILY } from '@/modules/shell/hooks/useShellTerminal';
import { createApi } from '@/shared/api';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

describe('v2.9.0 target-node ConPTY detection & remote API nodeId passthrough', () => {
  test('shouldUseWindowsConpty trusts target node platform over browser OS and never poisons remote POSIX nodes from a Windows browser', () => {
    // Windows browser connecting to remote macOS/Linux node -> MUST NOT enable ConPTY.
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/workbench',
        isRemote: true,
        browserIsWindows: true,
      }),
      false,
    );
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: 'linux',
        projectPath: '/home/dev/workbench',
        isRemote: true,
        browserIsWindows: true,
      }),
      false,
    );
    // Windows browser connecting to remote node with unknown platform + POSIX path -> MUST NOT enable ConPTY.
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: undefined,
        projectPath: '/home/dev/workbench',
        isRemote: true,
        browserIsWindows: true,
      }),
      false,
    );

    // Mac browser connecting to remote Windows node -> MUST enable ConPTY even when projectPath is '' or '.' (unbound agent init).
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: 'win32',
        projectPath: '',
        isRemote: true,
        browserIsWindows: false,
      }),
      true,
    );
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: 'win32',
        projectPath: '.',
        isRemote: true,
        browserIsWindows: false,
      }),
      true,
    );
    // Remote POSIX node with empty projectPath -> MUST NOT enable ConPTY even from a Windows browser.
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: 'linux',
        projectPath: '',
        isRemote: true,
        browserIsWindows: true,
      }),
      false,
    );
    // Mac browser connecting to remote Windows path when platform metadata is absent -> falls back to path check.
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: undefined,
        projectPath: 'D:\\workbench\\friday',
        isRemote: true,
        browserIsWindows: false,
      }),
      true,
    );
    // Local terminal with explicit darwin platform on Windows browser -> respects local node platform.
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: 'darwin',
        projectPath: '/Users/dev/workbench',
        isRemote: false,
        browserIsWindows: true,
      }),
      false,
    );
    // Local terminal with unknown platform -> falls back to browser OS.
    assert.equal(
      shouldUseWindowsConpty({
        targetPlatform: undefined,
        projectPath: '',
        isRemote: false,
        browserIsWindows: true,
      }),
      true,
    );
  });

  test('createApi prefixes remote nodeId for createFile, renameFile, deleteFile, uploadFilesUrl, and assets.uploadImages', async () => {
    setCurrentSelfPeerId('peer-mac-local');
    try {
      const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
        async () => new Response('{}', { status: 200 }),
      );
      const client = createApi(fetchMock as unknown as typeof fetch);

      await client.createFile('proj-1', { path: 'src', type: 'file', name: 'a.ts' }, 'node-linux');
      assert.equal(fetchMock.mock.calls.at(-1)?.[0], '/api/nodes/node-linux/proxy/api/file-tree/projects/proj-1/files/create');

      await client.renameFile('proj-1', { oldPath: 'src/a.ts', newName: 'b.ts' }, 'node-linux');
      assert.equal(fetchMock.mock.calls.at(-1)?.[0], '/api/nodes/node-linux/proxy/api/file-tree/projects/proj-1/files/rename');

      await client.deleteFile('proj-1', { path: 'src/b.ts', type: 'file' }, 'node-linux');
      assert.equal(fetchMock.mock.calls.at(-1)?.[0], '/api/nodes/node-linux/proxy/api/file-tree/projects/proj-1/files');

      assert.equal(
        client.uploadFilesUrl('proj-1', 'node-linux'),
        '/api/nodes/node-linux/proxy/api/file-tree/projects/proj-1/files/upload',
      );
      assert.equal(
        client.uploadFilesUrl('proj-1', 'peer-mac-local'),
        '/api/file-tree/projects/proj-1/files/upload',
      );

      const formData = new FormData();
      await client.assets.uploadImages(formData, 'node-win');
      assert.equal(fetchMock.mock.calls.at(-1)?.[0], '/api/nodes/node-win/proxy/api/assets/images');

      await client.assets.uploadImages(formData);
      assert.equal(fetchMock.mock.calls.at(-1)?.[0], '/api/assets/images');
    } finally {
      setCurrentSelfPeerId('');
    }
  });

  test('TERMINAL_FONT_FAMILY preserves primary monospace stack and includes Nerd Font fallbacks before Menlo/Monaco', () => {
    const families = TERMINAL_FONT_FAMILY.split(',').map((entry) => entry.trim().replace(/^"|"$/g, ''));

    assert.deepEqual(families.slice(0, 3), ['SFMono-Regular', 'Cascadia Code', 'Consolas']);

    const expectedNerdFonts = [
      'MesloLGS Nerd Font Mono',
      'MesloLGS Nerd Font',
      'MesloLGS NF',
      'JetBrainsMono Nerd Font Mono',
      'JetBrainsMono Nerd Font',
      'FiraCode Nerd Font Mono',
      'Hack Nerd Font Mono',
      'CaskaydiaCove Nerd Font Mono',
      'Symbols Nerd Font Mono',
      'Symbols Nerd Font',
    ];
    const consolasIdx = families.indexOf('Consolas');
    const menloIdx = families.indexOf('Menlo');
    assert.ok(consolasIdx >= 0 && menloIdx > consolasIdx);

    for (const font of expectedNerdFonts) {
      const idx = families.indexOf(font);
      assert.ok(
        idx > consolasIdx && idx < menloIdx,
        `expected ${font} between Consolas and Menlo`,
      );
    }
  });
});
