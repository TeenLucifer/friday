import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { load as loadYaml } from 'js-yaml';

import type {
  ReplicatedSubtaskRecord,
  ReplicatedTaskMemberRecord,
  ReplicatedTaskRecord,
  SyncOpRecord,
} from '@shared/sync-contract.js';
import {
  projectsDb,
  sessionsDb,
  workbenchAgentsDb,
  workbenchTasksDb,
  type WorkbenchAgentsRepository,
  type WorkbenchTasksRepository,
} from '@/modules/database/index.js';
import { getLocalMachineName, type NodesService } from '@/modules/nodes/index.js';
import { SUPPORTED_AGENT_PROVIDERS } from '@/modules/providers/index.js';
import type { SyncService } from '@/modules/sync/index.js';
import {
  syncNativeSessionTitle,
  type NativeSessionTitleSyncResult,
  type SyncNativeSessionTitleInput,
  type SyncNativeSessionTitleOptions,
} from '@/modules/tasks/native-session-title.service.js';
import {
  broadcastToConnectedClients,
  listAllManagedPtySnapshots,
  type ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import {
  isFilesystemOrBroadRoot,
  isForbiddenMountFolderPath,
} from '@/shared/cli-paths.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import { expandHomePath, hasParentTraversalSegment } from '@/shared/fs-utils.js';
import { calcAgentProgression } from '@/shared/index.js';
import type {
  AgentRecord,
  GroupChannelSummary,
  GroupMemberPtyState,
  LLMProvider,
  ProjectMemberRecord,
  ProjectMemberRole,
  TaskCloseMode,
  WorkbenchTaskArtifact,
  WorkbenchTaskChecklistItem,
  WorkbenchTaskDbRecord,
  WorkbenchTaskPriority,
  WorkbenchTaskStatus,
} from '@/shared/types.js';
import { AppError, hashFnv1a32 } from '@/shared/utils.js';

export type TaskStatus = WorkbenchTaskStatus;
export type TaskPriority = WorkbenchTaskPriority;
export type TaskChecklistItem = WorkbenchTaskChecklistItem;
export type TaskArtifact = WorkbenchTaskArtifact;

export type TaskSessionBinding = {
  provider: LLMProvider;
  id: string;
  label?: string;
};

export type TaskFileItem = {
  name: string;
  path: string;
  relativePath: string;
};

export type TaskMemberBindingInput = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: ProjectMemberRole;
};

export type CloseTaskResult = {
  task: WorkbenchTaskRecord;
  mode: TaskCloseMode;
  unboundMembers: ProjectMemberRecord[];
  notifyMembers: ProjectMemberRecord[];
};

export type ProjectGroupChannelMemberInput = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: string;
  taskId?: string | null;
  sessionId?: string | null;
  name?: string | null;
  isCoordinator?: boolean;
  avatarPokemonId?: number | null;
};

export type EnsureProjectGroupChannelFn = (input: {
  projectId: string;
  projectNodeId?: string;
  projectTitle: string;
  avatar?: string | null;
  projectStatus?: TaskStatus | null;
  members: ProjectGroupChannelMemberInput[];
  systemNotice?: string | null;
  announceOnCreate?: boolean;
}) => { channel: GroupChannelSummary; created: boolean } | Promise<{ channel: GroupChannelSummary; created: boolean }>;

export type SyncProjectGroupChannelFn = (input: {
  projectId: string;
  projectNodeId?: string;
  projectTitle: string;
  avatar?: string | null;
  projectStatus?: TaskStatus | null;
  members: ProjectGroupChannelMemberInput[];
  onlyIfExists?: boolean;
  systemNotice?: string | null;
  announceOnCreate?: boolean;
}) => { channel: GroupChannelSummary | null; created: boolean } | Promise<{ channel: GroupChannelSummary | null; created: boolean }>;

export type OnProjectMemberNewlyBoundPayload = {
  projectId: string;
  projectTitle: string;
  projectDir: string;
  repos: string[];
  projectChannelId: string;
  agentId: string;
  agentNodeId: string;
  memberRole: string;
};

export type OnProjectMemberNewlyBoundFn = (
  input: OnProjectMemberNewlyBoundPayload,
) => void | Promise<void>;

/** Captures the exact employee session for delivery after membership is gone. */
export type OnProjectMemberUnboundPayload = Omit<OnProjectMemberNewlyBoundPayload, 'projectChannelId'> & {
  projectNodeId: string;
  projectChannelId: string | null;
  agentName: string;
  provider: string;
  sessionId: string;
};

/** Registered by server startup to enqueue one private offboarding prompt after a successful removal. */
export type OnProjectMemberUnboundFn = (input: OnProjectMemberUnboundPayload) => void | Promise<void>;

export type BackfillActiveProjectGroupChatsResult = {
  checkedProjects: number;
  createdChannels: string[];
  syncedChannels: string[];
};

export type TaskFolderRecord = {
  /** Canonical local absolute path (or legacy resolved path under workbenchRoot). */
  path: string;
  /** Display basename (e.g. "shop", "friday"). */
  name: string;
  /** Whether directory currently exists on disk on the owning node. */
  exists: boolean;
  /** Stable file-tree projectId encoding for this folder root. */
  projectId: string;
  /** True when resolved from a legacy relative repo name under workbenchRoot. */
  isLegacyRepo: boolean;
};

export type MountedFolderSummary = {
  path: string;
  name: string;
  exists: boolean;
  projectId: string;
  taskId: string;
  taskTitle: string;
};

export type TasksListPayload = {
  workbenchRoot: string;
  workbenchProjectId: string | null;
  isLegacyWorkbench?: boolean;
  tasksRoot: string;
  agentsRoot?: string;
  mountedFolders?: MountedFolderSummary[];
  tasks: WorkbenchTaskRecord[];
  availableRepos: WorkbenchRepoInfo[];
};

export type OpenFolderTaskInput = {
  folderPath: string;
  title?: string;
};

export type OpenFolderTaskResult = {
  ok: true;
  created: boolean;
  task: WorkbenchTaskRecord;
};

export type WorkbenchTaskRecord = {
  id: string;
  nodeId?: string;
  title: string;
  parentId?: string;
  status: TaskStatus;
  priority: TaskPriority;
  sortOrder?: number;
  description?: string;
  avatar?: string | null;
  avatarPokemonId?: number | null;
  assigneeAgentId?: string | null;
  assigneeNodeId?: string | null;
  repos: string[];
  folders?: TaskFolderRecord[];
  sessions: TaskSessionBinding[];
  members?: ProjectMemberRecord[];
  createdAt: string;
  updatedAt: string;
  checklist: { done: number; total: number };
  checklistItems?: TaskChecklistItem[];
  artifacts?: TaskArtifact[];
  taskDir: string;
  readmePath: string;
  files: TaskFileItem[];
};

export type CreateTaskInput = {
  id?: string;
  title: string;
  parentId?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  sortOrder?: number;
  description?: string;
  avatar?: string | null;
  avatarPokemonId?: number | null;
  assigneeAgentId?: string | null;
  assigneeNodeId?: string | null;
  repos?: string[];
  members?: TaskMemberBindingInput[];
  checklist?: Array<{ text: string; done?: boolean }>;
  goal?: string;
};

export type UpdateTaskInput = {
  title?: string;
  parentId?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  sortOrder?: number;
  description?: string;
  avatar?: string | null;
  avatarPokemonId?: number | null;
  assigneeAgentId?: string | null;
  assigneeNodeId?: string | null;
  repos?: string[];
};

export type ListTasksQueryOptions = {
  scope?: 'local' | 'all';
  nodeId?: string;
  includeArchived?: boolean;
  status?: TaskStatus;
  parentId?: string | null;
  assigneeAgentId?: string;
  assigneeNodeId?: string;
  query?: string;
};

export type RenameTaskSessionResult = {
  task: WorkbenchTaskRecord;
  nativeSync: NativeSessionTitleSyncResult;
};

export type WorkbenchRepoInfo = {
  name: string;
  path: string;
  projectId: string | null;
};

export type LegacyTasksMigrationResult = {
  importedTaskIds: string[];
  skippedTaskIds: string[];
  backfilledAgentsTaskIds: string[];
  migratedAgentsTaskIds: string[];
};

const VALID_STATUSES = new Set<TaskStatus>(['todo', 'in_progress', 'in_review', 'done', 'archived']);
const LEGACY_IN_PROGRESS_STATUSES = new Set(['backlog', 'waiting']);
const VALID_PRIORITIES = new Set<TaskPriority>(['low', 'medium', 'high']);
const VALID_PROVIDERS = new Set<LLMProvider>([...SUPPORTED_AGENT_PROVIDERS, 'cursor']);
const TASK_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const VALID_PROJECT_EMBLEM_AVATARS = new Set([
  // Gen 1 — Kanto (8)
  'badge:boulder',
  'badge:cascade',
  'badge:thunder',
  'badge:rainbow',
  'badge:soul',
  'badge:marsh',
  'badge:volcano',
  'badge:earth',
  // Gen 2 — Johto (8)
  'badge:zephyr',
  'badge:hive',
  'badge:plain',
  'badge:fog',
  'badge:storm',
  'badge:mineral',
  'badge:glacier',
  'badge:rising',
  // Gen 3 — Hoenn (8)
  'badge:stone',
  'badge:knuckle',
  'badge:dynamo',
  'badge:heat',
  'badge:balance',
  'badge:feather',
  'badge:mind',
  'badge:rain',
  // Gen 4 — Sinnoh (8)
  'badge:coal',
  'badge:forest',
  'badge:cobble',
  'badge:fen',
  'badge:relic',
  'badge:mine',
  'badge:icicle',
  'badge:beacon',
  // Gen 5 — Unova (10, including Black 2 / White 2)
  'badge:trio',
  'badge:basic',
  'badge:insect',
  'badge:bolt',
  'badge:quake',
  'badge:jet',
  'badge:freeze',
  'badge:legend',
  'badge:toxic',
  'badge:wave',
  // Gen 6 — Kalos (8)
  'badge:bug',
  'badge:cliff',
  'badge:rumble',
  'badge:plant',
  'badge:voltage',
  'badge:fairy',
  'badge:psychic',
  'badge:iceberg',
  // Gen 7 — Alola Grand Trial Z-Crystals (4)
  'badge:alola-melemele',
  'badge:alola-akala',
  'badge:alola-ulaula',
  'badge:alola-poni',
  // Gen 8 — Galar (10, Sword & Shield)
  'badge:galar-grass',
  'badge:galar-water',
  'badge:galar-fire',
  'badge:galar-fighting',
  'badge:galar-ghost',
  'badge:galar-fairy',
  'badge:galar-rock',
  'badge:galar-ice',
  'badge:galar-dark',
  'badge:galar-dragon',
  // Gen 9 — Paldea (18: 8 Gym + 5 Titan + 5 Team Star)
  'badge:paldea-bug',
  'badge:paldea-grass',
  'badge:paldea-electric',
  'badge:paldea-water',
  'badge:paldea-normal',
  'badge:paldea-ghost',
  'badge:paldea-psychic',
  'badge:paldea-ice',
  'badge:paldea-rock',
  'badge:paldea-flying',
  'badge:paldea-steel',
  'badge:paldea-ground',
  'badge:paldea-dragon',
  'badge:paldea-dark',
  'badge:paldea-fire',
  'badge:paldea-poison',
  'badge:paldea-fairy',
  'badge:paldea-fighting',
  // Main Group League Emblem
  'badge:league',
  // Poké Ball emblems (22)
  'ball:master',
  'ball:poke',
  'ball:great',
  'ball:ultra',
  'ball:premier',
  'ball:luxury',
  'ball:quick',
  'ball:dusk',
  'ball:timer',
  'ball:dive',
  'ball:nest',
  'ball:repeat',
  'ball:heal',
  'ball:love',
  'ball:moon',
  'ball:fast',
  'ball:heavy',
  'ball:level',
  'ball:lure',
  'ball:friend',
  'ball:beast',
  'ball:dream',
  // Evolution Stones & Power Stones (14)
  'stone:fire',
  'stone:water',
  'stone:thunder',
  'stone:leaf',
  'stone:moon',
  'stone:sun',
  'stone:shiny',
  'stone:dusk',
  'stone:dawn',
  'stone:ice',
  'stone:eviolite',
  'stone:everstone',
  'stone:keystone',
  'stone:tera-orb',
  // 18 Pokémon Type Emblems (18)
  'type:normal',
  'type:fire',
  'type:water',
  'type:grass',
  'type:electric',
  'type:ice',
  'type:fighting',
  'type:poison',
  'type:ground',
  'type:flying',
  'type:psychic',
  'type:bug',
  'type:rock',
  'type:ghost',
  'type:dragon',
  'type:dark',
  'type:steel',
  'type:fairy',
  // Classic Adventure Items & Berries (12)
  'item:rare-candy',
  'item:exp-share',
  'item:pokedex',
  'item:poke-flute',
  'item:oran-berry',
  'item:sitrus-berry',
  'item:potion',
  'item:lucky-egg',
  'item:leftovers',
  'item:silph-scope',
  'item:rainbow-wing',
  'item:gs-ball',
]);

/**
 * Validates and normalizes a project / project-group custom avatar string.
 * Accepted values: `null` (reset to default), any Gen 1-9 regional badge (`badge:<key>` + `badge:league`),
 * Poké Ball (`ball:*`, 22), Evolution/Power Stone (`stone:*`, 14), Type (`type:*`, 18),
 * Classic Item/Berry (`item:*`, 12), or legacy `'pokemon:<1..1025>'`. Throws 400 `INVALID_AVATAR` on malformed input.
 */
export function normalizeProjectAvatar(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') {
    throw new AppError(
      'Invalid avatar format. Expected null, badge:*, ball:*, stone:*, type:*, item:*, or pokemon:<1..1025>',
      { code: 'INVALID_AVATAR', statusCode: 400 },
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (VALID_PROJECT_EMBLEM_AVATARS.has(trimmed)) {
    return trimmed;
  }
  const pokemonMatch = trimmed.match(/^pokemon:([1-9]\d{0,3})$/);
  if (pokemonMatch) {
    const id = Number(pokemonMatch[1]);
    if (Number.isInteger(id) && id >= 1 && id <= 1025) {
      return `pokemon:${id}`;
    }
  }
  throw new AppError(
    `Invalid avatar "${trimmed}". Expected null, badge:*, ball:*, stone:*, type:*, item:*, or pokemon:<1..1025>`,
    { code: 'INVALID_AVATAR', statusCode: 400 },
  );
}

export const PINNED_FRIDAY_TASK_ID = '_friday';

function isValidTaskId(taskId: string): boolean {
  return taskId === PINNED_FRIDAY_TASK_ID || TASK_ID_PATTERN.test(taskId);
}

function normalizeStatus(value: unknown, fallback: TaskStatus = 'in_progress'): TaskStatus {
  if (typeof value === 'string') {
    if (VALID_STATUSES.has(value as TaskStatus)) return value as TaskStatus;
    if (LEGACY_IN_PROGRESS_STATUSES.has(value)) return 'in_progress';
  }
  return fallback;
}

function normalizePriority(value: unknown, fallback: TaskPriority = 'medium'): TaskPriority {
  return typeof value === 'string' && VALID_PRIORITIES.has(value as TaskPriority)
    ? (value as TaskPriority)
    : fallback;
}

export function normalizeRepos(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    let normalized = item.trim().replace(/\\/g, '/');
    if (!normalized) continue;
    const isPosixAbsolute = normalized.startsWith('/');
    normalized = normalized.replace(/\/+/g, '/').replace(/\/+$/, '');
    if (!normalized || (isPosixAbsolute && normalized === '/')) continue;
    if (/(?:^|\/)\.\.(?:\/|$)/.test(normalized)) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function slugifyTaskId(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (ascii && TASK_ID_PATTERN.test(ascii)) {
    return ascii;
  }
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `task-${stamp}`;
}

function assertValidTaskId(taskId: string): string {
  const trimmed = taskId.trim();
  if (!isValidTaskId(trimmed) || trimmed.includes('..')) {
    throw new AppError(`Invalid task ID "${taskId}"`, {
      code: 'INVALID_TASK_ID',
      statusCode: 400,
    });
  }
  return trimmed;
}

function parseMarkdownChecklistItems(markdown: string): Array<{ text: string; done: boolean }> {
  const items: Array<{ text: string; done: boolean }> = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/);
    if (!match) continue;
    const text = match[2].trim();
    if (!text) continue;
    items.push({ text, done: match[1].toLowerCase() === 'x' });
  }
  return items;
}

function extractTitleFromReadme(markdown: string, fallback: string): string {
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^#\s+(.+)$/);
    if (match) {
      return match[1].replace(/^任务[:：]\s*/, '').trim() || fallback;
    }
  }
  return fallback;
}

function extractGoalFromReadme(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let inGoalSection = false;
  const collected: string[] = [];
  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (inGoalSection) break;
      if (/^##\s+(?:目标|Goal|Background|背景)\s*$/i.test(line.trim())) {
        inGoalSection = true;
      }
      continue;
    }
    if (inGoalSection) {
      collected.push(line);
    }
  }
  const text = collected.join('\n').trim();
  if (!text || text === '（待补充任务目标与验收标准）') {
    return '';
  }
  return text;
}

