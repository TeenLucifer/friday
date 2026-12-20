import { resolveEffectiveAgentModelAndEffort } from '@shared/pokemonMega';
import {
  AGENT_POKEMON_POOL,
  FRIDAY_POKEMON,
  getPokemonAvatarById,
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
  ProviderInstallProbe,
  ProviderServiceTierOption,
  SupportedAgentProvider,
} from '@/shared/types';
import { MANAGED_AGENT_PROVIDER_ORDER } from '@/shared/ui';

export type {
  AgentProgressionFields,
  PokemonEvolutionEdge,
  PokemonEvolutionTrigger,
  ProviderInstallProbe,
  ProviderServiceTierOption,
  SupportedAgentProvider,
};

/** Single selectable model advertised by `GET /api/providers/available` for a CLI engine. */
export type ProviderModelOption = {
  id: string;
  label?: string;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: string[];
  defaultServiceTier?: string | null;
  supportedServiceTiers?: ProviderServiceTierOption[];
};

/** Alias exposing the canonical per-model probe option type. */
export type AgentProviderModelOption = ProviderModelOption;

/** Provider probe entry enriched with optional dynamically discovered models & default model/effort/speed metadata. */
export type AgentProviderProbeWithModels = ProviderInstallProbe & {
  models?: ProviderModelOption[];
  defaultModel?: string | null;
  defaultReasoningEffort?: string | null;
  defaultServiceTier?: string | null;
};

/** Alias exposing the canonical available-provider info contract consumed across Agent UI components. */
export type AvailableProviderInfo = AgentProviderProbeWithModels;

/**
 * Mega / Primal form descriptor accepted by `AgentHeroCard` (aligned 1:1 with `shared/pokemonMega.ts`
 * so wiring full-site Mega transformation after Track A merges requires zero prop reshaping).
 */
export type AgentHeroMegaForm = {
  basePokemonId: number;
  formId: number;
  variant: 'default' | 'x' | 'y';
  kind: 'mega' | 'primal';
  chineseName: string;
  englishName?: string;
  types: readonly string[];
  ability: string;
  /** Optional custom sprite URL; defaults to `/avatars/pokemon/${formId}.png`. */
  src?: string;
};

/** Source that supplied an Agent's resolved effective speed / service tier. */
export type ServiceTierSource =
  | 'agent'
  | 'probe_default'
  | 'model_default'
  | 'standard_fallback'
  | 'unsupported';

/** Resolved effective runtime engine, model, reasoning effort, speed tier, and max-tier flag for display & Mega detection. */
export type ResolvedAgentRuntime = {
  provider: string;
  model: string | null;
  reasoningEffort: string | null;
  isMaxTier: boolean;
  effectiveServiceTier: string | null;
  serviceTierSource: ServiceTierSource;
};

/**
 * Returns the selectable models advertised by a provider probe.
 * When `probe.defaultModel` is present but absent from `probe.models` (e.g. custom CLI config),
 * synthesizes a leading selectable entry so the UI still preselects the real active model.
 */
export function resolveProviderSelectableModels(
  probe: AvailableProviderInfo | null | undefined,
): ProviderModelOption[] {
  const base = probe?.models ?? [];
  const defaultModel = typeof probe?.defaultModel === 'string' ? probe.defaultModel.trim() : '';
  if (!defaultModel || base.some((entry) => entry.id === defaultModel)) {
    return base;
  }
  const defaultEffort =
    typeof probe?.defaultReasoningEffort === 'string' && probe.defaultReasoningEffort.trim()
      ? probe.defaultReasoningEffort.trim()
      : null;
  return [
    {
      id: defaultModel,
      ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
    },
    ...base,
  ];
}

/**
 * Resolves the real preselected model ID for a provider probe:
 * prefers `probe.defaultModel` when non-empty, falling back to the first discovered model, or `''` if none exist.
 */
