import crypto from 'node:crypto';

import type {
  QuotaSealedSecretEnvelope,
  QuotaSealPublicKeyResponse,
} from '@shared/quota-contract.js';
import { QuotaControlError } from '@/modules/quota/quota.vault-port.js';

const HKDF_INFO_V2 = Buffer.from('friday-quota-x25519-v2', 'utf8');
const DEFAULT_MAX_SKEW_MS = 5 * 60 * 1000;
const MAX_REPLAY_CACHE_ENTRIES = 2048;

const defaultReplayNonces = new Map<string, number>();

export type QuotaSecretAadContext = {
  targetNodeId: string;
  method: string;
  apiPath: string;
  keyId: string;
};

export type QuotaNodeSealKeyPair = {
  keyId: string;
  publicKey: crypto.KeyObject;
  privateKey: crypto.KeyObject;
  publicKeyDer: Buffer;
  publicKeyBase64: string;
};

function normalizeAadApiPath(rawPath: string): string {
  const withoutQuery = rawPath.split(/[?#]/, 1)[0] ?? '';
  const trimmed = withoutQuery.trim().toLowerCase();
  if (!trimmed) return '/';
  const collapsed = trimmed.replace(/\/+$/, '');
  return collapsed || '/';
}

/**
 * Generates a target-exclusive X25519 keypair. The private key stays strictly in-memory on
 * the target node and is never transmitted over any network interface.
 */
export function createQuotaSealKeyPair(): QuotaNodeSealKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const publicKeyDer = publicKey.export({ format: 'der', type: 'spki' });
  const keyId = crypto.createHash('sha256').update(publicKeyDer).digest('hex').slice(0, 16);
  return {
    keyId,
    publicKey,
    privateKey,
    publicKeyDer,
    publicKeyBase64: publicKeyDer.toString('base64'),
  };
}

let processDefaultSealKeyPair: QuotaNodeSealKeyPair | null = null;

export function getOrCreateProcessQuotaSealKeyPair(): QuotaNodeSealKeyPair {
  if (!processDefaultSealKeyPair) {
    processDefaultSealKeyPair = createQuotaSealKeyPair();
  }
  return processDefaultSealKeyPair;
}

export function computeQuotaSealKeyProof(params: {
  nodeId: string;
  keyId: string;
  publicKeyBase64: string;
  nodeToken: string;
}): string {
  const material = `friday-quota-seal-key-v2|${params.nodeId.trim()}|${params.keyId.trim()}|${params.publicKeyBase64.trim()}`;
  return crypto
    .createHmac('sha256', Buffer.from(params.nodeToken.trim(), 'utf8'))
    .update(material, 'utf8')
    .digest('base64');
}

export function buildQuotaSealPublicKeyResponse(params: {
  nodeId: string;
  keyPair: QuotaNodeSealKeyPair;
  nodeToken: string;
}): QuotaSealPublicKeyResponse {
  return {
    ok: true,
    nodeId: params.nodeId.trim(),
    keyId: params.keyPair.keyId,
    alg: 'x25519-aes-256-gcm',
    publicKey: params.keyPair.publicKeyBase64,
    proof: computeQuotaSealKeyProof({
      nodeId: params.nodeId,
      keyId: params.keyPair.keyId,
      publicKeyBase64: params.keyPair.publicKeyBase64,
      nodeToken: params.nodeToken,
    }),
  };
}

export function verifyQuotaSealPublicKeyResponse(
  candidate: unknown,
  params: { expectedNodeId: string; nodeToken: string },
): { keyId: string; publicKeyBase64: string } {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new QuotaControlError('QUOTA_SEAL_KEY_UNAVAILABLE', '目标节点公钥响应无效');
  }
  const obj = candidate as Record<string, unknown>;
  if (
    obj.ok !== true
    || obj.alg !== 'x25519-aes-256-gcm'
    || typeof obj.nodeId !== 'string'
    || typeof obj.keyId !== 'string'
    || typeof obj.publicKey !== 'string'
    || typeof obj.proof !== 'string'
  ) {
    throw new QuotaControlError('QUOTA_SEAL_KEY_UNAVAILABLE', '目标节点公钥字段缺失');
  }
  const cleanNodeId = obj.nodeId.trim();
  if (cleanNodeId !== params.expectedNodeId.trim()) {
    throw new QuotaControlError('NODE_TARGET_MISMATCH', '目标节点公钥归属与代理节点不一致');
  }
  const expectedProof = computeQuotaSealKeyProof({
    nodeId: cleanNodeId,
    keyId: obj.keyId,
    publicKeyBase64: obj.publicKey,
    nodeToken: params.nodeToken,
  });
  const gotBuf = Buffer.from(obj.proof, 'utf8');
  const expBuf = Buffer.from(expectedProof, 'utf8');
  if (gotBuf.length !== expBuf.length || !crypto.timingSafeEqual(gotBuf, expBuf)) {
    throw new QuotaControlError('QUOTA_SEAL_KEY_UNAVAILABLE', '目标节点公钥签名校验失败');
  }
  // Verify public key is a valid X25519 SPKI key and keyId matches its digest.
  try {
    const pubDer = Buffer.from(obj.publicKey, 'base64');
    const pubKey = crypto.createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    if (pubKey.asymmetricKeyType !== 'x25519') {
      throw new Error('Not x25519');
    }
    const derivedKeyId = crypto.createHash('sha256').update(pubDer).digest('hex').slice(0, 16);
    if (derivedKeyId !== obj.keyId) {
      throw new Error('keyId mismatch');
    }
  } catch {
    throw new QuotaControlError('QUOTA_SEAL_KEY_UNAVAILABLE', '目标节点公钥格式无效');
  }
  return {
    keyId: obj.keyId,
    publicKeyBase64: obj.publicKey,
  };
}

