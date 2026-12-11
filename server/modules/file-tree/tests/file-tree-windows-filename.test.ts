import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import express, { type RequestHandler } from 'express';
import mime from 'mime-types';

import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import { AppError, resolveReadOnlyRootPath } from '@/shared/utils.js';

describe('B20: File Tree Windows trailing space and trailing dot filename rejection', () => {
  it('rejects filenames ending with space or dot across create, rename, createWorkspaceFolder, and upload with 400 INVALID_FILENAME before touching disk', async () => {
    const workspaceRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'friday-b20-ws-'));
    const projectRoot = path.join(workspaceRoot, 'project');
    await fsPromises.mkdir(projectRoot, { recursive: true });
    const existingFile = path.join(projectRoot, 'valid.txt');
    await fsPromises.writeFile(existingFile, 'hello', 'utf8');

    const service = createFileTreeService({
      fileSystem: {
        access: (p) => fsPromises.access(p),
        stat: (p) => fsPromises.stat(p),
        lstat: (p) => fsPromises.lstat(p),
        openDirectory: async function* (dirPath) {
          yield* await fsPromises.opendir(dirPath);
        },
        realpath: (p) => fsPromises.realpath(p),
        readTextFile: (p) => fsPromises.readFile(p, 'utf8'),
        writeTextFile: (p, content) => fsPromises.writeFile(p, content, 'utf8'),
        makeDirectory: async (p, recursive) => {
          await fsPromises.mkdir(p, { recursive });
        },
        rename: (oldP, newP) => fsPromises.rename(oldP, newP),
        removeDirectory: async (p) => {
          await fsPromises.rm(p, { recursive: true, force: true });
        },
        unlink: (p) => fsPromises.unlink(p),
        copyFile: (src, dest) => fsPromises.copyFile(src, dest),
        createReadStream: (p) => createReadStream(p),
      },
      projects: { getProjectPathById: async () => projectRoot },
      workspace: {
        rootPath: workspaceRoot,
        validatePath: async (p) => ({ valid: true, resolvedPath: p }),
        resolveReadOnlyRootPath: (p) => resolveReadOnlyRootPath(p),
      },
      resolveMimeType: (p) => mime.lookup(p) || 'application/octet-stream',
      fileSystemConcurrency: 4,
      logger: { error: () => undefined },
    });

    const app = express();
    app.use(express.json());
    const passUpload: RequestHandler = (_req, _res, next) => next();
    app.use(
      '/api/file-tree',
      createFileTreeRouter(service, passUpload, { maximumFileSizeMegabytes: 50, maximumFileCount: 10 }, { error: () => undefined }),
    );
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');

    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      for (const badName of ['trailing. ', 'trailing.', 'folder ', 'notes..']) {
        // 1. HTTP create file returns 400 INVALID_FILENAME and does NOT write to disk.
        const createRes = await fetch(`${baseUrl}/api/file-tree/projects/proj-1/files/create`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: '', type: 'file', name: badName }),
        });
        assert.equal(createRes.status, 400);
        const createBody = (await createRes.json()) as { code?: string; error?: string };
        assert.equal(createBody.code, 'INVALID_FILENAME');

        // 2. HTTP rename returns 400 INVALID_FILENAME.
        const renameRes = await fetch(`${baseUrl}/api/file-tree/projects/proj-1/files/rename`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ oldPath: 'valid.txt', newName: badName }),
        });
        assert.equal(renameRes.status, 400);
        const renameBody = (await renameRes.json()) as { code?: string };
        assert.equal(renameBody.code, 'INVALID_FILENAME');

        // 3. Service storeUploadedFiles rejects bad filenames/segments and cleans up temp file.
        const tempUpload = path.join(workspaceRoot, `tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await fsPromises.writeFile(tempUpload, 'payload', 'utf8');
        await assert.rejects(
          () =>
            service.storeUploadedFiles({
              projectId: 'proj-1',
              targetPath: '',
              relativePaths: [`sub/${badName}`],
              requestedFileCount: 1,
              files: [{ originalName: badName, temporaryPath: tempUpload, size: 7, mimeType: 'text/plain' }],
            }),
          (err: unknown) => err instanceof AppError && err.statusCode === 400 && err.code === 'INVALID_FILENAME',
        );
      }

      // 4. createWorkspaceFolder rejects trailing space / dot.
      await assert.rejects(
        () => service.createWorkspaceFolder(path.join(workspaceRoot, 'bad-folder.')),
        (err: unknown) => err instanceof AppError && err.statusCode === 400 && err.code === 'INVALID_FILENAME',
      );

      // Verify project directory only contains the original valid.txt.
      const remainingEntries = await fsPromises.readdir(projectRoot);
      assert.deepEqual(remainingEntries, ['valid.txt']);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    }
  });
});
