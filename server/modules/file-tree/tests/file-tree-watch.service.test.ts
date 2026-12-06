import assert from 'node:assert/strict';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { createFileTreeWatchSubscription } from '@/modules/file-tree/file-tree-watch.service.js';
import type { FileTreeWatchDependencies } from '@/shared/types.js';

test('native watches are deduplicated, changes coalesced, and obsolete subscriptions closed', async () => {
  const handles: { path: string; rename: () => void; closed: boolean }[] = [];
  const changes: string[][] = [];
  const dependencies: FileTreeWatchDependencies = {
    validatePath: async (path) => ({ valid: true, resolvedPath: path }),
    isDirectory: async () => true,
    watchDirectory: (path, rename) => {
      const handle = { path, rename, closed: false };
      handles.push(handle);
      return { close: () => { handle.closed = true; } };
    },
  };
  const subscription = createFileTreeWatchSubscription(dependencies, (paths) => changes.push(paths));
  try {
    await subscription.update(['/workspace', '/workspace']);
    assert.equal(handles.length, 1);
    handles[0].rename(); handles[0].rename(); handles[0].rename();
    assert.deepEqual(changes, []);
    await delay(200);
    assert.deepEqual(changes, [['/workspace']]);
    await subscription.update(['/other']);
    assert.equal(handles[0].closed, true);
    assert.equal(handles[1].path, '/other');
    handles[1].rename();
  } finally { subscription.dispose(); }
  assert.equal(handles[1].closed, true);
  await delay(200);
  assert.equal(changes.length, 1, 'disposing cancels queued notifications');
});

test('invalid paths and excessive requests cannot install watchers', async () => {
  let installed = 0;
  const subscription = createFileTreeWatchSubscription({
    validatePath: async () => ({ valid: false }),
    isDirectory: async () => true,
    watchDirectory: () => { installed++; return { close() {} }; },
  }, () => {});
  await assert.rejects(subscription.update(['/outside']), /Invalid watch/);
  await assert.rejects(subscription.update(Array(257).fill('/workspace')), /Too many/);
  assert.equal(installed, 0);
  subscription.dispose();
});

test('closing while path validation is pending never leaks a native watcher', async () => {
  let installed = 0;
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => { finish = resolve; });
  const subscription = createFileTreeWatchSubscription({
    validatePath: async (path) => { await pending; return { valid: true, resolvedPath: path }; },
    isDirectory: async () => true,
    watchDirectory: () => { installed++; return { close() {} }; },
  }, () => {});
  const update = subscription.update(['/workspace']);
  subscription.dispose(); finish(); await update;
  assert.equal(installed, 0);
});

test('an open document observes content writes and atomic replacement without reloading sibling files or the tree', async () => {
  const root = path.resolve('workspace');
  const file = path.join(root, 'notes.md');
  let emit!: (event?: 'rename' | 'change', name?: string) => void;
  const changes: string[][] = [];
  let closed = false;
  const subscription = createFileTreeWatchSubscription({
    validatePath: async (candidate) => ({ valid: true, resolvedPath: candidate }),
    isDirectory: async () => true,
    watchDirectory: (directory, callback) => {
      assert.equal(directory, root);
      emit = callback;
      return { close() { closed = true; } };
    },
  }, (paths) => changes.push(paths));
  try {
    await subscription.update([root], [file]);
    emit('change', 'other.md');
    await delay(200);
    assert.deepEqual(changes, []);
    emit('change', 'notes.md'); emit('change', 'notes.md');
    await delay(200);
    assert.deepEqual(changes, [[file]]);
    emit('rename', 'notes.md');
    await delay(200);
    assert.deepEqual(changes[1], [root, file]);
    await subscription.update([root]);
    emit('change', 'notes.md');
    await delay(200);
    assert.equal(changes.length, 2);
  } finally { subscription.dispose(); }
  assert.equal(closed, true);
});