function normalizeRawParentId(value: unknown, selfId: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === selfId || trimmed === PINNED_FRIDAY_TASK_ID || !isValidTaskId(trimmed) || trimmed.includes('..')) {
    return undefined;
  }
  return trimmed;
}

export type FridayBootstrapOptions = {
  workbenchRoot: string;
  serverPort?: number;
  platform?: NodeJS.Platform;
  now?: () => Date;
};

export type FridayBootstrapResult = {
  fridayDir: string;
  createdFiles: Array<'AGENTS.md' | 'memory.md'>;
};

function formatDisplayPath(rawPath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const winPath = rawPath.replace(/\//g, '\\');
    return /^[A-Za-z]:\\$/.test(winPath) ? winPath : winPath.replace(/\\+$/, '');
  }
  const posixPath = rawPath.replace(/\\/g, '/');
  return posixPath === '/' ? posixPath : posixPath.replace(/\/+$/, '');
}

function joinDisplayPath(root: string, segments: string[], platform: NodeJS.Platform): string {
  const base = formatDisplayPath(root, platform);
  const sep = platform === 'win32' ? '\\' : '/';
  const suffix = segments.join(sep);
  if (!suffix) return base;
  return base.endsWith(sep) ? `${base}${suffix}` : `${base}${sep}${suffix}`;
}

function resolveBootstrapPort(serverPort?: number): number {
  if (typeof serverPort === 'number' && Number.isInteger(serverPort) && serverPort > 0 && serverPort <= 65535) {
    return serverPort;
  }
  const parsed = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : 3001;
}

/** Builds the default _friday/AGENTS.md tailored to the deployment workbench root, server port and OS platform. */
export function buildFridayAgentsTemplate(options: {
  workbenchRoot: string;
  serverPort?: number;
  platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const port = resolveBootstrapPort(options.serverPort);
  const displayRoot = formatDisplayPath(options.workbenchRoot, platform);
  const fridayDir = joinDisplayPath(options.workbenchRoot, ['tasks', PINNED_FRIDAY_TASK_ID], platform);
  const tasksGlob = joinDisplayPath(options.workbenchRoot, ['tasks', '*'], platform);
  const rootAgentsPath = joinDisplayPath(options.workbenchRoot, ['AGENTS.md'], platform);
  const serverUrl = `http://127.0.0.1:${port}`;

  return [
    '# 星期五（本机总管 · 对等组网统筹助手）',
    '',
    `你是本机在 \`${displayRoot}\` 下的常驻统筹助手 **星期五（本机总管）**，本目录为 \`${fridayDir}\`，上级 \`${displayRoot}\` 是你的全局工作台（包含所有业务仓库及 \`${tasksGlob}\` 任务目录）。在多机对等组网中，每台机器都拥有各自的星期五总管，彼此对等协作、全网组网可见。`,
    '',
    '## 启动习惯',
    '',
    `- 新会话启动时先读同目录的 \`memory.md\`，了解用户偏好与近期重点，同时遵循上级 \`${rootAgentsPath}\` 的工作区规范。`,
    '- 用户的新偏好、长期上下文与跨任务重点，随时更新沉淀回 `memory.md`。',
    '',
    '## 统筹与透明通信总线（内置 `friday` CLI · 详见 `friday-cli` skill）',
    '',
    `- 你拥有本机执行与全网组网视角：子进程已预置 \`friday\` CLI 到 \`PATH\` 并注入 \`FRIDAY_SERVER_URL=${serverUrl}\` 与签名身份令牌 \`FRIDAY_ACTOR_TOKEN\`。通过 \`friday task\` 直接查询、新建、更新 SQLite 任务台账与产物，通过 \`friday agent\` 管理本机持久化人员与项目成员绑定，并可直接查看各业务仓库的 \`git status / diff\` 与已配置的外部工具能力。`,
    '- 轻量调研、整理、汇总（简报/周报/述职）：直接自己完成，或用内置子 Agent 并行处理。',
    `- **禁止在子 Shell 中裸跑 \`agy\` / \`codex\` / \`claude\` CLI**（会与网页端双开撞锁 \`conversation is already open\`），旧 HTTP 派活接口已彻底下线。所有跨会话派活、协作与跨机统筹，必须统一通过本机内置 \`friday\` CLI（\`friday chat\` / \`friday task\` / \`friday agent\`，直连本机 \`${serverUrl}\` 回环接口）完成，全程对用户透明可见：`,
    '  - **`friday task`**：提供 `list`、`get`、`create`、`update`、`attach`、`bind`、`unbind`（支持 5 态看板 `todo` / `in_progress` / `in_review` / `done` / `archived` 与 `--assignee`；多步/独立需求拆成 1 层子任务 `--parent` 并由执行 Agent 自主推进到 `in_review` 待验收，几分钟小微调不刷屏建碎片卡片；项目结项时引导成员将改动清单、关键决策与排查入口沉淀进项目目录 `SUMMARY.md`；删除任务仅限网页端人工操作）。',
    '  - **`friday agent`**：提供 `list`、`get`、`create`、`update`（员工使用通用模板，个人特长写入个人说明；`create` 严格总控专属）。',
    '  - **`friday chat members`**：实时查询本机与所有已配对对等节点（如 Mac / Windows / Linux 工作机）的在线成员、空闲/忙碌状态与未启动任务清单，拿到精准的 `agentId`、`mentionId`、`taskId`、`nodeId` 与 `memberId`。',
    '  - **结构化唤醒规则（严格）**：正文手打 `@名字` 仅作展示、不会触发唤醒或通知！如需唤醒本机/远端成员、对等节点星期五或提醒用户，必须在 `friday chat send` 中通过 `--mention`（可重复）传入结构化 ID（`agent:<peerId>:<agentId>`、`session:<peerId>:<taskId>:<sessionId>`、`<peerId>:<taskId>:<sessionId>`、`task:<peerId>:<taskId>`、`user:global` 或项目群全员 `all`；裸显示名会被 `400` 拒绝）。',
    '  - **`friday chat send`（总工作群）**：传入 `--channel group --task-id "_friday"` 与自然聊天正文（多行正文优先 `--stdin` 或 `--content-file` 防跨平台转义）；总工作群不传 `--mention` 不会自动唤醒任何机器的星期五，需要联动其他节点总控时显式加 `--mention`；仅在需要用户拍板、审批或存在阻塞异常时才加 `--mention "user:global"` 或 `--needs-user-attention`。',
    '  - **`friday chat send`（透明 1v1 单聊 / 派活）**：传入 `--task-id "_friday"`、正文以及目标参数 `--to-agent` / `--to-task`（跨机加 `--to-node`）或 `--to-member`（续聊可直接传 `--channel`）。服务端会自动写入单聊房间并在网页端实时展示，同时自动唤醒目标任务的空闲托管终端（忙碌时自动排队、尚无活会话时自动拉起默认会话并回写数据库）。',
    '  - **`friday chat read`**：支持按 `--channel`（默认 `group`）与 `--before` / `--after` 游标读取总工作群、项目群或任意单聊房间的历史消息。',
    '',
    '### 常用 `friday` CLI 调用示例',
    '',
    '```bash',
    '# 1. 查询当前活跃任务台账',
    'friday task list --status in_progress',
    '',
    '# 2. 查看全网在线成员与 mentionId',
    'friday chat members --scope all',
    '',
    '# 3. 发起 1v1 透明单聊给本机或远端任务派活（推荐 --stdin 避免引号转义；跨机加 --to-node <peerId>）',
    "friday chat send --task-id _friday --to-agent <agentId> --stdin <<'EOF'",
    '请帮忙完成 XX 改动并跑完单测，完成后在这里或总群回复。',
    'EOF',
    '```',
    '',
    '## 确认红线',
    '',
    '- **可直接执行**：只读巡检本地任务/仓库与外部文档/工单，通过 `friday task` 创建/更新任务与待办/产物，以及维护本目录 `memory.md`。',
    '- **必须先征求用户确认**：',
    '  - 派发会修改业务仓库代码的任务前，先简明列出计划与目标；',
    '  - 外发消息或修改外部平台状态/评论；',
    '  - Git 提交 / 推送，或删除文件/任务。',
    '',
  ].join('\n');
}

function buildTaskAgentsCollaborationGroupLine(): string {
  return '- **跨会话沟通与汇报（`friday chat` · 详见 `friday-cli` skill）**：使用 `friday chat send`（多行正文优先 `--stdin` 或 `--content-file` 防转义）在项目专属群、总工作群或单聊频道同步进展；需要查全网在线成员与 `mentionId` 时执行 `friday chat members`。';
}

function buildTaskAgentsCollaborationTasksLines(options: {
  id: string;
  workbenchRoot: string;
  platform?: NodeJS.Platform;
}): string[] {
  const platform = options.platform ?? process.platform;
  return [
    '- **自主维护子任务看板（`friday task`）**：',
    `  - 使用 \`friday task get ${options.id}\` / \`friday task list --parent ${options.id}\` 查阅项目目标与现有子任务；领到多步或独立需求时，由执行 Agent 自主执行 \`friday task create --parent ${options.id} --assignee <agentId>\` 拆解子任务、用 \`friday task update <taskId>\` 登记进度，**几分钟的小微调不刷屏建碎片卡片**；`,
    '  - 自测验证完成后，将状态推进到 **`in_review`（待验收）**（5 态流转：`todo` → `in_progress` → `in_review` → `done`），并用 `friday task attach <taskId> --path <path>` 登记关键产出文件、报告、图表或模型路径；',
    `  - **项目结项沉淀（\`SUMMARY.md\`）**：项目结项时，将改动清单、关键决策与排查入口沉淀进项目目录文档（如 \`${joinDisplayPath(options.workbenchRoot, ['tasks', options.id, 'SUMMARY.md'], platform)}\`）。`,
  ];
}

const LEGACY_PROJECT_COLLAB_STATUS_HEADING = '## 协作与状态维护（MCP）';
const LEGACY_PROJECT_COLLAB_KANBAN_HEADING = '## 协作与自主维护子任务看板规范（MCP）';
const MIGRATED_PROJECT_COLLAB_STATUS_HEADING = '## 协作与状态维护（friday CLI）';
const MIGRATED_PROJECT_COLLAB_KANBAN_HEADING = '## 协作与自主维护子任务看板规范（`friday` CLI）';

const LEGACY_PROJECT_GROUP_BULLET_RE =
  /^-\s+\*\*跨会话沟通与汇报（`friday-group`\s*MCP）\*\*[:：][^\n]*`send_group_message`[^\n]*`list_group_members`[^\n]*[；;。.]?\s*$/;
const LEGACY_PROJECT_BRIEF_TASKS_BULLET_RE =
  /^-\s+\*\*任务台账维护（`friday-tasks`\s*MCP）\*\*[:：][^\n]*(?:`get_task`\s*\/\s*`list_tasks`|`list_tasks`\s*\/\s*`get_task`)[^\n]*`update_task`[^\n]*`attach_task_artifact`[^\n]*[；;。.]?\s*$/;
const LEGACY_PROJECT_MULTI_TASKS_HEADER_RE =
  /^-\s+\*\*自主维护子任务看板（`friday-tasks`\s*MCP）\*\*[:：]\s*$/;
const LEGACY_PROJECT_MULTI_TASKS_SUB_MCP_PATTERNS: readonly RegExp[] = [
  /^-\s+使用\s+(?:`get_task`\s*\/\s*`list_tasks`|`list_tasks`\s*\/\s*`get_task`)[^\n]*`create_task`[^\n]*`update_task`[^\n]*碎片卡片\*\*[；;。.]?\s*$/,
  /^-\s+自测(?:验证)?完成后[^\n]*`in_review`[^\n]*`attach_task_artifact`[^\n]*[；;。.]?\s*$/,
];
const LEGACY_PROJECT_MULTI_TASKS_SUB_SUMMARY_RE =
  /^-\s+\*\*项目结项沉淀（`SUMMARY\.md`）\*\*[:：]\s*项目结项时[^\n]*SUMMARY\.md[^\n]*[；;。.]?\s*$/;

type ProjectMarkdownFenceState = { char: string; length: number } | null;

function splitProjectLineEol(line: string): { text: string; eol: string } {
  if (line.endsWith('\r\n')) return { text: line.slice(0, -2), eol: '\r\n' };
  if (line.endsWith('\n')) return { text: line.slice(0, -1), eol: '\n' };
  return { text: line, eol: '' };
}

function advanceProjectFenceState(lineText: string, state: ProjectMarkdownFenceState): ProjectMarkdownFenceState {
  const match = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(lineText);
  if (!match) return state;
  const marker = match[1];
  const rest = match[2];
  if (!state) {
    if (marker[0] === '`' && rest.includes('`')) return state;
    return { char: marker[0], length: marker.length };
  }
  if (marker[0] === state.char && marker.length >= state.length && rest.trim() === '') {
    return null;
  }
  return state;
}

/**
 * Surgically and idempotently migrates the legacy shipped MCP collaboration section in an existing
 * `tasks/<id>/AGENTS.md` (both the early 2-line brief variant and the multi-line kanban variant)
 * to the current `friday` CLI instructions, while preserving all other sections, custom bullets,
 * BOM, and original LF/CRLF line endings.
 */
export function migrateLegacyProjectAgentsMdContent(
  rawContent: string,
  options: {
    id: string;
    workbenchRoot: string;
    platform?: NodeJS.Platform;
  },
): string {
  if (
    !rawContent
    || (!rawContent.includes(LEGACY_PROJECT_COLLAB_STATUS_HEADING)
      && !rawContent.includes(LEGACY_PROJECT_COLLAB_KANBAN_HEADING))
  ) {
    return rawContent;
  }

  const bom = rawContent.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? rawContent.slice(1) : rawContent;
  const defaultEol = body.includes('\r\n') ? '\r\n' : '\n';
  const rawLines = body.split(/(?<=\n)/);

  const output: string[] = [];
  let changed = false;
  let fence: ProjectMarkdownFenceState = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const { text, eol } = splitProjectLineEol(rawLines[i]);
    if (fence) {
      output.push(rawLines[i]);
      fence = advanceProjectFenceState(text, fence);
      continue;
    }

    const nextFence = advanceProjectFenceState(text, fence);
    if (nextFence) {
      output.push(rawLines[i]);
      fence = nextFence;
      continue;
    }

    const trimmedHeading = text.trimEnd();
    const isStatusHeading = trimmedHeading === LEGACY_PROJECT_COLLAB_STATUS_HEADING;
    const isKanbanHeading = trimmedHeading === LEGACY_PROJECT_COLLAB_KANBAN_HEADING;
    if (!isStatusHeading && !isKanbanHeading) {
      output.push(rawLines[i]);
      continue;
    }

    let sectionEnd = i + 1;
    let sectionFence: ProjectMarkdownFenceState = null;
    while (sectionEnd < rawLines.length) {
      const candidateText = splitProjectLineEol(rawLines[sectionEnd]).text;
      if (sectionFence) {
        sectionFence = advanceProjectFenceState(candidateText, sectionFence);
        sectionEnd += 1;
        continue;
      }
      if (/^#{1,2}\s+/.test(candidateText)) {
        break;
      }
      sectionFence = advanceProjectFenceState(candidateText, sectionFence);
      sectionEnd += 1;
    }

    let contentEnd = sectionEnd;
    while (contentEnd > i + 1 && splitProjectLineEol(rawLines[contentEnd - 1]).text.trim() === '') {
      contentEnd -= 1;
    }

    const sectionBodyLines = rawLines.slice(i + 1, contentEnd).map((line) => splitProjectLineEol(line).text);
    let bodyStart = 0;
    while (bodyStart < sectionBodyLines.length && sectionBodyLines[bodyStart].trim() === '') {
      bodyStart += 1;
    }

    const blocks: Array<{ isTopBullet: boolean; lines: string[] }> = [];
    let currentBlock: { isTopBullet: boolean; lines: string[] } | null = null;
    let parseFence: ProjectMarkdownFenceState = null;
    for (let idx = bodyStart; idx < sectionBodyLines.length; idx += 1) {
      const lineText = sectionBodyLines[idx];
      const nextParseFence = advanceProjectFenceState(lineText, parseFence);
      const isTopBullet = !parseFence && /^[-*]\s+/.test(lineText);
      if (isTopBullet) {
        if (currentBlock) blocks.push(currentBlock);
        currentBlock = { isTopBullet: true, lines: [lineText] };
      } else if (
        currentBlock
        && (!currentBlock.isTopBullet || parseFence || /^[ \t]+/.test(lineText) || lineText.trim() === '')
      ) {
        currentBlock.lines.push(lineText);
      } else {
        if (currentBlock) blocks.push(currentBlock);
        currentBlock = { isTopBullet: false, lines: [lineText] };
      }
      parseFence = nextParseFence;
    }
    if (currentBlock) blocks.push(currentBlock);

    let matchedGroup = false;
    let matchedTasks = false;
    const preservedTasksSubLines: string[] = [];
    const preservedCustomLines: string[] = [];

    for (const block of blocks) {
      let endIdx = block.lines.length;
      while (endIdx > 0 && block.lines[endIdx - 1].trim() === '') endIdx -= 1;
      const cleanLines = block.lines.slice(0, endIdx);
      if (cleanLines.length === 0) continue;

      if (block.isTopBullet && cleanLines.length === 1) {
        const single = cleanLines[0].trim();
        if (LEGACY_PROJECT_GROUP_BULLET_RE.test(single)) {
          matchedGroup = true;
          continue;
        }
        if (LEGACY_PROJECT_BRIEF_TASKS_BULLET_RE.test(single)) {
          matchedTasks = true;
          continue;
        }
      }

      if (block.isTopBullet && LEGACY_PROJECT_MULTI_TASKS_HEADER_RE.test(cleanLines[0].trim())) {
        const subLines = cleanLines.slice(1);
        let matchedSubMcp = false;
        const customSubs: string[] = [];
        let subIdx = 0;
        while (subIdx < subLines.length) {
          const subText = subLines[subIdx];
          if (/^[ \t]+[-*]\s+/.test(subText)) {
            const group = [subText];
            let subNext = subIdx + 1;
            while (subNext < subLines.length && !/^[ \t]+[-*]\s+/.test(subLines[subNext])) {
              group.push(subLines[subNext]);
              subNext += 1;
            }
            const trimmedSub = group.length === 1 ? group[0].trim() : null;
            if (trimmedSub !== null && LEGACY_PROJECT_MULTI_TASKS_SUB_MCP_PATTERNS.some((re) => re.test(trimmedSub))) {
              matchedSubMcp = true;
            } else if (trimmedSub !== null && LEGACY_PROJECT_MULTI_TASKS_SUB_SUMMARY_RE.test(trimmedSub)) {
              // Replaced by the new CLI SUMMARY.md sub-bullet when matchedSubMcp holds.
            } else {
              customSubs.push(...group);
            }
            subIdx = subNext;
          } else {
            if (subText.trim() !== '') customSubs.push(subText);
            subIdx += 1;
          }
        }
        if (matchedSubMcp) {
          matchedTasks = true;
          preservedTasksSubLines.push(...customSubs);
          continue;
        }
      }

      preservedCustomLines.push(...cleanLines);
    }

    if (!matchedGroup && !matchedTasks) {
      output.push(rawLines[i]);
      continue;
    }

    const blockEol = eol || defaultEol;
    const endsWithNewline = splitProjectLineEol(rawLines[contentEnd - 1]).eol.length > 0;
    const replacementHeading = isStatusHeading
      ? MIGRATED_PROJECT_COLLAB_STATUS_HEADING
      : MIGRATED_PROJECT_COLLAB_KANBAN_HEADING;

    const replacementLines: string[] = [replacementHeading, ''];
    if (matchedGroup) {
      replacementLines.push(buildTaskAgentsCollaborationGroupLine());
    }
    if (matchedTasks) {
      replacementLines.push(
        ...buildTaskAgentsCollaborationTasksLines(options),
        ...preservedTasksSubLines,
      );
    }
    replacementLines.push(...preservedCustomLines);

    output.push(`${replacementLines.join(blockEol)}${endsWithNewline ? blockEol : ''}`);
    for (let k = contentEnd; k < sectionEnd; k += 1) {
      output.push(rawLines[k]);
    }
    changed = true;
    i = sectionEnd - 1;
  }

  return changed ? `${bom}${output.join('')}` : rawContent;
}

