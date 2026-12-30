import { randomUUID } from 'node:crypto';
import fs, { promises as fsPromises } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import mime from 'mime-types';
import multer from 'multer';

import { projectsDb } from '@/modules/database/index.js';
import { createFileTreeRouter } from '@/modules/file-tree/file-tree.routes.js';
import { createFileTreeService } from '@/modules/file-tree/file-tree.service.js';
import { createFileTreeWatchSubscription } from '@/modules/file-tree/file-tree-watch.service.js';
import {
  isSensitiveFridayOrSystemPath,
  listAllowedWorkspaceDocRoots,
  resolveWorkbenchLayout,
  type WorkbenchLayout,
} from '@/shared/cli-paths.js';
import type {
  FileTreeFileSystem,
  FileTreeLogger,
  FileTreeProjectGateway,
  FileTreeWorkspaceGateway,
} from '@/shared/types.js';
import { resolveReadOnlyRootPath, validateWorkspacePath } from '@/shared/utils.js';

type FileTreeRuntimeConfig = {
  getWorkbenchLayout?: () => WorkbenchLayout;
  listDynamicAllowedRoots?: () => readonly string[];
};

let fileTreeRuntimeConfig: FileTreeRuntimeConfig = {};

/**
 * Registers runtime workbench layout & dynamic mounted project folder roots from `server/index.ts`
 * so File Tree read/reveal/browse checks stay synchronized with active task folder mounts without
 * restarting the server.
 */
export function configureFileTreeRuntime(config: FileTreeRuntimeConfig): void {
  fileTreeRuntimeConfig = config;
}

function getActiveWorkbenchLayout(): WorkbenchLayout {
  return fileTreeRuntimeConfig.getWorkbenchLayout?.() ?? resolveWorkbenchLayout();
}

function getDynamicAllowedRoots(): readonly string[] {
  return fileTreeRuntimeConfig.listDynamicAllowedRoots?.() ?? [];
}

/** Exposes active mounted project folder roots for sibling read-only modules (e.g. group-chat image archiving). */
export function getFileTreeDynamicAllowedRoots(): readonly string[] {
  return getDynamicAllowedRoots();
}

/** Exposes the active workbench layout configured by the server entrypoint. */
export function getFileTreeWorkbenchLayout(): WorkbenchLayout {
  return getActiveWorkbenchLayout();
}

const MAXIMUM_UPLOAD_SIZE_MEGABYTES = 200;
const MAXIMUM_UPLOAD_SIZE_BYTES = MAXIMUM_UPLOAD_SIZE_MEGABYTES * 1024 * 1024;
const MAXIMUM_UPLOAD_FILE_COUNT = 20;

function readFileSystemConcurrency(): number {
  const configuredConcurrency = Number.parseInt(process.env.FS_CONCURRENCY ?? '', 10);
  return Number.isFinite(configuredConcurrency) && configuredConcurrency > 0
    ? configuredConcurrency
    : 64;
}

/**
 * Production filesystem adapter owned by the File Tree composition root.
 * Application services receive this complete capability explicitly and never
 * import Node's mutable filesystem APIs themselves.
 */
const fileTreeFileSystem: FileTreeFileSystem = {
  access: (candidatePath) => fsPromises.access(candidatePath),
  stat: (candidatePath) => fsPromises.stat(candidatePath),
  lstat: (candidatePath) => fsPromises.lstat(candidatePath),
  // `opendir` streams entries in batches and the handle is closed by the
  // iterator protocol, including when the caller stops early at the entry cap.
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
  copyFile: (sourcePath, destinationPath) => fsPromises.copyFile(sourcePath, destinationPath),
  createReadStream: (filePath) => fs.createReadStream(filePath),
};

/**
 * Database boundary used only by File Tree production composition.
 * The Database module is consumed through its barrel; services and routes see
 * only the narrow project-path lookup contract.
 */
const fileTreeProjects: FileTreeProjectGateway = {
  getProjectPathById: (projectId) => projectsDb.getProjectPathById(projectId),
};

/**
 * Workspace-policy boundary used only by File Tree production composition.
 * Keeping both the configured root and symlink-aware validator together makes
 * the path policy explicit for every service instance.
 */
