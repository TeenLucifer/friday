import http from 'node:http';
import https from 'node:https';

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
import { isCoordinatorAgentId } from '@/modules/group-chat/index.js';
import type { NodesService, StoredRemoteNode } from '@/modules/nodes/index.js';
import { SUPPORTED_AGENT_PROVIDERS } from '@/modules/providers/index.js';
import type { TasksService } from '@/modules/tasks/index.js';
import type { WorkbenchAgentDbRecord } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export const AGENTS_MCP_SERVER_NAME = 'friday-agents';
const AGENTS_MCP_SERVER_VERSION = '2.0.0';
const COORDINATOR_ROLE_NAME = '总控';
const REMOTE_ROLE_SYNC_TIMEOUT_MS = 5_000;

const AGENT_PROVIDER_SCHEMA = z.enum([...SUPPORTED_AGENT_PROVIDERS, 'cursor'] as const);
const AGENT_STATUS_SCHEMA = z.enum(['active', 'archived']);
const POKEDEX_ID_SCHEMA = z.number().int().min(1).max(1025);

const AGENTS_MCP_INSTRUCTIONS = [
  'FRIDAY 2.0 Workbench Agents MCP (`friday-agents`) manages persistent Agents (person = session), standard role discovery, and Project <-> Agent memberships.',
  '- Use `list_agents` to browse persistent Agents (`scope`: `"local"` | `"all"`, optional `role`, `status`, `query`, `includeArchived`).',
  '- Use `get_agent` to read a single Agent\'s complete profile including `projects`, `archivedProjects`, `assignedTasks`, `workspaceDir`, and live alive/busy status.',
  '- Use `list_agent_roles` (read-only) to inspect the standard role templates defined in SQLite before creating or re-assigning an Agent.',
  '- Use `create_agent` (coordinator-only) to create a persistent Agent deterministically from the two-layer DB templates (auto-generating `workbench/agents/<id>/AGENTS.md` and `memory.md`). Requires `callerSessionId` belonging to an active `总控` agent (non-coordinator calls are rejected with `FORBIDDEN_COORDINATOR_ONLY`). `role` MUST match an existing DB role name from `list_agent_roles`; inventing new roles is rejected.',
  '- Use `update_agent` to update an Agent\'s `name`, `status` (`active` | `archived`), `avatarPokemonId`, `role` (must also exist in DB role templates), `provider`, `sessionId`, or `launchCwd`.',
  '- Use `bind_project_member` / `unbind_project_member` to add or remove an Agent from a project (automatically syncing the corresponding project group chat membership).',
  '- Coordinator-only governance tools: `create_agent`, `create_agent_role`, and `update_agent_role` are strictly restricted to the active coordinator (`总控`, i.e. 星期五) and require `callerSessionId`. Ordinary members MUST NOT call them (non-coordinator, archived, missing, or unknown session calls are rejected with `FORBIDDEN_COORDINATOR_ONLY`). Optional `syncToRemoteNodes: true` on role tools syncs the role template to online paired remote nodes.',
  '- Permission redline: role deletion and Agent deletion are intentionally NOT exposed via MCP and remain restricted to manual human operation in the web UI.',
].join('\n');

export type AgentsMcpTasksService = Pick<TasksService, 'bindTaskMember' | 'unbindTaskMember'> & {
  readTask?: TasksService['readTask'];
};
export type AgentsMcpNodesService = Pick<NodesService, 'listStoredRemoteNodes'>;

export type RemoteRoleTemplateSyncItem = {
  nodeId: string;
  nodeName: string;
  ok: boolean;
  action?: 'created' | 'updated';
  error?: string;
};

export type RemoteRoleTemplateSyncResult = {
  requested: true;
  syncedCount: number;
  failedCount: number;
  results: RemoteRoleTemplateSyncItem[];
};

