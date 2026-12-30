import express from 'express';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { buildCanonicalAgentKey, USER_GLOBAL_ID } from '@shared/sync-contract.js';
import {
  authenticateMcpRequest,
  redactMcpActorTokens,
  type AuthenticatedRequest,
  type McpActorIdentity,
} from '@/modules/auth/index.js';
import {
  buildDmChannelId,
  isCoordinatorAgentId,
  MAIN_GROUP_CHANNEL_ID,
  OWNER_TASK_ID,
  type GroupChatService,
} from '@/modules/group-chat/group-chat.service.js';
import { AppError } from '@/shared/utils.js';

const MCP_SERVER_NAME = 'friday-group-chat';
const MCP_SERVER_VERSION = '3.1.0';

const MCP_SERVER_INSTRUCTIONS = [
  'FRIDAY v3.1.0 Local-First multi-channel communication bus connects all agent sessions across peer nodes through Project Groups ("project:<uuid>"), the Main Group ("group"), Boss 1v1 DMs ("dm:agent:<peer>:<id>__user:global"), and Agent-to-Agent DMs ("dm:agent:<p1>:<a1>__agent:<p2>:<a2>").',
  '- Caller Identity Binding (STRICT): Your identity is cryptographically bound via FRIDAY_ACTOR_TOKEN. Passing a conflicting agentId/taskId is rejected with 403 ACTOR_IDENTITY_MISMATCH.',
  '- Channel ACL: You can only read/write the Main Group, Project Groups you are bound to, and 1v1 DMs you participate in. Use `list_my_channels` to list your visible channels and independent unread counts.',
  '- Structured Mention Rule (STRICT — NO body-text regex, ZERO legacy aliases):',
  `  Typing \`@name\` in \`content\` is display-only and NEVER triggers wakeups. You MUST pass canonical structured IDs in \`mentions\`: \`"agent:<peerId>:<agentId>"\`, \`"session:<peerId>:<taskId>:<sessionId>"\`, \`"task:<peerId>:<taskId>"\`, \`"${USER_GLOBAL_ID}"\` (human operator), or \`"all"\` (Project Groups only). Bare names and legacy \`local\`/\`user:local\` aliases are rejected with 400 INVALID_MENTION_TARGET.`,
  '- Offline Write Boundary:',
  '  Sending to a DM or Project Group whose target peer is offline is rejected with 403 OWNER_NODE_OFFLINE. Sending a DM to an archived agent is rejected with 403 AGENT_ARCHIVED.',
  '- Message Wakeup Intent (`deliveryMode`): pass `deliveryMode: "action"` (default) to wake mentioned/default targets, or `deliveryMode: "status"` for progress/sync broadcasts that persist and display normally but NEVER trigger any agent wakeup or `@` dispatch.',
  '- Use list_group_members to discover live sessions (`memberId`, `agentId`, `mentionId`, `nodeId`, `online`/`busy`/`archived`, and relative `dmChannelId`).',
  '- Use read_group_messages with `channelId` and `sortKey` cursors (`beforeCursor` / `afterCursor`) to paginate deterministically across nodes (cursor is strictly bound to your own callerActorKey).',
].join('\n');

function mcpErrorResponse(code: string, message: string, statusCode?: number) {
  return {
    isError: true as const,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({
          ok: false,
          code,
          ...(statusCode ? { statusCode } : {}),
          error: message,
        }),
      },
    ],
  };
}

function formatMcpError(error: unknown, fallbackCode = 'GROUP_CHAT_MCP_ERROR') {
  if (error instanceof AppError) {
    return mcpErrorResponse(error.code || fallbackCode, redactMcpActorTokens(error.message), error.statusCode);
  }
  return mcpErrorResponse(
    fallbackCode,
    redactMcpActorTokens(error instanceof Error ? error.message : String(error)),
    500,
  );
}

function requireCallerActor(actor: McpActorIdentity | null | undefined): McpActorIdentity {
  if (!actor) {
    throw new AppError(
      'Missing verified FRIDAY_ACTOR_TOKEN identity. Unauthenticated MCP calls cannot access chat channels.',
      { code: 'MISSING_ACTOR_IDENTITY', statusCode: 401 },
    );
  }
  return actor;
}

