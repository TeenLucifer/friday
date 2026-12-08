import type { Database } from 'better-sqlite3';

import { getConnection } from '@/modules/database/connection.js';
import type {
  LLMProvider,
  WorkbenchTaskArtifact,
  WorkbenchTaskChecklistItem,
  WorkbenchTaskDbRecord,
  WorkbenchTaskPriority,
  WorkbenchTaskSessionBindingRecord,
  WorkbenchTaskStatus,
} from '@/shared/types.js';

const DEFAULT_NODE_ID = 'local';

type TaskRow = {
  node_id: string;
  id: string;
  title: string;
  parent_id: string | null;
  status: WorkbenchTaskStatus;
  priority: WorkbenchTaskPriority;
  sort_order: number;
  description: string;
  avatar?: string | null;
  avatar_pokemon_id: number | null;
  assignee_agent_id?: string | null;
  task_dir: string;
  created_at: string;
  updated_at: string;
};

type RepoRow = {
  task_id: string;
  repo_name: string;
};

type SessionRow = {
  task_id: string;
  provider: string;
  session_id: string;
  label: string | null;
  created_at: string;
  updated_at: string;
};

type ChecklistRow = {
  id: number;
  task_id: string;
  text: string;
  done: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
};

type ArtifactRow = {
  id: number;
  task_id: string;
  path: string;
  label: string;
  created_at: string;
};

export type CreateWorkbenchTaskDbInput = {
  id: string;
  nodeId?: string;
  title: string;
  parentId?: string | null;
  status?: WorkbenchTaskStatus;
  priority?: WorkbenchTaskPriority;
  sortOrder?: number;
  description?: string;
  avatar?: string | null;
  avatarPokemonId?: number | null;
  assigneeAgentId?: string | null;
  taskDir: string;
  repos?: string[];
  sessions?: WorkbenchTaskSessionBindingRecord[];
  checklistItems?: Array<{ text: string; done?: boolean; sortOrder?: number }>;
  artifacts?: Array<{ path: string; label?: string }>;
  createdAt?: string;
  updatedAt?: string;
};

export type UpdateWorkbenchTaskDbPatch = {
  title?: string;
  parentId?: string | null;
  status?: WorkbenchTaskStatus;
  priority?: WorkbenchTaskPriority;
  sortOrder?: number;
  description?: string;
  avatar?: string | null;
  avatarPokemonId?: number | null;
  assigneeAgentId?: string | null;
  taskDir?: string;
  repos?: string[];
  sessions?: WorkbenchTaskSessionBindingRecord[];
  updatedAt?: string;
};

export type ListWorkbenchTasksDbOptions = {
  nodeId?: string;
  includeArchived?: boolean;
  status?: WorkbenchTaskStatus;
  parentId?: string | null;
  assigneeAgentId?: string;
  query?: string;
};

function normalizeNodeId(nodeId?: string): string {
  return nodeId?.trim() || DEFAULT_NODE_ID;
}

