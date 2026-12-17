import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import express from 'express';

import {
  createNodeHttpProxyRouter,
  type NodesService,
  type StoredRemoteNode,
} from '@/modules/nodes/index.js';
import {
  buildQuotaSealPublicKeyResponse,
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
  createQuotaModule,
  createQuotaSealKeyPair,
  createQuotaService,
  inspectProviderSessions,
  normalizeQuotaError,
  QUOTA_PROXY_HOP_HEADER,
  QUOTA_TARGET_NODE_HEADER,
  QuotaControlError,
  redactQuotaSecrets,
  reopenProviderSessions,
  resolveProviderQuotaEnabled,
  sanitizeLaunchEnvPatch,
  sealQuotaSecretWithPublicKey,
  unsealQuotaSecretWithPrivateKey,
  verifyQuotaSealPublicKeyResponse,
  type QuotaAccountSummary,
  type QuotaAccountVaultPort,
  type QuotaActiveCollectorTarget,
  type QuotaCachedSnapshot,
  type QuotaCollectorContext,
  type QuotaLaunchEnvPatch,
  type QuotaPoolProviderId,
  type QuotaProviderPoolSnapshot,
  type QuotaResumeCompatibilityResult,
  type QuotaSessionsManagerDependencies,
} from '@/modules/quota/index.js';
import {
  ptySessionsMap,
  registerQuotaLaunchEnvProvider,
  spawnManagedPtyEntry,
  type PtySessionEntry,
} from '@/modules/websocket/index.js';

const FIXED_NOW = new Date('2026-12-14T16:00:00.000Z');
const SYNTH_NODE_TOKEN = 'a'.repeat(64);
const SYNTH_API_KEY = 'sk-synth-test-only-0123456789abcdef';
const SYNTH_ALT_KEY = 'sk-synth-alt-only-fedcba9876543210';

