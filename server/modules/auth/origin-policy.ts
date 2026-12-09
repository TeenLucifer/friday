import type { IncomingMessage } from 'node:http';

import type { NextFunction, Request, Response } from 'express';
import type { CorsOptionsDelegate } from 'cors';

import {
  authenticateTokenOrLocalDispatch,
  isLoopbackAddress,
} from './auth.middleware.js';

const LOOPBACK_IPV4_REGEX = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const PRIVATE_IPV4_REGEX = /^(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3})$/;

function readHeaderValue(value: string | string[] | undefined): string {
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

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

/** Parses comma-separated origins from `FRIDAY_ALLOWED_ORIGINS` into normalized lowercase origins. */
export function parseAllowedOriginsEnv(raw?: string | null): Set<string> {
  const source = raw === undefined ? process.env.FRIDAY_ALLOWED_ORIGINS : raw;
  const origins = new Set<string>();
  if (typeof source !== 'string' || !source.trim()) {
    return origins;
  }

  for (const token of source.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        origins.add(parsed.origin.toLowerCase());
      }
    } catch {
      // Ignore malformed origin entries.
    }
  }
  return origins;
}

/** Returns true for loopback hostnames (`localhost`, `*.localhost`, `127.x.x.x`, `::1`). */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname.trim().toLowerCase());
  if (!normalized) return false;
  if (normalized === 'localhost' || normalized === '::1' || normalized === '::ffff:127.0.0.1') {
    return true;
  }
  if (normalized.endsWith('.localhost') && normalized.length > '.localhost'.length) {
    return true;
  }
  return LOOPBACK_IPV4_REGEX.test(normalized);
}

