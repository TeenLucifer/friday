import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import fsPromises from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import express, { type RequestHandler } from 'express';
import mime from 'mime-types';

import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import type { FileTreeServices } from '@/shared/types.js';
import { resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));

function createFakeServices(overrides: Partial<FileTreeServices> = {}): FileTreeServices {
  const unexpectedOperation = async (): Promise<never> => {
    throw new Error('Unexpected File Tree service call');
  };

  return {
    browseWorkspace: unexpectedOperation,
    createWorkspaceFolder: unexpectedOperation,
    readTextFile: unexpectedOperation,
    openFile: unexpectedOperation,
    saveTextFile: unexpectedOperation,
    listProjectFiles: unexpectedOperation,
    createEntry: unexpectedOperation,
    renameEntry: unexpectedOperation,
    deleteEntry: unexpectedOperation,
    storeUploadedFiles: unexpectedOperation,
    ...overrides,
  };
}

const passUploadRequest: RequestHandler = (_request, _response, next) => next();

test('filesystem browsing includes files only when requested by the directory tree', async () => {
  const inputs: Parameters<FileTreeServices['browseWorkspace']>[] = [];
  const services = createFakeServices({ browseWorkspace: async (...input) => { inputs.push(input); return { path: '/workspace', suggestions: [] }; } });
  await withFileTreeServer(services, async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/file-tree/browse-filesystem?path=workspace`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/api/file-tree/browse-filesystem?path=workspace&includeFiles=true`)).status, 200);
  });
  assert.deepEqual(inputs, [['workspace', false], ['workspace', true]]);
});

async function withFileTreeServer(
  services: FileTreeServices,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/file-tree', createFileTreeRouter(
    services,
    passUploadRequest,
    { maximumFileSizeMegabytes: 200, maximumFileCount: 20 },
    { error: () => undefined },
  ));

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}

