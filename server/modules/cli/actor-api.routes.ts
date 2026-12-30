import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { z } from 'zod';

import { buildCanonicalAgentKey, USER_GLOBAL_ID } from '@shared/sync-contract.js';
import {
  assertCoordinatorCaller,
  type AgentsService,
} from '@/modules/agents/index.js';
import {
  authenticateMcpRequest,
  extractMcpActorTokenFromHeaders,
  hasUntrustedForwardedFor,
  isAllowedOrigin,
  isLoopbackAddress,
  isLoopbackHostHeader,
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
} from '@/modules/group-chat/index.js';
import { SUPPORTED_AGENT_PROVIDERS } from '@/modules/providers/index.js';
import {
  PINNED_FRIDAY_TASK_ID,
  type TaskMemberBindingInput,
  type TasksService,
  type TaskStatus,
} from '@/modules/tasks/index.js';
import { AppError, asyncHandler } from '@/shared/utils.js';

export type ActorApiRouterDependencies = {
  groupChatService: GroupChatService;
  tasksService: TasksService;
  agentsService: AgentsService;
};

const TASK_STATUS_VALUES = ['todo', 'in_progress', 'in_review', 'done', 'archived'] as const;
const TASK_STATUS_SCHEMA = z.enum(TASK_STATUS_VALUES);
const TASK_PRIORITY_SCHEMA = z.enum(['low', 'medium', 'high']);
const AGENT_PROVIDER_SCHEMA = z.enum([...SUPPORTED_AGENT_PROVIDERS, 'cursor'] as const);
const AGENT_STATUS_SCHEMA = z.enum(['active', 'archived']);
const POKEDEX_ID_SCHEMA = z.number().int().min(1).max(1025);

const ARTIFACT_INPUT_SCHEMA = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1),
    nodeId: z.string().optional(),
    name: z.string().optional(),
  }),
]);

const CHAT_SEND_BODY_SCHEMA = z.object({
  content: z.string().min(1),
  channelId: z.string().optional(),
  toTaskId: z.string().optional(),
  toNodeId: z.string().optional(),
  toSessionId: z.string().optional(),
  toMemberId: z.string().optional(),
  toAgentId: z.string().optional(),
  artifacts: z.array(ARTIFACT_INPUT_SCHEMA).optional(),
  attachments: z.array(ARTIFACT_INPUT_SCHEMA).optional(),
  mentions: z.array(z.string()).optional(),
  deliveryMode: z.enum(['action', 'status']).optional(),
  needsUserAttention: z.boolean().optional(),
  taskId: z.string().optional(),
  taskTitle: z.string().optional(),
  agentId: z.string().optional(),
  sessionId: z.string().optional(),
  provider: z.string().optional(),
  senderName: z.string().optional(),
  clientMsgId: z.string().min(1).max(128).optional(),
});

const TASK_MEMBER_INPUT_SCHEMA = z.union([
  z.string().min(1),
  z.object({
    agentId: z.string().min(1),
    agentNodeId: z.string().optional(),
    memberRole: z.string().optional(),
  }),
]);

const TASK_CREATE_BODY_SCHEMA = z.object({
  id: z.string().optional(),
  title: z.string().min(1),
  parentId: z.string().nullable().optional(),
  status: TASK_STATUS_SCHEMA.optional(),
  priority: TASK_PRIORITY_SCHEMA.optional(),
  description: z.string().optional(),
  assigneeAgentId: z.string().optional(),
  assigneeNodeId: z.string().optional(),
  repos: z.array(z.string()).optional(),
  members: z.array(TASK_MEMBER_INPUT_SCHEMA).optional(),
  callerTaskId: z.string().optional(),
});

const TASK_UPDATE_BODY_SCHEMA = z.object({
  title: z.string().optional(),
  status: TASK_STATUS_SCHEMA.optional(),
  priority: TASK_PRIORITY_SCHEMA.optional(),
  description: z.string().optional(),
  assigneeAgentId: z.string().nullable().optional(),
  assigneeNodeId: z.string().nullable().optional(),
  repos: z.array(z.string()).optional(),
});

const TASK_ATTACH_ARTIFACT_BODY_SCHEMA = z.object({
  path: z.string().min(1),
  label: z.string().optional(),
});

const TASK_BIND_MEMBER_BODY_SCHEMA = z.object({
  agentId: z.string().min(1),
  agentNodeId: z.string().optional(),
  memberRole: z.string().optional(),
  callerSessionId: z.string().optional(),
});

