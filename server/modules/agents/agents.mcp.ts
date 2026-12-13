import express from 'express';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import type { AgentsService } from '@/modules/agents/agents.service.js';
import {
  authenticateMcpRequest,
  redactMcpActorTokens,
  type AuthenticatedRequest,
  type McpActorIdentity,
} from '@/modules/auth/index.js';
import { SUPPORTED_AGENT_PROVIDERS } from '@/modules/providers/index.js';
import type { TasksService } from '@/modules/tasks/index.js';
import type { WorkbenchAgentDbRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export const AGENTS_MCP_SERVER_NAME = 'friday-agents';
const AGENTS_MCP_SERVER_VERSION = '2.0.0';
const COORDINATOR_LABEL = '总控';

const AGENT_PROVIDER_SCHEMA = z.enum([...SUPPORTED_AGENT_PROVIDERS, 'cursor'] as const);
const AGENT_STATUS_SCHEMA = z.enum(['active', 'archived']);
const POKEDEX_ID_SCHEMA = z.number().int().min(1).max(1025);

const AGENTS_MCP_INSTRUCTIONS = [
  'FRIDAY 2.0 Workbench Agents MCP (`friday-agents`) manages persistent Agents (person = session), and Project <-> Agent memberships.',
  '- Use `list_agents` to browse persistent Agents (`scope`: `"local"` | `"all"`, optional `status`, `query`, `includeArchived`).',
  '- Use `get_agent` to read a single Agent\'s complete profile including `projects`, `archivedProjects`, `assignedTasks`, `workspaceDir`, and live alive/busy status.',
  '- Use `create_agent` (coordinator-only) to create a persistent Agent deterministically from the shared employee template (auto-generating `workbench/agents/<id>/AGENTS.md` and `memory.md`). Requires `callerSessionId` belonging to an active `总控` agent (non-coordinator calls are rejected with `FORBIDDEN_COORDINATOR_ONLY`).',
  '- Use `update_agent` to update an Agent\'s `name`, `status` (`active` | `archived`), `avatarPokemonId`, `provider`, `sessionId`, or `launchCwd`.',
  '- Use `bind_project_member` / `unbind_project_member` to add or remove an Agent from a project (automatically syncing the corresponding project group chat membership).',
  '- Permission redline: Agent deletion is intentionally NOT exposed via MCP and remains restricted to manual human operation in the web UI.',
].join('\n');

export type AgentsMcpTasksService = Pick<TasksService, 'bindTaskMember' | 'unbindTaskMember'> & {
  readTask?: TasksService['readTask'];
};
export type AgentsMcpDependencies = {
  agentsService: AgentsService;
  tasksService?: AgentsMcpTasksService;
  getTasksService?: () => AgentsMcpTasksService | null | undefined;
};

function mcpError(code: string, error: string, extra?: Record<string, unknown>) {
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          ok: false,
          code,
          error,
          ...(extra ?? {}),
        }),
      },
    ],
  };
}

function formatCaughtError(error: unknown, fallbackCode: string) {
  if (error instanceof AppError) {
    return mcpError(error.code || fallbackCode, redactMcpActorTokens(error.message));
  }
  const message = error instanceof Error ? error.message : String(error);
  return mcpError(fallbackCode, redactMcpActorTokens(message));
}

/**
 * Verifies that `callerSessionId` belongs to an active (non-archived) local coordinator
 * in `workbench_agents` (case-insensitive match on `session_id`). Throws `FORBIDDEN_COORDINATOR_ONLY` otherwise.
 */
