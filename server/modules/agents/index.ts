import {
  AGENTS_MCP_SERVER_NAME,
  assertCoordinatorCaller,
  createAgentsMcpRouter,
  createAgentsMcpServer,
  type AgentsMcpDependencies,
  type AgentsMcpNodesService,
  type AgentsMcpTasksService,
  type RemoteRoleTemplateSyncItem,
  type RemoteRoleTemplateSyncResult,
} from '@/modules/agents/agents.mcp.js';
import { createAgentsRouter } from '@/modules/agents/agents.routes.js';
import {
  assembleAgentAgentsMdFromTemplates,
  buildAgentAgentsMdTemplate,
  buildAgentMemoryTemplate,
  createAgentExpEventWatcher,
  createAgentsService,
  inferLegacyAgentRole,
  resolveDeterministicBaseFormPokemonId,
  resolveDeterministicPokemonId,
  type AgentExpEventWatcher,
  type AgentExpEventWatcherOptions,
  type AgentNodeQueryStatus,
  type AgentProgressionUpdatedPayload,
  type AgentsService,
  type AgentsServiceOptions,
  type AgentWorkspaceFileItem,
  type BorrowedAgentProjectMembership,
  type CreateAgentInput,
  type CreateRoleTemplateInput,
  type EvolveAgentInput,
  type EvolveAgentResult,
  type InitialProjectAssignment,
  type ListAgentsPayload,
  type ListAgentsQueryOptions,
  type StartupCoordinatorResult,
  type SyncAgentExpResult,
  type UpdateAgentInput,
  type UpdateRoleTemplateInput,
} from '@/modules/agents/agents.service.js';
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
import type { AgentRecord, WorkbenchAgentDbRecord } from '@/shared/types.js';

export {
  AGENTS_MCP_SERVER_NAME,
  assembleAgentAgentsMdFromTemplates,
  assertCoordinatorCaller,
  buildAgentAgentsMdTemplate,
  buildAgentMemoryTemplate,
  buildPokemonPersonaProfile,
  createAgentExpEventWatcher,
  createAgentsMcpRouter,
  createAgentsMcpServer,
  createAgentsRouter,
  createAgentsService,
  hasPokemonPersonaSection,
  inferLegacyAgentRole,
  POKEMON_PERSONA_END_MARKER,
  POKEMON_PERSONA_START_MARKER,
  renderPokemonPersonaSection,
  resolveDeterministicBaseFormPokemonId,
  resolveDeterministicPokemonId,
  upsertPokemonPersonaInAgentsMd,
};

export type {
  AgentExpEventWatcher,
  AgentExpEventWatcherOptions,
  AgentNodeQueryStatus,
  AgentProgressionUpdatedPayload,
  AgentsMcpDependencies,
  AgentsMcpNodesService,
  AgentsMcpTasksService,
  AgentsService,
  AgentsServiceOptions,
  AgentWorkspaceFileItem,
  BorrowedAgentProjectMembership,
  CreateAgentInput,
  CreateRoleTemplateInput,
  EvolveAgentInput,
  EvolveAgentResult,
  InitialProjectAssignment,
  ListAgentsPayload,
  ListAgentsQueryOptions,
  PokemonEvolutionStage,
  PokemonLineageRef,
  PokemonPersonaProfile,
  RemoteRoleTemplateSyncItem,
  RemoteRoleTemplateSyncResult,
  StartupCoordinatorResult,
  SyncAgentExpResult,
  UpdateAgentInput,
  UpdateRoleTemplateInput,
};

/**
 * Composition root factory used by `server/index.ts` to mount `/api/agents`
 * and run idempotent legacy-session -> agent backfill on startup.
 */
export function createAgentsModule(options: {
  workbenchRoot: string;
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes'> & Partial<Pick<NodesService, 'getSelfId'>>;
}) {
  let onProjectMemberBoundHandler:
    | ((input: { projectId: string; agentId: string; agentName: string }) => void | Promise<void>)
    | null = null;
  let onAgentUpdatedHandler:
    | ((agent: AgentRecord, previous: WorkbenchAgentDbRecord) => void | Promise<void>)
    | null = null;
  let onAgentDeletedHandler:
    | ((deleted: WorkbenchAgentDbRecord) => void | Promise<void>)
    | null = null;
  let selfNodeAliasesResolver: (() => ReadonlySet<string> | ReadonlyArray<string> | null | undefined) | null = null;
  let tasksServiceRef: AgentsMcpTasksService | null = null;
  const service = createAgentsService({
    workbenchRoot: options.workbenchRoot,
    nodesService: options.nodesService,
    getSelfNodeAliases: () => selfNodeAliasesResolver?.() ?? null,
    getOnProjectMemberBound: () => onProjectMemberBoundHandler,
    getOnAgentUpdated: () => onAgentUpdatedHandler,
    getOnAgentDeleted: () => onAgentDeletedHandler,
  });
  const router = createAgentsRouter(service);
  const mcpRouter = createAgentsMcpRouter({
    agentsService: service,
    getTasksService: () => tasksServiceRef,
    nodesService: options.nodesService,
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
    ensureStartupCoordinator: () => service.ensureStartupCoordinator(),
    syncExistingAgentsPokemonPersonas: () => service.syncExistingAgentsPokemonPersonas(),
  };
}
