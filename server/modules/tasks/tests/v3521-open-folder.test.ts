import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import {
  createWorkbenchAgentsRepository,
  createWorkbenchTasksRepository,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createTasksRouter } from '@/modules/tasks/tasks.routes.js';
import { createTasksService } from '@/modules/tasks/tasks.service.js';
import { AppError } from '@/shared/utils.js';

function createMemoryTasksRepo() {
  const db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
  db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
  return {
    db,
    repository: createWorkbenchTasksRepository(() => db),
    agentsRepository: createWorkbenchAgentsRepository(() => db),
  };
}

async function startTasksHttpApp(service: ReturnType<typeof createTasksService>) {
  const app = express();
  app.use(express.json());
  app.use('/api/tasks', createTasksRouter(service));
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

test('v3.5.21 fresh ~/.friday layout + POST /api/tasks/open-folder + PATCH repos + strict security rejections', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-v3521-open-folder-'));
  const homeDir = path.join(tmpRoot, 'home');
  const fridayDataDir = path.join(homeDir, '.friday');
  const codeDir = path.join(homeDir, 'Code');
  const shopDir = path.join(codeDir, 'shop');
  const apiDir = path.join(codeDir, 'api-core');
  const sampleFile = path.join(codeDir, 'not-a-dir.txt');
  const shopSymlink = path.join(codeDir, 'shop-link');
  const evilLinkToFriday = path.join(codeDir, 'evil-friday-link');
  const evilLinkToSsh = path.join(codeDir, 'evil-ssh-link');
  const evilLinkToHome = path.join(codeDir, 'evil-home-link');

  await fs.mkdir(path.join(fridayDataDir, 'quota-accounts'), { recursive: true });
  await fs.mkdir(path.join(fridayDataDir, 'backups'), { recursive: true });
  await fs.mkdir(path.join(fridayDataDir, 'logs'), { recursive: true });
  await fs.mkdir(path.join(homeDir, '.ssh'), { recursive: true });
  await fs.mkdir(path.join(homeDir, '.cloudcli'), { recursive: true });
  await fs.mkdir(shopDir, { recursive: true });
  await fs.mkdir(apiDir, { recursive: true });
  await fs.writeFile(path.join(shopDir, 'index.ts'), 'export const shop = true;\n', 'utf8');
  await fs.writeFile(path.join(apiDir, 'main.ts'), 'export const api = true;\n', 'utf8');
  await fs.writeFile(sampleFile, 'hello', 'utf8');
  await fs.symlink(shopDir, shopSymlink, 'dir');
  await fs.symlink(fridayDataDir, evilLinkToFriday, 'dir');
  await fs.symlink(path.join(homeDir, '.ssh'), evilLinkToSsh, 'dir');
  await fs.symlink(homeDir, evilLinkToHome, 'dir');

  const registeredProjects = new Map<string, string>();
  const ensureProject = (rootPath: string) => {
    const resolved = path.resolve(rootPath);
    let existing = registeredProjects.get(resolved);
    if (!existing) {
      existing = `proj-${registeredProjects.size + 1}`;
      registeredProjects.set(resolved, existing);
    }
    return existing;
  };

  const { db, repository, agentsRepository } = createMemoryTasksRepo();
  const service = createTasksService({
    workbenchRoot: fridayDataDir,
    isLegacyWorkbench: false,
    homeDir,
    fridayDataDir,
    repository,
    agentsRepository,
    broadcast: () => undefined,
    ensureWorkbenchProject: ensureProject,
    resolveRepoProjectId: (p) => registeredProjects.get(path.resolve(p)) ?? null,
  });

  const { baseUrl, close } = await startTasksHttpApp(service);
  try {
    // 1. Fresh ~/.friday layout metadata on GET /api/tasks
    const initialRes = await fetch(`${baseUrl}/api/tasks`);
    assert.equal(initialRes.status, 200);
    const initialJson = (await initialRes.json()) as Record<string, unknown>;
    assert.equal(initialJson.isLegacyWorkbench, false);
    assert.equal(initialJson.tasksRoot, path.join(fridayDataDir, 'tasks'));
    assert.equal(initialJson.agentsRoot, path.join(fridayDataDir, 'agents'));
    assert.deepEqual(initialJson.availableRepos, [], 'Fresh ~/.friday mode must NEVER scan ~/.friday subdirs as availableRepos');
    assert.deepEqual(initialJson.mountedFolders, []);
    // workbenchProjectId MUST register tasksRoot, NEVER ~/.friday root!
    assert.ok(!registeredProjects.has(path.resolve(fridayDataDir)));
    assert.ok(registeredProjects.has(path.resolve(fridayDataDir, 'tasks')));

    // 2. Open arbitrary folder -> 201 created, zero pollution in target folder
    const beforeShopEntries = await fs.readdir(shopDir);
    const openRes = await fetch(`${baseUrl}/api/tasks/open-folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folderPath: '~/Code/shop' }),
    });
    assert.equal(openRes.status, 201);
    const openJson = (await openRes.json()) as {
      ok: boolean;
      created: boolean;
      task: {
        id: string;
        title: string;
        repos: string[];
        taskDir: string;
        folders?: Array<{ path: string; name: string; exists: boolean; projectId: string; isLegacyRepo: boolean }>;
      };
    };
    assert.equal(openJson.ok, true);
    assert.equal(openJson.created, true);
    assert.equal(openJson.task.title, 'shop');
    const canonicalShop = await fs.realpath(shopDir);
    assert.deepEqual(openJson.task.repos, [canonicalShop]);
    assert.equal(openJson.task.folders?.length, 1);
    assert.deepEqual(openJson.task.folders?.[0], {
      path: canonicalShop,
      name: 'shop',
      exists: true,
      projectId: registeredProjects.get(canonicalShop),
      isLegacyRepo: false,
    });
    // Zero files written into target repo!
    assert.deepEqual(await fs.readdir(shopDir), beforeShopEntries);
    // Project metadata lives strictly under ~/.friday/tasks/<id>
    assert.ok(openJson.task.taskDir.startsWith(path.join(fridayDataDir, 'tasks') + path.sep));
    assert.ok(service.listMountedFolderPaths().includes(canonicalShop));

    // 3. Re-opening the same folder via symlink deduplicates by realpath -> 200 existing project
    const dupRes = await fetch(`${baseUrl}/api/tasks/open-folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folderPath: shopSymlink }),
    });
    assert.equal(dupRes.status, 200);
    const dupJson = (await dupRes.json()) as { ok: boolean; created: boolean; task: { id: string } };
    assert.equal(dupJson.ok, true);
    assert.equal(dupJson.created, false);
    assert.equal(dupJson.task.id, openJson.task.id);

    // 4. GET /api/tasks exposes mountedFolders summary
    const listAfterOpen = await (await fetch(`${baseUrl}/api/tasks`)).json() as {
      mountedFolders: Array<{ path: string; name: string; exists: boolean; projectId: string; taskId: string; taskTitle: string }>;
    };
    assert.equal(listAfterOpen.mountedFolders.length, 1);
    assert.equal(listAfterOpen.mountedFolders[0].path, canonicalShop);
    assert.equal(listAfterOpen.mountedFolders[0].taskId, openJson.task.id);

    // 5. PATCH /api/tasks/:id appends a second folder and removes the first without touching disk
    const canonicalApi = await fs.realpath(apiDir);
    const appendRes = await fetch(`${baseUrl}/api/tasks/${openJson.task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repos: [canonicalShop, apiDir] }),
    });
    assert.equal(appendRes.status, 200);
    const appendJson = (await appendRes.json()) as { task: { repos: string[]; folders?: unknown[] } };
    assert.deepEqual(appendJson.task.repos, [canonicalShop, canonicalApi]);
    assert.equal(appendJson.task.folders?.length, 2);
    assert.ok(service.listMountedFolderPaths().includes(canonicalApi));

    // Remove shopDir -> unmounts from dynamic allowlist, NEVER deletes shopDir on disk!
    const removeRes = await fetch(`${baseUrl}/api/tasks/${openJson.task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repos: [canonicalApi] }),
    });
    assert.equal(removeRes.status, 200);
    assert.ok(!service.listMountedFolderPaths().includes(canonicalShop));
    assert.ok(service.listMountedFolderPaths().includes(canonicalApi));
    assert.equal(await fs.readFile(path.join(shopDir, 'index.ts'), 'utf8'), 'export const shop = true;\n');

    // 6. Strict error status codes (400 / 404 / 403)
    const emptyRes = await fetch(`${baseUrl}/api/tasks/open-folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folderPath: '   ' }),
    });
    assert.equal(emptyRes.status, 400);

    const relRes = await fetch(`${baseUrl}/api/tasks/open-folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folderPath: 'relative/path' }),
    });
    assert.equal(relRes.status, 400);

    const missingRes = await fetch(`${baseUrl}/api/tasks/open-folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folderPath: path.join(codeDir, 'does-not-exist') }),
    });
    assert.equal(missingRes.status, 404);
    assert.equal(((await missingRes.json()) as { code?: string }).code, 'DIRECTORY_NOT_ACCESSIBLE');

    const fileRes = await fetch(`${baseUrl}/api/tasks/open-folder`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ folderPath: sampleFile }),
    });
    assert.equal(fileRes.status, 400);
    assert.equal(((await fileRes.json()) as { code?: string }).code, 'NOT_A_DIRECTORY');

    const forbiddenTargets = [
      '/',
      'C:\\',
      homeDir,
      '~',
      '/etc',
      path.join(homeDir, '.ssh'),
      fridayDataDir,
      path.join(fridayDataDir, 'quota-accounts'),
      path.join(fridayDataDir, 'backups'),
      path.join(homeDir, '.cloudcli'),
      evilLinkToFriday,
      evilLinkToSsh,
      evilLinkToHome,
      path.join(codeDir, '..', '.friday'),
    ];
    for (const forbidden of forbiddenTargets) {
      const res = await fetch(`${baseUrl}/api/tasks/open-folder`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ folderPath: forbidden }),
      });
      assert.equal(
        res.status,
        403,
        `POST /api/tasks/open-folder MUST reject "${forbidden}" with 403, got ${res.status}`,
      );
      const patchRes = await fetch(`${baseUrl}/api/tasks/${openJson.task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repos: [forbidden] }),
      });
      assert.equal(
        patchRes.status,
        403,
        `PATCH /api/tasks/:id MUST reject "${forbidden}" with 403, got ${patchRes.status}`,
      );
    }
  } finally {
    await close();
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
