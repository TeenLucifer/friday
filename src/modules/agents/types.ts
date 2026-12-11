import {
  AGENT_POKEMON_POOL,
  FRIDAY_POKEMON,
  getPokemonAvatarForTask,
  getPokemonChineseName,
  getPokemonEnglishName,
  type ParticipantLiveStatus,
  type PokemonAvatarSpec,
} from '@/modules/group-chat';
import { normalizePeerId, toSupportedProvider } from '@/shared/nodeRouting';
import {
  calcAgentProgression,
  type PokemonEvolutionEdge,
  type PokemonEvolutionTrigger,
} from '@/shared/pokemonEvolution';
import type {
  AgentProgressionFields,
  GroupMemberPtyState,
  LLMProvider,
} from '@/shared/types';

export type {
  AgentProgressionFields,
  PokemonEvolutionEdge,
  PokemonEvolutionTrigger,
};

/** Lifecycle status of a persistent workbench Agent (1 person = 1 CLI session = 1 Pokémon = 1 workspace). */
export type AgentStatus = 'active' | 'archived';

/** Role of an Agent inside a project (`workbench_project_members.member_role`). */
export type ProjectMemberRole = 'pm' | 'member' | 'dev' | 'qa' | 'ops' | (string & {});

/** FRIDAY 2.0 5-state project/task status union (mirrors root `shared/types.ts`). */
export type AgentProjectStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'archived';

/** Active project summary attached to an `AgentRecord` for reverse lookup (Agent -> Projects). */
export type AgentProjectSummary = {
  projectId: string;
  projectNodeId: string;
  projectTitle: string;
  projectStatus: AgentProjectStatus;
  memberRole: ProjectMemberRole;
  joinedAt: string;
};

/** Archived/historical project membership summary attached to an `AgentRecord`. */
export type AgentArchivedProjectSummary = {
  projectId: string;
  projectNodeId: string;
  projectTitle: string;
  projectStatus: string;
  memberRole: string;
  joinedAt: string;
  unboundAt: string | null;
};

/** Assigned subtask summary attached to an `AgentRecord`. */
export type AgentAssignedTaskSummary = {
  id: string;
  nodeId: string;
  parentId: string | null;
  parentTitle: string | null;
  title: string;
  status: string;
  priority: string;
  updatedAt: string;
};

/** Database-backed AGENTS.md template record (either global norm or role-specific). */
export type AgentTemplateRecord = {
  id: string;
  kind: 'global' | 'role';
  roleName: string;
  content: string;
  sortOrder: number;
  agentCount?: number;
  createdAt?: string;
  updatedAt?: string;
};

/** Payload returned by `GET /api/agents/templates`. */
export type AgentTemplatesResponse = {
  globalTemplate: AgentTemplateRecord;
  roleTemplates: AgentTemplateRecord[];
};

/** Canonical workbench Agent record returned by `GET /api/agents`. */
export type AgentRecord = AgentProgressionFields & {
  id: string;
  nodeId: string;
  nodeName?: string;
  name: string;
  role: string;
  provider: string;
  sessionId: string | null;
  avatarPokemonId: number | null;
  workspaceDir: string;
  launchCwd: string;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
  projects?: AgentProjectSummary[];
  archivedProjects?: AgentArchivedProjectSummary[];
  assignedTasks?: AgentAssignedTaskSummary[];
  alive?: boolean;
  busy?: boolean;
  ptyState?: GroupMemberPtyState;
};

/** Response returned by `POST /api/agents/:agentId/evolve`. */
export type EvolveAgentResult = {
  ok: boolean;
  agent: AgentRecord;
  fromPokemonId: number;
  toPokemonId: number;
};

/** Fully resolved progression view for UI rendering (server-hydrated fields with deterministic client fallback). */
export type ResolvedAgentProgression = {
  expTokens: number;
  exp: number;
  level: number;
  currentLevelExp: number;
  nextLevelExp: number;
  levelProgressPct: number;
  isMaxLevel: boolean;
  everstone: boolean;
  availableEvolutions: PokemonEvolutionEdge[];
};

