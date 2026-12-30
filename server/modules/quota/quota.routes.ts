import express, { type NextFunction, type Request, type Response } from 'express';

import {
  getOrCreateNodeToken,
  type AuthenticatedRequest,
} from '@/modules/auth/index.js';
import {
  buildQuotaSealPublicKeyResponse,
  getOrCreateProcessQuotaSealKeyPair,
  unsealQuotaSecretWithPrivateKey,
  type QuotaNodeSealKeyPair,
} from '@/modules/quota/quota.secret-envelope.js';
import type { QuotaService } from '@/modules/quota/quota.service.js';
import {
  isQuotaPoolProvider,
  isQuotaProviderId,
  QUOTA_TARGET_NODE_HEADER,
  type QuotaAccountProtocol,
  type QuotaOfficialLoginMode,
  type QuotaPoolProviderId,
  type QuotaProviderId,
  type QuotaScope,
  type QuotaWireProtocol,
} from '@/modules/quota/quota.types.js';
import {
  normalizeQuotaError,
  QuotaControlError,
} from '@/modules/quota/quota.vault-port.js';

export type QuotaRouterOptions = {
  /** Auth middleware applied to mutating account/reopen endpoints (defaults to pass-through when router is mounted behind auth). */
  writeAuthMiddleware?: express.RequestHandler;
  /** Optional local node-token resolver for signing `GET /api/quota/seal-key` proofs. */
  getNodeToken?: () => string;
  /** Optional target-exclusive X25519 keypair override (defaults to process-unique in-memory keypair). */
  getSealKeyPair?: () => QuotaNodeSealKeyPair;
  /** Optional replay cache override for deterministic tests. */
  secretReplayCache?: Map<string, number>;
  /** Optional clock override for deterministic tests. */
  now?: () => Date;
};

const VALID_PROTOCOLS = new Set<string>([
  'codex-responses',
  'claude-messages',
  'agy-openai',
  'agy-gemini-native',
]);

const VALID_WIRE_PROTOCOLS = new Set<string>(['responses', 'anthropic', 'openai', 'gemini']);
const VALID_LOGIN_MODES = new Set<string>(['auto', 'browser', 'paste_code', 'device_code']);

function parseOptionalLoginMode(raw: unknown): 'auto' | QuotaOfficialLoginMode | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!VALID_LOGIN_MODES.has(value)) {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', '不支持的官方登录模式');
  }
  return value as 'auto' | QuotaOfficialLoginMode;
}

function parseOptionalRevision(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', 'expectedRevision 必须为非负整数');
  }
  return num;
}

function parsePoolProvider(raw: unknown): QuotaPoolProviderId {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!isQuotaPoolProvider(value)) {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', '仅 Codex、AGY、Claude Code 支持账号池操作');
  }
  return value;
}

function parseOptionalProtocol(raw: unknown): QuotaAccountProtocol | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!VALID_PROTOCOLS.has(value)) {
    throw new QuotaControlError('QUOTA_PROTOCOL_INCOMPATIBLE', '不支持的接口协议类型');
  }
  return value as QuotaAccountProtocol;
}

function parseOptionalWireProtocol(raw: unknown): QuotaWireProtocol | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!VALID_WIRE_PROTOCOLS.has(value)) {
    throw new QuotaControlError('QUOTA_PROTOCOL_INCOMPATIBLE', '不支持的底层传输协议');
  }
  return value as QuotaWireProtocol;
}

function readTargetNodeFromRequest(req: Request): string {
  const headerVal = req.headers[QUOTA_TARGET_NODE_HEADER];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    return headerVal.trim();
  }
  if (typeof req.query.nodeId === 'string' && req.query.nodeId.trim()) {
    return req.query.nodeId.trim();
  }
  const body = req.body as Record<string, unknown> | undefined;
  if (body && typeof body.targetNodeId === 'string' && body.targetNodeId.trim()) {
    return body.targetNodeId.trim();
  }
  return '';
}

