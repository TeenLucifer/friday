import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { Database } from 'better-sqlite3';

import type { ReplicatedAgentRecord, SyncOpRecord } from '@shared/sync-contract.js';
import {
  hasPokemonPersonaSection,
  renderPokemonPersonaSection,
  upsertPokemonPersonaInAgentsMd,
} from '@/modules/agents/pokemon-persona.js';
import {
  buildSilentHandoffPrompt,
  extractHandoffDigest,
  resolveProviderTranscriptPath,
  writeHandoffDigestFile,
  type ExtractHandoffDigestInput,
  type HandoffDigestResult,
} from '@/modules/agents/services/handoff-extractor.service.js';
import {
  refreshManagedRulesMirrors,
  syncWorkspaceRulesFile,
} from '@/modules/agents/services/rules-sync.service.js';
import { removePerAgentClaudeMcpConfigFile } from '@/modules/auth/index.js';
import {
  getConnection,
  workbenchAgentsDb,
  workbenchTasksDb,
  type AgentSessionHistoryDbRecord,
  type WorkbenchAgentsRepository,
  type WorkbenchTasksRepository,
} from '@/modules/database/index.js';
import {
  deriveNodeDisplayName,
  getLocalMachineName,
  type NodesService,
} from '@/modules/nodes/index.js';
import {
  collectSessionNonCachedTokens,
  getProviderAdapter,
  listProviderAdapters,
  probeAvailableProviders,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  type CollectSessionNonCachedTokensInput,
  type ProviderModelOption,
} from '@/modules/providers/index.js';
import type { SyncService } from '@/modules/sync/index.js';
import {
  broadcastToConnectedClients,
  dispatchManagedPtySession,
  ensureClaudeProjectTrusted,
  findManagedPtyBySessionId,
  listAllManagedPtySnapshots,
  stopManagedPtysForAgent,
  subscribeManagedPtyLifecycle,
  type DispatchManagedPtyInput,
  type DispatchManagedPtyResult,
  type DispatchProvider,
  type ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import { isCommandInPath, resolveClaudeConfigDir } from '@/shared/cli-paths.js';
import {
  BASE_FORM_POKEMON_IDS,
  calcAgentProgression,
  normalizeProjectPath,
  type PokemonEvolutionEdge,
} from '@/shared/index.js';
import type {
  AgentArchivedProjectSummary,
  AgentAssignedTaskSummary,
  AgentProjectSummary,
  AgentRecord,
  AgentStatus,
  AgentTemplateRecord,
  AgentTemplatesPayload,
  GroupMemberPtyState,
  LLMProvider,
  ProjectMemberRole,
  WorkbenchAgentDbRecord,
  WorkbenchTaskStatus,
} from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

const PINNED_FRIDAY_TASK_ID = '_friday';
const FRIDAY_POKEMON_ID = 493;
const BOSS_PIKACHU_POKEMON_ID = 25;
const POKEDEX_MIN_ID = 1;
const POKEDEX_MAX_ID = 1025;
const AGENT_ID_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,79}$/;
const VALID_PROVIDERS = new Set<string>(['claude', 'codex', 'cursor', 'opencode', 'agy', 'pi', 'gemini']);
const VALID_AGENT_STATUSES = new Set<AgentStatus>(['active', 'archived']);

const RESERVED_POKEMON_IDS = new Set<number>([BOSS_PIKACHU_POKEMON_ID, FRIDAY_POKEMON_ID]);
const AGENT_POKEMON_POOL: readonly number[] = Array.from(
  { length: POKEDEX_MAX_ID - POKEDEX_MIN_ID + 1 },
  (_, index) => POKEDEX_MIN_ID + index,
).filter((id) => !RESERVED_POKEMON_IDS.has(id));
const BASE_FORM_AGENT_POKEMON_POOL: readonly number[] = Array.from(BASE_FORM_POKEMON_IDS)
  .filter((id) => !RESERVED_POKEMON_IDS.has(id))
  .sort((a, b) => a - b);

const ROLE_RESPONSIBILITY_HINTS: Record<string, string> = {
  总控: '统筹跨机任务拆解、项目立项、成员编排、进度跟进与风险汇报。',
  工程全栈: '负责前端/后端/桌面端/全栈工程实现、数据库 Schema 迁移、API 与系统告警排查，交付前完成类型检查、Lint 与单测验证。',
  算法全栈: '负责模型调研、算法设计、数据与评测管线、GPU 训练与推理优化、多模态工作流与量化指标对比沉淀。',
  项目验收: '负责产品与竞品调研、压测与测试方案、核心链路回归验收、缺陷复现定位、述职/结项文档沉淀与质量把关。',
};

export type InitialProjectAssignment =
  | string
  | {
      projectId: string;
      memberRole?: ProjectMemberRole;
    };

export type CreateAgentInput = {
  id?: string;
  name: string;
  role?: string;
  provider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  initialProjects?: InitialProjectAssignment[];
  agentsMdOverride?: string;
  customAgentsMd?: string;
  extraInstructions?: string;
  launchCwd?: string;
  /** Skip async initial-session onboarding bootstrap (useful in tests or special import flows). */
  skipSessionBootstrap?: boolean;
};

export type OnAgentCreatedMeta = {
  boundProjectIds: string[];
};

export type OnAgentCreatedHandler = (
  agent: AgentRecord,
  meta: OnAgentCreatedMeta,
) => void | Promise<void>;

export type BootstrapNewAgentSessionOptions = {
  agent: Pick<AgentRecord, 'id' | 'name' | 'role' | 'provider' | 'workspaceDir' | 'launchCwd' | 'sessionId' | 'status'>;
  boundProjectIds?: readonly string[];
  agentsRepository: Pick<WorkbenchAgentsRepository, 'getAgent' | 'updateAgent'>;
  broadcast: (payload: Record<string, unknown>) => void;
  isProviderInstalled?: (provider: DispatchProvider) => boolean;
  dispatchPty?: (input: DispatchManagedPtyInput) => DispatchManagedPtyResult;
  onSessionPersisted?: (input: {
    agent: WorkbenchAgentDbRecord;
    sessionId: string;
    provider: DispatchProvider;
    taskId: string;
  }) => void;
};

export type BootstrapNewAgentSessionResult =
  | { status: 'dispatched'; dispatchStatus: DispatchManagedPtyResult['status']; taskId: string; sessionId: string | null }
  | { status: 'skipped'; reason: 'unsupported_provider' | 'already_has_session' | 'inactive' | 'cli_not_installed' | 'invalid_cwd' }
  | { status: 'failed'; error: string };

export type CreateRoleTemplateInput = {
  roleName: string;
  content: string;
  sortOrder?: number;
};

export type UpdateRoleTemplateInput = {
  newRoleName?: string;
  content?: string;
  sortOrder?: number;
  syncExistingAgents?: boolean;
};

export type UpdateAgentInput = {
  name?: string;
  role?: string;
  provider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  everstone?: boolean;
  launchCwd?: string;
  status?: AgentStatus;
};

export type EvolveAgentInput = {
  targetPokemonId?: number;
};

export type EvolveAgentResult = {
  ok: true;
  agent: AgentRecord;
  fromPokemonId: number;
  toPokemonId: number;
  syncOp?: SyncOpRecord;
};

export type SyncAgentExpResult = {
  agent: AgentRecord;
  expChanged: boolean;
  leveledUp: boolean;
  evolutionUnlocked: boolean;
};

export type AgentProgressionUpdatedPayload = {
  type: 'agent.progression_updated';
  nodeId: string;
  agentId: string;
  sessionId: string | null;
  avatarPokemonId: number | null;
  expTokens: number;
  exp: number;
  level: number;
  currentLevelExp: number;
  nextLevelExp: number;
  levelProgressPct: number;
  isMaxLevel: boolean;
  everstone: boolean;
  availableEvolutions: PokemonEvolutionEdge[];
  leveledUp: boolean;
  evolutionUnlocked: boolean;
};

export type AgentExpEventWatcherOptions = {
  syncAgentExpBySession: (sessionId: string) => Promise<SyncAgentExpResult | null>;
  syncAgentExpById?: (agentId: string) => Promise<SyncAgentExpResult | null>;
  publishProgression: (event: AgentProgressionUpdatedPayload) => void;
  subscribePtyLifecycle?: typeof subscribeManagedPtyLifecycle;
  onGroupMessageCreated?: (
    listener: (
      message: {
        nodeId: string;
        senderType: string;
        sessionId?: string | null;
        agentId?: string | null;
      },
      meta: { origin: 'local' | 'remote' },
    ) => void,
  ) => () => void;
  /** Minimum interval (ms) between disk scans for the same session/agent key. Defaults to 2000ms. */
  debounceMs?: number;
  now?: () => number;
};

export type ResetAgentSessionResult = {
  ok: true;
  agent: AgentRecord;
  syncOp?: SyncOpRecord;
};

export type DeleteAgentResult = {
  ok: true;
  agentId: string;
  syncOp?: SyncOpRecord;
};

export type SupportedAgentProviderId = 'agy' | 'claude' | 'codex' | 'opencode' | 'pi' | 'gemini';

export type SwitchAgentProviderInput = {
  targetProvider: string;
  model?: string | null;
  reasoningEffort?: string | null;
  generateHandoff?: boolean;
  wakeForHandoff?: boolean;
  forceInterrupt?: boolean;
};

export type AgentSessionHistoryItem = {
  id: string;
  agentId: string;
  nodeId: string;
  provider: string;
  sessionId: string;
  transcriptFilename: string | null;
  handoffFilename: string | null;
  hasHandoff: boolean;
  expTokens: number;
  switchReason: string;
  startedAt: string | null;
  endedAt: string;
};

export type SwitchAgentProviderSummary = {
  fromProvider: string;
  toProvider: string;
  archivedSessionId: string | null;
  flushedExpTokens: number;
  handoffGenerated: boolean;
  handoffBytes: number;
  handoffTurnCount: number;
  handoffExtractionWarning: string | null;
  sourceTranscriptPath: string | null;
  wakeDispatched: boolean;
  historyId: string;
};

export type SwitchAgentProviderResult = {
  ok: true;
  agent: AgentRecord;
  previousProvider: string;
  previousSessionId: string | null;
  handoffPath: string | null;
  handoffFilename: string | null;
  handoffByteLength: number;
  handoffExtractionWarning: string | null;
  sourceTranscriptPath: string | null;
  rulesMirrorFilename: string | null;
  rulesMirrorBackupFilename: string | null;
  historyRecord: AgentSessionHistoryItem | null;
  wakeDispatched: boolean;
  switchResult: SwitchAgentProviderSummary;
  syncOp?: SyncOpRecord;
};

export type AvailableProviderItem = {
  id: SupportedAgentProviderId;
  label: string;
  installed: boolean;
  supported: true;
  models?: ProviderModelOption[];
};

export type AvailableProvidersPayload = {
  nodeId: string;
  defaultProvider: SupportedAgentProviderId;
  providers: AvailableProviderItem[];
};

const SUPPORTED_PROVIDER_SPECS: ReadonlyArray<{
  id: SupportedAgentProviderId;
  label: string;
  commands: readonly string[];
}> = [
  { id: 'agy', label: 'AGY', commands: ['agy', 'antigravity-cli'] },
  { id: 'claude', label: 'Claude Code', commands: ['claude'] },
  { id: 'codex', label: 'Codex', commands: ['codex'] },
  { id: 'opencode', label: 'OpenCode', commands: ['opencode'] },
  { id: 'pi', label: 'Pi', commands: ['pi'] },
  { id: 'gemini', label: 'Gemini CLI', commands: ['gemini'] },
];

const SUPPORTED_PROVIDER_SPEC_MAP = new Map<string, (typeof SUPPORTED_PROVIDER_SPECS)[number]>(
  SUPPORTED_PROVIDER_SPECS.map((spec) => [spec.id, spec]),
);

const DEFAULT_SWITCH_FLUSH_DELAY_MS = 150;

export type ListAgentsQueryOptions = {
  scope?: 'local' | 'all';
  includeArchived?: boolean;
  role?: string;
  query?: string;
  timeoutMs?: number;
};

export type AgentNodeQueryStatus = {
  nodeId: string;
  nodeName: string;
  reachable: boolean;
  isLocal: boolean;
  error?: string;
};

export type BorrowedAgentProjectMembership = {
  agentNodeId: string;
  agentId: string;
  projects: AgentProjectSummary[];
  archivedProjects: AgentArchivedProjectSummary[];
};

export type BorrowedAgentAssignedTasks = {
  agentNodeId: string;
  agentId: string;
  tasks: AgentAssignedTaskSummary[];
};

export type ListAgentsPayload = {
  agents: AgentRecord[];
  nodes: AgentNodeQueryStatus[];
  borrowedMemberships?: BorrowedAgentProjectMembership[];
  borrowedAssignedTasks?: BorrowedAgentAssignedTasks[];
  queriedAt: string;
};

export type AgentWorkspaceFileItem = {
  name: string;
  path: string;
  relativePath: string;
  size: number;
  updatedAt: string;
};

export type StartupCoordinatorResult = {
  createdAgentIds: string[];
  createdWorkspaceFiles: string[];
  syncedPersonaAgentIds: string[];
  migratedCoordinatorAgentIds?: string[];
};

export type AgentsServiceOptions = {
  workbenchRoot: string;
  agentsRepository?: WorkbenchAgentsRepository;
  tasksRepository?: WorkbenchTasksRepository;
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes'>
    & Partial<Pick<NodesService, 'getSelfId' | 'isPeerOnline' | 'getSelfDisplayName'>>;
  syncService?: SyncService;
  getSelfNodeAliases?: () => ReadonlySet<string> | ReadonlyArray<string> | null | undefined;
  nodeId?: string;
  nodeName?: string;
  broadcast?: (payload: Record<string, unknown>) => void;
  listAllPtySnapshots?: typeof listAllManagedPtySnapshots;
  stopManagedPtyForSession?: (input: { provider: string; sessionId: string }) => boolean | Promise<boolean>;
  stopManagedPtysForAgent?: (input: {
    agentId: string;
    sessionId?: string | null;
    provider?: string | null;
  }) => { stoppedCount: number; ptyKeys: string[] } | Promise<{ stoppedCount: number; ptyKeys: string[] }>;
  collectSessionTokens?: (input: CollectSessionNonCachedTokensInput) => Promise<number | null>;
  resolveSessionProjectPath?: (sessionId: string) => string | null;
  ensureClaudeProjectTrusted?: (cwd: string) => boolean | void;
  claudeConfigDir?: string;
  /** Optional SQLite connection provider for migrating bound `sessions.project_path` rows (defaults to global DB in production). */
  getSessionsDb?: () => Database | null;
  isCommandAvailable?: (commands: readonly string[]) => boolean;
  /** Optional provider-level installation check override (used by `switchAgentProvider` and tests). */
  isProviderInstalled?: (provider: SupportedAgentProviderId) => boolean;
  /** Optional override for unified `probeAvailableProviders()` delegation (defaults to Track A's `probeAvailableProviders`). */
  probeProviders?: typeof probeAvailableProviders;
  /** Optional override for extracting handoff digest during engine switch (useful in tests). */
  extractHandoff?: (input: ExtractHandoffDigestInput) => Promise<HandoffDigestResult>;
  /** Optional override for cleaning up old provider private MCP artifacts during engine switch. */
  cleanupProviderArtifacts?: (provider: string, agentId: string) => void | Promise<void>;
  /** Optional override for PTY dispatch used during `wakeForHandoff: true`. */
  dispatchPty?: (input: DispatchManagedPtyInput) => DispatchManagedPtyResult;
  /** Post-stop transcript flush wait duration in ms (defaults to 150ms). */
  switchFlushDelayMs?: number;
  getOnProjectMemberBound?: () =>
    | ((input: { projectId: string; agentId: string; agentName: string }) => void | Promise<void>)
    | null
    | undefined;
  getOnAgentCreated?: () => OnAgentCreatedHandler | null | undefined;
  getOnAgentMetaCreated?: () => ((agent: AgentRecord) => void | Promise<void>) | null | undefined;
  getOnAgentUpdated?: () =>
    | ((agent: AgentRecord, previous: WorkbenchAgentDbRecord) => void | Promise<void>)
    | null
    | undefined;
  getOnAgentDeleted?: () =>
    | ((deleted: WorkbenchAgentDbRecord) => void | Promise<void>)
    | null
    | undefined;
  getOnTasksMutated?: () => ((event: { taskId?: string }) => void) | null | undefined;
};

function hashFnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** Encodes a working directory path to match Claude Code's `~/.claude/projects/<encoded-cwd>` naming. */
function encodeClaudeProjectDirName(cwd: string): string {
  return path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
}

type CoordinatorSessionRow = {
  sessionId: string;
  provider: string;
  projectPath: string | null;
  jsonlPath: string | null;
};

type CoordinatorSessionStore = {
  findSessionsByBoundId: (sessionId: string) => CoordinatorSessionRow[];
  updateSessionProjectPath: (input: {
    sessionId: string;
    projectPath: string;
    jsonlPath?: string | null;
  }) => void;
};

function createSqliteCoordinatorSessionStore(
  getDb: () => Database | null,
): CoordinatorSessionStore {
  return {
    findSessionsByBoundId(boundSessionId: string): CoordinatorSessionRow[] {
      const cleanId = boundSessionId.trim();
      if (!cleanId) return [];
      try {
        const db = getDb();
        if (!db) return [];
        const rows = db
          .prepare(
            `SELECT session_id, provider, project_path, jsonl_path
             FROM sessions
             WHERE session_id = ? OR provider_session_id = ?`,
          )
          .all(cleanId, cleanId) as Array<{
          session_id: string;
          provider: string;
          project_path: string | null;
          jsonl_path: string | null;
        }>;
        return rows.map((row) => ({
          sessionId: row.session_id,
          provider: row.provider,
          projectPath: row.project_path ?? null,
          jsonlPath: row.jsonl_path ?? null,
        }));
      } catch {
        // Non-fatal: isolated DBs without `sessions` table skip session-row migration cleanly.
        return [];
      }
    },

    updateSessionProjectPath(input): void {
      const normalizedProjectPath = normalizeProjectPath(input.projectPath);
      if (!normalizedProjectPath) return;
      const db = getDb();
      if (!db) return;
      const displayName = path.basename(normalizedProjectPath) || normalizedProjectPath;
      const migrateTx = db.transaction(() => {
        // Ensure parent row exists in `projects` before updating `sessions.project_path` FK.
        db.prepare(
          `INSERT INTO projects (project_id, project_path, custom_project_name, isArchived)
           VALUES (?, ?, ?, 0)
           ON CONFLICT(project_path) DO UPDATE SET
             isArchived = 0
           WHERE projects.isArchived = 1`,
        ).run(crypto.randomUUID(), normalizedProjectPath, displayName);

        if (input.jsonlPath !== undefined) {
          db.prepare(
            `UPDATE sessions
             SET project_path = ?, jsonl_path = ?, updated_at = CURRENT_TIMESTAMP
             WHERE session_id = ?`,
          ).run(normalizedProjectPath, input.jsonlPath, input.sessionId);
        } else {
          db.prepare(
            `UPDATE sessions
             SET project_path = ?, updated_at = CURRENT_TIMESTAMP
             WHERE session_id = ?`,
          ).run(normalizedProjectPath, input.sessionId);
        }
      });
      migrateTx();
    },
  };
}

