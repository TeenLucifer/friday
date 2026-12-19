import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import express, { type RequestHandler } from 'express';

import {
  authenticateToken,
  authenticateWebSocket,
  generateToken,
} from '@/modules/auth/index.js';
import { initializeDatabase, userDb } from '@/modules/database/index.js';
import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import {
  buildRevealInFileManagerCommand,
  createFileTreeService,
} from '@/modules/file-tree/file-tree.service.js';
import { resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

type RevealCommandInvocation = ReturnType<typeof buildRevealInFileManagerCommand>;

const passUploadRequest: RequestHandler = (_request, _response, next) => next();
const testDirectory = path.dirname(fileURLToPath(import.meta.url));

async function createTempWorkspace() {
  const root = await fs.mkdtemp(path.join(testDirectory, '.tmp-v3520-ft-'));
  const workspaceRoot = path.join(root, 'workbench');
  const projectDir = path.join(workspaceRoot, 'demo-project');
  const nestedDir = path.join(projectDir, 'reports');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(nestedDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });

  const htmlFile = path.join(nestedDir, 'preview.html');
  const htmFile = path.join(nestedDir, 'legacy.HTM');
  const tsFile = path.join(nestedDir, 'app.ts');
  const svgFile = path.join(nestedDir, 'icon.svg');
  const outsideHtml = path.join(outsideDir, 'secret.html');
  const symlinkHtml = path.join(nestedDir, 'link-to-ts.html');

  await fs.writeFile(htmlFile, '<!doctype html><html><body><h1>Hello Preview</h1></body></html>', 'utf8');
  await fs.writeFile(htmFile, '<html><body>HTM ok</body></html>', 'utf8');
  await fs.writeFile(tsFile, 'export const secret = 42;\n', 'utf8');
  await fs.writeFile(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
  await fs.writeFile(outsideHtml, '<html><body>outside</body></html>', 'utf8');
  await fs.symlink(tsFile, symlinkHtml);

  const realWorkspaceRoot = await fs.realpath(workspaceRoot);
  const realProjectDir = await fs.realpath(projectDir);

  return {
    root,
    workspaceRoot,
    realWorkspaceRoot,
    projectDir,
    realProjectDir,
    nestedDir,
    htmlFile,
    htmFile,
    tsFile,
    svgFile,
    outsideHtml,
    symlinkHtml,
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}

function createRealFileTreeService(options: {
  workspaceRoot: string;
  projectDir: string;
  revealPlatform?: NodeJS.Platform;
  invocations?: RevealCommandInvocation[];
}) {
  return createFileTreeService({
    fileSystem: {
      access: (candidatePath) => fs.access(candidatePath),
      stat: (candidatePath) => fs.stat(candidatePath),
      lstat: (candidatePath) => fs.lstat(candidatePath),
      openDirectory: async function* (directoryPath) {
        yield* await fs.opendir(directoryPath);
      },
      realpath: (candidatePath) => fs.realpath(candidatePath),
      readTextFile: (filePath) => fs.readFile(filePath, 'utf8'),
      writeTextFile: (filePath, content) => fs.writeFile(filePath, content, 'utf8'),
      async makeDirectory(directoryPath, recursive) {
        await fs.mkdir(directoryPath, { recursive });
      },
      rename: (oldPath, newPath) => fs.rename(oldPath, newPath),
      async removeDirectory(directoryPath) {
        await fs.rm(directoryPath, { recursive: true, force: true });
      },
      unlink: (filePath) => fs.unlink(filePath),
      copyFile: (source, destination) => fs.copyFile(source, destination),
      createReadStream: (filePath) => createReadStream(filePath),
    },
    projects: {
      getProjectPathById: async (projectId) => {
        if (projectId !== 'demo-project') {
          throw new Error(`Unknown project ${projectId}`);
        }
        return options.projectDir;
      },
    },
    listProjectRoots: () => [options.projectDir],
    workspace: {
      rootPath: options.workspaceRoot,
      resolveReadOnlyRootPath: (candidatePath) => resolveReadOnlyRootPath(candidatePath),
      validatePath: (targetPath) => validateWorkspacePath(targetPath),
    },
    resolveMimeType: () => 'application/octet-stream',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
    revealPlatform: options.revealPlatform ?? 'darwin',
    revealExecutor: async (invocation) => {
      options.invocations?.push(invocation);
    },
  });
}

async function withServer(
  configureApp: (app: express.Express) => void,
  run: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json());
  configureApp(app);

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

test('buildRevealInFileManagerCommand builds safe argv commands across macOS, Windows, and Linux', () => {
  const macFile = buildRevealInFileManagerCommand('/Users/a/demo/index.html', 'file', 'darwin');
  assert.deepEqual({ command: macFile.command, args: macFile.args }, {
    command: 'open',
    args: ['-R', '/Users/a/demo/index.html'],
  });
  const macDir = buildRevealInFileManagerCommand('/Users/a/demo', 'directory', 'darwin');
  assert.deepEqual({ command: macDir.command, args: macDir.args }, {
    command: 'open',
    args: ['/Users/a/demo'],
  });

  const winFile = buildRevealInFileManagerCommand('D:/repo/src/index.html', 'file', 'win32');
  assert.deepEqual({ command: winFile.command, args: winFile.args }, {
    command: 'explorer',
    args: ['/select,D:\\repo\\src\\index.html'],
  });
  const winDir = buildRevealInFileManagerCommand('D:/repo/src', 'directory', 'win32');
  assert.deepEqual({ command: winDir.command, args: winDir.args }, {
    command: 'explorer',
    args: ['D:\\repo\\src'],
  });

  const linuxFile = buildRevealInFileManagerCommand('/home/a/demo/index.html', 'file', 'linux');
  assert.deepEqual({ command: linuxFile.command, args: linuxFile.args }, {
    command: 'xdg-open',
    args: ['/home/a/demo'],
  });
  const linuxDir = buildRevealInFileManagerCommand('/home/a/demo', 'directory', 'linux');
  assert.deepEqual({ command: linuxDir.command, args: linuxDir.args }, {
    command: 'xdg-open',
    args: ['/home/a/demo'],
  });
});

test('POST /api/file-tree/reveal dispatches OS reveal for allowed local paths and strictly blocks remote nodes & unsafe paths', async (t) => {
  const ws = await createTempWorkspace();
  t.after(() => ws.cleanup());

  const invocations: RevealCommandInvocation[] = [];
  let platform: NodeJS.Platform = 'darwin';
  let forceNodeAuth = false;

  const router = createFileTreeRouter(
    createRealFileTreeService({
      workspaceRoot: ws.workspaceRoot,
      projectDir: ws.projectDir,
      revealPlatform: platform,
      invocations,
    }),
    passUploadRequest,
    { maximumFileSizeMegabytes: 50, maximumFileCount: 10 },
    { error: () => undefined },
  );

  await withServer(
    (app) => {
      app.use((req, _res, next) => {
        if (forceNodeAuth) {
          (req as express.Request & { isNodeAuth?: boolean }).isNodeAuth = true;
        }
        next();
      });
      app.use('/api/file-tree', router);
    },
    async (baseUrl) => {
      // 1. Local file reveal succeeds on macOS (open -R <realpath>)
      const fileRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ws.htmlFile, type: 'file', projectId: 'demo-project' }),
      });
      assert.equal(fileRes.status, 200);
      assert.equal(invocations.length, 1);
      assert.equal(invocations[0]!.command, 'open');
      assert.deepEqual(invocations[0]!.args, ['-R', await fs.realpath(ws.htmlFile)]);

      // 2. Local directory reveal succeeds (open <realpath>)
      const dirRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ws.nestedDir, type: 'directory' }),
      });
      assert.equal(dirRes.status, 200);
      assert.equal(invocations.length, 2);
      assert.equal(invocations[1]!.command, 'open');
      assert.deepEqual(invocations[1]!.args, [await fs.realpath(ws.nestedDir)]);

      // 3. Remote node auth (`isNodeAuth === true`) strictly returns 403 REMOTE_NODE_UNSUPPORTED without running executor
      forceNodeAuth = true;
      const remoteAuthRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ws.htmlFile, type: 'file' }),
      });
      assert.equal(remoteAuthRes.status, 403);
      assert.equal((await remoteAuthRes.json() as { code: string }).code, 'REMOTE_NODE_UNSUPPORTED');
      assert.equal(invocations.length, 2);
      forceNodeAuth = false;

      // 4. Proxied `x-node-token` header also strictly returns 403 REMOTE_NODE_UNSUPPORTED
      const nodeHeaderRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-node-token': 'fake-node-token' },
        body: JSON.stringify({ path: ws.htmlFile, type: 'file' }),
      });
      assert.equal(nodeHeaderRes.status, 403);
      assert.equal((await nodeHeaderRes.json() as { code: string }).code, 'REMOTE_NODE_UNSUPPORTED');
      assert.equal(invocations.length, 2);

      // 5. Out-of-workspace path & traversal rejected with 403
      const outsideRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ws.outsideHtml, type: 'file' }),
      });
      assert.equal(outsideRes.status, 403);

      const traversalRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: `${ws.projectDir}/../../etc/passwd`, type: 'file' }),
      });
      assert.equal(traversalRes.status, 403);

      // 6. Type mismatch (file requested on directory) rejected with 400
      const mismatchRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ws.nestedDir, type: 'file' }),
      });
      assert.equal(mismatchRes.status, 400);

      // 7. Missing file rejected with 404
      const missingRes = await fetch(`${baseUrl}/api/file-tree/reveal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: path.join(ws.nestedDir, 'missing.html'), type: 'file' }),
      });
      assert.equal(missingRes.status, 404);
      assert.equal(invocations.length, 2);
    },
  );

  // Verify Linux & Windows service invocation via injected platform
  for (const [targetPlatform, expectedCommand] of [['linux', 'xdg-open'], ['win32', 'explorer']] as const) {
    platform = targetPlatform;
    const platInvocations: RevealCommandInvocation[] = [];
    const svc = createRealFileTreeService({
      workspaceRoot: ws.workspaceRoot,
      projectDir: ws.projectDir,
      revealPlatform: platform,
      invocations: platInvocations,
    });
    await svc.revealInFileManager({ path: ws.htmlFile, type: 'file', projectId: 'demo-project' });
    assert.equal(platInvocations.length, 1);
    assert.equal(platInvocations[0]!.command, expectedCommand);
  }
});

test('GET /api/file-tree/projects/:projectId/files/html-preview serves .html/.htm with strict sandbox CSP (no allow-same-origin) and rejects non-HTML / symlinks', async (t) => {
  const ws = await createTempWorkspace();
  t.after(() => ws.cleanup());

  const router = createFileTreeRouter(
    createRealFileTreeService({ workspaceRoot: ws.workspaceRoot, projectDir: ws.projectDir }),
    passUploadRequest,
    { maximumFileSizeMegabytes: 50, maximumFileCount: 10 },
    { error: () => undefined },
  );

  await withServer(
    (app) => app.use('/api/file-tree', router),
    async (baseUrl) => {
      for (const filePath of [ws.htmlFile, ws.htmFile]) {
        const res = await fetch(
          `${baseUrl}/api/file-tree/projects/demo-project/files/html-preview?path=${encodeURIComponent(filePath)}`,
        );
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        const csp = res.headers.get('content-security-policy') ?? '';
        assert.equal(csp, 'sandbox allow-scripts allow-forms allow-downloads');
        assert.ok(!csp.includes('allow-same-origin'), 'HTML preview CSP MUST NOT include allow-same-origin');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = await res.text();
        assert.ok(body.includes('</body>'));
      }

      // Non-HTML files & symlink from .html -> .ts are rejected with 400 INVALID_HTML_PREVIEW_FILE
      for (const rejectedPath of [ws.tsFile, ws.svgFile, ws.symlinkHtml]) {
        const res = await fetch(
          `${baseUrl}/api/file-tree/projects/demo-project/files/html-preview?path=${encodeURIComponent(rejectedPath)}`,
        );
        assert.equal(res.status, 400);
        assert.equal((await res.json() as { code: string }).code, 'INVALID_HTML_PREVIEW_FILE');
      }

      // Path outside project/workspace is rejected with 403
      const outsideRes = await fetch(
        `${baseUrl}/api/file-tree/projects/demo-project/files/html-preview?path=${encodeURIComponent(ws.outsideHtml)}`,
      );
      assert.equal(outsideRes.status, 403);
    },
  );
});

test('authenticateToken exchanges GET html-preview ?token= into a single-file scoped previewTicket and blocks ticket reuse elsewhere', async (t) => {
  const ws = await createTempWorkspace();
  t.after(() => ws.cleanup());

  await initializeDatabase();
  const existingUser = userDb.getFirstUser() as { id: number; username: string } | undefined;
  const user = existingUser ?? (userDb.createUser(`html-preview-${Date.now()}`, 'hashed-pw') as { id: number; username: string });
  const jwtToken = generateToken({ id: Number(user.id), username: user.username });

  const router = createFileTreeRouter(
    createRealFileTreeService({ workspaceRoot: ws.workspaceRoot, projectDir: ws.projectDir }),
    passUploadRequest,
    { maximumFileSizeMegabytes: 50, maximumFileCount: 10 },
    { error: () => undefined },
  );

  await withServer(
    (app) => {
      app.use('/api/file-tree', authenticateToken, router);
      app.get('/api/agents', authenticateToken, (_req, res) => {
        res.json({ ok: true });
      });
      app.get('/api/nodes/:nodeId/proxy/api/file-tree/projects/:projectId/files/html-preview', authenticateToken, (_req, res) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.send('<html><body>proxied</body></html>');
      });
    },
    async (baseUrl) => {
      const previewBase = `${baseUrl}/api/file-tree/projects/demo-project/files/html-preview`;

      // 1. Direct Authorization: Bearer returns 200 immediately (no redirect)
      const directRes = await fetch(`${previewBase}?path=${encodeURIComponent(ws.htmlFile)}`, {
        headers: { Authorization: `Bearer ${jwtToken}` },
        redirect: 'manual',
      });
      assert.equal(directRes.status, 200);
      assert.match(await directRes.text(), /Hello Preview/);

      // 2. Browser GET ?token=<jwt> redirects 302 to ?path=...&previewTicket=... without leaking JWT
      const redirectRes = await fetch(
        `${previewBase}?path=${encodeURIComponent(ws.htmlFile)}&token=${encodeURIComponent(jwtToken)}`,
        { redirect: 'manual' },
      );
      assert.equal(redirectRes.status, 302);
      const location = redirectRes.headers.get('location') ?? '';
      assert.ok(location.startsWith('/api/file-tree/projects/demo-project/files/html-preview?'));
      assert.ok(!location.includes(jwtToken), 'Redirect Location MUST NOT contain the long-lived user JWT');
      const redirectUrl = new URL(location, baseUrl);
      const previewTicket = redirectUrl.searchParams.get('previewTicket') ?? '';
      assert.ok(previewTicket.length > 20);

      // 3. Following the 302 with previewTicket succeeds with 200 text/html and sandbox headers
      const followedRes = await fetch(`${baseUrl}${location}`, { redirect: 'manual' });
      assert.equal(followedRes.status, 200);
      assert.equal(followedRes.headers.get('content-security-policy'), 'sandbox allow-scripts allow-forms allow-downloads');
      assert.match(await followedRes.text(), /Hello Preview/);

      // 4. previewTicket is strictly bound to THAT single filePath & route — fails on other files, other APIs, and WebSockets
      const wrongFileRes = await fetch(
        `${previewBase}?path=${encodeURIComponent(ws.htmFile)}&previewTicket=${encodeURIComponent(previewTicket)}`,
      );
      assert.equal(wrongFileRes.status, 401);

      const generalApiHeaderRes = await fetch(`${baseUrl}/api/agents`, {
        headers: { Authorization: `Bearer ${previewTicket}` },
      });
      assert.equal(generalApiHeaderRes.status, 401);

      const generalApiQueryRes = await fetch(`${baseUrl}/api/agents?previewTicket=${encodeURIComponent(previewTicket)}`);
      assert.equal(generalApiQueryRes.status, 401);

      assert.equal(authenticateWebSocket(previewTicket), null, 'HTML preview ticket must never authenticate WebSockets');

      // 5. Remote proxy GET ?token= also exchanges cleanly for a remote-route-bound previewTicket
      const remoteUrl = `${baseUrl}/api/nodes/node-win/proxy/api/file-tree/projects/demo-project/files/html-preview?path=${encodeURIComponent(ws.htmlFile)}&token=${encodeURIComponent(jwtToken)}`;
      const remoteRedirect = await fetch(remoteUrl, { redirect: 'manual' });
      assert.equal(remoteRedirect.status, 302);
      const remoteLocation = remoteRedirect.headers.get('location') ?? '';
      assert.ok(remoteLocation.startsWith('/api/nodes/node-win/proxy/api/file-tree/projects/demo-project/files/html-preview?'));
      assert.ok(!remoteLocation.includes(jwtToken));
      const remoteFollowed = await fetch(`${baseUrl}${remoteLocation}`, { redirect: 'manual' });
      assert.equal(remoteFollowed.status, 200);
      assert.match(await remoteFollowed.text(), /proxied/);

      // 6. Actor token in ?token= is strictly rejected with 403 ACTOR_TOKEN_SCOPE_FORBIDDEN
      const actorRes = await fetch(
        `${previewBase}?path=${encodeURIComponent(ws.htmlFile)}&token=fmat1.fake_actor_token`,
        { redirect: 'manual' },
      );
      assert.equal(actorRes.status, 403);
      assert.equal((await actorRes.json() as { code: string }).code, 'ACTOR_TOKEN_SCOPE_FORBIDDEN');

      // 7. Non-GET route with ?token= is rejected with 401
      const postRes = await fetch(`${baseUrl}/api/file-tree/reveal?token=${encodeURIComponent(jwtToken)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: ws.htmlFile, type: 'file' }),
      });
      assert.equal(postRes.status, 401);
    },
  );
});