function sendQuotaError(
  res: Response,
  error: unknown,
  extraSecrets?: readonly (string | null | undefined)[],
): void {
  const normalized = normalizeQuotaError(error, extraSecrets);
  res.status(normalized.status).json({
    ok: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      ...(normalized.revision !== undefined ? { revision: normalized.revision } : {}),
    },
  });
}

function extractInboundApiKey(
  req: AuthenticatedRequest,
  service: QuotaService,
  options: QuotaRouterOptions,
  required: boolean,
): string | undefined {
  const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body))
    ? (req.body as Record<string, unknown>)
    : {};

  if ('apiKey' in body && body.apiKey !== undefined && body.apiKey !== null && typeof body.apiKey !== 'string') {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', 'apiKey 必须为字符串类型');
  }

  const hasRawApiKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0;
  const hasSealedEnvelope = body.encryptedApiKey !== undefined && body.encryptedApiKey !== null;
  const resolveKeyPair = options.getSealKeyPair ?? getOrCreateProcessQuotaSealKeyPair;

  // Hard security invariant: reject plaintext `apiKey` traversing X-Node-Token cross-node proxy.
  // Require v2 X25519 envelope sealed to this node's exclusive private key.
  if (req.isNodeAuth) {
    if (hasRawApiKey) {
      throw new QuotaControlError(
        'PLAINTEXT_SECRET_RELAY_FORBIDDEN',
        '禁止明文密钥经跨节点中继传输',
      );
    }
    if (hasSealedEnvelope) {
      const fullApiPath = `${req.baseUrl || '/api/quota'}${req.path}`;
      const unsealed = unsealQuotaSecretWithPrivateKey(
        body.encryptedApiKey,
        resolveKeyPair(),
        {
          targetNodeId: service.getLocalNodeId(),
          method: req.method,
          apiPath: fullApiPath,
        },
        {
          nowMs: options.now ? options.now().getTime() : Date.now(),
          replayCache: options.secretReplayCache,
        },
      );
      if (!unsealed.trim()) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '密钥不能为空');
      }
      return unsealed.trim();
    }
    if (required) {
      throw new QuotaControlError('QUOTA_INVALID_REQUEST', '必须提供密钥');
    }
    return undefined;
  }

  if (hasSealedEnvelope) {
    const fullApiPath = `${req.baseUrl || '/api/quota'}${req.path}`;
    const unsealed = unsealQuotaSecretWithPrivateKey(
      body.encryptedApiKey,
      resolveKeyPair(),
      {
        targetNodeId: service.getLocalNodeId(),
        method: req.method,
        apiPath: fullApiPath,
      },
      {
        nowMs: options.now ? options.now().getTime() : Date.now(),
        replayCache: options.secretReplayCache,
      },
    );
    return unsealed.trim() || undefined;
  }

  if (hasRawApiKey) {
    return (body.apiKey as string).trim();
  }
  if (required) {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', '必须提供 API 密钥');
  }
  return undefined;
}

/**
 * Express routes mounted at `/api/quota`:
 * - `GET /`: active-only quota + account pool snapshots
 * - `POST /accounts/capture`: capture current unmanaged login
 * - `POST /accounts`: add API account (seals secrets across remote node proxy)
 * - `PATCH /accounts/:accountId`: rename or update API settings
 * - `DELETE /accounts/:accountId`: remove local vault copy only
 * - `POST /accounts/:accountId/activate`: idempotent mutex switch
 * - `POST /sessions/reopen`: safe manual original-session reopen
 */