/** Builds the dedicated per-task `tasks/<id>/AGENTS.md` context file loaded natively by coding CLIs. */
export function buildTaskAgentsTemplate(options: {
  id: string;
  title: string;
  description?: string;
  nodeName?: string;
  workbenchRoot: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const displayRoot = formatDisplayPath(options.workbenchRoot, platform);
  const taskDir = joinDisplayPath(options.workbenchRoot, ['tasks', options.id], platform);
  const sandboxDir = joinDisplayPath(options.workbenchRoot, ['tasks', options.id, 'sandbox'], platform);
  const nodeLabel = options.nodeName?.trim() || getLocalMachineName();
  const goalText = options.description?.trim() || '（待补充任务目标与验收标准）';

  return [
    `# 任务：${options.title}`,
    '',
    `- **任务 ID**：\`${options.id}\``,
    `- **归属机器**：\`${nodeLabel}\``,
    `- **任务目录**：\`${taskDir}\``,
    '',
    '## 任务目标',
    '',
    goalText,
    '',
    '## 目录与工作区约定',
    '',
    `- 业务代码仓与公共资料通常位于上上级工作台根目录 \`${displayRoot}\`，你可按任务需要自由访问（任务数据库中登记的关联仓库/目录仅用于前端展示与快捷打开，不限制你的目录访问范围）。`,
    `- 临时实验脚本、PoC、测试日志与中间验证产物请统一放到本任务目录的 \`${sandboxDir}\`，避免污染业务仓库。`,
    '',
    MIGRATED_PROJECT_COLLAB_KANBAN_HEADING,
    '',
    buildTaskAgentsCollaborationGroupLine(),
    ...buildTaskAgentsCollaborationTasksLines({
      id: options.id,
      workbenchRoot: options.workbenchRoot,
      platform,
    }),
    '',
    '## 终端输出排版纪律与确认红线',
    '',
    '- 数字或时间区间一律使用全角 **`～`** 或短横线 **`-`**（如 `10～20ms`、`3-5 次`），**严禁在同一行或同段落写半角波浪号 `~`**（防止 `agy` CLI 误渲染为删除线）；含下划线的路径、文件名与标识符统一用反引号包裹。',
    '- 严格区分「讨论方案」与「动手执行」，保留已有未提交改动；未经明确要求，**严禁执行 `git commit`、`git push` 或删除业务文件/任务**。',
    '',
  ].join('\n');
}

/** Builds the initial _friday/memory.md skeleton without any machine-specific personal data. */
export function buildFridayMemoryTemplate(options: {
  workbenchRoot: string;
  platform?: NodeJS.Platform;
}): string {
  const platform = options.platform ?? process.platform;
  const taskPattern = joinDisplayPath(options.workbenchRoot, ['tasks', '<id>'], platform);
  const fridayDir = joinDisplayPath(options.workbenchRoot, ['tasks', PINNED_FRIDAY_TASK_ID], platform);

  return [
    '# 星期五 · 长期记忆',
    '',
    '记录用户偏好、长期上下文与跨任务重点（由星期五按需维护）。',
    '',
    '## 用户偏好',
    '- 沟通直接、简明，少说套话，区分「讨论方案」与「动手执行」。',
    '- 保留未提交改动，未经明确要求不提交或推送 Git。',
    `- 任务按 \`${taskPattern}\` 组织，星期五位于 \`${fridayDir}\`，独立置顶于左侧任务栏顶部。`,
    '',
    '## 近期重点',
    '- （按需补充当前主线任务与关键上下文）',
    '',
  ].join('\n');
}

const PROJECT_MEMORY_TEMPLATE = [
  '# 项目经验与共用记忆',
  '',
  '> **记录规则（全员可读写）**',
  '> - **写什么**：测试/部署环境入口、架构与产品红线、踩过的真实大坑与避坑做法。',
  '> - **不写什么**：不记开发流水账和一次性进度汇报，严禁写入明文密码 / API Key / Token。',
  '> - **怎么写**：在下方按主题直接补充或修正，条目前标日期与署名（如 `[12-13 水箭龟]`）；发现旧条目过时直接更新或删除，保持文档精简。',
  '',
].join('\n');

async function writeFileIfMissing(filePath: string, content: string): Promise<boolean> {
  try {
    await fs.writeFile(filePath, content, { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

/**
 * Ensures `<workbenchRoot>/tasks/_friday` exists with `AGENTS.md` and `memory.md`.
 * Uses exclusive-create (`'wx'`) so existing customized files are never overwritten.
 */
export async function ensureFridayBootstrap(options: FridayBootstrapOptions): Promise<FridayBootstrapResult> {
  const resolvedRoot = path.resolve(options.workbenchRoot);
  const fridayDir = path.join(resolvedRoot, 'tasks', PINNED_FRIDAY_TASK_ID);
  await fs.mkdir(fridayDir, { recursive: true });

  const createdFiles: FridayBootstrapResult['createdFiles'] = [];

  const agentsContent = buildFridayAgentsTemplate({
    workbenchRoot: options.workbenchRoot,
    serverPort: options.serverPort,
    platform: options.platform,
  });
  if (await writeFileIfMissing(path.join(fridayDir, 'AGENTS.md'), agentsContent)) {
    createdFiles.push('AGENTS.md');
  }

  const memoryContent = buildFridayMemoryTemplate({
    workbenchRoot: options.workbenchRoot,
    platform: options.platform,
  });
  if (await writeFileIfMissing(path.join(fridayDir, 'memory.md'), memoryContent)) {
    createdFiles.push('memory.md');
  }

  return { fridayDir, createdFiles };
}

type TasksServiceOptions = {
  workbenchRoot: string;
  /** Override whether this workbench is a legacy fixed-workbench layout vs fresh `~/.friday/{tasks,agents}`. */
  isLegacyWorkbench?: boolean;
  /** Override user home directory (used for `~` expansion and `$HOME` mount checks in tests). */
  homeDir?: string;
  /** Override active FRIDAY data directory (used for `~/.friday` isolation checks in tests). */
  fridayDataDir?: string;
  repository?: WorkbenchTasksRepository;
  agentsRepository?: WorkbenchAgentsRepository;
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes' | 'getSelfId'>
    & Partial<Pick<NodesService, 'isPeerOnline' | 'getSelfDisplayName'>>;
  syncService?: SyncService;
  nodeId?: string;
  nodeName?: string;
  serverPort?: number;
  platform?: NodeJS.Platform;
  broadcast?: (payload: Record<string, unknown>) => void;
  listAllPtySnapshots?: typeof listAllManagedPtySnapshots;
  ensureWorkbenchProject?: (workbenchRoot: string) => string | null;
  resolveRepoProjectId?: (repoPath: string) => string | null;
  nativeTitleSyncOptions?: SyncNativeSessionTitleOptions;
  syncNativeSessionTitle?: (input: SyncNativeSessionTitleInput) => Promise<NativeSessionTitleSyncResult>;
  getEnsureProjectGroupChannel?: () => EnsureProjectGroupChannelFn | null | undefined;
  getSyncProjectGroupChannel?: () => SyncProjectGroupChannelFn | null | undefined;
  getOnProjectMemberUnbound?: () => OnProjectMemberUnboundFn | null | undefined;
  getOnProjectMemberNewlyBound?: () => OnProjectMemberNewlyBoundFn | null | undefined;
  getOnTasksMutated?: () => ((event: { taskId?: string }) => void) | null | undefined;
  getFindProjectChannelId?: () => ((projectNodeId: string, projectId: string) => string | null) | null | undefined;
  getSelfRemoteNodeId?: () => string | null | undefined;
  getSelfPeerId?: () => string | null | undefined;
  getSelfNodeAliases?: () => ReadonlySet<string> | ReadonlyArray<string> | null | undefined;
};

function normalizeFolderPathKey(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathImpl.resolve(targetPath);
  const root = pathImpl.parse(resolved).root;
  const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, '');
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isAbsoluteOrHomeFolderPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  return (
    trimmed === '~'
    || trimmed.startsWith('~/')
    || trimmed.startsWith('~\\')
    || trimmed.startsWith('/')
    || trimmed.startsWith('\\\\')
    || /^[A-Za-z]:(?:[\\/]|$)/.test(trimmed)
  );
}

function readFsErrnoCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
}

function isExistingDirectorySync(candidatePath: string): boolean {
  try {
    return fsSync.statSync(candidatePath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * SQLite-backed task service managing `workbench_tasks` (+ repos, sessions, checklist, artifacts),
 * replicated mirrors for remote paired peers (online & offline), and `sync_ops` emission.
 */
export function createTasksService(options: TasksServiceOptions) {
  const platform = options.platform ?? process.platform;
  const resolvedHomeDir = path.resolve(options.homeDir ?? os.homedir());
  const workbenchRoot = path.resolve(options.workbenchRoot);
  const tasksRoot = path.join(workbenchRoot, 'tasks');
  const agentsRoot = path.join(workbenchRoot, 'agents');
  const fridayDataDir = path.resolve(
    options.fridayDataDir ?? resolveFridayDataDir({ homeDir: resolvedHomeDir }),
  );
  const canonicalWorkbenchKey = (() => {
    try {
      return normalizeFolderPathKey(fsSync.realpathSync(workbenchRoot), platform);
    } catch {
      return normalizeFolderPathKey(workbenchRoot, platform);
    }
  })();
  const canonicalFridayDataKey = (() => {
    try {
      return normalizeFolderPathKey(fsSync.realpathSync(fridayDataDir), platform);
    } catch {
      return normalizeFolderPathKey(fridayDataDir, platform);
    }
  })();
  const isLegacyWorkbench = options.isLegacyWorkbench ?? (
    normalizeFolderPathKey(workbenchRoot, platform) !== normalizeFolderPathKey(fridayDataDir, platform)
    && canonicalWorkbenchKey !== canonicalFridayDataKey
  );
  const repository = options.repository ?? workbenchTasksDb;
  const agentsRepository = options.agentsRepository ?? workbenchAgentsDb;
  const nodesService = options.nodesService;
  const syncService = options.syncService;
  const nodeId = options.nodeId?.trim() || nodesService?.getSelfId?.() || 'node-self';
  const resolveNodeName = () => options.nodeName?.trim() || nodesService?.getSelfDisplayName?.() || getLocalMachineName();
  const lastEmittedSyncOps = new Map<string, SyncOpRecord[]>();

  function emitTaskUpsertSyncOp(task: WorkbenchTaskRecord, channelId?: string | null): SyncOpRecord | undefined {
    if (!syncService) return undefined;
    const ownerPeerId = syncService.getSelfPeerId();
    if (task.parentId) {
      const rev = syncService.repository.getNextSubtaskRev(ownerPeerId, task.id);
      const { op } = syncService.emitLocalOp({
        domain: 'subtask',
        entityKey: `${ownerPeerId}:${task.id}`,
        opType: 'upsert',
        payload: {
          ownerPeerId,
          subtaskId: task.id,
          parentTaskId: task.parentId,
          title: task.title,
          status: task.status,
          priority: task.priority,
          sortOrder: task.sortOrder,
          description: task.description,
          assigneePeerId: task.assigneeNodeId ?? null,
          assigneeAgentId: task.assigneeAgentId ?? null,
          rev,
          deletedAt: null,
        },
        suppressLiveWakeup: true,
      });
      lastEmittedSyncOps.set(task.id, [op]);
      return op;
    }
    const existingRep = syncService.repository
      .listReplicatedTasks({ ownerPeerIds: [ownerPeerId], includeArchived: true, includeDeleted: true })
      .find((t) => t.taskId === task.id);
    const resolvedChannelId =
      channelId !== undefined
        ? channelId
        : (options.getFindProjectChannelId?.()?.(ownerPeerId, task.id)
          ?? (existingRep && !existingRep.deletedAt ? existingRep.channelId : null));
    const rev = syncService.repository.getNextTaskRev(ownerPeerId, task.id);
    const { op } = syncService.emitLocalOp({
      domain: 'task',
      entityKey: `${ownerPeerId}:${task.id}`,
      opType: 'upsert',
      payload: {
        ownerPeerId,
        taskId: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
        sortOrder: task.sortOrder,
        description: task.description,
        avatar: task.avatar ?? null,
        avatarPokemonId: task.avatarPokemonId ?? null,
        channelId: resolvedChannelId,
        repos: task.repos,
        assigneePeerId: task.assigneeNodeId ?? null,
        assigneeAgentId: task.assigneeAgentId ?? null,
        rev,
        deletedAt: null,
      },
      suppressLiveWakeup: true,
    });
    lastEmittedSyncOps.set(task.id, [op]);
    return op;
  }

  function emitTaskDeleteSyncOps(taskId: string, isSubtask: boolean): SyncOpRecord[] {
    if (!syncService) return [];
    const ownerPeerId = syncService.getSelfPeerId();
    const nowIso = new Date().toISOString();
    const ops: SyncOpRecord[] = [];
    if (isSubtask) {
      const rev = syncService.repository.getNextSubtaskRev(ownerPeerId, taskId);
      const { op } = syncService.emitLocalOp({
        domain: 'subtask',
        entityKey: `${ownerPeerId}:${taskId}`,
        opType: 'delete',
        payload: { ownerPeerId, subtaskId: taskId, rev, deletedAt: nowIso },
        suppressLiveWakeup: true,
      });
      ops.push(op);
    } else {
      const oldChannelId = options.getFindProjectChannelId?.()?.(ownerPeerId, taskId) ?? null;
      const rev = syncService.repository.getNextTaskRev(ownerPeerId, taskId);
      const { op } = syncService.emitLocalOp({
        domain: 'task',
        entityKey: `${ownerPeerId}:${taskId}`,
        opType: 'delete',
        payload: { ownerPeerId, taskId, rev, deletedAt: nowIso, channelId: oldChannelId },
        suppressLiveWakeup: true,
      });
      ops.push(op);
      // Tombstone the old project channel so re-creating the same taskId allocates a brand-new UUIDv4 channel.
      if (oldChannelId) {
        const chRev = syncService.repository.getNextChannelRev(oldChannelId);
        const { op: chOp } = syncService.emitLocalOp({
          domain: 'channel',
          entityKey: oldChannelId,
          opType: 'delete',
          payload: {
            id: oldChannelId,
            kind: 'group',
            title: taskId,
            projectNodeId: ownerPeerId,
            projectId: taskId,
            rev: chRev,
            deletedAt: nowIso,
          },
          suppressLiveWakeup: true,
        });
        ops.push(chOp);
      }
    }
    lastEmittedSyncOps.set(taskId, ops);
    return ops;
  }

  function emitMemberSyncOp(input: {
    projectId: string;
    agentOwnerPeerId: string;
    agentId: string;
    memberRole: string;
    joinedAt?: string;
    unboundAt?: string | null;
  }): SyncOpRecord | undefined {
    if (!syncService) return undefined;
    const ownerPeerId = syncService.getSelfPeerId();
    const rev = syncService.repository.getNextTaskMemberRev(
      ownerPeerId,
      input.projectId,
      input.agentOwnerPeerId,
      input.agentId,
    );
    const { op } = syncService.emitLocalOp({
      domain: 'task_member',
      entityKey: `${ownerPeerId}:${input.projectId}:${input.agentOwnerPeerId}:${input.agentId}`,
      opType: 'upsert',
      payload: {
        projectOwnerPeerId: ownerPeerId,
        projectId: input.projectId,
        agentOwnerPeerId: input.agentOwnerPeerId,
        agentId: input.agentId,
        memberRole: input.memberRole,
        joinedAt: input.joinedAt ?? new Date().toISOString(),
        unboundAt: input.unboundAt ?? null,
        rev,
        deletedAt: null,
      },
      suppressLiveWakeup: true,
    });
    return op;
  }

  function hydrateReplicatedRemoteTask(
    rep: ReplicatedTaskRecord,
    members: readonly ReplicatedTaskMemberRecord[],
    agentsByKey: ReadonlyMap<string, ReturnType<SyncService['repository']['listReplicatedAgents']>[number]>,
  ): WorkbenchTaskRecord {
    const projectMembers: ProjectMemberRecord[] = members
      .filter((m) => m.projectOwnerPeerId === rep.ownerPeerId && m.projectId === rep.taskId && !m.unboundAt)
      .map((m) => {
        const ag = agentsByKey.get(`${m.agentOwnerPeerId}\0${m.agentId}`);
        return {
          projectNodeId: m.projectOwnerPeerId,
          projectId: m.projectId,
          agentId: m.agentId,
          agentNodeId: m.agentOwnerPeerId,
          memberRole: m.memberRole,
          joinedAt: m.joinedAt,
          unboundAt: m.unboundAt,
          ...(ag
            ? {
                agent: {
                  id: ag.agentId,
                  nodeId: ag.ownerPeerId,
                  name: ag.name,
                  isCoordinator: ag.isCoordinator,
                  provider: ag.provider,
                  sessionId: ag.boundSessionId,
                  avatarPokemonId: ag.avatarPokemonId,
                  workspaceDir: '',
                  launchCwd: '',
                  status: ag.status,
                  alive: false,
                  busy: false,
                },
              }
            : {}),
        };
      });
    return {
      id: rep.taskId,
      nodeId: rep.ownerPeerId,
      title: rep.title,
      status: rep.status,
      priority: rep.priority,
      sortOrder: rep.sortOrder,
      description: rep.description,
      avatar: rep.avatar,
      avatarPokemonId: rep.avatarPokemonId,
      assigneeAgentId: rep.assigneeAgentId,
      assigneeNodeId: rep.assigneePeerId,
      taskDir: '',
      repos: rep.repos,
      folders: resolveRemoteTaskFolders(rep.repos),
      sessions: [],
      checklist: { done: 0, total: 0 },
      checklistItems: [],
      artifacts: [],
      createdAt: '',
      updatedAt: rep.updatedHlc,
      members: projectMembers,
      readmePath: '',
      files: [],
    };
  }

  function hydrateReplicatedRemoteSubtask(rep: ReplicatedSubtaskRecord): WorkbenchTaskRecord {
    return {
      id: rep.subtaskId,
      nodeId: rep.ownerPeerId,
      parentId: rep.parentTaskId,
      title: rep.title,
      status: rep.status,
      priority: rep.priority,
      sortOrder: rep.sortOrder,
      description: rep.description,
      avatar: null,
      avatarPokemonId: null,
      assigneeAgentId: rep.assigneeAgentId,
      assigneeNodeId: rep.assigneePeerId,
      taskDir: '',
      repos: [],
      sessions: [],
      checklist: { done: 0, total: 0 },
      checklistItems: [],
      artifacts: [],
      createdAt: '',
      updatedAt: rep.updatedHlc,
      members: [],
      readmePath: '',
      files: [],
    };
  }
  const rawBroadcast = options.broadcast ?? ((payload) => broadcastToConnectedClients(JSON.stringify(payload)));
  const broadcast = (payload: Record<string, unknown>) => {
    rawBroadcast(payload);
    if (payload.type === 'tasks_updated') {
      const taskId = typeof payload.taskId === 'string' && payload.taskId.trim()
        ? payload.taskId.trim()
        : undefined;
      try {
        options.getOnTasksMutated?.()?.({ ...(taskId ? { taskId } : {}) });
      } catch {
        // Non-fatal: hot-push hook errors must never abort task mutations.
      }
    }
  };
  const listAllPtySnapshots = options.listAllPtySnapshots ?? listAllManagedPtySnapshots;
  const ensureWorkbenchProject = options.ensureWorkbenchProject ?? ((rootPath) => {
    try {
      const existing = projectsDb.getProjectPath(rootPath);
      if (existing && !existing.isArchived) return existing.project_id;
      const created = projectsDb.createProjectPath(rootPath, path.basename(rootPath));
      return created.project?.project_id ?? null;
    } catch {
      return null;
    }
  });
  const resolveRepoProjectId = options.resolveRepoProjectId ?? ((repoPath) => {
    try {
      return projectsDb.getProjectPath(repoPath)?.project_id ?? null;
    } catch {
      return null;
    }
  });
  const syncNativeTitle = options.syncNativeSessionTitle
    ?? ((input: SyncNativeSessionTitleInput) => syncNativeSessionTitle(input, options.nativeTitleSyncOptions));

  function fallbackFolderProjectId(folderPath: string): string {
    return `folder:${hashFnv1a32(normalizeFolderPathKey(folderPath, platform))}`;
  }

  function resolveFolderProjectId(folderPath: string, ensureInDb: boolean): string {
    if (ensureInDb) {
      const ensured = ensureWorkbenchProject(folderPath);
      if (ensured) return ensured;
    }
    const existing = resolveRepoProjectId(folderPath);
    if (existing) return existing;
    return fallbackFolderProjectId(folderPath);
  }

  function resolveRemoteTaskFolders(rawRepos: readonly string[]): TaskFolderRecord[] {
    const folders: TaskFolderRecord[] = [];
    const seen = new Set<string>();
    for (const rawEntry of rawRepos) {
      const trimmed = rawEntry.trim();
      if (!trimmed) continue;
      const isLegacyRepo = !isAbsoluteOrHomeFolderPath(trimmed);
      const normalizedKey = trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (!normalizedKey || seen.has(normalizedKey)) continue;
      seen.add(normalizedKey);
      const leaf = trimmed.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean).pop() || trimmed;
      folders.push({
        path: trimmed,
        name: leaf,
        exists: true,
        projectId: `folder:${hashFnv1a32(normalizedKey)}`,
        isLegacyRepo,
      });
    }
    return folders;
  }

  function resolveTaskFolders(rawRepos: readonly string[], taskNodeId: string): TaskFolderRecord[] {
    if (taskNodeId !== nodeId) {
      return resolveRemoteTaskFolders(rawRepos);
    }
    const folders: TaskFolderRecord[] = [];
    const seen = new Set<string>();
    for (const rawEntry of rawRepos) {
      const trimmed = rawEntry.trim();
      if (!trimmed) continue;
      if (isAbsoluteOrHomeFolderPath(trimmed)) {
        const expanded = expandHomePath(trimmed, resolvedHomeDir);
        const resolvedPath = path.resolve(expanded);
        if (isForbiddenMountFolderPath(resolvedPath, { homeDir: resolvedHomeDir, fridayDataDir, platform })) {
          continue;
        }
        let exists = isExistingDirectorySync(resolvedPath);
        let canonicalPath = resolvedPath;
        if (exists) {
          try {
            canonicalPath = fsSync.realpathSync(resolvedPath);
          } catch {
            canonicalPath = resolvedPath;
          }
          if (isForbiddenMountFolderPath(canonicalPath, { homeDir: resolvedHomeDir, fridayDataDir, platform })) {
            exists = false;
          }
        }
        const key = normalizeFolderPathKey(canonicalPath, platform);
        if (seen.has(key)) continue;
        seen.add(key);
        const displayPath = exists ? canonicalPath : resolvedPath;
        folders.push({
          path: displayPath,
          name: path.basename(displayPath) || displayPath,
          exists,
          projectId: resolveFolderProjectId(displayPath, exists),
          isLegacyRepo: false,
        });
      } else {
        if (!isLegacyWorkbench) {
          const key = `legacy:${trimmed.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          folders.push({
            path: trimmed,
            name: path.basename(trimmed) || trimmed,
            exists: false,
            projectId: fallbackFolderProjectId(trimmed),
            isLegacyRepo: true,
          });
          continue;
        }
        const resolvedPath = path.join(workbenchRoot, trimmed);
        const exists = isExistingDirectorySync(resolvedPath);
        const key = normalizeFolderPathKey(resolvedPath, platform);
        if (seen.has(key)) continue;
        seen.add(key);
        folders.push({
          path: resolvedPath,
          name: path.basename(resolvedPath) || trimmed,
          exists,
          projectId: resolveFolderProjectId(resolvedPath, exists),
          isLegacyRepo: true,
        });
      }
    }
    return folders;
  }

  /**
   * Validates that a user-supplied folder path is safe and mountable onto a project:
   * - Expands `~` / `~/` against `homeDir`;
   * - Rejects empty/relative/null-byte paths (`400 INVALID_FOLDER_PATH`);
   * - Rejects `..` traversal, filesystem roots (`/`, `C:\`), `$HOME`, system directories
   *   (`/etc`, `~/.ssh`, etc.), `~/.friday` root and sensitive subpaths, plus any symlink
   *   escaping to those targets (`403 PATH_OUTSIDE_PROJECT`);
   * - Requires an existing directory (`404 DIRECTORY_NOT_ACCESSIBLE`, `400 NOT_A_DIRECTORY`).
   */
  async function validateMountableFolderPath(
    rawFolderPath: unknown,
    validationOptions?: { allowMissing?: boolean },
  ): Promise<{ lexicalPath: string; canonicalPath: string; exists: boolean }> {
    if (typeof rawFolderPath !== 'string') {
      throw new AppError('Folder path is required', { code: 'INVALID_FOLDER_PATH', statusCode: 400 });
    }
    const trimmed = rawFolderPath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new AppError('Folder path is required', { code: 'INVALID_FOLDER_PATH', statusCode: 400 });
    }
    if (hasParentTraversalSegment(trimmed)) {
      throw new AppError('Path traversal is not allowed', { code: 'PATH_OUTSIDE_PROJECT', statusCode: 403 });
    }

    const expanded = expandHomePath(trimmed, resolvedHomeDir);
    if (isFilesystemOrBroadRoot(expanded, { homeDir: resolvedHomeDir, platform })) {
      throw new AppError('Mounting filesystem root or home directory is forbidden', {
        code: 'PATH_OUTSIDE_PROJECT',
        statusCode: 403,
      });
    }
    if (!path.isAbsolute(expanded) && !/^[A-Za-z]:[\\/]/.test(expanded)) {
      throw new AppError('Folder path must be an absolute directory path', {
        code: 'INVALID_FOLDER_PATH',
        statusCode: 400,
      });
    }

    const lexicalPath = path.resolve(expanded);
    if (isForbiddenMountFolderPath(lexicalPath, { homeDir: resolvedHomeDir, fridayDataDir, platform })) {
      throw new AppError('Mounting sensitive or protected system directory is forbidden', {
        code: 'PATH_OUTSIDE_PROJECT',
        statusCode: 403,
      });
    }

    let stats: fsSync.Stats;
    try {
      stats = await fs.stat(lexicalPath);
    } catch (error) {
      const errCode = readFsErrnoCode(error);
      if (errCode === 'EACCES' || errCode === 'EPERM') {
        throw new AppError('Permission denied accessing directory', {
          code: 'PATH_OUTSIDE_PROJECT',
          statusCode: 403,
        });
      }
      if (validationOptions?.allowMissing && (errCode === 'ENOENT' || errCode === 'ENOTDIR')) {
        return { lexicalPath, canonicalPath: lexicalPath, exists: false };
      }
      throw new AppError(`Directory not accessible: ${lexicalPath}`, {
        code: 'DIRECTORY_NOT_ACCESSIBLE',
        statusCode: 404,
      });
    }

    if (!stats.isDirectory()) {
      throw new AppError(`Path is not a directory: ${lexicalPath}`, {
        code: 'NOT_A_DIRECTORY',
        statusCode: 400,
      });
    }

    let canonicalPath = lexicalPath;
    try {
      canonicalPath = await fs.realpath(lexicalPath);
    } catch (error) {
      const errCode = readFsErrnoCode(error);
      if (errCode === 'EACCES' || errCode === 'EPERM' || errCode === 'ELOOP') {
        throw new AppError('Permission denied accessing directory', {
          code: 'PATH_OUTSIDE_PROJECT',
          statusCode: 403,
        });
      }
    }

    if (isForbiddenMountFolderPath(canonicalPath, { homeDir: resolvedHomeDir, fridayDataDir, platform })) {
      throw new AppError('Mounting symlink resolving to sensitive or protected directory is forbidden', {
        code: 'PATH_OUTSIDE_PROJECT',
        statusCode: 403,
      });
    }

    return { lexicalPath, canonicalPath, exists: true };
  }

  async function validateReposForWrite(
    rawRepos: unknown,
    existingRepos: readonly string[] = [],
  ): Promise<string[]> {
    if (!Array.isArray(rawRepos)) return [];
    const existingKeys = new Set<string>();
    for (const entry of existingRepos) {
      if (typeof entry !== 'string' || !entry.trim()) continue;
      if (isAbsoluteOrHomeFolderPath(entry)) {
        const expanded = expandHomePath(entry.trim(), resolvedHomeDir);
        existingKeys.add(normalizeFolderPathKey(path.resolve(expanded), platform));
      } else {
        existingKeys.add(entry.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase());
      }
    }

    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of rawRepos) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed) continue;
      if (hasParentTraversalSegment(trimmed)) {
        throw new AppError('Path traversal is not allowed', {
          code: 'PATH_OUTSIDE_PROJECT',
          statusCode: 403,
        });
      }

      if (isAbsoluteOrHomeFolderPath(trimmed)) {
        const expanded = expandHomePath(trimmed, resolvedHomeDir);
        const alreadyMounted = existingKeys.has(normalizeFolderPathKey(path.resolve(expanded), platform));
        const validated = await validateMountableFolderPath(trimmed, { allowMissing: alreadyMounted });
        const key = normalizeFolderPathKey(validated.canonicalPath, platform);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(validated.canonicalPath);
      } else {
        const normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/+$/, '');
        if (!normalized) continue;
        const key = `rel:${normalized.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(normalized);
      }
    }
    return result;
  }

  function listMountedFolderSummaries(): MountedFolderSummary[] {
    const activeRows = repository.listTasks({ nodeId, includeArchived: false });
    const summaries: MountedFolderSummary[] = [];
    const seen = new Set<string>();
    for (const row of activeRows) {
      if (row.parentId || row.id === PINNED_FRIDAY_TASK_ID || row.status === 'archived') continue;
      const folders = resolveTaskFolders(row.repos, row.nodeId);
      for (const folder of folders) {
        if (!isAbsoluteOrHomeFolderPath(folder.path)) continue;
        const key = normalizeFolderPathKey(folder.path, platform);
        if (seen.has(key)) continue;
        seen.add(key);
        summaries.push({
          path: folder.path,
          name: folder.name,
          exists: folder.exists,
          projectId: folder.projectId,
          taskId: row.id,
          taskTitle: row.title,
        });
      }
    }
    return summaries;
  }

  /**
   * Returns canonical absolute paths of all folders actively mounted on non-archived local tasks.
   * Consumed dynamically by `file-tree`, `editor-sync`, and `git-file-gutter` allowlists.
   */
  function listMountedFolderPaths(): string[] {
    const activeRows = repository.listTasks({ nodeId, includeArchived: false });
    const archivedParentIds = new Set(
      repository
        .listTasks({ nodeId, includeArchived: true, status: 'archived' })
        .filter((row) => !row.parentId)
        .map((row) => row.id),
    );
    const paths = new Set<string>();
    for (const row of activeRows) {
      if (row.status === 'archived') continue;
      if (row.parentId && archivedParentIds.has(row.parentId)) continue;
      for (const rawEntry of row.repos) {
        const trimmed = rawEntry.trim();
        if (!trimmed) continue;
        let candidatePath: string | null = null;
        if (isAbsoluteOrHomeFolderPath(trimmed)) {
          candidatePath = path.resolve(expandHomePath(trimmed, resolvedHomeDir));
        } else if (isLegacyWorkbench) {
          candidatePath = path.join(workbenchRoot, trimmed);
        }
        if (!candidatePath) continue;
        if (isForbiddenMountFolderPath(candidatePath, { homeDir: resolvedHomeDir, fridayDataDir, platform })) {
          continue;
        }
        if (!isExistingDirectorySync(candidatePath)) continue;
        let canonical = candidatePath;
        try {
          canonical = fsSync.realpathSync(candidatePath);
        } catch {
          canonical = candidatePath;
        }
        if (isForbiddenMountFolderPath(canonical, { homeDir: resolvedHomeDir, fridayDataDir, platform })) {
          continue;
        }
        paths.add(candidatePath);
        paths.add(canonical);
      }
    }
    return Array.from(paths);
  }

  /** Normalizes an incoming agent nodeId: empty defaults to this node's permanent `peerId`. */
  function normalizeIncomingAgentNodeId(
    rawAgentNodeId: string | null | undefined,
    _agentId: string,
  ): string {
    const trimmed = rawAgentNodeId?.trim() || '';
    return trimmed || nodeId;
  }

  function normalizeMemberRecord(member: ProjectMemberRecord): ProjectMemberRecord {
    const normalizedAgentNodeId = normalizeIncomingAgentNodeId(member.agentNodeId, member.agentId);
    if (normalizedAgentNodeId === member.agentNodeId) {
      return member;
    }
    return {
      ...member,
      agentNodeId: normalizedAgentNodeId,
    };
  }

  function resolveProjectGroupMembers(projectId: string): ProjectGroupChannelMemberInput[] {
    const activeMembers = agentsRepository.listProjectMembers({
      projectNodeId: nodeId,
      projectId,
      includeUnbound: false,
    });
    if (activeMembers.length === 0) return [];
    return activeMembers.map((rawMember) => {
      const member = normalizeMemberRecord(rawMember);
      const sessionId = member.agent?.sessionId?.trim() || null;
      const matchedTaskId = member.agent?.isCoordinator ? PINNED_FRIDAY_TASK_ID : null;
      return {
        agentId: member.agentId,
        agentNodeId: member.agentNodeId,
        memberRole: member.memberRole,
        taskId: matchedTaskId,
        sessionId,
        // Leave missing fields to the authoritative remote mirror in group chat.
        name: member.agent?.name,
        isCoordinator: member.agent?.isCoordinator,
        avatarPokemonId: member.agent?.avatarPokemonId ?? null,
      };
    });
  }

  async function syncProjectGroupChat(
    taskId: string,
    syncOptions?: {
      onlyIfExists?: boolean;
      systemNotice?: string | null;
      announceOnCreate?: boolean;
    },
  ): Promise<{ channel: GroupChannelSummary | null; created: boolean } | null> {
    const syncHandler = options.getSyncProjectGroupChannel?.() ?? null;
    const ensureHandler = options.getEnsureProjectGroupChannel?.() ?? null;
    if (!syncHandler && !ensureHandler) {
      return null;
    }

    const safeId = assertValidTaskId(taskId);
    const task = repository.getTask(safeId, nodeId);
    if (!task || task.parentId || task.id === PINNED_FRIDAY_TASK_ID) {
      return null;
    }

    const members = resolveProjectGroupMembers(task.id);
    if (!syncOptions?.onlyIfExists && members.length === 0) {
      return null;
    }

    try {
      if (syncHandler) {
        return await syncHandler({
          projectId: task.id,
          projectNodeId: task.nodeId,
          projectTitle: task.title,
          avatar: task.avatar ?? null,
          projectStatus: task.status,
          members,
          onlyIfExists: syncOptions?.onlyIfExists,
          systemNotice: syncOptions?.systemNotice,
          announceOnCreate: syncOptions?.announceOnCreate,
        });
      }
      if (syncOptions?.onlyIfExists) {
        return null;
      }
      return await ensureHandler!({
        projectId: task.id,
        projectNodeId: task.nodeId,
        projectTitle: task.title,
        avatar: task.avatar ?? null,
        projectStatus: task.status,
        members,
        systemNotice: syncOptions?.systemNotice,
        announceOnCreate: syncOptions?.announceOnCreate,
      });
    } catch (error) {
      console.warn(
        `[WARN] Failed to sync project group chat for "${safeId}":`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  }

  async function backfillActiveProjectGroupChats(): Promise<BackfillActiveProjectGroupChatsResult> {
    const syncHandler = options.getSyncProjectGroupChannel?.() ?? null;
    const ensureHandler = options.getEnsureProjectGroupChannel?.() ?? null;
    if (!syncHandler && !ensureHandler) {
      return { checkedProjects: 0, createdChannels: [], syncedChannels: [] };
    }

    const activeTasks = repository.listTasks({ nodeId, includeArchived: false });
    const topLevelProjects = activeTasks.filter(
      (task) => !task.parentId && task.id !== PINNED_FRIDAY_TASK_ID && task.status !== 'archived',
    );
    const createdChannels: string[] = [];
    const syncedChannels: string[] = [];

    for (const project of topLevelProjects) {
      const members = resolveProjectGroupMembers(project.id);
      if (members.length === 0) continue;
      try {
        const result = syncHandler
          ? await syncHandler({
              projectId: project.id,
              projectNodeId: project.nodeId,
              projectTitle: project.title,
              avatar: project.avatar ?? null,
              projectStatus: project.status,
              members,
              onlyIfExists: false,
              announceOnCreate: false,
              systemNotice: null,
            })
          : await ensureHandler!({
              projectId: project.id,
              projectNodeId: project.nodeId,
              projectTitle: project.title,
              avatar: project.avatar ?? null,
              projectStatus: project.status,
              members,
              announceOnCreate: false,
              systemNotice: null,
            });
        if (result.channel) {
          syncedChannels.push(result.channel.id);
          if (result.created) {
            createdChannels.push(result.channel.id);
          }
        }
      } catch (error) {
        console.warn(
          `[WARN] Failed to backfill project group chat for "${project.id}":`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return {
      checkedProjects: topLevelProjects.length,
      createdChannels,
      syncedChannels,
    };
  }

  function resolveTaskDir(taskId: string): string {
    const safeId = assertValidTaskId(taskId);
    const resolved = path.resolve(tasksRoot, safeId);
    const normalizedRoot = `${path.resolve(tasksRoot)}${path.sep}`;
    if (!resolved.startsWith(normalizedRoot)) {
      throw new AppError('Task path outside tasks root', { code: 'INVALID_TASK_ID', statusCode: 400 });
    }
    return resolved;
  }

  function resolveParentTaskDir(parentId: string): string {
    const parentRow = repository.getTask(parentId, nodeId);
    const parentDir = parentRow?.taskDir?.trim();
    return parentDir || resolveTaskDir(parentId);
  }

  /**
   * Resolves the effective directory for a task row:
   * - Top-level projects own `tasks/<id>` (or their recorded `taskDir`).
   * - Subtasks (`parentId` non-empty) reuse their parent project's `taskDir`; if a legacy
   *   subtask's stored `taskDir` points to a standalone directory that no longer exists on disk,
   *   automatically fall back to the parent project's `taskDir`.
   */
  function resolveEffectiveTaskDir(
    row: Pick<WorkbenchTaskDbRecord, 'id' | 'parentId' | 'taskDir'>,
  ): string {
    const rawDir = row.taskDir?.trim();
    if (row.parentId) {
      if (rawDir && fsSync.existsSync(rawDir)) {
        return rawDir;
      }
      return resolveParentTaskDir(row.parentId);
    }
    return rawDir || resolveTaskDir(row.id);
  }

  // Only the owning node's ordinary project directory may receive a shared document.
  // Do not write through links or expose redirected personal memory as a project document.
  async function ensureProjectMemory(row: WorkbenchTaskDbRecord, taskDir: string): Promise<boolean> {
    if (row.parentId || row.id === PINNED_FRIDAY_TASK_ID) return true;
    if (row.nodeId !== nodeId) return false;
    try {
      if (path.resolve(taskDir) !== resolveTaskDir(row.id)) return false;
      if (!(await fs.lstat(tasksRoot)).isDirectory()) return false;
      const dir = await fs.lstat(taskDir).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        await fs.mkdir(taskDir, { recursive: true });
        return fs.lstat(taskDir);
      });
      if (!dir.isDirectory()) return false;
      const memoryPath = path.join(taskDir, 'memory.md');
      const existing = await fs.lstat(memoryPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (existing) return existing.isFile();
      await writeFileIfMissing(memoryPath, PROJECT_MEMORY_TEMPLATE);
      return true;
    } catch (error) {
      // A read-only legacy folder must not prevent listing other projects. Retry on next access.
      console.warn(`[WARN] Unable to create project memory for "${row.id}"`, error);
      return false;
    }
  }

  async function listTaskFiles(taskDir: string, includeMemory: boolean): Promise<TaskFileItem[]> {
    const files: TaskFileItem[] = [];
    const entries = await fs.readdir(taskDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.name.startsWith('.') || (!includeMemory && entry.name === 'memory.md')) continue;
      const fullPath = path.join(taskDir, entry.name);
      if (entry.isFile()) {
        files.push({ name: entry.name, path: fullPath, relativePath: entry.name });
      } else if (entry.isDirectory() && entry.name === 'sandbox') {
        const sandboxEntries = await fs.readdir(fullPath, { withFileTypes: true }).catch(() => []);
        for (const sub of sandboxEntries) {
          if (!sub.isFile() || sub.name.startsWith('.')) continue;
          const subPath = path.join(fullPath, sub.name);
          files.push({ name: sub.name, path: subPath, relativePath: `sandbox/${sub.name}` });
        }
      }
    }
    files.sort((a, b) => {
      if (a.relativePath === 'AGENTS.md') return -1;
      if (b.relativePath === 'AGENTS.md') return 1;
      if (a.relativePath === 'README.md') return -1;
      if (b.relativePath === 'README.md') return 1;
      return a.relativePath.localeCompare(b.relativePath);
    });
    return files;
  }

  /**
   * Ensures the task directory exists. Only pinned `_friday` auto-generates `tasks/_friday/AGENTS.md`;
   * ordinary projects (`id !== '_friday'`) manage only project docs (`README.md` / `memory.md` / `SUMMARY.md`)
   * because personal `AGENTS.md` now lives under `workbench/agents/<agentId>/`.
   * Never deletes or overwrites any existing `AGENTS.md` on disk.
   */
  async function ensureTaskAgentsFile(task: { id: string; title: string; description?: string; taskDir: string }): Promise<boolean> {
    await fs.mkdir(task.taskDir, { recursive: true });
    if (task.id === PINNED_FRIDAY_TASK_ID) {
      const content = buildFridayAgentsTemplate({
        workbenchRoot,
        serverPort: options.serverPort,
        platform: options.platform,
      });
      return writeFileIfMissing(path.join(task.taskDir, 'AGENTS.md'), content);
    }
    return false;
  }

  function buildLivePtyBySessionMap(): Map<string, ManagedPtyStatusSnapshot> {
    const map = new Map<string, ManagedPtyStatusSnapshot>();
    for (const snap of listAllPtySnapshots()) {
      if (!snap.sessionId || snap.provider === 'plain-shell') continue;
      const key = snap.sessionId.trim().toLowerCase();
      const existing = map.get(key);
      if (!existing || (!existing.alive && snap.alive)) {
        map.set(key, snap);
      }
    }
    return map;
  }

  function enrichMembersWithLivePty(
    members: ProjectMemberRecord[],
    ptyBySession: Map<string, ManagedPtyStatusSnapshot>,
  ): ProjectMemberRecord[] {
    return members.map((rawMember) => {
      const member = normalizeMemberRecord(rawMember);
      if (!member.agent) return member;
      const pty = member.agent.sessionId
        ? ptyBySession.get(member.agent.sessionId.toLowerCase())
        : undefined;
      return {
        ...member,
        agent: {
          ...member.agent,
          alive: pty?.alive ?? false,
          busy: pty?.busy ?? false,
        },
      };
    });
  }

  function safeListMembersForTask(
    taskId: string,
    ptyBySession: Map<string, ManagedPtyStatusSnapshot>,
    preloaded?: Map<string, ProjectMemberRecord[]>,
  ): ProjectMemberRecord[] {
    if (preloaded) {
      return enrichMembersWithLivePty(preloaded.get(taskId) ?? [], ptyBySession);
    }
    try {
      return enrichMembersWithLivePty(
        agentsRepository.listProjectMembers({ projectNodeId: nodeId, projectId: taskId, includeUnbound: false }),
        ptyBySession,
      );
    } catch {
      return [];
    }
  }

  async function hydrateTaskRecord(
    row: WorkbenchTaskDbRecord,
    readOptions?: {
      membersByProject?: Map<string, ProjectMemberRecord[]>;
      ptyBySession?: Map<string, ManagedPtyStatusSnapshot>;
    },
  ): Promise<WorkbenchTaskRecord> {
    const taskDir = resolveEffectiveTaskDir(row);
    const readmePath = path.join(taskDir, 'README.md');
    const includeMemory = await ensureProjectMemory(row, taskDir);
    const files = await listTaskFiles(taskDir, includeMemory);

    const ptyBySession = readOptions?.ptyBySession ?? buildLivePtyBySessionMap();
    const members = safeListMembersForTask(row.id, ptyBySession, readOptions?.membersByProject);

    const hydratedAssigneeAgentId = row.assigneeAgentId ?? null;
    const hydratedAssigneeNodeId = hydratedAssigneeAgentId
      ? normalizeIncomingAgentNodeId(row.assigneeNodeId ?? row.nodeId, hydratedAssigneeAgentId)
      : null;

    return {
      id: row.id,
      nodeId: row.nodeId,
      title: row.title,
      ...(row.parentId ? { parentId: row.parentId } : {}),
      status: row.status,
      priority: row.priority,
      sortOrder: row.sortOrder,
      description: row.description,
      avatar: row.avatar ?? null,
      avatarPokemonId: row.avatarPokemonId,
      assigneeAgentId: hydratedAssigneeAgentId,
      assigneeNodeId: hydratedAssigneeNodeId,
      repos: row.repos,
      folders: resolveTaskFolders(row.repos, row.nodeId),
      sessions: [],
      members,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      checklist: row.checklist,
      checklistItems: row.checklistItems,
      artifacts: row.artifacts,
      taskDir,
      readmePath,
      files,
    };
  }

  async function readTask(taskId: string): Promise<WorkbenchTaskRecord | null> {
    const safeId = assertValidTaskId(taskId);
    const row = repository.getTask(safeId, nodeId);
    if (!row) return null;
    return hydrateTaskRecord(row);
  }

  async function validateParentIdForWrite(
    taskId: string,
    rawParentId: string | null | undefined,
    isExistingTask: boolean,
  ): Promise<string | undefined> {
    if (rawParentId === null || rawParentId === undefined) {
      return undefined;
    }
    const candidate = rawParentId.trim();
    if (!candidate) {
      return undefined;
    }
    if (taskId === PINNED_FRIDAY_TASK_ID) {
      throw new AppError('Pinned task "_friday" cannot be a subtask', {
        code: 'INVALID_PARENT_TASK',
        statusCode: 400,
      });
    }
    if (candidate === taskId) {
      throw new AppError('Task cannot be its own parent', {
        code: 'INVALID_PARENT_TASK',
        statusCode: 400,
      });
    }
    if (candidate === PINNED_FRIDAY_TASK_ID) {
      throw new AppError('Cannot attach subtasks under "_friday"', {
        code: 'INVALID_PARENT_TASK',
        statusCode: 400,
      });
    }
    if (!isValidTaskId(candidate) || candidate.includes('..')) {
      throw new AppError(`Invalid parent task ID "${candidate}"`, {
        code: 'INVALID_PARENT_TASK',
        statusCode: 400,
      });
    }

    const parent = repository.getTask(candidate, nodeId);
    if (!parent) {
      throw new AppError(`Parent task "${candidate}" not found`, {
        code: 'INVALID_PARENT_TASK',
        statusCode: 400,
      });
    }
    if (parent.parentId) {
      throw new AppError('Only 1 level of subtask nesting is supported', {
        code: 'INVALID_PARENT_TASK',
        statusCode: 400,
      });
    }

    if (isExistingTask && repository.hasChildTasks(taskId, nodeId)) {
      throw new AppError('A task that already has subtasks cannot become a subtask', {
        code: 'INVALID_PARENT_TASK',
        statusCode: 400,
      });
    }

    return candidate;
  }

  async function listAvailableRepos(): Promise<WorkbenchRepoInfo[]> {
    // In fresh `~/.friday` mode, `workbenchRoot` is FRIDAY's internal data directory and MUST NOT
    // be scanned as a business-repo container (avoids leaking `quota-accounts`, `backups`, `logs`, etc.).
    if (!isLegacyWorkbench) {
      return [];
    }
    const entries = await fs.readdir(workbenchRoot, { withFileTypes: true }).catch(() => []);
    const repos: WorkbenchRepoInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name === 'tasks' || entry.name === 'agents' || entry.name === 'node_modules') continue;
      const fullPath = path.join(workbenchRoot, entry.name);
      repos.push({
        name: entry.name,
        path: fullPath,
        projectId: resolveRepoProjectId(fullPath),
      });
    }
    repos.sort((a, b) => a.name.localeCompare(b.name));
    return repos;
  }

  async function listTasksPayload(queryOptions: ListTasksQueryOptions = {}): Promise<TasksListPayload> {
    const rawDbRows = repository.listTasks({
      nodeId,
      includeArchived: queryOptions.includeArchived,
      status: queryOptions.status,
      parentId: queryOptions.parentId,
      assigneeAgentId: queryOptions.assigneeAgentId,
      assigneeNodeId: queryOptions.assigneeNodeId
        ? normalizeIncomingAgentNodeId(queryOptions.assigneeNodeId, queryOptions.assigneeAgentId ?? '')
        : undefined,
      query: queryOptions.query,
    });

    // When listing active tasks (`includeArchived` falsy, no explicit `parentId`), hide subtasks
    // belonging to archived parent projects instead of letting orphan-link validation strip their
    // `parentId` and promote them into fake top-level projects.
    let dbRows = rawDbRows;
    if (!queryOptions.includeArchived && queryOptions.parentId === undefined) {
      const archivedRows = repository.listTasks({
        nodeId,
        includeArchived: true,
        status: 'archived',
      });
      const archivedParentIds = new Set(
        archivedRows.filter((row) => !row.parentId).map((row) => row.id),
      );
      if (archivedParentIds.size > 0) {
        dbRows = rawDbRows.filter((row) => !row.parentId || !archivedParentIds.has(row.parentId));
      }
    }

    const ptyBySession = buildLivePtyBySessionMap();
    let membersByProject: Map<string, ProjectMemberRecord[]> | undefined;
    try {
      membersByProject = agentsRepository.listProjectMembersByNode({
        projectNodeId: nodeId,
        includeUnbound: false,
      });
    } catch {
      membersByProject = new Map();
    }
    const hydratedTasks = await Promise.all(
      dbRows.map((row) => hydrateTaskRecord(row, { membersByProject, ptyBySession })),
    );

    // Only degrade orphaned parentId when listing the full non-filtered tree.
    const shouldValidateParentLinks = queryOptions.parentId === undefined && !queryOptions.query && !queryOptions.status;
    const byId = new Map(hydratedTasks.map((task) => [task.id, task]));
    const tasks: WorkbenchTaskRecord[] = shouldValidateParentLinks
      ? hydratedTasks.map((task) => {
          if (!task.parentId) return task;
          const parent = byId.get(task.parentId);
          if (!parent || parent.id === task.id || parent.id === PINNED_FRIDAY_TASK_ID || parent.parentId) {
            const { parentId: _dropped, ...topLevel } = task;
            return topLevel;
          }
          return task;
        })
      : hydratedTasks;

    const priorityWeight: Record<TaskPriority, number> = { high: 0, medium: 1, low: 2 };
    const allTasks: WorkbenchTaskRecord[] = [...tasks];

    // Local-First replicated mirror read for paired remote peers (online & offline, zero HTTP fan-out).
    const requestedNodeId = queryOptions.nodeId?.trim();
    const shouldIncludeRemote = Boolean(
      syncService
      && (queryOptions.scope === 'all' || (requestedNodeId && requestedNodeId !== nodeId)),
    );
    if (shouldIncludeRemote && syncService) {
      // B30: Include direct paired peers AND active 2-hop relay peers in `replicated_nodes`.
      const visiblePeerSet = new Set<string>();
      for (const rn of nodesService?.listStoredRemoteNodes() ?? []) {
        const pid = (rn.peerId || rn.id || '').trim();
        if (pid && pid !== nodeId) visiblePeerSet.add(pid);
      }
      for (const repNode of syncService.repository.listReplicatedNodes()) {
        const pid = repNode.peerId?.trim();
        if (pid && pid !== nodeId) visiblePeerSet.add(pid);
      }
      const visibleRemotePeers = [...visiblePeerSet];
      const targetRemotePeers = requestedNodeId && requestedNodeId !== nodeId
        ? visibleRemotePeers.filter((pid) => pid === requestedNodeId)
        : visibleRemotePeers;
      if (targetRemotePeers.length > 0) {
        const repTasks = syncService.repository.listReplicatedTasks({
          ownerPeerIds: targetRemotePeers,
          includeArchived: queryOptions.includeArchived,
        });
        const repSubtasks = syncService.repository.listReplicatedSubtasks({
          ownerPeerIds: targetRemotePeers,
        });
        const repMembers = syncService.repository.listReplicatedTaskMembers();
        const repAgents = syncService.repository.listReplicatedAgents({ includeArchived: true });
        const agentsByKey = new Map(repAgents.map((a) => [`${a.ownerPeerId}\0${a.agentId}`, a]));
        const activeParentKeys = new Set(repTasks.map((t) => `${t.ownerPeerId}\0${t.taskId}`));
        const qLower = queryOptions.query?.trim().toLowerCase() || '';

        const remoteHydrated: WorkbenchTaskRecord[] = [];
        for (const rt of repTasks) {
          if (queryOptions.parentId !== undefined && queryOptions.parentId !== null) continue;
          if (queryOptions.status && rt.status !== queryOptions.status) continue;
          if (queryOptions.assigneeAgentId && rt.assigneeAgentId !== queryOptions.assigneeAgentId) continue;
          if (qLower && !rt.title.toLowerCase().includes(qLower) && !rt.taskId.toLowerCase().includes(qLower)) continue;
          remoteHydrated.push(hydrateReplicatedRemoteTask(rt, repMembers, agentsByKey));
        }
        for (const rs of repSubtasks) {
          if (!queryOptions.includeArchived && !activeParentKeys.has(`${rs.ownerPeerId}\0${rs.parentTaskId}`)) continue;
          if (queryOptions.parentId !== undefined && rs.parentTaskId !== queryOptions.parentId) continue;
          if (queryOptions.status && rs.status !== queryOptions.status) continue;
          if (queryOptions.assigneeAgentId && rs.assigneeAgentId !== queryOptions.assigneeAgentId) continue;
          if (qLower && !rs.title.toLowerCase().includes(qLower) && !rs.subtaskId.toLowerCase().includes(qLower)) continue;
          remoteHydrated.push(hydrateReplicatedRemoteSubtask(rs));
        }
        if (requestedNodeId && requestedNodeId !== nodeId) {
          allTasks.length = 0;
        }
        allTasks.push(...remoteHydrated);
      } else if (requestedNodeId && requestedNodeId !== nodeId) {
        allTasks.length = 0;
      }
    }

    allTasks.sort((a, b) => {
      if (a.id === PINNED_FRIDAY_TASK_ID && a.nodeId === nodeId) return -1;
      if (b.id === PINNED_FRIDAY_TASK_ID && b.nodeId === nodeId) return 1;
      const orderDiff = (a.sortOrder ?? 0) - (b.sortOrder ?? 0);
      if (orderDiff !== 0) return orderDiff;
      return priorityWeight[a.priority] - priorityWeight[b.priority] || b.updatedAt.localeCompare(a.updatedAt);
    });

    return {
      workbenchRoot,
      workbenchProjectId: isLegacyWorkbench
        ? ensureWorkbenchProject(workbenchRoot)
        : ensureWorkbenchProject(tasksRoot),
      isLegacyWorkbench,
      tasksRoot,
      agentsRoot,
      mountedFolders: listMountedFolderSummaries(),
      tasks: allTasks,
      availableRepos: await listAvailableRepos(),
    };
  }

  async function openFolderTask(input: OpenFolderTaskInput): Promise<OpenFolderTaskResult> {
    const { canonicalPath } = await validateMountableFolderPath(input.folderPath);
    const targetKey = normalizeFolderPathKey(canonicalPath, platform);

    // Deduplicate by canonical `realpath` across active top-level projects on this node.
    const activeRows = repository.listTasks({ nodeId, includeArchived: false });
    for (const row of activeRows) {
      if (row.parentId || row.id === PINNED_FRIDAY_TASK_ID || row.status === 'archived') continue;
      for (const repoEntry of row.repos) {
        const trimmed = repoEntry.trim();
        if (!trimmed) continue;
        let candidatePath: string | null = null;
        if (isAbsoluteOrHomeFolderPath(trimmed)) {
          candidatePath = path.resolve(expandHomePath(trimmed, resolvedHomeDir));
        } else if (isLegacyWorkbench) {
          candidatePath = path.join(workbenchRoot, trimmed);
        }
        if (!candidatePath) continue;
        let resolvedCandidate = candidatePath;
        try {
          resolvedCandidate = await fs.realpath(candidatePath);
        } catch {
          resolvedCandidate = candidatePath;
        }
        if (normalizeFolderPathKey(resolvedCandidate, platform) === targetKey) {
          const existingTask = await hydrateTaskRecord(row);
          return {
            ok: true,
            created: false,
            task: existingTask,
          };
        }
      }
    }

    const folderName = path.basename(canonicalPath) || 'project';
    const title = input.title?.trim() || folderName;
    const task = await createTask({
      title,
      repos: [canonicalPath],
      status: 'in_progress',
    });

    return {
      ok: true,
      created: true,
      task,
    };
  }

  async function createTask(input: CreateTaskInput): Promise<WorkbenchTaskRecord> {
    const title = input.title.trim();
    if (!title) {
      throw new AppError('Task title is required', { code: 'INVALID_TASK_TITLE', statusCode: 400 });
    }

    await fs.mkdir(tasksRoot, { recursive: true });
    let id = input.id?.trim() ? assertValidTaskId(input.id) : slugifyTaskId(title);
    if (!input.id?.trim() && repository.hasTask(id, nodeId)) {
      id = `${id}-${Date.now().toString(36).slice(-4)}`;
    }
    if (repository.hasTask(id, nodeId)) {
      throw new AppError(`Task "${id}" already exists`, { code: 'TASK_ALREADY_EXISTS', statusCode: 409 });
    }

    const parentId = await validateParentIdForWrite(id, input.parentId, false);
    const now = new Date().toISOString();
    const status = normalizeStatus(input.status, 'in_progress');
    const priority = normalizePriority(input.priority, 'medium');
    const repos = await validateReposForWrite(input.repos);
    const description = (input.description ?? input.goal ?? '').trim();
    const avatar = normalizeProjectAvatar(input.avatar) ?? null;
    // Subtasks reuse their parent project's directory instead of creating standalone empty folders under `tasks/`.
    const taskDir = parentId ? resolveParentTaskDir(parentId) : resolveTaskDir(id);

    const cleanAssigneeAgentId = input.assigneeAgentId?.trim() || null;
    const cleanAssigneeNodeId = cleanAssigneeAgentId
      ? normalizeIncomingAgentNodeId(input.assigneeNodeId, cleanAssigneeAgentId)
      : null;

    const createdRow = repository.createTask({
      id,
      nodeId,
      title,
      parentId: parentId ?? null,
      status,
      priority,
      sortOrder: input.sortOrder ?? 0,
      description,
      avatar,
      avatarPokemonId: input.avatarPokemonId ?? null,
      assigneeAgentId: cleanAssigneeAgentId,
      assigneeNodeId: cleanAssigneeNodeId,
      taskDir,
      repos,
      checklistItems: input.checklist?.map((item, idx) => ({
        text: item.text,
        done: Boolean(item.done),
        sortOrder: idx,
      })),
      createdAt: now,
      updatedAt: now,
    });

    if (Array.isArray(input.members) && input.members.length > 0) {
      for (const member of input.members) {
        const agentId = member.agentId?.trim();
        if (!agentId) continue;
        const agentNodeId = normalizeIncomingAgentNodeId(member.agentNodeId, agentId);
        agentsRepository.bindProjectMember({
          projectNodeId: nodeId,
          projectId: id,
          agentId,
          agentNodeId,
          memberRole: member.memberRole?.trim() || 'member',
        });
      }
    }

    // Only top-level projects create a standalone folder under `tasks/`;
    // subtasks share their parent project's directory without creating empty shell folders.
    if (!parentId) {
      await ensureTaskAgentsFile({ id, title, description, taskDir });
    }

    const created = await hydrateTaskRecord(createdRow);
    const emittedOps: SyncOpRecord[] = [];
    let syncedChannelId: string | null = null;
    if (Array.isArray(input.members) && input.members.length > 0) {
      for (const member of input.members) {
        const agentId = member.agentId?.trim();
        if (!agentId) continue;
        const agentNodeId = normalizeIncomingAgentNodeId(member.agentNodeId, agentId);
        const mOp = emitMemberSyncOp({
          projectId: id,
          agentOwnerPeerId: agentNodeId,
          agentId,
          memberRole: member.memberRole?.trim() || 'member',
        });
        if (mOp) emittedOps.push(mOp);
      }
      broadcast({ type: 'agents_updated' });
      if (!parentId && id !== PINNED_FRIDAY_TASK_ID) {
        const syncRes = await syncProjectGroupChat(id, {
          onlyIfExists: false,
          announceOnCreate: true,
        });
        syncedChannelId = syncRes?.channel?.id ?? null;
      }
    }
    const taskOp = emitTaskUpsertSyncOp(created, syncedChannelId);
    if (taskOp) {
      lastEmittedSyncOps.set(id, [taskOp, ...emittedOps]);
    }
    broadcast({ type: 'tasks_updated', taskId: id });
    return created;
  }

  async function updateTask(taskId: string, patch: UpdateTaskInput): Promise<WorkbenchTaskRecord> {
    const safeId = assertValidTaskId(taskId);
    const existing = repository.getTask(safeId, nodeId);
    if (!existing) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }

    const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
    if (!nextTitle) {
      throw new AppError('Task title cannot be empty', { code: 'INVALID_TASK_TITLE', statusCode: 400 });
    }

    const nextParentId = patch.parentId !== undefined
      ? await validateParentIdForWrite(existing.id, patch.parentId, true)
      : existing.parentId;
    const nextAvatar = patch.avatar !== undefined
      ? (normalizeProjectAvatar(patch.avatar) ?? null)
      : (existing.avatar ?? null);

    let nextTaskDir: string | undefined;
    if (nextParentId) {
      const currentDir = existing.taskDir?.trim() || '';
      const parentChanged = nextParentId !== existing.parentId;
      const previousParentDir = existing.parentId ? resolveParentTaskDir(existing.parentId) : null;
      const pointsToMissingLegacyDir = !currentDir || !fsSync.existsSync(currentDir);
      if (
        pointsToMissingLegacyDir
        || (parentChanged && previousParentDir !== null && path.resolve(currentDir) === path.resolve(previousParentDir))
      ) {
        nextTaskDir = resolveParentTaskDir(nextParentId);
      }
    } else if (existing.parentId) {
      // Promoted from subtask to top-level project: allocate its own directory if it was sharing parent's dir.
      const ownDir = resolveTaskDir(existing.id);
      if (existing.taskDir?.trim() !== ownDir) {
        nextTaskDir = ownDir;
      }
    }

    const nextDescription = patch.description !== undefined ? patch.description.trim() : existing.description;
    const nextStatus = patch.status !== undefined ? normalizeStatus(patch.status, existing.status) : existing.status;
    const newlyArchived = existing.status !== 'archived' && nextStatus === 'archived';
    const nowIso = new Date().toISOString();

    if (newlyArchived) {
      agentsRepository.unbindAllProjectMembers({
        projectNodeId: nodeId,
        projectId: existing.id,
        unboundAt: nowIso,
      });
    }

    const nextAssigneeAgentId = patch.assigneeAgentId !== undefined
      ? (patch.assigneeAgentId?.trim() || null)
      : existing.assigneeAgentId;
    const nextAssigneeNodeId = !nextAssigneeAgentId
      ? null
      : patch.assigneeNodeId !== undefined
        ? normalizeIncomingAgentNodeId(patch.assigneeNodeId, nextAssigneeAgentId)
        : (patch.assigneeAgentId !== undefined && nextAssigneeAgentId !== existing.assigneeAgentId)
          ? nodeId
          : normalizeIncomingAgentNodeId(existing.assigneeNodeId ?? nodeId, nextAssigneeAgentId);

    const validatedRepos = patch.repos !== undefined
      ? await validateReposForWrite(patch.repos, existing.repos)
      : undefined;

    const updatedRow = repository.updateTask(
      existing.id,
      {
        title: nextTitle,
        parentId: nextParentId ?? null,
        status: nextStatus,
        priority: patch.priority !== undefined ? normalizePriority(patch.priority, existing.priority) : existing.priority,
        sortOrder: patch.sortOrder !== undefined ? patch.sortOrder : existing.sortOrder,
        description: nextDescription,
        avatar: nextAvatar,
        avatarPokemonId: patch.avatarPokemonId !== undefined ? patch.avatarPokemonId : existing.avatarPokemonId,
        assigneeAgentId: nextAssigneeAgentId,
        assigneeNodeId: nextAssigneeNodeId,
        ...(nextTaskDir !== undefined ? { taskDir: nextTaskDir } : {}),
        repos: validatedRepos,
        updatedAt: nowIso,
      },
      nodeId,
    );

    if (!nextParentId && nextTaskDir) {
      await ensureTaskAgentsFile({
        id: existing.id,
        title: nextTitle,
        description: nextDescription,
        taskDir: nextTaskDir,
      });
    }

    const updated = await hydrateTaskRecord(updatedRow!);
    emitTaskUpsertSyncOp(updated);
    broadcast({ type: 'tasks_updated', taskId: existing.id });
    if (newlyArchived) {
      broadcast({ type: 'agents_updated' });
    }
    const titleChanged = patch.title !== undefined && nextTitle !== existing.title;
    const avatarChanged = patch.avatar !== undefined && nextAvatar !== (existing.avatar ?? null);
    const statusChanged = patch.status !== undefined && updated.status !== existing.status;
    if ((titleChanged || avatarChanged || statusChanged) && !updated.parentId && updated.id !== PINNED_FRIDAY_TASK_ID) {
      await syncProjectGroupChat(existing.id, { onlyIfExists: true });
    }
    return updated;
  }

  async function renameSession(
    taskId: string,
    sessionId: string,
    label: string,
    provider?: LLMProvider,
  ): Promise<RenameTaskSessionResult> {
    const cleanSessionId = sessionId.trim();
    if (!cleanSessionId) {
      throw new AppError('Session ID is required', { code: 'INVALID_SESSION_ID', statusCode: 400 });
    }
    if (provider !== undefined && !VALID_PROVIDERS.has(provider)) {
      throw new AppError(`Invalid provider "${String(provider)}"`, { code: 'INVALID_PROVIDER', statusCode: 400 });
    }

    const existing = await readTask(taskId);
    if (!existing) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }

    let matchedProvider: LLMProvider | null = null;
    try {
      const matchedAgent = provider
        ? agentsRepository.getAgentBySession(provider, cleanSessionId, nodeId)
        : agentsRepository
            .listAgents({ nodeId, includeArchived: true })
            .find((a) => a.sessionId?.trim().toLowerCase() === cleanSessionId.toLowerCase()) ?? null;
      if (matchedAgent && VALID_PROVIDERS.has(matchedAgent.provider as LLMProvider)) {
        matchedProvider = matchedAgent.provider as LLMProvider;
      }
    } catch {
      // Isolated unit tests may not initialize workbench_agents.
    }

    let sessionRow: ReturnType<typeof sessionsDb.getSessionById> | null = null;
    try {
      sessionRow = sessionsDb.getSessionById(cleanSessionId) ?? sessionsDb.getSessionByProviderSessionId(cleanSessionId);
      if (!matchedProvider && sessionRow && VALID_PROVIDERS.has(sessionRow.provider as LLMProvider)) {
        if (!provider || sessionRow.provider === provider) {
          matchedProvider = sessionRow.provider as LLMProvider;
        }
      }
    } catch {
      // Unit tests may exercise tasks.service without an initialized sessions table.
    }

    if (!matchedProvider) {
      throw new AppError(`Session "${cleanSessionId}" not found in task "${taskId}"`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const trimmedLabel = label.trim();
    if (trimmedLabel && sessionRow) {
      try {
        sessionsDb.updateSessionCustomName(sessionRow.session_id, trimmedLabel);
      } catch {
        // Non-fatal in isolated tests.
      }
    }

    const nativeSync = await syncNativeTitle({
      provider: matchedProvider,
      sessionId: cleanSessionId,
      title: trimmedLabel,
    });

    broadcast({ type: 'tasks_updated', taskId: existing.id });
    return {
      task: existing,
      nativeSync,
    };
  }

  async function addChecklistItem(
    taskId: string,
    input: { text: string; done?: boolean; sortOrder?: number },
  ): Promise<{ item: TaskChecklistItem; task: WorkbenchTaskRecord }> {
    const safeId = assertValidTaskId(taskId);
    const text = input.text.trim();
    if (!text) {
      throw new AppError('Checklist item text is required', { code: 'INVALID_CHECKLIST_ITEM', statusCode: 400 });
    }
    const item = repository.addChecklistItem(safeId, { text, done: input.done, sortOrder: input.sortOrder }, nodeId);
    if (!item) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    const task = (await readTask(safeId))!;
    broadcast({ type: 'tasks_updated', taskId: safeId });
    return { item, task };
  }

  async function updateChecklistItem(
    taskId: string,
    itemId: number,
    patch: { text?: string; done?: boolean; sortOrder?: number },
  ): Promise<{ item: TaskChecklistItem; task: WorkbenchTaskRecord }> {
    const safeId = assertValidTaskId(taskId);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      throw new AppError('Valid checklist item ID is required', { code: 'INVALID_CHECKLIST_ITEM', statusCode: 400 });
    }
    if (patch.text !== undefined && !patch.text.trim()) {
      throw new AppError('Checklist item text cannot be empty', { code: 'INVALID_CHECKLIST_ITEM', statusCode: 400 });
    }
    const item = repository.updateChecklistItem(safeId, itemId, patch, nodeId);
    if (!item) {
      throw new AppError(`Checklist item #${itemId} not found in task "${taskId}"`, {
        code: 'CHECKLIST_ITEM_NOT_FOUND',
        statusCode: 404,
      });
    }
    const task = (await readTask(safeId))!;
    broadcast({ type: 'tasks_updated', taskId: safeId });
    return { item, task };
  }

  async function deleteChecklistItem(
    taskId: string,
    itemId: number,
  ): Promise<{ deleted: boolean; itemId: number; task: WorkbenchTaskRecord }> {
    const safeId = assertValidTaskId(taskId);
    if (!Number.isInteger(itemId) || itemId <= 0) {
      throw new AppError('Valid checklist item ID is required', { code: 'INVALID_CHECKLIST_ITEM', statusCode: 400 });
    }
    const removed = repository.deleteChecklistItem(safeId, itemId, nodeId);
    if (!removed) {
      throw new AppError(`Checklist item #${itemId} not found in task "${taskId}"`, {
        code: 'CHECKLIST_ITEM_NOT_FOUND',
        statusCode: 404,
      });
    }
    const task = (await readTask(safeId))!;
    broadcast({ type: 'tasks_updated', taskId: safeId });
    return { deleted: true, itemId, task };
  }

  async function addArtifact(
    taskId: string,
    input: { path: string; label?: string },
  ): Promise<{ artifact: TaskArtifact; task: WorkbenchTaskRecord }> {
    const safeId = assertValidTaskId(taskId);
    const artifactPath = input.path.trim();
    if (!artifactPath) {
      throw new AppError('Artifact path is required', { code: 'INVALID_ARTIFACT', statusCode: 400 });
    }
    const artifact = repository.addArtifact(safeId, { path: artifactPath, label: input.label }, nodeId);
    if (!artifact) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    const task = (await readTask(safeId))!;
    broadcast({ type: 'tasks_updated', taskId: safeId });
    return { artifact, task };
  }

  async function deleteArtifact(
    taskId: string,
    artifactId: number,
  ): Promise<{ deleted: boolean; artifactId: number; task: WorkbenchTaskRecord }> {
    const safeId = assertValidTaskId(taskId);
    if (!Number.isInteger(artifactId) || artifactId <= 0) {
      throw new AppError('Valid artifact ID is required', { code: 'INVALID_ARTIFACT', statusCode: 400 });
    }
    const removed = repository.deleteArtifact(safeId, artifactId, nodeId);
    if (!removed) {
      throw new AppError(`Artifact #${artifactId} not found in task "${taskId}"`, {
        code: 'ARTIFACT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const task = (await readTask(safeId))!;
    broadcast({ type: 'tasks_updated', taskId: safeId });
    return { deleted: true, artifactId, task };
  }

  async function listTaskMembers(
    taskId: string,
    options?: { includeUnbound?: boolean },
  ): Promise<ProjectMemberRecord[]> {
    const safeId = assertValidTaskId(taskId);
    if (!repository.hasTask(safeId, nodeId)) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    const ptyBySession = buildLivePtyBySessionMap();
    const members = agentsRepository.listProjectMembers({
      projectNodeId: nodeId,
      projectId: safeId,
      includeUnbound: Boolean(options?.includeUnbound),
    });
    return enrichMembersWithLivePty(members, ptyBySession);
  }

  async function bindTaskMember(
    taskId: string,
    input: TaskMemberBindingInput,
  ): Promise<{ member: ProjectMemberRecord; task: WorkbenchTaskRecord }> {
    const safeId = assertValidTaskId(taskId);
    if (!repository.hasTask(safeId, nodeId)) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    const agentId = input.agentId?.trim() || '';
    if (!agentId) {
      throw new AppError('agentId is required', { code: 'INVALID_AGENT_ID', statusCode: 400 });
    }
    const agentNodeId = normalizeIncomingAgentNodeId(input.agentNodeId, agentId);
    if (agentNodeId === nodeId && !agentsRepository.hasAgent(agentId)) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }

    const existingActiveMembers = agentsRepository.listProjectMembers({
      projectNodeId: nodeId,
      projectId: safeId,
      includeUnbound: false,
    });
    const wasAlreadyActive = existingActiveMembers.some(
      (existingMember) =>
        existingMember.agentId === agentId
        && normalizeIncomingAgentNodeId(existingMember.agentNodeId, existingMember.agentId) === agentNodeId,
    );

    const bound = agentsRepository.bindProjectMember({
      projectNodeId: nodeId,
      projectId: safeId,
      agentId,
      agentNodeId,
      memberRole: input.memberRole?.trim() || 'member',
    });
    const ptyBySession = buildLivePtyBySessionMap();
    const member = enrichMembersWithLivePty([bound], ptyBySession)[0];
    const task = (await readTask(safeId))!;
    const memberOp = emitMemberSyncOp({
      projectId: safeId,
      agentOwnerPeerId: agentNodeId,
      agentId,
      memberRole: member.memberRole || 'member',
      joinedAt: member.joinedAt,
      unboundAt: null,
    });
    if (memberOp) {
      lastEmittedSyncOps.set(safeId, [memberOp]);
    }
    broadcast({ type: 'tasks_updated', taskId: safeId });
    broadcast({ type: 'agents_updated', agentId });
    if (!task.parentId && task.id !== PINNED_FRIDAY_TASK_ID) {
      const displayName = member.agent?.name?.trim() || agentId;
      const syncRes = await syncProjectGroupChat(safeId, {
        onlyIfExists: false,
        announceOnCreate: true,
        systemNotice: wasAlreadyActive ? null : `已将 ${displayName} 加入项目群`,
      });
      const resolvedChannelId = syncRes?.channel?.id ?? options.getFindProjectChannelId?.()?.(nodeId, safeId) ?? '';
      if (resolvedChannelId) {
        emitTaskUpsertSyncOp(task, resolvedChannelId);
      }
      if (!wasAlreadyActive && task.status !== 'archived' && resolvedChannelId) {
        const onNewlyBound = options.getOnProjectMemberNewlyBound?.();
        if (onNewlyBound) {
          void Promise.resolve(
            onNewlyBound({
              projectId: safeId,
              projectTitle: task.title,
              projectDir: task.taskDir,
              repos: task.repos,
              projectChannelId: resolvedChannelId,
              agentId,
              agentNodeId,
              memberRole: member.memberRole || 'member',
            }),
          ).catch((error: unknown) => {
            console.warn(
              `[WARN] Project onboarding wakeup failed for agent "${agentId}" on project "${safeId}":`,
              error instanceof Error ? error.message : String(error),
            );
          });
        }
      }
    }
    return { member, task };
  }

  function snapshotDepartingMember(member: ProjectMemberRecord) {
    const owner = member.agentNodeId;
    const remote = owner !== nodeId ? syncService?.repository.getReplicatedAgent(owner, member.agentId) : null;
    if (remote?.deletedAt) return null;
    // The local join is exact on node + agent. Never substitute a local namesake for a missing mirror.
    const agent = remote ?? member.agent;
    if (!agent || agent.status !== 'active' || agent.isCoordinator !== false) return null;
    const sessionId = ('boundSessionId' in agent ? agent.boundSessionId : agent.sessionId)?.trim();
    if (!sessionId || !agent.provider) return null;
    return {
      agentId: member.agentId, agentNodeId: owner, agentName: agent.name,
      memberRole: member.memberRole, provider: agent.provider, sessionId,
    };
  }

  async function unbindTaskMember(
    taskId: string,
    agentId: string,
    agentNodeId?: string,
  ): Promise<{ removed: boolean; agentId: string; agentNodeId?: string; task: WorkbenchTaskRecord }> {
    const safeId = assertValidTaskId(taskId);
    const project = repository.getTask(safeId, nodeId);
    if (!project) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) {
      throw new AppError('agentId is required', { code: 'INVALID_AGENT_ID', statusCode: 400 });
    }
    const requestedNode = agentNodeId?.trim() ? normalizeIncomingAgentNodeId(agentNodeId, cleanAgentId) : undefined;
    const matches = agentsRepository.listProjectMembers({
      projectNodeId: nodeId, projectId: safeId, includeUnbound: false,
    }).filter((member) => member.agentId === cleanAgentId && (!requestedNode || member.agentNodeId === requestedNode));
    // The repository's unscoped DELETE would otherwise remove all namesakes in a single operation.
    if (matches.length > 1) {
      throw new AppError('同名成员分布在多个节点，请指定成员节点', { code: 'AMBIGUOUS_AGENT_NODE', statusCode: 400 });
    }
    const member = matches[0];
    const normalizedAgentNodeId = member?.agentNodeId ?? requestedNode;
    const onUnbound = options.getOnProjectMemberUnbound?.();
    const departing = onUnbound && member && !project.parentId && project.status !== 'archived'
      && safeId !== PINNED_FRIDAY_TASK_ID ? snapshotDepartingMember(member) : null;
    const displayName = departing?.agentName || member?.agent?.name?.trim() || cleanAgentId;
    const removed = Boolean(member) && agentsRepository.unbindProjectMember({
      projectNodeId: nodeId,
      projectId: safeId,
      agentId: cleanAgentId,
      ...(normalizedAgentNodeId ? { agentNodeId: normalizedAgentNodeId } : {}),
    });
    const task = (await readTask(safeId))!;
    if (removed) {
      const unbindOp = emitMemberSyncOp({
        projectId: safeId,
        agentOwnerPeerId: normalizedAgentNodeId || nodeId,
        agentId: cleanAgentId,
        memberRole: 'member',
        unboundAt: new Date().toISOString(),
      });
      if (unbindOp) lastEmittedSyncOps.set(safeId, [unbindOp]);
      broadcast({ type: 'tasks_updated', taskId: safeId });
      broadcast({ type: 'agents_updated', agentId: cleanAgentId });
      if (!task.parentId && task.id !== PINNED_FRIDAY_TASK_ID) {
        const synced = await syncProjectGroupChat(safeId, {
          onlyIfExists: true,
          systemNotice: `已将 ${displayName} 移出项目群`,
        });
        if (onUnbound && departing && task.status !== 'archived' && task.files.some((file) => file.relativePath === 'memory.md')) {
          // Never block the HTTP/MCP result on CLI readiness or let a failed delivery undo the removal.
          void Promise.resolve().then(() => onUnbound({
            ...departing, projectNodeId: nodeId, projectId: safeId, projectTitle: task.title,
            projectDir: task.taskDir, repos: task.repos,
            projectChannelId: synced?.channel?.id ?? options.getFindProjectChannelId?.()?.(nodeId, safeId) ?? null,
          })).catch((error: unknown) => {
            console.warn(`[WARN] Project offboarding failed for "${cleanAgentId}" on "${safeId}"`,
              error instanceof Error ? error.message : String(error));
          });
        }
      }
    }
    return {
      removed,
      agentId: cleanAgentId,
      ...(normalizedAgentNodeId ? { agentNodeId: normalizedAgentNodeId } : {}),
      task,
    };
  }

  async function unbindRemoteAgentFromAllProjects(
    agentNodeIds: string | string[],
    agentId: string,
    displayNameOverride?: string | null,
  ): Promise<{ affectedTaskIds: string[] }> {
    const cleanAgentId = agentId.trim();
    if (!cleanAgentId) return { affectedTaskIds: [] };
    const candidateNodeIds = new Set(
      (Array.isArray(agentNodeIds) ? agentNodeIds : [agentNodeIds])
        .map((id) => id.trim())
        .filter((id) => id.length > 0 && id !== nodeId),
    );
    if (candidateNodeIds.size === 0) return { affectedTaskIds: [] };

    const membersByProject = agentsRepository.listProjectMembersByNode({
      projectNodeId: nodeId,
      includeUnbound: false,
    });
    const affectedTaskIds: string[] = [];
    const displayName = displayNameOverride?.trim() || cleanAgentId;

    for (const [projectId, members] of membersByProject.entries()) {
      let removedForProject = false;
      for (const member of members) {
        if (member.agentId !== cleanAgentId) continue;
        if (!candidateNodeIds.has(member.agentNodeId)) continue;
        const removed = agentsRepository.unbindProjectMember({
          projectNodeId: nodeId,
          projectId,
          agentId: cleanAgentId,
          agentNodeId: member.agentNodeId,
        });
        if (removed) removedForProject = true;
      }
      if (!removedForProject) continue;
      affectedTaskIds.push(projectId);
      broadcast({ type: 'tasks_updated', taskId: projectId });
      const task = await readTask(projectId);
      if (task && !task.parentId && task.id !== PINNED_FRIDAY_TASK_ID) {
        await syncProjectGroupChat(projectId, {
          onlyIfExists: true,
          systemNotice: `远端成员 ${displayName} 已归档，已自动移出项目群`,
        });
      }
    }

    if (affectedTaskIds.length > 0) {
      broadcast({ type: 'agents_updated', agentId: cleanAgentId });
    }
    return { affectedTaskIds };
  }

  async function closeTask(
    taskId: string,
    closeOptions?: { mode?: TaskCloseMode },
  ): Promise<CloseTaskResult> {
    const safeId = assertValidTaskId(taskId);
    if (safeId === PINNED_FRIDAY_TASK_ID) {
      throw new AppError('Pinned task "_friday" cannot be closed', {
        code: 'INVALID_TASK_CLOSE',
        statusCode: 400,
      });
    }
    const existing = repository.getTask(safeId, nodeId);
    if (!existing) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }

    const mode: TaskCloseMode = closeOptions?.mode === 'summarize_and_archive'
      ? 'summarize_and_archive'
      : 'archive_only';
    const nowIso = new Date().toISOString();
    const ptyBySession = buildLivePtyBySessionMap();
    const rawUnbound = agentsRepository.unbindAllProjectMembers({
      projectNodeId: nodeId,
      projectId: safeId,
      unboundAt: nowIso,
    });
    const unboundMembers = enrichMembersWithLivePty(rawUnbound, ptyBySession);

    repository.updateTask(
      safeId,
      {
        status: 'archived',
        updatedAt: nowIso,
      },
      nodeId,
    );

    const task = (await readTask(safeId))!;
    const closeOps: SyncOpRecord[] = [];
    const taskOp = emitTaskUpsertSyncOp(task);
    if (taskOp) closeOps.push(taskOp);
    for (const um of unboundMembers) {
      const mOp = emitMemberSyncOp({
        projectId: safeId,
        agentOwnerPeerId: um.agentNodeId,
        agentId: um.agentId,
        memberRole: um.memberRole,
        joinedAt: um.joinedAt,
        unboundAt: nowIso,
      });
      if (mOp) closeOps.push(mOp);
    }
    lastEmittedSyncOps.set(safeId, closeOps);
    broadcast({ type: 'tasks_updated', taskId: safeId });
    broadcast({ type: 'agents_updated' });
    if (!existing.parentId && safeId !== PINNED_FRIDAY_TASK_ID) {
      const unboundNames = unboundMembers
        .map((member) => member.agent?.name?.trim() || member.agentId)
        .filter(Boolean);
      const notice = unboundNames.length > 0
        ? `项目已结项归档，已将 ${unboundNames.join('、')} 移出项目群`
        : '项目已结项归档';
      await syncProjectGroupChat(safeId, {
        onlyIfExists: true,
        systemNotice: notice,
      });
    }

    return {
      task,
      mode,
      unboundMembers,
      notifyMembers: mode === 'summarize_and_archive' ? unboundMembers : [],
    };
  }

  function listAgentsLocal(queryOptions?: {
    includeArchived?: boolean;
    query?: string;
  }): AgentRecord[] {
    const rows = agentsRepository.listAgents({
      nodeId,
      includeArchived: queryOptions?.includeArchived,
      query: queryOptions?.query,
    });
    const projectsMap = agentsRepository.listAgentProjectsMap({ agentNodeId: nodeId });
    const archivedProjectsMap = agentsRepository.listAgentArchivedProjectsMap({ agentNodeId: nodeId });
    const assignedTasksMap = agentsRepository.listAgentAssignedTasksMap({ nodeId });
    const ptyBySession = buildLivePtyBySessionMap();
    const localName = resolveNodeName();
    return rows.map((row) => {
      const pty = row.sessionId ? ptyBySession.get(row.sessionId.toLowerCase()) : undefined;
      const ptyState: GroupMemberPtyState = pty?.state ?? 'unknown';
      const progression = calcAgentProgression(
        row.expTokens ?? 0,
        row.avatarPokemonId,
        Boolean(row.everstone),
      );
      return {
        ...row,
        nodeName: localName,
        projects: projectsMap.get(row.id) ?? [],
        archivedProjects: archivedProjectsMap.get(row.id) ?? [],
        assignedTasks: assignedTasksMap.get(row.id) ?? [],
        alive: pty?.alive ?? false,
        busy: pty?.busy ?? false,
        ptyState,
        expTokens: progression.expTokens,
        exp: progression.exp,
        level: progression.level,
        currentLevelExp: progression.currentLevelExp,
        nextLevelExp: progression.nextLevelExp,
        levelProgressPct: progression.progressPct,
        isMaxLevel: progression.isMaxLevel,
        everstone: progression.everstone,
        availableEvolutions: progression.availableEvolutions,
      };
    });
  }

  async function deleteTask(taskId: string): Promise<{ deleted: boolean; id: string }> {
    const safeId = assertValidTaskId(taskId);
    const existing = repository.getTask(safeId, nodeId);
    const ownTaskDir = resolveTaskDir(safeId);
    if (!existing && !fsSync.existsSync(ownTaskDir)) {
      throw new AppError(`Task "${taskId}" not found`, { code: 'TASK_NOT_FOUND', statusCode: 404 });
    }

    const isSubtask = Boolean(existing?.parentId);
    const storedTaskDir = existing?.taskDir?.trim() || ownTaskDir;
    const deleteOps = emitTaskDeleteSyncOps(safeId, isSubtask);
    repository.deleteTask(safeId, nodeId);

    // Safety guard: subtasks share their parent project's directory and MUST NEVER delete
    // or clear the parent project directory (or any folder on disk) when deleted.
    if (!isSubtask) {
      const normalizedTasksRoot = path.resolve(tasksRoot);
      const normalizedOwnDir = path.resolve(ownTaskDir);
      const normalizedStoredDir = path.resolve(storedTaskDir);
      const insideTasksRoot = normalizedStoredDir.startsWith(`${normalizedTasksRoot}${path.sep}`);
      const isOwnDedicatedDir = normalizedStoredDir === normalizedOwnDir;
      const sharedWithOtherTopLevel = repository
        .listTasks({ nodeId, includeArchived: true })
        .some(
          (other) =>
            !other.parentId
            && other.taskDir?.trim()
            && path.resolve(other.taskDir.trim()) === normalizedStoredDir,
        );
      if (insideTasksRoot && isOwnDedicatedDir && !sharedWithOtherTopLevel && fsSync.existsSync(normalizedStoredDir)) {
        await fs.rm(normalizedStoredDir, { recursive: true, force: true });
      }
    }
    broadcast({ type: 'tasks_updated', taskId: safeId });
    return {
      deleted: true,
      id: safeId,
      ...(deleteOps.length === 1 ? { syncOp: deleteOps[0] } : deleteOps.length > 1 ? { syncOps: deleteOps } : {}),
    };
  }

  /**
   * Idempotently migrates legacy MCP collaboration sections inside pre-existing `tasks/<id>/AGENTS.md`
   * files for local top-level projects (`id !== '_friday'`). Never creates missing `AGENTS.md`,
   * never touches external mounted folder repositories, symlinks/hardlinks, `memory.md`, or `README.md`.
   */
  async function migrateExistingProjectAgentsMd(): Promise<string[]> {
    const migratedTaskIds: string[] = [];
    let tasksRootStat: fsSync.Stats;
    try {
      tasksRootStat = await fs.lstat(tasksRoot);
    } catch {
      return migratedTaskIds;
    }
    if (!tasksRootStat.isDirectory()) return migratedTaskIds;

    const projects = repository
      .listTasks({ nodeId, includeArchived: true })
      .filter((row) => !row.parentId && row.id !== PINNED_FRIDAY_TASK_ID && row.nodeId === nodeId);

    for (const project of projects) {
      const taskDir = resolveEffectiveTaskDir(project);
      if (path.resolve(taskDir) !== resolveTaskDir(project.id)) continue;
      const agentsMdPath = path.join(taskDir, 'AGENTS.md');
      try {
        if (!(await fs.lstat(taskDir)).isDirectory()) continue;
        const stat = await fs.lstat(agentsMdPath);
        if (!stat.isFile() || stat.nlink > 1) continue;
        const current = await fs.readFile(agentsMdPath, 'utf8');
        const next = migrateLegacyProjectAgentsMdContent(current, {
          id: project.id,
          workbenchRoot,
          platform: options.platform,
        });
        if (next !== current) {
          await fs.writeFile(agentsMdPath, next, 'utf8');
          migratedTaskIds.push(project.id);
        }
      } catch {
        // Missing or unreadable legacy project AGENTS.md must never block startup migration.
      }
    }

    return migratedTaskIds;
  }

  /**
   * Idempotently ensures pinned `_friday/AGENTS.md` exists without overwriting existing files.
   * Ordinary projects (`id !== '_friday'`) are intentionally skipped because personal `AGENTS.md`
   * lives under `workbench/agents/<agentId>/` and project folders hold only project docs.
   */
  async function backfillTaskAgentsMd(): Promise<string[]> {
    const fridayTask = repository.getTask(PINNED_FRIDAY_TASK_ID, nodeId);
    if (!fridayTask || fridayTask.status === 'archived') {
      return [];
    }
    const taskDir = fridayTask.taskDir?.trim() ? fridayTask.taskDir : resolveTaskDir(fridayTask.id);
    const written = await ensureTaskAgentsFile({
      id: fridayTask.id,
      title: fridayTask.title,
      description: fridayTask.description,
      taskDir,
    });
    return written ? [fridayTask.id] : [];
  }

  /**
   * Idempotent startup migration from legacy `<workbenchRoot>/tasks/*\/task.yaml` + `README.md`
   * into SQLite (`workbench_tasks` + repos + sessions + checklist). Preserves all existing
   * `README.md` and `sandbox/` files untouched and backfills missing `AGENTS.md` files.
   */
  async function migrateLegacyTasksToDatabase(): Promise<LegacyTasksMigrationResult> {
    await fs.mkdir(tasksRoot, { recursive: true });
    const entries = await fs.readdir(tasksRoot, { withFileTypes: true }).catch(() => []);
    const importedTaskIds: string[] = [];
    const skippedTaskIds: string[] = [];
    const pendingParents: Array<{ id: string; parentId: string }> = [];

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || !isValidTaskId(entry.name)) continue;
      const taskId = entry.name;
      if (repository.hasTask(taskId, nodeId)) {
        // Guard: if `bootstrapFriday()` created an empty `_friday` shell before legacy migration ran,
        // backfill empty `repos`/`description` from legacy `_friday/task.yaml`.
        if (taskId === PINNED_FRIDAY_TASK_ID) {
          const existingFriday = repository.getTask(PINNED_FRIDAY_TASK_ID, nodeId);
          if (existingFriday && (existingFriday.repos.length === 0 || !existingFriday.description)) {
            const yamlPath = path.join(resolveTaskDir(taskId), 'task.yaml');
            const rawYaml = await fs.readFile(yamlPath, 'utf8').catch(() => '');
            if (rawYaml.trim()) {
              let parsed: Record<string, unknown> = {};
              try {
                const loaded = loadYaml(rawYaml);
                if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
                  parsed = loaded as Record<string, unknown>;
                }
              } catch {
                parsed = {};
              }
              const legacyRepos = existingFriday.repos.length === 0 ? normalizeRepos(parsed.repos) : [];
              const legacyDescription = !existingFriday.description && typeof parsed.description === 'string' && parsed.description.trim()
                ? parsed.description.trim()
                : '';
              if (legacyRepos.length > 0 || legacyDescription) {
                repository.updateTask(
                  PINNED_FRIDAY_TASK_ID,
                  {
                    ...(legacyRepos.length > 0 ? { repos: legacyRepos } : {}),
                    ...(legacyDescription ? { description: legacyDescription } : {}),
                    updatedAt: typeof parsed.updatedAt === 'string' && parsed.updatedAt
                      ? parsed.updatedAt
                      : existingFriday.updatedAt,
                  },
                  nodeId,
                );
                importedTaskIds.push(taskId);
                continue;
              }
            }
          }
        }
        skippedTaskIds.push(taskId);
        continue;
      }

      const taskDir = resolveTaskDir(taskId);
      const yamlPath = path.join(taskDir, 'task.yaml');
      const readmePath = path.join(taskDir, 'README.md');
      const [rawYaml, rawReadme, stat] = await Promise.all([
        fs.readFile(yamlPath, 'utf8').catch(() => ''),
        fs.readFile(readmePath, 'utf8').catch(() => ''),
        fs.stat(taskDir).catch(() => null),
      ]);

      // Only import directories that actually carry a legacy task.yaml, README.md, or are `_friday`.
      if (!rawYaml.trim() && !rawReadme.trim() && taskId !== PINNED_FRIDAY_TASK_ID) {
        skippedTaskIds.push(taskId);
        continue;
      }

      let parsed: Record<string, unknown> = {};
      if (rawYaml.trim()) {
        try {
          const loaded = loadYaml(rawYaml);
          if (loaded && typeof loaded === 'object' && !Array.isArray(loaded)) {
            parsed = loaded as Record<string, unknown>;
          }
        } catch {
          parsed = {};
        }
      }

      const fallbackIso = stat?.mtime?.toISOString() ?? new Date().toISOString();
      const createdAt = typeof parsed.createdAt === 'string' && parsed.createdAt
        ? parsed.createdAt
        : (stat?.birthtime?.toISOString() ?? fallbackIso);
      const updatedAt = typeof parsed.updatedAt === 'string' && parsed.updatedAt
        ? parsed.updatedAt
        : fallbackIso;

      const title = typeof parsed.title === 'string' && parsed.title.trim()
        ? parsed.title.trim()
        : (taskId === PINNED_FRIDAY_TASK_ID ? '星期五' : extractTitleFromReadme(rawReadme, taskId));
      const status = normalizeStatus(parsed.status, 'in_progress');
      const priority = normalizePriority(parsed.priority, taskId === PINNED_FRIDAY_TASK_ID ? 'high' : 'medium');
      const repos = normalizeRepos(parsed.repos);
      const description = typeof parsed.description === 'string' && parsed.description.trim()
        ? parsed.description.trim()
        : extractGoalFromReadme(rawReadme);
      const checklistItems = parseMarkdownChecklistItems(rawReadme);
      const parentId = normalizeRawParentId(parsed.parentId, taskId);

      repository.createTask({
        id: taskId,
        nodeId,
        title,
        parentId: null, // Linked in second pass once all directories are imported.
        status,
        priority,
        description,
        taskDir,
        repos,
        checklistItems: checklistItems.map((item, idx) => ({
          text: item.text,
          done: item.done,
          sortOrder: idx,
        })),
        createdAt,
        updatedAt,
      });

      if (parentId) {
        pendingParents.push({ id: taskId, parentId });
      }
      importedTaskIds.push(taskId);
    }

    // Second pass: link valid 1-level parentId relationships without overwriting updatedAt.
    for (const link of pendingParents) {
      const parent = repository.getTask(link.parentId, nodeId);
      const child = repository.getTask(link.id, nodeId);
      if (parent && child && !parent.parentId && parent.id !== PINNED_FRIDAY_TASK_ID) {
        repository.updateTask(
          child.id,
          { parentId: parent.id, updatedAt: child.updatedAt },
          nodeId,
        );
      }
    }

    // Always guarantee pinned `_friday` exists in SQLite.
    if (!repository.hasTask(PINNED_FRIDAY_TASK_ID, nodeId)) {
      const nowIso = new Date().toISOString();
      repository.createTask({
        id: PINNED_FRIDAY_TASK_ID,
        nodeId,
        title: '星期五',
        status: 'in_progress',
        priority: 'high',
        taskDir: resolveTaskDir(PINNED_FRIDAY_TASK_ID),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      importedTaskIds.push(PINNED_FRIDAY_TASK_ID);
    }

    // Wait until legacy parent links are restored so a child never gets a project template.
    for (const project of repository.listTasks({ nodeId, includeArchived: false })) {
      if (!project.parentId) await ensureProjectMemory(project, resolveEffectiveTaskDir(project));
    }
    const backfilledAgentsTaskIds = await backfillTaskAgentsMd();
    const migratedAgentsTaskIds = await migrateExistingProjectAgentsMd();

    return {
      importedTaskIds,
      skippedTaskIds,
      backfilledAgentsTaskIds,
      migratedAgentsTaskIds,
    };
  }

  async function bootstrapFriday(): Promise<FridayBootstrapResult> {
    const result = await ensureFridayBootstrap({
      workbenchRoot,
      serverPort: options.serverPort,
      platform: options.platform,
    });
    try {
      if (!repository.hasTask(PINNED_FRIDAY_TASK_ID, nodeId)) {
        const nowIso = new Date().toISOString();
        repository.createTask({
          id: PINNED_FRIDAY_TASK_ID,
          nodeId,
          title: '星期五',
          status: 'in_progress',
          priority: 'high',
          taskDir: result.fridayDir,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
    } catch {
      // Allow bootstrap calls before DB initialization in isolated file-only tests.
    }
    return result;
  }

  return {
    nodeId,
    isLegacyWorkbench,
    workbenchRoot,
    tasksRoot,
    agentsRoot,
    getLastEmittedSyncOps: (taskId: string) => lastEmittedSyncOps.get(taskId) ?? [],
    listTasksPayload,
    listAvailableRepos,
    listMountedFolderPaths,
    openFolderTask,
    readTask,
    createTask,
    updateTask,
    renameSession,
    addChecklistItem,
    updateChecklistItem,
    deleteChecklistItem,
    addArtifact,
    deleteArtifact,
    listTaskMembers,
    bindTaskMember,
    unbindTaskMember,
    unbindRemoteAgentFromAllProjects,
    closeTask,
    syncProjectGroupChat,
    backfillActiveProjectGroupChats,
    listAgentsLocal,
    deleteTask,
    ensureFridayBootstrap: bootstrapFriday,
    migrateLegacyTasksToDatabase,
    migrateExistingProjectAgentsMd,
    migrateLegacyProjectAgentsMdContent,
    backfillTaskAgentsMd,
  };
}

export type TasksService = ReturnType<typeof createTasksService>;
