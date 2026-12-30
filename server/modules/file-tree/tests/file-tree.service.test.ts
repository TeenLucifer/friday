import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createFileTreeService,
  isPathInsideRoot,
  resolvePathInsideProject,
} from '@/modules/file-tree/file-tree.service.js';
import type {
  FileTreeDirectoryEntry,
  FileTreeFileSystem,
  FileTreeServiceDependencies,
  FileTreeServices,
  FileTreeStats,
} from '@/shared/types.js';
import { AppError, resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));

function createDirectoryEntry(name: string, directory: boolean): FileTreeDirectoryEntry {
  return {
    name,
    isDirectory: () => directory,
  };
}

/**
 * Adapts a path-keyed listing to the streaming directory contract so tests keep
 * describing directories as plain arrays.
 */
function createDirectoryReader(
  listDirectory: (directoryPath: string) => FileTreeDirectoryEntry[],
): FileTreeFileSystem['openDirectory'] {
  return async function* openDirectory(directoryPath) {
    yield* listDirectory(directoryPath);
  };
}

function createStats(directory: boolean, mode: number): FileTreeStats {
  return {
    size: directory ? 0 : 24,
    mtime: new Date('2026-01-02T03:04:05.000Z'),
    mode,
    isDirectory: () => directory,
    isSymbolicLink: () => false,
  };
}

function createFakeFileSystem(
  overrides: Partial<FileTreeFileSystem> = {},
): FileTreeFileSystem {
  const unexpectedOperation = async (): Promise<never> => {
    throw new Error('Unexpected File Tree filesystem operation');
  };

  return {
    access: unexpectedOperation,
    stat: unexpectedOperation,
    lstat: unexpectedOperation,
    openDirectory: () => ({
      [Symbol.asyncIterator]: () => ({ next: unexpectedOperation }),
    }),
    realpath: unexpectedOperation,
    readTextFile: unexpectedOperation,
    writeTextFile: unexpectedOperation,
    makeDirectory: unexpectedOperation,
    rename: unexpectedOperation,
    removeDirectory: unexpectedOperation,
    unlink: unexpectedOperation,
    copyFile: unexpectedOperation,
    createReadStream: () => Readable.from([]),
    ...overrides,
  };
}

function createDependencies(
  fileSystem: FileTreeFileSystem,
  projectRoot: string,
): FileTreeServiceDependencies {
  return {
    fileSystem,
    projects: {
      getProjectPathById: async () => projectRoot,
    },
    workspace: {
      rootPath: projectRoot,
      validatePath: async (candidatePath) => ({ valid: true, resolvedPath: candidatePath }),
      resolveReadOnlyRootPath: async () => null,
    },
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
  };
}