export function assertCoordinatorCaller(
  agentsService: AgentsService,
  callerSessionId: string | null | undefined,
  callerActor?: McpActorIdentity | null,
): WorkbenchAgentDbRecord {
  const cleanSessionId = typeof callerSessionId === 'string' ? callerSessionId.trim() : '';
  const localAgents = agentsService.repository.listAgents({ includeArchived: true });

  if (callerActor) {
    const actorRecord = localAgents.find(
      (agent) =>
        agent.id === callerActor.agentId
        && agent.nodeId?.trim() === agentsService.nodeId,
    );
    if (cleanSessionId) {
      const normalizedSessionId = cleanSessionId.toLowerCase();
      const sessionOwner = localAgents.find(
        (agent) =>
          agent.nodeId?.trim() === agentsService.nodeId
          && typeof agent.sessionId === 'string'
          && agent.sessionId.trim().toLowerCase() === normalizedSessionId,
      );
      if (sessionOwner && sessionOwner.id !== callerActor.agentId) {
        throw new AppError(
          `Actor identity mismatch: token binds "${callerActor.agentId}", cannot spoof callerSessionId belonging to "${sessionOwner.id}".`,
          { code: 'ACTOR_IDENTITY_MISMATCH', statusCode: 403 },
        );
      }
    }
    if (
      !actorRecord
      || actorRecord.status !== 'active'
      || !actorRecord.isCoordinator
    ) {
      throw new AppError(
        `Coordinator permission required: actor "${callerActor.agentId}" is not an active "${COORDINATOR_LABEL}" agent.`,
        { code: 'FORBIDDEN_COORDINATOR_ONLY', statusCode: 403 },
      );
    }
    return actorRecord;
  }

  if (!cleanSessionId) {
    throw new AppError(
      'Coordinator permission required: `callerSessionId` is required and must belong to an active `总控` (星期五) session.',
      { code: 'FORBIDDEN_COORDINATOR_ONLY', statusCode: 403 },
    );
  }

  const normalizedSessionId = cleanSessionId.toLowerCase();
  const matched = localAgents.find((agent) => {
    if (agent.status !== 'active') return false;
    const isLocalNode = agent.nodeId?.trim() === agentsService.nodeId;
    if (!isLocalNode) return false;
    return (
      agent.isCoordinator
      && typeof agent.sessionId === 'string'
      && agent.sessionId.trim().toLowerCase() === normalizedSessionId
    );
  });

  if (!matched) {
    throw new AppError(
      `Coordinator permission required: session "${cleanSessionId}" is not an active "${COORDINATOR_LABEL}" agent.`,
      { code: 'FORBIDDEN_COORDINATOR_ONLY', statusCode: 403 },
    );
  }

  return matched;
}