function hydrateTaskRow(
  row: TaskRow,
  repos: string[],
  sessions: WorkbenchTaskSessionBindingRecord[],
  checklistItems: WorkbenchTaskChecklistItem[],
  artifacts: WorkbenchTaskArtifact[],
): WorkbenchTaskDbRecord {
  const done = checklistItems.filter((item) => item.done).length;
  return {
    id: row.id,
    nodeId: row.node_id,
    title: row.title,
    ...(row.parent_id ? { parentId: row.parent_id } : {}),
    status: row.status,
    priority: row.priority,
    sortOrder: row.sort_order,
    description: row.description ?? '',
    avatar: row.avatar ?? null,
    avatarPokemonId: row.avatar_pokemon_id ?? null,
    assigneeAgentId: row.assignee_agent_id ?? null,
    taskDir: row.task_dir,
    repos,
    sessions,
    checklist: { done, total: checklistItems.length },
    checklistItems,
    artifacts,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const tasksAvatarColumnCache = new WeakMap<Database, boolean>();
const SQLITE_IN_CHUNK_SIZE = 500;

/**
 * Creates a SQLite repository for `workbench_tasks`, `workbench_task_repos`,
 * `workbench_task_sessions`, `workbench_task_checklist`, and `workbench_task_artifacts`.
 */
export function createWorkbenchTasksRepository(resolveDb: () => Database = getConnection) {
  const hasAvatarColumn = (db: Database): boolean => {
    const cached = tasksAvatarColumnCache.get(db);
    if (cached === true) return true;
    const cols = db.prepare('PRAGMA table_info(workbench_tasks)').all() as Array<{ name: string }>;
    const exists = cols.some((col) => col.name === 'avatar');
    if (exists) {
      tasksAvatarColumnCache.set(db, true);
    }
    return exists;
  };

  const queryChildTableForTasks = <T>(
    db: Database,
    sqlPrefix: string,
    orderByClause: string,
    nodeId: string,
    taskIds: readonly string[],
  ): T[] => {
    if (taskIds.length === 0) return [];
    if (taskIds.length === 1) {
      return db
        .prepare(`${sqlPrefix} WHERE node_id = ? AND task_id = ? ${orderByClause}`)
        .all(nodeId, taskIds[0]) as T[];
    }
    const results: T[] = [];
    for (let offset = 0; offset < taskIds.length; offset += SQLITE_IN_CHUNK_SIZE) {
      const chunk = taskIds.slice(offset, offset + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = db
        .prepare(`${sqlPrefix} WHERE node_id = ? AND task_id IN (${placeholders}) ${orderByClause}`)
        .all(nodeId, ...chunk) as T[];
      results.push(...rows);
    }
    return results;
  };

  const loadChildrenForNode = (db: Database, nodeId: string, taskFilter?: string | readonly string[]) => {
    const taskIds = typeof taskFilter === 'string'
      ? [taskFilter]
      : Array.isArray(taskFilter)
        ? taskFilter
        : null;

    if (taskIds !== null && taskIds.length === 0) {
      return {
        reposByTask: new Map<string, string[]>(),
        sessionsByTask: new Map<string, WorkbenchTaskSessionBindingRecord[]>(),
        checklistByTask: new Map<string, WorkbenchTaskChecklistItem[]>(),
        artifactsByTask: new Map<string, WorkbenchTaskArtifact[]>(),
      };
    }

    const repoRows = taskIds
      ? queryChildTableForTasks<RepoRow>(
          db,
          'SELECT task_id, repo_name FROM workbench_task_repos',
          'ORDER BY rowid ASC',
          nodeId,
          taskIds,
        )
      : (db.prepare('SELECT task_id, repo_name FROM workbench_task_repos WHERE node_id = ? ORDER BY rowid ASC').all(nodeId) as RepoRow[]);

    const sessionRows = taskIds
      ? queryChildTableForTasks<SessionRow>(
          db,
          'SELECT task_id, provider, session_id, label, created_at, updated_at FROM workbench_task_sessions',
          'ORDER BY created_at ASC, rowid ASC',
          nodeId,
          taskIds,
        )
      : (db.prepare('SELECT task_id, provider, session_id, label, created_at, updated_at FROM workbench_task_sessions WHERE node_id = ? ORDER BY created_at ASC, rowid ASC').all(nodeId) as SessionRow[]);

    const checklistRows = taskIds
      ? queryChildTableForTasks<ChecklistRow>(
          db,
          'SELECT id, task_id, text, done, sort_order, created_at, updated_at FROM workbench_task_checklist',
          'ORDER BY sort_order ASC, id ASC',
          nodeId,
          taskIds,
        )
      : (db.prepare('SELECT id, task_id, text, done, sort_order, created_at, updated_at FROM workbench_task_checklist WHERE node_id = ? ORDER BY sort_order ASC, id ASC').all(nodeId) as ChecklistRow[]);

    const artifactRows = taskIds
      ? queryChildTableForTasks<ArtifactRow>(
          db,
          'SELECT id, task_id, path, label, created_at FROM workbench_task_artifacts',
          'ORDER BY id ASC',
          nodeId,
          taskIds,
        )
      : (db.prepare('SELECT id, task_id, path, label, created_at FROM workbench_task_artifacts WHERE node_id = ? ORDER BY id ASC').all(nodeId) as ArtifactRow[]);

    const reposByTask = new Map<string, string[]>();
    for (const r of repoRows) {
      const list = reposByTask.get(r.task_id) ?? [];
      list.push(r.repo_name);
      reposByTask.set(r.task_id, list);
    }

    const sessionsByTask = new Map<string, WorkbenchTaskSessionBindingRecord[]>();
    for (const s of sessionRows) {
      const list = sessionsByTask.get(s.task_id) ?? [];
      list.push({
        provider: s.provider as LLMProvider,
        id: s.session_id,
        ...(s.label ? { label: s.label } : {}),
      });
      sessionsByTask.set(s.task_id, list);
    }

    const checklistByTask = new Map<string, WorkbenchTaskChecklistItem[]>();
    for (const c of checklistRows) {
      const list = checklistByTask.get(c.task_id) ?? [];
      list.push({
        id: c.id,
        text: c.text,
        done: Boolean(c.done),
        sortOrder: c.sort_order,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      });
      checklistByTask.set(c.task_id, list);
    }

    const artifactsByTask = new Map<string, WorkbenchTaskArtifact[]>();
    for (const a of artifactRows) {
      const list = artifactsByTask.get(a.task_id) ?? [];
      list.push({
        id: a.id,
        path: a.path,
        label: a.label,
        createdAt: a.created_at,
      });
      artifactsByTask.set(a.task_id, list);
    }

    return { reposByTask, sessionsByTask, checklistByTask, artifactsByTask };
  };

  const hasTask = (id: string, nodeId?: string): boolean => {
    const db = resolveDb();
    const row = db
      .prepare('SELECT 1 AS found FROM workbench_tasks WHERE node_id = ? AND id = ? LIMIT 1')
      .get(normalizeNodeId(nodeId), id) as { found: number } | undefined;
    return Boolean(row);
  };

  const getTask = (id: string, nodeId?: string): WorkbenchTaskDbRecord | null => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const row = db
      .prepare('SELECT * FROM workbench_tasks WHERE node_id = ? AND id = ?')
      .get(nId, id) as TaskRow | undefined;
    if (!row) return null;

    const { reposByTask, sessionsByTask, checklistByTask, artifactsByTask } = loadChildrenForNode(db, nId, id);
    return hydrateTaskRow(
      row,
      reposByTask.get(id) ?? [],
      sessionsByTask.get(id) ?? [],
      checklistByTask.get(id) ?? [],
      artifactsByTask.get(id) ?? [],
    );
  };

  const listTasks = (options: ListWorkbenchTasksDbOptions = {}): WorkbenchTaskDbRecord[] => {
    const db = resolveDb();
    const nId = normalizeNodeId(options.nodeId);
    const clauses = ['node_id = ?'];
    const params: unknown[] = [nId];

    if (options.status) {
      clauses.push('status = ?');
      params.push(options.status);
    } else if (!options.includeArchived) {
      clauses.push("status <> 'archived'");
    }

    if (options.parentId !== undefined) {
      if (options.parentId === null || options.parentId === '') {
        clauses.push('(parent_id IS NULL OR parent_id = \'\')');
      } else {
        clauses.push('parent_id = ?');
        params.push(options.parentId);
      }
    }

    if (options.assigneeAgentId?.trim()) {
      clauses.push('assignee_agent_id = ?');
      params.push(options.assigneeAgentId.trim());
    }

    if (options.query?.trim()) {
      const pattern = `%${options.query.trim().toLowerCase()}%`;
      clauses.push('(lower(id) LIKE ? OR lower(title) LIKE ? OR lower(description) LIKE ?)');
      params.push(pattern, pattern, pattern);
    }

    const rows = db
      .prepare(`SELECT * FROM workbench_tasks WHERE ${clauses.join(' AND ')}`)
      .all(...params) as TaskRow[];
    if (rows.length === 0) return [];

    const { reposByTask, sessionsByTask, checklistByTask, artifactsByTask } = loadChildrenForNode(
      db,
      nId,
      rows.map((row) => row.id),
    );
    return rows.map((row) =>
      hydrateTaskRow(
        row,
        reposByTask.get(row.id) ?? [],
        sessionsByTask.get(row.id) ?? [],
        checklistByTask.get(row.id) ?? [],
        artifactsByTask.get(row.id) ?? [],
      ),
    );
  };

  const replaceRepos = (db: Database, nodeId: string, taskId: string, repos: string[]): void => {
    db.prepare('DELETE FROM workbench_task_repos WHERE node_id = ? AND task_id = ?').run(nodeId, taskId);
    const insertRepo = db.prepare(
      'INSERT OR IGNORE INTO workbench_task_repos (node_id, task_id, repo_name) VALUES (?, ?, ?)',
    );
    for (const repo of repos) {
      insertRepo.run(nodeId, taskId, repo);
    }
  };

  const replaceSessions = (
    db: Database,
    nodeId: string,
    taskId: string,
    sessions: WorkbenchTaskSessionBindingRecord[],
    timestamp: string,
  ): void => {
    db.prepare('DELETE FROM workbench_task_sessions WHERE node_id = ? AND task_id = ?').run(nodeId, taskId);
    const insertSession = db.prepare(`
      INSERT OR REPLACE INTO workbench_task_sessions (
        node_id, task_id, provider, session_id, label, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    for (const session of sessions) {
      insertSession.run(
        nodeId,
        taskId,
        session.provider,
        session.id,
        session.label?.trim() || null,
        timestamp,
        timestamp,
      );
    }
  };

  const createTask = (input: CreateWorkbenchTaskDbInput): WorkbenchTaskDbRecord => {
    const db = resolveDb();
    const nId = normalizeNodeId(input.nodeId);
    const nowIso = new Date().toISOString();
    const createdAt = input.createdAt?.trim() || nowIso;
    const updatedAt = input.updatedAt?.trim() || createdAt;

    const runTx = db.transaction(() => {
      if (hasAvatarColumn(db)) {
        db.prepare(`
          INSERT INTO workbench_tasks (
            node_id, id, title, parent_id, status, priority, sort_order,
            description, avatar, avatar_pokemon_id, assignee_agent_id, task_dir, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          nId,
          input.id,
          input.title,
          input.parentId?.trim() || null,
          input.status ?? 'in_progress',
          input.priority ?? 'medium',
          input.sortOrder ?? 0,
          input.description ?? '',
          input.avatar ?? null,
          input.avatarPokemonId ?? null,
          input.assigneeAgentId?.trim() || null,
          input.taskDir,
          createdAt,
          updatedAt,
        );
      } else {
        db.prepare(`
          INSERT INTO workbench_tasks (
            node_id, id, title, parent_id, status, priority, sort_order,
            description, avatar_pokemon_id, assignee_agent_id, task_dir, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          nId,
          input.id,
          input.title,
          input.parentId?.trim() || null,
          input.status ?? 'in_progress',
          input.priority ?? 'medium',
          input.sortOrder ?? 0,
          input.description ?? '',
          input.avatarPokemonId ?? null,
          input.assigneeAgentId?.trim() || null,
          input.taskDir,
          createdAt,
          updatedAt,
        );
      }

      if (input.repos && input.repos.length > 0) {
        replaceRepos(db, nId, input.id, input.repos);
      }
      if (input.sessions && input.sessions.length > 0) {
        replaceSessions(db, nId, input.id, input.sessions, createdAt);
      }
      if (input.checklistItems && input.checklistItems.length > 0) {
        const insertItem = db.prepare(`
          INSERT INTO workbench_task_checklist (
            node_id, task_id, text, done, sort_order, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `);
        input.checklistItems.forEach((item, index) => {
          const text = item.text.trim();
          if (!text) return;
          insertItem.run(nId, input.id, text, item.done ? 1 : 0, item.sortOrder ?? index, createdAt, updatedAt);
        });
      }
      if (input.artifacts && input.artifacts.length > 0) {
        const insertArtifact = db.prepare(`
          INSERT INTO workbench_task_artifacts (node_id, task_id, path, label, created_at)
          VALUES (?, ?, ?, ?, ?)
        `);
        for (const artifact of input.artifacts) {
          const artifactPath = artifact.path.trim();
          if (!artifactPath) continue;
          insertArtifact.run(nId, input.id, artifactPath, artifact.label?.trim() ?? '', createdAt);
        }
      }
    });

    runTx();
    const created = getTask(input.id, nId);
    if (!created) {
      throw new Error(`Failed to reload newly created task "${input.id}"`);
    }
    return created;
  };

  const updateTask = (
    id: string,
    patch: UpdateWorkbenchTaskDbPatch,
    nodeId?: string,
  ): WorkbenchTaskDbRecord | null => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const existing = db
      .prepare('SELECT * FROM workbench_tasks WHERE node_id = ? AND id = ?')
      .get(nId, id) as TaskRow | undefined;
    if (!existing) return null;

    const updatedAt = patch.updatedAt?.trim() || new Date().toISOString();
    const runTx = db.transaction(() => {
      if (hasAvatarColumn(db)) {
        db.prepare(`
          UPDATE workbench_tasks
          SET title = ?,
              parent_id = ?,
              status = ?,
              priority = ?,
              sort_order = ?,
              description = ?,
              avatar = ?,
              avatar_pokemon_id = ?,
              assignee_agent_id = ?,
              task_dir = ?,
              updated_at = ?
          WHERE node_id = ? AND id = ?
        `).run(
          patch.title !== undefined ? patch.title : existing.title,
          patch.parentId !== undefined ? (patch.parentId?.trim() || null) : existing.parent_id,
          patch.status !== undefined ? patch.status : existing.status,
          patch.priority !== undefined ? patch.priority : existing.priority,
          patch.sortOrder !== undefined ? patch.sortOrder : existing.sort_order,
          patch.description !== undefined ? patch.description : existing.description,
          patch.avatar !== undefined ? (patch.avatar ?? null) : (existing.avatar ?? null),
          patch.avatarPokemonId !== undefined ? patch.avatarPokemonId : existing.avatar_pokemon_id,
          patch.assigneeAgentId !== undefined
            ? (patch.assigneeAgentId?.trim() || null)
            : (existing.assignee_agent_id ?? null),
          patch.taskDir !== undefined ? patch.taskDir : existing.task_dir,
          updatedAt,
          nId,
          id,
        );
      } else {
        db.prepare(`
          UPDATE workbench_tasks
          SET title = ?,
              parent_id = ?,
              status = ?,
              priority = ?,
              sort_order = ?,
              description = ?,
              avatar_pokemon_id = ?,
              assignee_agent_id = ?,
              task_dir = ?,
              updated_at = ?
          WHERE node_id = ? AND id = ?
        `).run(
          patch.title !== undefined ? patch.title : existing.title,
          patch.parentId !== undefined ? (patch.parentId?.trim() || null) : existing.parent_id,
          patch.status !== undefined ? patch.status : existing.status,
          patch.priority !== undefined ? patch.priority : existing.priority,
          patch.sortOrder !== undefined ? patch.sortOrder : existing.sort_order,
          patch.description !== undefined ? patch.description : existing.description,
          patch.avatarPokemonId !== undefined ? patch.avatarPokemonId : existing.avatar_pokemon_id,
          patch.assigneeAgentId !== undefined
            ? (patch.assigneeAgentId?.trim() || null)
            : (existing.assignee_agent_id ?? null),
          patch.taskDir !== undefined ? patch.taskDir : existing.task_dir,
          updatedAt,
          nId,
          id,
        );
      }

      if (patch.repos !== undefined) {
        replaceRepos(db, nId, id, patch.repos);
      }
      if (patch.sessions !== undefined) {
        replaceSessions(db, nId, id, patch.sessions, updatedAt);
      }
    });

    runTx();
    return getTask(id, nId);
  };

  const touchTask = (db: Database, nodeId: string, taskId: string, timestamp: string): void => {
    db.prepare('UPDATE workbench_tasks SET updated_at = ? WHERE node_id = ? AND id = ?').run(timestamp, nodeId, taskId);
  };

  const addChecklistItem = (
    taskId: string,
    input: { text: string; done?: boolean; sortOrder?: number },
    nodeId?: string,
  ): WorkbenchTaskChecklistItem | null => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    if (!hasTask(taskId, nId)) return null;

    const nowIso = new Date().toISOString();
    const maxOrderRow = db
      .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM workbench_task_checklist WHERE node_id = ? AND task_id = ?')
      .get(nId, taskId) as { max_order: number };
    const sortOrder = input.sortOrder ?? (maxOrderRow.max_order + 1);

    const info = db.prepare(`
      INSERT INTO workbench_task_checklist (node_id, task_id, text, done, sort_order, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(nId, taskId, input.text.trim(), input.done ? 1 : 0, sortOrder, nowIso, nowIso);
    touchTask(db, nId, taskId, nowIso);

    const row = db
      .prepare('SELECT id, task_id, text, done, sort_order, created_at, updated_at FROM workbench_task_checklist WHERE id = ?')
      .get(Number(info.lastInsertRowid)) as ChecklistRow;
    return {
      id: row.id,
      text: row.text,
      done: Boolean(row.done),
      sortOrder: row.sort_order,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  const updateChecklistItem = (
    taskId: string,
    itemId: number,
    patch: { text?: string; done?: boolean; sortOrder?: number },
    nodeId?: string,
  ): WorkbenchTaskChecklistItem | null => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const existing = db
      .prepare('SELECT id, task_id, text, done, sort_order, created_at, updated_at FROM workbench_task_checklist WHERE id = ? AND node_id = ? AND task_id = ?')
      .get(itemId, nId, taskId) as ChecklistRow | undefined;
    if (!existing) return null;

    const nowIso = new Date().toISOString();
    const nextText = patch.text !== undefined ? patch.text.trim() : existing.text;
    const nextDone = patch.done !== undefined ? (patch.done ? 1 : 0) : existing.done;
    const nextOrder = patch.sortOrder !== undefined ? patch.sortOrder : existing.sort_order;

    db.prepare(`
      UPDATE workbench_task_checklist
      SET text = ?, done = ?, sort_order = ?, updated_at = ?
      WHERE id = ? AND node_id = ? AND task_id = ?
    `).run(nextText, nextDone, nextOrder, nowIso, itemId, nId, taskId);
    touchTask(db, nId, taskId, nowIso);

    return {
      id: existing.id,
      text: nextText,
      done: Boolean(nextDone),
      sortOrder: nextOrder,
      createdAt: existing.created_at,
      updatedAt: nowIso,
    };
  };

  const deleteChecklistItem = (taskId: string, itemId: number, nodeId?: string): boolean => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const info = db
      .prepare('DELETE FROM workbench_task_checklist WHERE id = ? AND node_id = ? AND task_id = ?')
      .run(itemId, nId, taskId);
    if (info.changes > 0) {
      touchTask(db, nId, taskId, new Date().toISOString());
      return true;
    }
    return false;
  };

  const addArtifact = (
    taskId: string,
    input: { path: string; label?: string },
    nodeId?: string,
  ): WorkbenchTaskArtifact | null => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    if (!hasTask(taskId, nId)) return null;

    const cleanPath = input.path.trim();
    const cleanLabel = input.label?.trim() ?? '';
    const nowIso = new Date().toISOString();

    // Idempotent deduplication by exact path within the same task.
    const existing = db
      .prepare('SELECT id, task_id, path, label, created_at FROM workbench_task_artifacts WHERE node_id = ? AND task_id = ? AND path = ? LIMIT 1')
      .get(nId, taskId, cleanPath) as ArtifactRow | undefined;
    if (existing) {
      if (cleanLabel && cleanLabel !== existing.label) {
        db.prepare('UPDATE workbench_task_artifacts SET label = ? WHERE id = ?').run(cleanLabel, existing.id);
        touchTask(db, nId, taskId, nowIso);
        return { id: existing.id, path: existing.path, label: cleanLabel, createdAt: existing.created_at };
      }
      return { id: existing.id, path: existing.path, label: existing.label, createdAt: existing.created_at };
    }

    const info = db.prepare(`
      INSERT INTO workbench_task_artifacts (node_id, task_id, path, label, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(nId, taskId, cleanPath, cleanLabel, nowIso);
    touchTask(db, nId, taskId, nowIso);

    return {
      id: Number(info.lastInsertRowid),
      path: cleanPath,
      label: cleanLabel,
      createdAt: nowIso,
    };
  };

  const deleteArtifact = (taskId: string, artifactId: number, nodeId?: string): boolean => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const info = db
      .prepare('DELETE FROM workbench_task_artifacts WHERE id = ? AND node_id = ? AND task_id = ?')
      .run(artifactId, nId, taskId);
    if (info.changes > 0) {
      touchTask(db, nId, taskId, new Date().toISOString());
      return true;
    }
    return false;
  };

  const deleteTask = (id: string, nodeId?: string): boolean => {
    const db = resolveDb();
    const nId = normalizeNodeId(nodeId);
    const runTx = db.transaction(() => {
      // Promote direct subtasks to top-level so they aren't left pointing at a deleted parent.
      db.prepare('UPDATE workbench_tasks SET parent_id = NULL WHERE node_id = ? AND parent_id = ?').run(nId, id);
      const info = db.prepare('DELETE FROM workbench_tasks WHERE node_id = ? AND id = ?').run(nId, id);
      return info.changes > 0;
    });
    return runTx();
  };

  const hasChildTasks = (taskId: string, nodeId?: string): boolean => {
    const db = resolveDb();
    const row = db
      .prepare('SELECT 1 AS found FROM workbench_tasks WHERE node_id = ? AND parent_id = ? AND id <> ? LIMIT 1')
      .get(normalizeNodeId(nodeId), taskId, taskId) as { found: number } | undefined;
    return Boolean(row);
  };

  return {
    hasTask,
    getTask,
    listTasks,
    createTask,
    updateTask,
    addChecklistItem,
    updateChecklistItem,
    deleteChecklistItem,
    addArtifact,
    deleteArtifact,
    deleteTask,
    hasChildTasks,
  };
}

export type WorkbenchTasksRepository = ReturnType<typeof createWorkbenchTasksRepository>;

/** Default SQLite-backed workbench tasks repository bound to the active server database connection. */
export const workbenchTasksDb = createWorkbenchTasksRepository();
