import {
  AGENTS_MCP_SERVER_NAME,
  assertCoordinatorCaller,
  createAgentsMcpRouter,
  createAgentsMcpServer,
  type AgentsMcpDependencies,
  type AgentsMcpTasksService,
} from '@/modules/agents/agents.mcp.js';
import { createAgentsRouter } from '@/modules/agents/agents.routes.js';
import {
  assembleAgentAgentsMdFromTemplates,
  bootstrapNewAgentSession,
  buildAgentAgentsMdTemplate,
  buildAgentMemoryTemplate,
  buildNewAgentOnboardingPrompt,
  createAgentExpEventWatcher,
  createAgentsService,
  resolveDeterministicBaseFormPokemonId,
  resolveDeterministicPokemonId,
  type AgentExpEventWatcher,
  type AgentExpEventWatcherOptions,
  type AgentNodeQueryStatus,
  type AgentProgressionUpdatedPayload,
  type AgentSessionHistoryItem,
  type AgentsService,
  type AgentsServiceOptions,
  type AgentWorkspaceFileItem,
  type BootstrapNewAgentSessionOptions,
  type BootstrapNewAgentSessionResult,
  type BorrowedAgentAssignedTasks,
  type BorrowedAgentProjectMembership,
  type CreateAgentInput,
  type EvolveAgentInput,
  type EvolveAgentResult,
  type InitialProjectAssignment,
  type ListAgentsPayload,
  type ListAgentsQueryOptions,
  type OnAgentCreatedHandler,
  type OnAgentCreatedMeta,
  type StartupCoordinatorResult,
  type SupportedAgentProviderId,
  type SwitchAgentProviderInput,
  type SwitchAgentProviderResult,
  type SwitchAgentProviderSummary,
  type SyncAgentExpResult,
  type UpdateAgentInput,
} from '@/modules/agents/agents.service.js';
import {
  buildHandoffDigestMarkdown,
  buildSilentHandoffPrompt,
  createAdapterHandoffDigestExtractor,
  extractHandoffDigest,
  HANDOFF_END_MARKER,
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_RETAINED_FILES,
  HANDOFF_START_MARKER,
  hasRawConversationRecords,
  parseProviderTranscriptTurns,
  prependLazyHandoffPrompt,
  readHandoffSource,
  redactHandoffSecrets,
  resolveProviderTranscriptPath,
  stripAgyUserRequestWrapper,
  stripFridayWakeTemplateHeader,
  stripNestedHandoffAndThinking,
  writeHandoffDigestFile,
  type ExtractHandoffDigestInput,
  type HandoffDigestResult,
  type HandoffProviderId,
  type HandoffTurn,
  type PersistHandoffFileResult,
} from '@/modules/agents/services/handoff-extractor.service.js';
import { syncAgentLocalSkills } from '@/modules/agents/services/local-skills.service.js';
import {
  buildManagedRulesMirrorContent,
  isManagedRulesMirrorContent,
  MANAGED_RULES_MIRROR_HEADER,
  refreshManagedRulesMirrors,
  resolveProviderRulesMirrorFilename,
  syncWorkspaceRulesFile,
  type SyncWorkspaceRulesResult,
} from '@/modules/agents/services/rules-sync.service.js';
import {
  buildPokemonPersonaProfile,
  hasPokemonPersonaSection,
  POKEMON_PERSONA_END_MARKER,
  POKEMON_PERSONA_START_MARKER,
  renderPokemonPersonaSection,
  upsertPokemonPersonaInAgentsMd,
  type PokemonEvolutionStage,
  type PokemonLineageRef,
  type PokemonPersonaProfile,
} from '@/modules/agents/pokemon-persona.js';
import type { NodesService } from '@/modules/nodes/index.js';
import type { SyncService } from '@/modules/sync/index.js';
import type { AgentRecord, WorkbenchAgentDbRecord } from '@/shared/types.js';

export {
  AGENTS_MCP_SERVER_NAME,
  assembleAgentAgentsMdFromTemplates,
  assertCoordinatorCaller,
  bootstrapNewAgentSession,
  buildAgentAgentsMdTemplate,
  buildAgentMemoryTemplate,
  buildHandoffDigestMarkdown,
  buildManagedRulesMirrorContent,
  buildNewAgentOnboardingPrompt,
  buildPokemonPersonaProfile,
  buildSilentHandoffPrompt,
  createAdapterHandoffDigestExtractor,
  createAgentExpEventWatcher,
  createAgentsMcpRouter,
  createAgentsMcpServer,
  createAgentsRouter,
  createAgentsService,
  extractHandoffDigest,
  HANDOFF_END_MARKER,
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_RETAINED_FILES,
  HANDOFF_START_MARKER,
  hasPokemonPersonaSection,
  hasRawConversationRecords,
  isManagedRulesMirrorContent,
  MANAGED_RULES_MIRROR_HEADER,
  parseProviderTranscriptTurns,
  POKEMON_PERSONA_END_MARKER,
  POKEMON_PERSONA_START_MARKER,
  prependLazyHandoffPrompt,
  readHandoffSource,
  redactHandoffSecrets,
  refreshManagedRulesMirrors,
  renderPokemonPersonaSection,
  resolveDeterministicBaseFormPokemonId,
  resolveDeterministicPokemonId,
  resolveProviderRulesMirrorFilename,
  resolveProviderTranscriptPath,
  stripAgyUserRequestWrapper,
  stripFridayWakeTemplateHeader,
  stripNestedHandoffAndThinking,
  syncAgentLocalSkills,
  syncWorkspaceRulesFile,
  upsertPokemonPersonaInAgentsMd,
  writeHandoffDigestFile,
};

