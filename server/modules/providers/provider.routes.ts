import express, { type Request, type Response } from 'express';

import { probeAvailableProviders } from '@/modules/providers/adapters/index.js';
import {
  createProviderReadinessService,
  parseProviderReadinessIdInput,
  type ProviderReadinessService,
} from '@/modules/providers/services/provider-readiness.service.js';
import { sessionConversationsSearchService } from '@/modules/providers/services/session-conversations-search.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/index.js';

export type ProviderRouterOptions = {
  readinessService?: ProviderReadinessService;
};

const SESSION_ID_PATTERN = /^[a-zA-Z0-9._-]{1,120}$/;

function readPinUserId(req: Request): number {
  const userId = Number((req as Request & { user?: { id?: unknown } }).user?.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new AppError('Authentication is required.', { code: 'UNAUTHORIZED', statusCode: 401 });
  }
  return userId;
}

const readPathParam = (value: unknown, name: string): string => {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  throw new AppError(`${name} path parameter is invalid.`, {
    code: 'INVALID_PATH_PARAMETER',
    statusCode: 400,
  });
};

const parseSessionId = (value: unknown): string => {
  const sessionId = readPathParam(value, 'sessionId').trim();
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new AppError('Invalid sessionId.', {
      code: 'INVALID_SESSION_ID',
      statusCode: 400,
    });
  }
  return sessionId;
};

const readOptionalQueryString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
};

const parseOptionalBooleanQuery = (value: unknown, name: string): boolean | undefined => {
  if (value === undefined) return undefined;
  const normalized = readOptionalQueryString(value);
  if (!normalized) return undefined;
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new AppError(`${name} must be "true" or "false".`, {
    code: 'INVALID_QUERY_PARAMETER',
    statusCode: 400,
  });
};