// One ephemeral loopback certificate. No private key or CA is installed on the host.
function loopbackCertificate(dir: string) {
  const key = path.join(dir, 'loopback.key');
  const cert = path.join(dir, 'loopback.crt');
  const config = path.join(dir, 'loopback.cnf');
  fs.writeFileSync(config, `[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = 127.0.0.1
[ext]
subjectAltName = IP:127.0.0.1
`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-config', config, '-keyout', key, '-out', cert], { stdio: 'ignore', windowsHide: true });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function listenServer(server: http.Server | https.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server | https.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

type SyntheticVaultRecord = {
  summary: QuotaAccountSummary;
  apiKey?: string;
  accessToken?: string;
  workspaceId?: string;
};

/**
 * Pure in-memory synthetic vault implementing `QuotaAccountVaultPort` for deterministic,
 * zero-production-credential testing of `quota-control`.
 */
function createSyntheticVault(initial?: {
  codex?: SyntheticVaultRecord[];
  agy?: SyntheticVaultRecord[];
  claude?: SyntheticVaultRecord[];
  compatCheck?: (input: {
    provider: QuotaPoolProviderId;
    sessionId: string;
    cwd: string;
    transcriptPath?: string | null;
  }) => Promise<QuotaResumeCompatibilityResult>;
  launchEnvError?: Error | null;
}) {
  const records: Record<QuotaPoolProviderId, SyntheticVaultRecord[]> = {
    codex: [...(initial?.codex ?? [])],
    agy: [...(initial?.agy ?? [])],
    claude: [...(initial?.claude ?? [])],
  };
  const revisions: Record<QuotaPoolProviderId, number> = {
    codex: 1,
    agy: 1,
    claude: 1,
  };
  const snapshotWrites: Array<{
    provider: QuotaPoolProviderId;
    accountId: string;
    identityKey: string;
    snapshot: QuotaCachedSnapshot;
  }> = [];
  let activateCalls = 0;
  let launchEnvError: Error | null = initial?.launchEnvError ?? null;

  function findActive(provider: QuotaPoolProviderId): SyntheticVaultRecord | null {
    return records[provider].find((r) => r.summary.isActive) ?? null;
  }

  function assertRevision(provider: QuotaPoolProviderId, expectedRevision?: number): void {
    if (expectedRevision !== undefined && expectedRevision !== revisions[provider]) {
      throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '版本号已过期，请刷新重试', {
        revision: revisions[provider],
      });
    }
  }

  const port: QuotaAccountVaultPort = {
    async getProviderPoolState(provider): Promise<QuotaProviderPoolSnapshot> {
      const active = findActive(provider);
      return {
        revision: revisions[provider],
        activeAccountId: active?.summary.id ?? null,
        activeIdentityKey: active?.summary.identityKey ?? null,
        activeKind: active?.summary.kind ?? null,
        currentUnmanaged: active
          ? null
          : {
              kind: 'official',
              suggestedLabel: `${provider}-unmanaged`,
              identityKey: `unmanaged-${provider}`,
              canCapture: true,
            },
        accounts: records[provider].map((r) => ({ ...r.summary })),
      };
    },

    async resolveActiveCollectorTarget(provider): Promise<QuotaActiveCollectorTarget> {
      const active = findActive(provider);
      if (!active) {
        return {
          mode: 'unconfigured',
          provider,
          revision: revisions[provider],
        };
      }
      if (active.summary.kind === 'api') {
        return {
          mode: 'api',
          provider,
          revision: revisions[provider],
          accountId: active.summary.id,
          identityKey: active.summary.identityKey,
          label: active.summary.label,
          baseUrl: active.summary.baseUrl ?? null,
          model: active.summary.model ?? null,
          protocol: active.summary.protocol ?? null,
          wireProtocol: active.summary.wireProtocol ?? null,
          apiKey: active.apiKey ?? null,
        };
      }
      return {
        mode: 'official',
        provider,
        revision: revisions[provider],
        accountId: active.summary.id,
        identityKey: active.summary.identityKey,
        label: active.summary.label,
        planLabel: active.summary.planLabel ?? null,
        workspaceId: active.workspaceId ?? null,
        accessToken: active.accessToken ?? null,
      };
    },

    getLaunchEnv(provider): QuotaLaunchEnvPatch {
      if (launchEnvError) {
        throw launchEnvError;
      }
      const active = findActive(provider);
      return {
        set: active
          ? { FRIDAY_SYNTH_ACTIVE_PROFILE: `${provider}:${active.summary.id}` }
          : {},
        unset: ['STALE_LEAKED_VAR'],
        accountId: active?.summary.id ?? null,
        identityKey: active?.summary.identityKey ?? null,
        kind: active?.summary.kind ?? null,
        model: active?.summary.model ?? null,
        revision: revisions[provider],
      };
    },

    async captureCurrentLogin(input) {
      assertRevision(input.provider, input.expectedRevision);
      revisions[input.provider] += 1;
      const id = `${input.provider}-captured-${revisions[input.provider]}`;
      const summary: QuotaAccountSummary = {
        id,
        provider: input.provider,
        kind: 'official',
        label: input.label || `官方号 ${revisions[input.provider]}`,
        identityKey: `id-${id}`,
        isActive: true,
        createdAt: FIXED_NOW.toISOString(),
        updatedAt: FIXED_NOW.toISOString(),
        lastActivatedAt: FIXED_NOW.toISOString(),
      };
      for (const rec of records[input.provider]) {
        rec.summary.isActive = false;
      }
      records[input.provider].push({ summary, accessToken: `tok-${id}` });
      return { account: { ...summary }, revision: revisions[input.provider] };
    },

    async createApiAccount(input) {
      assertRevision(input.provider, input.expectedRevision);
      if (input.baseUrl.includes('incompatible-proto.invalid')) {
        throw new QuotaControlError('QUOTA_PROTOCOL_INCOMPATIBLE', '协议不匹配，拒绝保存');
      }
      revisions[input.provider] += 1;
      const id = `${input.provider}-api-${revisions[input.provider]}`;
      const activated = Boolean(input.activate);
      if (activated) {
        for (const rec of records[input.provider]) {
          rec.summary.isActive = false;
        }
      }
      const summary: QuotaAccountSummary = {
        id,
        provider: input.provider,
        kind: 'api',
        label: input.label,
        identityKey: `api-${id}`,
        baseUrl: input.baseUrl,
        model: input.model ?? null,
        protocol: input.protocol ?? (input.provider === 'agy' ? 'agy-openai' : input.provider === 'claude' ? 'claude-messages' : 'codex-responses'),
        wireProtocol: input.wireProtocol ?? (input.provider === 'agy' ? 'openai' : null),
        secretHint: `***${input.apiKey.slice(-4)}`,
        hasSecret: true,
        isActive: activated,
        createdAt: FIXED_NOW.toISOString(),
        updatedAt: FIXED_NOW.toISOString(),
        lastActivatedAt: activated ? FIXED_NOW.toISOString() : null,
      };
      records[input.provider].push({ summary, apiKey: input.apiKey });
      return { account: { ...summary }, revision: revisions[input.provider], activated };
    },

    async updateAccount(input) {
      assertRevision(input.provider, input.expectedRevision);
      const found = records[input.provider].find((r) => r.summary.id === input.accountId);
      if (!found) {
        throw new QuotaControlError('QUOTA_ACCOUNT_NOT_FOUND', '目标账号不存在');
      }
      revisions[input.provider] += 1;
      if (input.label !== undefined) found.summary.label = input.label;
      if (input.baseUrl !== undefined) found.summary.baseUrl = input.baseUrl;
      if (input.model !== undefined) found.summary.model = input.model;
      if (input.apiKey !== undefined && input.apiKey.trim()) {
        found.apiKey = input.apiKey.trim();
        found.summary.secretHint = `***${found.apiKey.slice(-4)}`;
      }
      found.summary.updatedAt = FIXED_NOW.toISOString();
      return {
        account: { ...found.summary },
        revision: revisions[input.provider],
        isActive: found.summary.isActive,
      };
    },

    async deleteAccount(input) {
      assertRevision(input.provider, input.expectedRevision);
      const idx = records[input.provider].findIndex((r) => r.summary.id === input.accountId);
      if (idx === -1) {
        throw new QuotaControlError('QUOTA_ACCOUNT_NOT_FOUND', '目标账号不存在');
      }
      revisions[input.provider] += 1;
      records[input.provider].splice(idx, 1);
      return { deletedAccountId: input.accountId, revision: revisions[input.provider] };
    },

    async activateAccount(input) {
      assertRevision(input.provider, input.expectedRevision);
      const target = records[input.provider].find((r) => r.summary.id === input.accountId);
      if (!target) {
        throw new QuotaControlError('QUOTA_ACCOUNT_NOT_FOUND', '目标账号不存在');
      }
      activateCalls += 1;
      const prev = findActive(input.provider);
      if (prev && prev.summary.id === target.summary.id) {
        return {
          alreadyActive: true,
          previousAccountId: prev.summary.id,
          previousAccountLabel: prev.summary.label,
          activeAccount: { ...target.summary },
          revision: revisions[input.provider],
        };
      }
      if (prev) prev.summary.isActive = false;
      target.summary.isActive = true;
      revisions[input.provider] += 1;
      target.summary.lastActivatedAt = FIXED_NOW.toISOString();
      return {
        alreadyActive: false,
        previousAccountId: prev?.summary.id ?? null,
        previousAccountLabel: prev?.summary.label ?? null,
        activeAccount: { ...target.summary },
        revision: revisions[input.provider],
      };
    },

    async saveActiveQuotaSnapshot(input) {
      snapshotWrites.push(input);
      const target = records[input.provider].find((r) => r.summary.id === input.accountId);
      if (target && target.summary.identityKey === input.identityKey) {
        target.summary.cachedQuota = input.snapshot;
      }
    },

    ...(initial?.compatCheck
      ? {
          checkSessionResumeCompatibility: (input) => initial.compatCheck!(input),
        }
      : {}),
  };

  return {
    port,
    records,
    revisions,
    snapshotWrites,
    getActivateCalls: () => activateCalls,
    setLaunchEnvError: (err: Error | null) => {
      launchEnvError = err;
    },
    forceSwitchExternal(provider: QuotaPoolProviderId, accountId: string) {
      for (const rec of records[provider]) {
        rec.summary.isActive = rec.summary.id === accountId;
      }
      revisions[provider] += 1;
    },
  };
}

function makeFakePtyEntry(overrides: Partial<PtySessionEntry> & { ptyKey: string; provider: string }): PtySessionEntry {
  return {
    pty: { pid: 99999, kill: () => {}, write: () => {}, resize: () => {}, onData: () => ({ dispose: () => {} }), onExit: () => ({ dispose: () => {} }) } as unknown as PtySessionEntry['pty'],
    ws: null,
    buffer: [],
    bufferBytes: 0,
    projectPath: '/tmp/synth-workspace',
    sessionId: 'sess-default',
    providerSessionId: 'sess-default',
    pendingClaudeSessionId: null,
    sessionIdPrefix: null,
    taskId: 'task-1',
    agentId: 'agent-1',
    createdAt: FIXED_NOW.getTime() - 60_000,
    lastOutputAt: FIXED_NOW.getTime() - 60_000,
    lastDispatchedAt: null,
    lastInjectionCompletedAt: null,
    lastClaudeStatusUpdatedAt: null,
    lastUserInputAt: null,
    hasUnsubmittedUserInput: false,
    pendingInjection: false,
    externalLockDetected: false,
    externalLockNotified: false,
    hibernating: false,
    exited: false,
    tuiStarted: true,
    onDataHooks: new Set(),
    busyStartedAt: null,
    activityBuffer: '',
    claudeColorScheme: null,
    pendingOutput: '',
    pendingOutputTimer: null,
    pendingOutputStartedAt: 0,
    cursorHiddenDuringCoalesce: false,
    lastOutputSentAt: 0,
    syncCoalescer: { push: () => {}, flush: () => {}, dispose: () => {} } as unknown as PtySessionEntry['syncCoalescer'],
    quotaAccountId: 'acc-a',
    quotaIdentityKey: 'id-a',
    quotaAccountRevision: 1,
    bypassPermissions: false,
    termCols: 100,
    termRows: 30,
    ...overrides,
  };
}

describe('Target-Exclusive X25519 Asymmetric Seal & Hub->Node Proxy Security', () => {
  it('seals/unseals v2 X25519+AES-256-GCM envelopes using target-exclusive private key and rejects wrong key, tamper, AAD mismatch, expiry, replay, and v1', () => {
    const targetKeyPair = createQuotaSealKeyPair();
    const attackerKeyPair = createQuotaSealKeyPair();
    const replayCache = new Map<string, number>();
    const nowMs = FIXED_NOW.getTime();

    const pubResp = buildQuotaSealPublicKeyResponse({
      nodeId: 'node-remote-1',
      keyPair: targetKeyPair,
      nodeToken: SYNTH_NODE_TOKEN,
    });
    const verified = verifyQuotaSealPublicKeyResponse(pubResp, {
      expectedNodeId: 'node-remote-1',
      nodeToken: SYNTH_NODE_TOKEN,
    });
    assert.equal(verified.keyId, targetKeyPair.keyId);

    // Proof fails if tampered nodeId or wrong token
    assert.throws(
      () => verifyQuotaSealPublicKeyResponse(pubResp, { expectedNodeId: 'node-other', nodeToken: SYNTH_NODE_TOKEN }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'NODE_TARGET_MISMATCH',
    );
    assert.throws(
      () => verifyQuotaSealPublicKeyResponse(pubResp, { expectedNodeId: 'node-remote-1', nodeToken: 'b'.repeat(64) }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'QUOTA_SEAL_KEY_UNAVAILABLE',
    );

    const aad = {
      targetNodeId: 'node-remote-1',
      method: 'POST',
      apiPath: '/api/quota/accounts',
      keyId: targetKeyPair.keyId,
    };

    const sealed = sealQuotaSecretWithPublicKey(SYNTH_API_KEY, verified.publicKeyBase64, aad, nowMs);
    assert.equal(sealed.alg, 'x25519-aes-256-gcm');
    assert.equal(sealed.v, 2);
    assert.ok(!JSON.stringify(sealed).includes(SYNTH_API_KEY), 'ciphertext must never contain plaintext key');

    // Different private key (e.g. eavesdropper who captured X-Node-Token + pubkey) CANNOT decrypt
    assert.throws(
      () => unsealQuotaSecretWithPrivateKey(sealed, attackerKeyPair, { targetNodeId: aad.targetNodeId, method: aad.method, apiPath: aad.apiPath }, { nowMs, replayCache }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'QUOTA_SEAL_KEY_UNAVAILABLE',
    );

    // Legacy v1 symmetric envelope MUST be rejected
    assert.throws(
      () => unsealQuotaSecretWithPrivateKey({ alg: 'aes-256-gcm', v: 1, iv: 'x', tag: 'y', ciphertext: 'z', ts: nowMs, nonce: '12345678' }, targetKeyPair, { targetNodeId: aad.targetNodeId, method: aad.method, apiPath: aad.apiPath }, { nowMs, replayCache }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'PLAINTEXT_SECRET_RELAY_FORBIDDEN',
    );

    // Wrong AAD node must fail
    assert.throws(
      () => unsealQuotaSecretWithPrivateKey(sealed, targetKeyPair, { targetNodeId: 'node-other', method: aad.method, apiPath: aad.apiPath }, { nowMs, replayCache }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'PLAINTEXT_SECRET_RELAY_FORBIDDEN',
    );

    // Expired timestamp (>5 min) must fail
    assert.throws(
      () => unsealQuotaSecretWithPrivateKey(sealed, targetKeyPair, { targetNodeId: aad.targetNodeId, method: aad.method, apiPath: aad.apiPath }, { nowMs: nowMs + 6 * 60 * 1000, replayCache }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'PLAINTEXT_SECRET_RELAY_FORBIDDEN',
    );

    // First valid unseal with target private key succeeds (case-insensitive path matching verified too)
    const plain = unsealQuotaSecretWithPrivateKey(
      sealed,
      targetKeyPair,
      { targetNodeId: aad.targetNodeId, method: aad.method, apiPath: '/API/QUOTA/ACCOUNTS' },
      { nowMs, replayCache },
    );
    assert.equal(plain, SYNTH_API_KEY);

    // Replay of exact same nonce must fail
    assert.throws(
      () => unsealQuotaSecretWithPrivateKey(sealed, targetKeyPair, { targetNodeId: aad.targetNodeId, method: aad.method, apiPath: aad.apiPath }, { nowMs, replayCache }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'PLAINTEXT_SECRET_RELAY_FORBIDDEN',
    );
  });

  it('Hub proxy seals via target X25519 pubkey, refuses downgrade when seal-key unavailable, blocks plaintext/dispatch/2-hop/non-string/uppercase bypass', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-tls-'));
    t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
    const credentials = loopbackCertificate(dir);
    const previousAgent = https.globalAgent;
    const trustedAgent = new https.Agent({ ca: credentials.cert });
    t.after(() => {
      https.globalAgent = previousAgent;
      trustedAgent.destroy();
    });
    const remoteVault = createSyntheticVault();
    const remoteKeyPair = createQuotaSealKeyPair();
    const wireCapturedBodies: string[] = [];
    let syncOpsIntercepted = 0;

    let remoteHits = 0;
    const remoteApp = express();
    remoteApp.use((req, _res, next) => {
      remoteHits++;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw) {
          wireCapturedBodies.push(raw);
          try {
            req.body = JSON.parse(raw);
          } catch {
            req.body = {};
          }
        }
        next();
      });
    });

    const remoteReplayCache = new Map<string, number>();
    const remoteQuota = createQuotaModule({
      accountVault: remoteVault.port,
      nodesService: {
        listStoredRemoteNodes: () => [],
        getSelfId: () => 'node-remote-1',
      },
      isCommandInstalled: () => true,
      fetchJson: async () => ({ statusCode: 200, body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '88.50' }] } }),
      now: () => FIXED_NOW,
      routerOptions: {
        getNodeToken: () => SYNTH_NODE_TOKEN,
        getSealKeyPair: () => remoteKeyPair,
        secretReplayCache: remoteReplayCache,
      },
    });

    remoteApp.use('/api/quota', (req, res, next) => {
      const nodeTok = req.headers['x-node-token'];
      if (nodeTok === SYNTH_NODE_TOKEN) {
        (req as express.Request & { isNodeAuth?: boolean }).isNodeAuth = true;
        next();
        return;
      }
      res.status(401).json({ error: 'unauthorized' });
    }, remoteQuota.router);

    const plainServer = http.createServer(remoteApp);
    const plainPort = await listenServer(plainServer);
    const remoteServer = https.createServer(credentials, remoteApp);
    const remotePort = await listenServer(remoteServer);

    // Dummy remote that has NO /api/quota/seal-key (simulating old/compromised node) -> must refuse downgrade!
    const noSealApp = express();
    noSealApp.all('*', (_req, res) => {
      res.status(404).json({ error: 'no seal key' });
    });
    const noSealServer = https.createServer(credentials, noSealApp);
    const noSealPort = await listenServer(noSealServer);

    const storedRemote: StoredRemoteNode = {
      id: 'node-remote-1',
      peerId: 'node-remote-1',
      name: 'Xiaoxin',
      url: `https://127.0.0.1:${remotePort}`,
      token: SYNTH_NODE_TOKEN,
      insecureTls: false,
      platform: 'linux',
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
    };
    const noSealRemote: StoredRemoteNode = {
      id: 'node-no-seal',
      peerId: 'node-no-seal',
      name: 'LegacyNode',
      url: `https://127.0.0.1:${noSealPort}`,
      token: SYNTH_NODE_TOKEN,
      insecureTls: false,
      platform: 'linux',
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
    };
    const offlineRemote: StoredRemoteNode = {
      id: 'node-offline-2',
      peerId: 'node-offline-2',
      name: 'OfflineBox',
      url: 'http://127.0.0.1:1',
      token: SYNTH_NODE_TOKEN,
      insecureTls: false,
      platform: 'linux',
      createdAt: FIXED_NOW.toISOString(),
      updatedAt: FIXED_NOW.toISOString(),
    };

    const fakeNodesService = {
      getStoredNodeById: (id: string) => {
        if (id === storedRemote.id) return storedRemote;
        if (id === noSealRemote.id) return noSealRemote;
        if (id === offlineRemote.id) return offlineRemote;
        return undefined;
      },
      markNodeStatus: () => {},
      hasLiveSyncConnection: () => false,
    } as unknown as NodesService;

    const hubApp = express();
    hubApp.use('/api/nodes/:nodeId/proxy', (req, _res, next) => {
      const authReq = req as express.Request & { isNodeAuth?: boolean; isLocalDispatch?: boolean };
      if (req.headers['x-simulate-node-auth'] === '1') {
        authReq.isNodeAuth = true;
      }
      if (req.headers['x-simulate-local-dispatch'] === '1') {
        authReq.isLocalDispatch = true;
      }
      next();
    }, createNodeHttpProxyRouter(fakeNodesService, {
      getOnSyncOpsReceived: () => () => {
        syncOpsIntercepted += 1;
      },
    }));

    const hubServer = http.createServer(hubApp);
    const hubPort = await listenServer(hubServer);

    try {
      const secureUrl = storedRemote.url;
      const accountUrl = `http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/quota/accounts`;
      const write = (method: string, body: object, suffix = '') => fetch(accountUrl + suffix, {
        method, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: 'codex', label: 'test', ...body }),
      });
      // An untrusted certificate must fail the real handshake, even though HTTPS is configured.
      const untrusted = await write('POST', { apiKey: SYNTH_API_KEY });
      assert.equal(untrusted.status, 503);
      assert.equal(remoteHits, 0);
      https.globalAgent = trustedAgent;
      for (const skip of [false, true]) {
        storedRemote.url = skip ? secureUrl : `http://127.0.0.1:${plainPort}`;
        storedRemote.insecureTls = skip;
        for (const method of ['POST', 'PATCH']) {
          for (const body of [{ apiKey: SYNTH_API_KEY }, { encryptedApiKey: { v: 2 } }]) {
            const denied = await write(method, body, method === 'PATCH' ? '/example' : '');
            assert.equal(denied.status, 503);
            const message = await denied.text();
            assert.match(message, /QUOTA_SEAL_KEY_UNAVAILABLE/);
            assert.match(message, /HTTPS/);
            assert.ok(!message.includes(SYNTH_API_KEY));
            assert.equal(remoteHits, 0, 'must not even request the seal key');
          }
        }
      }
      storedRemote.url = secureUrl;
      storedRemote.insecureTls = false;

      // 1) Normal browser -> Hub proxy -> Remote node: X25519-sealed on wire & never returned
      const createRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/quota/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [QUOTA_TARGET_NODE_HEADER]: 'node-remote-1',
        },
        body: JSON.stringify({
          provider: 'codex',
          label: 'DeepSeek 测试',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: SYNTH_API_KEY,
          model: 'deepseek-chat',
          activate: true,
        }),
      });
      assert.equal(createRes.status, 201);
      const createText = await createRes.text();
      assert.ok(!createText.includes(SYNTH_API_KEY), 'HTTP response must never echo plaintext apiKey');
      assert.equal(wireCapturedBodies.length, 1);
      assert.ok(!wireCapturedBodies[0]!.includes(SYNTH_API_KEY), 'Wire payload must NOT contain plaintext apiKey');
      assert.ok(wireCapturedBodies[0]!.includes('x25519-aes-256-gcm'), 'Wire payload must use target-exclusive X25519 envelope');
      assert.ok(remoteVault.records.codex[0]?.apiKey === SYNTH_API_KEY);
      assert.equal(syncOpsIntercepted, 0, 'Quota responses must never enter sync_ops inspection');

      // 2) Mixed-case path /api/QUOTA/ACCOUNTS (matches Express case-insensitive route) still triggers X25519 sealing (no case bypass)
      const upperRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/QUOTA/ACCOUNTS`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [QUOTA_TARGET_NODE_HEADER]: 'node-remote-1',
        },
        body: JSON.stringify({
          provider: 'claude',
          label: 'UpperCase Test',
          baseUrl: 'https://api.deepseek.com/anthropic',
          apiKey: SYNTH_ALT_KEY,
          model: 'deepseek-chat',
        }),
      });
      assert.equal(upperRes.status, 201);
      assert.ok(!wireCapturedBodies[1]!.includes(SYNTH_ALT_KEY));
      assert.ok(wireCapturedBodies[1]!.includes('x25519-aes-256-gcm'));

      const account = remoteVault.records.codex[0]!;
      const suffix = '/' + encodeURIComponent(account.summary.id);
      const rotated = await write('PATCH', { apiKey: SYNTH_ALT_KEY }, suffix);
      assert.equal(rotated.status, 200);
      assert.ok(account.apiKey === SYNTH_ALT_KEY);
      assert.ok(wireCapturedBodies[2]!.includes('x25519-aes-256-gcm'));
      assert.ok(!wireCapturedBodies[2]!.includes(SYNTH_ALT_KEY));
      for (const skip of [false, true]) {
        storedRemote.url = skip ? secureUrl : `http://127.0.0.1:${plainPort}`;
        storedRemote.insecureTls = skip;
        const before: number = remoteHits;
        assert.equal((await write('PATCH', { label: 'renamed' }, suffix)).status, 200);
        assert.equal((await write('PATCH', { label: 'blank', apiKey: '  ' }, suffix)).status, 200);
        assert.equal(remoteHits, before + 2);
        assert.equal(account.summary.label, 'blank');
        assert.ok(account.apiKey === SYNTH_ALT_KEY);
      }
      storedRemote.url = secureUrl;
      storedRemote.insecureTls = false;

      // 3) Missing seal-key on target MUST fail closed with 503 QUOTA_SEAL_KEY_UNAVAILABLE (NO plaintext downgrade!)
      const noSealRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-no-seal/proxy/api/quota/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [QUOTA_TARGET_NODE_HEADER]: 'node-no-seal',
        },
        body: JSON.stringify({
          provider: 'codex',
          label: 'MustNotDowngrade',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: SYNTH_ALT_KEY,
        }),
      });
      assert.equal(noSealRes.status, 503);
      assert.equal(((await noSealRes.json()) as { error?: { code?: string } }).error?.code, 'QUOTA_SEAL_KEY_UNAVAILABLE');

      // 4) Non-string apiKey MUST be rejected BEFORE forwarding (400 QUOTA_INVALID_REQUEST)
      const nonStrRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/quota/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [QUOTA_TARGET_NODE_HEADER]: 'node-remote-1',
        },
        body: JSON.stringify({
          provider: 'codex',
          label: 'NonStringKey',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: { secret: SYNTH_ALT_KEY },
        }),
      });
      assert.equal(nonStrRes.status, 400);
      assert.equal(((await nonStrRes.json()) as { error?: { code?: string } }).error?.code, 'QUOTA_INVALID_REQUEST');

      // 5) Local dispatch token writing via proxy MUST be rejected with 403 QUOTA_RELAY_FORBIDDEN
      const dispatchProxyRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/quota/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-simulate-local-dispatch': '1',
        },
        body: JSON.stringify({
          provider: 'codex',
          label: 'DispatchAttempt',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: SYNTH_ALT_KEY,
        }),
      });
      assert.equal(dispatchProxyRes.status, 403);
      assert.equal(((await dispatchProxyRes.json()) as { error?: { code?: string } }).error?.code, 'QUOTA_RELAY_FORBIDDEN');

      // 6) Direct plaintext apiKey over X-Node-Token to remote node MUST be hard-rejected
      const rawRelayRes = await fetch(`http://127.0.0.1:${plainPort}/api/quota/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Node-Token': SYNTH_NODE_TOKEN,
          [QUOTA_TARGET_NODE_HEADER]: 'node-remote-1',
        },
        body: JSON.stringify({
          provider: 'codex',
          label: 'Plaintext Relay Attempt',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: SYNTH_ALT_KEY,
        }),
      });
      assert.equal(rawRelayRes.status, 400);
      assert.equal(((await rawRelayRes.json()) as { error?: { code?: string } }).error?.code, 'PLAINTEXT_SECRET_RELAY_FORBIDDEN');

      // 7) 2-hop proxy relay (header or X-Node-Token into proxy) MUST be rejected with 403
      const hopRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/quota/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [QUOTA_PROXY_HOP_HEADER]: '1',
        },
        body: JSON.stringify({ provider: 'codex', label: 'Hop2', baseUrl: 'https://api.deepseek.com/v1', apiKey: SYNTH_ALT_KEY }),
      });
      assert.equal(hopRes.status, 403);
      assert.equal(((await hopRes.json()) as { error?: { code?: string } }).error?.code, 'QUOTA_RELAY_FORBIDDEN');

      const nodeAuthHopRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/quota/accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-simulate-node-auth': '1',
        },
        body: JSON.stringify({ provider: 'codex', label: 'NodeAuthHop', baseUrl: 'https://api.deepseek.com/v1', apiKey: SYNTH_ALT_KEY }),
      });
      assert.equal(nodeAuthHopRes.status, 403);
      assert.equal(((await nodeAuthHopRes.json()) as { error?: { code?: string } }).error?.code, 'QUOTA_RELAY_FORBIDDEN');

      // 8) Target node mismatch MUST be rejected with 409; offline remote returns 502 without fallback
      const mismatchRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-remote-1/proxy/api/quota`, {
        headers: { [QUOTA_TARGET_NODE_HEADER]: 'node-wrong-99' },
      });
      assert.equal(mismatchRes.status, 409);
      assert.equal(((await mismatchRes.json()) as { error?: { code?: string } }).error?.code, 'NODE_TARGET_MISMATCH');

      const offlineRes = await fetch(`http://127.0.0.1:${hubPort}/api/nodes/node-offline-2/proxy/api/quota`, {
        headers: { [QUOTA_TARGET_NODE_HEADER]: 'node-offline-2' },
      });
      assert.equal(offlineRes.status, 502);
    } finally {
      await closeServer(hubServer);
      await closeServer(plainServer);
      await closeServer(remoteServer);
      await closeServer(noSealServer);
    }
  });

  it('redacts accidental secrets in errors and preserves model while stripping secret env vars in sanitizeLaunchEnvPatch', () => {
    const redacted = redactQuotaSecrets(`Upstream failed for key ${SYNTH_API_KEY} with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc1234567890`);
    assert.ok(!redacted.includes(SYNTH_API_KEY));
    assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiJ9'));

    const normalized = normalizeQuotaError(new Error(`Rejected api_key=${SYNTH_API_KEY}`), [SYNTH_API_KEY]);
    assert.ok(!normalized.message.includes(SYNTH_API_KEY));

    const sanitized = sanitizeLaunchEnvPatch({
      set: {
        SAFE_PROFILE_MODE: 'gateway',
        OPENAI_API_KEY: SYNTH_API_KEY,
        ANTHROPIC_AUTH_TOKEN: SYNTH_ALT_KEY,
        GEMINI_API_KEY: 'AIzaSySyntheticTestKeyValue123456',
      },
      unset: ['OPENAI_API_KEY', 'ANTHROPIC_BASE_URL'],
      accountId: 'acc-1',
      identityKey: 'id-1',
      kind: 'api',
      model: '  deepseek-chat  ',
      revision: 3,
    });
    assert.deepEqual(sanitized.set, { SAFE_PROFILE_MODE: 'gateway' });
    assert.deepEqual(sanitized.unset, ['OPENAI_API_KEY', 'ANTHROPIC_BASE_URL']);
    assert.equal(sanitized.model, 'deepseek-chat');
  });
});

