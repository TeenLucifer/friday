import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { resolveFridayDataDir } from '@/shared/data-dir.js';

const REDACT_ACTOR_TOKEN_REGEX = /\bfmat1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

export type FridayMcpServerSlug = 'group' | 'tasks' | 'agents';

export const FRIDAY_PI_SESSION_ID_ENV = 'FRIDAY_PI_SESSION_ID';
export const FRIDAY_SERVER_PORT_ENV = 'FRIDAY_SERVER_PORT';

export function resolveFridayPiBridgeExtensionPath(dataDir?: string): string {
  const rootDir = dataDir ?? resolveFridayDataDir();
  return path.join(rootDir, 'extensions', 'friday-pi-bridge.ts');
}

export function resolvePiRuntimeStatusDir(dataDir?: string): string {
  const rootDir = dataDir ?? resolveFridayDataDir();
  return path.join(rootDir, 'runtime-status');
}

export function resolvePiRuntimeStatusFilePath(pid: number, dataDir?: string): string {
  return path.join(resolvePiRuntimeStatusDir(dataDir), `pi-${pid}.json`);
}

function redactSecrets(text: string): string {
  return text.replace(REDACT_ACTOR_TOKEN_REGEX, 'fmat1.[REDACTED]');
}

function parseSseOrJsonRpcResult(rawBody: string, contentType: string): unknown {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream')) {
    const blocks = trimmed.split(/\r?\n\r?\n/);
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const dataLines: string[] = [];
      for (const line of blocks[i]!.split(/\r?\n/)) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice('data:'.length).trimStart());
        }
      }
      const joined = dataLines.join('\n').trim();
      if (!joined) continue;
      try {
        return JSON.parse(joined);
      } catch {
        // Keep scanning earlier SSE frames.
      }
    }
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Direct HTTP JSON-RPC helper mirroring the embedded Pi extension's MCP transport.
 * Sends `X-Friday-Actor-Token` + `X-Dispatch-Token` to local `127.0.0.1:<port>/mcp/<server>`.
 */
export async function callFridayMcpToolHttp(options: {
  server: FridayMcpServerSlug;
  toolName: string;
  args?: Record<string, unknown>;
  serverPort?: number;
  actorToken?: string;
  dispatchToken?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; statusCode: number; text: string; raw?: unknown }> {
  const port = options.serverPort ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const endpointUrl = new URL(`http://127.0.0.1:${port}/mcp/${options.server}`);
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'tools/call',
    params: {
      name: options.toolName,
      arguments: options.args ?? {},
    },
  });

  const headers: http.OutgoingHttpHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    Accept: 'application/json, text/event-stream',
  };
  if (options.dispatchToken?.trim()) {
    headers['X-Dispatch-Token'] = options.dispatchToken.trim();
  }
  if (options.actorToken?.trim()) {
    headers['X-Friday-Actor-Token'] = options.actorToken.trim();
  }

  return await new Promise((resolve) => {
    const req = http.request(
      endpointUrl,
      {
        method: 'POST',
        headers,
        timeout: options.timeoutMs ?? 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const statusCode = res.statusCode ?? 500;
          const bodyText = Buffer.concat(chunks).toString('utf8');
          const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
          const parsed = parseSseOrJsonRpcResult(bodyText, contentType) as Record<string, unknown> | null;

          if (statusCode < 200 || statusCode >= 300) {
            const errMsg =
              (parsed?.error && typeof parsed.error === 'object'
                ? String((parsed.error as Record<string, unknown>).message ?? '')
                : typeof parsed?.error === 'string'
                  ? parsed.error
                  : '')
              || bodyText.slice(0, 300)
              || `MCP HTTP ${statusCode}`;
            resolve({ ok: false, statusCode, text: redactSecrets(errMsg), raw: parsed });
            return;
          }

          if (parsed?.error && typeof parsed.error === 'object') {
            const msg = String((parsed.error as Record<string, unknown>).message ?? 'MCP tool error');
            resolve({ ok: false, statusCode, text: redactSecrets(msg), raw: parsed });
            return;
          }

          const result = parsed?.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
          const textParts = Array.isArray(result?.content)
            ? result.content
                .map((entry) => (typeof entry?.text === 'string' ? entry.text : ''))
                .filter(Boolean)
            : [];
          const text = textParts.length > 0 ? textParts.join('\n') : (bodyText.trim() || 'ok');
          resolve({
            ok: result?.isError !== true,
            statusCode,
            text: redactSecrets(text),
            raw: parsed,
          });
        });
        res.on('error', (err) => {
          resolve({ ok: false, statusCode: 0, text: redactSecrets(err.message || 'MCP stream error') });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('MCP request timed out'));
    });
    req.on('error', (err) => {
      resolve({ ok: false, statusCode: 0, text: redactSecrets(err.message || 'MCP request failed') });
    });

    req.write(payload);
    req.end();
  });
}

