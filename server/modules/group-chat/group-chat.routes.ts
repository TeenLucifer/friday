import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import express from 'express';
import type { NextFunction, Request, Response } from 'express';

import { parseGroupMessageDeliveryMode } from '@shared/group-chat-wave3-contract.js';
import {
  CHANNEL_READ_ONLY_OVERSIGHT_CODE,
  parseCanonicalDmChannelId,
  USER_GLOBAL_ID,
} from '@shared/sync-contract.js';
import {
  authenticateGroupChatRequest,
  extractMcpActorTokenFromHeaders,
  getOrCreateLocalDispatchToken,
  verifyMcpActorToken,
} from '@/modules/auth/index.js';
import { isAgentToAgentDmParticipants } from '@/modules/group-chat/dm-routing-policy.js';
import {
  GROUP_IMAGE_MIME_BY_EXT,
  MAX_GROUP_IMAGE_ATTACHMENT_BYTES,
} from '@/modules/group-chat/group-chat.attachments.js';
import {
  MAIN_GROUP_CHANNEL_ID,
  USER_READER_ID,
  type GroupChatService,
} from '@/modules/group-chat/group-chat.service.js';
import type { StoredRemoteNode } from '@/modules/nodes/index.js';
import type { SyncService } from '@/modules/sync/index.js';
import { expandHomePath, isPathInsideRoot } from '@/shared/fs-utils.js';
import { listFridayAssetDirectories } from '@/shared/index.js';
import type {
  GroupArtifactInput,
  GroupChannelRecord,
  GroupMessageSenderType,
} from '@/shared/types.js';
import { AppError, asyncHandler, readBody, readOptionalString } from '@/shared/utils.js';

const SSE_HEARTBEAT_INTERVAL_MS = 25_000;
const REMOTE_ARTIFACT_TIMEOUT_MS = 15_000;
const MAX_ARTIFACT_IMAGE_BYTES = MAX_GROUP_IMAGE_ATTACHMENT_BYTES;
const ARTIFACT_IMAGE_MIME_BY_EXT = GROUP_IMAGE_MIME_BY_EXT;

type ChannelWithAutoWakePause = GroupChannelRecord & {
  autoWakePausedAt?: string | null;
  autoWakePauseReason?: string | null;
};

type GroupChatRepositoryWithAutoWakePause = GroupChatService['repository'] & {
  setChannelAutoWakePause?: (
    channelId: string,
    pausedAt: string | null,
    reason: string | null,
  ) => ChannelWithAutoWakePause | null;
};

export type GroupChatRouterOptions = {
  workbenchRoot?: string;
  homeDir?: string;
  getRemoteNodeById?: (nodeId: string) => StoredRemoteNode | null | undefined;
  resumeChannelAutoWakeup?: (channelId: string) => { channel: ChannelWithAutoWakePause } | null;
  syncService?: Pick<SyncService, 'emitLocalOp' | 'repository'>;
};

function isAgentToAgentDmTarget(
  channelId: string | undefined,
  channelRecord: GroupChannelRecord | null | undefined,
): boolean {
  if (channelRecord) {
    return channelRecord.kind === 'dm' && isAgentToAgentDmParticipants(channelRecord.participants ?? [], channelRecord.id);
  }
  const cleanId = channelId?.trim() || '';
  if (!cleanId.startsWith('dm:')) return false;
  const parsed = parseCanonicalDmChannelId(cleanId);
  return Boolean(parsed && !parsed.includes(USER_GLOBAL_ID));
}

function readOptionalInt(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new AppError('Numeric query parameter is invalid', {
      code: 'INVALID_QUERY_PARAM',
      statusCode: 400,
    });
  }
  return Math.floor(parsed);
}

function readStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === 'string');
}