function assertNoActorSpoofing(
  actor: McpActorIdentity,
  args: { agentId?: string; taskId?: string },
): { isCoordinator: boolean } {
  const isCoordinator = isCoordinatorAgentId(actor.agentId, { isCoordinator: actor.isCoordinator });
  const rawAgentId = args.agentId?.trim() || '';
  if (rawAgentId && rawAgentId !== actor.agentId) {
    throw new AppError(
      `Actor identity mismatch: token binds "${actor.agentId}", cannot spoof agentId="${rawAgentId}".`,
      { code: 'ACTOR_IDENTITY_MISMATCH', statusCode: 403 },
    );
  }
  const rawTaskId = args.taskId?.trim() || '';
  if (rawTaskId) {
    const allowedTaskId =
      rawTaskId === actor.agentId
      || (isCoordinator && rawTaskId === OWNER_TASK_ID);
    if (!allowedTaskId) {
      throw new AppError(
        `Actor identity mismatch: token binds "${actor.agentId}", cannot spoof taskId="${rawTaskId}".`,
        { code: 'ACTOR_IDENTITY_MISMATCH', statusCode: 403 },
      );
    }
  }
  return { isCoordinator };
}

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

/** Creates a stateless `McpServer` wired with `send_group_message`, `read_group_messages`, `list_my_channels`, and `list_group_members`. */
export function createGroupChatMcpServer(
  service: GroupChatService,
  callerActor?: McpActorIdentity | null,
): McpServer {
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
        deliveryMode: z
          .enum(['action', 'status'])
          .optional()
          .describe('Optional wakeup intent: "action" (default, wakes mentioned/default targets) or "status" (persists & broadcasts for visibility only, NEVER triggers any agent wakeup or @ dispatch).'),
        needsUserAttention: z.boolean().optional().describe('Set true only when human approval/intervention is required.'),
        taskId: z.string().optional().describe('Sender workbench task ID (coordinator MUST pass "_friday").'),
        taskTitle: z.string().optional().describe('Optional human-readable sender task title.'),
        agentId: z.string().optional().describe('Optional sender agent ID.'),
        sessionId: z.string().optional().describe('Optional sender agent session ID.'),
        provider: z.string().optional().describe('Optional sender provider name (agy, claude, codex, etc.).'),
        senderName: z.string().optional().describe('Optional display name of the sender.'),
        clientMsgId: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe('Optional caller-supplied deduplication ID; retrying with the same clientMsgId returns the existing message with deduplicated=true.'),
      },
    },
    async (args) => {
      try {
        const actor = requireCallerActor(callerActor);
        const { isCoordinator } = assertNoActorSpoofing(actor, {
          agentId: args.agentId,
          taskId: args.taskId,
        });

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
          deliveryMode: args.deliveryMode,
          needsUserAttention: args.needsUserAttention,
          callerActorKey: actor.actorKey,
          senderType: isCoordinator ? 'owner' : 'member',
          nodeId: actor.peerId,
          agentId: actor.agentId,
          taskId: isCoordinator ? OWNER_TASK_ID : actor.agentId,
          taskTitle: args.taskTitle,
          sessionId: args.sessionId,
          provider: args.provider,
          senderName: args.senderName,
          clientMsgId: args.clientMsgId,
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
                channelUnreadCount: result.channelUnreadCount,
                skippedOfflineMentions: result.skippedOfflineMentions,
              }),
            },
          ],
        };
      } catch (error) {
        return formatMcpError(error);
      }
    },
  );

  mcpServer.registerTool(
    'read_group_messages',
    {
      title: 'Read Project-Group, Main-Group, or DM Messages',
      description:
        'Read recent, forward (`afterCursor`), or backward-paginated older (`beforeCursor`) chat messages ordered by deterministic global `sortKey`. Enforces caller ACL and binds `readerId` strictly to the authenticated caller actor.',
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
        readerId: z.string().optional().describe('Ignored in v3.1.0; server enforces authenticated callerActorKey as readerId.'),
        markRead: z
          .boolean()
          .optional()
          .describe('Advance only the authenticated caller actor read cursor to the newest returned message (default true). Never touches user:global.'),
      },
    },
    async (args) => {
      try {
        const actor = requireCallerActor(callerActor);
        const result = service.readMessages({
          channelId: args.channelId,
          afterCursor: args.afterCursor,
          beforeCursor: args.beforeCursor,
          limit: args.limit,
          readerId: actor.actorKey,
          callerActorKey: actor.actorKey,
        });

        let finalResult = result;
        if (args.markRead !== false && result.messages.length > 0) {
          const newestSortKey = result.messages[result.messages.length - 1]?.sortKey;
          if (newestSortKey) {
            const marked = service.markRead({
              channelId: result.channelId,
              readerId: actor.actorKey,
              lastReadSortKey: newestSortKey,
            });
            finalResult = {
              ...result,
              cursor: marked.cursor,
              unreadCount: marked.channelUnreadCount,
              totalUnreadCount: service.listChannelsForActor(actor.actorKey).totalUnreadCount,
            };
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(finalResult),
            },
          ],
        };
      } catch (error) {
        return formatMcpError(error);
      }
    },
  );

  mcpServer.registerTool(
    'list_my_channels',
    {
      title: 'List My Visible Chat Channels',
      description:
        'List ONLY chat channels visible to the authenticated caller agent (Main Group, joined Project Groups, and 1v1 DMs involving the caller), with independent per-actor unread counts.',
      inputSchema: {},
    },
    async () => {
      try {
        const actor = requireCallerActor(callerActor);
        const result = service.listChannelsForActor(actor.actorKey);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                actorKey: actor.actorKey,
                totalUnreadCount: result.totalUnreadCount,
                channels: result.channels,
              }),
            },
          ],
        };
      } catch (error) {
        return formatMcpError(error);
      }
    },
  );

  mcpServer.registerTool(
    'list_group_members',
    {
      title: 'List Group Members',
      description:
        'Query FRIDAY chatroom directory across local and paired/relayed peers (including `online`, `busy`, `archived` flags, `user:global` boss entry, canonical `mentionId`, and relative `dmChannelId` from the caller\'s perspective).',
      inputSchema: {
        scope: z
          .enum(['all', 'local'])
          .optional()
          .describe('Query scope: "all" (default, local + paired/relayed peers) or "local" only.'),
        includeDone: z
          .boolean()
          .optional()
          .describe('Include completed (done) tasks even when they have no alive PTY (default false).'),
        includeArchived: z
          .boolean()
          .optional()
          .describe('Include archived agents in the returned directory list with `archived: true` (default false).'),
      },
    },
    async (args) => {
      try {
        const actor = requireCallerActor(callerActor);
        const result = await service.listMembers({
          scope: args.scope ?? 'all',
          includeDone: args.includeDone ?? false,
        });

        const enrichedMembers = result.members.map((member) => {
          const mentionId = member.mentionId?.trim() || (
            member.agentId?.trim()
              ? buildCanonicalAgentKey(member.nodeId, member.agentId.trim())
              : member.memberId
          );
          const dmChannelId =
            mentionId && mentionId !== actor.actorKey
              ? buildDmChannelId(actor.actorKey, mentionId)
              : null;
          return {
            ...member,
            mentionId,
            online:
              member.nodeId === service.getNodeId()
              || (typeof service.isPeerOnline === 'function'
                ? service.isPeerOnline(member.nodeId)
                : Boolean(member.alive)),
            archived: false,
            dmChannelId,
          };
        });

        const archivedMeta = typeof service.listArchivedAgentsMeta === 'function'
          ? service.listArchivedAgentsMeta()
          : [];
        const archivedDirectory = archivedMeta
          .filter((ag) => (args.scope === 'local' ? ag.nodeId === service.getNodeId() : true))
          .map((ag) => {
            const mentionId = buildCanonicalAgentKey(ag.nodeId, ag.agentId);
            return {
              memberId: mentionId,
              mentionId,
              nodeId: ag.nodeId,
              nodeName: ag.nodeName,
              taskId: ag.agentId,
              taskTitle: ag.name,
              taskStatus: 'archived' as const,
              repos: [] as string[],
              agentId: ag.agentId,
              sessionId: null,
              sessionLabel: ag.name,
              provider: null,
              role: 'member' as const,
              mentionHandle: ag.name,
              ...(ag.avatarPokemonId !== null ? { avatarPokemonId: ag.avatarPokemonId } : {}),
              alive: false,
              online: false,
              busy: false,
              archived: true,
              state: 'unknown' as const,
              lastMessageAt: null,
              messageCount: 0,
              dmChannelId: mentionId !== actor.actorKey ? buildDmChannelId(actor.actorKey, mentionId) : null,
            };
          });

        const bossEntry = {
          key: USER_GLOBAL_ID,
          mentionId: USER_GLOBAL_ID,
          role: 'user' as const,
          online: true,
          archived: false,
          dmChannelId: buildDmChannelId(actor.actorKey, USER_GLOBAL_ID),
        };

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ...result,
                callerActorKey: actor.actorKey,
                boss: bossEntry,
                members: args.includeArchived ? [...enrichedMembers, ...archivedDirectory] : enrichedMembers,
                archivedMembers: archivedDirectory,
              }),
            },
          ],
        };
      } catch (error) {
        return formatMcpError(error);
      }
    },
  );

  return mcpServer;
}

/** Express router mounted at `/mcp/group` exposing Streamable HTTP MCP transport. */
export function createGroupChatMcpRouter(service: GroupChatService): express.Router {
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
        error: 'Missing FRIDAY_ACTOR_TOKEN header. Unauthenticated MCP calls cannot access chat channels.',
      });
      return;
    }
    next();
  });
  router.use(express.json({ limit: '2mb' }));

  router.post('/', async (req: Request, res: Response) => {
    const actor = (req as AuthenticatedRequest).mcpActor ?? null;
    const mcpServer = createGroupChatMcpServer(service, actor);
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
