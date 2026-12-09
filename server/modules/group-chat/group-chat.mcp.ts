import express from 'express';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { authenticateMcpRequest } from '@/modules/auth/index.js';
import {
  MAIN_GROUP_CHANNEL_ID,
  type GroupChatService,
} from '@/modules/group-chat/group-chat.service.js';

const MCP_SERVER_NAME = 'friday-group-chat';
const MCP_SERVER_VERSION = '2.0.0';

const MCP_SERVER_INSTRUCTIONS = [
  'FRIDAY multi-channel communication bus connects all agent sessions across peer local and paired remote nodes through Project Groups ("project:<uuid>"), the Main Group ("group"), and transparent 1-on-1 DMs ("dm:...").',
  '- Structured Mention Rule (STRICT — NO body-text regex):',
  '  Typing `@name` in `content` is display-only and NEVER triggers any wakeup or user notification. You MUST pass structured IDs in the `mentions` array: `"agent:<nodeId>:<agentId>"`, `"session:<nodeId>:<taskId>:<sessionId>"`, `"<nodeId>:<taskId>:<sessionId>"`, `"task:<nodeId>:<taskId>"`, `"user:local"` (human operator), or `"all"` (Project Groups only). Bare display names in `mentions` are rejected with 400 INVALID_MENTION_TARGET. Obtain structured IDs from `list_group_members` (`mentionId`) or `channel.participants`.',
  '- Communication Policy — Project-Group-First:',
  '  1. Project Group (channelId="project:<uuid>"): DEFAULT and preferred channel for ALL project-scoped task assignment, progress updates, review/acceptance reports, and cross-member collaboration. Pass structured IDs in `mentions` (or `"all"` for all project members) to wake teammates precisely; unmentioned project-group messages wake the project PM by default (fallback: project owning node coordinator).',
  '  2. Main Group (channelId="group", default when omitted): reserved for cross-project global announcements, major milestone summaries, or escalations needing human decision. Peer nodes each host their own coordinator (`总控`): unmentioned Main Group messages wake NOBODY; explicitly include the target node coordinator structured ID in `mentions` (e.g. `"agent:local:friday-high"` or `"agent:node-win:_friday"`) to wake a specific node\'s coordinator.',
  '  3. Transparent DM (channelId="dm:..." or `toTaskId`/`toAgentId`/`toMemberId`): use ONLY for ad-hoc 1-on-1 chats that do not belong to a specific project or when no project group exists. Automatically wakes (or launches) the target local/remote agent while staying transparent to the user.',
  '- Use list_group_members to discover live sessions (`memberId`, `agentId`, `mentionId`, `nodeId`, `taskId`, `alive`/`busy`/`state`) and unassigned active tasks across local and remote nodes.',
  '- Use send_group_message with natural Markdown `content` (pure chat; optional `artifacts` for file paths). Only set `needsUserAttention=true` or include `"user:local"` in `mentions` when human approval/decision or a blocker intervention is required.',
  '- Coordinator (`_friday` / `总控`) MUST always pass `taskId: "_friday"` when calling `send_group_message` so replies are marked as owner and never self-wake.',
  '- Use read_group_messages with `channelId` ("project:<uuid>", "group", or "dm:...") to read recent, incremental (`sinceId`), or backward-paginated older history (`beforeId`, returning messages with `id < beforeId` in chronological order plus `hasMoreBefore`).',
].join('\n');

const ARTIFACT_INPUT_SCHEMA = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1).describe('File or image path (absolute, ~/, or repo/workbench-relative).'),
    nodeId: z
      .string()
      .optional()
      .describe('Optional owning nodeId (defaults to sender nodeId, e.g. "local" or remote nodeId from list_group_members).'),
    name: z.string().optional().describe('Optional display name for the attachment.'),
  }),
]);

/**
 * Creates a stateless `McpServer` wired with the 3 workbench chatroom tools:
 * `send_group_message`, `read_group_messages`, and `list_group_members`.
 * Exported for unit tests and consumed by `createGroupChatMcpRouter`.
 */