const AGENT_CREATE_BODY_SCHEMA = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  provider: AGENT_PROVIDER_SCHEMA.optional(),
  model: z.string().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  serviceTier: z.string().nullable().optional(),
  sessionId: z.string().optional(),
  avatarPokemonId: POKEDEX_ID_SCHEMA.optional(),
  persona: z.string().optional(),
  extraInstructions: z.string().optional(),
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
    .optional(),
  callerSessionId: z.string().optional(),
});

const AGENT_UPDATE_BODY_SCHEMA = z.object({
  name: z.string().optional(),
  status: AGENT_STATUS_SCHEMA.optional(),
  avatarPokemonId: POKEDEX_ID_SCHEMA.optional(),
  everstone: z.boolean().optional(),
  provider: AGENT_PROVIDER_SCHEMA.optional(),
  sessionId: z.string().nullable().optional(),
  callerSessionId: z.string().optional(),
});

function readSingleHeader(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  }
  return '';
}

function readQueryString(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed || undefined;
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) return item.trim();
    }
  }
  return undefined;
}

function parseQueryBoolean(raw: unknown, defaultValue: boolean): boolean {
  const value = readQueryString(raw)?.toLowerCase();
  if (value === undefined) return defaultValue;
  if (value === '1' || value === 'true' || value === 'yes') return true;
  if (value === '0' || value === 'false' || value === 'no') return false;
  throw new AppError(`Invalid boolean query parameter value "${value}"`, {
    code: 'INVALID_PARAMETER',
    statusCode: 400,
  });
}

function parseQueryInt(raw: unknown, name: string, min: number, max: number): number | undefined {
  const value = readQueryString(raw);
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value)) {
    throw new AppError(`Invalid integer query parameter "${name}"`, {
      code: 'INVALID_PARAMETER',
      statusCode: 400,
    });
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new AppError(`Query parameter "${name}" must be between ${min} and ${max}`, {
      code: 'INVALID_PARAMETER',
      statusCode: 400,
    });
  }
  return parsed;
}

function parseZodBody<T>(schema: z.ZodType<T>, rawBody: unknown): T {
  const source = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {};
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathLabel = issue && issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
    throw new AppError(`Invalid request payload: ${pathLabel}${issue?.message ?? 'validation failed'}`, {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }
  return parsed.data;
}

function readRequiredPathParam(raw: unknown, name: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) {
    throw new AppError(`Missing path parameter "${name}"`, {
      code: 'INVALID_PARAMETER',
      statusCode: 400,
    });
  }
  return value;
}

function requireCallerActor(req: Request): McpActorIdentity {
  const actor = (req as AuthenticatedRequest).mcpActor;
  if (!actor) {
    throw new AppError(
      'Missing verified FRIDAY_ACTOR_TOKEN identity. Unauthenticated calls cannot access /actor/* endpoints.',
      { code: 'MISSING_ACTOR_IDENTITY', statusCode: 401 },
    );
  }
  return actor;
}