export function buildQuotaSecretAad(ctx: QuotaSecretAadContext): Buffer {
  const target = ctx.targetNodeId.trim();
  const method = ctx.method.trim().toUpperCase();
  const cleanPath = normalizeAadApiPath(ctx.apiPath);
  const keyId = ctx.keyId.trim();
  return Buffer.from(`friday-quota-v2|${target}|${method}|${cleanPath}|${keyId}`, 'utf8');
}

function deriveX25519EnvelopeKey(sharedSecret: Buffer, ephemeralPubDer: Buffer, targetPubDer: Buffer): Buffer {
  const salt = Buffer.concat([ephemeralPubDer, targetPubDer]);
  return Buffer.from(crypto.hkdfSync('sha256', sharedSecret, salt, HKDF_INFO_V2, 32));
}

function pruneReplayCache(cache: Map<string, number>, nowMs: number, maxSkewMs: number): void {
  const expireBefore = nowMs - maxSkewMs * 2;
  for (const [nonce, ts] of cache.entries()) {
    if (ts < expireBefore) {
      cache.delete(nonce);
    }
  }
  while (cache.size > MAX_REPLAY_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/**
 * Seals an API key using ephemeral-static X25519 ECDH + HKDF-SHA256 + AES-256-GCM
 * against the target node's exclusive public key. Even a passive eavesdropper who
 * captures `X-Node-Token` and the entire HTTP traffic cannot decrypt the secret.
 */
export function sealQuotaSecretWithPublicKey(
  plaintext: string,
  targetPublicKeyBase64: string,
  aadContext: QuotaSecretAadContext,
  nowMs = Date.now(),
): QuotaSealedSecretEnvelope {
  let targetPubDer: Buffer;
  let targetPubKey: crypto.KeyObject;
  try {
    targetPubDer = Buffer.from(targetPublicKeyBase64, 'base64');
    targetPubKey = crypto.createPublicKey({ key: targetPubDer, format: 'der', type: 'spki' });
    if (targetPubKey.asymmetricKeyType !== 'x25519') {
      throw new Error('Invalid key type');
    }
  } catch {
    throw new QuotaControlError('QUOTA_SEAL_KEY_UNAVAILABLE', '目标节点公钥不可用，拒绝发送密钥');
  }

  const ephemeral = crypto.generateKeyPairSync('x25519');
  const ephemeralPubDer = ephemeral.publicKey.export({ format: 'der', type: 'spki' });
  const sharedSecret = crypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: targetPubKey,
  });
  const aesKey = deriveX25519EnvelopeKey(sharedSecret, ephemeralPubDer, targetPubDer);

  const iv = crypto.randomBytes(12);
  const nonce = crypto.randomBytes(16).toString('base64url');
  const aad = buildQuotaSecretAad(aadContext);
  const payload = JSON.stringify({ s: plaintext, ts: nowMs, n: nonce });

  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    alg: 'x25519-aes-256-gcm',
    v: 2,
    keyId: aadContext.keyId,
    ephemeralPublicKey: ephemeralPubDer.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    ts: nowMs,
    nonce,
  };
}