/**
 * Generates the self-contained, zero-dependency TypeScript extension loaded by Pi (`pi -e <path>`).
 * Contains ZERO secrets on disk: reads `FRIDAY_ACTOR_TOKEN` & `FRIDAY_DISPATCH_TOKEN` solely from
 * the PTY process environment at runtime, proxies local `/mcp/{group,tasks,agents}` tools, and
 * atomically writes `<dataDir>/runtime-status/pi-<pid>.json` on `agent_start` / `agent_end`.
 */
export function buildFridayPiBridgeExtensionSource(): string {
  return `// Auto-generated by FRIDAY Workbench (v3.3.0). Zero third-party dependencies; zero secrets stored.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const REDACT_ACTOR_TOKEN_REGEX = /\\bfmat1\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\b/g;

function redactSecrets(text: string): string {
  return text.replace(REDACT_ACTOR_TOKEN_REGEX, 'fmat1.[REDACTED]');
}

function resolveDataDir(): string {
  return (
    process.env.FRIDAY_DATA_DIR?.trim()
    || path.join(os.homedir(), '.friday')
  );
}

function resolveDispatchToken(): string {
  const fromEnv = process.env.FRIDAY_DISPATCH_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const customPath = process.env.FRIDAY_DISPATCH_TOKEN_PATH?.trim() || process.env.CLOUDCLI_DISPATCH_TOKEN_PATH?.trim();
  const tokenPath = customPath || path.join(resolveDataDir(), 'local-dispatch-token');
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

function resolveServerPort(): number {
  const parsed = Number.parseInt(process.env.FRIDAY_SERVER_PORT || process.env.SERVER_PORT || '3001', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 3001;
}

function parseRpcBody(rawBody: string, contentType: string): Record<string, unknown> | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;
  if (contentType.includes('text/event-stream')) {
    const blocks = trimmed.split(/\\r?\\n\\r?\\n/);
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const lines = blocks[i].split(/\\r?\\n/).filter((l) => l.startsWith('data:'));
      const joined = lines.map((l) => l.slice(5).trimStart()).join('\\n').trim();
      if (!joined) continue;
      try {
        return JSON.parse(joined) as Record<string, unknown>;
      } catch {
        // Keep scanning.
      }
    }
    return null;
  }
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function callFridayMcp(
  server: 'group' | 'tasks' | 'agents',
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ content: Array<{ type: 'text'; text: string }>; details: Record<string, unknown>; isError?: boolean }> {
  const url = new URL(\`http://127.0.0.1:\${resolveServerPort()}/mcp/\${server}\`);
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: Date.now(),
    method: 'tools/call',
    params: { name: toolName, arguments: args ?? {} },
  });
  const headers: Record<string, string | number> = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload, 'utf8'),
    Accept: 'application/json, text/event-stream',
  };
  const dispatchToken = resolveDispatchToken();
  if (dispatchToken) headers['X-Dispatch-Token'] = dispatchToken;
  const actorToken = process.env.FRIDAY_ACTOR_TOKEN?.trim() || '';
  if (actorToken) headers['X-Friday-Actor-Token'] = actorToken;

  return await new Promise((resolve) => {
    const req = http.request(url, { method: 'POST', headers, timeout: 30_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const statusCode = res.statusCode ?? 500;
        const bodyText = Buffer.concat(chunks).toString('utf8');
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        const parsed = parseRpcBody(bodyText, contentType);
        if (statusCode < 200 || statusCode >= 300) {
          const errText =
            (parsed?.error && typeof parsed.error === 'object'
              ? String((parsed.error as Record<string, unknown>).message ?? '')
              : typeof parsed?.error === 'string'
                ? parsed.error
                : '')
            || bodyText.slice(0, 300)
            || \`MCP HTTP \${statusCode}\`;
          resolve({ content: [{ type: 'text', text: redactSecrets(errText) }], details: {}, isError: true });
          return;
        }
        if (parsed?.error && typeof parsed.error === 'object') {
          const msg = String((parsed.error as Record<string, unknown>).message ?? 'MCP error');
          resolve({ content: [{ type: 'text', text: redactSecrets(msg) }], details: {}, isError: true });
          return;
        }
        const result = parsed?.result as { content?: Array<{ type?: string; text?: string }>; isError?: boolean } | undefined;
        const texts = Array.isArray(result?.content)
          ? result.content.map((item) => (typeof item?.text === 'string' ? item.text : '')).filter(Boolean)
          : [];
        const text = texts.length > 0 ? texts.join('\\n') : (bodyText.trim() || 'ok');
        resolve({
          content: [{ type: 'text', text: redactSecrets(text) }],
          details: {},
          ...(result?.isError ? { isError: true } : {}),
        });
      });
      res.on('error', (err) => {
        resolve({ content: [{ type: 'text', text: redactSecrets(err.message || 'MCP stream error') }], details: {}, isError: true });
      });
    });
    req.on('timeout', () => req.destroy(new Error('MCP request timed out')));
    req.on('error', (err) => {
      resolve({ content: [{ type: 'text', text: redactSecrets(err.message || 'MCP request failed') }], details: {}, isError: true });
    });
    req.write(payload);
    req.end();
  });
}

function extractToolParams(arg1: unknown, arg2: unknown): Record<string, unknown> {
  if (arg2 && typeof arg2 === 'object' && !Array.isArray(arg2)) {
    return arg2 as Record<string, unknown>;
  }
  if (arg1 && typeof arg1 === 'object' && !Array.isArray(arg1)) {
    return arg1 as Record<string, unknown>;
  }
  return {};
}

export default function fridayPiBridgeExtension(pi: {
  on?: (event: string, handler: (...args: unknown[]) => void) => void;
  registerTool?: (tool: Record<string, unknown>) => void;
}) {
  const statusDir = path.join(resolveDataDir(), 'runtime-status');
  const statusFile = path.join(statusDir, \`pi-\${process.pid}.json\`);
  const startedAt = Date.now();
  // P1-4: Preserve FRIDAY_PI_SESSION_ID as the immutable primary mapping key for cross-platform PID lookup.
  const boundSessionId = process.env.FRIDAY_PI_SESSION_ID?.trim() || '';
  let nativeSessionId = '';
  let nativeSessionFile = '';

  const writeRuntimeStatus = (status: 'busy' | 'idle'): void => {
    try {
      fs.mkdirSync(statusDir, { recursive: true, mode: 0o700 });
      const payload = JSON.stringify({
        pid: process.pid,
        sessionId: boundSessionId || nativeSessionId,
        ...(nativeSessionId ? { nativeSessionId } : {}),
        ...(nativeSessionFile ? { sessionFile: nativeSessionFile } : {}),
        status,
        statusUpdatedAt: Date.now(),
        startedAt,
      });
      const tmpFile = \`\${statusFile}.\${Date.now()}.tmp\`;
      fs.writeFileSync(tmpFile, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, statusFile);
    } catch {
      // Best-effort status reporting must never disrupt Pi execution.
    }
  };

  const cleanupRuntimeStatus = (): void => {
    try {
      if (fs.existsSync(statusFile)) fs.unlinkSync(statusFile);
    } catch {
      // Ignore cleanup errors on exit.
    }
  };

  writeRuntimeStatus('idle');
  pi.on?.('agent_start', () => writeRuntimeStatus('busy'));
  pi.on?.('agent_end', () => writeRuntimeStatus('idle'));
  pi.on?.('session_start', (ev: unknown, ctx: unknown) => {
    const evObj = ev && typeof ev === 'object' ? (ev as Record<string, unknown>) : null;
    const ctxObj = ctx && typeof ctx === 'object' ? (ctx as Record<string, unknown>) : null;
    const mgr = ctxObj?.sessionManager && typeof ctxObj.sessionManager === 'object'
      ? (ctxObj.sessionManager as { getSessionId?: () => string; getSessionFile?: () => string })
      : null;
    const detectedId =
      (typeof evObj?.sessionId === 'string' && evObj.sessionId.trim())
      || (typeof mgr?.getSessionId === 'function' ? String(mgr.getSessionId() ?? '').trim() : '');
    const detectedFile = typeof mgr?.getSessionFile === 'function' ? String(mgr.getSessionFile() ?? '').trim() : '';
    if (detectedId) nativeSessionId = detectedId;
    if (detectedFile) nativeSessionFile = detectedFile;
    writeRuntimeStatus('idle');
  });
  pi.on?.('session_shutdown', cleanupRuntimeStatus);
  process.once('exit', cleanupRuntimeStatus);

  const registerTool = pi.registerTool?.bind(pi);
  if (!registerTool) return;

  const tools: Array<{
    name: string;
    label: string;
    description: string;
    server: 'group' | 'tasks' | 'agents';
    mcpTool: string;
    parameters: Record<string, unknown>;
  }> = [
    {
      name: 'friday_send_group_message',
      label: 'FRIDAY Send Group Message',
      description: 'Send a message to a FRIDAY project group, main group, or DM via friday-group MCP.',
      server: 'group',
      mcpTool: 'send_group_message',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string' },
          channelId: { type: 'string' },
          toAgentId: { type: 'string' },
          toMemberId: { type: 'string' },
          toTaskId: { type: 'string' },
          toNodeId: { type: 'string' },
          toSessionId: { type: 'string' },
          mentions: { type: 'array', items: { type: 'string' } },
          taskId: { type: 'string' },
          sessionId: { type: 'string' },
          needsUserAttention: { type: 'boolean' },
        },
        required: ['content'],
      },
    },
    {
      name: 'friday_read_group_messages',
      label: 'FRIDAY Read Group Messages',
      description: 'Read messages from a FRIDAY project group, main group, or DM channel.',
      server: 'group',
      mcpTool: 'read_group_messages',
      parameters: {
        type: 'object',
        properties: {
          channelId: { type: 'string' },
          limit: { type: 'number' },
          beforeCursor: { type: 'string' },
          afterCursor: { type: 'string' },
        },
        required: [],
      },
    },
    {
      name: 'friday_list_group_members',
      label: 'FRIDAY List Group Members',
      description: 'Query FRIDAY chatroom directory with online/busy status and canonical mentionId.',
      server: 'group',
      mcpTool: 'list_group_members',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string', enum: ['all', 'local'] },
          includeDone: { type: 'boolean' },
          includeArchived: { type: 'boolean' },
        },
        required: [],
      },
    },
    {
      name: 'friday_list_my_channels',
      label: 'FRIDAY List My Channels',
      description: 'List FRIDAY channels visible to the current employee.',
      server: 'group',
      mcpTool: 'list_my_channels',
      parameters: { type: 'object', properties: {}, required: [] },
    },
    {
      name: 'friday_list_tasks',
      label: 'FRIDAY List Tasks',
      description: 'Query FRIDAY workbench tasks from friday-tasks MCP.',
      server: 'tasks',
      mcpTool: 'list_tasks',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['todo', 'in_progress', 'in_review', 'done', 'archived'] },
          parentId: { type: 'string' },
          assigneeAgentId: { type: 'string' },
          assigneeNodeId: { type: 'string' },
          query: { type: 'string' },
          includeArchived: { type: 'boolean' },
        },
        required: [],
      },
    },
    {
      name: 'friday_update_task',
      label: 'FRIDAY Update Task',
      description: 'Update metadata (title, status, priority, description, assignee) of a FRIDAY task.',
      server: 'tasks',
      mcpTool: 'update_task',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          title: { type: 'string' },
          status: { type: 'string', enum: ['todo', 'in_progress', 'in_review', 'done', 'archived'] },
          priority: { type: 'string', enum: ['low', 'medium', 'high'] },
          description: { type: 'string' },
          assigneeAgentId: { type: 'string' },
          assigneeNodeId: { type: 'string' },
          repos: { type: 'array', items: { type: 'string' } },
        },
        required: ['taskId'],
      },
    },
  ];

  for (const spec of tools) {
    registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      parameters: spec.parameters,
      async execute(arg1: unknown, arg2: unknown) {
        return callFridayMcp(spec.server, spec.mcpTool, extractToolParams(arg1, arg2));
      },
    });
  }

  registerTool({
    name: 'friday_mcp_call',
    label: 'FRIDAY MCP Call',
    description: 'Invoke any FRIDAY MCP tool on server "group", "tasks", or "agents".',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', enum: ['group', 'tasks', 'agents'] },
        tool: { type: 'string' },
        arguments: { type: 'object', properties: {}, additionalProperties: true },
      },
      required: ['server', 'tool'],
    },
    async execute(arg1: unknown, arg2: unknown) {
      const params = extractToolParams(arg1, arg2);
      const server = params.server === 'tasks' || params.server === 'agents' ? params.server : 'group';
      const tool = typeof params.tool === 'string' ? params.tool.trim() : '';
      if (!tool) {
        return { content: [{ type: 'text', text: 'Missing required parameter: tool' }], details: {}, isError: true };
      }
      const toolArgs =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      return callFridayMcp(server, tool, toolArgs);
    },
  });
}
`;
}

/**
 * Idempotently materializes `<dataDir>/extensions/friday-pi-bridge.ts` (`0700` dir, `0600` file).
 * Never writes personal actor tokens to disk.
 */
export function ensureFridayPiBridgeExtension(options: { dataDir?: string } = {}): string {
  const filePath = resolveFridayPiBridgeExtensionPath(options.dataDir);
  const content = buildFridayPiBridgeExtensionSource();

  let existing = '';
  try {
    if (fs.existsSync(filePath)) {
      existing = fs.readFileSync(filePath, 'utf8');
    }
  } catch {
    existing = '';
  }

  if (existing === content) {
    return filePath;
  }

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
      // Ignore on Windows.
    }
    fs.renameSync(tempPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o600 });
  }
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Ignore on Windows.
  }
  return filePath;
}
