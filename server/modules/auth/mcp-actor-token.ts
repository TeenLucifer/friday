import crypto from 'node:crypto';
import fs from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';

import { buildCanonicalAgentKey } from '@shared/sync-contract.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';

export const FRIDAY_ACTOR_TOKEN_ENV = 'FRIDAY_ACTOR_TOKEN';
export const FRIDAY_ACTOR_TOKEN_HEADER = 'x-friday-actor-token';
export const MCP_ACTOR_TOKEN_PREFIX = 'fmat1.';
const MCP_ACTOR_KEY_DOMAIN_TAG = 'friday-mcp-actor-v1';
const MCP_ACTOR_TOKEN_REDACT_REGEX = /\bfmat1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

export type McpActorIdentity = {
  v: 1;
  peerId: string;
  agentId: string;
  role: string;
  /** Canonical actor key: `agent:<peerId>:<agentId>`. */
  actorKey: string;
};

type EncodedActorPayload = {
  v: 1;
  p: string;
  a: string;
  r: string;
};

function deriveActorSigningKey(masterSecret: string): Buffer {
  return crypto
    .createHmac('sha256', masterSecret)
    .update(MCP_ACTOR_KEY_DOMAIN_TAG, 'utf8')
    .digest();
}

function signPayloadSegment(payloadB64: string, signingKey: Buffer): string {
  return crypto
    .createHmac('sha256', signingKey)
    .update(payloadB64, 'utf8')
    .digest('base64url');
}

function readSingleHeader(value: string | string[] | undefined): string {
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) {
        return item.trim();
      }
    }
  }
  return '';
}

/** Returns true when a string looks like a `FRIDAY_ACTOR_TOKEN` (`fmat1.*`). */
export function isMcpActorTokenString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().startsWith(MCP_ACTOR_TOKEN_PREFIX);
}

/**
 * Mints a stateless, domain-separated HMAC-SHA256 `FRIDAY_ACTOR_TOKEN` binding
 * `(peerId, agentId, role)` for local `/mcp/*` caller authentication only.
 */
export function mintMcpActorToken(
  input: { peerId: string; agentId: string; role?: string | null },
  masterSecret: string,
): string {
  const peerId = input.peerId.trim();
  const agentId = input.agentId.trim();
  const role = (input.role ?? '').trim() || 'member';
  if (!peerId || !agentId) {
    throw new Error('mintMcpActorToken requires non-empty peerId and agentId');
  }
  if (!masterSecret || !masterSecret.trim()) {
    throw new Error('mintMcpActorToken requires a non-empty signing secret');
  }

  const payload: EncodedActorPayload = {
    v: 1,
    p: peerId,
    a: agentId,
    r: role,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingKey = deriveActorSigningKey(masterSecret);
  const sigB64 = signPayloadSegment(payloadB64, signingKey);
  return `${MCP_ACTOR_TOKEN_PREFIX}${payloadB64}.${sigB64}`;
}

/**
 * Verifies a `FRIDAY_ACTOR_TOKEN` in constant time using the `friday-mcp-actor-v1`
 * domain-separated HMAC key and returns the canonical `McpActorIdentity` (or `null`).
 */
export function verifyMcpActorToken(
  rawToken: unknown,
  masterSecret: string,
): McpActorIdentity | null {
  if (typeof rawToken !== 'string' || !masterSecret || !masterSecret.trim()) {
    return null;
  }
  const trimmed = rawToken.trim();
  if (!trimmed.startsWith(MCP_ACTOR_TOKEN_PREFIX)) {
    return null;
  }
  const rest = trimmed.slice(MCP_ACTOR_TOKEN_PREFIX.length);
  const dotIdx = rest.indexOf('.');
  if (dotIdx <= 0 || dotIdx >= rest.length - 1 || rest.indexOf('.', dotIdx + 1) !== -1) {
    return null;
  }
  const payloadB64 = rest.slice(0, dotIdx);
  const providedSigB64 = rest.slice(dotIdx + 1);
  if (!/^[A-Za-z0-9_-]+$/.test(payloadB64) || !/^[A-Za-z0-9_-]+$/.test(providedSigB64)) {
    return null;
  }

  const signingKey = deriveActorSigningKey(masterSecret);
  const expectedSigB64 = signPayloadSegment(payloadB64, signingKey);
  const providedBuf = Buffer.from(providedSigB64, 'utf8');
  const expectedBuf = Buffer.from(expectedSigB64, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Partial<EncodedActorPayload>;
    if (
      parsed.v !== 1
      || typeof parsed.p !== 'string'
      || !parsed.p.trim()
      || typeof parsed.a !== 'string'
      || !parsed.a.trim()
      || typeof parsed.r !== 'string'
    ) {
      return null;
    }
    const peerId = parsed.p.trim();
    const agentId = parsed.a.trim();
    const role = parsed.r.trim() || 'member';
    return {
      v: 1,
      peerId,
      agentId,
      role,
      actorKey: buildCanonicalAgentKey(peerId, agentId),
    };
  } catch {
    return null;
  }
}

/**
 * Extracts a `FRIDAY_ACTOR_TOKEN` from HTTP headers:
 * 1. `X-Friday-Actor-Token` (Claude Code `--mcp-config`, Codex `env_http_headers`, AGY stdio bridge)
 * 2. `Authorization: Bearer fmat1.<...>` (Codex `bearer_token_env_var`)
 */
export function extractMcpActorTokenFromHeaders(headers: IncomingHttpHeaders): string | null {
  const explicit = readSingleHeader(headers[FRIDAY_ACTOR_TOKEN_HEADER]);
  if (explicit) {
    return explicit;
  }
  const auth = readSingleHeader(headers.authorization);
  if (auth.toLowerCase().startsWith('bearer ')) {
    const bearer = auth.slice('bearer '.length).trim();
    if (isMcpActorTokenString(bearer)) {
      return bearer;
    }
  }
  return null;
}

/** Scrubs any `FRIDAY_ACTOR_TOKEN` (`fmat1.*`) occurrences from log lines and error messages. */
export function redactMcpActorTokens(text: string): string {
  if (!text || !text.includes(MCP_ACTOR_TOKEN_PREFIX)) {
    return text;
  }
  return text.replace(MCP_ACTOR_TOKEN_REDACT_REGEX, `${MCP_ACTOR_TOKEN_PREFIX}[REDACTED]`);
}

function writePrivateConfigAtomically(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Windows does not enforce POSIX chmod bits.
  }
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.chmodSync(tempPath, 0o600);
    } catch {
      // Windows does not enforce POSIX chmod bits.
    }
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup failures.
    }
    fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows does not enforce POSIX chmod bits.
  }
}

