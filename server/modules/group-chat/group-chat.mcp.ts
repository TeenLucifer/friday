import express from 'express';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { USER_GLOBAL_ID } from '@shared/sync-contract.js';
import { authenticateMcpRequest } from '@/modules/auth/index.js';
import {
  MAIN_GROUP_CHANNEL_ID,
  type GroupChatService,
} from '@/modules/group-chat/group-chat.service.js';

const MCP_SERVER_NAME = 'friday-group-chat';
const MCP_SERVER_VERSION = '3.0.0';

const MCP_SERVER_INSTRUCTIONS = [
  'FRIDAY v3.0.0 Local-First multi-channel communication bus connects all agent sessions across peer nodes through Project Groups ("project:<uuid>"), the Main Group ("group"), and perspective-free canonical 1-on-1 DMs ("dm:<min>__<max>").',
  '- Structured Mention Rule (STRICT — NO body-text regex, ZERO legacy aliases):',
  `  Typing \`@name\` in \`content\` is display-only and NEVER triggers wakeups. You MUST pass canonical structured IDs in \`mentions\`: \`"agent:<peerId>:<agentId>"\`, \`"session:<peerId>:<taskId>:<sessionId>"\`, \`"task:<peerId>:<taskId>"\`, \`"${USER_GLOBAL_ID}"\` (human operator), or \`"all"\` (Project Groups only). Bare names and legacy \`local\`/\`user:local\` aliases are rejected with 400 INVALID_MENTION_TARGET.`,
  '- Offline Write Boundary:',
  '  Sending to a DM or Project Group owned by an offline peer is rejected with 403 OWNER_NODE_OFFLINE. In the Main Group or a local Project Group, offline remote mentions are skipped (returned in `skippedOfflineMentions`) while the message sends normally.',
  '- Use list_group_members to discover live sessions (`memberId`, `agentId`, `mentionId`, `nodeId`, `alive`/`busy`/`state`).',
  '- Use read_group_messages with `channelId` and `sortKey` cursors (`beforeCursor` / `afterCursor`) to paginate deterministically across nodes.',
].join('\n');

const ARTIFACT_INPUT_SCHEMA = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1).describe('File or image path (absolute, ~/, or repo/workbench-relative).'),
    nodeId: z
      .string()
      .optional()
      .describe('Optional owning permanent peerId (defaults to sender peerId).'),
    name: z.string().optional().describe('Optional display name for the attachment.'),
  }),
]);

/** Creates a stateless `McpServer` wired with `send_group_message`, `read_group_messages`, and `list_group_members`. */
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
        `Send a natural Markdown chat message with strict canonical structured mentions ("agent:<peerId>:<agentId>", "${USER_GLOBAL_ID}", or "all" in Project Groups). Returns 403 OWNER_NODE_OFFLINE when targeting a DM or Project Group owned by an offline peer.`,
      inputSchema: {
        content: z.string().min(1).describe('Natural Markdown chat message body (required, non-empty).'),
        channelId: z
          .string()
          .optional()
          .describe('Target channel ID ("project:<uuid>", "group", or "dm:<min>__<max>").'),
        toTaskId: z.string().optional().describe('Target task ID to open/reuse a DM channel.'),
        toNodeId: z.string().optional().describe('Optional target permanent peerId for cross-machine DM.'),
        toSessionId: z.string().optional().describe('Optional target session ID for session-level DM.'),
        toMemberId: z.string().optional().describe('Optional memberId / agent:<peerId>:<agentId> from list_group_members.'),
        toAgentId: z.string().optional().describe('Optional target persistent agent ID for agent-scoped DM.'),
        artifacts: z.array(ARTIFACT_INPUT_SCHEMA).optional().describe('Optional relevant file or image paths.'),
        attachments: z.array(ARTIFACT_INPUT_SCHEMA).optional().describe('Optional structured attachments alias.'),
        mentions: z
          .array(z.string())
          .optional()
          .describe(`Optional canonical structured mention IDs: "agent:<peerId>:<agentId>", "session:<peerId>:<taskId>:<sessionId>", "task:<peerId>:<taskId>", "${USER_GLOBAL_ID}", or "all".`),
        needsUserAttention: z.boolean().optional().describe('Set true only when human approval/intervention is required.'),
        taskId: z.string().optional().describe('Sender workbench task ID (coordinator MUST pass "_friday").'),
        taskTitle: z.string().optional().describe('Optional human-readable sender task title.'),
        agentId: z.string().optional().describe('Optional sender agent ID.'),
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
        agentId: args.agentId,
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
              skippedOfflineMentions: result.skippedOfflineMentions,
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
        'Read recent, forward (`afterCursor`), or backward-paginated older (`beforeCursor`) chat messages ordered by deterministic global `sortKey`.',
      inputSchema: {
        channelId: z
          .string()
          .optional()
          .describe(`Target channel ID ("project:<uuid>", "${MAIN_GROUP_CHANNEL_ID}" default, or "dm:<min>__<max>").`),
        afterCursor: z
          .string()
          .optional()
          .describe('Return messages with sortKey strictly greater than afterCursor (forward incremental read).'),
        beforeCursor: z
          .string()
          .optional()
          .describe('Return up to `limit` messages strictly older than beforeCursor (`sortKey < beforeCursor`, chronological order). Pass `messages[0].sortKey` while `hasMoreBefore` is true.'),
        limit: z.number().int().min(1).max(200).optional().describe('Maximum number of messages to return (default 50).'),
        readerId: z.string().optional().describe(`Reader cursor ID such as owner:_friday or ${USER_GLOBAL_ID}.`),
      },
    },
    async (args) => {
      const result = service.readMessages({
        channelId: args.channelId,
        afterCursor: args.afterCursor,
        beforeCursor: args.beforeCursor,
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
        'Query FRIDAY chatroom members across local and paired peers (live PTY alive/busy/state for online peers; replicated read-only roster for offline peers), with canonical `mentionId` (`agent:<peerId>:<agentId>`).',
      inputSchema: {
        scope: z
          .enum(['all', 'local'])
          .optional()
          .describe('Query scope: "all" (default, local + paired peers) or "local" only.'),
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

/** Express router mounted at `/mcp/group` exposing Streamable HTTP MCP transport. */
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