describe('Enabled Rules, Collector Isolation & Double-Race / Vault-Error Safeguards', () => {
  it('computes enabled accurately (unsupported != unactivated, uninstalled always folded)', () => {
    assert.equal(resolveProviderQuotaEnabled({ installed: false, status: 'ok' }), false);
    assert.equal(resolveProviderQuotaEnabled({ installed: true, status: 'unsupported' }), true);
    assert.equal(resolveProviderQuotaEnabled({ installed: true, status: 'auth_expired' }), true);
    assert.equal(resolveProviderQuotaEnabled({ installed: true, status: 'unconfigured', accountPool: null }), false);
    assert.equal(
      resolveProviderQuotaEnabled({
        installed: true,
        status: 'unconfigured',
        accountPool: { accounts: [], currentUnmanaged: null },
      }),
      false,
    );
    assert.equal(
      resolveProviderQuotaEnabled({
        installed: true,
        status: 'unconfigured',
        accountPool: {
          accounts: [],
          currentUnmanaged: {
            kind: 'official',
            suggestedLabel: '当前号',
            identityKey: 'id-live',
            canCapture: true,
          },
        },
      }),
      true,
    );
  });

  it('forbids Codex cross-identity session log fallback and isolates AGY/Claude API vs official collectors', async () => {
    let readAuthCalls = 0;
    let findSessionCalls = 0;
    const baseCtx: QuotaCollectorContext = {
      nodeId: 'node-self',
      nodeName: 'MacTest',
      platform: 'darwin',
      homeDir: '/mock-home',
      now: () => FIXED_NOW,
      isCommandInstalled: () => true,
      readTextFile: async (p) => {
        if (p.endsWith('auth.json')) {
          readAuthCalls += 1;
          return JSON.stringify({ tokens: { access_token: 'tok-A', account_id: 'acct-A' } });
        }
        return JSON.stringify({
          payload: {
            account_id: 'acct-A',
            rate_limits: { plan_type: 'plus', primary: { used_percent: 20, window_minutes: 300 } },
          },
        });
      },
      findRecentCodexSessionFiles: async () => {
        findSessionCalls += 1;
        return ['/mock-home/.codex/sessions/old-acct-a.jsonl'];
      },
    };

    const codexApiSnap = await collectCodexQuota({
      ...baseCtx,
      activeTarget: {
        mode: 'api',
        provider: 'codex',
        revision: 2,
        accountId: 'acc-ds',
        identityKey: 'id-ds',
        label: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: SYNTH_API_KEY,
        model: 'deepseek-chat',
      },
      fetchJson: async (url) => {
        assert.ok(url.includes('api.deepseek.com/user/balance'));
        return {
          statusCode: 200,
          body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '42.00' }] },
        };
      },
    });
    assert.equal(codexApiSnap.status, 'ok');
    assert.equal(codexApiSnap.enabled, true);
    assert.equal(codexApiSnap.balances[0]?.amount, 42);
    assert.equal(readAuthCalls, 0);
    assert.equal(findSessionCalls, 0);

    const codexOfficialBSnap = await collectCodexQuota({
      ...baseCtx,
      activeTarget: {
        mode: 'official',
        provider: 'codex',
        revision: 3,
        accountId: 'acc-b',
        identityKey: 'id-b',
        label: 'Official B',
        workspaceId: 'acct-B',
        accessToken: 'tok-B',
      },
      fetchJson: async () => ({ statusCode: 500, body: {} }),
    });
    assert.equal(codexOfficialBSnap.status, 'error');
    assert.equal(codexOfficialBSnap.groups.length, 0);

    let agyExecCalls = 0;
    const agyApiSnap = await collectAgyQuota({
      ...baseCtx,
      activeTarget: {
        mode: 'api',
        provider: 'agy',
        revision: 2,
        accountId: 'agy-api-1',
        identityKey: 'id-agy-api',
        label: 'AGY Gateway',
        baseUrl: 'https://gateway.example.invalid/v1',
        apiKey: SYNTH_API_KEY,
        protocol: 'agy-openai',
      },
      execCommand: async () => {
        agyExecCalls += 1;
        return { stdout: '{}', stderr: '' };
      },
      fetchJson: async () => ({ statusCode: 404, body: {} }),
    });
    assert.equal(agyExecCalls, 0);
    assert.equal(agyApiSnap.status, 'unsupported');
    assert.equal(agyApiSnap.enabled, true);

    let claudeFetchedUrl = '';
    const claudeOfficialSnap = await collectClaudeQuota({
      ...baseCtx,
      activeTarget: {
        mode: 'official',
        provider: 'claude',
        revision: 4,
        accountId: 'claude-off-1',
        identityKey: 'id-claude-off',
        label: 'Claude Official',
        accessToken: 'oauth-tok-official',
      },
      readTextFile: async () => JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic' } }),
      fetchJson: async (url) => {
        claudeFetchedUrl = url;
        return { statusCode: 200, body: { five_hour: { utilization: 15, resets_at: '2026-12-14T20:00:00Z' } } };
      },
    });
    assert.ok(claudeFetchedUrl.includes('api.anthropic.com/api/oauth/usage'));
    assert.equal(claudeOfficialSnap.status, 'ok');
    assert.equal(claudeOfficialSnap.groups[0]?.windows[0]?.remainingPercent, 85);
  });

  it('discards stale balance on A->B->C double race, refuses legacy fallback on vault read error, never shortcuts cross-process idempotency, and propagates getLaunchEnv errors', async () => {
    const vault = createSyntheticVault({
      codex: [
        {
          summary: {
            id: 'acc-a',
            provider: 'codex',
            kind: 'api',
            label: 'A',
            identityKey: 'id-a',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            isActive: true,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
          apiKey: 'sk-synth-a-111111111111',
        },
        {
          summary: {
            id: 'acc-b',
            provider: 'codex',
            kind: 'api',
            label: 'B',
            identityKey: 'id-b',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            isActive: false,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
          apiKey: 'sk-synth-b-222222222222',
        },
        {
          summary: {
            id: 'acc-c',
            provider: 'codex',
            kind: 'api',
            label: 'C',
            identityKey: 'id-c',
            baseUrl: 'https://api.deepseek.com/v1',
            model: 'deepseek-chat',
            isActive: false,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
          apiKey: 'sk-synth-c-333333333333',
        },
      ],
    });

    let releaseA!: () => void;
    let releaseB!: () => void;
    let aStarted!: () => void;
    let bStarted!: () => void;
    const waitAStart = new Promise<void>((r) => { aStarted = r; });
    const waitBStart = new Promise<void>((r) => { bStarted = r; });
    const blockA = new Promise<void>((r) => { releaseA = r; });
    const blockB = new Promise<void>((r) => { releaseB = r; });
    let blockedAOnce = false;
    let blockedBOnce = false;

    const service = createQuotaService({
      accountVault: vault.port,
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-self' },
      isCommandInstalled: () => true,
      now: () => FIXED_NOW,
      fetchJson: async (_url, opts) => {
        const auth = opts?.headers?.Authorization ?? '';
        if (auth.includes('sk-synth-a-')) {
          if (!blockedAOnce) {
            blockedAOnce = true;
            aStarted();
            await blockA;
          }
          return { statusCode: 200, body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '1.00' }] } };
        }
        if (auth.includes('sk-synth-b-')) {
          if (!blockedBOnce) {
            blockedBOnce = true;
            bStarted();
            await blockB;
          }
          return { statusCode: 200, body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '2.00' }] } };
        }
        return { statusCode: 200, body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '3.00' }] } };
      },
    });

    // Double race: start A -> switch externally to B -> release A so retry starts B -> switch externally to C -> release B!
    const inflight = service.getQuota({ scope: 'local', provider: 'codex', refresh: true });
    await waitAStart;
    vault.forceSwitchExternal('codex', 'acc-b');
    releaseA();
    await waitBStart;
    vault.forceSwitchExternal('codex', 'acc-c');
    releaseB();

    const raceRes = await inflight;
    const codexItem = raceRes.items[0]!;
    assert.equal(codexItem.activeAccountId, 'acc-c');
    assert.equal(codexItem.status, 'error', '2nd-attempt race MUST discard stale B body');
    assert.equal(codexItem.stale, true);
    assert.equal(codexItem.balances.length, 0, 'B balance (2.00) must NEVER be attached to C');
    assert.equal(vault.records.codex.find((r) => r.summary.id === 'acc-c')?.summary.cachedQuota, undefined);

    // Cross-process idempotency check: activate C with key, external process switches back to A, replaying C MUST hit vault (NOT memory shortcut!)
    const currentRev = vault.revisions.codex;
    await service.activateAccount('acc-c', { provider: 'codex', expectedRevision: currentRev, idempotencyKey: 'key-c' });
    vault.forceSwitchExternal('codex', 'acc-a');
    await assert.rejects(
      () => service.activateAccount('acc-c', { provider: 'codex', expectedRevision: currentRev, idempotencyKey: 'key-c' }),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'QUOTA_REVISION_CONFLICT',
    );

    // getLaunchEnv MUST propagate vault errors (never swallow to null)
    vault.setLaunchEnvError(new QuotaControlError('QUOTA_KEYRING_UNAVAILABLE', '密钥环已锁定'));
    assert.throws(
      () => service.getLaunchEnv('codex'),
      (err: unknown) => err instanceof QuotaControlError && err.code === 'QUOTA_KEYRING_UNAVAILABLE',
    );
    vault.setLaunchEnvError(null);

    // Vault read error during getQuota MUST NOT fall back to unmanaged legacy collector
    const brokenVault: QuotaAccountVaultPort = {
      ...vault.port,
      async getProviderPoolState() {
        throw new QuotaControlError('QUOTA_KEYRING_UNAVAILABLE', '密钥环不可用');
      },
    };
    let legacyReadCalled = false;
    const brokenService = createQuotaService({
      accountVault: brokenVault,
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-self' },
      isCommandInstalled: () => true,
      readTextFile: async () => {
        legacyReadCalled = true;
        return '{}';
      },
    });
    const errRes = await brokenService.getQuota({ scope: 'local', provider: 'codex', refresh: true });
    assert.equal(errRes.items[0]?.status, 'error');
    assert.equal(errRes.items[0]?.balances.length, 0);
    assert.equal(legacyReadCalled, false, 'Vault error must never fall back to unmanaged legacy files');
  });
});