export function resolveDefaultModelForProvider(
  probe: AvailableProviderInfo | null | undefined,
): string {
  const selectable = resolveProviderSelectableModels(probe);
  if (selectable.length === 0) return '';
  const defaultModel = typeof probe?.defaultModel === 'string' ? probe.defaultModel.trim() : '';
  if (defaultModel && selectable.some((entry) => entry.id === defaultModel)) {
    return defaultModel;
  }
  return selectable[0]?.id ?? '';
}

/**
 * Resolves the real preselected reasoning effort for `(probe, modelId)`:
 * 1. `probe.defaultReasoningEffort` if present in the model's `supportedReasoningEfforts`;
 * 2. `model.defaultReasoningEffort` if present in `supportedReasoningEfforts`;
 * 3. First item in `supportedReasoningEfforts`;
 * 4. `''` when the model does not support independent reasoning tiers.
 */
export function resolveDefaultEffortForModel(
  probe: AvailableProviderInfo | null | undefined,
  modelId: string,
): string {
  const cleanModel = modelId.trim();
  if (!cleanModel) return '';
  const selectable = resolveProviderSelectableModels(probe);
  const matched = selectable.find((entry) => entry.id === cleanModel);
  const supported = matched?.supportedReasoningEfforts ?? [];
  if (supported.length === 0) return '';

  const providerDefault =
    typeof probe?.defaultReasoningEffort === 'string' ? probe.defaultReasoningEffort.trim() : '';
  if (providerDefault && supported.includes(providerDefault)) {
    return providerDefault;
  }

  const modelDefault =
    typeof matched?.defaultReasoningEffort === 'string' ? matched.defaultReasoningEffort.trim() : '';
  if (modelDefault && supported.includes(modelDefault)) {
    return modelDefault;
  }

  return supported[0] ?? '';
}

/** Trims and lowercases a raw service tier ID, returning `null` when empty. */
export function normalizeServiceTier(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  return clean || null;
}

/** Returns true when a service tier represents an accelerated tier (e.g. Codex `priority` / Fast). */
export function isAcceleratedServiceTier(tier: string | null | undefined): boolean {
  const clean = normalizeServiceTier(tier);
  return Boolean(clean && clean !== 'default');
}

/** Formats a service tier ID into a concise UI label (`default` -> `标准`, `priority` -> `Fast`). */
export function formatServiceTierLabel(
  tier: string | null | undefined,
  supportedTiers?: readonly ProviderServiceTierOption[] | null,
): string {
  const clean = normalizeServiceTier(tier);
  if (!clean || clean === 'default') return '标准';
  const matched = supportedTiers?.find((entry) => normalizeServiceTier(entry.id) === clean);
  if (matched?.label?.trim()) return matched.label.trim();
  if (clean === 'priority') return 'Fast';
  return tier?.trim() || clean;
}

/**
 * Resolves the real preselected service tier for `(probe, modelId)`:
 * 1. Returns `''` when the provider is API-locked or the model advertises no `supportedServiceTiers`.
 * 2. Prefers `probe.defaultServiceTier` if valid for the model;
 * 3. Else `model.defaultServiceTier` if valid for the model;
 * 4. Else `'default'` (Standard).
 */
export function resolveDefaultServiceTierForModel(
  probe: AvailableProviderInfo | null | undefined,
  modelId: string,
): string {
  if (!probe || probe.quotaAccountKind === 'api') return '';
  const cleanModel = modelId.trim();
  if (!cleanModel) return '';
  const selectable = resolveProviderSelectableModels(probe);
  const matched = selectable.find((entry) => entry.id === cleanModel);
  const supported = matched?.supportedServiceTiers ?? [];
  if (supported.length === 0) return '';

  const validIds = new Set<string>([
    'default',
    ...supported.map((entry) => normalizeServiceTier(entry.id)).filter((id): id is string => Boolean(id)),
  ]);
  const probeDefault = normalizeServiceTier(probe.defaultServiceTier);
  if (probeDefault && validIds.has(probeDefault)) {
    return probeDefault;
  }
  const modelDefault = normalizeServiceTier(matched?.defaultServiceTier);
  if (modelDefault && validIds.has(modelDefault)) {
    return modelDefault;
  }
  return 'default';
}

