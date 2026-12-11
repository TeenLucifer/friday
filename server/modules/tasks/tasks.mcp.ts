import express from 'express';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { authenticateMcpRequest } from '@/modules/auth/index.js';
import {
  PINNED_FRIDAY_TASK_ID,
  type TasksService,
} from '@/modules/tasks/tasks.service.js';

const TASKS_MCP_SERVER_NAME = 'friday-tasks';
const TASKS_MCP_SERVER_VERSION = '2.0.0';
const TASK_STATUS_SCHEMA = z.enum(['todo', 'in_progress', 'in_review', 'done', 'archived']);

const TASKS_MCP_INSTRUCTIONS = [
  'FRIDAY 2.0 Workbench Task & Project Ledger MCP (`friday-tasks`) manages SQLite-backed projects, 1-level subtasks, produced artifacts, and Project <-> Agent memberships.',
  '- Use `list_tasks` to browse projects or subtasks by status (`todo` | `in_progress` | `in_review` | `done` | `archived`), parentId, assigneeAgentId, or search query.',
  '- Use `get_task` to read full task metadata including repos, bound sessions, active project members, assigneeAgentId, artifacts, direct subtasks (`subtasks`), and `taskDir`.',
  '- Use `create_task` to create a project or break multi-step work down into 1-level subtasks (`parentId` + `assigneeAgentId`) with 5-state `status` and optional initial `members`. Ordinary worker agents passing `callerTaskId` (non-`_friday`) MUST specify `parentId` to create subtasks only.',
  '- Use `update_task` to update title, 5-state `status` (`todo` | `in_progress` | `in_review` | `done` | `archived`), priority, description, `assigneeAgentId`, or repos. Top-level projects can close directly to `archived` (and restore from `archived` back to `in_progress`) without requiring `done`; subtasks follow `todo` -> `in_progress` -> `in_review` -> `done`. Break multi-step tracking into 1-level subtasks via `create_task(parentId)` rather than legacy checklists.',
  '- Use `attach_task_artifact` to register key produced file/chart/model paths on a task.',
  '- Use `list_agents`, `bind_project_member`, and `unbind_project_member` (or the dedicated `friday-agents` MCP for full Agent lifecycle & role discovery) to manage project members.',
  '- Task deletion is intentionally NOT exposed via MCP and is restricted to manual human action in the web UI.',
].join('\n');

/**
 * Creates a stateless `McpServer` wired with the 8 workbench task & agent tools:
 * `list_tasks`, `get_task`, `create_task`, `update_task`, `attach_task_artifact`,
 * `list_agents`, `bind_project_member`, and `unbind_project_member`.
 * Deletion is intentionally excluded.
 */