test('listProjectFiles applies gitignore alongside hard directory exclusions', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const gitDirectory = path.join(projectRoot, '.git');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return '*.log';
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.git', true),
          createDirectoryEntry('node_modules', true),
          createDirectoryEntry('README.md', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [createDirectoryEntry('build', true)];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('foo.md', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [createDirectoryEntry('index.ts', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === documentationDirectory
        || candidatePath === buildDocumentationDirectory
        || candidatePath === sourceDirectory
        || candidatePath === gitDirectory
        || candidatePath === nodeModulesDirectory,
      0o754,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'src', 'README.md']);
  const documentationEntry = tree[0];
  assert.deepEqual(documentationEntry?.children?.map((entry) => entry.name), ['build']);
  assert.deepEqual(documentationEntry?.children?.[0]?.children?.map((entry) => entry.name), ['foo.md']);
  const sourceEntry = tree[1];
  assert.ok(sourceEntry);
  assert.equal(sourceEntry.type, 'directory');
  assert.equal(sourceEntry.permissions, '754');
  assert.equal(sourceEntry.permissionsRwx, 'rwxr-xr--');
  assert.deepEqual(sourceEntry.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(gitDirectory), false);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
});

test('listProjectFiles excludes gitignored entries only when requested', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const cacheDirectory = path.join(projectRoot, 'cache');
  const sourceDirectory = path.join(projectRoot, 'src');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async (filePath) => {
      assert.equal(filePath, path.join(projectRoot, '.gitignore'));
      return ['*.log', '!keep.log', 'cache/', 'src/generated.ts'].join('\n');
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('.gitignore', false),
          createDirectoryEntry('cache', true),
          createDirectoryEntry('ignored.log', false),
          createDirectoryEntry('keep.log', false),
          createDirectoryEntry('src', true),
        ];
      }
      if (directoryPath === cacheDirectory) {
        return [createDirectoryEntry('cached.txt', false)];
      }
      if (directoryPath === sourceDirectory) {
        return [
          createDirectoryEntry('generated.ts', false),
          createDirectoryEntry('index.ts', false),
        ];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(
      candidatePath === cacheDirectory || candidatePath === sourceDirectory,
      0o644,
    ),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['src', '.gitignore', 'keep.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['index.ts']);
  assert.equal(readDirectories.includes(cacheDirectory), false);
});

test('listProjectFiles falls back to conventional directory names when no gitignore exists', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const documentationDirectory = path.join(projectRoot, 'docs');
  const buildDocumentationDirectory = path.join(documentationDirectory, 'build');
  const nodeModulesDirectory = path.join(projectRoot, 'node_modules');
  const readDirectories: string[] = [];
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    readTextFile: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    openDirectory: createDirectoryReader((directoryPath) => {
      readDirectories.push(directoryPath);
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('debug.log', false),
          createDirectoryEntry('docs', true),
          createDirectoryEntry('node_modules', true),
        ];
      }
      if (directoryPath === documentationDirectory) {
        return [
          createDirectoryEntry('build', true),
          createDirectoryEntry('guide.md', false),
        ];
      }
      if (directoryPath === buildDocumentationDirectory) {
        return [createDirectoryEntry('generated.md', false)];
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(candidatePath === documentationDirectory, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const tree = await service.listProjectFiles('project-1', { respectGitignore: true });

  assert.deepEqual(tree.map((entry) => entry.name), ['docs', 'debug.log']);
  assert.deepEqual(tree[0]?.children?.map((entry) => entry.name), ['guide.md']);
  assert.equal(readDirectories.includes(nodeModulesDirectory), false);
  assert.equal(readDirectories.includes(buildDocumentationDirectory), false);
});

test('listProjectFiles rejects a tree that exceeds the server entry limit', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => directoryPath === projectRoot
      ? Array.from({ length: 10_001 }, (_, index) => createDirectoryEntry(`file-${index}.txt`, false))
      : []),
    lstat: async () => createStats(false, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
});

test('listProjectFiles abandons a directory stream as soon as the entry limit is passed', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  let streamedEntries = 0;
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    // Endless on purpose: the walk has to stop consuming the stream itself
    // instead of waiting for the directory listing to be materialized.
    openDirectory: async function* (directoryPath) {
      if (directoryPath !== projectRoot) {
        return;
      }
      for (let index = 0; ; index += 1) {
        streamedEntries += 1;
        yield createDirectoryEntry(`file-${index}.txt`, false);
      }
    },
    lstat: async () => createStats(false, 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
  // The budget plus the single entry that proves it was exceeded.
  assert.equal(streamedEntries, 10_001);
});

test('listProjectFiles shares the entry limit across nested directories', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const firstDirectory = path.join(projectRoot, 'first');
  const secondDirectory = path.join(projectRoot, 'second');
  const directoryPaths = new Set([firstDirectory, secondDirectory]);
  const fileSystem = createFakeFileSystem({
    access: async () => undefined,
    openDirectory: createDirectoryReader((directoryPath) => {
      if (directoryPath === projectRoot) {
        return [
          createDirectoryEntry('first', true),
          createDirectoryEntry('second', true),
        ];
      }
      if (directoryPaths.has(directoryPath)) {
        return Array.from(
          { length: 5_000 },
          (_, index) => createDirectoryEntry(`${path.basename(directoryPath)}-${index}.txt`, false),
        );
      }
      return [];
    }),
    lstat: async (candidatePath) => createStats(directoryPaths.has(candidatePath), 0o644),
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.listProjectFiles('project-1'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_TREE_TOO_LARGE'
      && error.statusCode === 413,
  );
});

test('readTextFile rejects traversal before invoking the filesystem adapter', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const readPaths: string[] = [];
  const fileSystem = createFakeFileSystem({
    readTextFile: async (filePath) => {
      readPaths.push(filePath);
      return 'should not be read';
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', '../secret.txt'),
    (error: unknown) => error instanceof AppError
      && error.code === 'FILE_OUTSIDE_ALLOWED_ROOTS'
      && error.statusCode === 403,
  );
  assert.deepEqual(readPaths, []);
});

test('readTextFile reports a directory as a client error, not a 500', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const fileSystem = createFakeFileSystem({
    readTextFile: async () => {
      const error = new Error('EISDIR: illegal operation on a directory, read');
      (error as NodeJS.ErrnoException).code = 'EISDIR';
      throw error;
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  await assert.rejects(
    service.readTextFile('project-1', 'decisions'),
    (error: unknown) => error instanceof AppError
      && error.code === 'EISDIR'
      && error.statusCode === 400
      && error.message === 'Path is a directory, not a file',
  );
});

test('createEntry performs filesystem mutation only through the injected adapter', async () => {
  const projectRoot = path.resolve('file-tree-test-project');
  const targetPath = path.join(projectRoot, 'notes.txt');
  const writtenFiles: Array<{ filePath: string; content: string }> = [];
  const fileSystem = createFakeFileSystem({
    access: async (candidatePath) => {
      if (candidatePath === targetPath) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }
    },
    writeTextFile: async (filePath, content) => {
      writtenFiles.push({ filePath, content });
    },
  });
  const service = createFileTreeService(createDependencies(fileSystem, projectRoot));

  const result = await service.createEntry({
    projectId: 'project-1',
    parentPath: projectRoot,
    type: 'file',
    name: 'notes.txt',
  });

  assert.equal(result.path, targetPath);
  assert.deepEqual(writtenFiles, [{ filePath: targetPath, content: '' }]);
});

/**
 * Builds the service against the real filesystem and the real workspace policy,
 * which is the only way to exercise the read-only roots: the whole guarantee
 * rests on `realpath` resolving symlinks before the comparison.
 */
function createRealFileSystemService(projectRoot: string, workspaceRoot = projectRoot): FileTreeServices {
  return createFileTreeService({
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
    resolveMimeType: () => 'text/plain',
    fileSystemConcurrency: 4,
    logger: { error: () => undefined },
  });
}

test('filesystem browsing returns files on demand and keeps directory suggestions scoped to one level', async () => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-browse-'));
  try {
    await fsPromises.mkdir(path.join(root, 'source'));
    await fsPromises.writeFile(path.join(root, 'README.md'), 'read me');
    const service = createRealFileSystemService(root);
    assert.deepEqual((await service.browseWorkspace(root)).suggestions.map((entry) => entry.name), ['source']);
    const withFiles = await service.browseWorkspace(root, true);
    assert.deepEqual(withFiles.suggestions.map((entry) => [entry.name, entry.type]), [['source', 'directory'], ['README.md', 'file']]);
    assert.ok(
      withFiles.suggestions.every((entry) => typeof entry.modified === 'string' && !Number.isNaN(Date.parse(entry.modified))),
      'P1-9: browseWorkspace must expose modified timestamps directly',
    );
  } finally {
    await fsPromises.rm(root, { recursive: true, force: true });
  }
});

test('filesystem browsing recognizes standalone repositories and worktree git files without scanning descendants', async () => {
  const root = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-git-marker-'));
  try {
    await fsPromises.mkdir(path.join(root, 'repo', '.git'), { recursive: true });
    await fsPromises.mkdir(path.join(root, 'worktree'));
    await fsPromises.writeFile(path.join(root, 'worktree', '.git'), 'gitdir: ../repo/.git/worktrees/example');
    await fsPromises.mkdir(path.join(root, 'ordinary'));
    const service = createRealFileSystemService(root);
    const result = await service.browseWorkspace(root, true);
    assert.equal(result.suggestions.find((entry) => entry.name === 'repo')?.isGitRepository, true);
    assert.equal(result.suggestions.find((entry) => entry.name === 'worktree')?.isGitRepository, true);
    assert.equal(result.suggestions.find((entry) => entry.name === 'ordinary')?.isGitRepository, undefined);
    assert.ok((await service.browseWorkspace(root)).suggestions.every((entry) => entry.isGitRepository === undefined));
  } finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    await fsPromises.rm(root, { recursive: true, force: true });
  }
});

test('the temp directory can be browsed and read, but never written to', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));

  try {
    // The shape a task notification quotes: an agent's output file written to
    // the system temp directory, outside every project.
    await fsPromises.mkdir(path.join(temporaryDirectory, 'tasks'));
    const outputPath = path.join(temporaryDirectory, 'tasks', 'agent.output');
    await fsPromises.writeFile(outputPath, 'what the agent found', 'utf8');

    const service = createRealFileSystemService(projectRoot);

    const browsed = await service.browseWorkspace(temporaryDirectory);
    assert.deepEqual(browsed.suggestions.map((entry) => entry.name), ['tasks']);

    const opened = await service.readTextFile('project-1', outputPath);
    assert.equal(opened.content, 'what the agent found');

    const streamed = await service.openFile('project-1', outputPath);
    streamed.stream.destroy();

    // Read-only means read-only: nothing may be created or changed there.
    await assert.rejects(
      service.saveTextFile('project-1', outputPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.createWorkspaceFolder(path.join(temporaryDirectory, 'new-folder')),
      (error: unknown) => (error as AppError).code === 'INVALID_WORKSPACE_PATH',
    );
    await assert.rejects(
      service.createEntry({
        projectId: 'project-1',
        parentPath: path.join(temporaryDirectory, 'tasks'),
        type: 'file',
        name: 'planted.txt',
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.renameEntry({ projectId: 'project-1', oldPath: outputPath, newName: 'renamed.output' }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    const uploadedTemporaryPath = path.join(projectRoot, 'upload.tmp');
    await fsPromises.writeFile(uploadedTemporaryPath, 'upload', 'utf8');
    await assert.rejects(
      service.storeUploadedFiles({
        projectId: 'project-1',
        targetPath: path.join(temporaryDirectory, 'tasks'),
        relativePaths: [],
        requestedFileCount: 1,
        files: [{ originalName: 'upload.txt', temporaryPath: uploadedTemporaryPath, size: 6, mimeType: 'text/plain' }],
      }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: outputPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.deepEqual(await fsPromises.readdir(path.join(temporaryDirectory, 'tasks')), ['agent.output']);
    assert.equal(await fsPromises.readFile(outputPath, 'utf8'), 'what the agent found');
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
  }
});

test('reading through a symlink escaping out of allowed roots (including temp and sensitive targets) is refused with 403', async () => {
  const temporaryDirectory = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-tmp-'));
  const projectRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'file-tree-project-'));
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    assert.equal(await resolveReadOnlyRootPath(outsideDirectory), null);
    const outsideFile = path.join(outsideDirectory, 'notes.txt');
    await fsPromises.writeFile(outsideFile, 'outside secret content', 'utf8');
    await fsPromises.symlink(outsideDirectory, path.join(temporaryDirectory, 'link'));
    await fsPromises.symlink(outsideFile, path.join(projectRoot, 'evil-link.txt'));
    if (process.platform !== 'win32') {
      await fsPromises.symlink('/etc/passwd', path.join(projectRoot, 'passwd-link'));
    }

    const service = createRealFileSystemService(projectRoot);
    const linkedFromTmp = path.join(temporaryDirectory, 'link', 'notes.txt');

    for (const candidate of [
      linkedFromTmp,
      path.join(projectRoot, 'evil-link.txt'),
      ...(process.platform !== 'win32' ? [path.join(projectRoot, 'passwd-link')] : []),
    ]) {
      await assert.rejects(
        service.readTextFile('project-1', candidate),
        (error: unknown) => error instanceof AppError && error.code === 'FILE_OUTSIDE_ALLOWED_ROOTS' && error.statusCode === 403,
      );
      await assert.rejects(
        service.openFile('project-1', candidate),
        (error: unknown) => error instanceof AppError && error.code === 'FILE_OUTSIDE_ALLOWED_ROOTS' && error.statusCode === 403,
      );
    }

    await assert.rejects(
      service.saveTextFile('project-1', linkedFromTmp, 'mutated'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT' && (error as AppError).statusCode === 403,
    );
  } finally {
    await fsPromises.rm(temporaryDirectory, { recursive: true, force: true });
    await fsPromises.rm(projectRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('B35 read policy allows workspace/project/asset reads while blocking arbitrary outside paths, traversal, and sensitive files with 403', async () => {
  const workspaceRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-workspace-'));
  const projectRoot = path.join(workspaceRoot, 'project');
  const artifactDir = path.join(workspaceRoot, 'tasks', 'demo-task');
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));
  const fakeDataDir = path.join(workspaceRoot, '.friday');
  const fakeAssetDir = path.join(fakeDataDir, 'assets');
  const prevFridayDataDir = process.env.FRIDAY_DATA_DIR;
  process.env.FRIDAY_DATA_DIR = fakeDataDir;

  try {
    await fsPromises.mkdir(projectRoot, { recursive: true });
    await fsPromises.mkdir(artifactDir, { recursive: true });
    await fsPromises.mkdir(fakeAssetDir, { recursive: true });

    const textPath = path.join(artifactDir, 'artifact.md');
    const pngPath = path.join(fakeAssetDir, 'preview.png');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const dbPath = path.join(fakeDataDir, 'auth.db');
    const nodesPath = path.join(fakeDataDir, 'nodes.json');
    const tokenPath = path.join(fakeDataDir, 'dispatch-token');
    const outsideFile = path.join(outsideDirectory, 'secret.txt');

    await fsPromises.writeFile(textPath, '# Artifact Preview\n', 'utf8');
    await fsPromises.writeFile(pngPath, pngBytes);
    await fsPromises.writeFile(dbPath, 'sqlite-bytes', 'utf8');
    await fsPromises.writeFile(nodesPath, '{"nodes":[]}', 'utf8');
    await fsPromises.writeFile(tokenPath, 'super-secret-token', 'utf8');
    await fsPromises.writeFile(outsideFile, 'outside-secret', 'utf8');

    const service = createRealFileSystemService(projectRoot, workspaceRoot);

    // Allowed workspace artifact and FRIDAY assets directory remain readable.
    const textResult = await service.readTextFile('project-1', textPath);
    assert.equal(textResult.content, '# Artifact Preview\n');
    assert.equal(textResult.path, await fsPromises.realpath(textPath));

    const binaryResult = await service.openFile('project-1', pngPath);
    const chunks: Buffer[] = [];
    for await (const chunk of binaryResult.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    assert.deepEqual(Buffer.concat(chunks), pngBytes);

    // Home-relative (~/) expansion works when target resolves inside an allowed root.
    const relativeToHome = path.relative(os.homedir(), textPath);
    if (!relativeToHome.startsWith('..') && !path.isAbsolute(relativeToHome)) {
      const tildeResult = await service.readTextFile('project-1', `~/${relativeToHome.split(path.sep).join('/')}`);
      assert.equal(tildeResult.content, '# Artifact Preview\n');
    }

    // Missing file inside allowed root returns 404; directory inside allowed root returns 400.
    await assert.rejects(
      service.readTextFile('project-1', path.join(artifactDir, 'does-not-exist.txt')),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    await assert.rejects(
      service.openFile('project-1', path.join(artifactDir, 'does-not-exist.png')),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    await assert.rejects(
      service.readTextFile('project-1', artifactDir),
      (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );
    await assert.rejects(
      service.openFile('project-1', artifactDir),
      (error: unknown) => error instanceof AppError && error.statusCode === 400,
    );

    // Arbitrary outside paths, dotdot traversal, system files, ~/.ssh, and ~/.friday secrets all return 403.
    const forbiddenTargets = [
      outsideFile,
      `${projectRoot}/../../../etc/passwd`,
      '/etc/hosts',
      '/etc/passwd',
      '~/.ssh/id_rsa',
      dbPath,
      nodesPath,
      tokenPath,
    ];
    for (const forbidden of forbiddenTargets) {
      await assert.rejects(
        service.readTextFile('project-1', forbidden),
        (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'FILE_OUTSIDE_ALLOWED_ROOTS',
        `Expected readTextFile 403 for ${forbidden}`,
      );
      await assert.rejects(
        service.openFile('project-1', forbidden),
        (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'FILE_OUTSIDE_ALLOWED_ROOTS',
        `Expected openFile 403 for ${forbidden}`,
      );
    }

    // Mutations remain strictly restricted to the project root.
    await assert.rejects(
      service.saveTextFile('project-1', textPath, 'tampered'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT' && (error as AppError).statusCode === 403,
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: textPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT' && (error as AppError).statusCode === 403,
    );
    await assert.rejects(
      service.renameEntry({ projectId: 'project-1', oldPath: textPath, newName: 'renamed.md' }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT' && (error as AppError).statusCode === 403,
    );
  } finally {
    if (prevFridayDataDir === undefined) {
      delete process.env.FRIDAY_DATA_DIR;
    } else {
      process.env.FRIDAY_DATA_DIR = prevFridayDataDir;
    }
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('a file in another folder of the workspace can be read, but never written to, and symlinks escaping workspace are blocked', async () => {
  const workspaceRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-workspace-'));
  const projectRoot = path.join(workspaceRoot, 'project');
  const siblingDirectory = path.join(workspaceRoot, '.runs', 'run-1');
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-outside-'));

  try {
    await fsPromises.mkdir(projectRoot);
    await fsPromises.mkdir(siblingDirectory, { recursive: true });
    const reportPath = path.join(siblingDirectory, 'report.md');
    await fsPromises.writeFile(reportPath, 'what the run found', 'utf8');
    await fsPromises.writeFile(path.join(outsideDirectory, 'secret.txt'), 'secret', 'utf8');
    await fsPromises.symlink(outsideDirectory, path.join(workspaceRoot, 'escape'));

    const service = createRealFileSystemService(projectRoot, workspaceRoot);

    const opened = await service.readTextFile('project-1', reportPath);
    assert.equal(opened.content, 'what the run found');
    const streamed = await service.openFile('project-1', reportPath);
    streamed.stream.destroy();

    await assert.rejects(
      service.saveTextFile('project-1', reportPath, 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    await assert.rejects(
      service.deleteEntry({ projectId: 'project-1', targetPath: reportPath }),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
    assert.equal(await fsPromises.readFile(reportPath, 'utf8'), 'what the run found');

    // A symlink escaping to an outside directory is rejected with 403 for both reads and writes.
    await assert.rejects(
      service.readTextFile('project-1', path.join(workspaceRoot, 'escape', 'secret.txt')),
      (error: unknown) => (error as AppError).code === 'FILE_OUTSIDE_ALLOWED_ROOTS' && (error as AppError).statusCode === 403,
    );
    await assert.rejects(
      service.saveTextFile('project-1', path.join(workspaceRoot, 'escape', 'secret.txt'), 'overwritten'),
      (error: unknown) => (error as AppError).code === 'PATH_OUTSIDE_PROJECT',
    );
  } finally {
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('browseWorkspace allows read-only browsing of arbitrary absolute and ~/ directories outside workspace while preserving error codes and write guards', async () => {
  const workspaceRoot = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-browse-ws-'));
  const projectRoot = path.join(workspaceRoot, 'project');
  const outsideDirectory = await fsPromises.mkdtemp(path.join(testDirectory, 'file-tree-browse-outside-'));

  try {
    await fsPromises.mkdir(projectRoot);
    await fsPromises.mkdir(path.join(outsideDirectory, 'nested-repo', '.git'), { recursive: true });
    const outsideFile = path.join(outsideDirectory, 'README.md');
    await fsPromises.writeFile(outsideFile, '# Outside Repo\n', 'utf8');

    const service = createRealFileSystemService(projectRoot, workspaceRoot);

    // Direct absolute path outside workspaceRoot succeeds.
    const browsed = await service.browseWorkspace(outsideDirectory, true);
    assert.equal(browsed.path, await fsPromises.realpath(outsideDirectory));
    assert.deepEqual(
      browsed.suggestions.map((entry) => [entry.name, entry.type, Boolean(entry.isGitRepository)]),
      [
        ['nested-repo', 'directory', true],
        ['README.md', 'file', false],
      ],
    );

    // Home-relative (~/) path expansion works when under os.homedir().
    const relativeToHome = path.relative(os.homedir(), outsideDirectory);
    if (!relativeToHome.startsWith('..') && !path.isAbsolute(relativeToHome)) {
      const tildeBrowsed = await service.browseWorkspace(`~/${relativeToHome.split(path.sep).join('/')}`);
      assert.equal(tildeBrowsed.path, await fsPromises.realpath(outsideDirectory));
      assert.deepEqual(tildeBrowsed.suggestions.map((entry) => entry.name), ['nested-repo']);
    }

    // Missing directory -> 404; regular file -> 400.
    await assert.rejects(
      service.browseWorkspace(path.join(outsideDirectory, 'does-not-exist')),
      (error: unknown) => error instanceof AppError && error.statusCode === 404,
    );
    await assert.rejects(
      service.browseWorkspace(outsideFile),
      (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'NOT_A_DIRECTORY',
    );

    // System permission error (EACCES) maps to 403 rather than 404.
    const deniedService = createFileTreeService(createDependencies(createFakeFileSystem({
      realpath: async (candidatePath) => candidatePath,
      access: async () => {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      },
    }), projectRoot));
    await assert.rejects(
      deniedService.browseWorkspace(outsideDirectory),
      (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'EACCES',
    );

    // Folder creation under forbidden system paths (e.g. os.tmpdir()) remains blocked (403)
    // and file writes outside projectRoot remain forbidden (403).
    await assert.rejects(
      service.createWorkspaceFolder(path.join(os.tmpdir(), `blocked-folder-${Date.now()}`)),
      (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'INVALID_WORKSPACE_PATH',
    );
    await assert.rejects(
      service.saveTextFile('project-1', outsideFile, 'mutated'),
      (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'PATH_OUTSIDE_PROJECT',
    );
  } finally {
    await fsPromises.rm(workspaceRoot, { recursive: true, force: true });
    await fsPromises.rm(outsideDirectory, { recursive: true, force: true });
  }
});

test('resolvePathInsideProject handles Windows case-insensitive drive letters, drive roots, and rejects traversal/sibling prefixes', () => {
  // Windows case-insensitive drive & path comparison succeeds.
  assert.equal(
    resolvePathInsideProject('D:\\workbench\\friday', 'd:\\workbench\\friday\\src\\app.ts', 'win32'),
    'd:\\workbench\\friday\\src\\app.ts',
  );
  // Windows drive root (`D:\`) containment works without double-backslash false 403.
  assert.equal(
    resolvePathInsideProject('D:\\', 'd:\\repo\\README.md', 'win32'),
    'd:\\repo\\README.md',
  );
  // Files inside root starting with `..` are allowed.
  assert.equal(
    resolvePathInsideProject('D:\\workbench\\friday', '..notes.md', 'win32'),
    'D:\\workbench\\friday\\..notes.md',
  );

  // Sibling prefix, cross-drive, parent traversal, and equal root are all rejected with 403.
  for (const badTarget of [
    'D:\\workbench\\friday2\\secret.ts',
    'E:\\workbench\\friday\\secret.ts',
    '..\\outside.txt',
    'D:\\workbench\\friday',
  ]) {
    assert.throws(
      () => resolvePathInsideProject('D:\\workbench\\friday', badTarget, 'win32'),
      (error: unknown) => error instanceof AppError && error.statusCode === 403 && error.code === 'PATH_OUTSIDE_PROJECT',
    );
  }

  // POSIX check preserves case sensitivity and blocks sibling prefixes.
  assert.equal(isPathInsideRoot('/Users/dev/friday', '/Users/dev/friday/src/a.ts', { platform: 'darwin' }), true);
  assert.equal(isPathInsideRoot('/Users/dev/friday', '/Users/dev/friday-2/src/a.ts', { platform: 'darwin' }), false);
  assert.equal(isPathInsideRoot('/Users/dev/friday', '/Users/dev/friday', { allowEqual: true, platform: 'darwin' }), true);
});