/**
 * Resolves an Agent's effective `(provider, model, reasoningEffort, isMaxTier, effectiveServiceTier, serviceTierSource)`
 * via `@shared/pokemonMega`'s `resolveEffectiveAgentModelAndEffort` for 100% server-client parity.
 */
export function resolveEffectiveAgentRuntime(
  agent: {
    provider?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
    serviceTier?: string | null;
  },
  probe?: AvailableProviderInfo | null,
): ResolvedAgentRuntime {
  const provider = (agent.provider ?? 'agy').trim().toLowerCase() || 'agy';
  const resolved = resolveEffectiveAgentModelAndEffort({
    agentModel: agent.model,
    agentReasoningEffort: agent.reasoningEffort,
    providerDefaultModel: probe?.defaultModel ?? null,
    providerDefaultReasoningEffort: probe?.defaultReasoningEffort ?? null,
    models: probe?.models ?? null,
  });

  let effectiveServiceTier: string | null = null;
  let serviceTierSource: ServiceTierSource = 'unsupported';

  if (probe?.quotaAccountKind !== 'api') {
    const agentTier = normalizeServiceTier(agent.serviceTier);
    const probeDefaultTier = normalizeServiceTier(probe?.defaultServiceTier);
    const selectable = resolveProviderSelectableModels(probe);
    const matchedModel = resolved.model
      ? selectable.find((entry) => entry.id === resolved.model) ?? null
      : null;

    if (matchedModel) {
      const supported = matchedModel.supportedServiceTiers ?? [];
      if (supported.length > 0) {
        const validIds = new Set<string>([
          'default',
          ...supported.map((entry) => normalizeServiceTier(entry.id)).filter((id): id is string => Boolean(id)),
        ]);
        const modelDefaultTier = normalizeServiceTier(matchedModel.defaultServiceTier);
        if (agentTier && validIds.has(agentTier)) {
          effectiveServiceTier = agentTier;
          serviceTierSource = 'agent';
        } else if (probeDefaultTier && validIds.has(probeDefaultTier)) {
          effectiveServiceTier = probeDefaultTier;
          serviceTierSource = 'probe_default';
        } else if (modelDefaultTier && validIds.has(modelDefaultTier)) {
          effectiveServiceTier = modelDefaultTier;
          serviceTierSource = 'model_default';
        } else {
          effectiveServiceTier = 'default';
          serviceTierSource = 'standard_fallback';
        }
      }
    } else if (agentTier) {
      effectiveServiceTier = agentTier;
      serviceTierSource = 'agent';
    } else if (probeDefaultTier) {
      effectiveServiceTier = probeDefaultTier;
      serviceTierSource = 'probe_default';
    }
  }

  return {
    provider,
    model: resolved.model,
    reasoningEffort: resolved.reasoningEffort,
    isMaxTier: resolved.isMaxTier,
    effectiveServiceTier,
    serviceTierSource,
  };
}

const REASONING_EFFORT_LABELS: Record<string, string> = {
  off: '关闭 (off)',
  none: '无 (none)',
  minimal: '极简 (minimal)',
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
  xhigh: '极高 (xhigh)',
  max: '最高 (max)',
};

/** Formats a provider reasoning-effort code into a concise bilingual label. */
export function formatReasoningEffortLabel(effort: string): string {
  const trimmed = effort.trim();
  if (!trimmed) return '';
  return REASONING_EFFORT_LABELS[trimmed.toLowerCase()] ?? trimmed;
}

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

/** Common employee template served by the agents API. */
export type AgentTemplateRecord = {
  id: string;
  content: string;
  createdAt?: string;
  updatedAt?: string;
};