function normalizeComparableFsPath(rawPath: string): string {
  const resolved = path.resolve(rawPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isSameOrInsidePath(candidatePath: string, rootPath: string): boolean {
  const candidate = normalizeComparableFsPath(candidatePath);
  const root = normalizeComparableFsPath(rootPath);
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

async function safeLstat(targetPath: string): Promise<Stats | null> {
  try {
    return await fs.lstat(targetPath);
  } catch {
    return null;
  }
}

async function copyFileNoClobber(srcFile: string, destFile: string): Promise<boolean> {
  if (await safeLstat(destFile)) {
    return false;
  }
  await fs.mkdir(path.dirname(destFile), { recursive: true });
  try {
    await fs.copyFile(srcFile, destFile, fs.constants.COPYFILE_EXCL);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'EEXIST') return false;
    throw err;
  }
}

async function copyDirectoryNoClobber(
  srcDir: string,
  destDir: string,
  guardRoots: readonly string[],
  visitedRealDirs: Set<string> = new Set(),
): Promise<number> {
  const srcStat = await safeLstat(srcDir);
  if (!srcStat || !srcStat.isDirectory()) return 0;

  let realSrc = path.resolve(srcDir);
  try {
    realSrc = await fs.realpath(srcDir);
  } catch {
    // Best-effort realpath for loop protection.
  }
  const realKey = normalizeComparableFsPath(realSrc);
  if (visitedRealDirs.has(realKey)) return 0;
  visitedRealDirs.add(realKey);

  const entries = await fs.readdir(srcDir);
  if (entries.length === 0) return 0;

  const existingDest = await safeLstat(destDir);
  if (existingDest && !existingDest.isDirectory()) {
    return 0;
  }
  await fs.mkdir(destDir, { recursive: true });

  let copiedCount = 0;
  for (const name of entries) {
    const srcEntry = path.join(srcDir, name);
    const destEntry = path.join(destDir, name);
    const entryStat = await safeLstat(srcEntry);
    if (!entryStat) continue;

    if (entryStat.isSymbolicLink()) {
      try {
        const rawTarget = await fs.readlink(srcEntry);
        const resolvedTarget = path.resolve(path.dirname(srcEntry), rawTarget);
        if (guardRoots.some((root) => isSameOrInsidePath(resolvedTarget, root))) {
          continue;
        }
        if (!(await safeLstat(destEntry))) {
          await fs.symlink(rawTarget, destEntry);
          copiedCount += 1;
        }
      } catch {
        // Non-fatal: skip unreadable or unsupported symlink.
      }
      continue;
    }

    if (entryStat.isDirectory()) {
      copiedCount += await copyDirectoryNoClobber(srcEntry, destEntry, guardRoots, visitedRealDirs);
      continue;
    }

    if (entryStat.isFile()) {
      const copied = await copyFileNoClobber(srcEntry, destEntry);
      if (copied) copiedCount += 1;
    }
  }
  return copiedCount;
}

/**
 * Resolves the deterministic Pokémon ID matching `src/modules/group-chat/pokemonAvatars.ts`:
 * - `_friday` always resolves to Arceus (`493`).
 * - Existing sessions hash `${nodeId}:session:${sessionId}` into the 1,023-Pokémon pool (1..1025 excluding #25 & #493).
 * - New agents without a session yet hash `${nodeId}:agent:${agentId}` into the same pool.
 */
/** Builds the initial onboarding prompt for a newly created agent to read its own persona files quietly. */
export function buildNewAgentOnboardingPrompt(agent: {
  name: string;
  role: string;
  workspaceDir: string;
}): string {
  const agentsMdPath = path.join(agent.workspaceDir, 'AGENTS.md');
  const memoryMdPath = path.join(agent.workspaceDir, 'memory.md');
  return [
    `欢迎入职！你是「${agent.name}」（角色：${agent.role}）。`,
    `请先阅读你的个人工作目录（${agent.workspaceDir}）下的 \`${agentsMdPath}\` 与 \`${memoryMdPath}\`，熟悉自身人设、职责与工作规范。`,
    '读完后仅在当前终端简短确认「已就绪」即可，严禁往任何群聊或单聊频道发送消息打扰他人。',
  ].join('\n');
}

function isDispatchableAgentProvider(value: string | null | undefined): value is DispatchProvider {
  return (
    value === 'agy'
    || value === 'codex'
    || value === 'claude'
    || value === 'opencode'
    || value === 'pi'
    || value === 'gemini'
  );
}

/**
 * Best-effort background launcher that starts a newly created agent's first CLI session so it reads
 * its own `AGENTS.md` / `memory.md` and binds its real `sessionId` onto `workbench_agents` right away.
 * Never throws: degrades gracefully with a warning when the target CLI is unavailable or spawn fails.
 */
export function bootstrapNewAgentSession(
  options: BootstrapNewAgentSessionOptions,
): BootstrapNewAgentSessionResult {
  const { agent, agentsRepository, broadcast, onSessionPersisted } = options;
  if (!isDispatchableAgentProvider(agent.provider)) {
    return { status: 'skipped', reason: 'unsupported_provider' };
  }
  const provider: DispatchProvider = agent.provider;

  const latestRow = agentsRepository.getAgent(agent.id);
  if (!latestRow || latestRow.status !== 'active') {
    return { status: 'skipped', reason: 'inactive' };
  }
  if (latestRow.sessionId?.trim()) {
    return { status: 'skipped', reason: 'already_has_session' };
  }

  if (options.isProviderInstalled && !options.isProviderInstalled(provider)) {
    console.log(
      `[INFO] Skipping initial session bootstrap for agent "${agent.id}": CLI "${provider}" is not installed`,
    );
    return { status: 'skipped', reason: 'cli_not_installed' };
  }

  const cwd = (latestRow.launchCwd?.trim() || latestRow.workspaceDir?.trim() || '').trim();
  if (!cwd) {
    return { status: 'skipped', reason: 'invalid_cwd' };
  }

  const firstBoundProjectId = options.boundProjectIds?.find((pid) => typeof pid === 'string' && pid.trim().length > 0)?.trim();
  const dispatchTaskId = firstBoundProjectId || agent.id;
  const prompt = buildNewAgentOnboardingPrompt({
    name: latestRow.name,
    role: latestRow.role,
    workspaceDir: latestRow.workspaceDir || cwd,
  });

  let lastPersistedSessionId: string | null = null;
  const persistBoundSession = (rawSessionId: string, boundProvider: DispatchProvider): void => {
    const cleanSessionId = rawSessionId.trim();
    if (!cleanSessionId || lastPersistedSessionId === cleanSessionId) return;
    lastPersistedSessionId = cleanSessionId;
    try {
      const current = agentsRepository.getAgent(agent.id);
      if (!current || current.status !== 'active') return;
      if (current.sessionId?.trim() && current.sessionId.trim() !== cleanSessionId) return;
      const updated = agentsRepository.updateAgent(agent.id, {
        sessionId: cleanSessionId,
        provider: boundProvider,
        updatedAt: new Date().toISOString(),
      });
      if (!updated) return;
      broadcast({ type: 'agents_updated', agentId: agent.id });
      onSessionPersisted?.({
        agent: updated,
        sessionId: cleanSessionId,
        provider: boundProvider,
        taskId: dispatchTaskId,
      });
    } catch (error) {
      console.warn(
        `[WARN] Failed to persist bootstrapped session "${cleanSessionId}" for agent "${agent.id}":`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  const dispatchPty = options.dispatchPty ?? ((input) => dispatchManagedPtySession(input));
  try {
    const result = dispatchPty({
      taskId: dispatchTaskId,
      agentId: agent.id,
      provider,
      cwd,
      prompt,
      bypassPermissions: true,
      onSessionBound: (boundId) => {
        persistBoundSession(boundId, provider);
      },
    });
    if (result.sessionId?.trim()) {
      persistBoundSession(result.sessionId, result.provider);
    }
    return {
      status: 'dispatched',
      dispatchStatus: result.status,
      taskId: dispatchTaskId,
      sessionId: result.sessionId ?? null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[WARN] Initial session bootstrap failed for agent "${agent.id}" (${provider}):`, message);
    return { status: 'failed', error: message };
  }
}

export function resolveDeterministicPokemonId(options: {
  taskId?: string | null;
  nodeId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
}): number {
  if (options.taskId?.trim() === PINNED_FRIDAY_TASK_ID) {
    return FRIDAY_POKEMON_ID;
  }
  const normalizedNode = options.nodeId?.trim() || 'node-self';
  const cleanSession = options.sessionId?.trim();
  const seed = cleanSession
    ? `${normalizedNode}:session:${cleanSession}`
    : `${normalizedNode}:agent:${options.agentId?.trim() || 'agent'}`;
  const index = hashFnv1a32(seed) % AGENT_POKEMON_POOL.length;
  return AGENT_POKEMON_POOL[index];
}

/**
 * Resolves a deterministic 1st-stage base-form starter Pokémon ID (`BASE_FORM_POKEMON_IDS`,
 * excluding #25 Pikachu & #493 Arceus) when an agent is created without an explicit partner.
 */
export function resolveDeterministicBaseFormPokemonId(options: {
  taskId?: string | null;
  nodeId?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
}): number {
  if (options.taskId?.trim() === PINNED_FRIDAY_TASK_ID) {
    return FRIDAY_POKEMON_ID;
  }
  const normalizedNode = options.nodeId?.trim() || 'node-self';
  const cleanSession = options.sessionId?.trim();
  const seed = cleanSession
    ? `${normalizedNode}:session:${cleanSession}`
    : `${normalizedNode}:agent:${options.agentId?.trim() || 'agent'}`;
  const index = hashFnv1a32(seed) % BASE_FORM_AGENT_POKEMON_POOL.length;
  return BASE_FORM_AGENT_POKEMON_POOL[index];
}

/** Infers one of the 4 canonical roles (`总控` | `工程全栈` | `算法全栈` | `项目验收`) for a legacy task/session. */
export function inferLegacyAgentRole(options: {
  taskId: string;
  taskTitle?: string | null;
  sessionLabel?: string | null;
}): string {
  const cleanId = options.taskId.trim().toLowerCase();
  if (cleanId === PINNED_FRIDAY_TASK_ID) {
    return '总控';
  }

  const combined = `${cleanId} ${options.taskTitle ?? ''} ${options.sessionLabel ?? ''}`.toLowerCase();
  if (combined.includes('星期五') || combined.includes('总控')) {
    return '总控';
  }
  if (
    combined.includes('gpu')
    || combined.includes('训练')
    || combined.includes('train')
    || combined.includes('算法')
    || combined.includes('模型')
    || combined.includes('推理')
    || combined.includes('infer')
    || combined.includes('评测')
    || /\beval\b/.test(combined)
    || /\bml\b/.test(combined)
  ) {
    return '算法全栈';
  }
  if (
    combined.includes('调研')
    || combined.includes('压测')
    || combined.includes('stress')
    || combined.includes('测试')
    || /\btest\b/.test(combined)
    || /\bqa\b/.test(combined)
    || combined.includes('验收')
    || combined.includes('述职')
    || combined.includes('产品')
    || combined.includes('项目经理')
    || /\bpm\b/.test(combined)
  ) {
    return '项目验收';
  }
  if (
    combined.includes('前端')
    || combined.includes('frontend')
    || combined.includes('后端')
    || combined.includes('backend')
    || combined.includes('server')
    || combined.includes('mcp')
    || combined.includes('桌面')
    || combined.includes('desktop')
    || combined.includes('全栈')
    || combined.includes('fullstack')
    || combined.includes('webui')
    || combined.includes('告警')
    || combined.includes('排查')
    || combined.includes('kanban')
    || combined.includes('看板')
  ) {
    return '工程全栈';
  }
  return '工程全栈';
}

export function slugifyAgentId(raw: string, fallbackPrefix = 'agent'): string {
  const trimmed = raw.trim();
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const hasAsciiLetter = /[a-z]/.test(ascii);
  const hasNonAscii = /[^\x00-\x7f]/.test(trimmed);
  const isTooShort = ascii.length < 2 || (hasNonAscii && ascii.length < 3);
  if (ascii && hasAsciiLetter && !isTooShort && AGENT_ID_PATTERN.test(ascii)) {
    return ascii;
  }
  const suffix = trimmed
    ? crypto.createHash('sha256').update(trimmed).digest('hex').slice(0, 6)
    : crypto.randomBytes(3).toString('hex');
  return `${fallbackPrefix}-${suffix}`;
}

function assertValidAgentId(agentId: string): string {
  const trimmed = agentId.trim();
  if (!AGENT_ID_PATTERN.test(trimmed) || trimmed.includes('..')) {
    throw new AppError(`Invalid agent ID "${agentId}"`, {
      code: 'INVALID_AGENT_ID',
      statusCode: 400,
    });
  }
  return trimmed;
}

function normalizeProvider(raw: unknown, fallback = 'agy'): string {
  const clean = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return clean && VALID_PROVIDERS.has(clean) ? clean : fallback;
}

function normalizeAgentStatus(raw: unknown, fallback: AgentStatus = 'active'): AgentStatus {
  return typeof raw === 'string' && VALID_AGENT_STATUSES.has(raw.trim() as AgentStatus)
    ? (raw.trim() as AgentStatus)
    : fallback;
}

function normalizePokemonId(raw: unknown): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= POKEDEX_MIN_ID && raw <= POKEDEX_MAX_ID) {
    return raw;
  }
  throw new AppError(`avatarPokemonId must be an integer between ${POKEDEX_MIN_ID} and ${POKEDEX_MAX_ID}`, {
    code: 'INVALID_POKEMON_ID',
    statusCode: 400,
  });
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = path.resolve(candidatePath);
  const normRoot = path.resolve(rootPath);
  const rel = path.relative(normRoot, normCandidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function mergeRemoteAgentProjects(
  remoteProjects: AgentProjectSummary[] | undefined,
  borrowedProjects: AgentProjectSummary[] | undefined,
  remoteNodeId: string,
  localNodeId: string,
): AgentProjectSummary[] {
  const merged: AgentProjectSummary[] = [];
  const seen = new Set<string>();
  const pushUnique = (item: AgentProjectSummary, fallbackNodeId: string) => {
    const rawNodeId = item.projectNodeId?.trim();
    const resolvedProjectNodeId = rawNodeId || fallbackNodeId;
    const key = `${resolvedProjectNodeId}:${item.projectId}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({
      ...item,
      projectNodeId: resolvedProjectNodeId,
    });
  };
  for (const item of Array.isArray(remoteProjects) ? remoteProjects : []) {
    pushUnique(item, remoteNodeId);
  }
  for (const item of Array.isArray(borrowedProjects) ? borrowedProjects : []) {
    pushUnique(item, localNodeId);
  }
  return merged;
}

function mergeRemoteAgentArchivedProjects(
  remoteArchived: AgentArchivedProjectSummary[] | undefined,
  borrowedArchived: AgentArchivedProjectSummary[] | undefined,
  remoteNodeId: string,
  localNodeId: string,
): AgentArchivedProjectSummary[] {
  const merged: AgentArchivedProjectSummary[] = [];
  const seen = new Set<string>();
  const pushUnique = (item: AgentArchivedProjectSummary, fallbackNodeId: string) => {
    const rawNodeId = item.projectNodeId?.trim();
    const resolvedProjectNodeId = rawNodeId || fallbackNodeId;
    const key = `${resolvedProjectNodeId}:${item.projectId}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({
      ...item,
      projectNodeId: resolvedProjectNodeId,
    });
  };
  for (const item of Array.isArray(remoteArchived) ? remoteArchived : []) {
    pushUnique(item, remoteNodeId);
  }
  for (const item of Array.isArray(borrowedArchived) ? borrowedArchived : []) {
    pushUnique(item, localNodeId);
  }
  return merged;
}

/** Generates a role-tailored `AGENTS.md` for an Agent's personal workspace (`workbench/agents/<id>/AGENTS.md`). */
export function buildAgentAgentsMdTemplate(options: {
  id: string;
  name: string;
  role: string;
  workbenchRoot: string;
  workspaceDir: string;
  avatarPokemonId?: number | null;
}): string {
  const roleHint = ROLE_RESPONSIBILITY_HINTS[options.role] ?? '按项目目标协作推进研发、实验与交付任务。';
  const personaSection = renderPokemonPersonaSection(options.avatarPokemonId);
  return [
    `# Agent 档案：${options.name}（\`${options.id}\`）`,
    '',
    `- **人员 ID**：\`${options.id}\``,
    `- **职能分类**：\`${options.role}\``,
    `- **个人工作空间**：\`${options.workspaceDir}\`（存放你的个人记忆 \`memory.md\` 与笔记）`,
    `- **全局 Workbench 根目录**：\`${options.workbenchRoot}\`（可按项目需要自由读写全局仓库与目录，不受限于个人文件夹）`,
    '',
    ...(personaSection ? [personaSection, ''] : []),
    '## 职责定位',
    '',
    roleHint,
    '',
    '## 自主维护子任务看板与协作规范',
    '',
    '1. **项目与子任务看板维护（`friday-tasks` MCP）**：',
    '   - 接手项目需求后，先用 `list_tasks` / `get_task` 查看项目目标、现有子任务与关联仓库；',
    '   - **多步或独立需求自主建卡**：领到多步/独立研发需求时，由执行 Agent 自主调用 `create_task`（传入 `parentId` 与 `assigneeAgentId`）拆解子任务，并按进展用 `update_task` 登记进度与勾选题单；**几分钟的小微调不刷屏建碎片卡片**；',
    '   - **验收流转（5 态看板）**：任务自测验证完成后，将子任务状态推进到 **`in_review`（待验收）**（状态流：`todo` → `in_progress` → `in_review` → `done`），产出关键文件/报告时调用 `attach_task_artifact` 挂载；',
    '   - **项目结项沉淀（`SUMMARY.md`）**：项目结项时，将改动清单、关键决策与排查入口沉淀进对应项目目录文档（如 `SUMMARY.md`），并按下方四维规范将跨项目上层经验写入个人 `memory.md`。',
    '2. **透明沟通规范（`friday-group` MCP · 项目群优先 · 结构化 @）**：',
    '   - **结构化唤醒铁律**：正文里手打 `@名字` 仅作展示，**绝不触发唤醒或通知**！凡需要唤醒同事或提醒用户，必须在 `send_group_message` 的 `mentions` 参数中传入结构化 ID（`agent:<nodeId>:<agentId>`、`session:<nodeId>:<taskId>:<sessionId>`、`<nodeId>:<taskId>:<sessionId>`、`task:<nodeId>:<taskId>`，从 `list_group_members` 的 `mentionId` 或频道成员列表获取；裸显示名会被服务端 `400` 拒绝）；',
    '   - **项目群优先**：凡属于具体项目的派活、进度同步、验收汇报与跨人协作，一律优先发到对应项目专属群（`channelId="project:<uuid>"`），在 `mentions` 传目标同事结构化 ID（或 `"all"` 通知项目全员）精准唤醒（不传 `mentions` 时默认唤醒项目 PM），务必携带你的 `sessionId`；',
    '   - **工作总群**：`channelId="group"` 用于跨项目全局同步与重要结论汇报；多机总控对等，**总群不传 `mentions` 时不会自动唤醒任何一台机器的星期五**，需唤醒某机总控请显式传入对应 `agent:<nodeId>:<coordinatorId>`；',
    '   - **透明单聊**：`dm:...` / `toTaskId` 仅用于不属于具体项目的零散私事或无项目群场景；',
    '   - 仅在需要用户拍板、审批或存在阻塞异常时，才在 `mentions` 传入 `"user:global"` 或设置 `needsUserAttention=true`。',
    '3. **长期记忆沉淀规范（`memory.md` · 四维上层沉淀）**：',
    '   - **会话启动习惯**：新会话启动时先读个人 `memory.md`；凡涉及代码、文件或当前状态的记忆，一律先以当下实际为准，发现过时条目立即修正或删除；',
    '   - **主动沉淀 4 个上层维度**（不等结项——每次收到明确纠偏或认可、敲定高层决策、发现关键外部入口或完成阶段里程碑时主动更新）：',
    '     - **`user`（用户画像与偏好）**：用户与协作者的角色、技术背景、沟通风格、审美取向与长期工作偏好；',
    '     - **`feedback`（纠偏与确认规范）**：被纠正过「不要这样做」的避坑规矩，以及被明确认可「以后按此执行」的工作方式（写清规则 + 原因 + 适用场景）；',
    '     - **`project`（高层项目决策与约束）**：代码与 `git log` 读不出来的上层背景——架构选型理由、业务红线、非代码约定、关键外部依赖与阶段目标；',
    '     - **`reference`（外部系统与资料索引）**：文档库、看板、监控、部署节点与工具入口指针（只记入口，不抄全文）；',
    '   - **严格负面清单（严禁写入 `memory.md`）**：',
    '     - 不记具体操作流水账、单次调试步骤、临时待办或当前任务进度；',
    '     - 不记代码架构细节、文件路径、函数名（看代码即可，写记忆易过时误导）；',
    '     - 不记 Git 提交历史或改动清单（`git log` 与项目 `SUMMARY.md` 负责）；',
    '     - 不重复抄写 `AGENTS.md` 已有通用规矩；',
    '     - 严禁写入任何明文 API Key / Token / 密码。',
    '',
  ].join('\n');
}

/** Assembles a complete `AGENTS.md` from persisted two-layer templates (`global` + `role`) and optional extra instructions. */
export function assembleAgentAgentsMdFromTemplates(options: {
  id: string;
  name: string;
  role: string;
  workbenchRoot: string;
  workspaceDir: string;
  avatarPokemonId?: number | null;
  globalContent: string;
  roleContent?: string | null;
  extraInstructions?: string | null;
}): string {
  const sections: string[] = [
    [
      `# Agent 档案：${options.name}（\`${options.id}\`）`,
      '',
      `- **人员 ID**：\`${options.id}\``,
      `- **职能分类**：\`${options.role}\``,
      `- **个人工作空间**：\`${options.workspaceDir}\`（存放个人记忆 \`memory.md\` 与笔记）`,
      `- **全局 Workbench 根目录**：\`${options.workbenchRoot}\`（可按项目需要自由读写全局仓库与目录，不受限于个人文件夹）`,
    ].join('\n'),
  ];

  const personaSection = renderPokemonPersonaSection(options.avatarPokemonId);
  if (personaSection) {
    sections.push(personaSection);
  }

  const cleanGlobal = options.globalContent.trim();
  if (cleanGlobal) {
    sections.push(`## 通用协作规范\n\n${cleanGlobal}`);
  }

  const cleanRole = options.roleContent?.trim() || '';
  if (cleanRole) {
    sections.push(`## 职能定位与交付规范（${options.role}）\n\n${cleanRole}`);
  }

  const cleanExtra = options.extraInstructions?.trim() || '';
  if (cleanExtra) {
    sections.push(`## 补充说明\n\n${cleanExtra}`);
  }

  return `${sections.join('\n\n')}\n`;
}

/**
 * Syncs the generated profile header lines (`# Agent 档案：...` and `- **职能分类**：...`)
 * in an Agent's `AGENTS.md` while keeping custom body content and custom non-template files intact.
 */
function syncAgentAgentsMdProfileHeader(
  content: string,
  options: { id: string; name: string; role: string },
): string {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? content.slice(1) : content;
  if (!body.startsWith('# Agent 档案：')) {
    return content;
  }
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/\r?\n/);
  lines[0] = `# Agent 档案：${options.name}（\`${options.id}\`）`;

  const rolePrefix = '- **职能分类**：';
  const scanLimit = Math.min(lines.length, 15);
  for (let i = 1; i < scanLimit; i += 1) {
    if (lines[i].startsWith(rolePrefix)) {
      lines[i] = `${rolePrefix}\`${options.role}\``;
      break;
    }
  }
  return `${bom}${lines.join(eol)}`;
}

/** Generates an initial 4-dimension `memory.md` skeleton for an Agent's personal workspace. */
export function buildAgentMemoryTemplate(options: {
  id: string;
  name: string;
  role: string;
}): string {
  return [
    `# ${options.name}（\`${options.id}\`）长期记忆`,
    '',
    `- 职能：${options.role}`,
    '',
    '> 沉淀红线：只记跨会话复用的上层记忆；严禁写入操作流水账/临时进度、代码细节/文件路径/函数名、Git 提交清单、重复的 `AGENTS.md` 规矩，以及任何明文 API Key / Token / 密码。涉及代码或状态的条目先以当前实际为准，过时即删改。',
    '',
    '## 用户画像与偏好（User）',
    '',
    '（记录用户与协作者的角色、技术背景、沟通风格、审美取向与长期工作偏好。）',
    '',
    '## 纠偏与确认规范（Feedback）',
    '',
    '（记录被纠正过「不要这样做」的避坑规矩，以及被明确认可「以后按此执行」的工作方式：写清规则、原因与适用场景。）',
    '',
    '## 高层项目决策与约束（Project）',
    '',
    '（记录代码与 `git log` 读不出来的上层背景：架构选型理由、业务红线、非代码约定、关键外部依赖与阶段目标。）',
    '',
    '## 外部系统与资料索引（Reference）',
    '',
    '（记录文档库、看板、监控、部署节点与工具入口指针，只记入口不抄全文。）',
    '',
  ].join('\n');
}

/**
 * Creates the FRIDAY v3.0.0 Local-First Agents service managing `workbench_agents`,
 * personal workspaces (`workbench/agents/<id>/`), live PTY state hydration,
 * replicated remote agent mirrors (zero HTTP fan-out), and `sync_ops` emission.
 */
export function createAgentsService(options: AgentsServiceOptions) {
  const workbenchRoot = path.resolve(options.workbenchRoot);
  const agentsRoot = path.join(workbenchRoot, 'agents');
  const agentsRepository = options.agentsRepository ?? workbenchAgentsDb;
  const tasksRepository = options.tasksRepository ?? workbenchTasksDb;
  const nodesService = options.nodesService;
  const syncService = options.syncService;
  const nodeId = options.nodeId?.trim() || nodesService?.getSelfId?.() || 'node-self';
  const nodeName = options.nodeName?.trim() || nodesService?.getSelfDisplayName?.() || getLocalMachineName();
  const lastEmittedSyncOps = new Map<string, SyncOpRecord[]>();

  function emitAgentUpsertSyncOp(agent: AgentRecord, extraOps: SyncOpRecord[] = []): SyncOpRecord | undefined {
    if (!syncService) return undefined;
    const ownerPeerId = syncService.getSelfPeerId();
    const rev = syncService.repository.getNextAgentRev(ownerPeerId, agent.id);
    const { op } = syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${ownerPeerId}:${agent.id}`,
      opType: 'upsert',
      payload: {
        ownerPeerId,
        agentId: agent.id,
        name: agent.name,
        role: agent.role,
        avatarPokemonId: agent.avatarPokemonId ?? null,
        level: agent.level ?? 1,
        exp: agent.exp ?? 0,
        totalTokens: agent.expTokens ?? 0,
        everstone: Boolean(agent.everstone),
        status: agent.status,
        boundSessionId: agent.sessionId ?? null,
        provider: agent.provider,
        rev,
        deletedAt: null,
      },
      suppressLiveWakeup: true,
    });
    lastEmittedSyncOps.set(agent.id, [op, ...extraOps]);
    return op;
  }

  function emitAgentDeleteSyncOp(agentId: string): SyncOpRecord | undefined {
    if (!syncService) return undefined;
    const ownerPeerId = syncService.getSelfPeerId();
    const rev = syncService.repository.getNextAgentRev(ownerPeerId, agentId);
    const { op } = syncService.emitLocalOp({
      domain: 'agent',
      entityKey: `${ownerPeerId}:${agentId}`,
      opType: 'delete',
      payload: {
        ownerPeerId,
        agentId,
        rev,
        deletedAt: new Date().toISOString(),
      },
      suppressLiveWakeup: true,
    });
    lastEmittedSyncOps.set(agentId, [op]);
    return op;
  }

  function emitTaskMemberSyncOp(input: {
    projectOwnerPeerId: string;
    projectId: string;
    agentOwnerPeerId: string;
    agentId: string;
    memberRole: string;
    joinedAt?: string;
    unboundAt?: string | null;
    deletedAt?: string | null;
  }): SyncOpRecord | undefined {
    if (!syncService) return undefined;
    const rev = syncService.repository.getNextTaskMemberRev(
      input.projectOwnerPeerId,
      input.projectId,
      input.agentOwnerPeerId,
      input.agentId,
    );
    const { op } = syncService.emitLocalOp({
      domain: 'task_member',
      entityKey: `${input.projectOwnerPeerId}:${input.projectId}:${input.agentOwnerPeerId}:${input.agentId}`,
      opType: input.deletedAt ? 'delete' : 'upsert',
      payload: {
        projectOwnerPeerId: input.projectOwnerPeerId,
        projectId: input.projectId,
        agentOwnerPeerId: input.agentOwnerPeerId,
        agentId: input.agentId,
        memberRole: input.memberRole,
        joinedAt: input.joinedAt ?? new Date().toISOString(),
        unboundAt: input.unboundAt ?? null,
        rev,
        deletedAt: input.deletedAt ?? null,
      },
      suppressLiveWakeup: true,
    });
    return op;
  }

  function hydrateReplicatedRemoteAgent(
    rep: ReplicatedAgentRecord,
    displayName: string,
    replicatedTasksByKey: ReadonlyMap<string, { title: string; status: WorkbenchTaskStatus }>,
    allMembers: readonly ReturnType<SyncService['repository']['listReplicatedTaskMembers']>[number][],
    allSubtasks: readonly ReturnType<SyncService['repository']['listReplicatedSubtasks']>[number][],
  ): AgentRecord {
    const progression = calcAgentProgression(rep.totalTokens, rep.avatarPokemonId, rep.everstone);
    const projects: AgentProjectSummary[] = [];
    const archivedProjects: AgentArchivedProjectSummary[] = [];
    for (const m of allMembers) {
      if (m.agentOwnerPeerId !== rep.ownerPeerId || m.agentId !== rep.agentId) continue;
      const taskKey = `${m.projectOwnerPeerId}\0${m.projectId}`;
      const proj = replicatedTasksByKey.get(taskKey);
      const projTitle = proj?.title ?? m.projectId;
      const projStatus = proj?.status ?? 'in_progress';
      if (m.unboundAt || projStatus === 'archived') {
        archivedProjects.push({
          projectId: m.projectId,
          projectNodeId: m.projectOwnerPeerId,
          projectTitle: projTitle,
          projectStatus: projStatus,
          memberRole: m.memberRole,
          joinedAt: m.joinedAt,
          unboundAt: m.unboundAt,
        });
      } else {
        projects.push({
          projectId: m.projectId,
          projectNodeId: m.projectOwnerPeerId,
          projectTitle: projTitle,
          projectStatus: projStatus,
          memberRole: m.memberRole,
          joinedAt: m.joinedAt,
        });
      }
    }
    const assignedTasks: AgentAssignedTaskSummary[] = [];
    for (const sub of allSubtasks) {
      if (sub.assigneePeerId !== rep.ownerPeerId || sub.assigneeAgentId !== rep.agentId) continue;
      const parent = replicatedTasksByKey.get(`${sub.ownerPeerId}\0${sub.parentTaskId}`);
      assignedTasks.push({
        id: sub.subtaskId,
        nodeId: sub.ownerPeerId,
        parentId: sub.parentTaskId,
        parentTitle: parent?.title ?? sub.parentTaskId,
        title: sub.title,
        status: sub.status,
        priority: sub.priority,
        updatedAt: sub.updatedHlc,
      });
    }
    return {
      id: rep.agentId,
      nodeId: rep.ownerPeerId,
      nodeName: displayName,
      name: rep.name,
      role: rep.role,
      provider: rep.provider,
      sessionId: rep.boundSessionId,
      avatarPokemonId: rep.avatarPokemonId,
      expTokens: rep.totalTokens,
      everstone: rep.everstone,
      workspaceDir: '',
      launchCwd: '',
      status: rep.status,
      createdAt: '',
      updatedAt: rep.updatedHlc,
      projects,
      archivedProjects,
      assignedTasks,
      alive: false,
      busy: false,
      ptyState: 'unknown',
      exp: progression.exp,
      level: progression.level,
      currentLevelExp: progression.currentLevelExp,
      nextLevelExp: progression.nextLevelExp,
      levelProgressPct: progression.progressPct,
      isMaxLevel: progression.isMaxLevel,
      availableEvolutions: progression.availableEvolutions,
    };
  }
  const broadcast = options.broadcast ?? ((payload) => broadcastToConnectedClients(JSON.stringify(payload)));
  const listAllPtySnapshots = options.listAllPtySnapshots ?? listAllManagedPtySnapshots;
  const stopManagedPtyForSession =
    options.stopManagedPtyForSession
    ?? (({ provider, sessionId }: { provider: string; sessionId: string }): boolean => {
      const entry = findManagedPtyBySessionId(provider, [sessionId]);
      if (!entry) return false;
      const [, session] = entry;
      if (session.cancelPendingInjection) {
        const cancel = session.cancelPendingInjection;
        session.cancelPendingInjection = undefined;
        session.pendingInjection = false;
        try {
          cancel();
        } catch {
          // Ignore cancellation errors.
        }
      }
      if (process.platform === 'win32' && typeof session.pty.pid === 'number' && session.pty.pid > 0) {
        try {
          const killer = spawn('taskkill', ['/PID', String(session.pty.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
          killer.on('error', () => undefined);
          killer.unref();
        } catch {
          // Fall through to direct PTY kill below.
        }
      }
      try {
        session.pty.kill();
      } catch {
        // Process may have already exited.
      }
      return true;
    });
  const stopAgentPtys = async (input: {
    agentId: string;
    sessionId?: string | null;
    provider?: string | null;
  }): Promise<void> => {
    const stopAllForAgent = options.stopManagedPtysForAgent ?? stopManagedPtysForAgent;
    try {
      await stopAllForAgent({
        agentId: input.agentId,
        sessionId: input.sessionId ?? null,
        provider: input.provider ?? null,
      });
    } catch {
      // Best-effort agent PTY cleanup must not block lifecycle mutations.
    }
    const cleanSessionId = input.sessionId?.trim() || null;
    if (options.stopManagedPtyForSession && cleanSessionId && input.provider) {
      try {
        await options.stopManagedPtyForSession({
          provider: input.provider,
          sessionId: cleanSessionId,
        });
      } catch {
        // Best-effort session PTY cleanup.
      }
    }
  };
  const collectSessionTokens = options.collectSessionTokens ?? collectSessionNonCachedTokens;
  const preTrustClaudeDir = options.ensureClaudeProjectTrusted ?? ensureClaudeProjectTrusted;
  const isCommandAvailable = options.isCommandAvailable ?? ((commands: readonly string[]) => isCommandInPath(commands));
  const probeProviders = options.probeProviders ?? probeAvailableProviders;
  const switchingAgentIds = new Set<string>();
  const latestSwitchBatchByAgent = new Map<string, string>();
  const switchFlushDelayMs =
    typeof options.switchFlushDelayMs === 'number' && options.switchFlushDelayMs >= 0
      ? options.switchFlushDelayMs
      : DEFAULT_SWITCH_FLUSH_DELAY_MS;
  const extractHandoff = options.extractHandoff ?? extractHandoffDigest;
  const dispatchPty = options.dispatchPty ?? ((input: DispatchManagedPtyInput) => dispatchManagedPtySession(input));

  const isManagedProviderInstalled = (provider: SupportedAgentProviderId): boolean => {
    if (options.isProviderInstalled) {
      return options.isProviderInstalled(provider);
    }
    const spec = SUPPORTED_PROVIDER_SPEC_MAP.get(provider);
    return spec ? isCommandAvailable(spec.commands) : false;
  };

  /**
   * Authoritative async install probe used by `switchAgentProvider` (P0-7):
   * delegates to Track A's `probeAvailableProviders()` in production so `/api/providers/available`
   * and `POST /api/agents/:id/switch-provider` share the exact same installation truth source.
   */
  const isProviderReadyForSwitch = async (provider: SupportedAgentProviderId): Promise<boolean> => {
    if (options.isProviderInstalled) {
      return options.isProviderInstalled(provider);
    }
    if (options.isCommandAvailable) {
      const spec = SUPPORTED_PROVIDER_SPEC_MAP.get(provider);
      return spec ? options.isCommandAvailable(spec.commands) : false;
    }
    try {
      const probed = await probeProviders();
      const match = probed.providers.find((item) => item.provider === provider);
      return Boolean(match?.installed && match.supportsManagedAgent);
    } catch {
      return isManagedProviderInstalled(provider);
    }
  };

  /**
   * Cleans up per-agent private MCP/config artifacts via the provider adapter registry (P0-3).
   * When `allProviders` is true (permanent deletion), sweeps every registered adapter so no
   * residual `0600` configs survive from prior engine switches.
   */
  const cleanupOldProviderMcpArtifacts = async (
    provider: string,
    agentId: string,
    cleanupOptions?: { allProviders?: boolean },
  ): Promise<void> => {
    const normalized = provider.trim().toLowerCase();
    try {
      if (cleanupOptions?.allProviders) {
        for (const adapter of listProviderAdapters()) {
          try {
            adapter.cleanupAgentArtifacts?.(agentId);
          } catch {
            // Continue cleaning remaining adapters.
          }
        }
        removePerAgentClaudeMcpConfigFile(agentId);
      } else {
        const adapter = getProviderAdapter(normalized);
        if (adapter?.cleanupAgentArtifacts) {
          adapter.cleanupAgentArtifacts(agentId);
        } else if (normalized === 'claude') {
          removePerAgentClaudeMcpConfigFile(agentId);
        }
      }
      if (options.cleanupProviderArtifacts) {
        await options.cleanupProviderArtifacts(normalized, agentId);
      }
    } catch {
      // Best-effort cleanup of stale provider MCP artifacts must not fail lifecycle operations.
    }
  };

  const toPublicSessionHistoryItem = (row: AgentSessionHistoryDbRecord): AgentSessionHistoryItem => ({
    id: String(row.id),
    agentId: row.agentId,
    nodeId: row.nodeId,
    provider: row.provider,
    sessionId: row.sessionId,
    transcriptFilename: row.transcriptPath ? path.basename(row.transcriptPath) : null,
    handoffFilename: row.handoffPath ? path.basename(row.handoffPath) : null,
    hasHandoff: Boolean(row.handoffPath),
    expTokens: row.expTokens,
    switchReason: row.switchReason,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  });

  const listAvailableProviders = async (): Promise<AvailableProvidersPayload> => {
    let providers: AvailableProviderItem[];
    if (options.isProviderInstalled || options.isCommandAvailable) {
      providers = SUPPORTED_PROVIDER_SPECS.map((spec) => ({
        id: spec.id,
        label: spec.label,
        installed: isManagedProviderInstalled(spec.id),
        supported: true,
      }));
    } else {
      try {
        const probed = await probeProviders();
        const probeById = new Map(probed.providers.map((item) => [item.provider, item]));
        providers = SUPPORTED_PROVIDER_SPECS.map((spec) => {
          const hit = probeById.get(spec.id);
          return {
            id: spec.id,
            label: spec.label,
            installed: Boolean(hit?.installed && hit.supportsManagedAgent),
            supported: true,
            ...(hit?.models !== undefined ? { models: hit.models } : {}),
          };
        });
      } catch {
        providers = SUPPORTED_PROVIDER_SPECS.map((spec) => ({
          id: spec.id,
          label: spec.label,
          installed: isManagedProviderInstalled(spec.id),
          supported: true,
        }));
      }
    }
    const defaultProvider: SupportedAgentProviderId =
      providers.find((item) => item.installed)?.id ?? 'agy';
    return {
      nodeId,
      defaultProvider,
      providers,
    };
  };

  type LivePtyIndex = {
    bySessionId: Map<string, ManagedPtyStatusSnapshot>;
    byAgentId: Map<string, ManagedPtyStatusSnapshot>;
  };

  const buildLivePtyIndex = (): LivePtyIndex => {
    const bySessionId = new Map<string, ManagedPtyStatusSnapshot>();
    const byAgentId = new Map<string, ManagedPtyStatusSnapshot>();
    for (const snap of listAllPtySnapshots()) {
      if (snap.provider === 'plain-shell') continue;
      if (snap.agentId?.trim()) {
        const agentKey = snap.agentId.trim();
        const existingByAgent = byAgentId.get(agentKey);
        if (!existingByAgent || (!existingByAgent.alive && snap.alive)) {
          byAgentId.set(agentKey, snap);
        }
      }
      if (!snap.sessionId) continue;
      const key = snap.sessionId.trim().toLowerCase();
      const existing = bySessionId.get(key);
      if (!existing || (!existing.alive && snap.alive)) {
        bySessionId.set(key, snap);
      }
    }
    return { bySessionId, byAgentId };
  };

  const syncAgentSessionTokens = async (row: WorkbenchAgentDbRecord): Promise<WorkbenchAgentDbRecord> => {
    if (row.nodeId !== nodeId) return row;
    const cleanSessionId = row.sessionId?.trim();
    const cleanProvider = row.provider?.trim();
    if (!cleanSessionId || !cleanProvider) return row;
    try {
      const observed = await collectSessionTokens({
        provider: cleanProvider,
        sessionId: cleanSessionId,
      });
      if (typeof observed === 'number' && Number.isFinite(observed) && observed > 0) {
        const recorded = agentsRepository.recordSessionTokens(row.id, cleanSessionId, observed, row.nodeId);
        if (recorded.agent) {
          return recorded.agent;
        }
      }
    } catch {
      // Non-fatal: never block agent listing/reading if a transcript log is temporarily unreadable.
    }
    return row;
  };

  const syncAgentExpFromRow = async (row: WorkbenchAgentDbRecord): Promise<SyncAgentExpResult | null> => {
    try {
      if (row.nodeId !== nodeId || row.status === 'archived') {
        return null;
      }
      const beforeExpTokens = row.expTokens ?? 0;
      const beforeProgression = calcAgentProgression(
        beforeExpTokens,
        row.avatarPokemonId,
        Boolean(row.everstone),
      );
      const beforeEvoTargets = new Set(beforeProgression.availableEvolutions.map((edge) => edge.to));

      const refreshed = await syncAgentSessionTokens(row);
      const afterExpTokens = refreshed.expTokens ?? 0;
      const afterProgression = calcAgentProgression(
        afterExpTokens,
        refreshed.avatarPokemonId,
        Boolean(refreshed.everstone),
      );

      const expChanged = afterExpTokens > beforeExpTokens;
      const leveledUp = afterProgression.level > beforeProgression.level;
      const evolutionUnlocked = afterProgression.availableEvolutions.some(
        (edge) => !beforeEvoTargets.has(edge.to),
      );

      const projectsMap = agentsRepository.listAgentProjectsMap({ agentNodeId: refreshed.nodeId });
      const archivedProjectsMap = agentsRepository.listAgentArchivedProjectsMap({ agentNodeId: refreshed.nodeId });
      const assignedTasksMap = agentsRepository.listAgentAssignedTasksMap({ nodeId: refreshed.nodeId });
      const ptyBySession = buildLivePtyIndex();
      const agent = hydrateAgentRecord(
        refreshed,
        { projectsMap, archivedProjectsMap, assignedTasksMap },
        ptyBySession,
      );

      return {
        agent,
        expChanged,
        leveledUp,
        evolutionUnlocked,
      };
    } catch {
      return null;
    }
  };

  /**
   * Settles latest CLI non-cached tokens for a local active agent by `agentId`,
   * comparing before/after EXP, level, and unlocked evolutions without ever throwing.
   */
  const syncAgentExpById = async (agentId: string): Promise<SyncAgentExpResult | null> => {
    try {
      const cleanId = agentId?.trim();
      if (!cleanId || !AGENT_ID_PATTERN.test(cleanId)) {
        return null;
      }
      const row = agentsRepository.getAgent(cleanId);
      if (!row || row.nodeId !== nodeId || row.status === 'archived') {
        return null;
      }
      return await syncAgentExpFromRow(row);
    } catch {
      return null;
    }
  };

  /**
   * Settles latest CLI non-cached tokens for a local active agent matched by `sessionId`,
   * comparing before/after EXP, level, and unlocked evolutions without ever throwing.
   */
  const syncAgentExpBySession = async (sessionId: string): Promise<SyncAgentExpResult | null> => {
    try {
      const cleanSession = sessionId?.trim().toLowerCase();
      if (!cleanSession) {
        return null;
      }
      const localActiveAgents = agentsRepository.listAgents({ nodeId, includeArchived: false });
      const matched = localActiveAgents.find(
        (item) => item.sessionId?.trim().toLowerCase() === cleanSession,
      );
      if (!matched) {
        return null;
      }
      return await syncAgentExpFromRow(matched);
    } catch {
      return null;
    }
  };

  const hydrateAgentRecord = (
    row: WorkbenchAgentDbRecord,
    maps: {
      projectsMap: Map<string, AgentProjectSummary[]>;
      archivedProjectsMap: Map<string, AgentArchivedProjectSummary[]>;
      assignedTasksMap: Map<string, AgentAssignedTaskSummary[]>;
    },
    ptyIndex: LivePtyIndex,
  ): AgentRecord => {
    const pty =
      ptyIndex.byAgentId.get(row.id)
      ?? (row.sessionId ? ptyIndex.bySessionId.get(row.sessionId.toLowerCase()) : undefined);
    const ptyState: GroupMemberPtyState = pty?.state ?? 'unknown';
    const progression = calcAgentProgression(
      row.expTokens ?? 0,
      row.avatarPokemonId,
      Boolean(row.everstone),
    );
    return {
      ...row,
      nodeName: row.nodeId === nodeId ? nodeName : row.nodeId,
      projects: maps.projectsMap.get(row.id) ?? [],
      archivedProjects: maps.archivedProjectsMap.get(row.id) ?? [],
      assignedTasks: maps.assignedTasksMap.get(row.id) ?? [],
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
  };

  const buildAgentsMdContentFromDb = (input: {
    id: string;
    name: string;
    role: string;
    workspaceDir: string;
    avatarPokemonId?: number | null;
    agentsMdOverride?: string;
    customAgentsMd?: string;
    extraInstructions?: string;
  }): string => {
    if (input.agentsMdOverride?.trim()) {
      return input.agentsMdOverride;
    }
    if (input.customAgentsMd?.trim()) {
      return input.customAgentsMd;
    }

    try {
      const globalTemplate = agentsRepository.getGlobalTemplate();
      const roleTemplate = agentsRepository.getRoleTemplateByName(input.role);
      return assembleAgentAgentsMdFromTemplates({
        id: input.id,
        name: input.name,
        role: input.role,
        workbenchRoot,
        workspaceDir: input.workspaceDir,
        avatarPokemonId: input.avatarPokemonId,
        globalContent: globalTemplate.content,
        roleContent: roleTemplate?.content ?? ROLE_RESPONSIBILITY_HINTS[input.role] ?? null,
        extraInstructions: input.extraInstructions,
      });
    } catch {
      return buildAgentAgentsMdTemplate({
        id: input.id,
        name: input.name,
        role: input.role,
        workbenchRoot,
        workspaceDir: input.workspaceDir,
        avatarPokemonId: input.avatarPokemonId,
      });
    }
  };

  const ensureAgentWorkspaceFiles = async (input: {
    id: string;
    name: string;
    role: string;
    workspaceDir: string;
    avatarPokemonId?: number | null;
    agentsMdOverride?: string;
    customAgentsMd?: string;
    extraInstructions?: string;
  }): Promise<string[]> => {
    const createdFiles: string[] = [];
    await fs.mkdir(input.workspaceDir, { recursive: true });

    const agentsMdPath = path.join(input.workspaceDir, 'AGENTS.md');
    try {
      await fs.access(agentsMdPath);
    } catch {
      const content = buildAgentsMdContentFromDb(input);
      await fs.writeFile(agentsMdPath, content, 'utf8');
      createdFiles.push(agentsMdPath);
    }

    const memoryMdPath = path.join(input.workspaceDir, 'memory.md');
    try {
      await fs.access(memoryMdPath);
    } catch {
      await fs.writeFile(
        memoryMdPath,
        buildAgentMemoryTemplate({ id: input.id, name: input.name, role: input.role }),
        'utf8',
      );
      createdFiles.push(memoryMdPath);
    }

    return createdFiles;
  };

  const syncAgentPokemonPersonaFile = async (
    workspaceDir: string,
    avatarPokemonId: number | null | undefined,
    syncOptions: { insertIfMissing?: boolean } = {},
  ): Promise<boolean> => {
    if (avatarPokemonId == null) return false;
    const agentsMdPath = path.join(workspaceDir, 'AGENTS.md');
    try {
      const current = await fs.readFile(agentsMdPath, 'utf8');
      const next = upsertPokemonPersonaInAgentsMd(current, avatarPokemonId, syncOptions);
      if (next !== current) {
        await fs.writeFile(agentsMdPath, next, 'utf8');
        return true;
      }
    } catch {
      // Missing or unreadable workspace AGENTS.md must never block agent lifecycle actions.
    }
    return false;
  };

  /**
   * Idempotently backfills or refreshes the marker-delimited Pokémon persona section in `AGENTS.md`
   * for all active local agents that already have a bound `avatarPokemonId`, strictly preserving
   * every hand-written section and never touching `memory.md`.
   */
  const syncExistingAgentsPokemonPersonas = async (): Promise<{ syncedAgentIds: string[] }> => {
    const activeAgents = agentsRepository.listAgents({ nodeId, includeArchived: false });
    const syncedAgentIds: string[] = [];
    for (const agent of activeAgents) {
      if (agent.avatarPokemonId == null || !agent.workspaceDir) continue;
      const changed = await syncAgentPokemonPersonaFile(agent.workspaceDir, agent.avatarPokemonId, {
        insertIfMissing: true,
      });
      if (changed) {
        syncedAgentIds.push(agent.id);
      }
    }
    return { syncedAgentIds };
  };

  const pickUniqueAgentId = (baseCandidate: string, sessionId: string): string => {
    let candidate = slugifyAgentId(baseCandidate);
    if (!agentsRepository.hasAgent(candidate)) {
      return candidate;
    }
    const shortSession = sessionId.replace(/[^a-zA-Z0-9]/g, '').toLowerCase().slice(0, 6) || crypto.randomBytes(3).toString('hex');
    candidate = slugifyAgentId(`${candidate}-${shortSession}`);
    if (!agentsRepository.hasAgent(candidate)) {
      return candidate;
    }
    return slugifyAgentId(`${candidate}-${crypto.randomBytes(2).toString('hex')}`);
  };

  /**
   * Idempotently ensures THIS machine has at least one active local coordinator (`role: '总控'`)
   * in `workbench_agents` so fresh Windows/Linux/Mac nodes participate as peer-equal nodes out of the box
   * without duplicating an existing coordinator (e.g. `friday-high`).
   */
  const ensureLocalCoordinatorAgent = async (): Promise<{
    agent: WorkbenchAgentDbRecord;
    created: boolean;
    createdWorkspaceFiles: string[];
  }> => {
    agentsRepository.ensureDefaultTemplatesSeeded();
    const existingActive = agentsRepository.listAgents({ nodeId, includeArchived: false });
    const existingCoord = existingActive.find((a) => a.role.trim() === '总控');
    if (existingCoord) {
      return { agent: existingCoord, created: false, createdWorkspaceFiles: [] };
    }

    await fs.mkdir(agentsRoot, { recursive: true });
    let coordinatorId = PINNED_FRIDAY_TASK_ID;
    if (agentsRepository.hasAgent(coordinatorId)) {
      coordinatorId = agentsRepository.hasAgent('friday')
        ? pickUniqueAgentId('friday', crypto.randomBytes(3).toString('hex'))
        : 'friday';
    }

    const detectedProvider = (await listAvailableProviders()).defaultProvider;

    const workspaceDir = path.join(agentsRoot, coordinatorId);
    const launchCwd = workspaceDir;
    const createdWorkspaceFiles = await ensureAgentWorkspaceFiles({
      id: coordinatorId,
      name: '星期五',
      role: '总控',
      workspaceDir,
    });
    const agent = agentsRepository.createAgent({
      id: coordinatorId,
      nodeId,
      name: '星期五',
      role: '总控',
      provider: detectedProvider,
      sessionId: null,
      avatarPokemonId: null,
      workspaceDir,
      launchCwd,
      status: 'active',
    });
    if (detectedProvider === 'claude') {
      try {
        preTrustClaudeDir(workspaceDir);
      } catch {
        // Non-fatal: never block coordinator bootstrap on Claude trust cache errors.
      }
    }
    return { agent, created: true, createdWorkspaceFiles };
  };

  /**
   * Idempotently migrates legacy local coordinators whose `launchCwd` or bound `sessions.project_path`
   * still points at `<workbenchRoot>/tasks/_friday` to their unified personal `workspaceDir` (`<workbenchRoot>/agents/<id>`):
   * - When `launchCwd` points at `tasks/_friday`, no-clobber copies `.claude/` and non-symlink `CLAUDE.md` / `.mcp.json`.
   * - For Claude coordinators (or Claude bound sessions), no-clobber copies `~/.claude/projects/<encoded-old>` transcripts
   *   into `~/.claude/projects/<encoded-workspaceDir>` and pre-trusts `workspaceDir`.
   * - Ensures a `projects` FK row exists for `workspaceDir` and updates bound `sessions.project_path` (and migrated `jsonl_path`).
   * - Updates `workbench_agents.launch_cwd = workspaceDir` in SQLite so subsequent startups are strict zero-op.
   */
  const coordinatorSessionStore: CoordinatorSessionStore | null = options.getSessionsDb
    ? createSqliteCoordinatorSessionStore(options.getSessionsDb)
    : !options.agentsRepository
      ? createSqliteCoordinatorSessionStore(() => {
          try {
            return getConnection();
          } catch {
            return null;
          }
        })
      : null;

  const migrateLegacyCoordinatorLaunchCwds = async (): Promise<{ migratedAgentIds: string[] }> => {
    const activeAgents = agentsRepository.listAgents({ nodeId, includeArchived: false });
    const legacyFridayTaskDir = path.join(workbenchRoot, 'tasks', PINNED_FRIDAY_TASK_ID);
    const legacyKey = normalizeComparableFsPath(legacyFridayTaskDir);
    const claudeConfigDir = options.claudeConfigDir?.trim()
      ? path.resolve(options.claudeConfigDir.trim())
      : resolveClaudeConfigDir();
    const claudeProjectsRoot = path.join(claudeConfigDir, 'projects');
    const migratedAgentIds: string[] = [];

    for (const agent of activeAgents) {
      if (agent.role.trim() !== '总控') continue;
      const oldLaunchCwd = agent.launchCwd?.trim() || '';
      const workspaceDir = agent.workspaceDir?.trim() || '';
      if (!workspaceDir) continue;
      const workspaceKey = normalizeComparableFsPath(workspaceDir);
      if (workspaceKey === legacyKey) continue;

      const needsLaunchCwdMigration =
        Boolean(oldLaunchCwd) && normalizeComparableFsPath(oldLaunchCwd) === legacyKey;

      const boundSessionId = agent.sessionId?.trim() || '';
      const legacyBoundSessions =
        boundSessionId && coordinatorSessionStore
          ? coordinatorSessionStore
              .findSessionsByBoundId(boundSessionId)
              .filter(
                (row) =>
                  Boolean(row.projectPath?.trim())
                  && normalizeComparableFsPath(row.projectPath as string) === legacyKey,
              )
          : [];
      const needsSessionProjectPathMigration = legacyBoundSessions.length > 0;

      if (!needsLaunchCwdMigration && !needsSessionProjectPathMigration) continue;

      const legacySourceDir = needsLaunchCwdMigration ? oldLaunchCwd : legacyFridayTaskDir;
      await fs.mkdir(workspaceDir, { recursive: true });
      const guardRoots = [legacySourceDir, workspaceDir];

      if (needsLaunchCwdMigration) {
        try {
          await copyDirectoryNoClobber(
            path.join(legacySourceDir, '.claude'),
            path.join(workspaceDir, '.claude'),
            guardRoots,
          );
        } catch {
          // Non-fatal: continue migrating remaining config files and launch_cwd.
        }

        for (const configFile of ['CLAUDE.md', '.mcp.json'] as const) {
          try {
            const srcFile = path.join(legacySourceDir, configFile);
            const stat = await safeLstat(srcFile);
            if (stat && stat.isFile() && !stat.isSymbolicLink()) {
              await copyFileNoClobber(srcFile, path.join(workspaceDir, configFile));
            }
          } catch {
            // Non-fatal.
          }
        }
      }

      const involvesClaude =
        agent.provider === 'claude' || legacyBoundSessions.some((row) => row.provider === 'claude');
      const oldClaudeCandidateDirs = new Set<string>();
      const destClaudeProjectDir = path.join(
        claudeProjectsRoot,
        encodeClaudeProjectDirName(workspaceDir),
      );

      if (involvesClaude) {
        oldClaudeCandidateDirs.add(
          path.join(claudeProjectsRoot, encodeClaudeProjectDirName(legacySourceDir)),
        );
        for (const row of legacyBoundSessions) {
          if (row.projectPath?.trim()) {
            oldClaudeCandidateDirs.add(
              path.join(claudeProjectsRoot, encodeClaudeProjectDirName(row.projectPath)),
            );
          }
        }
        try {
          const realOld = await fs.realpath(legacySourceDir);
          if (realOld !== path.resolve(legacySourceDir)) {
            oldClaudeCandidateDirs.add(
              path.join(claudeProjectsRoot, encodeClaudeProjectDirName(realOld)),
            );
          }
        } catch {
          // Legacy tasks/_friday directory may no longer exist on disk.
        }

        for (const srcClaudeProjectDir of oldClaudeCandidateDirs) {
          if (normalizeComparableFsPath(srcClaudeProjectDir) === normalizeComparableFsPath(destClaudeProjectDir)) {
            continue;
          }
          try {
            await copyDirectoryNoClobber(srcClaudeProjectDir, destClaudeProjectDir, [
              srcClaudeProjectDir,
              destClaudeProjectDir,
            ]);
          } catch {
            // Non-fatal: never block startup migration on transcript copy errors.
          }
        }

        try {
          preTrustClaudeDir(workspaceDir);
        } catch {
          // Non-fatal: never block startup migration on Claude trust cache errors.
        }
      }

      if (needsSessionProjectPathMigration && coordinatorSessionStore) {
        for (const row of legacyBoundSessions) {
          let nextJsonlPath: string | undefined;
          if (row.provider === 'claude' && row.jsonlPath?.trim()) {
            for (const oldDir of oldClaudeCandidateDirs) {
              if (isSameOrInsidePath(row.jsonlPath, oldDir)) {
                const rel = path.relative(oldDir, row.jsonlPath);
                const candidate = path.join(destClaudeProjectDir, rel);
                if (await safeLstat(candidate)) {
                  nextJsonlPath = candidate;
                }
                break;
              }
            }
          }
          try {
            coordinatorSessionStore.updateSessionProjectPath({
              sessionId: row.sessionId,
              projectPath: workspaceDir,
              ...(nextJsonlPath ? { jsonlPath: nextJsonlPath } : {}),
            });
          } catch {
            // Non-fatal: never abort startup migration if an individual session row update fails.
          }
        }
      }

      if (needsLaunchCwdMigration) {
        agentsRepository.updateAgent(agent.id, {
          launchCwd: workspaceDir,
          updatedAt: new Date().toISOString(),
        });
      }

      migratedAgentIds.push(agent.id);
    }

    return { migratedAgentIds };
  };

  /**
   * Startup bootstrap (v2.6.0 SSOT): ensures this node has at least one active local coordinator
   * (`role: '总控'`), idempotently migrates legacy `tasks/_friday` coordinator `launchCwd`s into
   * their personal `workspaceDir`, and backfills Pokémon persona sections in `AGENTS.md`.
   */
  const ensureStartupCoordinator = async (): Promise<StartupCoordinatorResult> => {
    const ensuredCoordinator = await ensureLocalCoordinatorAgent();
    const migration = await migrateLegacyCoordinatorLaunchCwds();
    const personaSync = await syncExistingAgentsPokemonPersonas();
    return {
      createdAgentIds: ensuredCoordinator.created ? [ensuredCoordinator.agent.id] : [],
      createdWorkspaceFiles: ensuredCoordinator.createdWorkspaceFiles,
      syncedPersonaAgentIds: personaSync.syncedAgentIds,
      migratedCoordinatorAgentIds: migration.migratedAgentIds,
    };
  };

  const buildLocalBorrowedMemberships = (): BorrowedAgentProjectMembership[] => {
    try {
      const membersByProject = agentsRepository.listProjectMembersByNode({
        projectNodeId: nodeId,
        includeUnbound: true,
      });
      if (membersByProject.size === 0) return [];
      const taskMetaById = new Map<string, { title: string; status: WorkbenchTaskStatus }>();
      try {
        for (const task of tasksRepository.listTasks({ nodeId })) {
          taskMetaById.set(task.id, { title: task.title, status: task.status });
        }
      } catch {
        // Isolated tests may not initialize `workbench_tasks`.
      }
      const grouped = new Map<string, BorrowedAgentProjectMembership>();
      for (const [projectId, members] of membersByProject.entries()) {
        const meta = taskMetaById.get(projectId);
        const projectTitle = meta?.title || projectId;
        const projectStatus: WorkbenchTaskStatus = meta?.status || 'in_progress';
        const isArchivedTask = projectStatus.trim().toLowerCase() === 'archived';
        for (const member of members) {
          const agentNodeId = member.agentNodeId?.trim() || '';
          if (!agentNodeId || agentNodeId === nodeId) continue;
          const key = `${agentNodeId}\0${member.agentId}`;
          let entry = grouped.get(key);
          if (!entry) {
            entry = {
              agentNodeId,
              agentId: member.agentId,
              projects: [],
              archivedProjects: [],
            };
            grouped.set(key, entry);
          }
          if (member.unboundAt || isArchivedTask) {
            entry.archivedProjects.push({
              projectId,
              projectNodeId: nodeId,
              projectTitle,
              projectStatus: isArchivedTask ? 'archived' : projectStatus,
              memberRole: member.memberRole,
              joinedAt: member.joinedAt,
              unboundAt: member.unboundAt ?? null,
            });
          } else {
            entry.projects.push({
              projectId,
              projectNodeId: nodeId,
              projectTitle,
              projectStatus,
              memberRole: member.memberRole,
              joinedAt: member.joinedAt,
            });
          }
        }
      }
      return Array.from(grouped.values());
    } catch {
      return [];
    }
  };

  const mergeAssignedTasks = (
    primary: AgentAssignedTaskSummary[] | undefined,
    extra: AgentAssignedTaskSummary[] | undefined,
    primaryOwnerNodeId: string,
  ): AgentAssignedTaskSummary[] => {
    const merged: AgentAssignedTaskSummary[] = [];
    const seen = new Set<string>();
    for (const item of primary ?? []) {
      const effectiveNodeId = item.nodeId?.trim() || primaryOwnerNodeId;
      const key = `${effectiveNodeId}\0${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...item, nodeId: effectiveNodeId });
    }
    for (const item of extra ?? []) {
      const effectiveNodeId = item.nodeId?.trim() || nodeId;
      const key = `${effectiveNodeId}\0${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...item, nodeId: effectiveNodeId });
    }
    return merged;
  };

  const listAgents = async (queryOptions: ListAgentsQueryOptions = {}): Promise<ListAgentsPayload> => {
    const scope = queryOptions.scope === 'all' ? 'all' : 'local';
    const localRows = agentsRepository.listAgents({
      nodeId,
      includeArchived: queryOptions.includeArchived,
      role: queryOptions.role,
      query: queryOptions.query,
    });
    const refreshedLocalRows = await Promise.all(localRows.map((row) => syncAgentSessionTokens(row)));
    const projectsMap = agentsRepository.listAgentProjectsMap({ agentNodeId: nodeId });
    const archivedProjectsMap = agentsRepository.listAgentArchivedProjectsMap({ agentNodeId: nodeId });
    const assignedTasksMap = agentsRepository.listAgentAssignedTasksMap({ nodeId, assigneeNodeId: nodeId });
    const ptyBySession = buildLivePtyIndex();
    const localAgents = refreshedLocalRows.map((row) =>
      hydrateAgentRecord(row, { projectsMap, archivedProjectsMap, assignedTasksMap }, ptyBySession),
    );
    const localBorrowedMemberships = buildLocalBorrowedMemberships();
    const localBorrowedAssignedTasks: BorrowedAgentAssignedTasks[] =
      typeof agentsRepository.listBorrowedAssignedTasks === 'function'
        ? agentsRepository.listBorrowedAssignedTasks({ nodeId })
        : [];

    const nodes: AgentNodeQueryStatus[] = [
      {
        nodeId,
        nodeName,
        reachable: true,
        isLocal: true,
      },
    ];
    const allAgents: AgentRecord[] = [...localAgents];

    if (scope === 'all' && (nodesService || syncService)) {
      const remoteNodes = nodesService?.listStoredRemoteNodes() ?? [];
      const remoteNodeByPeerId = new Map<string, (typeof remoteNodes)[number]>();
      const visiblePeerIdSet = new Set<string>();
      for (const rn of remoteNodes) {
        const pid = (rn.peerId || rn.id || '').trim();
        if (!pid || pid === nodeId) continue;
        remoteNodeByPeerId.set(pid, rn);
        visiblePeerIdSet.add(pid);
      }
      // B30: Include active 2-hop relay peers present in `replicated_nodes` (unpaired peers are purged).
      const replicatedNodesByPeerId = new Map<string, ReturnType<SyncService['repository']['listReplicatedNodes']>[number]>();
      if (syncService) {
        for (const repNode of syncService.repository.listReplicatedNodes()) {
          const pid = repNode.peerId?.trim();
          if (!pid || pid === nodeId) continue;
          replicatedNodesByPeerId.set(pid, repNode);
          visiblePeerIdSet.add(pid);
        }
      }
      const visibleRemotePeerIds = [...visiblePeerIdSet];
      const replicatedTasksByKey = new Map<string, { title: string; status: WorkbenchTaskStatus }>();
      const allRepMembers = syncService
        ? syncService.repository.listReplicatedTaskMembers({ includeUnbound: true })
        : [];
      const allRepSubtasks = syncService
        ? syncService.repository.listReplicatedSubtasks()
        : [];
      if (syncService) {
        for (const rt of syncService.repository.listReplicatedTasks({ includeArchived: true })) {
          replicatedTasksByKey.set(`${rt.ownerPeerId}\0${rt.taskId}`, {
            title: rt.title,
            status: rt.status,
          });
        }
      }

      const roleFilter = queryOptions.role?.trim().toLowerCase() || '';
      const textQuery = queryOptions.query?.trim().toLowerCase() || '';

      // Read ALL paired + active 2-hop relayed nodes 100% locally from `replicated_agents` (zero HTTP fan-out).
      const remoteAgentsAll = syncService && visibleRemotePeerIds.length > 0
        ? syncService.repository.listReplicatedAgents({
            ownerPeerIds: visibleRemotePeerIds,
            includeArchived: queryOptions.includeArchived,
          })
        : [];

      const byPeer = new Map<string, ReplicatedAgentRecord[]>();
      for (const rep of remoteAgentsAll) {
        if (roleFilter && rep.role.toLowerCase() !== roleFilter) continue;
        if (
          textQuery
          && !rep.name.toLowerCase().includes(textQuery)
          && !rep.agentId.toLowerCase().includes(textQuery)
          && !rep.role.toLowerCase().includes(textQuery)
        ) {
          continue;
        }
        const list = byPeer.get(rep.ownerPeerId) ?? [];
        list.push(rep);
        byPeer.set(rep.ownerPeerId, list);
      }

      for (const peerId of visibleRemotePeerIds) {
        const remoteNode = remoteNodeByPeerId.get(peerId) ?? null;
        const repNode = replicatedNodesByPeerId.get(peerId) ?? syncService?.repository.getReplicatedNode(peerId) ?? null;
        const displayName = remoteNode
          ? (
              remoteNode.name?.trim()
              || repNode?.displayName
              || deriveNodeDisplayName(remoteNode.name, remoteNode.url, remoteNode.remoteHostname)
            )
          : (repNode?.displayName || peerId);
        const reachable = remoteNode ? (nodesService?.isPeerOnline?.(peerId) ?? false) : false;
        nodes.push({
          nodeId: peerId,
          nodeName: displayName,
          reachable,
          isLocal: false,
        });

        for (const rep of byPeer.get(peerId) ?? []) {
          let hydrated = hydrateReplicatedRemoteAgent(
            rep,
            displayName,
            replicatedTasksByKey,
            allRepMembers,
            allRepSubtasks,
          );
          const borrowed = localBorrowedMemberships.find(
            (b) => b.agentNodeId === peerId && b.agentId === rep.agentId,
          );
          if (borrowed) {
            hydrated = {
              ...hydrated,
              projects: mergeRemoteAgentProjects(hydrated.projects, borrowed.projects, peerId, nodeId),
              archivedProjects: mergeRemoteAgentArchivedProjects(
                hydrated.archivedProjects,
                borrowed.archivedProjects,
                peerId,
                nodeId,
              ),
            };
          }
          const borrowedTasks = localBorrowedAssignedTasks.find(
            (b) => b.agentNodeId === peerId && b.agentId === rep.agentId,
          );
          if (borrowedTasks) {
            hydrated = {
              ...hydrated,
              assignedTasks: mergeAssignedTasks(hydrated.assignedTasks, borrowedTasks.tasks, peerId),
            };
          }
          allAgents.push(hydrated);
        }
      }

      // Attach any remote-owned project memberships or subtasks that borrowed local agents (from replicated mirrors).
      if (syncService) {
        for (let i = 0; i < localAgents.length; i += 1) {
          const agent = allAgents[i]!;
          const remoteActive: AgentProjectSummary[] = [];
          const remoteArchived: AgentArchivedProjectSummary[] = [];
          for (const m of allRepMembers) {
            if (m.agentOwnerPeerId !== nodeId || m.agentId !== agent.id || m.projectOwnerPeerId === nodeId) {
              continue;
            }
            const proj = replicatedTasksByKey.get(`${m.projectOwnerPeerId}\0${m.projectId}`);
            const projTitle = proj?.title ?? m.projectId;
            const projStatus = proj?.status ?? 'in_progress';
            if (m.unboundAt || projStatus === 'archived') {
              remoteArchived.push({
                projectId: m.projectId,
                projectNodeId: m.projectOwnerPeerId,
                projectTitle: projTitle,
                projectStatus: projStatus,
                memberRole: m.memberRole,
                joinedAt: m.joinedAt,
                unboundAt: m.unboundAt,
              });
            } else {
              remoteActive.push({
                projectId: m.projectId,
                projectNodeId: m.projectOwnerPeerId,
                projectTitle: projTitle,
                projectStatus: projStatus,
                memberRole: m.memberRole,
                joinedAt: m.joinedAt,
              });
            }
          }
          const remoteTasks: AgentAssignedTaskSummary[] = [];
          for (const sub of allRepSubtasks) {
            if (sub.assigneePeerId !== nodeId || sub.assigneeAgentId !== agent.id || sub.ownerPeerId === nodeId) {
              continue;
            }
            const parent = replicatedTasksByKey.get(`${sub.ownerPeerId}\0${sub.parentTaskId}`);
            remoteTasks.push({
              id: sub.subtaskId,
              nodeId: sub.ownerPeerId,
              parentId: sub.parentTaskId,
              parentTitle: parent?.title ?? sub.parentTaskId,
              title: sub.title,
              status: sub.status,
              priority: sub.priority,
              updatedAt: sub.updatedHlc,
            });
          }
          if (remoteActive.length > 0 || remoteArchived.length > 0 || remoteTasks.length > 0) {
            allAgents[i] = {
              ...agent,
              ...(remoteActive.length > 0
                ? { projects: mergeRemoteAgentProjects(agent.projects, remoteActive, nodeId, nodeId) }
                : {}),
              ...(remoteArchived.length > 0
                ? {
                    archivedProjects: mergeRemoteAgentArchivedProjects(
                      agent.archivedProjects,
                      remoteArchived,
                      nodeId,
                      nodeId,
                    ),
                  }
                : {}),
              ...(remoteTasks.length > 0
                ? { assignedTasks: mergeAssignedTasks(agent.assignedTasks, remoteTasks, nodeId) }
                : {}),
            };
          }
        }
      }
    }

    return {
      agents: allAgents,
      nodes,
      ...(localBorrowedMemberships.length > 0 ? { borrowedMemberships: localBorrowedMemberships } : {}),
      ...(localBorrowedAssignedTasks.length > 0 ? { borrowedAssignedTasks: localBorrowedAssignedTasks } : {}),
      queriedAt: new Date().toISOString(),
    };
  };

  const readAgent = (agentId: string): AgentRecord | null => {
    const safeId = assertValidAgentId(agentId);
    const row = agentsRepository.getAgent(safeId);
    if (!row) return null;
    const projectsMap = agentsRepository.listAgentProjectsMap({ agentNodeId: row.nodeId });
    const archivedProjectsMap = agentsRepository.listAgentArchivedProjectsMap({ agentNodeId: row.nodeId });
    const assignedTasksMap = agentsRepository.listAgentAssignedTasksMap({ nodeId: row.nodeId });
    const ptyBySession = buildLivePtyIndex();
    return hydrateAgentRecord(row, { projectsMap, archivedProjectsMap, assignedTasksMap }, ptyBySession);
  };

  /** Async variant of `readAgent` supporting local agents and local replicated mirrors for remote paired peers. */
  const getAgent = async (agentId: string, ownerPeerId?: string): Promise<AgentRecord | null> => {
    const safeId = assertValidAgentId(agentId);
    const requestedPeer = ownerPeerId?.trim() || '';
    if (requestedPeer && requestedPeer !== nodeId && syncService) {
      const rep = syncService.repository.getReplicatedAgent(requestedPeer, safeId);
      if (!rep || rep.deletedAt) return null;
      const repNode = syncService.repository.getReplicatedNode(requestedPeer);
      const storedNode = nodesService?.listStoredRemoteNodes().find((n) => (n.peerId || n.id) === requestedPeer);
      const displayName =
        storedNode?.name?.trim()
        || repNode?.displayName
        || (storedNode ? deriveNodeDisplayName(storedNode.name, storedNode.url, storedNode.remoteHostname) : requestedPeer);
      const tasksByKey = new Map<string, { title: string; status: WorkbenchTaskStatus }>();
      for (const rt of syncService.repository.listReplicatedTasks({ includeArchived: true })) {
        tasksByKey.set(`${rt.ownerPeerId}\0${rt.taskId}`, { title: rt.title, status: rt.status });
      }
      return hydrateReplicatedRemoteAgent(
        rep,
        displayName,
        tasksByKey,
        syncService.repository.listReplicatedTaskMembers({ includeUnbound: true }),
        syncService.repository.listReplicatedSubtasks(),
      );
    }
    const row = agentsRepository.getAgent(safeId);
    if (!row) {
      if (syncService) {
        const matches = syncService.repository
          .listReplicatedAgents({ includeArchived: true })
          .filter((r) => r.agentId === safeId && r.ownerPeerId !== nodeId);
        if (matches.length === 1) {
          return getAgent(safeId, matches[0].ownerPeerId);
        }
      }
      return null;
    }
    const refreshed = await syncAgentSessionTokens(row);
    const projectsMap = agentsRepository.listAgentProjectsMap({ agentNodeId: refreshed.nodeId });
    const archivedProjectsMap = agentsRepository.listAgentArchivedProjectsMap({ agentNodeId: refreshed.nodeId });
    const assignedTasksMap = agentsRepository.listAgentAssignedTasksMap({ nodeId: refreshed.nodeId });
    const ptyBySession = buildLivePtyIndex();
    return hydrateAgentRecord(refreshed, { projectsMap, archivedProjectsMap, assignedTasksMap }, ptyBySession);
  };

  const normalizeAgentModelInput = (raw: string | null | undefined): string | null => {
    if (raw === null || raw === undefined) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const safe = sanitizeSafeModelId(trimmed);
    if (!safe) {
      throw new AppError(`Invalid model identifier "${raw}"`, {
        code: 'INVALID_AGENT_MODEL',
        statusCode: 400,
      });
    }
    return safe;
  };

  const normalizeAgentReasoningEffortInput = (raw: string | null | undefined): string | null => {
    if (raw === null || raw === undefined) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const safe = sanitizeSafeReasoningEffort(trimmed);
    if (!safe) {
      throw new AppError(`Invalid reasoningEffort "${raw}"`, {
        code: 'INVALID_REASONING_EFFORT',
        statusCode: 400,
      });
    }
    return safe;
  };

  const createAgent = async (input: CreateAgentInput): Promise<AgentRecord> => {
    const name = input.name?.trim() || '';
    if (!name) {
      throw new AppError('Agent name is required', { code: 'INVALID_AGENT_NAME', statusCode: 400 });
    }

    const role = input.role?.trim() || '工程全栈';
    const provider = normalizeProvider(input.provider, 'agy');
    const model = normalizeAgentModelInput(input.model);
    const reasoningEffort = normalizeAgentReasoningEffortInput(input.reasoningEffort);
    const sessionId = input.sessionId?.trim() || null;

    let id = input.id?.trim() ? assertValidAgentId(input.id) : slugifyAgentId(name);
    if (!input.id?.trim() && agentsRepository.hasAgent(id)) {
      id = `${id}-${crypto.randomBytes(2).toString('hex')}`;
    }
    if (agentsRepository.hasAgent(id)) {
      throw new AppError(`Agent "${id}" already exists`, { code: 'AGENT_ALREADY_EXISTS', statusCode: 409 });
    }

    if (sessionId) {
      const existingBySession = agentsRepository.getAgentBySession(provider, sessionId, nodeId);
      if (existingBySession) {
        throw new AppError(
          `Session "${sessionId}" (${provider}) is already bound to agent "${existingBySession.id}"`,
          { code: 'AGENT_SESSION_CONFLICT', statusCode: 409 },
        );
      }
    }

    const explicitPokemon = normalizePokemonId(input.avatarPokemonId);
    const avatarPokemonId = explicitPokemon !== undefined
      ? explicitPokemon
      : (role === '总控'
          ? null
          : resolveDeterministicBaseFormPokemonId({ nodeId, sessionId, agentId: id }));
    const workspaceDir = path.join(agentsRoot, id);
    const launchCwd = input.launchCwd?.trim() ? path.resolve(input.launchCwd.trim()) : workspaceDir;

    await ensureAgentWorkspaceFiles({
      id,
      name,
      role,
      workspaceDir,
      avatarPokemonId,
      agentsMdOverride: input.agentsMdOverride,
      customAgentsMd: input.customAgentsMd,
      extraInstructions: input.extraInstructions,
    });

    try {
      await syncWorkspaceRulesFile(workspaceDir, provider);
    } catch {
      // Non-fatal: mirror sync must never block agent creation.
    }

    if (provider === 'claude') {
      try {
        preTrustClaudeDir(launchCwd);
        if (workspaceDir !== launchCwd) {
          preTrustClaudeDir(workspaceDir);
        }
      } catch {
        // Best-effort pre-trust must never block agent creation.
      }
    }

    agentsRepository.createAgent({
      id,
      nodeId,
      name,
      role,
      provider,
      model,
      reasoningEffort,
      sessionId,
      avatarPokemonId,
      workspaceDir,
      launchCwd,
      status: 'active',
    });

    const boundProjectIds: string[] = [];
    if (Array.isArray(input.initialProjects)) {
      for (const item of input.initialProjects) {
        const projectId = typeof item === 'string' ? item.trim() : item?.projectId?.trim() || '';
        if (!projectId) continue;
        const memberRole = typeof item === 'string' ? 'member' : (item.memberRole?.trim() || 'member');
        agentsRepository.bindProjectMember({
          projectNodeId: nodeId,
          projectId,
          agentId: id,
          agentNodeId: nodeId,
          memberRole,
        });
        boundProjectIds.push(projectId);
      }
    }

    const created = readAgent(id)!;
    const memberOps: SyncOpRecord[] = [];
    for (const projectId of boundProjectIds) {
      const mOp = emitTaskMemberSyncOp({
        projectOwnerPeerId: nodeId,
        projectId,
        agentOwnerPeerId: nodeId,
        agentId: id,
        memberRole: 'member',
      });
      if (mOp) memberOps.push(mOp);
    }
    emitAgentUpsertSyncOp(created, memberOps);
    broadcast({ type: 'agents_updated', agentId: id });
    const onMetaCreated = options.getOnAgentMetaCreated?.();
    if (onMetaCreated) {
      await onMetaCreated(created);
    }
    if (boundProjectIds.length > 0) {
      broadcast({ type: 'tasks_updated' });
      options.getOnTasksMutated?.()?.({});
      const onBound = options.getOnProjectMemberBound?.();
      if (onBound) {
        for (const projectId of boundProjectIds) {
          await onBound({ projectId, agentId: id, agentName: name });
        }
      }
    }
    const onCreated = options.getOnAgentCreated?.();
    if (onCreated && !sessionId && !input.skipSessionBootstrap) {
      const latestCreated = readAgent(id) ?? created;
      if (!latestCreated.sessionId) {
        queueMicrotask(() => {
          void Promise.resolve()
            .then(() => onCreated(latestCreated, { boundProjectIds: [...boundProjectIds] }))
            .catch((error: unknown) => {
              console.warn(`[WARN] Async onAgentCreated hook failed for agent "${id}":`, error);
            });
        });
      }
    }
    return created;
  };

  const updateAgent = async (agentId: string, patch: UpdateAgentInput): Promise<AgentRecord> => {
    const safeId = assertValidAgentId(agentId);
    const existing = agentsRepository.getAgent(safeId);
    if (!existing) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }

    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    if (!nextName) {
      throw new AppError('Agent name cannot be empty', { code: 'INVALID_AGENT_NAME', statusCode: 400 });
    }
    const nextProvider = patch.provider !== undefined
      ? normalizeProvider(patch.provider, existing.provider)
      : existing.provider;
    const providerChanged = nextProvider !== existing.provider;
    const nextModel = patch.model !== undefined
      ? normalizeAgentModelInput(patch.model)
      : (providerChanged ? null : (existing.model ?? null));
    const nextReasoningEffort = patch.reasoningEffort !== undefined
      ? normalizeAgentReasoningEffortInput(patch.reasoningEffort)
      : (providerChanged ? null : (existing.reasoningEffort ?? null));
    const nextSessionId = patch.sessionId !== undefined
      ? (patch.sessionId?.trim() || null)
      : existing.sessionId;

    if (nextSessionId && (nextSessionId !== existing.sessionId || nextProvider !== existing.provider)) {
      const conflict = agentsRepository.getAgentBySession(nextProvider, nextSessionId, existing.nodeId);
      if (conflict && conflict.id !== existing.id) {
        throw new AppError(
          `Session "${nextSessionId}" (${nextProvider}) is already bound to agent "${conflict.id}"`,
          { code: 'AGENT_SESSION_CONFLICT', statusCode: 409 },
        );
      }
    }

    const nextPokemon = normalizePokemonId(patch.avatarPokemonId);
    if (
      existing.avatarPokemonId != null
      && nextPokemon !== undefined
      && nextPokemon !== existing.avatarPokemonId
    ) {
      throw new AppError('伙伴精灵选定后终身绑定，仅可通过升级进化改变形态', {
        code: 'AVATAR_LOCKED',
        statusCode: 400,
      });
    }
    const nextStatus = patch.status !== undefined ? normalizeAgentStatus(patch.status, existing.status) : existing.status;
    const newlyArchived = existing.status !== 'archived' && nextStatus === 'archived';
    const nextLaunchCwd =
      patch.launchCwd !== undefined
        ? path.resolve(patch.launchCwd.trim() || existing.workspaceDir)
        : existing.launchCwd;

    const nextRole = patch.role !== undefined ? (patch.role.trim() || '工程全栈') : existing.role;

    const effectivePokemonId = nextPokemon !== undefined ? nextPokemon : existing.avatarPokemonId;
    const pokemonChanged = effectivePokemonId !== existing.avatarPokemonId;

    agentsRepository.updateAgent(safeId, {
      name: nextName,
      role: nextRole,
      provider: nextProvider,
      model: nextModel,
      reasoningEffort: nextReasoningEffort,
      sessionId: nextSessionId,
      avatarPokemonId: effectivePokemonId,
      ...(patch.everstone !== undefined ? { everstone: Boolean(patch.everstone) } : {}),
      launchCwd: nextLaunchCwd,
      status: nextStatus,
      updatedAt: new Date().toISOString(),
    });

    if (
      nextName !== existing.name
      || nextRole !== existing.role
      || (pokemonChanged && effectivePokemonId != null)
    ) {
      const agentsMdPath = path.join(existing.workspaceDir, 'AGENTS.md');
      try {
        const currentAgentsMd = await fs.readFile(agentsMdPath, 'utf8');
        let nextAgentsMd = currentAgentsMd;
        if (nextName !== existing.name || nextRole !== existing.role) {
          nextAgentsMd = syncAgentAgentsMdProfileHeader(nextAgentsMd, {
            id: safeId,
            name: nextName,
            role: nextRole,
          });
        }
        if (effectivePokemonId != null) {
          const cleanBody = nextAgentsMd.startsWith('\uFEFF') ? nextAgentsMd.slice(1) : nextAgentsMd;
          const isTemplateOrMarked = cleanBody.startsWith('# Agent 档案：') || hasPokemonPersonaSection(nextAgentsMd);
          if (pokemonChanged || isTemplateOrMarked) {
            nextAgentsMd = upsertPokemonPersonaInAgentsMd(nextAgentsMd, effectivePokemonId, {
              insertIfMissing: pokemonChanged || cleanBody.startsWith('# Agent 档案：'),
            });
          }
        }
        if (nextAgentsMd !== currentAgentsMd) {
          await fs.writeFile(agentsMdPath, nextAgentsMd, 'utf8');
          await refreshManagedRulesMirrors(existing.workspaceDir).catch(() => undefined);
        }
      } catch {
        // Missing or unreadable workspace AGENTS.md must never block updateAgent.
      }
    }

    let unboundActiveProjects = 0;
    if (newlyArchived) {
      await stopAgentPtys({
        agentId: safeId,
        sessionId: existing.sessionId,
        provider: existing.provider,
      });
      await cleanupOldProviderMcpArtifacts(existing.provider, safeId);
      const activeProjects = agentsRepository
        .listAgentProjectsMap({ agentNodeId: existing.nodeId, includeArchivedProjects: false })
        .get(safeId) ?? [];
      for (const proj of activeProjects) {
        const removed = agentsRepository.unbindProjectMember({
          projectNodeId: proj.projectNodeId,
          projectId: proj.projectId,
          agentId: safeId,
          agentNodeId: existing.nodeId,
        });
        if (removed) unboundActiveProjects += 1;
      }
    }

    if (
      nextProvider === 'claude'
      && (nextProvider !== existing.provider || nextLaunchCwd !== existing.launchCwd)
    ) {
      try {
        preTrustClaudeDir(nextLaunchCwd);
      } catch {
        // Best-effort pre-trust must never block agent updates.
      }
    }

    const updated = readAgent(safeId)!;
    emitAgentUpsertSyncOp(updated);
    broadcast({ type: 'agents_updated', agentId: safeId });
    if (unboundActiveProjects > 0) {
      broadcast({ type: 'tasks_updated' });
      options.getOnTasksMutated?.()?.({});
    }
    const onUpdated = options.getOnAgentUpdated?.();
    if (onUpdated) {
      await onUpdated(updated, existing);
    }
    return updated;
  };

  /**
   * Evolves a local agent's bound Pokémon partner once its accumulated non-cached token EXP
   * reaches a valid evolution threshold and Everstone is not enabled.
   */
  const evolveAgent = async (
    agentId: string,
    input: EvolveAgentInput = {},
  ): Promise<EvolveAgentResult> => {
    const safeId = assertValidAgentId(agentId);
    const existing = agentsRepository.getAgent(safeId);
    if (!existing) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }

    const refreshed = await syncAgentSessionTokens(existing);
    const fromPokemonId = refreshed.avatarPokemonId;
    if (!fromPokemonId) {
      throw new AppError('该员工尚未绑定伙伴精灵，无法进化', {
        code: 'EVOLUTION_NOT_AVAILABLE',
        statusCode: 400,
      });
    }
    if (refreshed.everstone) {
      throw new AppError('该员工已佩戴不变之石，无法进化', {
        code: 'EVOLUTION_NOT_AVAILABLE',
        statusCode: 400,
      });
    }

    const progression = calcAgentProgression(refreshed.expTokens ?? 0, fromPokemonId, false);
    if (progression.availableEvolutions.length === 0) {
      throw new AppError('当前等级尚未满足任何进化条件', {
        code: 'EVOLUTION_NOT_AVAILABLE',
        statusCode: 400,
      });
    }

    let toPokemonId: number;
    if (input.targetPokemonId !== undefined) {
      const requested = input.targetPokemonId;
      if (
        !Number.isInteger(requested)
        || !progression.availableEvolutions.some((edge) => edge.to === requested)
      ) {
        throw new AppError(`目标形态 #${requested} 当前不可进化`, {
          code: 'EVOLUTION_NOT_AVAILABLE',
          statusCode: 400,
        });
      }
      toPokemonId = requested;
    } else if (progression.availableEvolutions.length === 1) {
      toPokemonId = progression.availableEvolutions[0].to;
    } else {
      throw new AppError('存在多条进化分支，请指定 targetPokemonId', {
        code: 'EVOLUTION_NOT_AVAILABLE',
        statusCode: 400,
      });
    }

    agentsRepository.updateAgent(safeId, {
      avatarPokemonId: toPokemonId,
      updatedAt: new Date().toISOString(),
    });

    await syncAgentPokemonPersonaFile(existing.workspaceDir, toPokemonId, {
      insertIfMissing: true,
    });
    await refreshManagedRulesMirrors(existing.workspaceDir).catch(() => undefined);

    const updated = readAgent(safeId)!;
    const syncOp = emitAgentUpsertSyncOp(updated);
    broadcast({ type: 'agents_updated', agentId: safeId });
    const onUpdated = options.getOnAgentUpdated?.();
    if (onUpdated) {
      await onUpdated(updated, refreshed);
    }

    return {
      ok: true,
      agent: updated,
      fromPokemonId,
      toPokemonId,
      ...(syncOp ? { syncOp } : {}),
    };
  };

  /**
   * Resets an agent's active session binding so its next launch starts a fresh CLI session,
   * stopping any live managed PTY and unbinding the old session from associated tasks while
   * preserving EXP, level, Pokémon partner, project memberships, and workspace files.
   */
  const resetAgentSession = async (agentId: string): Promise<ResetAgentSessionResult> => {
    const safeId = assertValidAgentId(agentId);
    const existing = agentsRepository.getAgent(safeId);
    if (!existing) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }

    const previousSessionId = existing.sessionId?.trim() || null;
    await stopAgentPtys({
      agentId: safeId,
      sessionId: previousSessionId,
      provider: existing.provider,
    });
    if (previousSessionId && !options.stopManagedPtyForSession) {
      try {
        await stopManagedPtyForSession({
          provider: existing.provider,
          sessionId: previousSessionId,
        });
      } catch {
        // Best-effort PTY stop must not block clearing the stale session binding.
      }
    }

    const settledRow = await syncAgentSessionTokens(existing);
    if (previousSessionId && typeof agentsRepository.insertAgentSessionHistory === 'function') {
      try {
        const transcriptPath = await resolveProviderTranscriptPath({
          provider: existing.provider,
          sessionId: previousSessionId,
        });
        const sessionExp = settledRow.sessionTokenSnapshots?.[previousSessionId] ?? 0;
        agentsRepository.insertAgentSessionHistory({
          agentId: safeId,
          nodeId: existing.nodeId,
          provider: existing.provider,
          sessionId: previousSessionId,
          transcriptPath,
          handoffPath: null,
          expTokens: sessionExp,
          switchReason: 'manual_reset',
          startedAt: existing.updatedAt || existing.createdAt || null,
          endedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal: history logging must never block session reset.
      }
    }

    agentsRepository.updateAgent(safeId, {
      sessionId: null,
      updatedAt: new Date().toISOString(),
    });
    if (typeof agentsRepository.clearPendingHandoff === 'function') {
      try {
        agentsRepository.clearPendingHandoff(safeId);
      } catch {
        // Non-fatal.
      }
    }

    const updated = readAgent(safeId)!;
    const syncOp = emitAgentUpsertSyncOp(updated);
    broadcast({ type: 'agents_updated', agentId: safeId });
    broadcast({ type: 'tasks_updated' });
    options.getOnTasksMutated?.()?.({});
    const onUpdated = options.getOnAgentUpdated?.();
    if (onUpdated) {
      await onUpdated(updated, existing);
    }
    return { ok: true, agent: updated, ...(syncOp ? { syncOp } : {}) };
  };

  /**
   * Switches a local active agent's underlying CLI engine with a strict 8-step state machine:
   * stop PTYs -> flush & monotonically settle EXP -> extract deterministic handoff digest & archive
   * session history -> sync rules mirror (no symlinks) -> cleanup old private MCP config & update DB
   * -> emit local-isolated sync_ops -> optional silent handoff wake (or remain cold for lazy injection).
   */
  const switchAgentProvider = async (
    agentId: string,
    input: SwitchAgentProviderInput,
  ): Promise<SwitchAgentProviderResult> => {
    const safeId = assertValidAgentId(agentId);
    if (switchingAgentIds.has(safeId)) {
      throw new AppError('该员工正在切换引擎，请稍后重试', {
        code: 'AGENT_SWITCH_IN_PROGRESS',
        statusCode: 409,
      });
    }

    switchingAgentIds.add(safeId);
    try {
      const existing = agentsRepository.getAgent(safeId);
      if (!existing) {
        throw new AppError(`Agent "${agentId}" not found`, {
          code: 'AGENT_NOT_FOUND',
          statusCode: 404,
        });
      }
      if (existing.nodeId !== nodeId) {
        throw new AppError('仅支持在所属节点上切换该员工引擎', {
          code: 'AGENT_REMOTE_SWITCH_UNSUPPORTED',
          statusCode: 400,
        });
      }
      if (existing.status === 'archived') {
        throw new AppError('已归档员工不支持切换引擎', {
          code: 'AGENT_ARCHIVED',
          statusCode: 400,
        });
      }

      const rawTarget = typeof input.targetProvider === 'string' ? input.targetProvider.trim().toLowerCase() : '';
      const targetSpec = SUPPORTED_PROVIDER_SPEC_MAP.get(rawTarget);
      if (!targetSpec || !(await isProviderReadyForSwitch(targetSpec.id))) {
        throw new AppError(`目标引擎 "${rawTarget || input.targetProvider}" 未安装或不支持托管切换`, {
          code: 'PROVIDER_NOT_INSTALLED',
          statusCode: 400,
        });
      }
      const targetProvider: SupportedAgentProviderId = targetSpec.id;
      const previousProvider = existing.provider.trim().toLowerCase();
      if (targetProvider === previousProvider) {
        throw new AppError(`该员工当前已在使用 "${targetProvider}" 引擎`, {
          code: 'SAME_PROVIDER',
          statusCode: 400,
        });
      }
      // Validate requested target model/effort up front before stopping any live PTY.
      // When omitted on provider switch, always clear stale cross-engine model & reasoningEffort to null.
      const nextModel = input.model !== undefined ? normalizeAgentModelInput(input.model) : null;
      const nextReasoningEffort =
        input.reasoningEffort !== undefined ? normalizeAgentReasoningEffortInput(input.reasoningEffort) : null;

      const ptyIndex = buildLivePtyIndex();
      const livePty =
        ptyIndex.byAgentId.get(safeId)
        ?? (existing.sessionId ? ptyIndex.bySessionId.get(existing.sessionId.toLowerCase()) : undefined);
      if (livePty?.busy && !input.forceInterrupt) {
        throw new AppError('该员工当前正在执行任务，强制切换将中断当前回合，请确认是否继续', {
          code: 'AGENT_BUSY_CONFIRM_REQUIRED',
          statusCode: 409,
          details: { busy: true },
        });
      }

      const previousSessionId = existing.sessionId?.trim() || null;
      const workspaceDir = existing.workspaceDir ? path.resolve(existing.workspaceDir) : path.join(agentsRoot, safeId);
      const launchCwd = existing.launchCwd ? path.resolve(existing.launchCwd) : workspaceDir;

      // Step 1: Stop all live PTYs for this agent & its previous session.
      await stopAgentPtys({
        agentId: safeId,
        sessionId: previousSessionId,
        provider: previousProvider,
      });
      if (previousSessionId && !options.stopManagedPtyForSession) {
        try {
          await stopManagedPtyForSession({
            provider: previousProvider,
            sessionId: previousSessionId,
          });
        } catch {
          // Best-effort session PTY stop.
        }
      }

      // Step 2: Allow brief transcript flush and settle non-cached EXP monotonically.
      if (switchFlushDelayMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, switchFlushDelayMs);
          timer.unref?.();
        });
      }
      const settledRow = await syncAgentSessionTokens(existing);

      // Step 3 & 4: Deterministically extract & persist <= 12KB handoff digest (if enabled) and archive session history.
      const shouldGenerateHandoff = input.generateHandoff !== false;
      let persistedHandoffPath: string | null = null;
      let persistedHandoffFilename: string | null = null;
      let handoffByteLength = 0;
      let handoffTurnCount = 0;
      let handoffExtractionWarning: string | null = null;
      let flushedExpTokens = 0;
      let resolvedTranscriptPath: string | null = null;
      let historyRecord: AgentSessionHistoryItem | null = null;

      if (previousSessionId) {
        const previousAdapter = getProviderAdapter(previousProvider);
        if (shouldGenerateHandoff) {
          try {
            let markdown: string;
            if (options.extractHandoff) {
              const digest = await extractHandoff({
                agentId: safeId,
                agentName: settledRow.name,
                fromProvider: previousProvider,
                targetProvider,
                sessionId: previousSessionId,
                workspaceDir,
              });
              resolvedTranscriptPath = digest.sourceTranscriptPath ?? digest.transcriptPath;
              handoffTurnCount = digest.turnCountIncluded ?? digest.turnsExtracted;
              handoffExtractionWarning = digest.extractionWarning?.trim() || null;
              markdown = digest.markdown;
            } else {
              const adapterDigest = previousAdapter
                ? await previousAdapter.extractHandoffDigest(previousSessionId, {
                    cwd: workspaceDir,
                    agentId: safeId,
                    agentName: settledRow.name,
                    targetProvider,
                  } as { cwd?: string | null; maxBytes?: number; recentTurns?: number })
                : null;
              if (adapterDigest) {
                resolvedTranscriptPath = adapterDigest.sourceTranscriptPath;
                handoffTurnCount = adapterDigest.turnCountIncluded;
                const maybeWarning = (adapterDigest as { extractionWarning?: string | null }).extractionWarning;
                handoffExtractionWarning = typeof maybeWarning === 'string' && maybeWarning.trim()
                  ? maybeWarning.trim()
                  : null;
                markdown = adapterDigest.markdown;
              } else {
                const resolvedPath =
                  (await previousAdapter?.resolveTranscriptPath(previousSessionId, workspaceDir).catch(() => null))
                  ?? null;
                const digest = await extractHandoffDigest({
                  agentId: safeId,
                  agentName: settledRow.name,
                  fromProvider: previousProvider,
                  targetProvider,
                  sessionId: previousSessionId,
                  workspaceDir,
                  transcriptPath: resolvedPath,
                });
                resolvedTranscriptPath = digest.sourceTranscriptPath;
                handoffTurnCount = digest.turnCountIncluded;
                handoffExtractionWarning = digest.extractionWarning?.trim() || null;
                markdown = digest.markdown;
              }
            }
            if (handoffExtractionWarning) {
              console.warn(
                `[WARN] Handoff digest extraction warning for agent "${safeId}" (${previousProvider} -> ${targetProvider}, session=${previousSessionId}): ${handoffExtractionWarning}`,
              );
            }
            const persisted = await writeHandoffDigestFile({
              workspaceDir,
              fromProvider: previousProvider,
              markdown,
            });
            persistedHandoffPath = persisted.handoffPath;
            persistedHandoffFilename = persisted.filename;
            handoffByteLength = persisted.byteLength;
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            handoffExtractionWarning = `历史会话交接摘要提取异常（${errMsg}），请直接只读参考旧引擎原始会话文件末尾上下文。`;
            if (!resolvedTranscriptPath) {
              resolvedTranscriptPath =
                (await previousAdapter?.resolveTranscriptPath(previousSessionId, workspaceDir).catch(() => null))
                ?? (await resolveProviderTranscriptPath({
                  provider: previousProvider,
                  sessionId: previousSessionId,
                }).catch(() => null));
            }
            console.warn(
              `[WARN] Handoff digest extraction failed for agent "${safeId}" (${previousProvider} -> ${targetProvider}):`,
              errMsg,
            );
          }
        } else {
          resolvedTranscriptPath =
            (await previousAdapter?.resolveTranscriptPath(previousSessionId, workspaceDir).catch(() => null))
            ?? (await resolveProviderTranscriptPath({
              provider: previousProvider,
              sessionId: previousSessionId,
            }).catch(() => null));
        }

        const sessionExp = settledRow.sessionTokenSnapshots?.[previousSessionId] ?? 0;
        flushedExpTokens = sessionExp;
        if (typeof agentsRepository.insertAgentSessionHistory === 'function') {
          const inserted = agentsRepository.insertAgentSessionHistory({
            agentId: safeId,
            nodeId: existing.nodeId,
            provider: previousProvider,
            sessionId: previousSessionId,
            transcriptPath: resolvedTranscriptPath,
            handoffPath: persistedHandoffPath,
            expTokens: sessionExp,
            switchReason: 'engine_switch',
            startedAt: existing.updatedAt || existing.createdAt || null,
            endedAt: new Date().toISOString(),
          });
          historyRecord = toPublicSessionHistoryItem(inserted);
        }
      }

      // Step 5: Sync cross-platform rules mirror from canonical AGENTS.md (zero symlinks).
      await ensureAgentWorkspaceFiles({
        id: safeId,
        name: settledRow.name,
        role: settledRow.role,
        workspaceDir,
        avatarPokemonId: settledRow.avatarPokemonId,
      });
      const rulesSyncResult = await syncWorkspaceRulesFile(workspaceDir, targetProvider);
      if (targetProvider === 'claude') {
        try {
          preTrustClaudeDir(launchCwd);
          if (workspaceDir !== launchCwd) {
            preTrustClaudeDir(workspaceDir);
          }
        } catch {
          // Best-effort pre-trust must not block provider switch.
        }
      }

      // Step 6: Clean up old provider private MCP artifacts & atomically update DB.
      await cleanupOldProviderMcpArtifacts(previousProvider, safeId);
      const switchBatchId = crypto.randomUUID();
      latestSwitchBatchByAgent.set(safeId, switchBatchId);
      const nowIso = new Date().toISOString();
      agentsRepository.updateAgent(safeId, {
        provider: targetProvider,
        model: nextModel,
        reasoningEffort: nextReasoningEffort,
        sessionId: null,
        updatedAt: nowIso,
      });
      if (typeof agentsRepository.setPendingHandoff === 'function') {
        agentsRepository.setPendingHandoff(safeId, persistedHandoffPath, 0);
      }

      // Step 7: Emit cross-node sync op (strictly omitting local-only handoff paths) & notify clients.
      const updated = readAgent(safeId)!;
      const syncOp = emitAgentUpsertSyncOp(updated);
      broadcast({ type: 'agents_updated', agentId: safeId });
      broadcast({ type: 'tasks_updated' });
      options.getOnTasksMutated?.()?.({});
      const onUpdated = options.getOnAgentUpdated?.();
      if (onUpdated) {
        await onUpdated(updated, settledRow);
      }

      // Step 8: Optional immediate silent handoff wake (default false = cold lazy injection).
      // When `wakeForHandoff: true`, ALWAYS dispatch a controlled silent background turn even when
      // there is no prior transcript digest (fallback instructs the new engine to read AGENTS.md + memory.md).
      let wakeDispatched = false;
      if (input.wakeForHandoff === true) {
        let silentHandoffPath: string | null = null;
        let shouldDispatchSilentWake = true;
        if (persistedHandoffPath) {
          const consumed = typeof agentsRepository.consumePendingHandoff === 'function'
            ? agentsRepository.consumePendingHandoff(safeId, 1)
            : { consumed: true, handoffPath: persistedHandoffPath, attempts: 1 };
          if (consumed.consumed && consumed.handoffPath) {
            silentHandoffPath = consumed.handoffPath;
          } else {
            shouldDispatchSilentWake = false;
          }
        }
        if (shouldDispatchSilentWake) {
          const activeProjects = agentsRepository
            .listAgentProjectsMap({ agentNodeId: existing.nodeId, includeArchivedProjects: false })
            .get(safeId) ?? [];
          const dispatchTaskId = activeProjects[0]?.projectId || safeId;
          const silentPrompt = buildSilentHandoffPrompt({
            agentName: updated.name,
            fromProvider: previousProvider,
            targetProvider,
            handoffPath: silentHandoffPath,
            sourceTranscriptPath: resolvedTranscriptPath,
            extractionWarning: handoffExtractionWarning,
            workspaceDir,
          });
          let lastBoundSessionId: string | null = null;
          const persistSilentBoundSession = (boundId: string): void => {
            const cleanId = boundId.trim();
            if (!cleanId || lastBoundSessionId === cleanId) return;
            lastBoundSessionId = cleanId;
            try {
              const current = agentsRepository.getAgent(safeId);
              if (!current || current.status !== 'active' || current.provider !== targetProvider) return;
              if (current.sessionId?.trim() && current.sessionId.trim() !== cleanId) return;
              agentsRepository.updateAgent(safeId, {
                sessionId: cleanId,
                updatedAt: new Date().toISOString(),
              });
              const fresh = readAgent(safeId);
              if (fresh) {
                emitAgentUpsertSyncOp(fresh);
                broadcast({ type: 'agents_updated', agentId: safeId });
              }
            } catch {
              // Best-effort session binding persistence.
            }
          };
          let handoffRestored = false;
          const restorePendingHandoffIfStillApplicable = (): void => {
            if (handoffRestored || !silentHandoffPath || typeof agentsRepository.setPendingHandoff !== 'function') {
              return;
            }
            if (latestSwitchBatchByAgent.get(safeId) !== switchBatchId) {
              return;
            }
            try {
              const current = agentsRepository.getAgent(safeId);
              if (
                !current
                || current.status !== 'active'
                || current.provider !== targetProvider
                || current.sessionId?.trim()
              ) {
                return;
              }
              if (!existsSync(silentHandoffPath)) {
                return;
              }
              const existingPending =
                typeof agentsRepository.getPendingHandoff === 'function'
                  ? agentsRepository.getPendingHandoff(safeId)
                  : null;
              if (existingPending?.pendingHandoffPath && existingPending.pendingHandoffPath !== silentHandoffPath) {
                return;
              }
              if (existingPending?.pendingHandoffPath === null && existingPending.pendingHandoffAttempts === 0) {
                return;
              }
              handoffRestored = true;
              agentsRepository.setPendingHandoff(safeId, silentHandoffPath, 0);
            } catch {
              // Best-effort restore so an undelivered handoff stays retryable.
            }
          };
          try {
            const dispatchResult = dispatchPty({
              taskId: dispatchTaskId,
              agentId: safeId,
              provider: targetProvider,
              cwd: launchCwd,
              prompt: silentPrompt,
              bypassPermissions: true,
              skipPendingHandoff: true,
              onSessionBound: persistSilentBoundSession,
              onInjectionAborted: restorePendingHandoffIfStillApplicable,
            });
            if (dispatchResult.sessionId?.trim()) {
              persistSilentBoundSession(dispatchResult.sessionId);
            }
            wakeDispatched = dispatchResult.status !== 'busy';
          } catch (error) {
            console.warn(
              `[WARN] Silent handoff wake failed for agent "${safeId}" (${targetProvider}):`,
              error instanceof Error ? error.message : String(error),
            );
          }
          if (!wakeDispatched) {
            restorePendingHandoffIfStillApplicable();
          }
        }
      }

      return {
        ok: true,
        agent: readAgent(safeId) ?? updated,
        previousProvider,
        previousSessionId,
        handoffPath: persistedHandoffPath,
        handoffFilename: persistedHandoffFilename,
        handoffByteLength,
        handoffExtractionWarning,
        sourceTranscriptPath: resolvedTranscriptPath,
        rulesMirrorFilename: rulesSyncResult.synced ? rulesSyncResult.mirrorFilename : null,
        rulesMirrorBackupFilename: rulesSyncResult.backupPath ? path.basename(rulesSyncResult.backupPath) : null,
        historyRecord,
        wakeDispatched,
        switchResult: {
          fromProvider: previousProvider,
          toProvider: targetProvider,
          archivedSessionId: previousSessionId,
          flushedExpTokens,
          handoffGenerated: Boolean(persistedHandoffPath) && !handoffExtractionWarning,
          handoffBytes: handoffByteLength,
          handoffTurnCount,
          handoffExtractionWarning,
          sourceTranscriptPath: resolvedTranscriptPath,
          wakeDispatched,
          historyId: historyRecord?.id ?? '',
        },
        ...(syncOp ? { syncOp } : {}),
      };
    } finally {
      switchingAgentIds.delete(safeId);
    }
  };

  /** Lists recent historical sessions for an agent (sanitizing absolute local disk paths to filenames). */
  const listAgentSessionHistory = (
    agentId: string,
    queryOptions: { limit?: number } = {},
  ): { agentId: string; history: AgentSessionHistoryItem[] } => {
    const safeId = assertValidAgentId(agentId);
    const existing = agentsRepository.getAgent(safeId);
    if (!existing) {
      throw new AppError(`Agent "${agentId}" not found`, {
        code: 'AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const rows = typeof agentsRepository.listAgentSessionHistory === 'function'
      ? agentsRepository.listAgentSessionHistory({
          agentId: safeId,
          nodeId: existing.nodeId,
          limit: queryOptions.limit ?? 20,
        })
      : [];
    return {
      agentId: safeId,
      history: rows.map(toPublicSessionHistoryItem),
    };
  };

  /**
   * Permanently deletes an archived agent's DB records (project memberships, task assignee links,
   * and agent row) without touching disk files under `agents/`. Refuses active agents.
   */
  const deleteAgent = async (agentId: string): Promise<DeleteAgentResult> => {
    const safeId = assertValidAgentId(agentId);
    const existing = agentsRepository.getAgent(safeId);
    if (!existing) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }
    if (existing.status !== 'archived') {
      throw new AppError('请先归档该员工后再执行删除操作', {
        code: 'AGENT_MUST_BE_ARCHIVED_BEFORE_DELETE',
        statusCode: 400,
      });
    }

    await stopAgentPtys({
      agentId: safeId,
      sessionId: existing.sessionId,
      provider: existing.provider,
    });
    await cleanupOldProviderMcpArtifacts(existing.provider, safeId, { allProviders: true });

    const deleted = agentsRepository.deleteAgent(safeId, existing.nodeId);
    if (!deleted) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }
    const syncOp = emitAgentDeleteSyncOp(safeId);
    broadcast({ type: 'agents_updated', agentId: safeId });
    broadcast({ type: 'tasks_updated' });
    options.getOnTasksMutated?.()?.({});
    const onDeleted = options.getOnAgentDeleted?.();
    if (onDeleted) {
      await onDeleted(existing);
    }
    return { ok: true, agentId: safeId, ...(syncOp ? { syncOp } : {}) };
  };

  const resolveAgentWorkspaceDir = (agentId: string): { agent: WorkbenchAgentDbRecord; workspaceDir: string } => {
    const safeId = assertValidAgentId(agentId);
    const agent = agentsRepository.getAgent(safeId);
    if (!agent) {
      throw new AppError(`Agent "${agentId}" not found`, { code: 'AGENT_NOT_FOUND', statusCode: 404 });
    }
    const workspaceDir = agent.workspaceDir ? path.resolve(agent.workspaceDir) : path.join(agentsRoot, safeId);
    return { agent, workspaceDir };
  };

  const resolveSafeAgentFilePath = (workspaceDir: string, rawFilename: string): { filename: string; filePath: string } => {
    const filename = rawFilename.trim();
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..')) {
      throw new AppError(`Invalid agent workspace filename "${rawFilename}"`, {
        code: 'INVALID_AGENT_FILE',
        statusCode: 400,
      });
    }
    const filePath = path.resolve(workspaceDir, filename);
    if (!isPathInsideRoot(filePath, workspaceDir)) {
      throw new AppError('File path escapes agent workspace directory', {
        code: 'AGENT_FILE_FORBIDDEN',
        statusCode: 403,
      });
    }
    return { filename, filePath };
  };

  const listAgentFiles = async (agentId: string): Promise<{
    agentId: string;
    workspaceDir: string;
    files: AgentWorkspaceFileItem[];
    agentsMd: string | null;
    memoryMd: string | null;
  }> => {
    const { agent, workspaceDir } = resolveAgentWorkspaceDir(agentId);
    await ensureAgentWorkspaceFiles({
      id: agent.id,
      name: agent.name,
      role: agent.role,
      workspaceDir,
      avatarPokemonId: agent.avatarPokemonId,
    });

    const entries = await fs.readdir(workspaceDir, { withFileTypes: true }).catch(() => []);
    const files: AgentWorkspaceFileItem[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      const fullPath = path.join(workspaceDir, entry.name);
      const stat = await fs.stat(fullPath).catch(() => null);
      if (!stat) continue;
      files.push({
        name: entry.name,
        path: fullPath,
        relativePath: entry.name,
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
      });
    }
    files.sort((a, b) => a.name.localeCompare(b.name));

    const [agentsMd, memoryMd] = await Promise.all([
      fs.readFile(path.join(workspaceDir, 'AGENTS.md'), 'utf8').catch(() => null),
      fs.readFile(path.join(workspaceDir, 'memory.md'), 'utf8').catch(() => null),
    ]);

    return {
      agentId: agent.id,
      workspaceDir,
      files,
      agentsMd,
      memoryMd,
    };
  };

  const readAgentFile = async (
    agentId: string,
    rawFilename: string,
  ): Promise<{ agentId: string; filename: string; path: string; content: string }> => {
    const { agent, workspaceDir } = resolveAgentWorkspaceDir(agentId);
    const { filename, filePath } = resolveSafeAgentFilePath(workspaceDir, rawFilename);
    try {
      const content = await fs.readFile(filePath, 'utf8');
      return { agentId: agent.id, filename, path: filePath, content };
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
      if (code === 'ENOENT') {
        throw new AppError(`File "${filename}" not found in agent workspace`, {
          code: 'AGENT_FILE_NOT_FOUND',
          statusCode: 404,
        });
      }
      throw error;
    }
  };

  const writeAgentFile = async (
    agentId: string,
    rawFilename: string,
    content: string,
  ): Promise<{ agentId: string; filename: string; path: string; bytesWritten: number }> => {
    const { agent, workspaceDir } = resolveAgentWorkspaceDir(agentId);
    const { filename, filePath } = resolveSafeAgentFilePath(workspaceDir, rawFilename);
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(filePath, content, 'utf8');
    if (filename === 'AGENTS.md') {
      await refreshManagedRulesMirrors(workspaceDir).catch(() => undefined);
    }
    broadcast({ type: 'agents_updated', agentId: agent.id });
    return {
      agentId: agent.id,
      filename,
      path: filePath,
      bytesWritten: Buffer.byteLength(content, 'utf8'),
    };
  };

  const listTemplates = (): AgentTemplatesPayload => agentsRepository.getTemplates();

  const updateGlobalTemplate = (content: string): { template: AgentTemplateRecord } => {
    const template = agentsRepository.updateGlobalTemplate(content);
    broadcast({ type: 'agent_templates_updated' });
    return { template };
  };

  const createRoleTemplate = (input: CreateRoleTemplateInput): { template: AgentTemplateRecord } => {
    const roleName = input.roleName?.trim() || '';
    if (!roleName) {
      throw new AppError('roleName is required', { code: 'INVALID_ROLE_NAME', statusCode: 400 });
    }
    if (agentsRepository.getRoleTemplateByName(roleName)) {
      throw new AppError(`Role template "${roleName}" already exists`, {
        code: 'ROLE_TEMPLATE_ALREADY_EXISTS',
        statusCode: 409,
      });
    }
    const template = agentsRepository.createRoleTemplate({
      roleName,
      content: typeof input.content === 'string' ? input.content : '',
      sortOrder: input.sortOrder,
    });
    broadcast({ type: 'agent_templates_updated' });
    return { template };
  };

  const updateRoleTemplate = (
    roleName: string,
    patch: UpdateRoleTemplateInput,
  ): { template: AgentTemplateRecord } => {
    const cleanRoleName = roleName.trim();
    if (!cleanRoleName) {
      throw new AppError('roleName is required', { code: 'INVALID_ROLE_NAME', statusCode: 400 });
    }
    const existing = agentsRepository.getRoleTemplateByName(cleanRoleName);
    if (!existing) {
      throw new AppError(`Role template "${cleanRoleName}" not found`, {
        code: 'ROLE_TEMPLATE_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (patch.newRoleName !== undefined) {
      const nextRoleName = patch.newRoleName.trim();
      if (!nextRoleName) {
        throw new AppError('newRoleName cannot be empty', { code: 'INVALID_ROLE_NAME', statusCode: 400 });
      }
      if (nextRoleName !== existing.roleName && agentsRepository.getRoleTemplateByName(nextRoleName)) {
        throw new AppError(`Role template "${nextRoleName}" already exists`, {
          code: 'ROLE_TEMPLATE_ALREADY_EXISTS',
          statusCode: 409,
        });
      }
    }

    const updated = agentsRepository.updateRoleTemplate(cleanRoleName, patch);
    if (!updated) {
      throw new AppError(`Role template "${cleanRoleName}" not found`, {
        code: 'ROLE_TEMPLATE_NOT_FOUND',
        statusCode: 404,
      });
    }
    broadcast({ type: 'agent_templates_updated' });
    if (patch.newRoleName && patch.newRoleName.trim() !== cleanRoleName && patch.syncExistingAgents !== false) {
      broadcast({ type: 'agents_updated' });
    }
    return { template: updated };
  };

  const deleteRoleTemplate = (roleName: string): { ok: true } => {
    const cleanRoleName = roleName.trim();
    if (!cleanRoleName) {
      throw new AppError('roleName is required', { code: 'INVALID_ROLE_NAME', statusCode: 400 });
    }
    const deleted = agentsRepository.deleteRoleTemplate(cleanRoleName);
    if (!deleted) {
      throw new AppError(`Role template "${cleanRoleName}" not found`, {
        code: 'ROLE_TEMPLATE_NOT_FOUND',
        statusCode: 404,
      });
    }
    broadcast({ type: 'agent_templates_updated' });
    return { ok: true };
  };

  return {
    nodeId,
    agentsRoot,
    repository: agentsRepository,
    getLastEmittedSyncOps: (agentId: string) => lastEmittedSyncOps.get(agentId) ?? [],
    emitAgentUpsertSyncOp,
    listAvailableProviders,
    ensureLocalCoordinatorAgent,
    ensureStartupCoordinator,
    syncExistingAgentsPokemonPersonas,
    syncAgentExpById,
    syncAgentExpBySession,
    listAgents,
    readAgent,
    getAgent,
    createAgent,
    updateAgent,
    deleteAgent,
    resetAgentSession,
    switchAgentProvider,
    listAgentSessionHistory,
    evolveAgent,
    listAgentFiles,
    readAgentFile,
    writeAgentFile,
    listTemplates,
    updateGlobalTemplate,
    createRoleTemplate,
    updateRoleTemplate,
    deleteRoleTemplate,
  };
}

export type AgentsService = ReturnType<typeof createAgentsService>;

const DEFAULT_AGENT_EXP_EVENT_DEBOUNCE_MS = 2_000;

/**
 * Watches local managed PTY lifecycle (`turn_idle` / `exit`) and local agent group/DM messages,
 * settles EXP with per-session debouncing/throttling, and emits `agent.progression_updated`
 * whenever EXP increases, a level-up occurs, or a new evolution unlocks.
 */
export function createAgentExpEventWatcher(options: AgentExpEventWatcherOptions) {
  const {
    syncAgentExpBySession,
    syncAgentExpById,
    publishProgression,
    subscribePtyLifecycle = subscribeManagedPtyLifecycle,
    onGroupMessageCreated,
    debounceMs = DEFAULT_AGENT_EXP_EVENT_DEBOUNCE_MS,
    now = () => Date.now(),
  } = options;

  let unsubscribePty: (() => void) | null = null;
  let unsubscribeMessages: (() => void) | null = null;
  let stopped = false;

  const lastRunAtByKey = new Map<string, number>();
  const inFlightKeys = new Set<string>();
  const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const queuedRunners = new Map<string, () => Promise<SyncAgentExpResult | null>>();

  const emitIfProgressed = (result: SyncAgentExpResult | null): void => {
    if (!result) return;
    if (!result.expChanged && !result.leveledUp && !result.evolutionUnlocked) return;
    try {
      publishProgression({
        type: 'agent.progression_updated',
        nodeId: result.agent.nodeId,
        agentId: result.agent.id,
        sessionId: result.agent.sessionId,
        avatarPokemonId: result.agent.avatarPokemonId,
        expTokens: result.agent.expTokens ?? 0,
        exp: result.agent.exp ?? 0,
        level: result.agent.level ?? 1,
        currentLevelExp: result.agent.currentLevelExp ?? 0,
        nextLevelExp: result.agent.nextLevelExp ?? 0,
        levelProgressPct: result.agent.levelProgressPct ?? 0,
        isMaxLevel: Boolean(result.agent.isMaxLevel),
        everstone: Boolean(result.agent.everstone),
        availableEvolutions: result.agent.availableEvolutions ?? [],
        leveledUp: result.leveledUp,
        evolutionUnlocked: result.evolutionUnlocked,
      });
    } catch {
      // Never let WebSocket/publisher exceptions disrupt PTY or chat flows.
    }
  };

  const executeKey = (key: string, runner: () => Promise<SyncAgentExpResult | null>): void => {
    if (stopped) return;
    inFlightKeys.add(key);
    lastRunAtByKey.set(key, now());
    void runner()
      .then((result) => {
        if (!stopped) {
          emitIfProgressed(result);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        inFlightKeys.delete(key);
        if (stopped) return;
        const queued = queuedRunners.get(key);
        if (queued && !pendingTimers.has(key)) {
          queuedRunners.delete(key);
          scheduleKey(key, queued);
        }
      });
  };

  const scheduleKey = (key: string, runner: () => Promise<SyncAgentExpResult | null>): void => {
    if (stopped) return;
    if (inFlightKeys.has(key)) {
      queuedRunners.set(key, runner);
      return;
    }

    const lastRunAt = lastRunAtByKey.get(key);
    const elapsed = lastRunAt === undefined ? Number.POSITIVE_INFINITY : Math.max(0, now() - lastRunAt);
    const remainingMs = debounceMs > 0 ? Math.max(0, debounceMs - elapsed) : 0;

    if (remainingMs <= 0) {
      const existingTimer = pendingTimers.get(key);
      if (existingTimer) {
        clearTimeout(existingTimer);
        pendingTimers.delete(key);
      }
      executeKey(key, runner);
      return;
    }

    // Within cooldown window: coalesce into a single trailing scan after the remaining window.
    queuedRunners.set(key, runner);
    if (!pendingTimers.has(key)) {
      const timer = setTimeout(() => {
        pendingTimers.delete(key);
        const latestRunner = queuedRunners.get(key);
        queuedRunners.delete(key);
        if (latestRunner && !stopped) {
          executeKey(key, latestRunner);
        }
      }, remainingMs);
      timer.unref?.();
      pendingTimers.set(key, timer);
    }
  };

  const triggerBySession = (sessionId: string): void => {
    const clean = sessionId.trim();
    if (!clean) return;
    scheduleKey(`session:${clean.toLowerCase()}`, () => syncAgentExpBySession(clean));
  };

  const triggerByAgentId = (agentId: string): void => {
    const clean = agentId.trim();
    if (!clean || !syncAgentExpById) return;
    scheduleKey(`agent:${clean.toLowerCase()}`, () => syncAgentExpById(clean));
  };

  const start = (): void => {
    stopped = false;
    if (!unsubscribePty) {
      unsubscribePty = subscribePtyLifecycle((event) => {
        if (event.type !== 'turn_idle' && event.type !== 'exit') return;
        if (event.provider === 'plain-shell') return;
        const cleanSession = event.sessionId?.trim();
        if (!cleanSession) return;
        triggerBySession(cleanSession);
      });
    }
    if (!unsubscribeMessages && onGroupMessageCreated) {
      unsubscribeMessages = onGroupMessageCreated((message, meta) => {
        if (meta.origin !== 'local') return;
        if (message.senderType !== 'owner' && message.senderType !== 'member') return;
        const cleanSession = message.sessionId?.trim();
        if (cleanSession) {
          triggerBySession(cleanSession);
          return;
        }
        const cleanAgentId = message.agentId?.trim();
        if (cleanAgentId) {
          triggerByAgentId(cleanAgentId);
        }
      });
    }
  };

  const stop = (): void => {
    stopped = true;
    unsubscribePty?.();
    unsubscribePty = null;
    unsubscribeMessages?.();
    unsubscribeMessages = null;
    for (const timer of pendingTimers.values()) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    queuedRunners.clear();
    inFlightKeys.clear();
  };

  return {
    start,
    stop,
    triggerBySession,
    triggerByAgentId,
  };
}

export type AgentExpEventWatcher = ReturnType<typeof createAgentExpEventWatcher>;