/** Returns true for RFC1918 / Tailscale CGNAT / mDNS `.local` / private IPv6 LAN hostnames. */
export function isPrivateOrLanHostname(hostname: string): boolean {
  const normalized = stripIpv6Brackets(hostname.trim().toLowerCase());
  if (!normalized) return false;
  if (PRIVATE_IPV4_REGEX.test(normalized)) {
    return normalized.split('.').every((part) => Number(part) <= 255);
  }
  if (normalized.endsWith('.local') && normalized.length > '.local'.length) {
    return true;
  }
  if (/^(?:f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(normalized)) {
    return true;
  }
  return false;
}

/** Returns true for direct peer IP addresses in private/LAN ranges (RFC1918, CGNAT/Tailscale, IPv6 ULA/link-local). */
export function isPrivateOrLanAddress(address: unknown): boolean {
  if (typeof address !== 'string') return false;
  let normalized = stripIpv6Brackets(address.trim().toLowerCase());
  if (!normalized) return false;
  const zoneIdx = normalized.indexOf('%');
  if (zoneIdx !== -1) {
    normalized = normalized.slice(0, zoneIdx);
  }
  if (normalized.startsWith('::ffff:')) {
    normalized = normalized.slice('::ffff:'.length);
  }
  if (isLoopbackAddress(normalized)) {
    return false;
  }
  if (PRIVATE_IPV4_REGEX.test(normalized)) {
    return normalized.split('.').every((part) => Number(part) <= 255);
  }
  return /^(?:f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:)/i.test(normalized);
}

function parseBooleanEnvFlag(raw: string | undefined): boolean {
  return typeof raw === 'string' && raw.trim().toLowerCase() === 'true';
}

/** Normalizes an HTTP `Host` header into `{ host, hostname }`, returning null if malformed. */
export function normalizeHostHeader(
  hostHeader: string | null | undefined,
): { host: string; hostname: string } | null {
  if (typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed || /[\s/@\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (!parsed.hostname) return null;
    return {
      host: parsed.host.toLowerCase(),
      hostname: parsed.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
}

/** Returns true if an HTTP `Host` header targets a loopback address (guards against DNS rebinding). */
export function isLoopbackHostHeader(hostHeader: string | null | undefined): boolean {
  const parsed = normalizeHostHeader(hostHeader);
  if (!parsed) return false;
  return isLoopbackHostname(parsed.hostname);
}

/** Returns true when untrusted reverse-proxy forwarding headers are present on the request. */
export function hasUntrustedForwardedFor(req: Pick<IncomingMessage, 'headers'>): boolean {
  return Boolean(readHeaderValue(req.headers['x-forwarded-for']));
}

function getAllowedOriginHosts(allowedOrigins: Set<string>): Set<string> {
  const hosts = new Set<string>();
  for (const origin of allowedOrigins) {
    try {
      hosts.add(new URL(origin).host.toLowerCase());
    } catch {
      // Ignore invalid origin.
    }
  }
  return hosts;
}

/**
 * Evaluates whether a browser `Origin` header is permitted by FRIDAY's strict trust boundary:
 * - Missing/empty `Origin` (non-browser CLI, desktop `ureq`, paired node proxy): allowed.
 * - Explicit `null` origin: rejected.
 * - Loopback (`localhost`, `*.localhost`, `127.x.x.x`, `[::1]`) and `tauri://localhost`: allowed.
 * - Explicitly listed in `FRIDAY_ALLOWED_ORIGINS`: allowed.
 * - Same `Host` as the incoming request when the hostname is a private/LAN address: allowed.
 * - Any other cross-site origin: rejected.
 */
export function isAllowedOrigin(
  origin: string | null | undefined,
  options: {
    requestHost?: string | null;
    allowedOriginsEnv?: string | null;
  } = {},
): boolean {
  if (origin === undefined || origin === null || origin.trim() === '') {
    return true;
  }
  const trimmed = origin.trim();
  if (trimmed.toLowerCase() === 'null') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol === 'tauri:' && parsed.hostname.toLowerCase() === 'localhost') {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  if (isLoopbackHostname(parsed.hostname)) {
    return true;
  }

  const allowedOrigins = parseAllowedOriginsEnv(options.allowedOriginsEnv);
  if (allowedOrigins.has(parsed.origin.toLowerCase())) {
    return true;
  }

  const normalizedRequestHost = normalizeHostHeader(options.requestHost);
  if (
    normalizedRequestHost
    && parsed.host.toLowerCase() === normalizedRequestHost.host
    && isPrivateOrLanHostname(parsed.hostname)
  ) {
    return true;
  }

  return false;
}

/** Builds the Express `cors` options delegate enforcing FRIDAY's strict Origin whitelist. */
export function createStrictCorsOptionsDelegate(
  allowedOriginsEnv?: string | null,
): CorsOptionsDelegate<Request> {
  return (req, callback) => {
    const origin = readHeaderValue(req.headers.origin);
    const requestHost = readHeaderValue(req.headers.host);
    const allowed = !origin || isAllowedOrigin(origin, { requestHost, allowedOriginsEnv });
    callback(null, {
      origin: allowed && Boolean(origin),
      exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'],
    });
  };
}

/**
 * Validates whether `/api/auth/status` may automatically issue a local JWT:
 * requires loopback peer address (or private/LAN peer address when `allowLanAutoAuth` /
 * `FRIDAY_LAN_AUTO_AUTH=true` is explicitly enabled), no `X-Forwarded-For`, allowed `Origin`
 * (if present), allowed `Host` (if present), and `Sec-Fetch-Site !== 'cross-site'`.
 */
export function isAllowedLocalAutoAuthRequest(
  req: Pick<IncomingMessage, 'headers' | 'socket'> & { ip?: string },
  options: {
    allowedOriginsEnv?: string | null;
    allowLanAutoAuth?: boolean;
  } = {},
): { ok: true } | { ok: false; code: string; message: string } {
  const remoteAddress = req.socket?.remoteAddress ?? req.ip;
  const allowLanAutoAuth = options.allowLanAutoAuth ?? parseBooleanEnvFlag(process.env.FRIDAY_LAN_AUTO_AUTH);
  const isLoopbackPeer = isLoopbackAddress(remoteAddress);
  const isLanPeer = allowLanAutoAuth && isPrivateOrLanAddress(remoteAddress);
  if (!isLoopbackPeer && !isLanPeer) {
    return {
      ok: false,
      code: 'AUTH_LOOPBACK_REQUIRED',
      message: 'Automatic local authentication is restricted to loopback requests.',
    };
  }

  if (hasUntrustedForwardedFor(req)) {
    return {
      ok: false,
      code: 'AUTH_FORWARDED_FORBIDDEN',
      message: 'Automatic local authentication is not permitted for forwarded requests.',
    };
  }

  const secFetchSite = readHeaderValue(req.headers['sec-fetch-site']).toLowerCase();
  if (secFetchSite === 'cross-site') {
    return {
      ok: false,
      code: 'AUTH_CROSS_SITE_FORBIDDEN',
      message: 'Cross-site requests are not permitted to mint a local session token.',
    };
  }

  const origin = readHeaderValue(req.headers.origin);
  const requestHost = readHeaderValue(req.headers.host);
  if (origin && !isAllowedOrigin(origin, { requestHost, allowedOriginsEnv: options.allowedOriginsEnv })) {
    return {
      ok: false,
      code: 'AUTH_ORIGIN_FORBIDDEN',
      message: 'Origin is not allowed to mint a local session token.',
    };
  }

  if (requestHost) {
    const normalizedHost = normalizeHostHeader(requestHost);
    const allowedHosts = getAllowedOriginHosts(parseAllowedOriginsEnv(options.allowedOriginsEnv));
    if (
      !normalizedHost
      || (
        !isLoopbackHostname(normalizedHost.hostname)
        && !isPrivateOrLanHostname(normalizedHost.hostname)
        && !allowedHosts.has(normalizedHost.host)
      )
    ) {
      return {
        ok: false,
        code: 'AUTH_HOST_FORBIDDEN',
        message: 'Host header is not permitted for automatic local authentication.',
      };
    }
  }

  return { ok: true };
}

/**
 * Validates whether `POST /api/auth/token-login` may exchange the host's `node-token` for a JWT:
 * allows non-loopback LAN/remote peers while still enforcing `Sec-Fetch-Site !== 'cross-site'`,
 * FRIDAY's strict `Origin` whitelist, and `Host` validation against DNS rebinding.
 */
export function isAllowedTokenLoginRequest(
  req: Pick<IncomingMessage, 'headers'>,
  options: { allowedOriginsEnv?: string | null } = {},
): { ok: true } | { ok: false; code: string; message: string } {
  const secFetchSite = readHeaderValue(req.headers['sec-fetch-site']).toLowerCase();
  if (secFetchSite === 'cross-site') {
    return {
      ok: false,
      code: 'AUTH_CROSS_SITE_FORBIDDEN',
      message: 'Cross-site requests are not permitted for token login.',
    };
  }

  const origin = readHeaderValue(req.headers.origin);
  const requestHost = readHeaderValue(req.headers.host);
  if (origin && !isAllowedOrigin(origin, { requestHost, allowedOriginsEnv: options.allowedOriginsEnv })) {
    return {
      ok: false,
      code: 'AUTH_ORIGIN_FORBIDDEN',
      message: 'Origin is not allowed for token login.',
    };
  }

  if (requestHost) {
    const normalizedHost = normalizeHostHeader(requestHost);
    const allowedHosts = getAllowedOriginHosts(parseAllowedOriginsEnv(options.allowedOriginsEnv));
    if (
      !normalizedHost
      || (
        !isLoopbackHostname(normalizedHost.hostname)
        && !isPrivateOrLanHostname(normalizedHost.hostname)
        && !allowedHosts.has(normalizedHost.host)
      )
    ) {
      return {
        ok: false,
        code: 'AUTH_HOST_FORBIDDEN',
        message: 'Host header is not permitted for token login.',
      };
    }
  }

  return { ok: true };
}

export type LocalEndpointAuthOptions = {
  /** Reject any non-loopback `Host` header (DNS rebinding guard for local MCP endpoints). */
  requireLoopbackHost?: boolean;
  allowedOriginsEnv?: string | null;
};

/**
 * Shared authentication middleware for Streamable HTTP MCP endpoints (`/mcp/{group,tasks,agents}`)
 * and `/api/group` (including `/notifications/stream` SSE).
 *
 * Enforces:
 * - Strict `Origin` whitelist check (403 on disallowed cross-site origins);
 * - `Host` header validation to mitigate DNS rebinding (403 on illegal/untrusted hosts);
 * - Rejects unauthenticated loopback fallback and blocks `X-Dispatch-Token` when `X-Forwarded-For` is set;
 * - Requires valid `X-Dispatch-Token` (loopback only), `Authorization: Bearer <jwt>`, `X-Node-Token`,
 *   or SSE `?token=<jwt>` on `/notifications/stream`.
 */
export function createLocalEndpointAuthMiddleware(
  options: LocalEndpointAuthOptions = {},
): (req: Request, res: Response, next: NextFunction) => void {
  const requireLoopbackHost = options.requireLoopbackHost === true;

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = readHeaderValue(req.headers.origin);
    const requestHost = readHeaderValue(req.headers.host);
    const allowedOriginsEnv = options.allowedOriginsEnv;

    if (origin && !isAllowedOrigin(origin, { requestHost, allowedOriginsEnv })) {
      res.status(403).json({
        error: 'Forbidden origin',
        code: 'ORIGIN_FORBIDDEN',
      });
      return;
    }

    if (requestHost) {
      const normalizedHost = normalizeHostHeader(requestHost);
      const allowedHosts = getAllowedOriginHosts(parseAllowedOriginsEnv(allowedOriginsEnv));
      const hostAllowed = Boolean(
        normalizedHost
        && (
          isLoopbackHostname(normalizedHost.hostname)
          || (!requireLoopbackHost && isPrivateOrLanHostname(normalizedHost.hostname))
          || allowedHosts.has(normalizedHost.host)
        ),
      );
      if (!hostAllowed) {
        res.status(403).json({
          error: 'Forbidden host header',
          code: 'HOST_FORBIDDEN',
        });
        return;
      }
    } else if (requireLoopbackHost) {
      res.status(403).json({
        error: 'Host header is required',
        code: 'HOST_FORBIDDEN',
      });
      return;
    }

    void authenticateTokenOrLocalDispatch(req, res, next);
  };
}

/** Unified middleware protecting `/mcp/group`, `/mcp/tasks`, and `/mcp/agents`. */
export const authenticateMcpRequest = createLocalEndpointAuthMiddleware({
  requireLoopbackHost: true,
});

/** Unified middleware protecting `/api/group/*` including `/notifications/stream` SSE. */
export const authenticateGroupChatRequest = createLocalEndpointAuthMiddleware({
  requireLoopbackHost: false,
});
