import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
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

test('independent files[] watch works even when paths is empty ([], collapsed tree) and handles atomic replacement', async () => {
  const root = path.resolve('workspace');
  const file = path.join(root, 'doc.md');
  let emit!: (event?: 'rename' | 'change', name?: string) => void;
  const changes: string[][] = [];
  let closed = false;
  const subscription = createFileTreeWatchSubscription({
    validatePath: async (candidate) => {
      // Simulate file transiently missing mid-atomic-save while parent directory is valid.
      if (candidate === file) return { valid: false };
      if (candidate === root) return { valid: true, resolvedPath: root };
      return { valid: false };
    },
    isDirectory: async (candidate) => candidate === root,
    watchDirectory: (directory, callback) => {
      assert.equal(directory, root);
      emit = callback;
      return { close() { closed = true; } };
    },
  }, (paths) => changes.push(paths));
  try {
    await subscription.update([], [file]);
    // Atomic rename-over-target while tree is collapsed emits only the watched file (not directory).
    emit('rename', 'doc.md');
    await delay(200);
    assert.deepEqual(changes, [[file]]);
    // Empty filename fallback on OS event still notifies watched file.
    emit('change', '');
    await delay(200);
    assert.deepEqual(changes[1], [file]);
  } finally { subscription.dispose(); }
  assert.equal(closed, true);
});

test('symlinked paths (e.g. macOS /tmp -> /private/tmp) deduplicate native watchers by realpath while emitting original subscribed paths', async () => {
  const subscribedDir = '/tmp/friday-gate2-mac-wb/v350-deoxys/cases/目录 A';
  const subscribedFile = `${subscribedDir}/trace.log`;
  const realDir = '/private/tmp/friday-gate2-mac-wb/v350-deoxys/cases/目录 A';
  const realFile = `${realDir}/trace.log`;

  const watchedDirs: string[] = [];
  let emit!: (event?: 'rename' | 'change', name?: string) => void;
  const changes: string[][] = [];
  const subscription = createFileTreeWatchSubscription({
    validatePath: async (candidate) => {
      if (candidate === subscribedDir || candidate === realDir) return { valid: true, resolvedPath: realDir };
      if (candidate === subscribedFile || candidate === realFile) return { valid: true, resolvedPath: realFile };
      return { valid: false };
    },
    isDirectory: async (candidate) => candidate === realDir,
    watchDirectory: (directory, callback) => {
      watchedDirs.push(directory);
      emit = callback;
      return { close() {} };
    },
  }, (paths) => changes.push(paths));

  try {
    // 1. Collapsed tree (`paths: []`) + symlinked `files: [/tmp/.../目录 A/trace.log]`
    await subscription.update([], [subscribedFile]);
    assert.deepEqual(watchedDirs, [realDir]);

    // Normal write (`change`) emits the exact original subscribed path
    emit('change', 'trace.log');
    await delay(200);
    assert.deepEqual(changes[0], [subscribedFile]);

    // Atomic replacement (`rename`) emits the exact original subscribed path
    emit('rename', 'trace.log');
    await delay(200);
    assert.deepEqual(changes[1], [subscribedFile]);

    // 2. Expanded tree (`paths: [/tmp/.../目录 A]`) + file still reuses the single physical watcher
    await subscription.update([subscribedDir], [subscribedFile]);
    assert.deepEqual(watchedDirs, [realDir]);
    emit('rename', 'trace.log');
    await delay(200);
    assert.deepEqual(changes[2], [subscribedDir, subscribedFile]);
  } finally {
    subscription.dispose();
  }
});

test('real fs.watch through a symlinked parent directory notifies original subscribed path for both normal writes and atomic replacement', async () => {
  const baseDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'friday-watch-symlink-'));
  const realRoot = path.join(baseDir, 'real-root');
  const linkRoot = path.join(baseDir, 'link-root');
  const realCaseDir = path.join(realRoot, '目录 A');
  const realTrace = path.join(realCaseDir, 'trace.log');
  const subscribedTrace = path.join(linkRoot, '目录 A', 'trace.log');

  await fsPromises.mkdir(realCaseDir, { recursive: true });
  await fsPromises.writeFile(realTrace, 'V350_LOG\n', 'utf8');
  await fsPromises.symlink(realRoot, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');

  const changes: string[][] = [];
  const subscription = createFileTreeWatchSubscription({
    validatePath: async (candidate) => {
      try {
        return { valid: true, resolvedPath: await fsPromises.realpath(candidate) };
      } catch {
        return { valid: false };
      }
    },
    isDirectory: async (candidate) => {
      try { return (await fsPromises.stat(candidate)).isDirectory(); } catch { return false; }
    },
    watchDirectory: (directory, onChange, onError) => {
      const watcher = fs.watch(directory, { persistent: false }, (event, fileName) => onChange(event, fileName?.toString()));
      watcher.on('error', onError);
      return watcher;
    },
  }, (paths) => changes.push(paths));

  const waitForNextChange = async (previousCount: number) => {
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (changes.length > previousCount) return changes[changes.length - 1];
      await delay(40);
    }
    throw new Error(`Timed out waiting for file-tree watch notification (count=${changes.length})`);
  };

  try {
    await subscription.update([], [subscribedTrace]);
    await delay(80);

    // 1. Normal in-place write
    const countBeforeWrite = changes.length;
    await fsPromises.writeFile(realTrace, 'V350_LOG\nNORMAL_WRITE\n', 'utf8');
    const writeBatch = await waitForNextChange(countBeforeWrite);
    assert.deepEqual(writeBatch, [subscribedTrace]);

    // 2. Atomic replacement (write temp file + rename over target)
    const countBeforeAtomic = changes.length;
    const tempFile = path.join(realCaseDir, '.trace.log.tmp');
    await fsPromises.writeFile(tempFile, 'V350_LOG\nATOMIC_REPLACE\n', 'utf8');
    await fsPromises.rename(tempFile, realTrace);
    const atomicBatch = await waitForNextChange(countBeforeAtomic);
    assert.deepEqual(atomicBatch, [subscribedTrace]);
  } finally {
    subscription.dispose();
    await fsPromises.rm(baseDir, { recursive: true, force: true });
  }
});