export type {
  AgentExpEventWatcher,
  AgentExpEventWatcherOptions,
  AgentNodeQueryStatus,
  AgentProgressionUpdatedPayload,
  AgentSessionHistoryItem,
  AgentsMcpDependencies,
  AgentsMcpTasksService,
  AgentsService,
  AgentsServiceOptions,
  AgentWorkspaceFileItem,
  BootstrapNewAgentSessionOptions,
  BootstrapNewAgentSessionResult,
  BorrowedAgentAssignedTasks,
  BorrowedAgentProjectMembership,
  CreateAgentInput,
  EvolveAgentInput,
  EvolveAgentResult,
  ExtractHandoffDigestInput,
  HandoffDigestResult,
  HandoffProviderId,
  HandoffTurn,
  InitialProjectAssignment,
  ListAgentsPayload,
  ListAgentsQueryOptions,
  OnAgentCreatedHandler,
  OnAgentCreatedMeta,
  PersistHandoffFileResult,
  PokemonEvolutionStage,
  PokemonLineageRef,
  PokemonPersonaProfile,
  StartupCoordinatorResult,
  SupportedAgentProviderId,
  SwitchAgentProviderInput,
  SwitchAgentProviderResult,
  SwitchAgentProviderSummary,
  SyncAgentExpResult,
  SyncWorkspaceRulesResult,
  UpdateAgentInput,
};

/**
 * Composition root factory used by `server/index.ts` to mount `/api/agents`
 * and run idempotent legacy-session -> agent backfill on startup.
 */
export function createAgentsModule(options: {
  workbenchRoot: string;
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes'>
    & Partial<Pick<NodesService, 'getSelfId' | 'isPeerOnline' | 'getSelfDisplayName'>>;
  syncService?: SyncService;
}) {
  let onProjectMemberBoundHandler:
    | ((input: { projectId: string; agentId: string; agentName: string }) => void | Promise<void>)
    | null = null;
  let onAgentCreatedHandler: OnAgentCreatedHandler | null = null;
  let onAgentMetaCreatedHandler: ((agent: AgentRecord) => void | Promise<void>) | null = null;
  let onAgentUpdatedHandler:
    | ((agent: AgentRecord, previous: WorkbenchAgentDbRecord) => void | Promise<void>)
    | null = null;
  let onAgentDeletedHandler:
    | ((deleted: WorkbenchAgentDbRecord) => void | Promise<void>)
    | null = null;
  let onTasksMutatedHandler: ((event: { taskId?: string }) => void) | null = null;
  let selfNodeAliasesResolver: (() => ReadonlySet<string> | ReadonlyArray<string> | null | undefined) | null = null;
  let tasksServiceRef: AgentsMcpTasksService | null = null;
  const service = createAgentsService({
    workbenchRoot: options.workbenchRoot,
    nodesService: options.nodesService,
    syncService: options.syncService,
    getSelfNodeAliases: () => selfNodeAliasesResolver?.() ?? null,
    getOnProjectMemberBound: () => onProjectMemberBoundHandler,
    getOnAgentCreated: () => onAgentCreatedHandler,
    getOnAgentMetaCreated: () => onAgentMetaCreatedHandler,
    getOnAgentUpdated: () => onAgentUpdatedHandler,
    getOnAgentDeleted: () => onAgentDeletedHandler,
    getOnTasksMutated: () => onTasksMutatedHandler,
  });
  const router = createAgentsRouter(service);
  const mcpRouter = createAgentsMcpRouter({
    agentsService: service,
    getTasksService: () => tasksServiceRef,
  });

  return {
    service,
    repository: service.repository,
    router,
    mcpRouter,
    setTasksService: (tasksService: AgentsMcpTasksService | null) => {
      tasksServiceRef = tasksService;
    },
    setSelfNodeAliasesResolver: (
      resolver: (() => ReadonlySet<string> | ReadonlyArray<string> | null | undefined) | null,
    ) => {
      selfNodeAliasesResolver = resolver;
    },
    setOnProjectMemberBound: (
      handler: ((input: { projectId: string; agentId: string; agentName: string }) => void | Promise<void>) | null,
    ) => {
      onProjectMemberBoundHandler = handler;
    },
    setOnAgentCreated: (handler: OnAgentCreatedHandler | null) => {
      onAgentCreatedHandler = handler;
    },
    setOnAgentMetaCreated: (handler: ((agent: AgentRecord) => void | Promise<void>) | null) => {
      onAgentMetaCreatedHandler = handler;
    },
    setOnAgentUpdated: (
      handler: ((agent: AgentRecord, previous: WorkbenchAgentDbRecord) => void | Promise<void>) | null,
    ) => {
      onAgentUpdatedHandler = handler;
    },
    setOnAgentDeleted: (
      handler: ((deleted: WorkbenchAgentDbRecord) => void | Promise<void>) | null,
    ) => {
      onAgentDeletedHandler = handler;
    },
    setOnTasksMutated: (handler: ((event: { taskId?: string }) => void) | null) => {
      onTasksMutatedHandler = handler;
    },
    ensureStartupCoordinator: () => service.ensureStartupCoordinator(),
    syncExistingAgentsPokemonPersonas: () => service.syncExistingAgentsPokemonPersonas(),
  };
}
