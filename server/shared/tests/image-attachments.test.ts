import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { getGlobalImageAssetsDir, toPosixPath } from '@/shared/image-attachments.js';

test('getGlobalImageAssetsDir points to assets/ inside the resolved FRIDAY data directory', () => {
  assert.equal(getGlobalImageAssetsDir(), path.join(resolveFridayDataDir(), 'assets'));
});

test('toPosixPath normalizes Windows separators to forward slashes', () => {
  assert.equal(toPosixPath('a\\b\\c.png'), 'a/b/c.png');
  assert.equal(toPosixPath('/already/posix/img.webp'), '/already/posix/img.webp');
});