describe('Honest PTY Tracking, 9 Pre-Stop Race Protections & Safe Manual Reopen', () => {
  it('applies non-secret launch env overrides, unsets stale vars, and stamps account metadata onto spawned PTYs', () => {
    const prevLeak = process.env.STALE_LEAKED_VAR;
    process.env.STALE_LEAKED_VAR = 'must-be-cleared';
    let capturedEnv: Record<string, string | undefined> | null = null;

    const unregister = registerQuotaLaunchEnvProvider((provider) => {
      assert.equal(provider, 'codex');
      return {
        set: {
          FRIDAY_QUOTA_PROFILE_TAG: 'synth-profile-b',
          OPENAI_API_KEY: SYNTH_API_KEY,
        },
        unset: ['STALE_LEAKED_VAR'],
        accountId: 'acc-b',
        identityKey: 'id-b',
        kind: 'api',
        model: 'deepseek-chat',
        revision: 7,
      };
    });

    try {
      const { sessionEntry } = spawnManagedPtyEntry({
        ptyKey: 'quota-test-pty',
        message: { type: 'init', provider: 'codex', projectPath: '/tmp' },
        resolvedProjectPath: '/tmp',
        displayProjectPath: '/tmp',
        provider: 'codex',
        sessionId: null,
        resumeSessionId: '',
        colorScheme: null,
        isLoginCommand: false,
        ws: null,
        dependencies: {
          resolveProviderSessionId: (s) => s,
          spawnPty: (_file, _args, opts) => {
            capturedEnv = (opts.env ?? {}) as Record<string, string | undefined>;
            return {
              pid: 4242,
              kill: () => {},
              write: () => {},
              resize: () => {},
              onData: () => ({ dispose: () => {} }),
              onExit: () => ({ dispose: () => {} }),
            } as unknown as PtySessionEntry['pty'];
          },
        },
      });
      ptySessionsMap.delete('quota-test-pty');
      assert.ok(capturedEnv !== null);
      const envObj = capturedEnv as Record<string, string | undefined>;
      assert.equal(envObj.FRIDAY_QUOTA_PROFILE_TAG, 'synth-profile-b');
      assert.equal(envObj.OPENAI_API_KEY, undefined);
      assert.equal(envObj.STALE_LEAKED_VAR, undefined);
      assert.equal(sessionEntry.quotaAccountId, 'acc-b');
      assert.equal(sessionEntry.quotaIdentityKey, 'id-b');
      assert.equal(sessionEntry.quotaAccountRevision, 7);
    } finally {
      unregister();
      if (prevLeak === undefined) {
        delete process.env.STALE_LEAKED_VAR;
      } else {
        process.env.STALE_LEAKED_VAR = prevLeak;
      }
    }
  });

  it('re-verifies ALL 9 mid-check state mutations before stopping old PTY, enforces per-ptyKey concurrency lock, resolves transcript fallback, and guards Codex API model', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-guard-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const transcript = path.join(dir, 'original.jsonl');
    const cli = path.join(dir, 'cli.cjs');
    fs.writeFileSync(cli, `
const cmd = process.argv.slice(2).join(' ');
if (cmd === 'debug models --bundled') console.log(JSON.stringify({ models: [{ slug: 'gpt-verified', visibility: 'list' }] }));
else if (cmd === '--no-daemon resume --help') console.log('--no-daemon -m, --model');
else process.exit(2);
`);
    const shellDependencies: QuotaSessionsManagerDependencies['shellDependencies'] = {
      resolveProviderSessionId: id => id,
      resolveCodexCommandLine: () => [process.execPath, cli],
    };
    const setTranscript = (id: string) => fs.writeFileSync(transcript,
      JSON.stringify({ type: 'session_meta', payload: { id, cwd: dir, model_provider: 'openai' } }) + '\n');
    const scenarios = [
      'becomes_busy',
      'gains_draft',
      'starts_typing',
      'external_locked',
      'rebound_agent',
      'cleared_binding',
      'replaced_pty',
      'exited_pty',
      'account_switched',
    ] as const;

    for (const scenario of scenarios) {
      const entry = makeFakePtyEntry({
        ptyKey: `pty-${scenario}`,
        provider: 'codex',
        sessionId: `sess-${scenario}`,
        providerSessionId: `sess-${scenario}`,
        agentId: `agent-${scenario}`,
      });
      const entries = new Map<string, PtySessionEntry>([[entry.ptyKey, entry]]);
      entry.projectPath = dir;
      setTranscript(entry.sessionId!);
      let checked = false;
      let busyNow = false;
      let typingNow = false;
      let agentSessionId: string | null = entry.sessionId;
      let currentRevision = 2;
      let stopCalls = 0;

      const vault = createSyntheticVault({
        codex: [
          {
            summary: {
              id: 'acc-b',
              provider: 'codex',
              kind: 'api',
              label: 'B',
              identityKey: 'id-b',
              model: 'deepseek-chat',
              isActive: true,
              createdAt: FIXED_NOW.toISOString(),
              updatedAt: FIXED_NOW.toISOString(),
            },
            apiKey: SYNTH_API_KEY,
          },
        ],
        compatCheck: async () => {
          checked = true;
          if (scenario === 'becomes_busy') busyNow = true;
          if (scenario === 'gains_draft') entry.hasUnsubmittedUserInput = true;
          if (scenario === 'starts_typing') typingNow = true;
          if (scenario === 'external_locked') entry.externalLockDetected = true;
          if (scenario === 'rebound_agent') agentSessionId = 'sess-other-new';
          if (scenario === 'cleared_binding') agentSessionId = null;
          if (scenario === 'replaced_pty') {
            entries.set(entry.ptyKey, makeFakePtyEntry({ ptyKey: entry.ptyKey, provider: 'codex', sessionId: entry.sessionId }));
          }
          if (scenario === 'exited_pty') entry.exited = true;
          if (scenario === 'account_switched') currentRevision = 3;
          return { compatible: true };
        },
      });
      vault.revisions.codex = 2;

      const res = await reopenProviderSessions({
        nodeId: 'node-self',
        provider: 'codex',
        active: { activeAccountId: 'acc-b', activeIdentityKey: 'id-b', activeAccountLabel: 'B', revision: 2 },
        lastSwitch: {
          provider: 'codex',
          previousAccountId: 'acc-a',
          previousAccountLabel: 'A',
          targetAccountId: 'acc-b',
          targetAccountLabel: 'B',
          revision: 2,
          switchedAt: FIXED_NOW.toISOString(),
        },
        vault: vault.port,
        deps: {
          listLivePtys: () => entries.entries(),
          isPtyBusy: () => busyNow,
          isPtyTyping: () => typingNow,
          getAgentRecord: (id) => ({
            id,
            nodeId: 'node-self',
            provider: 'codex',
            sessionId: agentSessionId,
            status: 'active',
          }),
          getBoundResumeRecord: () => null,
          resolveTranscriptPath: () => transcript,
          shellDependencies,
          getAgentDisplayName: id => id,
          getCurrentActiveMeta: () => ({
            activeAccountId: currentRevision === 2 ? 'acc-b' : 'acc-c',
            activeIdentityKey: currentRevision === 2 ? 'id-b' : 'id-c',
            activeAccountLabel: currentRevision === 2 ? 'B' : 'C',
            revision: currentRevision,
          }),
          stopAndRespawnPty: async () => {
            stopCalls += 1;
            return { ok: true };
          },
        },
      });

      assert.ok(checked, `Must exercise the compatibility callback in ${scenario}`);
      assert.equal(stopCalls, 0, `Scenario "${scenario}" MUST NOT invoke stopAndRespawnPty!`);
      assert.equal(res.summary.reopened, 0, `Scenario "${scenario}" MUST NOT report reopened!`);
    }

    // Concurrent direct calls to reopenProviderSessions on same ptyKey MUST execute stopAndRespawnPty only ONCE
    setTranscript('sess-conc');
    const concEntry = makeFakePtyEntry({
      projectPath: dir,
      ptyKey: 'pty-conc',
      provider: 'codex',
      sessionId: 'sess-conc',
      providerSessionId: 'sess-conc',
      agentId: 'agent-conc',
    });
    const concEntries = new Map<string, PtySessionEntry>([['pty-conc', concEntry]]);
    let releaseCompat!: () => void;
    const compatGate = new Promise<void>((r) => { releaseCompat = r; });
    let concStops = 0;
    let passedTranscript: string | null | undefined;

    const concVault = createSyntheticVault({
      codex: [
        {
          summary: {
            id: 'acc-off',
            provider: 'codex',
            kind: 'official',
            label: '官方号（无显式模型）',
            identityKey: 'id-off',
            model: null,
            isActive: true,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
          accessToken: 'tok-off',
        },
      ],
      compatCheck: async (input) => {
        passedTranscript = input.transcriptPath;
        await compatGate;
        return { compatible: true };
      },
    });
    concVault.revisions.codex = 2;

    const concOpts = {
      nodeId: 'node-self',
      provider: 'codex' as const,
      active: { activeAccountId: 'acc-off', activeIdentityKey: 'id-off', activeAccountLabel: '官方号', revision: 2 },
      lastSwitch: {
        provider: 'codex' as const,
        previousAccountId: 'acc-a',
        previousAccountLabel: 'A',
        targetAccountId: 'acc-off',
        targetAccountLabel: '官方号',
        revision: 2,
        switchedAt: FIXED_NOW.toISOString(),
      },
      vault: concVault.port,
      deps: {
        listLivePtys: () => concEntries.entries(),
        isPtyBusy: () => false,
        isPtyTyping: () => false,
        shellDependencies,
        getAgentDisplayName: (id: string) => id,
        getAgentRecord: (id: string) => ({ id, nodeId: 'node-self', provider: 'codex', sessionId: 'sess-conc',
          status: 'active', model: 'gpt-verified', workspaceDir: dir }),
        // Normal session without engine_switch history -> falls back to resolveTranscriptPath!
        getBoundResumeRecord: () => null,
        resolveTranscriptPath: async () => transcript,
        stopAndRespawnPty: async () => {
          concStops += 1;
          concEntries.set('pty-conc', makeFakePtyEntry({ ptyKey: 'pty-conc', provider: 'codex', projectPath: dir,
            sessionId: 'sess-conc', providerSessionId: 'sess-conc', agentId: 'agent-conc', quotaAccountId: 'acc-off', quotaIdentityKey: 'id-off', quotaAccountRevision: 2 }));
          return { ok: true };
        },
      },
    };

    const p1 = reopenProviderSessions(concOpts);
    const p2 = reopenProviderSessions(concOpts);
    releaseCompat();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(concStops, 1, 'Concurrent direct reopen calls must stop/respawn only ONCE');
    assert.equal(r1.summary.reopened + r2.summary.reopened, 1);
    assert.equal(passedTranscript, transcript, 'Transcript fallback must be passed to checkSessionResumeCompatibility');

    // Managed Codex API account missing model MUST refuse BEFORE stopping old PTY
    const apiNoModelVault = createSyntheticVault({
      compatCheck: async () => ({ compatible: true }),
      codex: [
        {
          summary: {
            id: 'acc-api-nomodel',
            provider: 'codex',
            kind: 'api',
            label: 'API无模型',
            identityKey: 'id-api-nomodel',
            baseUrl: 'https://api.deepseek.com/v1',
            model: null,
            isActive: true,
            createdAt: FIXED_NOW.toISOString(),
            updatedAt: FIXED_NOW.toISOString(),
          },
          apiKey: SYNTH_API_KEY,
        },
      ],
    });
    apiNoModelVault.revisions.codex = 2;
    const noModelEntry = makeFakePtyEntry({ ptyKey: 'pty-nomodel', provider: 'codex', sessionId: 'sess-nm', providerSessionId: 'sess-nm', agentId: null });
    setTranscript('sess-nm');
    noModelEntry.projectPath = dir;
    let noModelStops = 0;
    const noModelRes = await reopenProviderSessions({
      nodeId: 'node-self',
      provider: 'codex',
      active: { activeAccountId: 'acc-api-nomodel', activeIdentityKey: 'id-api-nomodel', activeAccountLabel: 'API无模型', revision: 2 },
      lastSwitch: {
        provider: 'codex',
        previousAccountId: 'acc-a',
        previousAccountLabel: 'A',
        targetAccountId: 'acc-api-nomodel',
        targetAccountLabel: 'API无模型',
        revision: 2,
        switchedAt: FIXED_NOW.toISOString(),
      },
      vault: apiNoModelVault.port,
      deps: {
        listLivePtys: () => new Map([['pty-nomodel', noModelEntry]]).entries(),
        isPtyBusy: () => false,
        isPtyTyping: () => false,
        resolveTranscriptPath: () => transcript,
        shellDependencies,
        stopAndRespawnPty: async () => {
          noModelStops += 1;
          return { ok: true };
        },
      },
    });
    assert.equal(noModelStops, 0, 'Managed Codex API without model must NOT stop old PTY');
    assert.equal(noModelRes.summary.incompatible, 1);
    assert.equal(noModelRes.results[0]?.reason, 'resume_incompatible');
    assert.equal(noModelRes.canRollback, true);

    // Missing shellDependencies when no custom stopAndRespawnPty MUST refuse BEFORE stopping old PTY
    const noDepsEntry = makeFakePtyEntry({ ptyKey: 'pty-nodeps', provider: 'codex',
      sessionId: 'sess-nd', providerSessionId: 'sess-nd', agentId: null });
    const noDepsRes = await reopenProviderSessions({
      vault: concVault.port,
      nodeId: 'node-self',
      provider: 'codex',
      active: { activeAccountId: 'acc-off', activeIdentityKey: 'id-off', activeAccountLabel: '官方号', revision: 2 },
      lastSwitch: null,
      deps: {
        listLivePtys: () => new Map([['pty-nodeps', noDepsEntry]]).entries(),
        isPtyBusy: () => false,
        isPtyTyping: () => false,
      },
    });
    assert.equal(noDepsRes.summary.failed, 1);
    assert.equal(noDepsRes.results[0]?.bindingPreserved, true);
  });

  it('inspectProviderSessions reports honest counts across mixed live states', () => {
    const entries = new Map<string, PtySessionEntry>([
      ['pty-busy', makeFakePtyEntry({ ptyKey: 'pty-busy', provider: 'codex', sessionId: 's1', providerSessionId: 's1' })],
      ['pty-draft', makeFakePtyEntry({ ptyKey: 'pty-draft', provider: 'codex', sessionId: 's2', providerSessionId: 's2', hasUnsubmittedUserInput: true })],
      ['pty-idle', makeFakePtyEntry({ ptyKey: 'pty-idle', provider: 'codex', sessionId: 's3', providerSessionId: 's3' })],
    ]);
    const summary = inspectProviderSessions(
      'codex',
      { activeAccountId: 'acc-b', activeIdentityKey: 'id-b', activeAccountLabel: 'B', revision: 2 },
      {
        provider: 'codex',
        previousAccountId: 'acc-a',
        previousAccountLabel: 'A',
        targetAccountId: 'acc-b',
        targetAccountLabel: 'B',
        revision: 2,
        switchedAt: FIXED_NOW.toISOString(),
      },
      {
        listLivePtys: () => entries.entries(),
        isPtyBusy: (e) => e.ptyKey === 'pty-busy',
        isPtyTyping: () => false,
        getAgentDisplayName: () => '员工1',
      },
    );
    assert.equal(summary.liveTotal, 3);
    assert.equal(summary.staleCount, 3);
    assert.equal(summary.busyCount, 1);
    assert.equal(summary.draftCount, 1);
    assert.equal(summary.idleReopenableCount, 1);
    assert.equal(summary.pendingSwitchBanner, true);
  });
});