/** Payload returned by `GET /api/agents/templates`. */
export type AgentTemplatesResponse = {
  globalTemplate: AgentTemplateRecord;
};

/** Canonical workbench Agent record returned by `GET /api/agents`. */
export type AgentRecord = AgentProgressionFields & {
  id: string;
  nodeId: string;
  nodeName?: string;
  name: string;
  isCoordinator: boolean;
  provider: string;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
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
    isCoordinator: boolean;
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
  provider: LLMProvider;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  avatarPokemonId?: number | null;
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
  provider?: LLMProvider;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
  everstone?: boolean;
  status?: AgentStatus;
};

export type AddProjectMemberInput = {
  agentId: string;
  agentNodeId?: string;
  memberRole?: ProjectMemberRole;
};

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
  isCoordinator?: boolean;
  sessionId?: string | null;
  avatarPokemonId?: number | null;
}): PokemonAvatarSpec {
  if (typeof agent.avatarPokemonId === 'number' && Number.isInteger(agent.avatarPokemonId) && agent.avatarPokemonId > 0) {
    const matched =
      getAgentPoolById().get(agent.avatarPokemonId)
      ?? (agent.avatarPokemonId !== FRIDAY_POKEMON.id || agent.isCoordinator
        ? getPokemonAvatarById(agent.avatarPokemonId)
        : null);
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
  if (agent.isCoordinator) {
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

/** Request body for `POST /api/agents/:id/switch-provider`. */
export type SwitchAgentProviderInput = {
  targetProvider: SupportedAgentProvider;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  generateHandoff?: boolean;
  wakeForHandoff?: boolean;
  forceInterrupt?: boolean;
  resumeHistoryId?: string;
  createNewSession?: boolean;
};

/** Server switch summary returned inside `POST /api/agents/:id/switch-provider`. */
export type SwitchAgentProviderSummary = {
  fromProvider: SupportedAgentProvider;
  toProvider: SupportedAgentProvider;
  archivedSessionId: string | null;
  flushedExpTokens: number;
  handoffGenerated: boolean;
  handoffBytes: number;
  handoffTurnCount: number;
  handoffExtractionWarning?: string | null;
  sourceTranscriptPath?: string | null;
  wakeDispatched: boolean;
  historyId: string;
};

/** Response payload for `POST /api/agents/:id/switch-provider`. */
export type SwitchAgentProviderResult = {
  ok: boolean;
  agent: AgentRecord;
  switchResult?: SwitchAgentProviderSummary;
};

/** Reason code recorded in `agent_session_history`. */
export type AgentSessionHistorySwitchReason = 'engine_switch' | 'manual_reset' | (string & {});

/** Single archived engine/session record returned by `GET /api/agents/:id/session-history`. */
export type AgentSessionHistoryEntry = {
  id: string;
  agentId: string;
  nodeId?: string;
  provider: string;
  sessionId: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  hasHandoff: boolean;
  canResume?: boolean;
  unavailableReason?: string | null;
  preview?: string | null;
  expTokens: number;
  switchReason: AgentSessionHistorySwitchReason;
  startedAt?: string | null;
  endedAt: string;
};

/** Structured error thrown by `switchAgentProvider` preserving HTTP status and backend error code (e.g. `409 AGENT_BUSY_CONFIRM_REQUIRED`). */
export class AgentProviderSwitchError extends Error {
  status?: number;
  code?: string;
  busy?: boolean;

  constructor(message: string, options?: { status?: number; code?: string; busy?: boolean }) {
    super(message);
    this.name = 'AgentProviderSwitchError';
    this.status = options?.status;
    this.code = options?.code;
    this.busy = options?.busy;
  }
}

/** Returns true when an error indicates the target agent is busy and requires explicit force-interrupt confirmation. */
export function isAgentBusyConfirmError(err: unknown): err is AgentProviderSwitchError {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { status?: unknown; code?: unknown; busy?: unknown };
  return (
    candidate.code === 'AGENT_BUSY_CONFIRM_REQUIRED'
    || (candidate.status === 409 && candidate.busy === true)
  );
}

const SUPPORTED_AGENT_PROVIDER_SET = new Set<string>(MANAGED_AGENT_PROVIDER_ORDER);

/** Type guard checking whether a string is one of the 6 managed Agent CLI engine ids. */
export function isSupportedAgentProvider(value: unknown): value is SupportedAgentProvider {
  return typeof value === 'string' && SUPPORTED_AGENT_PROVIDER_SET.has(value.trim().toLowerCase());
}

function normalizeServiceTierOptions(raw: unknown): ProviderServiceTierOption[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const result: ProviderServiceTierOption[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof rec.label === 'string' && rec.label.trim()
      ? rec.label.trim()
      : typeof rec.name === 'string' && rec.name.trim()
        ? rec.name.trim()
        : id;
    const description = typeof rec.description === 'string' && rec.description.trim()
      ? rec.description.trim()
      : undefined;
    result.push({
      id,
      label,
      ...(description ? { description } : {}),
    });
  }
  return result.length > 0 ? result : undefined;
}

function normalizeProviderModels(rawModels: unknown, stripServiceTiers = false): ProviderModelOption[] | undefined {
  if (!Array.isArray(rawModels)) return undefined;
  const models: ProviderModelOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawModels) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === 'string'
      ? rec.id.trim()
      : typeof rec.slug === 'string'
        ? rec.slug.trim()
        : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label = typeof rec.label === 'string' && rec.label.trim()
      ? rec.label.trim()
      : typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : undefined;

    const rawDefaultEffort = rec.defaultReasoningEffort ?? rec.default_reasoning_effort;
    const defaultReasoningEffort = typeof rawDefaultEffort === 'string' && rawDefaultEffort.trim()
      ? rawDefaultEffort.trim()
      : null;

    const rawEfforts = rec.supportedReasoningEfforts ?? rec.supported_reasoning_levels;
    let supportedReasoningEfforts: string[] | undefined;
    if (Array.isArray(rawEfforts)) {
      const effortSet = new Set<string>();
      for (const eff of rawEfforts) {
        const value = typeof eff === 'string'
          ? eff.trim()
          : eff && typeof eff === 'object' && typeof (eff as { effort?: unknown }).effort === 'string'
            ? (eff as { effort: string }).effort.trim()
            : '';
        if (value) effortSet.add(value);
      }
      if (effortSet.size > 0) {
        supportedReasoningEfforts = Array.from(effortSet);
      }
    }

    const rawDefaultServiceTier = rec.defaultServiceTier ?? rec.default_service_tier;
    const defaultServiceTier = stripServiceTiers
      ? null
      : typeof rawDefaultServiceTier === 'string' && rawDefaultServiceTier.trim()
        ? rawDefaultServiceTier.trim().toLowerCase()
        : null;
    const supportedServiceTiers = stripServiceTiers
      ? undefined
      : normalizeServiceTierOptions(
          rec.supportedServiceTiers ?? rec.service_tiers ?? rec.supported_service_tiers,
        );

    models.push({
      id,
      ...(label ? { label } : {}),
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      ...(supportedReasoningEfforts ? { supportedReasoningEfforts } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {}),
      ...(supportedServiceTiers ? { supportedServiceTiers } : {}),
    });
  }
  return models;
}

/** Normalizes a `GET /api/providers/available` response payload (unwrapping `{ success, data }`) into typed `AgentProviderProbeWithModels` entries. */
export function normalizeProviderProbeList(payload: unknown): {
  probes: AgentProviderProbeWithModels[];
  defaultProvider: SupportedAgentProvider | null;
} {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;

  const rawList = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { providers?: unknown }).providers)
      ? ((body as { providers: unknown[] }).providers)
      : [];

  const probes: AgentProviderProbeWithModels[] = [];
  const seen = new Set<SupportedAgentProvider>();

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const rawProvider = typeof rec.provider === 'string' ? rec.provider.trim().toLowerCase() : '';
    if (!isSupportedAgentProvider(rawProvider) || seen.has(rawProvider)) continue;
    seen.add(rawProvider);
    const rawQuotaAccountKind =
      'quotaAccountKind' in rec ? rec.quotaAccountKind : rec.quota_account_kind;
    const quotaAccountKind =
      typeof rawQuotaAccountKind === 'string' && (rawQuotaAccountKind.trim().toLowerCase() === 'official' || rawQuotaAccountKind.trim().toLowerCase() === 'api')
        ? (rawQuotaAccountKind.trim().toLowerCase() as 'official' | 'api')
        : rawQuotaAccountKind === null
          ? null
          : undefined;
    const rawQuotaLockedModel =
      'quotaLockedModel' in rec ? rec.quotaLockedModel : rec.quota_locked_model;
    const quotaLockedModel =
      typeof rawQuotaLockedModel === 'string' && rawQuotaLockedModel.trim()
        ? rawQuotaLockedModel.trim()
        : rawQuotaLockedModel === null
          ? null
          : undefined;
    const isApiQuota = quotaAccountKind === 'api';
    const models = normalizeProviderModels(rec.models, isApiQuota);
    const rawDefaultModel =
      'defaultModel' in rec ? rec.defaultModel : rec.default_model;
    const defaultModel =
      typeof rawDefaultModel === 'string' && rawDefaultModel.trim()
        ? rawDefaultModel.trim()
        : rawDefaultModel === null
          ? null
          : undefined;
    const rawDefaultEffort =
      'defaultReasoningEffort' in rec
        ? rec.defaultReasoningEffort
        : rec.default_reasoning_effort;
    const defaultReasoningEffort =
      typeof rawDefaultEffort === 'string' && rawDefaultEffort.trim()
        ? rawDefaultEffort.trim()
        : rawDefaultEffort === null
          ? null
          : undefined;
    const rawDefaultServiceTier =
      'defaultServiceTier' in rec
        ? rec.defaultServiceTier
        : rec.default_service_tier;
    const defaultServiceTier = isApiQuota
      ? null
      : typeof rawDefaultServiceTier === 'string' && rawDefaultServiceTier.trim()
        ? rawDefaultServiceTier.trim().toLowerCase()
        : rawDefaultServiceTier === null
          ? null
          : undefined;
    probes.push({
      provider: rawProvider,
      installed: Boolean(rec.installed),
      binaryPath: typeof rec.binaryPath === 'string' && rec.binaryPath.trim() ? rec.binaryPath.trim() : null,
      version: typeof rec.version === 'string' && rec.version.trim() ? rec.version.trim() : null,
      supportsManagedAgent: rec.supportsManagedAgent === undefined ? true : Boolean(rec.supportsManagedAgent),
      diagnostics: typeof rec.diagnostics === 'string' && rec.diagnostics.trim() ? rec.diagnostics.trim() : undefined,
      ...(models !== undefined ? { models } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(defaultServiceTier !== undefined ? { defaultServiceTier } : {}),
      ...(quotaAccountKind !== undefined ? { quotaAccountKind } : {}),
      ...(quotaLockedModel !== undefined ? { quotaLockedModel } : {}),
    });
  }

  let defaultProvider: SupportedAgentProvider | null = null;
  if (body && typeof body === 'object') {
    const rawDefault = (body as { defaultProvider?: unknown }).defaultProvider;
    if (typeof rawDefault === 'string') {
      const normalized = rawDefault.trim().toLowerCase();
      if (isSupportedAgentProvider(normalized)) {
        defaultProvider = normalized;
      }
    }
  }

  if (!defaultProvider) {
    const firstUsable = probes.find((p) => p.installed && p.supportsManagedAgent);
    defaultProvider = firstUsable?.provider ?? null;
  }

  return { probes, defaultProvider };
}

