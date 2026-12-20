import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import spawn from 'cross-spawn';
import express from 'express';

import {
  MAX_GIT_GUTTER_HEAD_BYTES,
  countTextLines,
  getGitFileGutter,
  parseUnifiedZeroDiffHunks,
  type GitFileGutterResult,
} from '@/modules/git/git-file-gutter.service.js';
import { createGitRouter } from '@/modules/git/git.routes.js';

function runRealGitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function createSpawnRunner() {
  return (args: string[], options: { cwd: string; maxBufferBytes?: number }) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('git', args, { cwd: options.cwd, shell: false });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let total = 0;
      const limit = options.maxBufferBytes ?? 10 * 1024 * 1024;
      let settled = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > limit) {
          settled = true;
          child.kill('SIGTERM');
          reject(new Error('maxBuffer exceeded'));
          return;
        }
        out.push(chunk);
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        err.push(chunk);
      });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8');
        if (code === 0) resolve({ stdout, stderr });
        else {
          const e = new Error(`git failed (${code}): ${stderr}`) as Error & { stderr?: string };
          e.stderr = stderr;
          reject(e);
        }
      });
    });
}

test('parseUnifiedZeroDiffHunks accurately parses pure additions, modifications, middle deletions, and top-of-file deletions', () => {
  const sampleDiff = [
    'diff --git a/demo.ts b/demo.ts',
    '--- a/demo.ts',
    '+++ b/demo.ts',
    '@@ -1,2 +0,0 @@',
    '-top deleted 1',
    '-top deleted 2',
    '@@ -4,0 +3,2 @@',
    '+added line 3',
    '+added line 4',
    '@@ -6 +7 @@',
    '-old line',
    '+modified line',
    '@@ -9,3 +9,0 @@',
    '-mid del 1',
    '-mid del 2',
    '-mid del 3',
  ].join('\n');

  const parsed = parseUnifiedZeroDiffHunks(sampleDiff);
  assert.deepEqual(parsed.addedLines, [3, 4]);
  assert.deepEqual(parsed.modifiedLines, [7]);
  assert.deepEqual(parsed.deletedAfterLines, [0, 9]);
  assert.equal(parsed.additions, 3);
  assert.equal(parsed.deletions, 6);

  // Line counting edge cases: empty, single LF, single CRLF, multi-blank, normal LF/CRLF
  assert.equal(countTextLines(''), 0);
  assert.equal(countTextLines('\n'), 1);
  assert.equal(countTextLines('\r\n'), 1);
  assert.equal(countTextLines('\n\n'), 2);
  assert.equal(countTextLines('a'), 1);
  assert.equal(countTextLines('a\n'), 1);
  assert.equal(countTextLines('a\r\n'), 1);
  assert.equal(countTextLines('a\nb\n'), 2);
  assert.equal(countTextLines('a\r\nb\r\n'), 2);
});