export type AgentsMcpDependencies = {
  agentsService: AgentsService;
  tasksService?: AgentsMcpTasksService;
  getTasksService?: () => AgentsMcpTasksService | null | undefined;
  nodesService?: AgentsMcpNodesService;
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

function summarizeRoleDescription(content: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('```'));

  const bodyLine = lines.find((line) => !line.startsWith('#'));
  const candidate = (bodyLine ?? lines[0] ?? '')
    .replace(/^#+\s*/, '')
    .replace(/^[-*]\s+/, '')
    .trim();

  if (candidate.length <= 160) return candidate;
  return `${candidate.slice(0, 157)}...`;
}

function validateExistingRoleName(
  agentsService: AgentsService,
  rawRole: string,
): { ok: true; roleName: string } | { ok: false; allowedRoles: string[]; error: string } {
  const trimmed = rawRole.trim();
  const { roleTemplates } = agentsService.listTemplates();
  const allowedRoles = roleTemplates.map((tpl) => tpl.roleName);
  if (!trimmed || !allowedRoles.includes(trimmed)) {
    return {
      ok: false,
      allowedRoles,
      error: `Invalid role "${rawRole}". Agents must use an existing standard role template in the database (call \`list_agent_roles\` first). Allowed roles: ${allowedRoles.join(', ') || '(none)'}.`,
    };
  }
  return { ok: true, roleName: trimmed };
}

/**
 * Verifies that `callerSessionId` belongs to an active (non-archived) local coordinator
 * (`role === '总控'`, or legacy fallback exact ID `'_friday'` when role is absent, via `isCoordinatorAgentId`)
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
      || !isCoordinatorAgentId(actorRecord.id, {
        role: actorRecord.role,
        nodeId: actorRecord.nodeId,
      })
    ) {
      throw new AppError(
        `Coordinator permission required: actor "${callerActor.agentId}" is not an active "${COORDINATOR_ROLE_NAME}" agent.`,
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
    const isCoordinator = isCoordinatorAgentId(agent.id, {
      role: agent.role,
      nodeId: agent.nodeId,
    });
    return (
      isCoordinator
      && typeof agent.sessionId === 'string'
      && agent.sessionId.trim().toLowerCase() === normalizedSessionId
    );
  });

  if (!matched) {
    throw new AppError(
      `Coordinator permission required: session "${cleanSessionId}" is not an active "${COORDINATOR_ROLE_NAME}" agent.`,
      { code: 'FORBIDDEN_COORDINATOR_ONLY', statusCode: 403 },
    );
  }

  return matched;
}

function sendRemoteJsonRequest(
  node: StoredRemoteNode,
  method: 'POST' | 'PUT',
  apiPath: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ statusCode: number; error?: string }> {
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const parsedBase = new URL(node.url);
      const basePath = parsedBase.pathname.replace(/\/+$/, '');
      targetUrl = new URL(`${parsedBase.origin}${basePath}${apiPath}`);
    } catch {
      resolve({ statusCode: 0, error: 'Invalid remote node URL' });
      return;
    }

    const bodyText = JSON.stringify(payload);
    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    const req = transport.request(
      targetUrl,
      {
        method,
        headers: {
          'X-Node-Token': node.token,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyText),
          Accept: 'application/json',
        },
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: !node.insecureTls } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 500;
          if (statusCode >= 200 && statusCode < 300) {
            resolve({ statusCode });
            return;
          }
          let errorDetail = `HTTP ${statusCode}`;
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: string };
            if (typeof parsed.error === 'string' && parsed.error.trim()) {
              errorDetail = `HTTP ${statusCode}: ${parsed.error.trim()}`;
            }
          } catch {
            // Keep HTTP status fallback.
          }
          resolve({ statusCode, error: errorDetail });
        });
        res.on('error', (error: Error) => resolve({ statusCode: 0, error: error.message }));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve({ statusCode: 0, error: `Timed out after ${timeoutMs}ms` });
    });
    req.on('error', (error: Error) => resolve({ statusCode: 0, error: error.message }));
    req.write(bodyText);
    req.end();
  });
}

async function syncRoleTemplateToSingleRemoteNode(
  node: StoredRemoteNode,
  mode: 'create' | 'update',
  template: { roleName: string; content: string; sortOrder?: number },
): Promise<RemoteRoleTemplateSyncItem> {
  const nodeName = node.name?.trim() || node.id;
  const createPath = '/api/agents/templates/roles';
  const updatePath = `/api/agents/templates/roles/${encodeURIComponent(template.roleName)}`;
  const createPayload = {
    roleName: template.roleName,
    content: template.content,
    ...(template.sortOrder !== undefined ? { sortOrder: template.sortOrder } : {}),
  };
  const updatePayload = {
    content: template.content,
    ...(template.sortOrder !== undefined ? { sortOrder: template.sortOrder } : {}),
  };

  if (mode === 'create') {
    const first = await sendRemoteJsonRequest(node, 'POST', createPath, createPayload, REMOTE_ROLE_SYNC_TIMEOUT_MS);
    if (first.statusCode >= 200 && first.statusCode < 300) {
      return { nodeId: node.id, nodeName, ok: true, action: 'created' };
    }
    if (first.statusCode === 409) {
      const fallback = await sendRemoteJsonRequest(node, 'PUT', updatePath, updatePayload, REMOTE_ROLE_SYNC_TIMEOUT_MS);
      if (fallback.statusCode >= 200 && fallback.statusCode < 300) {
        return { nodeId: node.id, nodeName, ok: true, action: 'updated' };
      }
      return { nodeId: node.id, nodeName, ok: false, error: fallback.error ?? 'Failed to update existing remote role template' };
    }
    return { nodeId: node.id, nodeName, ok: false, error: first.error ?? 'Failed to create remote role template' };
  }

  const first = await sendRemoteJsonRequest(node, 'PUT', updatePath, updatePayload, REMOTE_ROLE_SYNC_TIMEOUT_MS);
  if (first.statusCode >= 200 && first.statusCode < 300) {
    return { nodeId: node.id, nodeName, ok: true, action: 'updated' };
  }
  if (first.statusCode === 404) {
    const fallback = await sendRemoteJsonRequest(node, 'POST', createPath, createPayload, REMOTE_ROLE_SYNC_TIMEOUT_MS);
    if (fallback.statusCode >= 200 && fallback.statusCode < 300) {
      return { nodeId: node.id, nodeName, ok: true, action: 'created' };
    }
    return { nodeId: node.id, nodeName, ok: false, error: fallback.error ?? 'Failed to create missing remote role template' };
  }
  return { nodeId: node.id, nodeName, ok: false, error: first.error ?? 'Failed to update remote role template' };
}

async function syncRoleTemplateToRemoteNodes(
  nodesService: AgentsMcpNodesService | undefined,
  mode: 'create' | 'update',
  template: { roleName: string; content: string; sortOrder?: number },
): Promise<RemoteRoleTemplateSyncResult> {
  const remoteNodes = nodesService ? nodesService.listStoredRemoteNodes() : [];
  if (remoteNodes.length === 0) {
    return {
      requested: true,
      syncedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  const results = await Promise.all(
    remoteNodes.map((node) => syncRoleTemplateToSingleRemoteNode(node, mode, template)),
  );
  const syncedCount = results.filter((item) => item.ok).length;
  return {
    requested: true,
    syncedCount,
    failedCount: results.length - syncedCount,
    results,
  };
}

/**
 * Creates a stateless `McpServer` wired with 9 deterministic agent, role-template, & membership tools:
 * `list_agents`, `get_agent`, `list_agent_roles`, `create_agent_role` (coordinator-only),
 * `update_agent_role` (coordinator-only), `create_agent`, `update_agent`,
 * `bind_project_member`, and `unbind_project_member`.
 * Role deletion and agent deletion are intentionally excluded.
 */
export function createAgentsMcpServer(
  deps: AgentsMcpDependencies,
  callerActor?: McpActorIdentity | null,
): McpServer {
  const { agentsService, nodesService } = deps;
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
        'List persistent FRIDAY 2.0 Agents (person = session) with roles, Pokémon avatars, personal workspaces, bound projects, assigned tasks, and live alive/busy status.',
      inputSchema: {
        scope: z
          .enum(['local', 'all'])
          .optional()
          .describe('Query scope: `"local"` (default) or `"all"` (includes paired remote nodes).'),
        role: z.string().optional().describe('Optional exact role filter (e.g. "工程全栈", "产品经理").'),
        status: AGENT_STATUS_SCHEMA
          .optional()
          .describe('Optional status filter (`"active"` or `"archived"`).'),
        query: z
          .string()
          .optional()
          .describe('Case-insensitive substring search across agent id, name, and role.'),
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
          role: args.role,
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
    'list_agent_roles',
    {
      title: 'List Standard Agent Roles (Read-Only)',
      description:
        'Read-only lookup of all standard Agent role templates currently defined in SQLite, including summary descriptions, sort order, and current agent counts.',
      inputSchema: {},
    },
    async () => {
      try {
        const { roleTemplates } = agentsService.listTemplates();
        const { agents } = await agentsService.listAgents({
          scope: 'local',
          includeArchived: true,
        });
        const activeCountByRole = new Map<string, number>();
        const totalCountByRole = new Map<string, number>();
        for (const agent of agents) {
          totalCountByRole.set(agent.role, (totalCountByRole.get(agent.role) ?? 0) + 1);
          if (agent.status === 'active') {
            activeCountByRole.set(agent.role, (activeCountByRole.get(agent.role) ?? 0) + 1);
          }
        }

        const roles = roleTemplates.map((tpl) => ({
          roleName: tpl.roleName,
          sortOrder: tpl.sortOrder,
          agentCount: activeCountByRole.get(tpl.roleName) ?? 0,
          totalAgentCount: totalCountByRole.get(tpl.roleName) ?? 0,
          description: summarizeRoleDescription(tpl.content),
          updatedAt: tpl.updatedAt,
        }));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                total: roles.length,
                roles,
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'LIST_AGENT_ROLES_FAILED');
      }
    },
  );

  mcpServer.registerTool(
    'create_agent_role',
    {
      title: 'Create Standard Agent Role Template (Coordinator Only)',
      description:
        'Coordinator-only (`总控` / 星期五): create a new standard Agent role template in SQLite. Requires `callerSessionId` belonging to an active `总控` agent; non-coordinator calls are rejected with `FORBIDDEN_COORDINATOR_ONLY`. Optionally syncs to online paired remote nodes when `syncToRemoteNodes: true`.',
      inputSchema: {
        callerSessionId: z
          .string()
          .describe('Required: caller\'s own session ID (must match an active `总控` coordinator agent in local `workbench_agents`).'),
        roleName: z.string().min(1).describe('New standard role name (e.g. "测试专家", "运维工程师").'),
        content: z.string().describe('Markdown role template body defining responsibilities and delivery standards.'),
        sortOrder: z
          .number()
          .int()
          .optional()
          .describe('Optional display sort order (lower numbers appear first).'),
        syncToRemoteNodes: z
          .boolean()
          .optional()
          .describe('When true, also sync this role template to online paired remote nodes (default false; offline nodes are reported in `remoteSync` without rolling back local).'),
      },
    },
    async (args) => {
      try {
        assertCoordinatorCaller(agentsService, args.callerSessionId, callerActor);
        const { template } = agentsService.createRoleTemplate({
          roleName: args.roleName,
          content: args.content,
          sortOrder: args.sortOrder,
        });
        const remoteSync = args.syncToRemoteNodes
          ? await syncRoleTemplateToRemoteNodes(nodesService, 'create', {
              roleName: template.roleName,
              content: template.content,
              sortOrder: template.sortOrder,
            })
          : undefined;

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                template,
                ...(remoteSync ? { remoteSync } : {}),
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'CREATE_AGENT_ROLE_FAILED');
      }
    },
  );

  mcpServer.registerTool(
    'update_agent_role',
    {
      title: 'Update Standard Agent Role Template (Coordinator Only)',
      description:
        'Coordinator-only (`总控` / 星期五): update an existing standard Agent role template\'s content and/or sort order in SQLite. Requires `callerSessionId` belonging to an active `总控` agent; non-coordinator calls are rejected with `FORBIDDEN_COORDINATOR_ONLY`. Optionally syncs to online paired remote nodes when `syncToRemoteNodes: true`.',
      inputSchema: {
        callerSessionId: z
          .string()
          .describe('Required: caller\'s own session ID (must match an active `总控` coordinator agent in local `workbench_agents`).'),
        roleName: z.string().min(1).describe('Existing standard role name to update.'),
        content: z.string().describe('Updated Markdown role template content.'),
        sortOrder: z
          .number()
          .int()
          .optional()
          .describe('Optional updated display sort order.'),
        syncToRemoteNodes: z
          .boolean()
          .optional()
          .describe('When true, also sync this updated role template to online paired remote nodes (default false; offline nodes are reported in `remoteSync` without rolling back local).'),
      },
    },
    async (args) => {
      try {
        assertCoordinatorCaller(agentsService, args.callerSessionId, callerActor);
        const { template } = agentsService.updateRoleTemplate(args.roleName, {
          content: args.content,
          sortOrder: args.sortOrder,
        });
        const remoteSync = args.syncToRemoteNodes
          ? await syncRoleTemplateToRemoteNodes(nodesService, 'update', {
              roleName: template.roleName,
              content: template.content,
              sortOrder: template.sortOrder,
            })
          : undefined;

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                template,
                ...(remoteSync ? { remoteSync } : {}),
              }),
            },
          ],
        };
      } catch (error) {
        return formatCaughtError(error, 'UPDATE_AGENT_ROLE_FAILED');
      }
    },
  );

  mcpServer.registerTool(
    'create_agent',
    {
      title: 'Create Persistent Agent (Coordinator Only)',
      description:
        'Coordinator-only (`总控` / 星期五): deterministically create a persistent Agent from the two-layer DB templates, automatically generating `workbench/agents/<id>/AGENTS.md` and `memory.md`. Requires `callerSessionId` belonging to an active `总控` agent; non-coordinator calls are rejected with `FORBIDDEN_COORDINATOR_ONLY`. `role` MUST match an existing role returned by `list_agent_roles` (inventing custom roles is rejected).',
      inputSchema: {
        callerSessionId: z
          .string()
          .describe('Required: caller\'s own session ID (must match an active `总控` coordinator agent in local `workbench_agents`).'),
        name: z.string().min(1).describe('Human-readable display name of the Agent (e.g. "后端小蓝").'),
        role: z
          .string()
          .min(1)
          .describe('Standard role name that MUST exist in DB role templates (verify via `list_agent_roles` first).'),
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
          .describe('Optional extra persona instructions appended under the two-layer template in `AGENTS.md`.'),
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
        const validation = validateExistingRoleName(agentsService, args.role);
        if (!validation.ok) {
          return mcpError('INVALID_AGENT_ROLE', validation.error, {
            allowedRoles: validation.allowedRoles,
          });
        }

        const agent = await agentsService.createAgent({
          id: args.id,
          name: args.name,
          role: validation.roleName,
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
        role: z
          .string()
          .optional()
          .describe('Updated standard role name (MUST exist in DB role templates from `list_agent_roles`; coordinator-only).'),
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
            args.role !== undefined
            || args.status !== undefined
            || args.avatarPokemonId !== undefined
            || args.provider !== undefined
            || args.sessionId !== undefined
            || args.launchCwd !== undefined;
          if (!isSelf || touchesPrivilegedField) {
            throw new AppError(
              !isSelf
                ? `Permission denied: actor "${callerActor.agentId}" cannot modify another agent "${args.agentId}".`
                : `Permission denied: actor "${callerActor.agentId}" cannot modify privileged agent fields (role/status/avatarPokemonId/provider/sessionId/launchCwd).`,
              {
                code: 'FORBIDDEN_COORDINATOR_ONLY',
                statusCode: 403,
              },
            );
          }
        }

        let validatedRole: string | undefined;
        if (args.role !== undefined) {
          const validation = validateExistingRoleName(agentsService, args.role);
          if (!validation.ok) {
            return mcpError('INVALID_AGENT_ROLE', validation.error, {
              allowedRoles: validation.allowedRoles,
            });
          }
          validatedRole = validation.roleName;
        }

        const agent = await agentsService.updateAgent(args.agentId, {
          name: args.name,
          role: validatedRole,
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
