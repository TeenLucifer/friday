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
  createAgentsService,
  inferLegacyAgentRole,
  resolveDeterministicBaseFormPokemonId,
  resolveDeterministicPokemonId,
  type AgentNodeQueryStatus,
  type AgentsService,
  type AgentsServiceOptions,
  type AgentWorkspaceFileItem,
  type CreateAgentInput,
  type CreateRoleTemplateInput,
  type EvolveAgentInput,
  type EvolveAgentResult,
  type InitialProjectAssignment,
  type LegacySessionsBackfillResult,
  type ListAgentsPayload,
  type ListAgentsQueryOptions,
  type UpdateAgentInput,
  type UpdateRoleTemplateInput,
} from '@/modules/agents/agents.service.js';
import type { NodesService } from '@/modules/nodes/index.js';
import type { AgentRecord } from '@/shared/types.js';

export {
  AGENTS_MCP_SERVER_NAME,
  assembleAgentAgentsMdFromTemplates,
  assertCoordinatorCaller,
  buildAgentAgentsMdTemplate,
  buildAgentMemoryTemplate,
  createAgentsMcpRouter,
  createAgentsMcpServer,
  createAgentsRouter,
  createAgentsService,
  inferLegacyAgentRole,
  resolveDeterministicBaseFormPokemonId,
  resolveDeterministicPokemonId,
};

export type {
  AgentNodeQueryStatus,
  AgentsMcpDependencies,
  AgentsMcpNodesService,
  AgentsMcpTasksService,
  AgentsService,
  AgentsServiceOptions,
  AgentWorkspaceFileItem,
  CreateAgentInput,
  CreateRoleTemplateInput,
  EvolveAgentInput,
  EvolveAgentResult,
  InitialProjectAssignment,
  LegacySessionsBackfillResult,
  ListAgentsPayload,
  ListAgentsQueryOptions,
  RemoteRoleTemplateSyncItem,
  RemoteRoleTemplateSyncResult,
  UpdateAgentInput,
  UpdateRoleTemplateInput,
};

/**
 * Composition root factory used by `server/index.ts` to mount `/api/agents`
 * and run idempotent legacy-session -> agent backfill on startup.
 */
export function createAgentsModule(options: {
  workbenchRoot: string;
  nodesService?: Pick<NodesService, 'listStoredRemoteNodes'>;
}) {
  let onProjectMemberBoundHandler:
    | ((input: { projectId: string; agentId: string; agentName: string }) => void | Promise<void>)
    | null = null;
  let onAgentUpdatedHandler:
    | ((agent: AgentRecord) => void | Promise<void>)
    | null = null;
  let tasksServiceRef: AgentsMcpTasksService | null = null;
  const service = createAgentsService({
    workbenchRoot: options.workbenchRoot,
    nodesService: options.nodesService,
    getOnProjectMemberBound: () => onProjectMemberBoundHandler,
    getOnAgentUpdated: () => onAgentUpdatedHandler,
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
    setOnProjectMemberBound: (
      handler: ((input: { projectId: string; agentId: string; agentName: string }) => void | Promise<void>) | null,
    ) => {
      onProjectMemberBoundHandler = handler;
    },
    setOnAgentUpdated: (
      handler: ((agent: AgentRecord) => void | Promise<void>) | null,
    ) => {
      onAgentUpdatedHandler = handler;
    },
    backfillLegacySessions: () => service.backfillLegacySessions(),
  };
}