/** Creates the stateless employee and project membership MCP server. */
export function createAgentsMcpServer(
  deps: AgentsMcpDependencies,
  callerActor?: McpActorIdentity | null,
): McpServer {
  const { agentsService } = deps;
  const resolveTasksService = (): AgentsMcpTasksService | null =>
    deps.tasksService ?? deps.getTasksService?.() ?? null;

  const mcpServer = new McpServer(
    {
      name: AGENTS_MCP_SERVER_NAME,
      version: AGENTS_MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: AGENTS_MCP_INSTRUCTIONS,
    },
  );

  mcpServer.registerTool(
    'list_agents',
    {
      title: 'List Workbench Agents',
      description:
        'List persistent FRIDAY 2.0 Agents (person = session) with Pokémon avatars, personal workspaces, bound projects, assigned tasks, and live alive/busy status.',
      inputSchema: {
        scope: z
          .enum(['local', 'all'])
          .optional()
          .describe('Query scope: `"local"` (default) or `"all"` (includes paired remote nodes).'),
        status: AGENT_STATUS_SCHEMA
          .optional()
          .describe('Optional status filter (`"active"` or `"archived"`).'),
        query: z
          .string()
          .optional()
          .describe('Case-insensitive substring search across agent id and name.'),
        includeArchived: z
          .boolean()
          .optional()
          .describe('Include archived agents when `status` is not specified (default false).'),
      },
    },
    async (args) => {
      try {
        const includeArchived = args.status === 'archived'
          ? true
          : (args.includeArchived ?? false);
        const payload = await agentsService.listAgents({
          scope: args.scope ?? 'local',
          query: args.query,
          includeArchived,
        });
        const filteredAgents = args.status
          ? payload.agents.filter((agent) => agent.status === args.status)
          : payload.agents;

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                total: filteredAgents.length,
                agents: filteredAgents,
                nodes: payload.nodes,
                queriedAt: payload.queriedAt,
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'LIST_AGENTS_FAILED');
      }
    },
  );

  mcpServer.registerTool(
    'get_agent',
    {
      title: 'Get Agent Profile',
      description:
        'Fetch the full profile of a single persistent Agent including active `projects`, `archivedProjects`, `assignedTasks`, `workspaceDir`, `avatarPokemonId`, and live alive/busy state.',
      inputSchema: {
        agentId: z.string().min(1).describe('Target Agent ID (e.g. "agent-be").'),
      },
    },
    async (args) => {
      try {
        const agent = await agentsService.getAgent(args.agentId);
        if (!agent) {
          return mcpError('AGENT_NOT_FOUND', `Agent "${args.agentId}" not found`);
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                agent,
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'GET_AGENT_FAILED');
      }
    },
  );

  mcpServer.registerTool(
    'create_agent',
    {
      title: 'Create Persistent Agent (Coordinator Only)',
      description:
        'Coordinator-only (`总控` / 星期五): deterministically create a persistent Agent from the shared employee template, automatically generating `workbench/agents/<id>/AGENTS.md` and `memory.md`. Requires `callerSessionId` belonging to an active `总控` agent; non-coordinator calls are rejected with `FORBIDDEN_COORDINATOR_ONLY`.',
      inputSchema: {
        callerSessionId: z
          .string()
          .describe('Required: caller\'s own session ID (must match an active `总控` coordinator agent in local `workbench_agents`).'),
        name: z.string().min(1).describe('Human-readable display name of the Agent (e.g. "后端小蓝").'),
        id: z
          .string()
          .optional()
          .describe('Optional explicit Agent slug ID (auto-generated from name when omitted).'),
        provider: AGENT_PROVIDER_SCHEMA
          .optional()
          .describe('CLI provider for this Agent (default `"agy"`).'),
        model: z
          .string()
          .nullable()
          .optional()
          .describe('Optional model ID override for this provider (null/omitted follows CLI default).'),
        reasoningEffort: z
          .string()
          .nullable()
          .optional()
          .describe('Optional reasoning effort level supported by the selected provider/model (null/omitted follows default).'),
        sessionId: z
          .string()
          .optional()
          .describe('Optional existing provider session ID to bind immediately.'),
        avatarPokemonId: POKEDEX_ID_SCHEMA
          .optional()
          .describe('Optional Pokédex avatar ID (1-1025; deterministic default when omitted).'),
        launchCwd: z
          .string()
          .optional()
          .describe('Optional launch working directory (defaults to personal `workbench/agents/<id>/`).'),
        extraInstructions: z
          .string()
          .optional()
          .describe('Optional extra persona instructions appended under the shared employee template in `AGENTS.md`.'),
        initialProjects: z
          .array(
            z.union([
              z.string().min(1),
              z.object({
                projectId: z.string().min(1),
                memberRole: z.string().optional(),
              }),
            ]),
          )
          .optional()
          .describe('Optional initial project IDs (or `{ projectId, memberRole }`) to bind immediately.'),
      },
    },
    async (args) => {
      try {
        assertCoordinatorCaller(agentsService, args.callerSessionId, callerActor);
        const agent = await agentsService.createAgent({
          id: args.id,
          name: args.name,
          provider: args.provider,
          model: args.model,
          reasoningEffort: args.reasoningEffort,
          sessionId: args.sessionId,
          avatarPokemonId: args.avatarPokemonId,
          launchCwd: args.launchCwd,
          extraInstructions: args.extraInstructions,
          initialProjects: args.initialProjects,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                agent,
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'CREATE_AGENT_FAILED');
      }
    },
  );

  const isVerifiedActiveCoordinator = (): boolean => {
    if (!callerActor) return false;
    try {
      assertCoordinatorCaller(agentsService, undefined, callerActor);
      return true;
    } catch {
      return false;
    }
  };

  const assertProjectAdminCaller = async (
    tasksService: AgentsMcpTasksService,
    taskId: string,
  ): Promise<void> => {
    if (!callerActor) {
      throw new AppError('Missing FRIDAY_ACTOR_TOKEN identity.', {
        code: 'MISSING_ACTOR_IDENTITY',
        statusCode: 401,
      });
    }
    if (isVerifiedActiveCoordinator()) {
      return;
    }
    const task = tasksService.readTask ? await tasksService.readTask(taskId) : null;
    const rootProject = task?.parentId && tasksService.readTask ? await tasksService.readTask(task.parentId) : task;
    const candidateMembers = [...(task?.members ?? []), ...(rootProject?.members ?? [])];
    const isProjectPm = candidateMembers.some(
      (member) =>
        member.agentId === callerActor.agentId
        && (!member.agentNodeId || member.agentNodeId === callerActor.peerId || member.agentNodeId === 'local')
        && (member.memberRole ?? '').trim().toLowerCase() === 'pm',
    );
    if (!isProjectPm) {
      throw new AppError(
        `Permission denied: actor "${callerActor.agentId}" must be an active coordinator (总控) or project PM to manage members of "${taskId}".`,
        {
          code: 'FORBIDDEN_PROJECT_ADMIN_ONLY',
          statusCode: 403,
        },
      );
    }
  };

  mcpServer.registerTool(
    'update_agent',
    {
      title: 'Update Persistent Agent',
      description:
        'Update a persistent Agent\'s profile. Coordinators (总控) may update any agent/field; ordinary agents may only update their own non-privileged fields (`name`, `everstone`).',
      inputSchema: {
        agentId: z.string().min(1).describe('Target Agent ID.'),
        name: z.string().optional().describe('Updated Agent display name.'),
        status: AGENT_STATUS_SCHEMA
          .optional()
          .describe('Updated lifecycle status (`"active"` | `"archived"`; coordinator-only).'),
        avatarPokemonId: POKEDEX_ID_SCHEMA
          .optional()
          .describe('Updated Pokédex avatar ID (1-1025). Locked once assigned (coordinator-only).'),
        everstone: z
          .boolean()
          .optional()
          .describe('Whether to equip/remove Everstone to lock the current Pokémon form.'),
        provider: AGENT_PROVIDER_SCHEMA
          .optional()
          .describe('Updated CLI provider (coordinator-only).'),
        sessionId: z
          .string()
          .nullable()
          .optional()
          .describe('Updated bound session ID (pass null to unbind; coordinator-only).'),
        launchCwd: z
          .string()
          .optional()
          .describe('Updated launch working directory (coordinator-only).'),
      },
    },
    async (args) => {
      try {
        if (!callerActor) {
          throw new AppError('Missing FRIDAY_ACTOR_TOKEN identity.', {
            code: 'MISSING_ACTOR_IDENTITY',
            statusCode: 401,
          });
        }
        const isCoord = isVerifiedActiveCoordinator();
        if (!isCoord) {
          const isSelf = args.agentId.trim() === callerActor.agentId;
          const touchesPrivilegedField =
            args.status !== undefined
            || args.avatarPokemonId !== undefined
            || args.provider !== undefined
            || args.sessionId !== undefined
            || args.launchCwd !== undefined;
          if (!isSelf || touchesPrivilegedField) {
            throw new AppError(
              !isSelf
                ? `Permission denied: actor "${callerActor.agentId}" cannot modify another agent "${args.agentId}".`
                : `Permission denied: actor "${callerActor.agentId}" cannot modify privileged agent fields (status/avatarPokemonId/provider/sessionId/launchCwd).`,
              {
                code: 'FORBIDDEN_COORDINATOR_ONLY',
                statusCode: 403,
              },
            );
          }
        }

        const agent = await agentsService.updateAgent(args.agentId, {
          name: args.name,
          status: args.status,
          avatarPokemonId: args.avatarPokemonId,
          everstone: args.everstone,
          provider: args.provider,
          sessionId: args.sessionId,
          launchCwd: args.launchCwd,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                agent,
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'UPDATE_AGENT_FAILED');
      }
    },
  );

  mcpServer.registerTool(
    'bind_project_member',
    {
      title: 'Bind Agent to Project',
      description:
        'Attach an existing persistent Agent to a project (`workbench_project_members`) with a member role (`pm`, `member`, `dev`, `qa`, `ops`) and automatically sync the project group chat. Restricted to coordinator (总控) or the project PM.',
      inputSchema: {
        taskId: z.string().min(1).describe('Target project/task ID.'),
        agentId: z.string().min(1).describe('Agent ID from `list_agents`.'),
        agentNodeId: z.string().optional().describe('Optional owning peerId of the Agent (defaults to this node\'s canonical peerId).'),
        memberRole: z
          .string()
          .optional()
          .describe('Member role inside the project (default `"member"`; e.g. `"pm"`, `"dev"`, `"qa"`, `"ops"`).'),
      },
    },
    async (args) => {
      const tasksService = resolveTasksService();
      if (!tasksService) {
        return mcpError('TASKS_SERVICE_UNAVAILABLE', 'Tasks service is not wired for project member binding.');
      }
      try {
        await assertProjectAdminCaller(tasksService, args.taskId);
        const result = await tasksService.bindTaskMember(args.taskId, {
          agentId: args.agentId,
          agentNodeId: args.agentNodeId,
          memberRole: args.memberRole,
        });

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                member: result.member,
                task: result.task,
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'BIND_PROJECT_MEMBER_FAILED');
      }
    },
  );

  mcpServer.registerTool(
    'unbind_project_member',
    {
      title: 'Unbind Agent from Project',
      description:
        'Remove an Agent from a project (`workbench_project_members` soft-unbind) and automatically sync removal from the project group chat. Restricted to coordinator (总控) or the project PM.',
      inputSchema: {
        taskId: z.string().min(1).describe('Target project/task ID.'),
        agentId: z.string().min(1).describe('Agent ID to remove from the project.'),
        agentNodeId: z
          .string()
          .optional()
          .describe('Optional owning peerId of the agent (defaults to this node\'s canonical peerId) to disambiguate same-ID agents across machines.'),
      },
    },
    async (args) => {
      const tasksService = resolveTasksService();
      if (!tasksService) {
        return mcpError('TASKS_SERVICE_UNAVAILABLE', 'Tasks service is not wired for project member unbinding.');
      }
      try {
        await assertProjectAdminCaller(tasksService, args.taskId);
        const result = await tasksService.unbindTaskMember(args.taskId, args.agentId, args.agentNodeId);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                removed: result.removed,
                agentId: result.agentId,
                ...(result.agentNodeId ? { agentNodeId: result.agentNodeId } : {}),
                task: result.task,
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'UNBIND_PROJECT_MEMBER_FAILED');
      }
    },
  );

  return mcpServer;
}

