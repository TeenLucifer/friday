import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ReplicatedAgentRecord, SyncOpRecord } from '@shared/sync-contract.js';
import {
  hasPokemonPersonaSection,
  renderPokemonPersonaSection,
  upsertPokemonPersonaInAgentsMd,
} from '@/modules/agents/pokemon-persona.js';
import {
  buildSilentHandoffPrompt,
  extractHandoffDigest,
  readHandoffSource,
  readSessionPreview,
  writeHandoffDigestFile,
  type ExtractHandoffDigestInput,
  type HandoffDigestResult,
} from '@/modules/agents/services/handoff-extractor.service.js';
import { migrateAgentWorkspaces, resolveAgentTranscript } from '@/modules/agents/services/agent-workspace.service.js';
import { migrateGeneratedProfile } from '@/modules/agents/services/profile-migration.js';
import { syncAgentLocalSkills } from '@/modules/agents/services/local-skills.service.js';
import {
  refreshManagedRulesMirrors,
  syncWorkspaceRulesFile,
} from '@/modules/agents/services/rules-sync.service.js';
import { removePerAgentClaudeMcpConfigFile } from '@/modules/auth/index.js';
import {
  DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT,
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
  validateSafeSessionId,
  probeAvailableProviders,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  sanitizeSafeServiceTier,
  type CollectSessionNonCachedTokensInput,
  type ProviderModelOption,
} from '@/modules/providers/index.js';
import type { SyncService } from '@/modules/sync/index.js';
import {
  broadcastToConnectedClients,
  dispatchManagedPtySession,
  ensureClaudeProjectTrusted,
  ensureCodexProjectTrusted,
  findManagedPtyBySessionId,
  listAllManagedPtySnapshots,
  stopManagedPtysForAgent,
  subscribeManagedPtyLifecycle,
  type DispatchManagedPtyInput,
  type DispatchManagedPtyResult,
  type DispatchProvider,
  type ManagedPtyStatusSnapshot,
} from '@/modules/websocket/index.js';
import { isCommandInPath } from '@/shared/cli-paths.js';
import { isPathInsideRoot } from '@/shared/fs-utils.js';
import {
  BASE_FORM_POKEMON_IDS,
  calcAgentProgression,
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
import { AppError, hashFnv1a32 } from '@/shared/utils.js';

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

export type InitialProjectAssignment =
  | string
  | {
      projectId: string;
      memberRole?: ProjectMemberRole;
    };

export type CreateAgentInput = {
  id?: string;
  name: string;
  isCoordinator?: boolean;
  provider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  initialProjects?: InitialProjectAssignment[];
  agentsMdOverride?: string;
  customAgentsMd?: string;
  extraInstructions?: string;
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
  agent: Pick<AgentRecord, 'id' | 'name' | 'isCoordinator' | 'provider' | 'workspaceDir' | 'sessionId' | 'status'>;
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

export type UpdateAgentInput = {
  name?: string;
  provider?: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  everstone?: boolean;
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
  resumeHistoryId?: string;
  createNewSession?: boolean;
  targetProvider: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  generateHandoff?: boolean;
  wakeForHandoff?: boolean;
  forceInterrupt?: boolean;
};

export type AgentSessionHistoryItem = {
  canResume?: boolean;
  unavailableReason?: string | null;
  preview?: string | null;
  id: string;
  agentId: string;
  nodeId: string;
  provider: string;
  sessionId: string;
  model: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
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
  defaultModel?: string | null;
  defaultReasoningEffort?: string | null;
  defaultServiceTier?: string | null;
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
  migratedAgentIds: string[];
  reconciledRuntimeSyncAgentIds?: string[];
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
    closeReason?: string | null;
  }) => { stoppedCount: number; ptyKeys: string[] } | Promise<{ stoppedCount: number; ptyKeys: string[] }>;
  collectSessionTokens?: (input: CollectSessionNonCachedTokensInput) => Promise<number | null>;
  resolveSessionProjectPath?: (sessionId: string) => string | null;
  ensureClaudeProjectTrusted?: (cwd: string) => boolean | void;
  ensureCodexProjectTrusted?: (cwd: string) => boolean | void;
  claudeConfigDir?: string;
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

/** Builds the initial onboarding prompt for a newly created agent to read its own persona files quietly. */
export function buildNewAgentOnboardingPrompt(agent: {
  name: string;
  isCoordinator: boolean;
  workspaceDir: string;
}): string {
  const agentsMdPath = path.join(agent.workspaceDir, 'AGENTS.md');
  const memoryMdPath = path.join(agent.workspaceDir, 'memory.md');
  return [
    `欢迎入职！你是「${agent.name}」${agent.isCoordinator ? '（总控）' : ''}。`,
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
  if (!latestRow || latestRow.status !== 'active' || latestRow.provider !== provider) {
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

  const cwd = latestRow.workspaceDir?.trim();
  if (!cwd || !path.isAbsolute(cwd)) {
    return { status: 'skipped', reason: 'invalid_cwd' };
  }

  const firstBoundProjectId = options.boundProjectIds?.find((pid) => typeof pid === 'string' && pid.trim().length > 0)?.trim();
  const dispatchTaskId = firstBoundProjectId || agent.id;
  const prompt = buildNewAgentOnboardingPrompt({
    name: latestRow.name,
    isCoordinator: latestRow.isCoordinator,
    workspaceDir: cwd,
  });

  let lastPersistedSessionId: string | null = null;
  const persistBoundSession = (rawSessionId: string, boundProvider: DispatchProvider): void => {
    const cleanSessionId = rawSessionId.trim();
    if (!cleanSessionId || lastPersistedSessionId === cleanSessionId) return;
    lastPersistedSessionId = cleanSessionId;
    try {
      const current = agentsRepository.getAgent(agent.id);
      if (!current || current.status !== 'active' || current.provider !== boundProvider
        || current.nodeId !== latestRow.nodeId || current.updatedAt !== latestRow.updatedAt) return;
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

/** Generates a default `AGENTS.md` for an Agent's personal workspace (`workbench/agents/<id>/AGENTS.md`). */
export function buildAgentAgentsMdTemplate(options: {
  id: string;
  name: string;
  isCoordinator: boolean;
  workbenchRoot: string;
  workspaceDir: string;
  avatarPokemonId?: number | null;
}): string {
  return assembleAgentAgentsMdFromTemplates({ ...options, globalContent: DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT });
}

/** Assembles a complete `AGENTS.md` from the shared template and optional extra instructions. */
export function assembleAgentAgentsMdFromTemplates(options: {
  id: string;
  name: string;
  isCoordinator: boolean;
  workbenchRoot: string;
  workspaceDir: string;
  avatarPokemonId?: number | null;
  globalContent: string;
  extraInstructions?: string | null;
}): string {
  const sections: string[] = [
    [
      `# Agent 档案：${options.name}（\`${options.id}\`）`,
      '',
      `- **人员 ID**：\`${options.id}\``,
      ...(options.isCoordinator ? ['- **身份**：总控'] : []),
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

  if (options.isCoordinator) {
    sections.push('## 总控职责\n\n统筹跨机任务拆解、项目立项、成员编排、进度跟进与风险汇报。');
  }

  const cleanExtra = options.extraInstructions?.trim() || '';
  if (cleanExtra) {
    sections.push(`## 补充说明\n\n${cleanExtra}`);
  }

  return `${sections.join('\n\n')}\n`;
}

/**
 * Syncs the generated profile title
 * in an Agent's `AGENTS.md` while keeping custom body content and custom non-template files intact.
 */
function syncAgentAgentsMdProfileHeader(
  content: string,
  options: { id: string; name: string },
): string {
  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? content.slice(1) : content;
  if (!body.startsWith('# Agent 档案：')) {
    return content;
  }
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const lines = body.split(/\r?\n/);
  lines[0] = `# Agent 档案：${options.name}（\`${options.id}\`）`;

  return `${bom}${lines.join(eol)}`;
}

/** Generates an initial 4-dimension `memory.md` skeleton for an Agent's personal workspace. */
export function buildAgentMemoryTemplate(options: {
  id: string;
  name: string;
}): string {
  return [
    `# ${options.name}（\`${options.id}\`）长期记忆`,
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
        isCoordinator: agent.isCoordinator,
        avatarPokemonId: agent.avatarPokemonId ?? null,
        level: agent.level ?? 1,
        exp: agent.exp ?? 0,
        totalTokens: agent.expTokens ?? 0,
        everstone: Boolean(agent.everstone),
        status: agent.status,
        boundSessionId: agent.sessionId ?? null,
        provider: agent.provider,
        model: agent.model ?? null,
        reasoningEffort: agent.reasoningEffort ?? null,
        serviceTier: agent.serviceTier ?? null,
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
    rep: ReplicatedAgentRecord & { serviceTier?: string | null },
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
      isCoordinator: rep.isCoordinator,
      provider: rep.provider,
      model: rep.model ?? null,
      reasoningEffort: rep.reasoningEffort ?? null,
      serviceTier: rep.serviceTier ?? null,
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
    closeReason?: string | null;
  }): Promise<void> => {
    const stopAllForAgent = options.stopManagedPtysForAgent ?? stopManagedPtysForAgent;
    try {
      await stopAllForAgent({
        agentId: input.agentId,
        sessionId: input.sessionId ?? null,
        provider: input.provider ?? null,
        ...(input.closeReason ? { closeReason: input.closeReason } : {}),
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
  const preTrustCodexDir = options.ensureCodexProjectTrusted ?? ensureCodexProjectTrusted;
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
  const isProviderReadyForSwitch = async (
    provider: SupportedAgentProviderId,
    mode: 'new' | 'resume' | 'history',
  ): Promise<boolean> => {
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
      if (!match && mode === 'history') throw new Error('Missing provider probe');
      return Boolean(match?.installed && match.supportsManagedAgent);
    } catch {
      if (mode === 'history') {
        throw new AppError('暂时无法检测引擎的恢复能力，请重试', { code: 'AGENT_HISTORY_PROBE_FAILED', statusCode: 503 });
      }
      return mode === 'new' && isManagedProviderInstalled(provider);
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

  const isSameNativeSessionId = (provider: string, left?: string | null, right?: string | null): boolean => {
    const cleanLeft = left?.trim() || '';
    const cleanRight = right?.trim() || '';
    if (!cleanLeft || !cleanRight) return false;
    return provider.trim().toLowerCase() === 'codex'
      ? cleanLeft.toLowerCase() === cleanRight.toLowerCase()
      : cleanLeft === cleanRight;
  };

  const readActiveCodexAccountId = async (): Promise<{ accountId: string | null; hasAuthFile: boolean }> => {
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
    const authPath = path.join(codexHome, 'auth.json');
    try {
      const raw = await fs.readFile(authPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const tokens = parsed.tokens && typeof parsed.tokens === 'object'
        ? (parsed.tokens as Record<string, unknown>)
        : null;
      const accountId =
        (typeof tokens?.account_id === 'string' && tokens.account_id.trim())
        || (typeof parsed.account_id === 'string' && parsed.account_id.trim())
        || (typeof parsed.accountId === 'string' && parsed.accountId.trim())
        || null;
      return { accountId, hasAuthFile: true };
    } catch {
      return { accountId: null, hasAuthFile: false };
    }
  };

  /**
   * Detects Codex `account_scoped: true` sessions that belong to a different account than
   * the currently active `$CODEX_HOME/auth.json` (Codex CLI refuses cross-account resume with code 1).
   */
  const detectCodexAccountScopedMismatch = async (transcriptPath: string): Promise<string | null> => {
    let firstLine = '';
    try {
      const handle = await fs.open(transcriptPath, 'r');
      try {
        const buf = Buffer.alloc(16 * 1024);
        const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
        const head = buf.subarray(0, bytesRead).toString('utf8');
        const nlIdx = head.indexOf('\n');
        firstLine = (nlIdx >= 0 ? head.slice(0, nlIdx) : head).trim();
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
    if (!firstLine) return null;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(firstLine) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (parsed.type !== 'session_meta') return null;
    const payload = parsed.payload && typeof parsed.payload === 'object'
      ? (parsed.payload as Record<string, unknown>)
      : null;
    const isAccountScoped = payload?.account_scoped === true || parsed.account_scoped === true;
    if (!isAccountScoped) return null;
    const sessionAccountId =
      (typeof payload?.account_id === 'string' && payload.account_id.trim())
      || (typeof payload?.accountId === 'string' && payload.accountId.trim())
      || (typeof parsed.account_id === 'string' && parsed.account_id.trim())
      || null;
    const active = await readActiveCodexAccountId();
    if (sessionAccountId && (!active.accountId || active.accountId !== sessionAccountId)) {
      return '该会话归属其他账号（account_scoped），无法跨账号续接';
    }
    if (!sessionAccountId && active.hasAuthFile && !active.accountId) {
      return '该会话为官方账号隔离会话（account_scoped），当前账号不支持续接';
    }
    return null;
  };

  // History IDs are opaque to clients. A row is a candidate only if the local adapter
  // can still open that exact native session, in the directory the PTY will use.
  const resumeCandidates = async (
    agent: WorkbenchAgentDbRecord,
    provider: string,
    selection: { historyId?: string; listAll?: boolean } = {},
  ) => {
    const results: Array<{ row: AgentSessionHistoryDbRecord; preview: string | null }> = [];
    const adapter = getProviderAdapter(provider);
    if (!adapter || agent.nodeId !== nodeId || agent.status !== 'active') return results;
    const cwd = agent.workspaceDir;
    if (!cwd || path.relative(path.join(agentsRoot, agent.id), cwd)) return results;
    const isSameProvider = agent.provider.trim().toLowerCase() === provider.trim().toLowerCase();
    const seen = new Set<string>();
    for (const row of agentsRepository.listResumeCandidates(agent.id, nodeId, provider)) {
      const sid = validateSafeSessionId(row.sessionId);
      if (!sid || sid !== row.sessionId) continue;
      const key = provider === 'codex' ? sid.toLowerCase() : sid;
      if (seen.has(key)) continue;
      // Rows are newest first. A stale selection must never revive a superseded archive.
      seen.add(key);
      if (isSameProvider && isSameNativeSessionId(provider, sid, agent.sessionId)) continue;
      if (selection.historyId !== undefined && String(row.id) !== selection.historyId) continue;
      if (!row.transcriptPath || agentsRepository.getAgentBySession(provider, sid, nodeId)) continue;
      try {
        const resolved = await resolveAgentTranscript(provider, sid, cwd, options.claudeConfigDir);
        if (!resolved || path.relative(resolved, row.transcriptPath) !== '') continue;
        if (provider === 'codex' && (await detectCodexAccountScopedMismatch(resolved))) continue;
        if (selection.listAll) {
          results.push({ row, preview: await readSessionPreview(provider, sid, resolved) });
        } else {
          await readHandoffSource(provider, sid, resolved);
          results.push({ row, preview: null });
          break;
        }
      } catch {
        // A missing, corrupt or inaccessible record cannot be offered for resume.
      }
    }
    return results;
  };

  const findResumeCandidate = async (agent: WorkbenchAgentDbRecord, provider: string, historyId?: string) =>
    (await resumeCandidates(agent, provider, { historyId }))[0]?.row ?? null;

  const resumeUnavailable = () => new AppError('所选历史会话已失效或无法恢复，请刷新后重新选择', {
    code: 'AGENT_RESUME_UNAVAILABLE', statusCode: 422,
  });

  const toPublicSessionHistoryItem = (row: AgentSessionHistoryDbRecord): AgentSessionHistoryItem => ({
    id: String(row.id),
    agentId: row.agentId,
    nodeId: row.nodeId,
    provider: row.provider,
    sessionId: row.sessionId,
    model: row.model ?? null,
    reasoningEffort: row.reasoningEffort ?? null,
    serviceTier: row.serviceTier ?? null,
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
            ...(hit?.defaultModel !== undefined ? { defaultModel: hit.defaultModel } : {}),
            ...(hit?.defaultReasoningEffort !== undefined
              ? { defaultReasoningEffort: hit.defaultReasoningEffort }
              : {}),
            ...(hit?.defaultServiceTier !== undefined
              ? { defaultServiceTier: hit.defaultServiceTier }
              : {}),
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

  const findAgentLivePtys = (agentKey: string, sessionId?: string | null): ManagedPtyStatusSnapshot[] => {
    const cleanSessionKey = sessionId?.trim().toLowerCase() || null;
    const matches: ManagedPtyStatusSnapshot[] = [];
    for (const snap of listAllPtySnapshots()) {
      if (snap.provider === 'plain-shell') continue;
      const byAgent = Boolean(snap.agentId?.trim() && snap.agentId.trim() === agentKey);
      const bySession = Boolean(cleanSessionKey && snap.sessionId?.trim().toLowerCase() === cleanSessionKey);
      if (byAgent || bySession) {
        matches.push(snap);
      }
    }
    return matches;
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
      model: row.model ?? null,
      reasoningEffort: row.reasoningEffort ?? null,
      serviceTier: row.serviceTier ?? null,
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
    isCoordinator: boolean;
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
      return assembleAgentAgentsMdFromTemplates({
        id: input.id,
        name: input.name,
        isCoordinator: input.isCoordinator,
        workbenchRoot,
        workspaceDir: input.workspaceDir,
        avatarPokemonId: input.avatarPokemonId,
        globalContent: globalTemplate.content,
        extraInstructions: input.extraInstructions,
      });
    } catch {
      return buildAgentAgentsMdTemplate({
        id: input.id,
        name: input.name,
        isCoordinator: input.isCoordinator,
        workbenchRoot,
        workspaceDir: input.workspaceDir,
        avatarPokemonId: input.avatarPokemonId,
      });
    }
  };

  const ensureAgentWorkspaceFiles = async (input: {
    id: string;
    name: string;
    isCoordinator: boolean;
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
        buildAgentMemoryTemplate({ id: input.id, name: input.name }),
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
    profile?: Pick<WorkbenchAgentDbRecord, 'id' | 'isCoordinator'>,
  ): Promise<boolean> => {
    const agentsMdPath = path.join(workspaceDir, 'AGENTS.md');
    try {
      if (profile && path.resolve(workspaceDir) !== path.resolve(agentsRoot, profile.id)) return false;
      for (const dir of [agentsRoot, workspaceDir]) {
        if (!(await fs.lstat(dir)).isDirectory()) return false;
      }
      const stat = await fs.lstat(agentsMdPath);
      if (!stat.isFile() || stat.nlink > 1) return false;
      const current = await fs.readFile(agentsMdPath, 'utf8');
      const profileMigrated = profile ? migrateGeneratedProfile(current, profile.id, profile.isCoordinator) : current;
      const templateMigrated = profile
        ? (agentsRepository.migrateLegacyGlobalTemplateContent ?? workbenchAgentsDb.migrateLegacyGlobalTemplateContent)(
            profileMigrated,
          )
        : profileMigrated;
      const next = upsertPokemonPersonaInAgentsMd(templateMigrated, avatarPokemonId, syncOptions);
      if (next !== current) {
        await fs.writeFile(agentsMdPath, next, 'utf8');
        await refreshManagedRulesMirrors(workspaceDir).catch(() => undefined);
        return true;
      }
    } catch {
      // Missing or unreadable workspace AGENTS.md must never block agent lifecycle actions.
    }
    return false;
  };

  /**
   * Idempotently backfills or refreshes the marker-delimited Pokémon persona section in `AGENTS.md`,
   * cleans generated profile metadata, and migrates shipped legacy FRIDAY MCP sections to `friday` CLI
   * for local employees, strictly preserving every hand-written section and never touching `memory.md`.
   */
  const syncExistingAgentsPokemonPersonas = async (): Promise<{ syncedAgentIds: string[] }> => {
    const localAgents = agentsRepository.listAgents({ nodeId, includeArchived: true });
    const syncedAgentIds: string[] = [];
    for (const agent of localAgents) {
      if (!agent.workspaceDir) continue;
      const avatar = agent.status === 'active' ? agent.avatarPokemonId : null;
      const changed = await syncAgentPokemonPersonaFile(agent.workspaceDir, avatar, { insertIfMissing: true }, agent);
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
   * Idempotently ensures THIS machine has at least one active local coordinator (`isCoordinator`)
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
    const existingCoord = existingActive.find((a) => a.isCoordinator);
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
    const createdWorkspaceFiles = await ensureAgentWorkspaceFiles({
      id: coordinatorId,
      name: '星期五',
      isCoordinator: true,
      workspaceDir,
    });
    const agent = agentsRepository.createAgent({
      id: coordinatorId,
      nodeId,
      name: '星期五',
      isCoordinator: true,
      provider: detectedProvider,
      sessionId: null,
      avatarPokemonId: null,
      workspaceDir,
      status: 'active',
    });
    if (detectedProvider === 'claude') {
      try {
        preTrustClaudeDir(workspaceDir);
      } catch {
        // Non-fatal: never block coordinator bootstrap on Claude trust cache errors.
      }
    } else if (detectedProvider === 'codex') {
      try {
        preTrustCodexDir(workspaceDir);
      } catch {
        // Non-fatal: never block coordinator bootstrap on Codex trust cache errors.
      }
    }
    return { agent, created: true, createdWorkspaceFiles };
  };

  /** Perform the local ownership migration before launching or exposing any employee. */
  const ensureStartupCoordinator = async (): Promise<StartupCoordinatorResult> => {
    const ensuredCoordinator = await ensureLocalCoordinatorAgent();
    const migration = await migrateAgentWorkspaces({
      workbenchRoot, nodeId, agentsRepository, claudeConfigDir: options.claudeConfigDir,
      preTrustClaudeDir, preTrustCodexDir, assertValidAgentId,
    });
    const personaSync = await syncExistingAgentsPokemonPersonas();
    // Refresh installed content and idempotent Codex directory trust on upgrade even if a user has not reopened the terminal.
    for (const agent of agentsRepository.listAgents({ nodeId, includeArchived: false })) {
      syncAgentLocalSkills(workbenchRoot, agent, agent.provider);
      if (agent.provider === 'codex' && agent.workspaceDir) {
        try {
          preTrustCodexDir(agent.workspaceDir);
        } catch {
          // Best-effort Codex pre-trust must never block startup reconciliation.
        }
      }
    }
    // Reconcile local `workbench_agents` runtime model/reasoningEffort into `replicated_agents`
    // so upgrading peers immediately emit a sync op for pre-existing runtime configs without manual re-selection.
    const reconciledRuntimeSyncAgentIds: string[] = [];
    if (syncService) {
      const ownerPeerId = syncService.getSelfPeerId();
      const emptyMaps = {
        projectsMap: new Map<string, AgentProjectSummary[]>(),
        archivedProjectsMap: new Map<string, AgentArchivedProjectSummary[]>(),
        assignedTasksMap: new Map<string, AgentAssignedTaskSummary[]>(),
      };
      const emptyPtyIndex: LivePtyIndex = {
        byAgentId: new Map(),
        bySessionId: new Map(),
      };
      for (const row of agentsRepository.listAgents({ nodeId, includeArchived: true })) {
        const rep = syncService.repository.getReplicatedAgent(ownerPeerId, row.id);
        if (rep?.deletedAt) continue;
        const localModel = row.model?.trim() || null;
        const localEffort = row.reasoningEffort?.trim() || null;
        const localServiceTier = row.serviceTier?.trim() || null;
        const repModel = rep?.model?.trim() || null;
        const repEffort = rep?.reasoningEffort?.trim() || null;
        const repServiceTier = rep?.serviceTier?.trim() || null;
        if (localModel !== repModel || localEffort !== repEffort || localServiceTier !== repServiceTier) {
          const hydrated = hydrateAgentRecord(row, emptyMaps, emptyPtyIndex);
          if (emitAgentUpsertSyncOp(hydrated)) {
            reconciledRuntimeSyncAgentIds.push(row.id);
          }
        }
      }
    }
    return {
      createdAgentIds: ensuredCoordinator.created ? [ensuredCoordinator.agent.id] : [],
      createdWorkspaceFiles: ensuredCoordinator.createdWorkspaceFiles,
      syncedPersonaAgentIds: personaSync.syncedAgentIds,
      ...migration,
      ...(reconciledRuntimeSyncAgentIds.length > 0 ? { reconciledRuntimeSyncAgentIds } : {}),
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

      const textQuery = queryOptions.query?.trim().toLowerCase() || '';

      // Read ALL paired + active 2-hop relayed nodes 100% locally from `replicated_agents` (zero HTTP fan-out).
      const remoteAgentsAll = syncService && visibleRemotePeerIds.length > 0
        ? syncService.repository.listReplicatedAgents({
            ownerPeerIds: visibleRemotePeerIds,
            includeArchived: queryOptions.includeArchived,
          })
        : [];

      const byPeer = new Map<string, Array<ReplicatedAgentRecord & { serviceTier?: string | null }>>();
      for (const rep of remoteAgentsAll) {
        if (
          textQuery
          && !rep.name.toLowerCase().includes(textQuery)
          && !rep.agentId.toLowerCase().includes(textQuery)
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

  const normalizeAgentServiceTierInput = (raw: string | null | undefined): string | null => {
    if (raw === null || raw === undefined) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const safe = sanitizeSafeServiceTier(trimmed);
    if (!safe) {
      throw new AppError(`Invalid serviceTier "${raw}"`, {
        code: 'INVALID_SERVICE_TIER',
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

    const isCoordinator = input.isCoordinator === true;
    const provider = normalizeProvider(input.provider, 'agy');
    const model = normalizeAgentModelInput(input.model);
    const reasoningEffort = normalizeAgentReasoningEffortInput(input.reasoningEffort);
    const serviceTier = normalizeAgentServiceTierInput(input.serviceTier);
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
      : (isCoordinator
          ? null
          : resolveDeterministicBaseFormPokemonId({ nodeId, sessionId, agentId: id }));
    const workspaceDir = path.join(agentsRoot, id);

    await ensureAgentWorkspaceFiles({
      id,
      name,
      isCoordinator,
      workspaceDir,
      avatarPokemonId,
      agentsMdOverride: input.agentsMdOverride,
      customAgentsMd: input.customAgentsMd,
      extraInstructions: input.extraInstructions,
    });

    syncAgentLocalSkills(workbenchRoot, { id, workspaceDir }, provider);
    try {
      await syncWorkspaceRulesFile(workspaceDir, provider);
    } catch {
      // Non-fatal: mirror sync must never block agent creation.
    }

    if (provider === 'claude') {
      try {
        preTrustClaudeDir(workspaceDir);
      } catch {
        // Best-effort pre-trust must never block agent creation.
      }
    } else if (provider === 'codex') {
      try {
        preTrustCodexDir(workspaceDir);
      } catch {
        // Best-effort pre-trust must never block agent creation.
      }
    }

    agentsRepository.createAgent({
      id,
      nodeId,
      name,
      isCoordinator,
      provider,
      model,
      reasoningEffort,
      serviceTier,
      sessionId,
      avatarPokemonId,
      workspaceDir,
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
    const nextServiceTier = patch.serviceTier !== undefined
      ? normalizeAgentServiceTierInput(patch.serviceTier)
      : (providerChanged ? null : (existing.serviceTier ?? null));
    const modelChanged = nextModel !== (existing.model ?? null);
    const reasoningEffortChanged = nextReasoningEffort !== (existing.reasoningEffort ?? null);
    const serviceTierChanged = nextServiceTier !== (existing.serviceTier ?? null);
    const runtimeConfigChanged = providerChanged || modelChanged || reasoningEffortChanged || serviceTierChanged;
    const nextSessionId = patch.sessionId !== undefined
      ? (patch.sessionId?.trim() || null)
      : existing.sessionId;

    const buildRuntimeConfigBusyError = (isBusy: boolean, isUserTyping: boolean): AppError =>
      new AppError(
        isUserTyping && !isBusy
          ? '终端存在未发送草稿，请先清空或发送后再切换模型或档位'
          : '该员工正在处理任务，完成后再切换模型或档位',
        {
          code: 'AGENT_BUSY',
          statusCode: 409,
          details: {
            busy: isBusy,
            userTypingActive: isUserTyping,
          },
        },
      );

    if (runtimeConfigChanged && existing.nodeId === nodeId) {
      const livePtysBefore = findAgentLivePtys(safeId, existing.sessionId);
      const isBusyBefore = switchingAgentIds.has(safeId) || livePtysBefore.some((snap) => snap.busy);
      const isUserTypingBefore = livePtysBefore.some((snap) => snap.userTypingActive);
      if (isBusyBefore || isUserTypingBefore) {
        throw buildRuntimeConfigBusyError(isBusyBefore, isUserTypingBefore);
      }
    }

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

    const effectivePokemonId = nextPokemon !== undefined ? nextPokemon : existing.avatarPokemonId;
    const pokemonChanged = effectivePokemonId !== existing.avatarPokemonId;
    if (existing.nodeId === nodeId && nextStatus === 'active' && (providerChanged || existing.status === 'archived')) {
      syncAgentLocalSkills(workbenchRoot, existing, nextProvider);
    }

    agentsRepository.updateAgent(safeId, {
      name: nextName,
      provider: nextProvider,
      model: nextModel,
      reasoningEffort: nextReasoningEffort,
      serviceTier: nextServiceTier,
      sessionId: nextSessionId,
      avatarPokemonId: effectivePokemonId,
      ...(patch.everstone !== undefined ? { everstone: Boolean(patch.everstone) } : {}),
      status: nextStatus,
      updatedAt: new Date().toISOString(),
    });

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
    } else if (
      !providerChanged
      && (modelChanged || reasoningEffortChanged || serviceTierChanged)
      && existing.nodeId === nodeId
    ) {
      // Same-provider idle model/effort/speed update: preserve sessionId and gracefully recycle
      // any alive idle PTY. Re-check busy & userTypingActive right before stopping; if a
      // race occurred, roll back the DB update and reject with 409 AGENT_BUSY (never silent 200).
      const livePtysNow = findAgentLivePtys(safeId, existing.sessionId);
      const hasAlivePty = livePtysNow.some((snap) => snap.alive);
      const becameBusy = switchingAgentIds.has(safeId) || livePtysNow.some((snap) => snap.busy);
      const becameUserTyping = livePtysNow.some((snap) => snap.userTypingActive);
      if (becameBusy || becameUserTyping) {
        agentsRepository.updateAgent(safeId, {
          name: existing.name,
          provider: existing.provider,
          model: existing.model ?? null,
          reasoningEffort: existing.reasoningEffort ?? null,
          serviceTier: existing.serviceTier ?? null,
          sessionId: existing.sessionId,
          avatarPokemonId: existing.avatarPokemonId,
          everstone: existing.everstone,
          status: existing.status,
          updatedAt: existing.updatedAt,
        });
        throw buildRuntimeConfigBusyError(becameBusy, becameUserTyping);
      }
      if (hasAlivePty) {
        await stopAgentPtys({
          agentId: safeId,
          sessionId: existing.sessionId,
          provider: existing.provider,
          closeReason: 'runtime_config_updated',
        });
      }
    }

    if (
      nextName !== existing.name
      || (pokemonChanged && effectivePokemonId != null)
    ) {
      const agentsMdPath = path.join(existing.workspaceDir, 'AGENTS.md');
      try {
        const currentAgentsMd = await fs.readFile(agentsMdPath, 'utf8');
        let nextAgentsMd = currentAgentsMd;
        if (nextName !== existing.name) {
          nextAgentsMd = syncAgentAgentsMdProfileHeader(nextAgentsMd, {
            id: safeId,
            name: nextName,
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

    if (
      nextProvider === 'claude'
      && nextProvider !== existing.provider
    ) {
      try {
        preTrustClaudeDir(existing.workspaceDir);
      } catch {
        // Best-effort pre-trust must never block agent updates.
      }
    } else if (
      nextProvider === 'codex'
      && nextProvider !== existing.provider
    ) {
      try {
        preTrustCodexDir(existing.workspaceDir);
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
  const performSessionReset = async (agentId: string): Promise<ResetAgentSessionResult> => {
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
    const transcriptPath = previousSessionId
      ? await resolveAgentTranscript(existing.provider, previousSessionId, existing.workspaceDir, options.claudeConfigDir).catch(() => null)
      : null;
    agentsRepository.commitAgentSwitch(() => {
      agentsRepository.insertAgentSessionHistory({
        agentId: safeId,
        nodeId: existing.nodeId,
        provider: existing.provider,
        sessionId: previousSessionId ?? '',
        model: existing.model ?? null,
        reasoningEffort: existing.reasoningEffort ?? null,
        serviceTier: existing.serviceTier ?? null,
        transcriptPath,
        handoffPath: null,
        expTokens: previousSessionId ? settledRow.sessionTokenSnapshots?.[previousSessionId] ?? 0 : 0,
        switchReason: 'manual_reset',
        startedAt: existing.updatedAt || existing.createdAt || null,
        endedAt: new Date().toISOString(),
      });
      agentsRepository.updateAgent(safeId, { sessionId: null, updatedAt: new Date().toISOString() });
      agentsRepository.setPendingHandoff(safeId, null, 0);
    });
    latestSwitchBatchByAgent.delete(safeId);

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

  const resetAgentSession = async (agentId: string) => {
    const safeId = assertValidAgentId(agentId);
    if (switchingAgentIds.has(safeId)) {
      throw new AppError('正在切换或重置会话，请稍后重试', { code: 'AGENT_SWITCH_IN_PROGRESS', statusCode: 409 });
    }
    switchingAgentIds.add(safeId);
    try {
      return await performSessionReset(safeId);
    } finally {
      switchingAgentIds.delete(safeId);
    }
  };

  /**
   * Validate the target before stopping the old PTY. Flush EXP and read the outgoing conversation,
   * then commit history, native binding and optional synchronous PTY admission together. Publish
   * sync events only after the transaction has succeeded.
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
      if (!targetSpec || !(await isProviderReadyForSwitch(targetSpec.id, input.resumeHistoryId !== undefined ? 'resume' : 'new'))) {
        throw new AppError(`目标引擎 "${rawTarget || input.targetProvider}" 未安装或不支持托管切换`, {
          code: 'PROVIDER_NOT_INSTALLED',
          statusCode: 400,
        });
      }
      const targetProvider: SupportedAgentProviderId = targetSpec.id;
      const previousProvider = existing.provider.trim().toLowerCase();
      const isSameProvider = targetProvider === previousProvider;
      const createNewSession = input.createNewSession === true;
      if (input.resumeHistoryId !== undefined && createNewSession) {
        throw new AppError('不能同时指定恢复历史会话与新建会话', {
          code: 'INVALID_SWITCH_OPTIONS',
          statusCode: 400,
        });
      }
      if (isSameProvider) {
        if (input.resumeHistoryId === undefined && !createNewSession) {
          throw new AppError(`该员工当前已在使用 "${targetProvider}" 引擎`, {
            code: 'SAME_PROVIDER',
            statusCode: 400,
          });
        }
        if (input.resumeHistoryId !== undefined && existing.sessionId) {
          const allRows = typeof agentsRepository.listAgentSessionHistory === 'function'
            ? agentsRepository.listAgentSessionHistory({
                agentId: safeId,
                nodeId: existing.nodeId,
                limit: 500,
              })
            : [];
          const matchedHistoryRow = allRows.find((row) => String(row.id) === input.resumeHistoryId);
          if (
            matchedHistoryRow
            && matchedHistoryRow.provider.trim().toLowerCase() === targetProvider
            && isSameNativeSessionId(targetProvider, matchedHistoryRow.sessionId, existing.sessionId)
          ) {
            throw new AppError('所选历史会话已是当前活跃会话', {
              code: 'SAME_SESSION',
              statusCode: 400,
            });
          }
        }
      }
      const resume = input.resumeHistoryId !== undefined ? await findResumeCandidate(existing, targetProvider, input.resumeHistoryId) : null;
      if (input.resumeHistoryId !== undefined && (!resume || String(resume.id) !== input.resumeHistoryId)) {
        throw resumeUnavailable();
      }
      const resumeId = resume?.sessionId ?? null;
      const resumeModel = resume?.model ?? null;
      const resumeEffort = resume?.reasoningEffort ?? null;
      const resumeServiceTier = resume?.serviceTier ?? null;
      const isLegacyResumeRow = resume !== null && resumeModel === null && resumeEffort === null;
      // Validate requested target model/effort/serviceTier up front before stopping any live PTY.
      // Resuming a historical session restores its remembered model/effort/serviceTier unless explicitly overridden;
      // switching to a different explicit model without specifying effort clears effort to avoid mismatches;
      // legacy rows (null) fall back to existing on same-engine and null on cross-engine.
      const nextModel = input.model !== undefined
        ? normalizeAgentModelInput(input.model)
        : (resume !== null
          ? (resumeModel ?? (isSameProvider ? (existing.model ?? null) : null))
          : (isSameProvider ? (existing.model ?? null) : null));
      const nextReasoningEffort = input.reasoningEffort !== undefined
        ? normalizeAgentReasoningEffortInput(input.reasoningEffort)
        : (resume !== null
          ? (input.model !== undefined && nextModel !== resumeModel
            ? null
            : (resumeEffort ?? (isLegacyResumeRow && isSameProvider ? (existing.reasoningEffort ?? null) : null)))
          : (isSameProvider ? (existing.reasoningEffort ?? null) : null));
      const nextServiceTier = input.serviceTier !== undefined
        ? normalizeAgentServiceTierInput(input.serviceTier)
        : (resume !== null
          ? (resumeServiceTier ?? (isSameProvider ? (existing.serviceTier ?? null) : null))
          : (isSameProvider ? (existing.serviceTier ?? null) : null));

      const livePtys = findAgentLivePtys(safeId, existing.sessionId);
      if (livePtys.some((snap) => snap.busy) && !input.forceInterrupt) {
        throw new AppError('该员工当前正在执行任务，强制切换将中断当前回合，请确认是否继续', {
          code: 'AGENT_BUSY_CONFIRM_REQUIRED',
          statusCode: 409,
          details: { busy: true },
        });
      }

      const previousSessionId = existing.sessionId?.trim() || null;
      const workspaceDir = existing.workspaceDir;
      if (!workspaceDir || path.relative(path.join(agentsRoot, safeId), workspaceDir)) {
        throw new AppError('人员目录未迁移，请检查所属节点', { code: 'AGENT_INVALID_WORKSPACE', statusCode: 409 });
      }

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

      // Read the conversation independently of the optional 12 KB digest.
      // Same-provider session switches/new sessions skip cross-engine handoff unless explicitly requested.
      const shouldGenerateHandoff = isSameProvider
        ? input.generateHandoff === true
        : input.generateHandoff !== false;
      const requireHandoffSource = !isSameProvider || shouldGenerateHandoff || Boolean(input.wakeForHandoff);
      let sourceBody: string | undefined;
      let persistedHandoffPath: string | null = null;
      let persistedHandoffFilename: string | null = null;
      let handoffByteLength = 0;
      let handoffTurnCount = 0;
      let handoffExtractionWarning: string | null = null;
      let flushedExpTokens = 0;
      let resolvedTranscriptPath: string | null = null;
      const archive: { record: AgentSessionHistoryItem | null } = { record: null };

      if (previousSessionId) {
        const sourcePath = await resolveAgentTranscript(previousProvider, previousSessionId, workspaceDir, options.claudeConfigDir).catch(() => null);
        let markdown: string | undefined;
        if (shouldGenerateHandoff) {
          try {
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
              if (!sourcePath) throw new Error('原会话文件不可用');
              const digest = await extractHandoffDigest({
                agentId: safeId, agentName: settledRow.name, fromProvider: previousProvider,
                targetProvider, sessionId: previousSessionId, workspaceDir, transcriptPath: sourcePath,
              });
              resolvedTranscriptPath = sourcePath;
              handoffTurnCount = digest.turnCountIncluded;
              handoffExtractionWarning = digest.extractionWarning?.trim() || null;
              markdown = digest.markdown;
            }
            if (handoffExtractionWarning) {
              console.warn(
                `[WARN] Handoff digest extraction warning for agent "${safeId}" (${previousProvider} -> ${targetProvider}, session=${previousSessionId}): ${handoffExtractionWarning}`,
              );
            }
          } catch (error) {
            const errMsg = error instanceof Error ? error.message : String(error);
            handoffExtractionWarning = `历史会话交接摘要提取异常（${errMsg}），请直接只读参考旧引擎原始会话文件末尾上下文。`;
            resolvedTranscriptPath = sourcePath;
            console.warn(
              `[WARN] Handoff digest extraction failed for agent "${safeId}" (${previousProvider} -> ${targetProvider}):`,
              errMsg,
            );
          }
        } else {
          resolvedTranscriptPath = sourcePath;
        }

        if (requireHandoffSource) {
          try {
            sourceBody = await readHandoffSource(previousProvider, previousSessionId, resolvedTranscriptPath);
          } catch {
            throw new AppError('无法读取刚切出的会话正文，已保留原会话。请恢复原文后重试。', {
              code: 'AGENT_HANDOFF_SOURCE_UNREADABLE', statusCode: 422,
            });
          }
        }
        // Persist nothing derived from mismatched transcripts, even when the path looks valid.
        if (markdown) {
          try {
            const persisted = await writeHandoffDigestFile({
              workspaceDir,
              fromProvider: previousProvider,
              markdown,
            });
            persistedHandoffPath = persisted.handoffPath;
            persistedHandoffFilename = persisted.filename;
            handoffByteLength = persisted.byteLength;
          } catch {
            handoffExtractionWarning = '交接摘要写入失败，请直接只读查阅原会话正文。';
          }
        }
        flushedExpTokens = settledRow.sessionTokenSnapshots?.[previousSessionId] ?? 0;
      }

      // Sync cross-platform rules mirror from canonical AGENTS.md (zero symlinks).
      await ensureAgentWorkspaceFiles({
        id: safeId,
        name: settledRow.name,
        isCoordinator: settledRow.isCoordinator,
        workspaceDir,
        avatarPokemonId: settledRow.avatarPokemonId,
      });
      syncAgentLocalSkills(workbenchRoot, existing, targetProvider);
      const rulesSyncResult = await syncWorkspaceRulesFile(workspaceDir, targetProvider);
      if (targetProvider === 'claude') {
        try {
          preTrustClaudeDir(workspaceDir);
        } catch {
          // Best-effort pre-trust must not block provider switch.
        }
      } else if (targetProvider === 'codex') {
        try {
          preTrustCodexDir(workspaceDir);
        } catch {
          // Best-effort pre-trust must not block provider switch.
        }
      }

      // Recheck after asynchronous flush and mirror I/O, before taking ownership.
      if (resume && (await findResumeCandidate(existing, targetProvider, input.resumeHistoryId))?.sessionId !== resumeId) {
        throw resumeUnavailable();
      }
      // With summaries disabled the local source path itself keys the pending history row.
      // Same-provider resume / new session clears pending handoff unless handoff/wake was explicitly requested.
      const pendingPath = isSameProvider && !shouldGenerateHandoff && !input.wakeForHandoff
        ? null
        : (persistedHandoffPath ?? resolvedTranscriptPath);
      const switchBatchId = crypto.randomUUID();
      const oldBatch = latestSwitchBatchByAgent.get(safeId);
      const onSessionBound = (boundId: string) => {
        const sid = validateSafeSessionId(boundId);
        if (!sid || resumeId || latestSwitchBatchByAgent.get(safeId) !== switchBatchId) return;
        const current = agentsRepository.getAgent(safeId);
        if (!current || current.nodeId !== nodeId || current.status !== 'active'
          || current.provider !== targetProvider || current.sessionId) return;
        if (targetProvider === 'codex'
          ? agentsRepository.isKnownCodexSession(sid, nodeId)
          : agentsRepository.getAgentBySession(targetProvider, sid, nodeId)) return;
        agentsRepository.updateAgent(safeId, { sessionId: sid, updatedAt: new Date().toISOString() });
        if (!committed) return;
        const fresh = readAgent(safeId);
        if (fresh) {
          emitAgentUpsertSyncOp(fresh);
          broadcast({ type: 'agents_updated', agentId: safeId });
        }
      };
      let committed = false;
      let wakeDispatched = false;
      const applySwitch = () => {
        const current = agentsRepository.getAgent(safeId);
        if (!current || current.provider !== existing.provider || current.sessionId !== existing.sessionId
          || current.status !== 'active' || current.nodeId !== nodeId) {
          throw new AppError('会话已变更，请刷新后重试', { code: 'AGENT_SESSION_CHANGED', statusCode: 409 });
        }
        if (previousSessionId) {
          const inserted = agentsRepository.insertAgentSessionHistory({
            agentId: safeId,
            nodeId: existing.nodeId,
            provider: previousProvider,
            sessionId: previousSessionId,
            model: current.model ?? null,
            reasoningEffort: current.reasoningEffort ?? null,
            serviceTier: current.serviceTier ?? null,
            transcriptPath: resolvedTranscriptPath,
            handoffPath: persistedHandoffPath,
            expTokens: flushedExpTokens,
            switchReason: 'engine_switch',
            startedAt: existing.updatedAt || existing.createdAt || null,
            endedAt: new Date().toISOString(),
          });
          archive.record = toPublicSessionHistoryItem(inserted);
        }
        agentsRepository.updateAgent(safeId, {
          provider: targetProvider,
          model: nextModel,
          reasoningEffort: nextReasoningEffort,
          serviceTier: nextServiceTier,
          sessionId: resumeId,
          updatedAt: new Date().toISOString(),
        });
        agentsRepository.setPendingHandoff(safeId, pendingPath, 0);
        if (!input.wakeForHandoff) return;
        const projects = agentsRepository.listAgentProjectsMap({
          agentNodeId: nodeId, includeArchivedProjects: false,
        }).get(safeId);
        const prompt = buildSilentHandoffPrompt({
          agentName: settledRow.name,
          fromProvider: previousProvider,
          targetProvider,
          handoffPath: persistedHandoffPath,
          sourceTranscriptPath: resolvedTranscriptPath,
          sourceSessionId: previousSessionId ?? undefined,
          sourceBody,
          extractionWarning: handoffExtractionWarning,
          workspaceDir,
        });
        let restored = false;
        const restore = () => {
          if (restored || !pendingPath || latestSwitchBatchByAgent.get(safeId) !== switchBatchId) return;
          const row = agentsRepository.getAgent(safeId);
          const pending = agentsRepository.getPendingHandoff(safeId);
          if (row?.status !== 'active' || row.provider !== targetProvider || row.nodeId !== nodeId
            || pending.pendingHandoffPath || pending.pendingHandoffAttempts !== 1) return;
          restored = true;
          agentsRepository.setPendingHandoff(safeId, pendingPath, 0);
        };
        if (pendingPath && !agentsRepository.consumePendingHandoff(safeId, 1, pendingPath).consumed) return;
        try {
          const result = dispatchPty({
            taskId: projects?.[0]?.projectId || safeId,
            agentId: safeId,
            provider: targetProvider,
            ...(resumeId ? { sessionId: resumeId, requireResume: true } : {}),
            cwd: workspaceDir,
            prompt,
            bypassPermissions: true,
            skipPendingHandoff: true,
            onSessionBound,
            onInjectionAborted: restore,
          });
          if (resumeId && (result.status === 'busy' || result.sessionId !== resumeId || result.provider !== targetProvider)) {
            throw resumeUnavailable();
          }
          wakeDispatched = result.status !== 'busy';
          if (wakeDispatched && result.sessionId) onSessionBound(result.sessionId);
        } catch {
          if (resumeId) throw resumeUnavailable();
        }
        if (!wakeDispatched) restore();
      };

      latestSwitchBatchByAgent.set(safeId, switchBatchId);
      try {
        agentsRepository.commitAgentSwitch(applySwitch);
        committed = true;
      } catch (error) {
        if (oldBatch) latestSwitchBatchByAgent.set(safeId, oldBatch);
        else latestSwitchBatchByAgent.delete(safeId);
        throw error;
      }
      if (!isSameProvider) {
        await cleanupOldProviderMcpArtifacts(previousProvider, safeId);
      }
      const updated = readAgent(safeId)!;
      const syncOp = emitAgentUpsertSyncOp(updated);
      broadcast({ type: 'agents_updated', agentId: safeId });
      broadcast({ type: 'tasks_updated' });
      options.getOnTasksMutated?.()?.({});
      await options.getOnAgentUpdated?.()?.(updated, settledRow);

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
        historyRecord: archive.record,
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
          historyId: archive.record?.id ?? '',
        },
        ...(syncOp ? { syncOp } : {}),
      };
    } finally {
      switchingAgentIds.delete(safeId);
    }
  };

  /** Lists recent historical sessions for an agent (sanitizing absolute local disk paths to filenames). */
  const listAgentSessionHistory = async (
    agentId: string,
    queryOptions: { limit?: number; provider?: string } = {},
  ): Promise<{ agentId: string; history: AgentSessionHistoryItem[] }> => {
    const safeId = assertValidAgentId(agentId);
    const existing = agentsRepository.getAgent(safeId);
    if (!existing) {
      throw new AppError(`Agent "${agentId}" not found`, {
        code: 'AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (queryOptions.provider !== undefined) {
      const spec = SUPPORTED_PROVIDER_SPEC_MAP.get(queryOptions.provider.trim().toLowerCase());
      if (!spec) throw new AppError('不支持的目标引擎', { code: 'INVALID_PROVIDER', statusCode: 400 });
      const candidates = await isProviderReadyForSwitch(spec.id, 'history')
        ? await resumeCandidates(existing, spec.id, { listAll: true })
        : [];
      return {
        agentId: safeId,
        history: candidates.map(({ row, preview }) => ({ ...toPublicSessionHistoryItem(row), canResume: true, preview })),
      };
    }

    const rows = typeof agentsRepository.listAgentSessionHistory === 'function'
      ? agentsRepository.listAgentSessionHistory({
          agentId: safeId,
          nodeId: existing.nodeId,
          limit: queryOptions.limit ?? 50,
        })
      : [];

    const providerReadyMap = new Map<SupportedAgentProviderId, boolean>();
    const resumableById = new Map<number, { row: AgentSessionHistoryDbRecord; preview: string | null }>();

    await Promise.all(SUPPORTED_PROVIDER_SPECS.map(async (spec) => {
      let ready = false;
      try {
        ready = await isProviderReadyForSwitch(spec.id, 'resume');
      } catch {
        ready = false;
      }
      providerReadyMap.set(spec.id, ready);
      if (!ready) return;
      if (queryOptions.limit !== undefined && !rows.some((row) => row.provider === spec.id)) return;
      const candidates = await resumeCandidates(existing, spec.id, { listAll: true });
      for (const candidate of candidates) {
        resumableById.set(candidate.row.id, candidate);
        if (queryOptions.limit === undefined && !rows.some((row) => row.id === candidate.row.id)) {
          rows.push(candidate.row);
        }
      }
    }));

    rows.sort((a, b) => (b.endedAt.localeCompare(a.endedAt) || b.id - a.id));

    const latestManualResetId = rows.reduce(
      (maxId, row) => (row.switchReason === 'manual_reset' && row.id > maxId ? row.id : maxId),
      0,
    );
    const seenByProviderSession = new Set<string>();
    const cwd = existing.workspaceDir;
    const workspaceValid = Boolean(cwd && !path.relative(path.join(agentsRoot, existing.id), cwd));

    const history = await Promise.all(rows.map(async (row): Promise<AgentSessionHistoryItem> => {
      const normalizedProvider = row.provider.trim().toLowerCase();
      const sessionKey = `${normalizedProvider}:${normalizedProvider === 'codex' ? row.sessionId.toLowerCase() : row.sessionId}`;
      const isSuperseded = seenByProviderSession.has(sessionKey);
      seenByProviderSession.add(sessionKey);

      const resumable = resumableById.get(row.id);
      if (resumable) {
        return {
          ...toPublicSessionHistoryItem(row),
          preview: resumable.preview,
          canResume: true,
        };
      }

      let preview: string | null = null;
      let unavailableReason = '会话原文文件缺失或不可读';
      if (existing.status !== 'active') {
        unavailableReason = '已归档人员不支持恢复历史会话';
      } else if (existing.nodeId !== nodeId) {
        unavailableReason = '仅支持在所属节点恢复历史会话';
      } else if (
        normalizedProvider === existing.provider.trim().toLowerCase()
        && isSameNativeSessionId(normalizedProvider, row.sessionId, existing.sessionId)
      ) {
        unavailableReason = '当前正在使用此会话';
      } else if (row.switchReason === 'manual_reset' || (latestManualResetId > 0 && row.id <= latestManualResetId)) {
        unavailableReason = '会话已手动重置';
      } else if (isSuperseded) {
        unavailableReason = '已被更新的归档记录替代';
      } else {
        const spec = SUPPORTED_PROVIDER_SPEC_MAP.get(normalizedProvider);
        if (!spec || providerReadyMap.get(spec.id) === false) {
          unavailableReason = '当前节点未安装该引擎';
        } else if (!row.transcriptPath) {
          unavailableReason = '会话原文文件缺失';
        } else if (agentsRepository.getAgentBySession(normalizedProvider, row.sessionId, nodeId)) {
          unavailableReason = '该会话已绑定到其他人员';
        } else if (workspaceValid && cwd) {
          const resolved = await resolveAgentTranscript(normalizedProvider, row.sessionId, cwd, options.claudeConfigDir).catch(() => null);
          if (!resolved || path.relative(resolved, row.transcriptPath) !== '') {
            unavailableReason = '会话原文文件缺失或路径已变更';
          } else if (normalizedProvider === 'codex') {
            const scopeMismatch = await detectCodexAccountScopedMismatch(resolved);
            if (scopeMismatch) {
              unavailableReason = scopeMismatch;
              preview = await readSessionPreview(normalizedProvider, row.sessionId, resolved).catch(() => null);
            } else {
              unavailableReason = '会话已手动重置或不可续接';
            }
          } else {
            unavailableReason = '会话已手动重置或不可续接';
          }
        }
      }

      return {
        ...toPublicSessionHistoryItem(row),
        preview,
        canResume: false,
        unavailableReason,
      };
    }));

    return {
      agentId: safeId,
      history,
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
      isCoordinator: agent.isCoordinator,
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
