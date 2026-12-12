import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';

import { parseGitLogWithStats, parseGitStatusOutput } from '../git-parsing.service.js';
import { createGitRouter, validateGitFilePath } from '../git.routes.js';

// Builds `git status --porcelain=v1 -z` output: NUL-separated entries with a
// trailing NUL, exactly as git emits it.
const porcelain = (...entries: string[]) => entries.join('\0') + '\0';

test('parseGitStatusOutput buckets files and reports index-side staging', () => {
  const output = porcelain(
    'M  staged-modified.ts',
    ' M unstaged-modified.ts',
    'MM staged-and-unstaged.ts',
    'A  staged-new.ts',
    'D  staged-deleted.ts',
    ' D unstaged-deleted.ts',
    '?? untracked.ts',
  );

  const result = parseGitStatusOutput(output);

  assert.deepEqual(result.modified, ['staged-modified.ts', 'unstaged-modified.ts', 'staged-and-unstaged.ts']);
  assert.deepEqual(result.added, ['staged-new.ts']);
  assert.deepEqual(result.deleted, ['staged-deleted.ts', 'unstaged-deleted.ts']);
  assert.deepEqual(result.untracked, ['untracked.ts']);
  // Only index-side (X) changes count as staged.
  assert.deepEqual(result.staged, [
    'staged-modified.ts',
    'staged-and-unstaged.ts',
    'staged-new.ts',
    'staged-deleted.ts',
  ]);
});

test('parseGitStatusOutput keeps paths with spaces intact (-z output has no quoting)', () => {
  const result = parseGitStatusOutput(porcelain('M  src/my folder/some file.ts'));
  assert.deepEqual(result.modified, ['src/my folder/some file.ts']);
  assert.deepEqual(result.staged, ['src/my folder/some file.ts']);
});

test('parseGitStatusOutput tracks the post-rename path and skips the original', () => {
  const output = porcelain('R  renamed-to.ts', 'renamed-from.ts', ' M other.ts');
  const result = parseGitStatusOutput(output);

  assert.deepEqual(result.modified, ['renamed-to.ts', 'other.ts']);
  assert.deepEqual(result.staged, ['renamed-to.ts']);
  // The pre-rename path is metadata, not a change entry.
  assert.equal(JSON.stringify(result).includes('renamed-from.ts'), false);
});

test('parseGitStatusOutput never reports merge conflicts as staged', () => {
  const output = porcelain('UU conflicted.ts', 'AA both-added.ts', 'DD both-deleted.ts');
  const result = parseGitStatusOutput(output);

  assert.deepEqual(result.modified, ['conflicted.ts', 'both-added.ts', 'both-deleted.ts']);
  assert.deepEqual(result.staged, []);
});

test('parseGitStatusOutput handles empty output', () => {
  assert.deepEqual(parseGitStatusOutput(''), {
    modified: [],
    added: [],
    deleted: [],
    untracked: [],
    staged: [],
  });
});

// Builds one `git log --pretty=format:%H%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%ad%x1f%s` line.
const US = '';
const logLine = (hash: string, parents: string, refs: string, subject: string) =>
  [hash, parents, refs, 'Alice', 'a@x.com', '2026-07-06T10:00:00+03:00', subject].join(US);

test('parseGitLogWithStats parses commits with parents, refs, and shortstat lines', () => {
  const output = [
    logLine('c3', 'c2', 'HEAD -> main, origin/main, tag: v1.0', 'feat: add | pipes | to subject'),
    ' 3 files changed, 10 insertions(+), 2 deletions(-)',
    '',
    logLine('c2', 'c1 c0', '', 'Merge branch feature'),
    '',
    logLine('c0', '', '', 'initial commit'),
    ' 1 file changed, 1 insertion(+)',
  ].join('\n');

  const commits = parseGitLogWithStats(output);

  assert.equal(commits.length, 3);
  assert.deepEqual(commits[0].parents, ['c2']);
  assert.deepEqual(commits[0].refs, ['HEAD -> main', 'origin/main', 'tag: v1.0']);
  // Pipes in the subject survive because fields are joined with .
  assert.equal(commits[0].message, 'feat: add | pipes | to subject');
  assert.equal(commits[0].stats, '3 files changed, 10 insertions(+), 2 deletions(-)');

  // Merge commit: two parents, no shortstat line.
  assert.deepEqual(commits[1].parents, ['c1', 'c0']);
  assert.equal(commits[1].stats, '');

  // Root commit: no parents.
  assert.deepEqual(commits[2].parents, []);
  assert.equal(commits[2].stats, '1 file changed, 1 insertion(+)');
});

test('parseGitLogWithStats handles empty output', () => {
  assert.deepEqual(parseGitLogWithStats(''), []);
});

