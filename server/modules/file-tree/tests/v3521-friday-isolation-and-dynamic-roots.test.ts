import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import express, { type RequestHandler } from 'express';

import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import {
  buildRevealInFileManagerCommand,
  createFileTreeService,
} from '@/modules/file-tree/file-tree.service.js';
import { resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

const passUploadRequest: RequestHandler = (_request, _response, next) => next();
const testDirectory = path.dirname(fileURLToPath(import.meta.url));

test('v3.5.21 File Tree: ~/.friday/{tasks,agents} allowed, ~/.friday secrets & symlink escapes 403, dynamic roots & browse default', async () => {
  // Keep fixture outside os.tmpdir() so privateFile is not matched by READ_ONLY_ROOTS (/tmp, os.tmpdir()).
  const tmpRoot = await fs.mkdtemp(path.join(testDirectory, '.tmp-v3521-ft-'));
  const homeDir = path.join(tmpRoot, 'home');
  const fridayDataDir = path.join(homeDir, '.friday');
  const tasksRoot = path.join(fridayDataDir, 'tasks');
  const agentsRoot = path.join(fridayDataDir, 'agents');
  const shopDir = path.join(homeDir, 'Code', 'shop');
  const privateDir = path.join(homeDir, 'Documents', 'private');

  await fs.mkdir(path.join(tasksRoot, 'demo'), { recursive: true });
  await fs.mkdir(path.join(agentsRoot, 'ag-1'), { recursive: true });
  await fs.mkdir(path.join(fridayDataDir, 'quota-accounts'), { recursive: true });
  await fs.mkdir(path.join(fridayDataDir, 'mcp-actor-configs'), { recursive: true });
  await fs.mkdir(path.join(fridayDataDir, 'backups'), { recursive: true });
  await fs.mkdir(path.join(fridayDataDir, 'logs'), { recursive: true });
  await fs.mkdir(path.join(homeDir, '.ssh'), { recursive: true });
  await fs.mkdir(path.join(homeDir, '.aws'), { recursive: true });
  await fs.mkdir(shopDir, { recursive: true });
  await fs.mkdir(privateDir, { recursive: true });

  const taskMemory = path.join(tasksRoot, 'demo', 'memory.md');
  const taskHtml = path.join(tasksRoot, 'demo', 'report.html');
  const agentMd = path.join(agentsRoot, 'ag-1', 'AGENTS.md');
  const authDb = path.join(fridayDataDir, 'auth.db');
  const nodeToken = path.join(fridayDataDir, 'node-token');
  const dispatchToken = path.join(fridayDataDir, 'local-dispatch-token');
  const nodesJson = path.join(fridayDataDir, 'nodes.json');
  const desktopJson = path.join(fridayDataDir, 'desktop.json');
  const desktopCfgJson = path.join(fridayDataDir, 'desktop-config.json');
  const quotaFile = path.join(fridayDataDir, 'quota-accounts', 'pool.json');
  const mcpActorFile = path.join(fridayDataDir, 'mcp-actor-configs', 'a.json');
  const backupDb = path.join(fridayDataDir, 'backups', 'old.db');
  const shopFile = path.join(shopDir, 'app.ts');
  const shopHtml = path.join(shopDir, 'preview.html');
  const privateFile = path.join(privateDir, 'secret.txt');

  await fs.writeFile(taskMemory, '# Project Memory\n', 'utf8');
  await fs.writeFile(taskHtml, '<!doctype html><html><body>ok</body></html>', 'utf8');
  await fs.writeFile(agentMd, '# Agent Profile\n', 'utf8');
  await fs.writeFile(authDb, 'sqlite-secret', 'utf8');
  await fs.writeFile(nodeToken, 'node-secret', 'utf8');
  await fs.writeFile(dispatchToken, 'dispatch-secret', 'utf8');
  await fs.writeFile(nodesJson, '{}', 'utf8');
  await fs.writeFile(desktopJson, '{}', 'utf8');
  await fs.writeFile(desktopCfgJson, '{}', 'utf8');
  await fs.writeFile(quotaFile, '{"token":"secret"}', 'utf8');
  await fs.writeFile(mcpActorFile, '{"token":"secret"}', 'utf8');
  await fs.writeFile(backupDb, 'backup-secret', 'utf8');
  await fs.writeFile(shopFile, 'export const v = 1;\n', 'utf8');
  await fs.writeFile(shopHtml, '<html><body>shop</body></html>', 'utf8');
  await fs.writeFile(privateFile, 'do not leak', 'utf8');

  // Symlink escapes planted inside ~/.friday/tasks/demo/ (both file symlinks and directory symlink to ~/.friday)
  const symlinkToDb = path.join(tasksRoot, 'demo', 'escape-db.md');
  const symlinkToQuota = path.join(tasksRoot, 'demo', 'escape-quota.html');
  const symlinkToToken = path.join(tasksRoot, 'demo', 'escape-token.txt');
  const symlinkDirToFriday = path.join(tasksRoot, 'demo', 'sub');
  const directRemovableLink = path.join(tasksRoot, 'demo', 'removable-link');
  await fs.symlink(authDb, symlinkToDb);
  await fs.symlink(quotaFile, symlinkToQuota);
  await fs.symlink(nodeToken, symlinkToToken);
  await fs.symlink(fridayDataDir, symlinkDirToFriday, 'dir');
  await fs.symlink(fridayDataDir, directRemovableLink, 'dir');

  let dynamicRoots: string[] = [];
  const revealInvocations: Array<ReturnType<typeof buildRevealInFileManagerCommand>> = [];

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
      getProjectPathById: async (projectId) => {
        if (projectId === 'tasks-root') return tasksRoot;
        if (projectId === 'shop-proj') return shopDir;
        if (projectId === 'evil-friday-root') return fridayDataDir;
        return null;
      },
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
    listDynamicAllowedRoots: () => dynamicRoots,
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
    revealPlatform: 'darwin',
    revealExecutor: async (cmd) => {
      revealInvocations.push(cmd);
    },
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
    // 1. ~/.friday/tasks & ~/.friday/agents docs ALLOWED across read, HTML preview, and reveal
    const readMem = await fetch(`${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(taskMemory)}`);
    assert.equal(readMem.status, 200);
    assert.equal(((await readMem.json()) as { content: string }).content, '# Project Memory\n');

    const readAgent = await fetch(`${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(agentMd)}`);
    assert.equal(readAgent.status, 200);
    assert.equal(((await readAgent.json()) as { content: string }).content, '# Agent Profile\n');

    const previewTaskHtml = await fetch(`${baseUrl}/projects/tasks-root/files/html-preview?path=${encodeURIComponent(taskHtml)}`);
    assert.equal(previewTaskHtml.status, 200);

    const revealTask = await fetch(`${baseUrl}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: taskMemory, type: 'file' }),
    });
    assert.equal(revealTask.status, 200);

    const revealAgent = await fetch(`${baseUrl}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: agentMd, type: 'file' }),
    });
    assert.equal(revealAgent.status, 200);

    // 2. ~/.friday root, secrets, symlink escapes, and unmounted home files ALL 403
    const evilProjectRes = await fetch(`${baseUrl}/projects/evil-friday-root/files`);
    assert.equal(evilProjectRes.status, 403);

    const blockedFiles = [
      authDb,
      nodeToken,
      dispatchToken,
      nodesJson,
      desktopJson,
      desktopCfgJson,
      quotaFile,
      mcpActorFile,
      backupDb,
      symlinkToDb,
      symlinkToToken,
      privateFile,
    ];
    for (const target of blockedFiles) {
      const rFile = await fetch(`${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(target)}`);
      assert.equal(rFile.status, 403, `readTextFile MUST reject ${target} with 403`);

      const rReveal = await fetch(`${baseUrl}/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: target, type: 'file' }),
      });
      assert.equal(rReveal.status, 403, `reveal MUST reject ${target} with 403`);
    }

    const revealFridayRoot = await fetch(`${baseUrl}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: fridayDataDir, type: 'directory' }),
    });
    assert.equal(revealFridayRoot.status, 403);

    const previewSymlink = await fetch(`${baseUrl}/projects/tasks-root/files/html-preview?path=${encodeURIComponent(symlinkToQuota)}`);
    assert.equal(previewSymlink.status, 403);

    // Writing through symlink escape inside tasks-root -> 403!
    const writeEscape = await fetch(`${baseUrl}/projects/tasks-root/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: symlinkToDb, content: 'pwned' }),
    });
    assert.equal(writeEscape.status, 403);
    assert.equal(await fs.readFile(authDb, 'utf8'), 'sqlite-secret');

    // P1 #2 regression: directory symlink `demo/sub -> ~/.friday` MUST NOT allow create, rename, delete, or upload escape!
    const createEscape = await fetch(`${baseUrl}/projects/tasks-root/files/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'demo/sub', name: 'pwned.txt', type: 'file' }),
    });
    assert.equal(createEscape.status, 403, 'createEntry via symlinked dir to ~/.friday MUST return 403');
    await assert.rejects(() => fs.access(path.join(fridayDataDir, 'pwned.txt')));

    const renameEscape = await fetch(`${baseUrl}/projects/tasks-root/files/rename`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ oldPath: 'demo/sub/auth.db', newName: 'stolen.db' }),
    });
    assert.equal(renameEscape.status, 403, 'renameEntry via symlinked dir to ~/.friday/auth.db MUST return 403');
    assert.equal(await fs.readFile(authDb, 'utf8'), 'sqlite-secret');

    const deleteEscape = await fetch(`${baseUrl}/projects/tasks-root/files`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'demo/sub/auth.db' }),
    });
    assert.equal(deleteEscape.status, 403, 'deleteEntry via symlinked dir to ~/.friday/auth.db MUST return 403');
    assert.equal(await fs.readFile(authDb, 'utf8'), 'sqlite-secret');

    // Uploading through symlinked dir -> 403 and temp file cleaned up!
    const tmpUploadFile = path.join(tmpRoot, 'upload-temp.txt');
    await fs.writeFile(tmpUploadFile, 'payload', 'utf8');
    await assert.rejects(
      () => service.storeUploadedFiles({
        projectId: 'tasks-root',
        targetPath: 'demo/sub',
        relativePaths: ['escaped-upload.txt'],
        requestedFileCount: 1,
        files: [{ originalName: 'escaped-upload.txt', temporaryPath: tmpUploadFile, size: 7, mimeType: 'text/plain' }],
      }),
      (err: unknown) =>
        typeof err === 'object' && err !== null && 'statusCode' in err && (err as { statusCode?: number }).statusCode === 403,
    );
    await assert.rejects(() => fs.access(path.join(fridayDataDir, 'escaped-upload.txt')));

    // Deleting a direct symlink inside tasks/ removes ONLY the symlink inode and NEVER touches ~/.friday target!
    const deleteOwnSymlink = await fetch(`${baseUrl}/projects/tasks-root/files`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'demo/removable-link' }),
    });
    assert.equal(deleteOwnSymlink.status, 200);
    await assert.rejects(() => fs.lstat(directRemovableLink));
    assert.equal(await fs.readFile(authDb, 'utf8'), 'sqlite-secret');

    // 3. Dynamic mounted roots + P1 #1 stale projectId regression:
    // blocked before mount (including direct `shop-proj` calls!) -> allowed while mounted -> blocked again after unmount
    const preMountRead = await fetch(`${baseUrl}/projects/tasks-root/file?filePath=${encodeURIComponent(shopFile)}`);
    assert.equal(preMountRead.status, 403);
    const preMountShopFiles = await fetch(`${baseUrl}/projects/shop-proj/files`);
    assert.equal(preMountShopFiles.status, 403);
    const preMountShopFile = await fetch(`${baseUrl}/projects/shop-proj/file?filePath=${encodeURIComponent(shopFile)}`);
    assert.equal(preMountShopFile.status, 403);
    const preMountReveal = await fetch(`${baseUrl}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: shopFile, type: 'file', projectId: 'shop-proj' }),
    });
    assert.equal(preMountReveal.status, 403);

    // Mount shopDir dynamically!
    dynamicRoots = [shopDir];

    const mountedShopFiles = await fetch(`${baseUrl}/projects/shop-proj/files`);
    assert.equal(mountedShopFiles.status, 200);
    const mountedRead = await fetch(`${baseUrl}/projects/shop-proj/file?filePath=${encodeURIComponent(shopFile)}`);
    assert.equal(mountedRead.status, 200);
    const mountedPreview = await fetch(`${baseUrl}/projects/shop-proj/files/html-preview?path=${encodeURIComponent(shopHtml)}`);
    assert.equal(mountedPreview.status, 200);
    const mountedReveal = await fetch(`${baseUrl}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: shopFile, type: 'file', projectId: 'shop-proj' }),
    });
    assert.equal(mountedReveal.status, 200);

    // Unmount shopDir -> stale `shop-proj` projectId MUST immediately return 403 across list/read/write/preview/reveal!
    dynamicRoots = [];
    const postUnmountList = await fetch(`${baseUrl}/projects/shop-proj/files`);
    assert.equal(postUnmountList.status, 403, 'unmounted stale projectId /files MUST return 403');
    const postUnmountRead = await fetch(`${baseUrl}/projects/shop-proj/file?filePath=${encodeURIComponent(shopFile)}`);
    assert.equal(postUnmountRead.status, 403, 'unmounted stale projectId /file MUST return 403');
    const postUnmountPreview = await fetch(`${baseUrl}/projects/shop-proj/files/html-preview?path=${encodeURIComponent(shopHtml)}`);
    assert.equal(postUnmountPreview.status, 403, 'unmounted stale projectId /html-preview MUST return 403');
    const postUnmountSave = await fetch(`${baseUrl}/projects/shop-proj/file`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ filePath: shopFile, content: 'unmounted write' }),
    });
    assert.equal(postUnmountSave.status, 403, 'unmounted stale projectId PUT /file MUST return 403');
    const postUnmountReveal = await fetch(`${baseUrl}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: shopFile, type: 'file', projectId: 'shop-proj' }),
    });
    assert.equal(postUnmountReveal.status, 403, 'unmounted stale projectId /reveal MUST return 403');

    // 4. GET /api/file-tree/browse & /browse-filesystem default to homeDir in non-legacy mode,
    // omitting .friday / .ssh / .aws and rejecting direct browse into ~/.friday root
    const canonicalHome = await fs.realpath(homeDir);
    for (const route of ['/browse', '/browse-filesystem']) {
      const browseRes = await fetch(`${baseUrl}${route}`);
      assert.equal(browseRes.status, 200);
      const browseJson = (await browseRes.json()) as {
        path: string;
        suggestions: Array<{ name: string; path: string }>;
      };
      assert.equal(browseJson.path, canonicalHome);
      const names = browseJson.suggestions.map((s) => s.name);
      assert.ok(names.includes('Code'));
      assert.ok(names.includes('Documents'));
      assert.ok(!names.includes('.friday'), 'browse MUST omit .friday');
      assert.ok(!names.includes('.ssh'), 'browse MUST omit .ssh');
      assert.ok(!names.includes('.aws'), 'browse MUST omit .aws');

      const browseFriday = await fetch(`${baseUrl}${route}?path=${encodeURIComponent(fridayDataDir)}`);
      assert.equal(browseFriday.status, 403, `${route}?path=~/.friday MUST return 403`);

      const browseQuota = await fetch(`${baseUrl}${route}?path=${encodeURIComponent(path.join(fridayDataDir, 'quota-accounts'))}`);
      assert.equal(browseQuota.status, 403, `${route}?path=~/.friday/quota-accounts MUST return 403`);
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