export function isQuotaSealedSecretEnvelope(value: unknown): value is QuotaSealedSecretEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.alg === 'x25519-aes-256-gcm'
    && obj.v === 2
    && typeof obj.keyId === 'string'
    && obj.keyId.length >= 8
    && typeof obj.ephemeralPublicKey === 'string'
    && obj.ephemeralPublicKey.length >= 16
    && typeof obj.iv === 'string'
    && typeof obj.tag === 'string'
    && typeof obj.ciphertext === 'string'
    && typeof obj.ts === 'number'
    && Number.isFinite(obj.ts)
    && typeof obj.nonce === 'string'
    && obj.nonce.length >= 8
  );
}

/**
 * Unseals and verifies a v2 X25519 + AES-256-GCM envelope using the target node's
 * exclusive private key, enforcing keyId, AAD, clock skew, and nonce replay protection.
 */
export function unsealQuotaSecretWithPrivateKey(
  envelope: unknown,
  keyPair: QuotaNodeSealKeyPair,
  aadContext: Omit<QuotaSecretAadContext, 'keyId'>,
  options?: {
    nowMs?: number;
    maxSkewMs?: number;
    replayCache?: Map<string, number>;
  },
): string {
  if (!isQuotaSealedSecretEnvelope(envelope)) {
    throw new QuotaControlError('PLAINTEXT_SECRET_RELAY_FORBIDDEN', '跨节点密钥信封格式或版本不受支持');
  }
  if (envelope.keyId !== keyPair.keyId) {
    throw new QuotaControlError('QUOTA_SEAL_KEY_UNAVAILABLE', '目标节点密钥已轮换，请重试提交');
  }
  const nowMs = options?.nowMs ?? Date.now();
  const maxSkewMs = options?.maxSkewMs ?? DEFAULT_MAX_SKEW_MS;
  if (Math.abs(nowMs - envelope.ts) > maxSkewMs) {
    throw new QuotaControlError('PLAINTEXT_SECRET_RELAY_FORBIDDEN', '跨节点密钥信封已过期，请重试');
  }

  const replayCache = options?.replayCache ?? defaultReplayNonces;
  pruneReplayCache(replayCache, nowMs, maxSkewMs);
  if (replayCache.has(envelope.nonce)) {
    throw new QuotaControlError('PLAINTEXT_SECRET_RELAY_FORBIDDEN', '检测到重复提交的跨节点密钥信封');
  }

  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new QuotaControlError('PLAINTEXT_SECRET_RELAY_FORBIDDEN', '跨节点密钥信封参数异常');
  }

  let plainJson = '';
  try {
    const ephemeralPubDer = Buffer.from(envelope.ephemeralPublicKey, 'base64');
    const ephemeralPubKey = crypto.createPublicKey({ key: ephemeralPubDer, format: 'der', type: 'spki' });
    if (ephemeralPubKey.asymmetricKeyType !== 'x25519') {
      throw new Error('Invalid ephemeral key');
    }
    const sharedSecret = crypto.diffieHellman({
      privateKey: keyPair.privateKey,
      publicKey: ephemeralPubKey,
    });
    const aesKey = deriveX25519EnvelopeKey(sharedSecret, ephemeralPubDer, keyPair.publicKeyDer);
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAAD(buildQuotaSecretAad({ ...aadContext, keyId: keyPair.keyId }));
    decipher.setAuthTag(tag);
    plainJson = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new QuotaControlError('PLAINTEXT_SECRET_RELAY_FORBIDDEN', '跨节点密钥信封校验失败');
  }

  let parsed: { s?: unknown; ts?: unknown; n?: unknown };
  try {
    parsed = JSON.parse(plainJson) as { s?: unknown; ts?: unknown; n?: unknown };
  } catch {
    throw new QuotaControlError('PLAINTEXT_SECRET_RELAY_FORBIDDEN', '跨节点密钥信封载荷损坏');
  }

  if (
    typeof parsed.s !== 'string'
    || parsed.ts !== envelope.ts
    || parsed.n !== envelope.nonce
  ) {
    throw new QuotaControlError('PLAINTEXT_SECRET_RELAY_FORBIDDEN', '跨节点密钥信封元数据不匹配');
  }

  replayCache.set(envelope.nonce, nowMs);
  return parsed.s;
}

export function isQuotaApiPath(relativePath: string): boolean {
  const clean = normalizeAadApiPath(relativePath);
  return clean === '/api/quota' || clean.startsWith('/api/quota/');
}

export function isQuotaAccountSecretPath(relativePath: string): boolean {
  const clean = normalizeAadApiPath(relativePath);
  return clean === '/api/quota/accounts' || clean.startsWith('/api/quota/accounts/');
}

export function clearQuotaSecretReplayCacheForTests(): void {
  defaultReplayNonces.clear();
}