/** Project <-> Agent bidirectional membership row returned by `/api/tasks/:id/members`. */
export type ProjectMemberRecord = {
  projectNodeId: string;
  projectId: string;
  agentId: string;
  agentNodeId: string;
  memberRole: ProjectMemberRole;
  joinedAt: string;
  unboundAt: string | null;
  agent?: {
    id: string;
    nodeId: string;
    name: string;
    role: string;
    provider: string;
    sessionId: string | null;
    avatarPokemonId: number | null;
    workspaceDir: string;
    launchCwd: string;
    status: AgentStatus;
    alive?: boolean;
    busy?: boolean;
  };
};

/** Mode accepted by `POST /api/tasks/:taskId/close`. */
export type TaskCloseMode = 'summarize_and_archive' | 'archive_only';

/** Response returned by `POST /api/tasks/:taskId/close`. */
export type CloseTaskResult = {
  task: unknown;
  mode: TaskCloseMode;
  unboundMembers: ProjectMemberRecord[];
  notifyMembers: ProjectMemberRecord[];
};

export type CreateAgentInput = {
  id?: string;
  name: string;
  role: string;
  provider: LLMProvider;
  avatarPokemonId?: number | null;
  launchCwd?: string;
  initialProjects?: Array<{
    projectId: string;
    projectNodeId?: string;
    memberRole?: ProjectMemberRole;
  }>;
  extraInstructions?: string;
  customAgentsMd?: string;
};

export type UpdateAgentInput = {
  name?: string;
  role?: string;
  provider?: LLMProvider;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  everstone?: boolean;
  status?: AgentStatus;
  launchCwd?: string;
};

export type AddProjectMemberInput = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: ProjectMemberRole;
};

/** Curated role presets prioritizing the 3 core roles plus coordinator. */
export const AGENT_ROLE_PRESETS = [
  '工程全栈',
  '算法全栈',
  '项目验收',
  '总控',
] as const;

let cachedAgentPoolById: Map<number, PokemonAvatarSpec> | null = null;

function getAgentPoolById(): Map<number, PokemonAvatarSpec> {
  if (!cachedAgentPoolById) {
    cachedAgentPoolById = new Map<number, PokemonAvatarSpec>(
      (AGENT_POKEMON_POOL ?? []).map((spec) => [spec.id, spec]),
    );
  }
  return cachedAgentPoolById;
}

/** Resolves a deterministic pixel Pokémon spec for an Agent (honoring explicit `avatarPokemonId` first). */
export function resolveAgentPokemonSpec(agent: {
  id: string;
  nodeId: string;
  name: string;
  role?: string;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
}): PokemonAvatarSpec {
  if (typeof agent.avatarPokemonId === 'number' && Number.isInteger(agent.avatarPokemonId) && agent.avatarPokemonId > 0) {
    const matched = getAgentPoolById().get(agent.avatarPokemonId);
    if (matched) return matched;
    return {
      id: agent.avatarPokemonId,
      name: getPokemonChineseName(agent.avatarPokemonId) || `#${String(agent.avatarPokemonId).padStart(4, '0')}`,
      englishName: getPokemonEnglishName(agent.avatarPokemonId),
      src: `/avatars/pokemon/${agent.avatarPokemonId}.png`,
      bgClass: 'bg-sky-400/15 dark:bg-sky-400/20',
      ringClass: 'ring-sky-400/40',
      fallbackTextClass: 'text-sky-700 dark:text-sky-300',
    };
  }
  if (agent.id === '_friday') {
    return FRIDAY_POKEMON;
  }
  return getPokemonAvatarForTask(agent.id, agent.nodeId, agent.name, agent.sessionId);
}