const fileTreeWorkspace: FileTreeWorkspaceGateway = {
  get rootPath() {
    const layout = getActiveWorkbenchLayout();
    return layout.isLegacyWorkbench ? layout.workbenchRoot : os.homedir();
  },
  validatePath: (candidatePath) => validateWorkspacePath(candidatePath),
  resolveReadOnlyRootPath: (candidatePath) => resolveReadOnlyRootPath(candidatePath),
};

const fileTreeLogger: FileTreeLogger = {
  error: (message, error) => console.error(message, error),
};

const fileTreeServices = createFileTreeService({
  fileSystem: fileTreeFileSystem,
  projects: fileTreeProjects,
  workspace: fileTreeWorkspace,
  getWorkbenchLayout: getActiveWorkbenchLayout,
  listDynamicAllowedRoots: getDynamicAllowedRoots,
  listProjectRoots: () => {
    const layout = getActiveWorkbenchLayout();
    const docRoots = listAllowedWorkspaceDocRoots(layout);
    const dynamicRoots = Array.from(getDynamicAllowedRoots());
    if (!layout.isLegacyWorkbench) {
      return [...docRoots, ...dynamicRoots];
    }
    return [
      ...docRoots,
      ...dynamicRoots,
      ...projectsDb.getProjectPaths().map((row) => row.project_path),
    ];
  },
  resolveMimeType: (filePath) => mime.lookup(filePath) || 'application/octet-stream',
  fileSystemConcurrency: readFileSystemConcurrency(),
  logger: fileTreeLogger,
});

const fileUploadMiddleware = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (_request, _file, callback) => {
      callback(null, `cloudcli-file-upload-${randomUUID()}`);
    },
  }),
  limits: {
    fileSize: MAXIMUM_UPLOAD_SIZE_BYTES,
    files: MAXIMUM_UPLOAD_FILE_COUNT,
  },
}).array('files', MAXIMUM_UPLOAD_FILE_COUNT);

/**
 * File Tree router used by the server entrypoint to mount the authenticated
 * browsing, editing, file-management, and upload API under `/api/file-tree`.
 */
export const fileTreeRoutes = createFileTreeRouter(
  fileTreeServices,
  fileUploadMiddleware,
  {
    maximumFileSizeMegabytes: MAXIMUM_UPLOAD_SIZE_MEGABYTES,
    maximumFileCount: MAXIMUM_UPLOAD_FILE_COUNT,
  },
  fileTreeLogger,
);

/** Used by the authenticated websocket module for native, non-recursive directory notifications. */
export const subscribeFileTreeChanges = (onChange: (paths: string[]) => void) => createFileTreeWatchSubscription({
  validatePath: async (candidatePath) => {
    const trimmed = candidatePath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      return { valid: false, error: 'Invalid path' };
    }
    const expanded = trimmed === '~'
      ? os.homedir()
      : (trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed;
    if (!path.isAbsolute(expanded)) {
      return { valid: false, error: 'Path must be absolute' };
    }
    try {
      const lexicalPath = path.resolve(expanded);
      const resolvedPath = await fsPromises.realpath(lexicalPath);
      const layout = getActiveWorkbenchLayout();
      if (
        isSensitiveFridayOrSystemPath(lexicalPath, { fridayDataDir: layout.fridayDataDir, allowFridayDocs: true, allowAssets: true })
        || isSensitiveFridayOrSystemPath(resolvedPath, { fridayDataDir: layout.fridayDataDir, allowFridayDocs: true, allowAssets: true })
      ) {
        return { valid: false, error: 'Access to sensitive path is forbidden' };
      }
      return { valid: true, resolvedPath };
    } catch {
      return { valid: false, error: 'Path not accessible' };
    }
  },
  isDirectory: async (candidatePath) => {
    try { return (await fsPromises.stat(candidatePath)).isDirectory(); } catch { return false; }
  },
  watchDirectory: (directory, onChange, onError) => {
    const watcher = fs.watch(directory, { persistent: false }, (event, fileName) => onChange(event, fileName?.toString()));
    watcher.on('error', onError);
    return watcher;
  },
}, onChange);
