import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import express, { type RequestHandler } from 'express';

import {
  clearFileGrantsForTests,
  FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
  issueFileGrant,
  revokeFileGrant,
} from '@/modules/assets/index.js';
import { configureFileTreeRuntime } from '@/modules/file-tree/file-tree.module.js';
import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import { resolveGroupMessageAttachments } from '@/modules/group-chat/index.js';
import { resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

const passUploadRequest: RequestHandler = (_request, _response, next) => next();
const testDirectory = path.dirname(fileURLToPath(import.meta.url));

test('v3.6.0 Contract B: file-tree returns 403 FILE_OUTSIDE_ALLOWED_ROOTS and ?grantId= unlocks only one granted regular file', async () => {
  clearFileGrantsForTests();
  const tmpRoot = await fs.mkdtemp(path.join(testDirectory, '.tmp-v360-grant-ft-'));
  const homeDir = path.join(tmpRoot, 'home');
  const fridayDataDir = path.join(homeDir, '.friday');
  const tasksRoot = path.join(fridayDataDir, 'tasks');
  const agentsRoot = path.join(fridayDataDir, 'agents');
  const outsideDir = path.join(homeDir, 'Downloads', 'unmounted-review');

  await fs.mkdir(path.join(tasksRoot, 'demo'), { recursive: true });
  await fs.mkdir(agentsRoot, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  const outsideNote = path.join(outsideDir, 'notes.md');
  const outsideSibling = path.join(outsideDir, 'sibling.md');
  const outsidePng = path.join(outsideDir, 'screen.png');
  const outsideHtml = path.join(outsideDir, 'report.html');
  const authDb = path.join(fridayDataDir, 'auth.db');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  await fs.writeFile(outsideNote, '# Granted Note\n', 'utf8');
  await fs.writeFile(outsideSibling, '# Sibling Not Granted\n', 'utf8');
  await fs.writeFile(outsidePng, pngBytes);
  await fs.writeFile(outsideHtml, '<!doctype html><html><body>preview</body></html>', 'utf8');
  await fs.writeFile(authDb, 'sqlite-secret', 'utf8');

  const service = createFileTreeService({
    fileSystem: {
      access: (p) => fs.access(p),
      stat: (p) => fs.stat(p),
      lstat: (p) => fs.lstat(p),
      openDirectory: async function* (p) {
        yield* await fs.opendir(p);
      },
      realpath: (p) => fs.realpath(p),
      readTextFile: (p) => fs.readFile(p, 'utf8'),
      writeTextFile: (p, c) => fs.writeFile(p, c, 'utf8'),
      async makeDirectory(p, recursive) {
        await fs.mkdir(p, { recursive });
      },
      rename: (o, n) => fs.rename(o, n),
      async removeDirectory(p) {
        await fs.rm(p, { recursive: true, force: true });
      },
      unlink: (p) => fs.unlink(p),
      copyFile: (s, d) => fs.copyFile(s, d),
      createReadStream: (p) => createReadStream(p),
    },
    projects: {
      getProjectPathById: async (projectId) => (projectId === 'tasks-root' ? tasksRoot : null),
    },
    workspace: {
      rootPath: fridayDataDir,
      resolveReadOnlyRootPath: (p) => resolveReadOnlyRootPath(p),
      validatePath: (p) => validateWorkspacePath(p),
    },
    homeDir,
    getWorkbenchLayout: () => ({
      workbenchRoot: fridayDataDir,
      tasksRoot,
      agentsRoot,
      fridayDataDir,
      isLegacyWorkbench: false,
    }),
    listDynamicAllowedRoots: () => [],
    resolveMimeType: (p) => (p.endsWith('.png') ? 'image/png' : 'text/plain'),
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
  });

  const app = express();
  app.use(express.json());
  app.use(
    '/api/file-tree',
    createFileTreeRouter(
      service,
      passUploadRequest,
      { maximumFileCount: 5, maximumFileSizeMegabytes: 5 },
      { error: () => undefined },
    ),
  );
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}/api/file-tree`;

  try {
    // 1. Without grantId, all read endpoints return 403 + code: 'FILE_OUTSIDE_ALLOWED_ROOTS'.
    for (const url of [
      `${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(outsideNote)}`,
      `${baseUrl}/projects/tasks-root/files/content?path=${encodeURIComponent(outsidePng)}`,
      `${baseUrl}/projects/tasks-root/files/html-preview?path=${encodeURIComponent(outsideHtml)}`,
    ]) {
      const res = await fetch(url);
      assert.equal(res.status, 403, `Expected 403 without grant for ${url}`);
      const json = (await res.json()) as { code?: string };
      assert.equal(json.code, FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
    }

    // 2. Valid grantId unlocks exact single file for text, binary, and HTML preview.
    const noteGrant = issueFileGrant(outsideNote, { homeDir, fridayDataDir });
    const pngGrant = issueFileGrant(outsidePng, { homeDir, fridayDataDir });
    const htmlGrant = issueFileGrant(outsideHtml, { homeDir, fridayDataDir });

    const noteRes = await fetch(
      `${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(outsideNote)}&grantId=${encodeURIComponent(noteGrant.grantId)}`,
    );
    assert.equal(noteRes.status, 200);
    assert.equal(((await noteRes.json()) as { content: string }).content, '# Granted Note\n');

    const pngRes = await fetch(
      `${baseUrl}/projects/tasks-root/files/content?path=${encodeURIComponent(outsidePng)}&grantId=${encodeURIComponent(pngGrant.grantId)}`,
    );
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes);

    const htmlRes = await fetch(
      `${baseUrl}/projects/tasks-root/files/html-preview?path=${encodeURIComponent(outsideHtml)}&grantId=${encodeURIComponent(htmlGrant.grantId)}`,
    );
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /preview/);

    // 3. Same grantId MUST NOT unlock a sibling file or a sensitive internal file.
    for (const forbiddenUrl of [
      `${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(outsideSibling)}&grantId=${encodeURIComponent(noteGrant.grantId)}`,
      `${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(authDb)}&grantId=${encodeURIComponent(noteGrant.grantId)}`,
      `${baseUrl}/projects/tasks-root/files/content?path=${encodeURIComponent(outsidePng)}&grantId=bogus-grant`,
    ]) {
      const res = await fetch(forbiddenUrl);
      assert.equal(res.status, 403, `Expected 403 for ${forbiddenUrl}`);
      const json = (await res.json()) as { code?: string };
      assert.equal(json.code, FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
    }

    // 4. Revoking the grant immediately returns to 403 FILE_OUTSIDE_ALLOWED_ROOTS.
    revokeFileGrant(noteGrant.grantId);
    const afterRevoke = await fetch(
      `${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(outsideNote)}&grantId=${encodeURIComponent(noteGrant.grantId)}`,
    );
    assert.equal(afterRevoke.status, 403);
    assert.equal(((await afterRevoke.json()) as { code?: string }).code, FILE_OUTSIDE_ALLOWED_ROOTS_CODE);
  } finally {
    clearFileGrantsForTests();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('v3.6.0 group-chat attachments: allows images inside mounted project folders while blocking unmounted, sensitive, and symlink-escaped paths', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(testDirectory, '.tmp-v360-chat-att-'));
  const homeDir = path.join(tmpRoot, 'home');
  const fridayDataDir = path.join(homeDir, '.friday');
  const assetsDir = path.join(fridayDataDir, 'assets');
  const mountedProjectDir = path.join(homeDir, 'Code', 'external-shop');
  const unmountedDir = path.join(homeDir, 'Documents', 'private-photos');
  const sshDir = path.join(homeDir, '.ssh');

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11]);

  await fs.mkdir(path.join(fridayDataDir, 'tasks', 'demo'), { recursive: true });
  await fs.mkdir(path.join(fridayDataDir, 'accounts', 'claude', 'a1'), { recursive: true });
  await fs.mkdir(assetsDir, { recursive: true });
  await fs.mkdir(path.join(mountedProjectDir, 'screenshots'), { recursive: true });
  await fs.mkdir(unmountedDir, { recursive: true });
  await fs.mkdir(sshDir, { recursive: true });

  const mountedImg = path.join(mountedProjectDir, 'screenshots', 'ui.png');
  const unmountedImg = path.join(unmountedDir, 'secret.png');
  const escapedLink = path.join(mountedProjectDir, 'screenshots', 'escape.png');
  const internalFridayImg = path.join(fridayDataDir, 'accounts', 'claude', 'a1', 'leak.png');
  const rawFridayRootImg = path.join(fridayDataDir, 'root-leak.png');
  const sshImg = path.join(sshDir, 'leak.png');

  await fs.writeFile(mountedImg, pngBytes);
  await fs.writeFile(unmountedImg, pngBytes);
  await fs.symlink(unmountedImg, escapedLink);
  await fs.writeFile(internalFridayImg, pngBytes);
  await fs.writeFile(rawFridayRootImg, pngBytes);
  await fs.writeFile(sshImg, pngBytes);

  try {
    // 1. Before mounting, external project image is NOT archived as kind:'image'.
    configureFileTreeRuntime({ listDynamicAllowedRoots: () => [] });
    const beforeMount = await resolveGroupMessageAttachments({
      items: [mountedImg],
      defaultNodeId: 'local',
      workbenchRoot: fridayDataDir,
      homeDir,
      assetsDir,
    });
    assert.equal(beforeMount.attachments[0]?.kind, 'file');

    // 2. Once mounted in file-tree dynamic roots, external project image IS archived into assets!
    configureFileTreeRuntime({ listDynamicAllowedRoots: () => [mountedProjectDir] });
    const afterMount = await resolveGroupMessageAttachments({
      items: [mountedImg],
      defaultNodeId: 'local',
      workbenchRoot: fridayDataDir,
      homeDir,
      assetsDir,
    });
    assert.equal(afterMount.attachments.length, 1);
    assert.equal(afterMount.attachments[0]?.kind, 'image');
    if (afterMount.attachments[0]?.kind === 'image') {
      assert.match(afterMount.attachments[0].url, /^\/api\/assets\/images\//);
      const archivedFile = path.join(assetsDir, afterMount.attachments[0].filename);
      assert.deepEqual(await fs.readFile(archivedFile), pngBytes);
    }

    // 3. Unmounted dir, symlink escape out of mounted dir, raw ~/.friday, ~/.friday/accounts, and ~/.ssh MUST remain blocked!
    const blockedRes = await resolveGroupMessageAttachments({
      items: [unmountedImg, escapedLink, internalFridayImg, rawFridayRootImg, sshImg],
      defaultNodeId: 'local',
      workbenchRoot: fridayDataDir,
      homeDir,
      assetsDir,
    });
    for (const att of blockedRes.attachments) {
      assert.equal(
        att.kind,
        'file',
        `Expected blocked image to NOT be archived as image: ${JSON.stringify(att)}`,
      );
    }

    // 4. Even if someone passes a sensitive dir or broad root ($HOME / `/`) in extraAllowedRoots/taskRepos,
    // it is filtered out and never elevates unmounted files into the image allowlist!
    const sensitiveExtraRes = await resolveGroupMessageAttachments({
      items: [internalFridayImg, sshImg, unmountedImg],
      defaultNodeId: 'local',
      workbenchRoot: fridayDataDir,
      homeDir,
      assetsDir,
      extraAllowedRoots: [fridayDataDir, sshDir, homeDir, '/'],
      taskRepos: ['~', '..'],
    });
    for (const att of sensitiveExtraRes.attachments) {
      assert.equal(att.kind, 'file');
    }
  } finally {
    configureFileTreeRuntime({});
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