export function resolvePerAgentClaudeMcpConfigPath(agentId: string, dataDir?: string): string {
  const rootDir = dataDir ?? resolveFridayDataDir();
  const safeAgentId = agentId.trim().replace(/[^a-zA-Z0-9._-]/g, '_') || 'agent';
  return path.join(rootDir, 'mcp-actor-configs', `claude-${safeAgentId}.json`);
}

/**
 * Best-effort removal of a per-agent Claude `--mcp-config` file when the agent is archived or deleted.
 */
export function removePerAgentClaudeMcpConfigFile(agentId: string, dataDir?: string): boolean {
  const configPath = resolvePerAgentClaudeMcpConfigPath(agentId, dataDir);
  try {
    if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
      return true;
    }
  } catch {
    // Best-effort cleanup must never block agent archive/delete.
  }
  return false;
}

/**
 * Generates (or updates idempotently) a per-agent Claude Code `--mcp-config` file
 * that injects the agent's signed `X-Friday-Actor-Token` header into all three
 * FRIDAY Streamable HTTP MCP endpoints (`friday-group`, `friday-tasks`, `friday-agents`).
 */
export function ensurePerAgentClaudeMcpConfigFile(options: {
  agentId: string;
  actorToken: string;
  dispatchToken: string;
  serverPort?: number;
  dataDir?: string;
}): string {
  const port = options.serverPort ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const configPath = resolvePerAgentClaudeMcpConfigPath(options.agentId, options.dataDir);
  const headers: Record<string, string> = {
    'X-Dispatch-Token': options.dispatchToken,
    'X-Friday-Actor-Token': options.actorToken,
  };
  const payload = {
    mcpServers: {
      'friday-group': {
        type: 'http',
        url: `http://127.0.0.1:${port}/mcp/group`,
        headers,
      },
      'friday-tasks': {
        type: 'http',
        url: `http://127.0.0.1:${port}/mcp/tasks`,
        headers,
      },
      'friday-agents': {
        type: 'http',
        url: `http://127.0.0.1:${port}/mcp/agents`,
        headers,
      },
    },
  };
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  let existing = '';
  try {
    if (fs.existsSync(configPath)) {
      existing = fs.readFileSync(configPath, 'utf8');
    }
  } catch {
    existing = '';
  }
  if (existing !== serialized) {
    writePrivateConfigAtomically(configPath, serialized);
  }
  return configPath;
}