export function createTasksMcpServer(service: TasksService): McpServer {
  const mcpServer = new McpServer(
    {
      name: TASKS_MCP_SERVER_NAME,
      version: TASKS_MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: TASKS_MCP_INSTRUCTIONS,
    },
  );

  mcpServer.registerTool(
    'list_tasks',
    {
      title: 'List Workbench Tasks',
      description:
        'List SQLite-backed workbench tasks with optional filters (`status`, `parentId`, `query`, `includeArchived`). Archived tasks are hidden unless `includeArchived: true` or `status: "archived"`.',
      inputSchema: {
        status: TASK_STATUS_SCHEMA
          .optional()
          .describe('Filter by 5-state task status (`todo` | `in_progress` | `in_review` | `done` | `archived`).'),
        parentId: z
          .string()
          .nullable()
          .optional()
          .describe('Filter by parent task ID (pass empty string or null for top-level projects only).'),
        assigneeAgentId: z
          .string()
          .optional()
          .describe('Filter tasks/subtasks assigned to a specific agent ID.'),
        assigneeNodeId: z
          .string()
          .optional()
          .describe('Filter tasks/subtasks assigned to an agent on a specific node ID (defaults to local).'),
        query: z
          .string()
          .optional()
          .describe('Case-insensitive substring search across task id, title, and description.'),
        includeArchived: z
          .boolean()
          .optional()
          .describe('Include archived tasks when status filter is omitted (default false).'),
      },
    },
    async (args) => {
      const payload = await service.listTasksPayload({
        status: args.status,
        parentId: args.parentId,
        assigneeAgentId: args.assigneeAgentId,
        assigneeNodeId: args.assigneeNodeId,
        query: args.query,
        includeArchived: args.includeArchived,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              workbenchRoot: payload.workbenchRoot,
              tasksRoot: payload.tasksRoot,
              total: payload.tasks.length,
              tasks: payload.tasks,
            }),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'get_task',
    {
      title: 'Get Task Details',
      description:
        'Fetch full details for a single workbench project or subtask including repos, bound sessions, active project members, `assigneeAgentId`, registered artifacts, direct subtasks, and `taskDir`.',
      inputSchema: {
        taskId: z.string().min(1).describe('Workbench task ID (e.g. "friday-group-chat" or "_friday").'),
      },
    },
    async (args) => {
      const task = await service.readTask(args.taskId);
      if (!task) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, code: 'TASK_NOT_FOUND', error: `Task "${args.taskId}" not found` }),
            },
          ],
        };
      }

      const subtasksPayload = await service.listTasksPayload({
        parentId: task.id,
        includeArchived: true,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              task,
              subtasks: subtasksPayload.tasks,
            }),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'create_task',
    {
      title: 'Create Task or Subtask',
      description:
        'Create a new workbench project or 1-level subtask in SQLite (use `parentId` to break a project into trackable subtasks). When `callerTaskId` is passed and is not "_friday", `parentId` is required so ordinary worker agents only create subtasks.',
      inputSchema: {
        id: z.string().optional().describe('Optional explicit task slug ID (auto-generated from title when omitted).'),
        title: z.string().min(1).describe('Task display title.'),
        parentId: z
          .string()
          .optional()
          .describe('Optional top-level parent task ID (required when callerTaskId is a non-_friday worker agent).'),
        status: TASK_STATUS_SCHEMA
          .optional()
          .describe('Initial 5-state task status (`todo` | `in_progress` | `in_review` | `done` | `archived`, default "in_progress").'),
        priority: z
          .enum(['low', 'medium', 'high'])
          .optional()
          .describe('Task priority (default "medium").'),
        description: z.string().optional().describe('Concise task goal / acceptance criteria.'),
        assigneeAgentId: z
          .string()
          .optional()
          .describe('Optional agent ID assigned to own this subtask/task.'),
        assigneeNodeId: z
          .string()
          .optional()
          .describe('Optional owning node ID of the assigned agent ("local" or remote nodeId; defaults to "local").'),
        repos: z.array(z.string()).optional().describe('Associated repo/folder names for UI display and quick open.'),
        members: z
          .array(
            z.object({
              agentId: z.string().min(1),
              agentNodeId: z.string().optional(),
              memberRole: z.string().optional(),
            }),
          )
          .optional()
          .describe('Optional initial project members (e.g. `{ agentId, memberRole: "pm" | "member" | "dev" }`).'),
        callerTaskId: z
          .string()
          .optional()
          .describe('Calling agent task ID (coordinator passes "_friday"; worker agents pass their own taskId).'),
      },
    },
    async (args) => {
      const callerTaskId = args.callerTaskId?.trim() || '';
      const parentId = args.parentId?.trim() || '';

      // Permission guardrail: non-_friday worker agents may only create subtasks with an explicit parentId.
      if (callerTaskId && callerTaskId !== PINNED_FRIDAY_TASK_ID && !parentId) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: false,
                code: 'PARENT_TASK_REQUIRED',
                error: `Worker agent "${callerTaskId}" cannot create top-level tasks; specify "parentId" to create a subtask under an existing top-level task.`,
              }),
            },
          ],
        };
      }

      const task = await service.createTask({
        id: args.id,
        title: args.title,
        parentId: parentId || undefined,
        status: args.status,
        priority: args.priority,
        description: args.description,
        assigneeAgentId: args.assigneeAgentId,
        assigneeNodeId: args.assigneeNodeId,
        repos: args.repos,
        members: args.members,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              task,
            }),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'update_task',
    {
      title: 'Update Task Metadata',
      description:
        'Update a task\'s title, 5-state status (`todo` | `in_progress` | `in_review` | `done` | `archived`), priority, description, `assigneeAgentId`, or associated repos. Top-level projects may transition directly to `archived` (close = archive) and restore to `in_progress`; subtasks use `todo` -> `in_progress` -> `in_review` -> `done`. For multi-step breakdown, create 1-level subtasks via `create_task` with `parentId`.',
      inputSchema: {
        taskId: z.string().min(1).describe('Target workbench task ID.'),
        title: z.string().optional().describe('Updated task title.'),
        status: TASK_STATUS_SCHEMA.optional().describe('Updated 5-state task status.'),
        priority: z.enum(['low', 'medium', 'high']).optional().describe('Updated task priority.'),
        description: z.string().optional().describe('Updated task description / goal.'),
        assigneeAgentId: z
          .string()
          .nullable()
          .optional()
          .describe('Updated assigned agent ID (pass null or empty string to clear assignment).'),
        assigneeNodeId: z
          .string()
          .nullable()
          .optional()
          .describe('Updated owning node ID of the assigned agent ("local" or remote nodeId).'),
        repos: z.array(z.string()).optional().describe('Updated list of associated repos/folders.'),
      },
    },
    async (args) => {
      const hasCorePatch =
        args.title !== undefined
        || args.status !== undefined
        || args.priority !== undefined
        || args.description !== undefined
        || args.assigneeAgentId !== undefined
        || args.assigneeNodeId !== undefined
        || args.repos !== undefined;

      const task = hasCorePatch
        ? await service.updateTask(args.taskId, {
            title: args.title,
            status: args.status,
            priority: args.priority,
            description: args.description,
            assigneeAgentId: args.assigneeAgentId,
            assigneeNodeId: args.assigneeNodeId,
            repos: args.repos,
          })
        : await service.readTask(args.taskId);

      if (!task) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: false, code: 'TASK_NOT_FOUND', error: `Task "${args.taskId}" not found` }),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              task,
            }),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'attach_task_artifact',
    {
      title: 'Attach Task Artifact',
      description:
        'Register a key output file, report, chart, or model path on a workbench task (deduplicated by path).',
      inputSchema: {
        taskId: z.string().min(1).describe('Target workbench task ID.'),
        path: z.string().min(1).describe('Absolute or workspace-relative path of the produced artifact.'),
        label: z.string().optional().describe('Optional short human-readable description of the artifact.'),
      },
    },
    async (args) => {
      const result = await service.addArtifact(args.taskId, {
        path: args.path,
        label: args.label,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              artifact: result.artifact,
              task: result.task,
            }),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'list_agents',
    {
      title: 'List Workbench Agents',
      description:
        'List persistent FRIDAY 2.0 Agents (person = session) with their role, Pokémon avatar, personal workspace, bound active projects, and live alive/busy status.',
      inputSchema: {
        role: z.string().optional().describe('Optional role filter (e.g. "前端", "后端", "总控").'),
        query: z.string().optional().describe('Case-insensitive substring search across agent id, name, and role.'),
        includeArchived: z.boolean().optional().describe('Include archived agents (default false).'),
      },
    },
    async (args) => {
      const agents = service.listAgentsLocal({
        role: args.role,
        query: args.query,
        includeArchived: args.includeArchived,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              total: agents.length,
              agents,
            }),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'bind_project_member',
    {
      title: 'Bind Agent to Project',
      description:
        'Attach an existing Agent to a project (`workbench_project_members`) with a member role (e.g. `pm`, `member`, `dev`, `qa`, `ops`).',
      inputSchema: {
        taskId: z.string().min(1).describe('Target project/task ID.'),
        agentId: z.string().min(1).describe('Agent ID from `list_agents`.'),
        agentNodeId: z.string().optional().describe('Optional owning node ID of the agent (default "local").'),
        memberRole: z.string().optional().describe('Member role inside the project (default "member"; e.g. "pm", "dev", "qa", "ops").'),
      },
    },
    async (args) => {
      const result = await service.bindTaskMember(args.taskId, {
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
    },
  );

  mcpServer.registerTool(
    'unbind_project_member',
    {
      title: 'Unbind Agent from Project',
      description:
        'Remove an Agent from a project (`workbench_project_members` soft-unbind setting `unbound_at`).',
      inputSchema: {
        taskId: z.string().min(1).describe('Target project/task ID.'),
        agentId: z.string().min(1).describe('Agent ID to unbind from the project.'),
        agentNodeId: z
          .string()
          .optional()
          .describe('Optional node ID owning the agent (e.g. "local" or remote node ID) to disambiguate same-ID agents across machines.'),
      },
    },
    async (args) => {
      const result = await service.unbindTaskMember(args.taskId, args.agentId, args.agentNodeId);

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
    },
  );

  return mcpServer;
}

/**
 * Builds the Express router mounted at `/mcp/tasks` exposing Streamable HTTP MCP transport.
 * Consumed by `server/modules/tasks/index.ts`.
 */
export function createTasksMcpRouter(service: TasksService): express.Router {
  const router = express.Router();

  router.use(authenticateMcpRequest);
  router.use(express.json({ limit: '2mb' }));

  router.post('/', async (req: Request, res: Response) => {
    const mcpServer = createTasksMcpServer(service);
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
      console.error('[ERROR] Tasks MCP request failed:', error);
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
        message: 'Method not allowed on stateless /mcp/tasks endpoint. Use POST.',
      },
      id: null,
    });
  });

  router.delete('/', (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed on stateless /mcp/tasks endpoint.',
      },
      id: null,
    });
  });

  return router;
}