export function createGroupChatMcpServer(service: GroupChatService): McpServer {
  const mcpServer = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: MCP_SERVER_INSTRUCTIONS,
    },
  );

  mcpServer.registerTool(
    'send_group_message',
    {
      title: 'Send Project-Group, Main-Group, or DM Message',
      description:
        'Send a natural Markdown chat message following the Project-Group-First policy and pure structured mentions: typing `@name` in `content` is display-only and NEVER triggers wakeups — you MUST pass structured IDs in `mentions` (`"agent:<nodeId>:<agentId>"`, `"session:<nodeId>:<taskId>:<sessionId>"`, `"<nodeId>:<taskId>:<sessionId>"`, `"task:<nodeId>:<taskId>"`, `"user:local"`, or `"all"` in Project Groups; bare display names are rejected with 400). (1) Project Group (`channelId="project:<uuid>"`): preferred default for all project collaboration (omit `mentions` to wake the project PM, fallback: project owning node coordinator); (2) Main Group (`channelId="group"`, default when omitted): unmentioned messages wake NOBODY — include a target node coordinator structured ID in `mentions` to wake that specific node\'s coordinator; (3) Transparent DM (`toTaskId`/`toAgentId`/`toMemberId` or `"dm:..."`): ad-hoc non-project 1-on-1 chats. Coordinator (`_friday`) MUST always pass `taskId="_friday"`. Only set `needsUserAttention=true` or include `"user:local"` in `mentions` when human approval/decision or blocker intervention is required.',
      inputSchema: {
        content: z.string().min(1).describe('Natural Markdown chat message body (required, non-empty).'),
        channelId: z
          .string()
          .optional()
          .describe('Target channel ID: prefer "project:<nodeId>:<taskId>" for all project-scoped work/collaboration, "group" for cross-project Main Group sync (default), or an existing "dm:..." channel ID for non-project 1-on-1 chats.'),
        toTaskId: z
          .string()
          .optional()
          .describe('Target task ID to open/reuse a transparent DM channel with (e.g. "beta-stress-test" or "_friday").'),
        toNodeId: z
          .string()
          .optional()
          .describe('Optional target node ID for cross-machine DM (default "local"; use remote nodeId from list_group_members or "hub").'),
        toSessionId: z
          .string()
          .optional()
          .describe('Optional target session ID to open/reuse a session-level DM ("session:<nodeId>:<taskId>:<sessionId>") targeting one exact parallel session.'),
        toMemberId: z
          .string()
          .optional()
          .describe('Optional memberId returned by list_group_members (e.g. "node-abc:beta-stress-test:sess-1") to auto-resolve toNodeId, toTaskId, and toSessionId.'),
        toAgentId: z
          .string()
          .optional()
          .describe('Optional target persistent agent ID to open/reuse an agent-scoped DM ("agent:<nodeId>:<agentId>"), isolating sessionless agents sharing a project.'),
        artifacts: z
          .array(ARTIFACT_INPUT_SCHEMA)
          .optional()
          .describe(
            'Optional list of relevant file or image paths (string or { path, nodeId?, name? }). Local/remote images are archived into Hub assets automatically; files carry explicit nodeId.',
          ),
        attachments: z
          .array(ARTIFACT_INPUT_SCHEMA)
          .optional()
          .describe('Optional structured attachments alias (same format as artifacts: string or { path, nodeId?, name? }).'),
        mentions: z
          .array(z.string())
          .optional()
          .describe('Optional STRICT structured mention IDs for wakeup/notification (bare display names are rejected with 400; body `@name` text does NOT trigger wakeups): use "agent:<nodeId>:<agentId>", "session:<nodeId>:<taskId>:<sessionId>", "<nodeId>:<taskId>:<sessionId>", "task:<nodeId>:<taskId>", "user:local" (human operator, only when decision/intervention is needed), or "all" (Project Groups only). Read `mentionId` from `list_group_members`.'),
        needsUserAttention: z
          .boolean()
          .optional()
          .describe('Set true only when human approval, decision, or error intervention is required.'),
        taskId: z
          .string()
          .optional()
          .describe('Sender workbench task ID (required when an agent initiates a DM; coordinator MUST pass "_friday").'),
        taskTitle: z.string().optional().describe('Optional human-readable sender task title.'),
        sessionId: z.string().optional().describe('Optional sender agent session ID.'),
        provider: z.string().optional().describe('Optional sender provider name (agy, claude, codex, etc.).'),
        senderName: z.string().optional().describe('Optional display name of the sender.'),
      },
    },
    async (args) => {
      const result = await service.sendMessage({
        content: args.content,
        channelId: args.channelId,
        toTaskId: args.toTaskId,
        toNodeId: args.toNodeId,
        toSessionId: args.toSessionId,
        toMemberId: args.toMemberId,
        toAgentId: args.toAgentId,
        artifacts: args.artifacts,
        attachments: args.attachments,
        mentions: args.mentions,
        needsUserAttention: args.needsUserAttention,
        taskId: args.taskId,
        taskTitle: args.taskTitle,
        sessionId: args.sessionId,
        provider: args.provider,
        senderName: args.senderName,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              channelId: result.channelId,
              channel: result.channel,
              message: result.message,
              deduplicated: result.deduplicated,
              unreadCount: result.unreadCount,
              channelUnreadCount: result.channelUnreadCount,
              totalUnreadCount: result.totalUnreadCount,
            }),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'read_group_messages',
    {
      title: 'Read Project-Group, Main-Group, or DM Messages',
      description:
        'Read recent, incremental (`sinceId`), or backward-paginated older (`beforeId`) chat messages from a Project Group ("project:<uuid>"), the Main Group (default channelId="group"), or a specific DM channel ("dm:...") along with `hasMoreBefore` and cursor metadata.',
      inputSchema: {
        channelId: z
          .string()
          .optional()
          .describe(`Target channel ID ("project:<uuid>" for a Project Group, "${MAIN_GROUP_CHANNEL_ID}" default for Main Group, or any "dm:..." channel ID).`),
        sinceId: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Return messages with id strictly greater than sinceId (forward incremental read).'),
        beforeId: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Return up to `limit` messages strictly older than beforeId (`id < beforeId`, ordered chronologically `id ASC`) for on-demand backward pagination through earlier channel history. Omit sinceId when paging backward; pass the earliest returned `messages[0].id` as the next beforeId while `hasMoreBefore` is true.'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum number of messages to return (default 50).'),
        readerId: z.string().optional().describe('Reader cursor ID such as owner:_friday or user:local.'),
      },
    },
    async (args) => {
      const result = service.readMessages({
        channelId: args.channelId,
        sinceId: args.sinceId,
        beforeId: args.beforeId,
        limit: args.limit,
        readerId: args.readerId,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result),
          },
        ],
      };
    },
  );

  mcpServer.registerTool(
    'list_group_members',
    {
      title: 'List Group Members',
      description:
        'Query live FRIDAY chatroom members in real time (1 session = 1 member across local and connected remote nodes), including `agentId`, canonical structured `mentionId`, task metadata, live PTY alive/busy/state, lastMessageAt, unassigned active tasks, and per-node reachability.',
      inputSchema: {
        scope: z
          .enum(['all', 'local'])
          .optional()
          .describe('Query scope: "all" (default, local + connected remote peers) or "local" only.'),
        includeDone: z
          .boolean()
          .optional()
          .describe('Include completed (done) tasks even when they have no alive PTY (default false).'),
      },
    },
    async (args) => {
      const result = await service.listMembers({
        scope: args.scope ?? 'all',
        includeDone: args.includeDone ?? false,
      });

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result),
          },
        ],
      };
    },
  );

  return mcpServer;
}

/**
 * Builds the Express router mounted at `/mcp/group` exposing Streamable HTTP MCP transport.
 * Consumed by `server/modules/group-chat/index.ts`.
 */
export function createGroupChatMcpRouter(service: GroupChatService): express.Router {
  const router = express.Router();

  router.use(authenticateMcpRequest);
  router.use(express.json({ limit: '2mb' }));

  router.post('/', async (req: Request, res: Response) => {
    const mcpServer = createGroupChatMcpServer(service);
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
      console.error('[ERROR] GroupChat MCP request failed:', error);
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
        message: 'Method not allowed on stateless /mcp/group endpoint. Use POST.',
      },
      id: null,
    });
  });

  router.delete('/', (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed on stateless /mcp/group endpoint.',
      },
      id: null,
    });
  });

  return router;
}