function assertNoChatActorSpoofing(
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

function assertNoCallerSessionSpoofing(
  agentsService: AgentsService,
  actor: McpActorIdentity,
  callerSessionId?: string | null,
): void {
  const cleanSessionId = typeof callerSessionId === 'string' ? callerSessionId.trim() : '';
  if (!cleanSessionId) return;
  const normalizedSessionId = cleanSessionId.toLowerCase();
  const localAgents = agentsService.repository.listAgents({ includeArchived: true });
  const sessionOwner = localAgents.find(
    (agent) =>
      agent.nodeId?.trim() === agentsService.nodeId
      && typeof agent.sessionId === 'string'
      && agent.sessionId.trim().toLowerCase() === normalizedSessionId,
  );
  if (sessionOwner && sessionOwner.id !== actor.agentId) {
    throw new AppError(
      `Actor identity mismatch: token binds "${actor.agentId}", cannot spoof callerSessionId belonging to "${sessionOwner.id}".`,
      { code: 'ACTOR_IDENTITY_MISMATCH', statusCode: 403 },
    );
  }
}

function isVerifiedActiveCoordinator(
  agentsService: AgentsService,
  actor: McpActorIdentity,
  options?: { allowTokenFallbackWhenAbsentInDb?: boolean },
): boolean {
  try {
    const localAgents = agentsService.repository.listAgents({ includeArchived: true });
    const dbRecord = localAgents.find(
      (agent) =>
        agent.id === actor.agentId
        && (!agent.nodeId || agent.nodeId.trim() === agentsService.nodeId || agent.nodeId.trim() === 'local'),
    );
    if (dbRecord) {
      return dbRecord.status === 'active' && dbRecord.isCoordinator === true;
    }
  } catch {
    // Fall through to token fallback when allowed.
  }
  return options?.allowTokenFallbackWhenAbsentInDb === true && actor.isCoordinator === true;
}

async function assertProjectAdminCaller(
  agentsService: AgentsService,
  tasksService: TasksService,
  actor: McpActorIdentity,
  taskId: string,
): Promise<void> {
  // Never allow an archived local agent (even with an old token) to mutate project memberships.
  try {
    const localAgents = agentsService.repository.listAgents({ includeArchived: true });
    const dbRecord = localAgents.find(
      (agent) =>
        agent.id === actor.agentId
        && (!agent.nodeId || agent.nodeId.trim() === agentsService.nodeId || agent.nodeId.trim() === 'local'),
    );
    if (dbRecord && dbRecord.status === 'archived') {
      throw new AppError(
        `Permission denied: archived actor "${actor.agentId}" cannot manage members of "${taskId}".`,
        { code: 'FORBIDDEN_PROJECT_ADMIN_ONLY', statusCode: 403 },
      );
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
  }

  if (isVerifiedActiveCoordinator(agentsService, actor, { allowTokenFallbackWhenAbsentInDb: true })) {
    return;
  }

  const task = await tasksService.readTask(taskId);
  const rootProject = task?.parentId ? await tasksService.readTask(task.parentId) : task;
  const candidateMembers = [...(task?.members ?? []), ...(rootProject?.members ?? [])];
  const isProjectPm = candidateMembers.some(
    (member) =>
      member.agentId === actor.agentId
      && (!member.agentNodeId || member.agentNodeId === actor.peerId || member.agentNodeId === 'local')
      && (member.memberRole ?? '').trim().toLowerCase() === 'pm',
  );
  if (isProjectPm) {
    return;
  }

  throw new AppError(
    `Permission denied: actor "${actor.agentId}" must be an active coordinator (总控) or project PM to manage members of "${taskId}".`,
    { code: 'FORBIDDEN_PROJECT_ADMIN_ONLY', statusCode: 403 },
  );
}

function normalizeTaskMemberInputs(
  rawMembers: Array<string | { agentId: string; agentNodeId?: string; memberRole?: string }> | undefined,
): TaskMemberBindingInput[] | undefined {
  if (!rawMembers) return undefined;
  return rawMembers
    .map((entry): TaskMemberBindingInput | null => {
      if (typeof entry === 'string') {
        const cleanId = entry.trim();
        return cleanId ? { agentId: cleanId } : null;
      }
      const cleanId = entry.agentId.trim();
      if (!cleanId) return null;
      return {
        agentId: cleanId,
        ...(entry.agentNodeId?.trim() ? { agentNodeId: entry.agentNodeId.trim() } : {}),
        ...(entry.memberRole?.trim() ? { memberRole: entry.memberRole.trim() } : {}),
      };
    })
    .filter((entry): entry is TaskMemberBindingInput => entry !== null);
}

/**
 * Creates the loopback `/actor/*` Express router powering the `friday` CLI (`chat` / `task` / `agent`)
 * with 100% security & behavioral parity to the legacy `/mcp/{group,tasks,agents}` servers.
 *
 * Security invariants:
 * - Direct loopback socket only, zero `X-Forwarded-For`, strict loopback `Host` (DNS-rebinding guard), strict `Origin` check.
 * - Mandatory verified `FRIDAY_ACTOR_TOKEN` (`req.mcpActor`); bare JWT / `X-Dispatch-Token` rejected with 401 `MISSING_ACTOR_IDENTITY`.
 * - Zero task deletion or agent deletion endpoints exposed.
 * - All error responses return `{ ok: false, code, error }` with `fmat1.*` tokens strictly redacted.
 */
export function createActorApiRouter(deps: ActorApiRouterDependencies): express.Router {
  const { groupChatService, tasksService, agentsService } = deps;
  const router = express.Router();

  // 1. Mark actor scope & enforce strict loopback Host, Origin, direct loopback IP, and no X-Forwarded-For.
  router.use((req: Request, res: Response, next: NextFunction) => {
    (req as AuthenticatedRequest).isActorEndpoint = true;

    const requestHost = readSingleHeader(req.headers.host);
    if (!isLoopbackHostHeader(requestHost)) {
      res.status(403).json({
        ok: false,
        code: 'HOST_FORBIDDEN',
        error: 'Loopback Host header is required for /actor/* endpoints',
      });
      return;
    }

    const origin = readSingleHeader(req.headers.origin);
    if (origin && !isAllowedOrigin(origin, { requestHost })) {
      res.status(403).json({
        ok: false,
        code: 'ORIGIN_FORBIDDEN',
        error: 'Forbidden origin',
      });
      return;
    }

    if (!isLoopbackAddress(req.socket?.remoteAddress ?? req.ip) || hasUntrustedForwardedFor(req)) {
      res.status(401).json({
        ok: false,
        code: 'ACTOR_TOKEN_FORBIDDEN',
        error: 'Actor API is restricted to direct loopback requests without X-Forwarded-For',
      });
      return;
    }

    if (!extractMcpActorTokenFromHeaders(req.headers)) {
      res.status(401).json({
        ok: false,
        code: 'MISSING_ACTOR_IDENTITY',
        error: 'Missing FRIDAY_ACTOR_TOKEN header. Unauthenticated calls cannot access /actor/* endpoints.',
      });
      return;
    }

    next();
  });

  // 2. Authenticate via shared MCP/Actor middleware (`authenticateTokenOrLocalDispatch`) and require verified `mcpActor`.
  router.use(authenticateMcpRequest);
  router.use((req: Request, res: Response, next: NextFunction) => {
    const actor = (req as AuthenticatedRequest).mcpActor;
    if (!actor) {
      res.status(401).json({
        ok: false,
        code: 'MISSING_ACTOR_IDENTITY',
        error: 'Missing FRIDAY_ACTOR_TOKEN header. Unauthenticated calls cannot access /actor/* endpoints.',
      });
      return;
    }
    next();
  });

  // 3. Parse JSON body strictly AFTER authentication.
  router.use(express.json({ limit: '2mb' }));

  // =========================================================================
  // Chat endpoints (parity with `friday-group` MCP)
  // =========================================================================

  router.post(
    '/chat/send',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const args = parseZodBody(CHAT_SEND_BODY_SCHEMA, req.body);
      const { isCoordinator } = assertNoChatActorSpoofing(actor, {
        agentId: args.agentId,
        taskId: args.taskId,
      });

      const result = await groupChatService.sendMessage({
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

      res.json({
        ok: true,
        channelId: result.channelId,
        channel: result.channel,
        message: result.message,
        deduplicated: result.deduplicated,
        channelUnreadCount: result.channelUnreadCount,
        skippedOfflineMentions: result.skippedOfflineMentions,
      });
    }),
  );

  router.get(
    '/chat/messages',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const channelId = readQueryString(req.query.channelId);
      const afterCursor = readQueryString(req.query.afterCursor);
      const beforeCursor = readQueryString(req.query.beforeCursor);
      const limit = parseQueryInt(req.query.limit, 'limit', 1, 200);
      const markRead = parseQueryBoolean(req.query.markRead, true);

      const result = groupChatService.readMessages({
        channelId,
        afterCursor,
        beforeCursor,
        limit,
        readerId: actor.actorKey,
        callerActorKey: actor.actorKey,
      });

      let finalResult = result;
      if (markRead && result.messages.length > 0) {
        const newestSortKey = result.messages[result.messages.length - 1]?.sortKey;
        if (newestSortKey) {
          const marked = groupChatService.markRead({
            channelId: result.channelId,
            readerId: actor.actorKey,
            lastReadSortKey: newestSortKey,
          });
          finalResult = {
            ...result,
            cursor: marked.cursor,
            unreadCount: marked.channelUnreadCount,
            totalUnreadCount: groupChatService.listChannelsForActor(actor.actorKey).totalUnreadCount,
          };
        }
      }

      const newestInPage =
        finalResult.messages.length > 0
          ? finalResult.messages[finalResult.messages.length - 1]!.sortKey
          : '';
      const nextAfterCursor = newestInPage || afterCursor || finalResult.latestSortKey || null;

      res.json({
        ok: true,
        ...finalResult,
        nextAfterCursor,
      });
    }),
  );

  router.get(
    '/chat/channels',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const includeArchived = parseQueryBoolean(req.query.includeArchived, false);
      const includeHidden = parseQueryBoolean(req.query.includeHidden, false);

      const result = groupChatService.listChannelsForActor(actor.actorKey);
      const channels = result.channels.filter((ch) => {
        if (!includeArchived && ch.projectStatus === 'archived') return false;
        if (!includeHidden && ch.hidden) return false;
        return true;
      });

      res.json({
        ok: true,
        actorKey: actor.actorKey,
        total: channels.length,
        totalUnreadCount: result.totalUnreadCount,
        channels,
      });
    }),
  );

  router.get(
    '/chat/members',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const channelId = readQueryString(req.query.channelId);
      const rawScope = readQueryString(req.query.scope)?.toLowerCase();
      if (rawScope !== undefined && rawScope !== 'all' && rawScope !== 'local') {
        throw new AppError(`Invalid scope "${rawScope}". Expected "local" or "all".`, {
          code: 'INVALID_PARAMETER',
          statusCode: 400,
        });
      }
      const scope: 'all' | 'local' = rawScope === 'local' ? 'local' : 'all';
      const includeOffline = parseQueryBoolean(req.query.includeOffline, false);
      const includeArchived = parseQueryBoolean(req.query.includeArchived, false);
      const includeDone = parseQueryBoolean(req.query.includeDone, false);

      let channelParticipantKeys: Set<string> | null = null;
      let channelParticipantPairs: Set<string> | null = null;
      if (channelId && channelId !== MAIN_GROUP_CHANNEL_ID) {
        // Enforce strict read ACL on target channel before inspecting its membership.
        groupChatService.readMessages({
          channelId,
          limit: 1,
          readerId: actor.actorKey,
          callerActorKey: actor.actorKey,
        });
        const channel = groupChatService.repository.getChannelById(channelId);
        if (!channel || channel.deletedAt) {
          throw new AppError(`Channel "${channelId}" not found`, {
            code: 'CHANNEL_NOT_FOUND',
            statusCode: 404,
          });
        }
        channelParticipantKeys = new Set<string>();
        channelParticipantPairs = new Set<string>();
        for (const participant of channel.participants) {
          channelParticipantKeys.add(participant.key);
          if (participant.nodeId && participant.agentId) {
            channelParticipantPairs.add(`${participant.nodeId}:${participant.agentId}`);
          }
        }
      }

      const result = await groupChatService.listMembers({
        scope,
        includeDone,
      });

      const matchesChannelFilter = (candidate: {
        mentionId?: string;
        memberId?: string;
        nodeId?: string;
        agentId?: string | null;
      }): boolean => {
        if (!channelParticipantKeys || !channelParticipantPairs) return true;
        if (candidate.mentionId && channelParticipantKeys.has(candidate.mentionId)) return true;
        if (candidate.memberId && channelParticipantKeys.has(candidate.memberId)) return true;
        if (candidate.nodeId && candidate.agentId) {
          return channelParticipantPairs.has(`${candidate.nodeId}:${candidate.agentId}`);
        }
        return false;
      };

      const enrichedMembers = result.members
        .map((member) => {
          const mentionId = member.mentionId?.trim() || (
            member.agentId?.trim()
              ? buildCanonicalAgentKey(member.nodeId, member.agentId.trim())
              : member.memberId
          );
          const dmChannelId =
            mentionId && mentionId !== actor.actorKey
              ? buildDmChannelId(actor.actorKey, mentionId)
              : null;
          const online =
            member.nodeId === groupChatService.getNodeId()
            || (typeof groupChatService.isPeerOnline === 'function'
              ? groupChatService.isPeerOnline(member.nodeId)
              : Boolean(member.alive));
          return {
            ...member,
            mentionId,
            online,
            archived: false,
            dmChannelId,
          };
        })
        .filter((member) => (includeOffline || member.online) && matchesChannelFilter(member));

      const archivedMeta = typeof groupChatService.listArchivedAgentsMeta === 'function'
        ? groupChatService.listArchivedAgentsMeta()
        : [];
      const archivedDirectory = archivedMeta
        .filter((ag) => (scope === 'local' ? ag.nodeId === groupChatService.getNodeId() : true))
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
        })
        .filter((ag) => matchesChannelFilter(ag));

      const bossEntry = {
        key: USER_GLOBAL_ID,
        mentionId: USER_GLOBAL_ID,
        role: 'user' as const,
        online: true,
        archived: false as const,
        dmChannelId: buildDmChannelId(actor.actorKey, USER_GLOBAL_ID),
      };

      const members = includeArchived ? [...enrichedMembers, ...archivedDirectory] : enrichedMembers;

      res.json({
        ...result,
        ok: true,
        channelId: channelId ?? null,
        callerActorKey: actor.actorKey,
        boss: bossEntry,
        total: members.length,
        members,
        archivedMembers: archivedDirectory,
      });
    }),
  );

  // =========================================================================
  // Tasks endpoints (parity with `friday-tasks` MCP; ZERO task deletion)
  // =========================================================================

  router.get(
    '/tasks',
    asyncHandler(async (req, res) => {
      requireCallerActor(req);
      const rawStatus = readQueryString(req.query.status);
      let status: TaskStatus | undefined;
      if (rawStatus !== undefined) {
        const parsedStatus = TASK_STATUS_SCHEMA.safeParse(rawStatus);
        if (!parsedStatus.success) {
          throw new AppError(
            `Invalid status "${rawStatus}". Expected one of: ${TASK_STATUS_VALUES.join(', ')}.`,
            { code: 'INVALID_PARAMETER', statusCode: 400 },
          );
        }
        status = parsedStatus.data;
      }

      let parentId: string | null | undefined;
      if (req.query.parentId !== undefined) {
        const rawParent = typeof req.query.parentId === 'string' ? req.query.parentId.trim() : '';
        parentId = !rawParent || rawParent.toLowerCase() === 'null' ? null : rawParent;
      }

      const assigneeAgentId = readQueryString(req.query.assigneeAgentId);
      const assigneeNodeId = readQueryString(req.query.assigneeNodeId);
      const query = readQueryString(req.query.query);
      const includeArchived = parseQueryBoolean(req.query.includeArchived, false);

      const payload = await tasksService.listTasksPayload({
        status,
        parentId,
        assigneeAgentId,
        assigneeNodeId,
        query,
        includeArchived,
      });

      res.json({
        ok: true,
        workbenchRoot: payload.workbenchRoot,
        isLegacyWorkbench: payload.isLegacyWorkbench,
        tasksRoot: payload.tasksRoot,
        agentsRoot: payload.agentsRoot,
        mountedFolders: payload.mountedFolders,
        total: payload.tasks.length,
        tasks: payload.tasks,
      });
    }),
  );

  router.get(
    '/tasks/:taskId',
    asyncHandler(async (req, res) => {
      requireCallerActor(req);
      const taskId = readRequiredPathParam(req.params.taskId, 'taskId');
      const task = await tasksService.readTask(taskId);
      if (!task) {
        throw new AppError(`Task "${taskId}" not found`, {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }
      const subtasksPayload = await tasksService.listTasksPayload({
        parentId: task.id,
        includeArchived: true,
      });
      res.json({
        ok: true,
        task,
        subtasks: subtasksPayload.tasks,
      });
    }),
  );

  router.post(
    '/tasks',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const args = parseZodBody(TASK_CREATE_BODY_SCHEMA, req.body);

      const isCoord = isVerifiedActiveCoordinator(agentsService, actor, {
        allowTokenFallbackWhenAbsentInDb: true,
      });
      const callerTaskId = args.callerTaskId?.trim() || '';
      if (callerTaskId) {
        const matchesActor =
          callerTaskId === actor.agentId
          || (isCoord && callerTaskId === PINNED_FRIDAY_TASK_ID);
        if (!matchesActor) {
          throw new AppError(
            `Actor identity mismatch: token binds "${actor.agentId}", cannot spoof callerTaskId="${callerTaskId}".`,
            { code: 'ACTOR_IDENTITY_MISMATCH', statusCode: 403 },
          );
        }
      }

      const parentId = args.parentId?.trim() || '';
      if (!isCoord && !parentId) {
        throw new AppError(
          `Worker agent "${actor.agentId}" cannot create top-level tasks; specify "parentId" to create a subtask under an existing top-level task.`,
          { code: 'PARENT_TASK_REQUIRED', statusCode: 403 },
        );
      }

      const task = await tasksService.createTask({
        id: args.id,
        title: args.title,
        parentId: parentId || undefined,
        status: args.status,
        priority: args.priority,
        description: args.description,
        assigneeAgentId: args.assigneeAgentId,
        assigneeNodeId: args.assigneeNodeId,
        repos: args.repos,
        members: normalizeTaskMemberInputs(args.members),
      });

      res.status(201).json({
        ok: true,
        task,
      });
    }),
  );

  router.patch(
    '/tasks/:taskId',
    asyncHandler(async (req, res) => {
      requireCallerActor(req);
      const taskId = readRequiredPathParam(req.params.taskId, 'taskId');
      const args = parseZodBody(TASK_UPDATE_BODY_SCHEMA, req.body);

      const hasCorePatch =
        args.title !== undefined
        || args.status !== undefined
        || args.priority !== undefined
        || args.description !== undefined
        || args.assigneeAgentId !== undefined
        || args.assigneeNodeId !== undefined
        || args.repos !== undefined;

      const task = hasCorePatch
        ? await tasksService.updateTask(taskId, {
            title: args.title,
            status: args.status,
            priority: args.priority,
            description: args.description,
            assigneeAgentId: args.assigneeAgentId,
            assigneeNodeId: args.assigneeNodeId,
            repos: args.repos,
          })
        : await tasksService.readTask(taskId);

      if (!task) {
        throw new AppError(`Task "${taskId}" not found`, {
          code: 'TASK_NOT_FOUND',
          statusCode: 404,
        });
      }

      res.json({
        ok: true,
        task,
      });
    }),
  );

  router.post(
    '/tasks/:taskId/artifacts',
    asyncHandler(async (req, res) => {
      requireCallerActor(req);
      const taskId = readRequiredPathParam(req.params.taskId, 'taskId');
      const args = parseZodBody(TASK_ATTACH_ARTIFACT_BODY_SCHEMA, req.body);

      const result = await tasksService.addArtifact(taskId, {
        path: args.path,
        label: args.label,
      });

      res.json({
        ok: true,
        artifact: result.artifact,
        task: result.task,
      });
    }),
  );

  router.post(
    '/tasks/:taskId/members',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const taskId = readRequiredPathParam(req.params.taskId, 'taskId');
      const args = parseZodBody(TASK_BIND_MEMBER_BODY_SCHEMA, req.body);

      assertNoCallerSessionSpoofing(agentsService, actor, args.callerSessionId);
      await assertProjectAdminCaller(agentsService, tasksService, actor, taskId);

      const result = await tasksService.bindTaskMember(taskId, {
        agentId: args.agentId,
        agentNodeId: args.agentNodeId,
        memberRole: args.memberRole,
      });

      res.json({
        ok: true,
        member: result.member,
        task: result.task,
      });
    }),
  );

  router.delete(
    '/tasks/:taskId/members/:agentId',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const taskId = readRequiredPathParam(req.params.taskId, 'taskId');
      const agentId = readRequiredPathParam(req.params.agentId, 'agentId');
      const rawBody = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
      const agentNodeId =
        readQueryString(req.query.agentNodeId)
        ?? (typeof rawBody.agentNodeId === 'string' && rawBody.agentNodeId.trim()
          ? rawBody.agentNodeId.trim()
          : undefined);
      const callerSessionId =
        readQueryString(req.query.callerSessionId)
        ?? (typeof rawBody.callerSessionId === 'string' && rawBody.callerSessionId.trim()
          ? rawBody.callerSessionId.trim()
          : undefined);

      assertNoCallerSessionSpoofing(agentsService, actor, callerSessionId);
      await assertProjectAdminCaller(agentsService, tasksService, actor, taskId);

      const result = await tasksService.unbindTaskMember(taskId, agentId, agentNodeId);

      res.json({
        ok: true,
        removed: result.removed,
        agentId: result.agentId,
        ...(result.agentNodeId ? { agentNodeId: result.agentNodeId } : {}),
        task: result.task,
      });
    }),
  );

  // =========================================================================
  // Agents endpoints (parity with `friday-agents` MCP; ZERO agent deletion)
  // =========================================================================

  router.get(
    '/agents',
    asyncHandler(async (req, res) => {
      requireCallerActor(req);
      const rawScope = readQueryString(req.query.scope)?.toLowerCase();
      if (rawScope !== undefined && rawScope !== 'local' && rawScope !== 'all') {
        throw new AppError(`Invalid scope "${rawScope}". Expected "local" or "all".`, {
          code: 'INVALID_PARAMETER',
          statusCode: 400,
        });
      }
      const scope: 'local' | 'all' = rawScope === 'all' ? 'all' : 'local';

      const rawStatus = readQueryString(req.query.status);
      let status: 'active' | 'archived' | undefined;
      if (rawStatus !== undefined) {
        const parsedStatus = AGENT_STATUS_SCHEMA.safeParse(rawStatus);
        if (!parsedStatus.success) {
          throw new AppError(`Invalid status "${rawStatus}". Expected "active" or "archived".`, {
            code: 'INVALID_PARAMETER',
            statusCode: 400,
          });
        }
        status = parsedStatus.data;
      }

      const query = readQueryString(req.query.query);
      const includeArchived = status === 'archived'
        ? true
        : parseQueryBoolean(req.query.includeArchived, false);

      const payload = await agentsService.listAgents({
        scope,
        query,
        includeArchived,
      });
      const filteredAgents = status
        ? payload.agents.filter((agent) => agent.status === status)
        : payload.agents;

      res.json({
        ok: true,
        total: filteredAgents.length,
        agents: filteredAgents,
        nodes: payload.nodes,
        queriedAt: payload.queriedAt,
      });
    }),
  );

  router.get(
    '/agents/:agentId',
    asyncHandler(async (req, res) => {
      requireCallerActor(req);
      const agentId = readRequiredPathParam(req.params.agentId, 'agentId');
      const agent = await agentsService.getAgent(agentId);
      if (!agent) {
        throw new AppError(`Agent "${agentId}" not found`, {
          code: 'AGENT_NOT_FOUND',
          statusCode: 404,
        });
      }
      res.json({
        ok: true,
        agent,
      });
    }),
  );

  router.post(
    '/agents',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const args = parseZodBody(AGENT_CREATE_BODY_SCHEMA, req.body);

      assertCoordinatorCaller(agentsService, args.callerSessionId, actor);

      const agent = await agentsService.createAgent({
        id: args.id,
        name: args.name,
        provider: args.provider,
        model: args.model,
        reasoningEffort: args.reasoningEffort,
        serviceTier: args.serviceTier,
        sessionId: args.sessionId,
        avatarPokemonId: args.avatarPokemonId,
        extraInstructions: args.extraInstructions ?? args.persona,
        initialProjects: args.initialProjects,
      });

      res.status(201).json({
        ok: true,
        agent,
      });
    }),
  );

  router.patch(
    '/agents/:agentId',
    asyncHandler(async (req, res) => {
      const actor = requireCallerActor(req);
      const agentId = readRequiredPathParam(req.params.agentId, 'agentId');
      const args = parseZodBody(AGENT_UPDATE_BODY_SCHEMA, req.body);

      assertNoCallerSessionSpoofing(agentsService, actor, args.callerSessionId);

      const isCoord = isVerifiedActiveCoordinator(agentsService, actor, {
        allowTokenFallbackWhenAbsentInDb: false,
      });
      if (!isCoord) {
        const isSelf = agentId === actor.agentId;
        const touchesPrivilegedField =
          args.status !== undefined
          || args.avatarPokemonId !== undefined
          || args.provider !== undefined
          || args.sessionId !== undefined;
        if (!isSelf || touchesPrivilegedField) {
          throw new AppError(
            !isSelf
              ? `Permission denied: actor "${actor.agentId}" cannot modify another agent "${agentId}".`
              : `Permission denied: actor "${actor.agentId}" cannot modify privileged agent fields (status/avatarPokemonId/provider/sessionId).`,
            { code: 'FORBIDDEN_COORDINATOR_ONLY', statusCode: 403 },
          );
        }
      }

      const agent = await agentsService.updateAgent(agentId, {
        name: args.name,
        status: args.status,
        avatarPokemonId: args.avatarPokemonId,
        everstone: args.everstone,
        provider: args.provider,
        sessionId: args.sessionId,
      });

      res.json({
        ok: true,
        agent,
      });
    }),
  );

  // Unknown `/actor/*` endpoints (including deliberately absent task/agent DELETE routes) return structured 404 JSON.
  router.use((req: Request, res: Response) => {
    res.status(404).json({
      ok: false,
      code: 'ACTOR_ENDPOINT_NOT_FOUND',
      error: redactMcpActorTokens(`Actor endpoint not found: ${req.method} ${req.originalUrl}`),
    });
  });

  // Scoped error handler returning Contract F `{ ok: false, code, error }` with strict actor-token redaction.
  router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AppError) {
      res.status(error.statusCode).json({
        ok: false,
        code: error.code || 'ACTOR_API_ERROR',
        error: redactMcpActorTokens(error.message),
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
      return;
    }

    if (
      typeof error === 'object'
      && error !== null
      && 'expose' in error
      && error.expose === true
      && 'status' in error
      && typeof error.status === 'number'
      && error.status >= 400
      && error.status < 500
      && 'type' in error
      && typeof error.type === 'string'
    ) {
      res.status(error.status).json({
        ok: false,
        code: error.type === 'entity.too.large' ? 'PAYLOAD_TOO_LARGE' : 'INVALID_REQUEST_BODY',
        error: error.type === 'entity.too.large'
          ? 'Request body is too large'
          : 'Request body could not be parsed',
      });
      return;
    }

    const rawMessage = error instanceof Error ? error.message : String(error);
    res.status(500).json({
      ok: false,
      code: 'ACTOR_API_ERROR',
      error: redactMcpActorTokens(rawMessage),
    });
  });

  return router;
}
