import assert from 'node:assert/strict';

import { afterEach, beforeEach, test, vi } from 'vitest';

import {
  browseFilesystemFolders,
  createFolderInFilesystem,
} from '@/shared/folder-browser/workspaceApi';

type RecordedRequest = { url: string; init?: RequestInit };

const requests: RecordedRequest[] = [];

const respondWith = (status: number, body: Record<string, unknown>) => {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    requests.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }));
};

beforeEach(() => {
  localStorage.clear();
  requests.length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test('browseFilesystemFolders forwards remote nodeId to Hub proxy path', async () => {
  respondWith(200, {
    path: 'D:/workbench',
    suggestions: [{ name: 'demo', path: 'D:/workbench/demo', type: 'directory' }],
  });

  const result = await browseFilesystemFolders('D:/workbench', 'node-win');

  assert.equal(requests.length, 1);
  assert.equal(
    requests[0]?.url,
    '/api/nodes/node-win/proxy/api/file-tree/browse-filesystem?path=D%3A%2Fworkbench',
  );
  assert.equal(result.path, 'D:/workbench');
  assert.equal(result.suggestions.length, 1);
  assert.equal(result.suggestions[0]?.path, 'D:/workbench/demo');
});

test('createFolderInFilesystem forwards remote nodeId to Hub proxy path', async () => {
  respondWith(200, { path: 'D:/workbench/new-dir' });

  const created = await createFolderInFilesystem('D:/workbench/new-dir', 'node-win');

  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.url, '/api/nodes/node-win/proxy/api/file-tree/create-folder');
  assert.equal(requests[0]?.init?.method, 'POST');
  assert.deepEqual(JSON.parse(String(requests[0]?.init?.body)), { path: 'D:/workbench/new-dir' });
  assert.equal(created, 'D:/workbench/new-dir');
});