function readArtifactInputs(raw: unknown): GroupArtifactInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const results: GroupArtifactInput[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) results.push(trimmed);
      continue;
    }
    if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const rawPath = typeof obj.path === 'string' ? obj.path.trim() : '';
      if (!rawPath) continue;
      const nodeId = typeof obj.nodeId === 'string' && obj.nodeId.trim() ? obj.nodeId.trim() : undefined;
      const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : undefined;
      results.push({
        path: rawPath,
        ...(nodeId ? { nodeId } : {}),
        ...(name ? { name } : {}),
      });
    }
  }
  return results;
}

async function resolveCanonicalAllowedRoots(workbenchRoot: string, homeDir: string): Promise<{
  lexicalRoots: string[];
  realRoots: string[];
}> {
  const lexicalRoots = [
    path.resolve(workbenchRoot),
    ...listFridayAssetDirectories({ homeDir }),
    path.resolve(homeDir, '.gemini', 'antigravity-cli', 'brain'),
  ];
  const realRoots: string[] = [];
  for (const root of lexicalRoots) {
    try {
      realRoots.push(await fs.realpath(root));
    } catch {
      realRoots.push(root);
    }
  }
  return { lexicalRoots, realRoots };
}

function proxyRemoteArtifactImage(
  node: StoredRemoteNode,
  rawPath: string,
  request: Request,
  response: Response,
): Promise<void> {
  return new Promise((resolve) => {
    let targetUrl: URL;
    try {
      const parsedBase = new URL(node.url);
      const basePath = parsedBase.pathname.replace(/\/+$/, '');
      targetUrl = new URL(
        `${parsedBase.origin}${basePath}/api/group/artifact-image?path=${encodeURIComponent(rawPath)}&nodeId=${encodeURIComponent(node.peerId || node.id)}`,
      );
    } catch {
      response.status(502).json({
        success: false,
        error: { code: 'INVALID_REMOTE_NODE_URL', message: `Invalid URL configured for remote node "${node.id}"` },
      });
      resolve();
      return;
    }

    const isHttps = targetUrl.protocol === 'https:';
    const transport = isHttps ? https : http;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const upstreamReq = transport.request(
      targetUrl,
      {
        method: 'GET',
        headers: {
          'X-Node-Token': node.token,
          Accept: 'image/*',
        },
        timeout: REMOTE_ARTIFACT_TIMEOUT_MS,
        ...(isHttps ? { rejectUnauthorized: !node.insecureTls } : {}),
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        const contentType = upstreamRes.headers['content-type'];
        const contentLength = upstreamRes.headers['content-length'];
        const cacheControl = upstreamRes.headers['cache-control'];

        response.status(statusCode);
        if (typeof contentType === 'string') {
          response.setHeader('Content-Type', contentType);
        }
        if (typeof contentLength === 'string') {
          response.setHeader('Content-Length', contentLength);
        }
        if (typeof cacheControl === 'string') {
          response.setHeader('Cache-Control', cacheControl);
        } else if (statusCode === 200) {
          response.setHeader('Cache-Control', 'private, max-age=300');
        }
        response.setHeader('X-Content-Type-Options', 'nosniff');

        upstreamRes.on('end', finish);
        upstreamRes.on('error', () => {
          if (!response.headersSent) {
            response.status(502).json({
              success: false,
              error: { code: 'REMOTE_ARTIFACT_STREAM_ERROR', message: 'Failed while streaming remote image' },
            });
          } else {
            response.end();
          }
          finish();
        });
        upstreamRes.pipe(response);
      },
    );

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy(new Error('Upstream artifact request timed out'));
    });

    upstreamReq.on('error', (error: Error) => {
      if (!response.headersSent) {
        const isTimeout = /timed out/i.test(error.message);
        response.status(isTimeout ? 504 : 502).json({
          success: false,
          error: {
            code: isTimeout ? 'REMOTE_NODE_TIMEOUT' : 'REMOTE_NODE_UNREACHABLE',
            message: `Failed to fetch artifact image from remote node "${node.id}": ${error.message}`,
          },
        });
      }
      finish();
    });

    request.on('close', () => {
      if (!settled) {
        upstreamReq.destroy();
        finish();
      }
    });

    upstreamReq.end();
  });
}