const parseBoundedIntegerQuery = <TDefault extends number | null>(
  value: unknown,
  name: string,
  defaultValue: TDefault,
  min: number,
  max?: number,
): number | TDefault => {
  if (value === undefined) return defaultValue;
  const normalized = readOptionalQueryString(value);
  if (!normalized) return defaultValue;
  if (!/^-?\d+$/.test(normalized)) {
    throw new AppError(`${name} must be an integer.`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }
  const parsed = Number.parseInt(normalized, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || (max !== undefined && parsed > max)) {
    throw new AppError(`${name} is out of range.`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }
  return parsed;
};

const parseSessionRenameSummary = (payload: unknown): string => {
  if (!payload || typeof payload !== 'object') {
    throw new AppError('Request body must be an object.', {
      code: 'INVALID_REQUEST_BODY',
      statusCode: 400,
    });
  }
  const summary = readOptionalQueryString((payload as Record<string, unknown>).summary);
  if (!summary) {
    throw new AppError('summary is required.', {
      code: 'SESSION_SUMMARY_REQUIRED',
      statusCode: 400,
    });
  }
  return summary;
};

const parseSessionSearchQuery = (value: unknown): string => {
  const query = readOptionalQueryString(value);
  if (!query || query.length < 2) {
    throw new AppError('Search query must be at least 2 characters.', {
      code: 'INVALID_SEARCH_QUERY',
      statusCode: 400,
    });
  }
  return query;
};

const parseSessionSearchLimit = (value: unknown): number =>
  parseBoundedIntegerQuery(value, 'limit', 50, 1, 200);

export function createProviderRouter(options: ProviderRouterOptions = {}): express.Router {
  const router = express.Router();
  const readinessService = options.readinessService ?? createProviderReadinessService();

  // ----------------- Available provider probes (v3.3.0) -----------------

  router.get(
    '/available',
    asyncHandler(async (req: Request, res: Response) => {
      const rawRefresh = readOptionalQueryString(req.query.refresh);
      const refresh = rawRefresh === '1' || rawRefresh === 'true';
      const result = await probeAvailableProviders({ refresh });
      res.json(createApiSuccessResponse(result));
    }),
  );

  // ----------------- Provider Skill / MCP Readiness Matrix (v3.6.1) -----------------

  router.get(
    '/readiness',
    asyncHandler(async (_req: Request, res: Response) => {
      const result = await readinessService.getReadiness();
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

  router.post(
    '/readiness/repair',
    asyncHandler(async (req: Request, res: Response) => {
      const rawBody = req.body;
      if (rawBody !== undefined && (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody))) {
        throw new AppError('Request body must be a JSON object.', {
          code: 'INVALID_REQUEST_BODY',
          statusCode: 400,
        });
      }
      const body = (rawBody ?? {}) as Record<string, unknown>;
      let provider;
      try {
        provider = parseProviderReadinessIdInput(body.provider);
      } catch {
        throw new AppError('provider must be one of "claude", "codex", or "agy".', {
          code: 'INVALID_PROVIDER',
          statusCode: 400,
        });
      }
      const result = await readinessService.repair({ provider });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    }),
  );

// ----------------- Live session & search routes -----------------

router.get(
  '/sessions/running',
  asyncHandler(async (_req: Request, res: Response) => {
    const sessions = await sessionsService.listRunningSessions();
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.get(
  '/sessions/recent',
  asyncHandler(async (req: Request, res: Response) => {
    const limit = parseBoundedIntegerQuery(req.query.limit, 'limit', 40, 1, 100);
    const offset = parseBoundedIntegerQuery(req.query.offset, 'offset', 0, 0);
    const page = sessionsService.listRecentSessions(limit, offset);
    res.json(createApiSuccessResponse(page));
  }),
);

router.get(
  '/sessions/archived',
  asyncHandler(async (_req: Request, res: Response) => {
    const sessions = sessionsService.listArchivedSessions();
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.get(
  '/sessions/pinned',
  asyncHandler(async (req: Request, res: Response) => {
    res.json(createApiSuccessResponse({ sessions: sessionsService.listPinnedSessions(readPinUserId(req)) }));
  }),
);

router.put(
  '/sessions/:sessionId/pin',
  asyncHandler(async (req: Request, res: Response) => {
    const userId = readPinUserId(req);
    const sessionId = parseSessionId(req.params.sessionId);
    const isPinned: unknown = req.body?.isPinned;
    if (typeof isPinned !== 'boolean') {
      throw new AppError('isPinned must be a boolean.', { code: 'INVALID_SESSION_PIN', statusCode: 400 });
    }
    const sessions = sessionsService.setSessionPinned(userId, sessionId, isPinned);
    res.json(createApiSuccessResponse({ sessions }));
  }),
);

router.get(
  '/sessions/:sessionId/provider-id',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const providerSessionId = sessionsService.getProviderSessionId(sessionId);
    res.json(createApiSuccessResponse({ sessionId: providerSessionId }));
  }),
);

router.get(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.getSessionDetailsById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.put(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const summary = parseSessionRenameSummary(req.body);
    const result = sessionsService.renameSessionById(sessionId, summary);
    res.json(createApiSuccessResponse(result));
  }),
);

router.delete(
  '/sessions/:sessionId',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const force = parseOptionalBooleanQuery(req.query.force, 'force') ?? false;
    const deletedFromDisk = parseOptionalBooleanQuery(req.query.deletedFromDisk, 'deletedFromDisk') ?? force;
    const result = await sessionsService.deleteOrArchiveSessionById(sessionId, {
      force,
      deletedFromDisk,
    });
    res.json(createApiSuccessResponse(result));
  }),
);

router.post(
  '/sessions/:sessionId/restore',
  asyncHandler(async (req: Request, res: Response) => {
    const sessionId = parseSessionId(req.params.sessionId);
    const result = sessionsService.restoreSessionById(sessionId);
    res.json(createApiSuccessResponse(result));
  }),
);

router.get('/search/sessions', asyncHandler(async (req: Request, res: Response) => {
  const query = parseSessionSearchQuery(req.query.q);
  const limit = parseSessionSearchLimit(req.query.limit);

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  const abortController = new AbortController();
  req.on('close', () => {
    closed = true;
    abortController.abort();
  });

  try {
    await sessionConversationsSearchService.search({
      query,
      limit,
      signal: abortController.signal,
      onTitleResults: (titleResults) => {
        if (!closed) {
          res.write(`event: title-results\ndata: ${JSON.stringify({ titleResults })}\n\n`);
        }
      },
      onProgress: ({ projectResult, totalMatches, scannedProjects, totalProjects }) => {
        if (closed) return;
        if (projectResult) {
          res.write(`event: result\ndata: ${JSON.stringify({ projectResult, totalMatches, scannedProjects, totalProjects })}\n\n`);
          return;
        }
        res.write(`event: progress\ndata: ${JSON.stringify({ totalMatches, scannedProjects, totalProjects })}\n\n`);
      },
    });

    if (!closed) {
      res.write('event: done\ndata: {}\n\n');
    }
  } catch (error) {
    console.error('Error searching conversations:', error);
    if (!closed) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: 'Search failed' })}\n\n`);
    }
  } finally {
    if (!closed) {
      res.end();
    }
  }
}));

  return router;
}

const defaultProviderRouter = createProviderRouter();

export default defaultProviderRouter;