test('GET /api/git/file-gutter covers clean, modified, added, deleted/top-deleted, untracked, CJK, symlinks, non-git, large HEAD, and security boundaries', async () => {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-git-gutter-')));
  const realWb = path.join(tmpBase, 'real-wb');
  const linkWb = path.join(tmpBase, 'link-wb');
  const outsideDir = path.join(tmpBase, 'outside');
  const nestedRepo = path.join(realWb, 'sub', 'repo-a');
  const plainDir = path.join(realWb, 'non-git-folder');

  fs.mkdirSync(nestedRepo, { recursive: true });
  fs.mkdirSync(plainDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.symlinkSync(realWb, linkWb, process.platform === 'win32' ? 'junction' : 'dir');

  // Initialize nested git repo with initial commit
  runRealGitSync(nestedRepo, ['init']);
  const mainFile = path.join(nestedRepo, 'app.ts');
  const topDelFile = path.join(nestedRepo, 'top-del.ts');
  const largeFile = path.join(nestedRepo, 'large.txt');
  const initialApp = [
    'line 1',
    'line 2',
    'line 3',
    'line 4',
    'line 5',
    'line 6',
    'line 7',
  ].join('\n') + '\n';
  fs.writeFileSync(mainFile, initialApp, 'utf8');
  fs.writeFileSync(topDelFile, 'drop-1\ndrop-2\nkeep-1\nkeep-2\n', 'utf8');
  // > 256KB file to test headContent cap
  const largeOriginal = `${'a'.repeat(100)}\n`.repeat(Math.ceil((MAX_GIT_GUTTER_HEAD_BYTES + 4096) / 101));
  fs.writeFileSync(largeFile, largeOriginal, 'utf8');
  runRealGitSync(nestedRepo, ['add', '.']);
  runRealGitSync(nestedRepo, ['commit', '-m', 'init']);

  // Non-git file & outside file
  const plainFile = path.join(plainDir, 'notes.md');
  fs.writeFileSync(plainFile, '# plain\n', 'utf8');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(outsideFile, 'top secret\n', 'utf8');

  const app = express();
  app.use(
    '/api/git',
    createGitRouter({
      fileSystem: fsPromises,
      spawnProcess: spawn,
      resolveProjectPathById: () => null,
      workbenchRoot: linkWb,
      homeDir: tmpBase,
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const fetchGutter = async (filePath: string) => {
    const resp = await fetch(`${baseUrl}/api/git/file-gutter?path=${encodeURIComponent(filePath)}`);
    const json = (await resp.json()) as GitFileGutterResult & { error?: string; code?: string };
    return { status: resp.status, json };
  };

  try {
    // 1. Clean tracked file via symlinked workbenchRoot
    const linkedMainFile = path.join(linkWb, 'sub', 'repo-a', 'app.ts');
    const cleanRes = await fetchGutter(linkedMainFile);
    assert.equal(cleanRes.status, 200);
    assert.equal(cleanRes.json.isGitRepo, true);
    assert.equal(cleanRes.json.status, 'clean');
    assert.equal(cleanRes.json.relativePath, 'app.ts');
    assert.deepEqual(cleanRes.json.addedLines, []);
    assert.deepEqual(cleanRes.json.modifiedLines, []);
    assert.deepEqual(cleanRes.json.deletedAfterLines, []);
    assert.equal(cleanRes.json.headContent, undefined);

    // 2. Modified file: modify line 2, add two lines after line 3, delete lines 6-7 (pure deletion)
    const editedApp = [
      'line 1',
      'line 2 edited',
      'line 3',
      'inserted A',
      'inserted B',
      'line 4',
      'line 5',
    ].join('\n') + '\n';
    fs.writeFileSync(mainFile, editedApp, 'utf8');
    const modRes = await fetchGutter(linkedMainFile);
    assert.equal(modRes.status, 200);
    assert.equal(modRes.json.isGitRepo, true);
    assert.equal(modRes.json.status, 'modified');
    assert.deepEqual(modRes.json.modifiedLines, [2]);
    assert.deepEqual(modRes.json.addedLines, [4, 5]);
    assert.deepEqual(modRes.json.deletedAfterLines, [7]);
    assert.equal(modRes.json.additions, 3);
    assert.equal(modRes.json.deletions, 3);
    assert.equal(modRes.json.headContent, initialApp);

    // 3. Top-of-file deletion -> deletedAfterLines contains 0
    fs.writeFileSync(topDelFile, 'keep-1\nkeep-2\n', 'utf8');
    const topDelRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'top-del.ts'));
    assert.equal(topDelRes.status, 200);
    assert.equal(topDelRes.json.status, 'modified');
    assert.deepEqual(topDelRes.json.deletedAfterLines, [0]);
    assert.equal(topDelRes.json.deletions, 2);
    assert.equal(topDelRes.json.additions, 0);

    // 4. Untracked file in nested CJK+space folder
    const untrackedDir = path.join(nestedRepo, '目录 A');
    const untrackedFile = path.join(untrackedDir, '新建 说明.md');
    fs.mkdirSync(untrackedDir, { recursive: true });
    fs.writeFileSync(untrackedFile, '# 标题\n第二行\n第三行\n', 'utf8');
    const untrackedRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', '目录 A', '新建 说明.md'));
    assert.equal(untrackedRes.status, 200);
    assert.equal(untrackedRes.json.isGitRepo, true);
    assert.equal(untrackedRes.json.status, 'untracked');
    assert.equal(untrackedRes.json.relativePath, '目录 A/新建 说明.md');
    assert.deepEqual(untrackedRes.json.addedLines, [1, 2, 3]);
    assert.equal(untrackedRes.json.additions, 3);
    assert.equal(untrackedRes.json.deletions, 0);
    assert.equal(untrackedRes.json.headContent, '');

    // 5. Newly staged file (`git add`)
    const stagedFile = path.join(nestedRepo, 'staged-new.ts');
    fs.writeFileSync(stagedFile, 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    runRealGitSync(nestedRepo, ['add', 'staged-new.ts']);
    const stagedRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'staged-new.ts'));
    assert.equal(stagedRes.status, 200);
    assert.equal(stagedRes.json.status, 'added');
    assert.deepEqual(stagedRes.json.addedLines, [1, 2]);
    assert.equal(stagedRes.json.additions, 2);
    assert.equal(stagedRes.json.deletions, 0);
    assert.equal(stagedRes.json.headContent, '');

    // 6. Large modified file (> 256KB HEAD) -> line markers returned, headContent omitted
    fs.writeFileSync(largeFile, `${largeOriginal}extra line\n`, 'utf8');
    const largeRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'large.txt'));
    assert.equal(largeRes.status, 200);
    assert.equal(largeRes.json.status, 'modified');
    assert.equal(largeRes.json.additions, 1);
    assert.equal(largeRes.json.headContent, undefined);

    // 7. Non-Git directory inside workbench -> 200 { isGitRepo: false }
    const nonGitRes = await fetchGutter(path.join(linkWb, 'non-git-folder', 'notes.md'));
    assert.equal(nonGitRes.status, 200);
    assert.equal(nonGitRes.json.isGitRepo, false);
    assert.deepEqual(nonGitRes.json.addedLines, []);

    // 8. Security boundaries: outside root -> 403, traversal -> 400, sensitive system path -> 403
    const outsideRes = await fetchGutter(outsideFile);
    assert.equal(outsideRes.status, 403);

    const traversalRes = await fetchGutter(`${linkWb}/../outside/secret.txt`);
    assert.equal(traversalRes.status, 400);

    const etcRes = await fetchGutter('/etc/passwd');
    assert.equal(etcRes.status, 403);

    // Direct service check on unborn repo (no commits yet)
    const unbornRepo = path.join(realWb, 'unborn-repo');
    fs.mkdirSync(unbornRepo, { recursive: true });
    runRealGitSync(unbornRepo, ['init']);
    const unbornFile = path.join(unbornRepo, 'first.ts');
    fs.writeFileSync(unbornFile, 'const x = 1;\nconst y = 2;\n', 'utf8');
    runRealGitSync(unbornRepo, ['add', 'first.ts']);
    const unbornResult = await getGitFileGutter(path.join(linkWb, 'unborn-repo', 'first.ts'), {
      fileSystem: fsPromises,
      runGit: createSpawnRunner(),
      workbenchRoot: linkWb,
      homeDir: tmpBase,
    });
    assert.equal(unbornResult.isGitRepo, true);
    assert.equal(unbornResult.status, 'added');
    assert.deepEqual(unbornResult.addedLines, [1, 2]);
    assert.equal(unbornResult.headContent, '');

    // 9. QA regression #1: literal pathspec (`[id].tsx` must NOT glob-match `i.tsx`)
    const routesDir = path.join(nestedRepo, 'routes');
    fs.mkdirSync(routesDir, { recursive: true });
    const bracketFile = path.join(routesDir, '[id].tsx');
    const siblingFile = path.join(routesDir, 'i.tsx');
    fs.writeFileSync(bracketFile, 'a1\na2\na3\n', 'utf8');
    fs.writeFileSync(siblingFile, 'b1\nb2\nb3\n', 'utf8');
    runRealGitSync(nestedRepo, ['add', 'routes']);
    runRealGitSync(nestedRepo, ['commit', '-m', 'add bracket and sibling files']);

    fs.writeFileSync(bracketFile, 'a1-edited\na2\na3\n', 'utf8');
    fs.writeFileSync(siblingFile, 'b1\nb2\nb3-edited\n', 'utf8');
    const bracketRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'routes', '[id].tsx'));
    assert.equal(bracketRes.status, 200);
    assert.equal(bracketRes.json.status, 'modified');
    assert.deepEqual(bracketRes.json.modifiedLines, [1]);
    assert.equal(bracketRes.json.additions, 1);
    assert.equal(bracketRes.json.deletions, 1);
    assert.equal(bracketRes.json.headContent, 'a1\na2\na3\n');

    // 10. QA regression #2: `git mv before.ts after.ts` preserves renamed status, 0/0 diff, and HEAD content
    const beforeMv = path.join(nestedRepo, 'before.ts');
    const afterMv = path.join(nestedRepo, 'after.ts');
    const mvOriginal = 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n';
    fs.writeFileSync(beforeMv, mvOriginal, 'utf8');
    runRealGitSync(nestedRepo, ['add', 'before.ts']);
    runRealGitSync(nestedRepo, ['commit', '-m', 'add before.ts']);
    runRealGitSync(nestedRepo, ['mv', 'before.ts', 'after.ts']);

    const mvPureRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'after.ts'));
    assert.equal(mvPureRes.status, 200);
    assert.equal(mvPureRes.json.status, 'renamed');
    assert.deepEqual(mvPureRes.json.addedLines, []);
    assert.deepEqual(mvPureRes.json.modifiedLines, []);
    assert.deepEqual(mvPureRes.json.deletedAfterLines, []);
    assert.equal(mvPureRes.json.additions, 0);
    assert.equal(mvPureRes.json.deletions, 0);
    assert.equal(mvPureRes.json.headContent, mvOriginal);

    // Renamed + 1-line edit -> still `renamed` with exact modified line and original HEAD content
    fs.writeFileSync(afterMv, 'export const one = 1;\nexport const two = 22;\nexport const three = 3;\n', 'utf8');
    const mvEditedRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'after.ts'));
    assert.equal(mvEditedRes.status, 200);
    assert.equal(mvEditedRes.json.status, 'renamed');
    assert.deepEqual(mvEditedRes.json.modifiedLines, [2]);
    assert.equal(mvEditedRes.json.additions, 1);
    assert.equal(mvEditedRes.json.deletions, 1);
    assert.equal(mvEditedRes.json.headContent, mvOriginal);

    // 11. QA regression #3: untracked empty file, single LF, and single CRLF
    const emptyUntracked = path.join(nestedRepo, 'empty.txt');
    const lfUntracked = path.join(nestedRepo, 'single-lf.txt');
    const crlfUntracked = path.join(nestedRepo, 'single-crlf.txt');
    fs.writeFileSync(emptyUntracked, '', 'utf8');
    fs.writeFileSync(lfUntracked, '\n', 'utf8');
    fs.writeFileSync(crlfUntracked, '\r\n', 'utf8');

    const emptyRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'empty.txt'));
    assert.equal(emptyRes.json.status, 'untracked');
    assert.deepEqual(emptyRes.json.addedLines, []);
    assert.equal(emptyRes.json.additions, 0);

    const lfRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'single-lf.txt'));
    assert.equal(lfRes.json.status, 'untracked');
    assert.deepEqual(lfRes.json.addedLines, [1]);
    assert.equal(lfRes.json.additions, 1);

    const crlfRes = await fetchGutter(path.join(linkWb, 'sub', 'repo-a', 'single-crlf.txt'));
    assert.equal(crlfRes.json.status, 'untracked');
    assert.deepEqual(crlfRes.json.addedLines, [1]);
    assert.equal(crlfRes.json.additions, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('getGitFileGutter enforces ~/.friday/{tasks,agents} isolation and dynamic mounted project folder roots', async () => {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-git-gutter-v3521-')));
  const homeDir = path.join(tmpBase, 'home');
  const fridayDir = path.join(homeDir, '.friday');
  const tasksDir = path.join(fridayDir, 'tasks', 'demo');
  const shopDir = path.join(homeDir, 'Code', 'shop');
  const authDb = path.join(fridayDir, 'auth.db');
  const escapeLink = path.join(tasksDir, 'escape.md');
  const shopFile = path.join(shopDir, 'app.ts');

  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(shopDir, { recursive: true });
  fs.writeFileSync(authDb, 'secret', 'utf8');
  fs.symlinkSync(authDb, escapeLink, 'file');
  fs.writeFileSync(shopFile, 'export const v = 1;\n', 'utf8');

  runRealGitSync(shopDir, ['init']);
  runRealGitSync(shopDir, ['add', 'app.ts']);
  runRealGitSync(shopDir, ['commit', '-m', 'init']);
  fs.writeFileSync(shopFile, 'export const v = 2;\n', 'utf8');

  let dynamicRoots: string[] = [];
  const runGit = createSpawnRunner();

  try {
    // Before mount: shopFile is outside allowed roots -> 403
    await assert.rejects(
      () => getGitFileGutter(shopFile, {
        runGit,
        homeDir,
        workbenchRoot: fridayDir,
        isLegacyWorkbench: false,
        fridayDataDir: fridayDir,
        getExtraAllowedRoots: () => dynamicRoots,
      }),
      /outside allowed node roots/i,
    );

    // Mount shopDir dynamically -> git gutter works immediately
    dynamicRoots = [shopDir];
    const gutter = await getGitFileGutter(shopFile, {
      runGit,
      homeDir,
      workbenchRoot: fridayDir,
      isLegacyWorkbench: false,
      fridayDataDir: fridayDir,
      getExtraAllowedRoots: () => dynamicRoots,
    });
    assert.equal(gutter.isGitRepo, true);
    assert.equal(gutter.status, 'modified');
    assert.deepEqual(gutter.modifiedLines, [1]);

    // ~/.friday/auth.db and symlink escape inside ~/.friday/tasks/ remain strictly blocked
    await assert.rejects(
      () => getGitFileGutter(authDb, {
        runGit,
        homeDir,
        workbenchRoot: fridayDir,
        isLegacyWorkbench: false,
        fridayDataDir: fridayDir,
        getExtraAllowedRoots: () => dynamicRoots,
      }),
      /sensitive/i,
    );
    await assert.rejects(
      () => getGitFileGutter(escapeLink, {
        runGit,
        homeDir,
        workbenchRoot: fridayDir,
        isLegacyWorkbench: false,
        fridayDataDir: fridayDir,
        getExtraAllowedRoots: () => dynamicRoots,
      }),
      /sensitive/i,
    );

    // Unmount -> immediately blocked again
    dynamicRoots = [];
    await assert.rejects(
      () => getGitFileGutter(shopFile, {
        runGit,
        homeDir,
        workbenchRoot: fridayDir,
        isLegacyWorkbench: false,
        fridayDataDir: fridayDir,
        getExtraAllowedRoots: () => dynamicRoots,
      }),
      /outside allowed node roots/i,
    );
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