test('validateGitFilePath handles Windows case-insensitive drive letters, drive roots, and rejects traversal', () => {
  assert.equal(validateGitFilePath('d:\\repo\\src\\index.ts', 'D:\\repo', 'win32'), 'd:\\repo\\src\\index.ts');
  assert.equal(validateGitFilePath('src/index.ts', 'D:\\repo', 'win32'), 'src/index.ts');
  assert.equal(validateGitFilePath('d:\\repo\\src\\index.ts', 'D:\\', 'win32'), 'd:\\repo\\src\\index.ts');
  assert.equal(validateGitFilePath('d:\\repo', 'D:\\repo', 'win32'), 'd:\\repo');
  assert.equal(validateGitFilePath('..notes.txt', 'D:\\repo', 'win32'), '..notes.txt');

  for (const bad of ['..\\outside.txt', 'D:\\repo2\\file.ts', 'E:\\repo\\file.ts']) {
    assert.throws(() => validateGitFilePath(bad, 'D:\\repo', 'win32'), /path traversal detected/i);
  }
  assert.throws(() => validateGitFilePath('bad\0path', 'D:\\repo', 'win32'), /Invalid file path/);

  assert.equal(validateGitFilePath('src/a.ts', '/Users/dev/repo', 'darwin'), 'src/a.ts');
  assert.throws(() => validateGitFilePath('../escape.ts', '/Users/dev/repo', 'darwin'), /path traversal detected/i);
});

async function runGitRouteRequest(
  router: express.Router,
  requestPath: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = express();
  app.use('/api/git', router);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${requestPath}`);
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('createGitRouter terminates hung git subprocesses on timeout', async () => {
  let killed = false;
  const fakeSpawn = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      killed = true;
      return true;
    };
    return child;
  }) as unknown as typeof import('cross-spawn');

  const router = createGitRouter({
    fileSystem: {
      access: async () => undefined,
      realpath: async (p: string) => p,
    } as unknown as typeof import('node:fs/promises'),
    spawnProcess: fakeSpawn,
    resolveProjectPathById: () => '/Users/dev/repo',
    commandTimeoutMs: 40,
  });

  const { status, body } = await runGitRouteRequest(router, '/api/git/status?project=demo');
  assert.equal(status, 200);
  assert.equal(killed, true);
  assert.match(String(body.details ?? ''), /timed out/i);
});

test('createGitRouter aborts git subprocesses exceeding maxBufferBytes', async () => {
  let killed = false;
  const fakeSpawn = (() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {
      killed = true;
      return true;
    };
    queueMicrotask(() => {
      child.stdout.emit('data', Buffer.alloc(128, 'x'));
    });
    return child;
  }) as unknown as typeof import('cross-spawn');

  const router = createGitRouter({
    fileSystem: {
      access: async () => undefined,
      realpath: async (p: string) => p,
    } as unknown as typeof import('node:fs/promises'),
    spawnProcess: fakeSpawn,
    resolveProjectPathById: () => '/Users/dev/repo',
    maxBufferBytes: 32,
  });

  const { status, body } = await runGitRouteRequest(router, '/api/git/status?project=demo');
  assert.equal(status, 200);
  assert.equal(killed, true);
  assert.match(String(body.details ?? ''), /maxBuffer/i);
});

test('B36 GET /api/git/commits honors query.path for multi-repo workspaces and rejects relative traversal', async () => {
  const seenCwds: string[] = [];
  const fakeSpawn = ((_cmd: string, args: string[], options?: { cwd?: string }) => {
    const cwd = options?.cwd ?? '';
    seenCwds.push(cwd);
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => boolean;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;

    queueMicrotask(() => {
      if (args[0] === 'rev-parse' && args[1] === '--is-inside-work-tree') {
        child.stdout.emit('data', Buffer.from('true\n'));
      } else if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        child.stdout.emit('data', Buffer.from(`${cwd}\n`));
      } else if (args[0] === 'log') {
        const line = ['abc123', '', 'HEAD -> main', 'Bob', 'b@x.com', '2026-12-12T00:00:00Z', 'init b'].join('\x1f');
        child.stdout.emit('data', Buffer.from(`${line}\n 1 file changed, 1 insertion(+)\n`));
      }
      child.emit('close', 0);
    });
    return child;
  }) as unknown as typeof import('cross-spawn');

  const router = createGitRouter({
    fileSystem: {
      access: async () => undefined,
      realpath: async (p: string) => p,
    } as unknown as typeof import('node:fs/promises'),
    spawnProcess: fakeSpawn,
    resolveProjectPathById: () => '/workbench',
  });

  const subRepoPath = '/workbench/demo-repo-b';
  const { status, body } = await runGitRouteRequest(
    router,
    `/api/git/commits?project=demo&path=${encodeURIComponent(subRepoPath)}`,
  );
  assert.equal(status, 200);
  assert.ok(seenCwds.length >= 3);
  assert.ok(seenCwds.every((cwd) => cwd === subRepoPath));
  const commits = body.commits as Array<{ hash: string; message: string }>;
  assert.equal(commits.length, 1);
  assert.equal(commits[0]?.hash, 'abc123');
  assert.equal(commits[0]?.message, 'init b');

  // Relative traversal outside project root must be rejected with 403.
  const traversal = await runGitRouteRequest(router, '/api/git/commits?project=demo&path=..%2Foutside');
  assert.equal(traversal.status, 403);
});
