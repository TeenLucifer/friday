import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const REDACT_ACTOR_TOKEN_REGEX = /\bfmat1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

function redactSecrets(text: string): string {
  return text.replace(REDACT_ACTOR_TOKEN_REGEX, 'fmat1.[REDACTED]');
}

function readFallbackDispatchToken(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.FRIDAY_DISPATCH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const customPath = env.FRIDAY_DISPATCH_TOKEN_PATH?.trim() || env.CLOUDCLI_DISPATCH_TOKEN_PATH?.trim();
  const dataDir =
    env.FRIDAY_DATA_DIR?.trim()
    || env.CLOUDCLI_DATA_DIR?.trim()
    || path.join(os.homedir(), '.cloudcli');
  const tokenPath = customPath || path.join(dataDir, 'local-dispatch-token');
  try {
    if (fs.existsSync(tokenPath)) {
      const token = fs.readFileSync(tokenPath, 'utf8').trim();
      if (token) return token;
    }
  } catch {
    // Ignore unreadable fallback token file.
  }
  return '';
}

export function normalizeSingleLineJsonFrame(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed.replace(/\r?\n/g, ' ');
  }
}

function parseSseDataPayloads(rawBody: string): string[] {
  const results: string[] = [];
  const blocks = rawBody.split(/\r?\n\r?\n/);
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice('data:'.length).trimStart());
      }
    }
    const joined = dataLines.join('\n').trim();
    if (joined) {
      const normalized = normalizeSingleLineJsonFrame(joined);
      if (normalized) {
        results.push(normalized);
      }
    }
  }
  return results;
}

export type ForwardJsonRpcOptions = {
  endpointUrl: string;
  actorToken?: string;
  dispatchToken?: string;
  timeoutMs?: number;
};

/**
 * Forwards a single JSON-RPC line from AGY stdio to FRIDAY's local Streamable HTTP `/mcp/*`
 * endpoint, injecting `X-Friday-Actor-Token` from the PTY's `FRIDAY_ACTOR_TOKEN` env var.
 */
export async function forwardJsonRpcLine(
  rawLine: string,
  options: ForwardJsonRpcOptions,
): Promise<string[]> {
  const trimmed = rawLine.trim();
  if (!trimmed) return [];

  let requestId: unknown = undefined;
  let hasId = false;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && 'id' in parsed) {
      hasId = true;
      requestId = parsed.id;
    }
  } catch {
    return [
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Invalid JSON-RPC payload' },
      }),
    ];
  }

  const parsedUrl = new URL(options.endpointUrl);
  const isHttps = parsedUrl.protocol === 'https:';
  const transport = isHttps ? https : http;
  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(trimmed, 'utf8'),
    Accept: 'application/json, text/event-stream',
  };
  if (options.dispatchToken?.trim()) {
    headers['X-Dispatch-Token'] = options.dispatchToken.trim();
  }
  if (options.actorToken?.trim()) {
    headers['X-Friday-Actor-Token'] = options.actorToken.trim();
  }

  return await new Promise<string[]>((resolve) => {
    const req = transport.request(
      parsedUrl,
      {
        method: 'POST',
        headers,
        timeout: options.timeoutMs ?? 60_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 500;
          const bodyText = Buffer.concat(chunks).toString('utf8').trim();
          const contentType = String(res.headers['content-type'] ?? '').toLowerCase();

          if (!hasId && (statusCode === 202 || statusCode === 204 || !bodyText)) {
            resolve([]);
            return;
          }

          if (statusCode >= 200 && statusCode < 300) {
            if (!bodyText) {
              resolve([]);
              return;
            }
            if (contentType.includes('text/event-stream')) {
              resolve(parseSseDataPayloads(bodyText));
              return;
            }
            const normalized = normalizeSingleLineJsonFrame(bodyText);
            resolve(normalized ? [normalized] : []);
            return;
          }

          if (!hasId) {
            resolve([]);
            return;
          }

          let errorMessage = `MCP HTTP ${statusCode}`;
          if (bodyText) {
            try {
              const parsedErr = JSON.parse(bodyText) as {
                jsonrpc?: string;
                error?: string | { message?: string };
                code?: string;
              };
              if (parsedErr.jsonrpc === '2.0' && parsedErr.error && typeof parsedErr.error === 'object') {
                resolve([normalizeSingleLineJsonFrame(redactSecrets(bodyText))]);
                return;
              }
              const detail = typeof parsedErr.error === 'string' ? parsedErr.error : '';
              const code = typeof parsedErr.code === 'string' ? parsedErr.code : '';
              if (code || detail) {
                errorMessage = `${code ? `${code}: ` : ''}${detail || errorMessage}`;
              }
            } catch {
              errorMessage = `${errorMessage}: ${bodyText.slice(0, 200)}`;
            }
          }

          resolve([
            JSON.stringify({
              jsonrpc: '2.0',
              id: requestId ?? null,
              error: {
                code: -32000,
                message: redactSecrets(errorMessage),
              },
            }),
          ]);
        });
        res.on('error', (err) => {
          if (!hasId) {
            resolve([]);
            return;
          }
          resolve([
            JSON.stringify({
              jsonrpc: '2.0',
              id: requestId ?? null,
              error: {
                code: -32000,
                message: redactSecrets(`MCP stream error: ${err.message}`),
              },
            }),
          ]);
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('MCP bridge request timed out'));
    });
    req.on('error', (err) => {
      if (!hasId) {
        resolve([]);
        return;
      }
      resolve([
        JSON.stringify({
          jsonrpc: '2.0',
          id: requestId ?? null,
          error: {
            code: -32000,
            message: redactSecrets(`MCP bridge request failed: ${err.message}`),
          },
        }),
      ]);
    });

    req.write(trimmed);
    req.end();
  });
}