/**
 * Builds the Express router mounted at `/api/group` providing multi-channel listing,
 * DM creation, message reads/posting, cursor updates, member discovery, artifact image serving,
 * and SSE notifications. Consumed by `server/modules/group-chat/index.ts`.
 */
export function createGroupChatRouter(
  service: GroupChatService,
  options: GroupChatRouterOptions = {},
): express.Router {
  const router = express.Router();
  const workbenchRoot = path.resolve(
    options.workbenchRoot ?? (process.env.WORKBENCH_ROOT || process.env.WORKSPACES_ROOT || process.cwd()),
  );
  const homeDir = path.resolve(options.homeDir ?? os.homedir());

  router.use(authenticateGroupChatRequest);
  router.use(express.json({ limit: '2mb' }));

  router.get('/artifact-image', asyncHandler(async (request, response) => {
    const rawPath = readOptionalString(request.query.path);
    if (!rawPath) {
      throw new AppError('Query parameter "path" is required', {
        code: 'INVALID_ARTIFACT_PATH',
        statusCode: 400,
      });
    }

    const requestedExt = path.extname(rawPath).toLowerCase();
    const expectedMime = ARTIFACT_IMAGE_MIME_BY_EXT[requestedExt];
    if (!expectedMime) {
      throw new AppError(`Unsupported image extension "${requestedExt || '(none)'}"`, {
        code: 'UNSUPPORTED_IMAGE_TYPE',
        statusCode: 400,
      });
    }

    const requestedNodeId = readOptionalString(request.query.nodeId) ?? service.getNodeId();
    const isLocalRequest = service.isSelfNodeId(requestedNodeId);
    if (!isLocalRequest) {
      const remoteNode = options.getRemoteNodeById?.(requestedNodeId);
      if (!remoteNode) {
        throw new AppError(`Remote node "${requestedNodeId}" not found`, {
          code: 'REMOTE_NODE_NOT_FOUND',
          statusCode: 404,
        });
      }
      await proxyRemoteArtifactImage(remoteNode, rawPath, request, response);
      return;
    }

    const expanded = expandHomePath(rawPath, homeDir);
    const candidatePath = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(workbenchRoot, expanded);

    const { lexicalRoots, realRoots } = await resolveCanonicalAllowedRoots(workbenchRoot, homeDir);
    if (!lexicalRoots.some((root) => isPathInsideRoot(candidatePath, root))) {
      throw new AppError('Image path is outside allowed workbench/artifact directories', {
        code: 'ARTIFACT_PATH_FORBIDDEN',
        statusCode: 403,
      });
    }

    let realPath: string;
    try {
      realPath = await fs.realpath(candidatePath);
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code) : '';
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new AppError('Artifact image not found', {
          code: 'ARTIFACT_NOT_FOUND',
          statusCode: 404,
        });
      }
      throw error;
    }

    if (!realRoots.some((root) => isPathInsideRoot(realPath, root))) {
      throw new AppError('Resolved image path escapes allowed workbench/artifact directories', {
        code: 'ARTIFACT_PATH_FORBIDDEN',
        statusCode: 403,
      });
    }

    const realExt = path.extname(realPath).toLowerCase();
    const mimeType = ARTIFACT_IMAGE_MIME_BY_EXT[realExt];
    if (!mimeType) {
      throw new AppError(`Resolved file extension "${realExt || '(none)'}" is not a supported image`, {
        code: 'UNSUPPORTED_IMAGE_TYPE',
        statusCode: 400,
      });
    }

    const stat = await fs.stat(realPath);
    if (!stat.isFile()) {
      throw new AppError('Artifact path is not a regular file', {
        code: 'INVALID_ARTIFACT_PATH',
        statusCode: 400,
      });
    }
    if (stat.size > MAX_ARTIFACT_IMAGE_BYTES) {
      throw new AppError(`Artifact image exceeds maximum size (${MAX_ARTIFACT_IMAGE_BYTES} bytes)`, {
        code: 'ARTIFACT_TOO_LARGE',
        statusCode: 413,
      });
    }

    response.status(200);
    response.setHeader('Content-Type', mimeType);
    response.setHeader('Content-Length', String(stat.size));
    response.setHeader('Cache-Control', 'private, max-age=300');
    response.setHeader('X-Content-Type-Options', 'nosniff');

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const stream = fsSync.createReadStream(realPath);
      stream.on('error', () => {
        if (!response.headersSent) {
          response.status(500).json({
            success: false,
            error: { code: 'ARTIFACT_READ_ERROR', message: 'Failed to read artifact image' },
          });
        } else {
          response.end();
        }
        done();
      });
      response.on('finish', done);
      response.on('close', () => {
        if (!stream.destroyed) {
          stream.destroy();
        }
        done();
      });
      stream.pipe(response);
    });
  }));

  router.get('/channels', asyncHandler(async (request, response) => {
    const payload = service.listChannels({ includeHidden: request.query.includeHidden === '1' });
    response.json(payload);
  }));

  router.patch('/channels/:channelId/avatar', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if (!('avatar' in body)) {
      throw new AppError('Request body must include "avatar" (string or null)', {
        code: 'INVALID_AVATAR',
        statusCode: 400,
      });
    }
    const result = await service.updateProjectChannelAvatar(
      String(request.params.channelId),
      body.avatar,
    );
    response.json(result);
  }));

  router.patch('/channels/:channelId/hidden', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if (typeof body.hidden !== 'boolean') {
      throw new AppError('Request body must include boolean "hidden"', {
        code: 'INVALID_HIDDEN_FLAG',
        statusCode: 400,
      });
    }
    const result = service.setChannelHidden(String(request.params.channelId), body.hidden);
    response.json(result);
  }));

  const resolveAuthorizedCallerActorKey = (request: Request, errorCode: string): string => {
    const isLocalDispatch = (request as Request & { isLocalDispatch?: boolean }).isLocalDispatch === true;
    if (!isLocalDispatch) {
      return USER_GLOBAL_ID;
    }
    const rawActorToken = extractMcpActorTokenFromHeaders(request.headers);
    const verified = rawActorToken
      ? verifyMcpActorToken(rawActorToken, getOrCreateLocalDispatchToken())
      : null;
    if (!verified) {
      throw new AppError('Authenticated user JWT or valid X-Friday-Actor-Token is required', {
        code: errorCode,
        statusCode: 403,
      });
    }
    return verified.actorKey;
  };

  router.patch('/channels/:channelId/settings', asyncHandler(async (request, response) => {
    const callerActorKey = resolveAuthorizedCallerActorKey(request, 'CHANNEL_SETTINGS_ACTOR_REQUIRED');
    const body = readBody(request);
    if (!('defaultResponder' in body)) {
      throw new AppError('Request body must include "defaultResponder" (policy string or null)', {
        code: 'INVALID_DEFAULT_RESPONDER',
        statusCode: 400,
      });
    }
    const result = service.updateChannelSettings(
      String(request.params.channelId ?? ''),
      { defaultResponder: body.defaultResponder },
      { callerActorKey },
    );
    response.status(200).json(result);
  }));

  router.get('/channels/:channelId/pending-queue', asyncHandler(async (request, response) => {
    const callerActorKey = resolveAuthorizedCallerActorKey(request, 'PENDING_QUEUE_ACTOR_REQUIRED');
    const result = service.listPendingQueue(String(request.params.channelId ?? ''), { callerActorKey });
    response.status(200).json(result);
  }));

  router.patch('/channels/:channelId/pending-queue/:queueId', asyncHandler(async (request, response) => {
    const callerActorKey = resolveAuthorizedCallerActorKey(request, 'PENDING_QUEUE_ACTOR_REQUIRED');
    const body = readBody(request);
    if (typeof body.content !== 'string') {
      throw new AppError('Request body must include string "content"', {
        code: 'INVALID_QUEUE_CONTENT',
        statusCode: 400,
      });
    }
    const result = service.updatePendingQueueItem(
      String(request.params.channelId ?? ''),
      String(request.params.queueId ?? ''),
      body.content,
      { callerActorKey },
    );
    response.status(200).json(result);
  }));

  router.delete('/channels/:channelId/pending-queue/:queueId', asyncHandler(async (request, response) => {
    const callerActorKey = resolveAuthorizedCallerActorKey(request, 'PENDING_QUEUE_ACTOR_REQUIRED');
    const result = service.deletePendingQueueItem(
      String(request.params.channelId ?? ''),
      String(request.params.queueId ?? ''),
      { callerActorKey },
    );
    response.status(200).json(result);
  }));

  router.post('/channels/:channelId/pending-queue/:queueId/steer', asyncHandler(async (request, response) => {
    const callerActorKey = resolveAuthorizedCallerActorKey(request, 'PENDING_QUEUE_ACTOR_REQUIRED');
    const result = await service.steerPendingQueueItem(
      String(request.params.channelId ?? ''),
      String(request.params.queueId ?? ''),
      { callerActorKey },
    );
    response.status(200).json(result);
  }));

  router.post('/channels/:channelId/resume-auto-wakeup', asyncHandler(async (request, response) => {
    const channelId = String(request.params.channelId ?? '').trim();
    if (!channelId) {
      throw new AppError('channelId is required', {
        code: 'INVALID_CHANNEL_ID',
        statusCode: 400,
      });
    }
    const existing = service.repository.getChannelById(channelId);
    if (!existing) {
      throw new AppError(`Channel "${channelId}" not found`, {
        code: 'CHANNEL_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (options.resumeChannelAutoWakeup) {
      options.resumeChannelAutoWakeup(channelId);
    } else {
      const repo = service.repository as GroupChatRepositoryWithAutoWakePause;
      if (typeof repo.setChannelAutoWakePause === 'function') {
        repo.setChannelAutoWakePause(channelId, null, null);
      }
      if (options.syncService) {
        const latest = service.repository.getChannelById(channelId) ?? existing;
        const rev = options.syncService.repository.getNextChannelRev(channelId);
        const nowIso = new Date().toISOString();
        options.syncService.emitLocalOp({
          domain: 'channel',
          entityKey: channelId,
          opType: 'upsert',
          payload: {
            id: latest.id,
            kind: latest.kind,
            title: latest.title,
            avatar: latest.avatar ?? null,
            projectNodeId: latest.projectNodeId ?? null,
            projectId: latest.projectId ?? null,
            projectStatus: latest.projectStatus ?? null,
            participants: latest.participants,
            autoWakePausedAt: null,
            autoWakePauseReason: null,
            autoWakeResumed: true,
            rev,
            createdAt: latest.createdAt ?? nowIso,
            updatedAt: nowIso,
          },
          suppressLiveWakeup: true,
        });
      }
    }

    const hydrated = service.listChannels().channels.find((ch) => ch.id === channelId)
      ?? service.repository.getChannelSummary(channelId, USER_READER_ID);
    const updatedChannel = hydrated
      ? { ...hydrated, autoWakePausedAt: null, autoWakePauseReason: null }
      : { ...existing, autoWakePausedAt: null, autoWakePauseReason: null };
    response.status(200).json({
      ok: true,
      channel: updatedChannel,
    });
  }));

  router.post('/channels/dm', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if ('toNodeId' in body && body.toNodeId !== undefined && body.toNodeId !== null) {
      if (typeof body.toNodeId !== 'string' || !body.toNodeId.trim()) {
        throw new AppError('toNodeId must be a valid permanent peerId', {
          code: 'INVALID_DM_TARGET',
          statusCode: 400,
        });
      }
    }
    const result = await service.ensureDmChannel({
      toTaskId: readOptionalString(body.toTaskId),
      toNodeId: readOptionalString(body.toNodeId),
      toSessionId: readOptionalString(body.toSessionId),
      toMemberId: readOptionalString(body.toMemberId),
      toAgentId: readOptionalString(body.toAgentId),
      callerActorKey: USER_GLOBAL_ID,
    });
    response.status(result.created ? 201 : 200).json(result);
  }));

  router.get('/members', asyncHandler(async (request, response) => {
    const rawScope = typeof request.query.scope === 'string' ? request.query.scope.trim().toLowerCase() : 'all';
    const scope = rawScope === 'local' ? 'local' : 'all';
    const rawIncludeDone = typeof request.query.includeDone === 'string'
      ? request.query.includeDone.trim().toLowerCase()
      : '';
    const includeDone = rawIncludeDone === 'true' || rawIncludeDone === '1';
    const timeoutMs = readOptionalInt(request.query.timeoutMs);

    const payload = await service.listMembers({
      scope,
      includeDone,
      ...(timeoutMs && timeoutMs > 0 ? { timeoutMs } : {}),
    });
    response.json(payload);
  }));

  router.get('/messages/search', asyncHandler(async (request, response) => {
    const isLocalDispatch = (request as Request & { isLocalDispatch?: boolean }).isLocalDispatch === true;
    let callerActorKey: string;
    if (isLocalDispatch) {
      const rawActorToken = extractMcpActorTokenFromHeaders(request.headers);
      const verified = rawActorToken
        ? verifyMcpActorToken(rawActorToken, getOrCreateLocalDispatchToken())
        : null;
      if (!verified) {
        throw new AppError('Authenticated user JWT or valid X-Friday-Actor-Token is required for message search', {
          code: 'SEARCH_ACTOR_REQUIRED',
          statusCode: 403,
        });
      }
      callerActorKey = verified.actorKey;
    } else {
      callerActorKey = USER_GLOBAL_ID;
    }

    const q = readOptionalString(request.query.q) ?? '';
    const channelId = readOptionalString(request.query.channelId);
    const sender = readOptionalString(request.query.sender);
    const rawKind = readOptionalString(request.query.kind)?.toLowerCase();
    const kind: 'all' | 'image' | 'file' =
      rawKind === 'image' || rawKind === 'file' ? rawKind : 'all';
    const from = readOptionalString(request.query.from);
    const to = readOptionalString(request.query.to);
    const limit = readOptionalInt(request.query.limit);
    const offset = readOptionalInt(request.query.offset);

    const payload = service.searchMessages({
      q,
      channelId,
      sender,
      kind,
      from,
      to,
      limit,
      offset,
      callerActorKey,
    });
    response.json(payload);
  }));

  router.get('/messages', asyncHandler(async (request, response) => {
    const channelId = readOptionalString(request.query.channelId) ?? MAIN_GROUP_CHANNEL_ID;
    const afterCursor = readOptionalString(request.query.afterCursor);
    const beforeCursor = readOptionalString(request.query.beforeCursor);
    const aroundMsgUid = readOptionalString(request.query.aroundMsgUid);
    const limit = readOptionalInt(request.query.limit);
    const readerId = readOptionalString(request.query.readerId) ?? USER_READER_ID;

    const payload = service.readMessages({
      channelId,
      afterCursor,
      beforeCursor,
      aroundMsgUid,
      limit,
      readerId,
    });
    response.json(payload);
  }));

  router.post('/messages', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const content = readOptionalString(body.content) ?? '';
    if (!content) {
      throw new AppError('content is required', {
        code: 'INVALID_GROUP_MESSAGE',
        statusCode: 400,
      });
    }

    const requestedChannelId = readOptionalString(body.channelId);
    const toTaskId = readOptionalString(body.toTaskId);
    const toNodeId = readOptionalString(body.toNodeId);
    const toSessionId = readOptionalString(body.toSessionId);
    const toMemberId = readOptionalString(body.toMemberId);
    const toAgentId = readOptionalString(body.toAgentId);
    const hasDmTargetParams = Boolean(toTaskId || toNodeId || toSessionId || toMemberId || toAgentId);
    const rawSenderType = readOptionalString(body.senderType);
    const isLocalDispatch = (request as Request & { isLocalDispatch?: boolean }).isLocalDispatch === true;
    const isAllowedLocalSystemMainGroup =
      isLocalDispatch
      && rawSenderType === 'system'
      && !hasDmTargetParams
      && (!requestedChannelId || requestedChannelId === MAIN_GROUP_CHANNEL_ID);

    // P0-5: HTTP browser/admin endpoint MUST NEVER trust client-supplied `senderType: 'member'|'owner'`
    // to spoof agent messages or bypass boss read-only oversight. Only local loopback `X-Dispatch-Token`
    // system notices to main `'group'` (without DM `to*` targeting) are permitted as `'system'`; all other HTTP writes are locked to `'user'`.
    const senderType: GroupMessageSenderType = isAllowedLocalSystemMainGroup ? 'system' : 'user';

    if (senderType === 'user' && requestedChannelId) {
      const targetChannel = service.repository.getChannelById(requestedChannelId);
      if (isAgentToAgentDmTarget(requestedChannelId, targetChannel)) {
        throw new AppError('Agent-to-agent DM channels are read-only oversight for the user', {
          code: CHANNEL_READ_ONLY_OVERSIGHT_CODE,
          statusCode: 403,
        });
      }
    }

    const rawDeliveryMode = 'deliveryMode' in body ? body.deliveryMode : undefined;
    const deliveryMode = parseGroupMessageDeliveryMode(rawDeliveryMode);
    if (!deliveryMode) {
      throw new AppError('Invalid deliveryMode. Expected "action" or "status".', {
        code: 'INVALID_DELIVERY_MODE',
        statusCode: 400,
      });
    }

    const result = await service.sendMessage({
      channelId: requestedChannelId,
      toTaskId,
      toNodeId,
      toSessionId,
      toMemberId,
      toAgentId,
      senderType,
      ...(senderType === 'user'
        ? {
            callerActorKey: USER_GLOBAL_ID,
          }
        : {
            senderName: readOptionalString(body.senderName),
            nodeId: readOptionalString(body.nodeId),
            nodeName: readOptionalString(body.nodeName),
            taskId: readOptionalString(body.taskId),
            taskTitle: readOptionalString(body.taskTitle),
            sessionId: readOptionalString(body.sessionId),
            provider: readOptionalString(body.provider),
          }),
      content,
      artifacts: readArtifactInputs(body.artifacts),
      attachments: readArtifactInputs(body.attachments),
      mentions: readStringArray(body.mentions),
      deliveryMode,
      needsUserAttention: body.needsUserAttention === true,
      msgUid: readOptionalString(body.msgUid),
      clientMsgId: readOptionalString(body.clientMsgId),
    });

    response.status(result.deduplicated ? 200 : 201).json(result);
  }));

  router.delete('/messages/:msgUid', asyncHandler(async (request, response) => {
    const isLocalDispatch = (request as Request & { isLocalDispatch?: boolean }).isLocalDispatch === true;
    let callerActorKey: string;
    if (isLocalDispatch) {
      const rawActorToken = extractMcpActorTokenFromHeaders(request.headers);
      const verified = rawActorToken
        ? verifyMcpActorToken(rawActorToken, getOrCreateLocalDispatchToken())
        : null;
      if (!verified) {
        throw new AppError('Authenticated user JWT or valid X-Friday-Actor-Token is required to delete a message', {
          code: 'DELETE_MESSAGE_ACTOR_REQUIRED',
          statusCode: 403,
        });
      }
      callerActorKey = verified.actorKey;
    } else {
      callerActorKey = USER_GLOBAL_ID;
    }

    const msgUid = String(request.params.msgUid ?? '').trim();
    if (!msgUid) {
      throw new AppError('msgUid is required', {
        code: 'INVALID_MSG_UID',
        statusCode: 400,
      });
    }

    const result = service.deleteMessage({
      msgUid,
      callerActorKey,
    });
    response.status(200).json(result);
  }));

  const handleChannelReadRequest = (
    channelId: string,
    readerId: string,
    lastReadSortKey?: string,
  ) => {
    if (readerId === USER_READER_ID) {
      const targetChannel = service.repository.getChannelById(channelId);
      if (isAgentToAgentDmTarget(channelId, targetChannel)) {
        // Boss read-only oversight on agent-to-agent DM: safe no-op that never mutates any cursor.
        const cursor = service.repository.getCursor(readerId, channelId);
        const totalUnreadCount = service.getUserUnreadCount();
        return {
          channelId,
          cursor,
          unreadCount: totalUnreadCount,
          channelUnreadCount: 0,
          totalUnreadCount,
          readOnlyOversight: true,
        };
      }
    }
    return service.markRead({ channelId, readerId, lastReadSortKey });
  };

  router.post('/read', asyncHandler(async (request, response) => {
    const body = readBody(request);
    if ('channelId' in body && (typeof body.channelId !== 'string' || !body.channelId.trim())) {
      throw new AppError('channelId must be a non-empty string', {
        code: 'INVALID_CHANNEL_ID',
        statusCode: 400,
      });
    }
    const channelId = readOptionalString(body.channelId) ?? MAIN_GROUP_CHANNEL_ID;
    // P0-5: HTTP browser/admin read endpoint is strictly locked to `user:global` so clients cannot mutate agent cursors.
    const readerId = USER_READER_ID;
    const lastReadSortKey = readOptionalString(body.lastReadSortKey);

    const result = handleChannelReadRequest(channelId, readerId, lastReadSortKey);
    response.json(result);
  }));

  router.post('/channels/:channelId/read', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const channelId = String(request.params.channelId ?? '').trim();
    if (!channelId) {
      throw new AppError('channelId must be a non-empty string', {
        code: 'INVALID_CHANNEL_ID',
        statusCode: 400,
      });
    }
    // P0-5: HTTP browser/admin read endpoint is strictly locked to `user:global` so clients cannot mutate agent cursors.
    const readerId = USER_READER_ID;
    const lastReadSortKey = readOptionalString(body.lastReadSortKey);

    const result = handleChannelReadRequest(channelId, readerId, lastReadSortKey);
    response.json(result);
  }));

  router.post('/focus-client', asyncHandler(async (request, response) => {
    const body = readBody(request);
    const channelId = readOptionalString(body.channelId);
    const msgUid = readOptionalString(body.msgUid);
    const sortKey = readOptionalString(body.sortKey);

    const result = service.focusConnectedClients({ channelId, msgUid, sortKey });
    response.json({
      ok: true,
      focusedExisting: result.focusedExisting,
      clientCount: result.clientCount,
    });
  }));

  router.get('/notifications/stream', (request, response) => {
    response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    response.setHeader('Cache-Control', 'no-cache, no-transform');
    response.setHeader('Connection', 'keep-alive');
    response.setHeader('X-Accel-Buffering', 'no');
    response.flushHeaders?.();

    const writeEvent = (eventName: string, data: unknown) => {
      if (response.writableEnded) return;
      response.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('connected', {
      connectedAt: new Date().toISOString(),
      unreadCount: service.getUserUnreadCount(),
      totalUnreadCount: service.getUserUnreadCount(),
    });

    const unsubscribe = service.subscribeDesktopNotifications((notification) => {
      writeEvent('notification', notification);
    });
    const unsubscribeDeleted = service.subscribeMessageDeleted((event) => {
      writeEvent('message_deleted', event);
    });

    const heartbeat = setInterval(() => {
      if (response.writableEnded) return;
      response.write(': ping\n\n');
    }, SSE_HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      unsubscribeDeleted();
    };

    request.on('close', cleanup);
    request.on('error', cleanup);
  });

  router.use((error: unknown, _request: Request, response: Response, next: NextFunction) => {
    if (error instanceof AppError) {
      response.status(error.statusCode).json({
        success: false,
        error: {
          code: error.code,
          message: error.message,
        },
      });
      return;
    }
    next(error);
  });

  return router;
}