test('project files route uses the File Tree API namespace and forwards the project id', async () => {
  const inputs: Parameters<FileTreeServices['listProjectFiles']>[] = [];
  const services = createFakeServices({
    listProjectFiles: async (...input) => {
      inputs.push(input);
      return [];
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files`);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), []);
  });

  assert.deepEqual(inputs, [['project-1', { respectGitignore: false }]]);
});

test('project files route requests gitignore filtering when explicitly enabled', async () => {
  const inputs: Parameters<FileTreeServices['listProjectFiles']>[] = [];
  const services = createFakeServices({
    listProjectFiles: async (...input) => {
      inputs.push(input);
      return [];
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(
      `${baseUrl}/api/file-tree/projects/project-1/files?respectGitignore=true`,
    );

    assert.equal(response.status, 200);
  });

  assert.deepEqual(inputs, [['project-1', { respectGitignore: true }]]);
});

test('create route parses the transport payload before invoking the service', async () => {
  const inputs: Parameters<FileTreeServices['createEntry']>[0][] = [];
  const services = createFakeServices({
    createEntry: async (input) => {
      inputs.push(input);
      return {
        success: true,
        path: '/workspace/project/src/example.ts',
        name: input.name,
        type: input.type,
        message: 'File created successfully',
      };
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: '/workspace/project/src',
        type: 'file',
        name: 'example.ts',
      }),
    });

    assert.equal(response.status, 200);
  });

  assert.deepEqual(inputs, [{
    projectId: 'project-1',
    parentPath: '/workspace/project/src',
    type: 'file',
    name: 'example.ts',
  }]);
});

test('create route rejects invalid entry types without calling the service', async () => {
  let createCalled = false;
  const services = createFakeServices({
    createEntry: async () => {
      createCalled = true;
      throw new Error('createEntry should not run for invalid input');
    },
  });

  await withFileTreeServer(services, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/file-tree/projects/project-1/files/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'link', name: 'example' }),
    });
    const payload = await response.json() as { error: string };

    assert.equal(response.status, 400);
    assert.equal(payload.error, 'Type must be "file" or "directory"');
  });

  assert.equal(createCalled, false);
});

test('read routes serve workspace text/binary files with 200 and block outside paths, traversal, and symlinks with 403', async () => {
  const workspaceRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-route-ws-'));
  const projectRoot = path.join(workspaceRoot, 'project');
  const siblingArtifacts = path.join(workspaceRoot, 'artifacts');
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-route-outside-'));

  try {
    await fsPromises.mkdir(projectRoot, { recursive: true });
    await fsPromises.mkdir(siblingArtifacts, { recursive: true });
    const allowedTextPath = path.join(siblingArtifacts, 'plan.md');
    const allowedImagePath = path.join(siblingArtifacts, 'screenshot.png');
    const outsideTextPath = path.join(outsideDirectory, 'plan.md');
    const outsideImagePath = path.join(outsideDirectory, 'screenshot.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    await fsPromises.writeFile(allowedTextPath, 'hello workspace artifact', 'utf8');
    await fsPromises.writeFile(allowedImagePath, pngBytes);
    await fsPromises.writeFile(outsideTextPath, 'hello outside secret', 'utf8');
    await fsPromises.writeFile(outsideImagePath, pngBytes);
    const evilLink = path.join(projectRoot, 'evil-link.md');
    await fsPromises.symlink(outsideTextPath, evilLink);

    const services = createFileTreeService({
      fileSystem: {
        access: (candidatePath) => fsPromises.access(candidatePath),
        stat: (candidatePath) => fsPromises.stat(candidatePath),
        lstat: (candidatePath) => fsPromises.lstat(candidatePath),
        openDirectory: async function* (directoryPath) {
          yield* await fsPromises.opendir(directoryPath);
        },
        realpath: (candidatePath) => fsPromises.realpath(candidatePath),
        readTextFile: (filePath) => fsPromises.readFile(filePath, 'utf8'),
        writeTextFile: (filePath, content) => fsPromises.writeFile(filePath, content, 'utf8'),
        async makeDirectory(directoryPath, recursive) {
          await fsPromises.mkdir(directoryPath, { recursive });
        },
        rename: (oldPath, newPath) => fsPromises.rename(oldPath, newPath),
        async removeDirectory(directoryPath) {
          await fsPromises.rm(directoryPath, { recursive: true, force: true });
        },
        unlink: (filePath) => fsPromises.unlink(filePath),
        copyFile: (source, destination) => fsPromises.copyFile(source, destination),
        createReadStream: (filePath) => createReadStream(filePath),
      },
      projects: { getProjectPathById: async () => projectRoot },
      workspace: {
        rootPath: workspaceRoot,
        validatePath: (candidatePath) => validateWorkspacePath(candidatePath),
        resolveReadOnlyRootPath: (candidatePath) => resolveReadOnlyRootPath(candidatePath),
      },
      resolveMimeType: (filePath) => mime.lookup(filePath) || 'application/octet-stream',
      fileSystemConcurrency: 4,
      logger: { error: () => undefined },
    });

    await withFileTreeServer(services, async (baseUrl) => {
      // Allowed workspace artifacts return 200 for both text and binary preview.
      const textResponse = await fetch(
        `${baseUrl}/api/file-tree/projects/project-1/file?filePath=${encodeURIComponent(allowedTextPath)}`,
      );
      assert.equal(textResponse.status, 200);
      const textPayload = await textResponse.json() as { content: string; path: string };
      assert.equal(textPayload.content, 'hello workspace artifact');

      const imageResponse = await fetch(
        `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent(allowedImagePath)}`,
      );
      assert.equal(imageResponse.status, 200);
      assert.match(imageResponse.headers.get('content-type') ?? '', /^image\/png\b/);
      assert.deepEqual(Buffer.from(await imageResponse.arrayBuffer()), pngBytes);

      const missingResponse = await fetch(
        `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent(path.join(siblingArtifacts, 'missing.png'))}`,
      );
      assert.equal(missingResponse.status, 404);

      const dirResponse = await fetch(
        `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent(siblingArtifacts)}`,
      );
      assert.equal(dirResponse.status, 400);

      // B35: outside absolute paths, /etc/hosts, traversal, and escaping symlinks all return 403.
      for (const blockedUrl of [
        `${baseUrl}/api/file-tree/projects/project-1/file?filePath=${encodeURIComponent(outsideTextPath)}`,
        `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent(outsideImagePath)}`,
        `${baseUrl}/api/file-tree/projects/project-1/file?filePath=${encodeURIComponent('/etc/hosts')}`,
        `${baseUrl}/api/file-tree/projects/project-1/file?filePath=${encodeURIComponent(`${projectRoot}/../../../etc/passwd`)}`,
        `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent(evilLink)}`,
      ]) {
        const blockedRes = await fetch(blockedUrl);
        assert.equal(blockedRes.status, 403, `Expected 403 for ${blockedUrl}`);
      }

      const writeResponse = await fetch(`${baseUrl}/api/file-tree/projects/project-1/file`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filePath: allowedTextPath, content: 'overwrite' }),
      });
      assert.equal(writeResponse.status, 403);

      // Chinese directory and filename JPEG streams cleanly with image/jpeg Content-Type.
      const chineseDir = path.join(workspaceRoot, '宠物项圈');
      await fsPromises.mkdir(chineseDir, { recursive: true });
      const chineseJpgPath = path.join(chineseDir, '产品图片.jpg');
      const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      await fsPromises.writeFile(chineseJpgPath, jpgBytes);

      const chineseImageResponse = await fetch(
        `${baseUrl}/api/file-tree/projects/project-1/files/content?path=${encodeURIComponent(chineseJpgPath)}`,
      );
      assert.equal(chineseImageResponse.status, 200);
      assert.match(chineseImageResponse.headers.get('content-type') ?? '', /^image\/jpeg\b/);
      assert.deepEqual(Buffer.from(await chineseImageResponse.arrayBuffer()), jpgBytes);

      // Browsing arbitrary outside absolute directory (and ~/ expansion) returns 200;
      // missing dir returns 404, file returns 400, and create-folder outside workspace remains 403.
      const browseResponse = await fetch(
        `${baseUrl}/api/file-tree/browse-filesystem?path=${encodeURIComponent(outsideDirectory)}&includeFiles=true`,
      );
      assert.equal(browseResponse.status, 200);
      const browsePayload = await browseResponse.json() as { path: string; suggestions: Array<{ name: string; type: string }> };
      assert.equal(browsePayload.path, await fsPromises.realpath(outsideDirectory));
      assert.deepEqual(
        browsePayload.suggestions.map((entry) => entry.name),
        ['plan.md', 'screenshot.png'],
      );

      const relativeToHome = path.relative(os.homedir(), outsideDirectory);
      if (!relativeToHome.startsWith('..') && !path.isAbsolute(relativeToHome)) {
        const tildeBrowse = await fetch(
          `${baseUrl}/api/file-tree/browse-filesystem?path=${encodeURIComponent(`~/${relativeToHome.split(path.sep).join('/')}`)}`,
        );
        assert.equal(tildeBrowse.status, 200);
      }

      const missingBrowse = await fetch(
        `${baseUrl}/api/file-tree/browse-filesystem?path=${encodeURIComponent(path.join(outsideDirectory, 'no-such-dir'))}`,
      );
      assert.equal(missingBrowse.status, 404);

      const fileBrowse = await fetch(
        `${baseUrl}/api/file-tree/browse-filesystem?path=${encodeURIComponent(outsideTextPath)}`,
      );
      assert.equal(fileBrowse.status, 400);

      const createFolderForbidden = await fetch(`${baseUrl}/api/file-tree/create-folder`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: path.join(os.tmpdir(), `blocked-folder-${Date.now()}`) }),
      });
      assert.equal(createFolderForbidden.status, 403);
    });
  } finally {
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});