/** Normalizes a `GET /api/agents/:id/session-history` response into camelCase entries without exposing raw filesystem paths. */
export function normalizeSessionHistoryList(payload: unknown): AgentSessionHistoryEntry[] {
  const body =
    payload && typeof payload === 'object' && 'data' in payload && (payload as { data?: unknown }).data != null
      ? (payload as { data: unknown }).data
      : payload;

  const rawList = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { history?: unknown }).history)
      ? ((body as { history: unknown[] }).history)
      : [];

  const entries: AgentSessionHistoryEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === 'string' ? rec.id.trim() : '';
    if (!id) continue;
    const provider = typeof rec.provider === 'string' && rec.provider.trim()
      ? rec.provider.trim().toLowerCase()
      : 'agy';
    const expTokens = typeof rec.expTokens === 'number' && Number.isFinite(rec.expTokens)
      ? Math.max(0, rec.expTokens)
      : 0;
    const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim()
      ? rec.sessionId.trim()
      : null;
    const switchReason: AgentSessionHistorySwitchReason =
      typeof rec.switchReason === 'string' && rec.switchReason.trim()
        ? rec.switchReason.trim()
        : 'engine_switch';
    const hasHandoff = Boolean(
      rec.hasHandoff
      || (typeof rec.handoffFilename === 'string' && rec.handoffFilename.trim()),
    );
    const canResume = typeof rec.canResume === 'boolean' ? rec.canResume : undefined;
    const rawUnavailableReason = rec.unavailableReason ?? rec.unavailable_reason;
    const unavailableReason =
      typeof rawUnavailableReason === 'string' && rawUnavailableReason.trim()
        ? rawUnavailableReason.trim()
        : rawUnavailableReason === null
          ? null
          : undefined;
    const preview =
      typeof rec.preview === 'string' && rec.preview.trim()
        ? rec.preview.trim()
        : rec.preview === null
          ? null
          : undefined;
    const rawModel = rec.model;
    const model =
      typeof rawModel === 'string'
        ? (rawModel.trim() || null)
        : rawModel === null
          ? null
          : undefined;
    const rawReasoningEffort =
      rec.reasoningEffort !== undefined ? rec.reasoningEffort : rec.reasoning_effort;
    const reasoningEffort =
      typeof rawReasoningEffort === 'string'
        ? (rawReasoningEffort.trim() || null)
        : rawReasoningEffort === null
          ? null
          : undefined;
    const rawServiceTier =
      rec.serviceTier !== undefined ? rec.serviceTier : rec.service_tier;
    const serviceTier =
      typeof rawServiceTier === 'string'
        ? (rawServiceTier.trim().toLowerCase() || null)
        : rawServiceTier === null
          ? null
          : undefined;
    entries.push({
      id,
      agentId: typeof rec.agentId === 'string' ? rec.agentId : '',
      nodeId: typeof rec.nodeId === 'string' ? rec.nodeId : undefined,
      provider,
      sessionId,
      ...(model !== undefined ? { model } : {}),
      ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      hasHandoff,
      ...(canResume !== undefined ? { canResume } : {}),
      ...(unavailableReason !== undefined ? { unavailableReason } : {}),
      ...(preview !== undefined ? { preview } : {}),
      expTokens,
      switchReason,
      startedAt: typeof rec.startedAt === 'string' ? rec.startedAt : null,
      endedAt: typeof rec.endedAt === 'string' ? rec.endedAt : '',
    });
  }
  return entries;
}

/** Normalizes any backend provider string to a supported frontend `LLMProvider`. */
export function toAgentProvider(provider?: string | null): LLMProvider {
  return toSupportedProvider(provider);
}