export function createQuotaRouter(
  service: QuotaService,
  options: QuotaRouterOptions = {},
): express.Router {
  const router = express.Router();

  const verifyTargetNode = (req: Request, res: Response, next: NextFunction): void => {
    const requestedNodeId = readTargetNodeFromRequest(req);
    const localNodeId = service.getLocalNodeId();
    if (requestedNodeId && localNodeId && requestedNodeId !== localNodeId) {
      sendQuotaError(
        res,
        new QuotaControlError(
          'NODE_TARGET_MISMATCH',
          '请求目标节点与当前执行节点不一致，已拒绝以防跨机错打',
        ),
      );
      return;
    }
    next();
  };

  const writeGuard: express.RequestHandler = options.writeAuthMiddleware
    ?? ((_req, _res, next) => next());

  router.use(verifyTargetNode);

  /** Exposes ONLY this target node's X25519 public key (private key never leaves this process). */
  router.get('/seal-key', (_req, res) => {
    try {
      const keyPair = (options.getSealKeyPair ?? getOrCreateProcessQuotaSealKeyPair)();
      const nodeToken = (options.getNodeToken ?? getOrCreateNodeToken)();
      res.setHeader('Cache-Control', 'no-store');
      res.json(
        buildQuotaSealPublicKeyResponse({
          nodeId: service.getLocalNodeId(),
          keyPair,
          nodeToken,
        }),
      );
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.get('/', async (req, res) => {
    try {
      const scope: QuotaScope = req.query.scope === 'all' ? 'all' : 'local';
      const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
      const fast = req.query.fast === '1' || req.query.fast === 'true';
      const rawProvider = typeof req.query.provider === 'string' ? req.query.provider.trim().toLowerCase() : '';
      let provider: QuotaProviderId | undefined;
      if (rawProvider) {
        if (!isQuotaProviderId(rawProvider)) {
          throw new QuotaControlError('QUOTA_INVALID_REQUEST', '不支持的引擎类型');
        }
        provider = rawProvider;
      }
      const payload = await service.getQuota({ scope, refresh, provider, fast });
      res.json(payload);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.patch('/settings', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      if (typeof body.autoSwitchOnLimit !== 'boolean') {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', 'autoSwitchOnLimit 必须为布尔值');
      }
      const expectedRevision = parseOptionalRevision(body.expectedRevision);
      const result = await service.updateSettings({
        provider,
        autoSwitchOnLimit: body.autoSwitchOnLimit,
        expectedRevision,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.post('/accounts/capture', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : undefined;
      const expectedRevision = parseOptionalRevision(body.expectedRevision);
      const result = await service.captureAccount({ provider, label, expectedRevision });
      res.status(201).json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.post('/accounts', writeGuard, async (req: AuthenticatedRequest, res) => {
    let extractedSecret: string | undefined;
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      const label = typeof body.label === 'string' ? body.label.trim() : '';
      const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
      if (!label) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '请填写账号名称');
      }
      if (!baseUrl) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '请填写接口地址');
      }
      extractedSecret = extractInboundApiKey(req, service, options, true);
      if (!extractedSecret) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '请填写 API 密钥');
      }
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
      const protocol = parseOptionalProtocol(body.protocol);
      const wireProtocol = parseOptionalWireProtocol(body.wireProtocol);
      const activate = body.activate === true;
      const expectedRevision = parseOptionalRevision(body.expectedRevision);

      const result = await service.createApiAccount({
        provider,
        kind: 'api',
        label,
        baseUrl,
        apiKey: extractedSecret,
        model,
        protocol,
        wireProtocol,
        activate,
        expectedRevision,
      });
      res.status(201).json(result);
    } catch (error) {
      sendQuotaError(res, error, [extractedSecret]);
    }
  });

  router.patch('/accounts/:accountId', writeGuard, async (req: AuthenticatedRequest, res) => {
    let extractedSecret: string | undefined;
    try {
      const accountId = typeof req.params.accountId === 'string' ? req.params.accountId.trim() : '';
      if (!accountId) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '缺少账号 ID');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      extractedSecret = extractInboundApiKey(req, service, options, false);
      const label = typeof body.label === 'string' ? body.label.trim() : undefined;
      const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : undefined;
      const model =
        body.model === null
          ? null
          : (typeof body.model === 'string' ? body.model.trim() : undefined);
      const protocol = parseOptionalProtocol(body.protocol);
      const wireProtocol = parseOptionalWireProtocol(body.wireProtocol);
      const expectedRevision = parseOptionalRevision(body.expectedRevision);

      const result = await service.updateAccount(accountId, {
        provider,
        ...(label !== undefined ? { label } : {}),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(extractedSecret !== undefined ? { apiKey: extractedSecret } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(protocol !== undefined ? { protocol } : {}),
        ...(wireProtocol !== undefined ? { wireProtocol } : {}),
        expectedRevision,
      });
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error, [extractedSecret]);
    }
  });

  router.delete('/accounts/:accountId', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const accountId = typeof req.params.accountId === 'string' ? req.params.accountId.trim() : '';
      if (!accountId) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '缺少账号 ID');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(req.query.provider ?? body.provider);
      const expectedRevision = parseOptionalRevision(req.query.expectedRevision ?? body.expectedRevision);
      const result = await service.deleteAccount({
        provider,
        accountId,
        expectedRevision,
      });
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.post('/accounts/:accountId/activate', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const accountId = typeof req.params.accountId === 'string' ? req.params.accountId.trim() : '';
      if (!accountId) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '缺少账号 ID');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      const expectedRevision = parseOptionalRevision(body.expectedRevision);
      const idempotencyKey = typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
        ? body.idempotencyKey.trim()
        : undefined;
      const result = await service.activateAccount(accountId, {
        provider,
        expectedRevision,
        idempotencyKey,
      });
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.post('/accounts/:accountId/refresh', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const accountId = typeof req.params.accountId === 'string' ? req.params.accountId.trim() : '';
      if (!accountId) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '缺少账号 ID');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      const expectedRevision = parseOptionalRevision(body.expectedRevision);
      const result = await service.refreshAccount(accountId, {
        provider,
        expectedRevision,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.post('/sessions/reopen', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      const ptyKeys = Array.isArray(body.ptyKeys)
        ? body.ptyKeys.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined;
      const agentIds = Array.isArray(body.agentIds)
        ? body.agentIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined;
      const expectedRevision = parseOptionalRevision(body.expectedRevision);
      const result = await service.reopenSessions({
        provider,
        ptyKeys,
        agentIds,
        expectedRevision,
      });
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.post('/login/start', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      const expectedRevision = parseOptionalRevision(body.expectedRevision);
      const mode = parseOptionalLoginMode(body.mode);
      const result = await service.startOfficialLogin({
        provider,
        expectedRevision,
        mode,
        isRemoteProxy: Boolean(req.isNodeAuth),
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.get('/login/:flowId', (req: AuthenticatedRequest, res) => {
    try {
      const flowId = typeof req.params.flowId === 'string' ? req.params.flowId.trim() : '';
      if (!flowId) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '缺少登录会话 ID');
      }
      const rawProvider = typeof req.query.provider === 'string' && req.query.provider.trim()
        ? parsePoolProvider(req.query.provider)
        : undefined;
      const result = service.getOfficialLoginFlow(flowId, rawProvider);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  router.post('/login/:flowId/paste', writeGuard, async (req: AuthenticatedRequest, res) => {
    let rawPaste: string | undefined;
    try {
      const flowId = typeof req.params.flowId === 'string' ? req.params.flowId.trim() : '';
      if (!flowId) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '缺少登录会话 ID');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const provider = parsePoolProvider(body.provider);
      if (typeof body.value !== 'string') {
        throw new QuotaControlError('QUOTA_LOGIN_INVALID_PASTE', '粘贴内容不能为空');
      }
      rawPaste = body.value;
      const result = await service.submitOfficialLoginPaste(flowId, {
        provider,
        value: rawPaste,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error, [rawPaste]);
    }
  });

  router.delete('/login/:flowId', writeGuard, async (req: AuthenticatedRequest, res) => {
    try {
      const flowId = typeof req.params.flowId === 'string' ? req.params.flowId.trim() : '';
      if (!flowId) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '缺少登录会话 ID');
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const rawProvider = req.query.provider ?? body.provider;
      const provider =
        rawProvider !== undefined && rawProvider !== null && rawProvider !== ''
          ? parsePoolProvider(rawProvider)
          : undefined;
      const result = await service.cancelOfficialLogin(flowId, provider);
      res.setHeader('Cache-Control', 'no-store');
      res.json(result);
    } catch (error) {
      sendQuotaError(res, error);
    }
  });

  return router;
}