/** Resolves complete progression stats for UI badges, EXP bars, and evolution prompts. */
export function resolveAgentProgression(
  agent: Pick<
    AgentRecord,
    | 'avatarPokemonId'
    | 'expTokens'
    | 'exp'
    | 'level'
    | 'currentLevelExp'
    | 'nextLevelExp'
    | 'levelProgressPct'
    | 'isMaxLevel'
    | 'everstone'
    | 'availableEvolutions'
  >,
): ResolvedAgentProgression {
  const fallback = calcAgentProgression(
    agent.expTokens ?? 0,
    agent.avatarPokemonId,
    Boolean(agent.everstone),
  );
  const everstone = typeof agent.everstone === 'boolean' ? agent.everstone : fallback.everstone;
  const level = typeof agent.level === 'number' && Number.isFinite(agent.level)
    ? Math.max(1, Math.min(100, Math.floor(agent.level)))
    : fallback.level;
  const isMaxLevel = typeof agent.isMaxLevel === 'boolean' ? agent.isMaxLevel : level >= 100;
  const levelProgressPct = typeof agent.levelProgressPct === 'number' && Number.isFinite(agent.levelProgressPct)
    ? Math.max(0, Math.min(100, Math.round(agent.levelProgressPct)))
    : fallback.progressPct;
  const availableEvolutions = everstone
    ? []
    : Array.isArray(agent.availableEvolutions)
      ? agent.availableEvolutions
      : fallback.availableEvolutions;

  return {
    expTokens: typeof agent.expTokens === 'number' && Number.isFinite(agent.expTokens)
      ? Math.max(0, Math.floor(agent.expTokens))
      : fallback.expTokens,
    exp: typeof agent.exp === 'number' && Number.isFinite(agent.exp)
      ? Math.max(0, Math.floor(agent.exp))
      : fallback.exp,
    level,
    currentLevelExp: typeof agent.currentLevelExp === 'number' && Number.isFinite(agent.currentLevelExp)
      ? Math.max(0, Math.floor(agent.currentLevelExp))
      : fallback.currentLevelExp,
    nextLevelExp: typeof agent.nextLevelExp === 'number' && Number.isFinite(agent.nextLevelExp)
      ? Math.max(0, Math.floor(agent.nextLevelExp))
      : fallback.nextLevelExp,
    levelProgressPct,
    isMaxLevel,
    everstone,
    availableEvolutions,
  };
}

/** Formats non-cached token counts compactly for progression readouts (e.g. `11.5M`, `420k`, `9,500`). */
export function formatCompactTokens(tokens: number): string {
  const safe = Number.isFinite(tokens) && tokens > 0 ? Math.floor(tokens) : 0;
  if (safe >= 1_000_000_000) return `${(safe / 1_000_000_000).toFixed(2)}B`;
  if (safe >= 1_000_000) return `${(safe / 1_000_000).toFixed(2)}M`;
  if (safe >= 10_000) return `${(safe / 1_000).toFixed(1)}k`;
  return safe.toLocaleString('en-US');
}

/** Returns a concise Chinese label for an evolution trigger type. */
export function getEvolutionTriggerLabel(trigger: PokemonEvolutionTrigger): string {
  switch (trigger) {
    case 'item':
      return '进化石';
    case 'happiness':
      return '亲密度';
    case 'trade':
      return '通信进化';
    case 'other':
      return '特殊进化';
    default:
      return '等级进化';
  }
}

/** Computes live presence badge status (`busy` / `idle` / `offline`) for an Agent with 0ms local busy overlay. */
export function resolveAgentLiveStatus(
  agent: Pick<AgentRecord, 'sessionId' | 'alive' | 'busy' | 'ptyState'>,
  busySessionIds?: ReadonlySet<string> | null,
): ParticipantLiveStatus {
  if (agent.sessionId && busySessionIds?.has(agent.sessionId)) {
    return 'busy';
  }
  if (agent.busy || agent.ptyState === 'running') {
    return 'busy';
  }
  if (agent.alive || agent.ptyState === 'idle') {
    return 'idle';
  }
  return 'offline';
}

/** Canonical map key for indexing project members by `(projectNodeId, projectId)`. */
export function getProjectMemberKey(projectId: string, projectNodeId?: string | null): string {
  return `${normalizePeerId(projectNodeId)}:${projectId}`;
}

/** Joins a relative filename onto a POSIX or Windows agent workspace directory cleanly. */
export function joinAgentPath(baseDir: string, filename: string): string {
  const trimmed = baseDir.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return filename;
  const separator = trimmed.includes('\\') && !trimmed.includes('/') ? '\\' : '/';
  return `${trimmed}${separator}${filename}`;
}

/** Normalizes any backend provider string to a supported frontend `LLMProvider`. */
export function toAgentProvider(provider?: string | null): LLMProvider {
  return toSupportedProvider(provider);
}