/**
 * Builds the Express router mounted at `/mcp/agents` exposing Streamable HTTP MCP transport.
 * Consumed by `server/modules/agents/index.ts`.
 */
export function createAgentsMcpRouter(deps: AgentsMcpDependencies): express.Router {
  const router = express.Router();

  router.use((req: Request, _res: Response, next) => {
    (req as AuthenticatedRequest).isMcpEndpoint = true;
    next();
  });
  router.use(authenticateMcpRequest);
  router.use((req: Request, res: Response, next) => {
    const actor = (req as AuthenticatedRequest).mcpActor;
    if (!actor) {
      res.status(401).json({
        ok: false,
        code: 'MISSING_ACTOR_IDENTITY',
        error: 'Missing FRIDAY_ACTOR_TOKEN header. Unauthenticated MCP calls are not permitted.',
      });
      return;
    }
    next();
  });
  router.use(express.json({ limit: '2mb' }));

  router.post('/', async (req: Request, res: Response) => {
    const actor = (req as AuthenticatedRequest).mcpActor ?? null;
    const mcpServer = createAgentsMcpServer(deps, actor);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[ERROR] Agents MCP request failed:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: 'Internal MCP server error',
          },
          id: null,
        });
      }
    }
  });

  router.get('/', (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed on stateless /mcp/agents endpoint. Use POST.',
      },
      id: null,
    });
  });

  router.delete('/', (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed on stateless /mcp/agents endpoint.',
      },
      id: null,
    });
  });

  return router;
}