export function isBridgeMainEntrypoint(
  importMetaUrl: string,
  argv1: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof argv1 !== 'string' || argv1.trim().length === 0) {
    return false;
  }
  const isWin = platform === 'win32';
  const pathImpl = isWin ? path.win32 : path.posix;
  const canonicalize = (filePath: string): string => {
    const resolved = pathImpl.resolve(filePath);
    let real = resolved;
    if (platform === process.platform) {
      try {
        real = fs.realpathSync(resolved);
      } catch {
        // Fallback to resolved path when target is synthetic or does not exist in unit tests.
      }
    }
    return isWin ? real.toLowerCase() : real;
  };
  try {
    const selfPath = fileURLToPath(importMetaUrl, { windows: isWin });
    return canonicalize(selfPath) === canonicalize(argv1);
  } catch {
    return false;
  }
}

function runStdioBridgeCli(): void {
  const endpointUrl = process.argv[2]?.trim();
  if (!endpointUrl) {
    process.stderr.write('[friday-mcp-bridge] Usage: node mcp-stdio-bridge <endpointUrl>\n');
    process.exit(1);
  }
  const actorToken = process.env.FRIDAY_ACTOR_TOKEN?.trim() || '';
  const dispatchToken = readFallbackDispatchToken(process.env);

  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
      process.exit(0);
    }
  });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const inFlight = new Set<Promise<void>>();

  rl.on('line', (line) => {
    const task = forwardJsonRpcLine(line, {
      endpointUrl,
      actorToken,
      dispatchToken,
    })
      .then((responses) => {
        for (const payload of responses) {
          if (payload && !process.stdout.destroyed) {
            process.stdout.write(`${payload}\n`);
          }
        }
      })
      .catch(() => {
        // Errors are already encoded as JSON-RPC frames by forwardJsonRpcLine.
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  });

  rl.on('close', () => {
    void Promise.allSettled([...inFlight]).finally(() => {
      process.exit(0);
    });
  });
}

if (isBridgeMainEntrypoint(import.meta.url, process.argv[1])) {
  runStdioBridgeCli();
}
