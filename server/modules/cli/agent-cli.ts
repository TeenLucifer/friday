import fs from 'node:fs/promises';

import type { CliEnvironment, CliOutput } from '@/shared/types.js';

export type AgentCliTopCommand = 'chat' | 'task' | 'agent';

export type AgentCliRuntimeDeps = {
  environment: CliEnvironment;
  output: CliOutput;
  readStdin?: () => Promise<string>;
  readTextFile?: (filePath: string) => Promise<string>;
  fetchImpl?: typeof globalThis.fetch;
  defaultTimeoutMs?: number;
};

const AGENT_CLI_TOP_COMMANDS = new Set<string>(['chat', 'task', 'agent']);
const VALID_TASK_STATUSES = new Set(['todo', 'in_progress', 'in_review', 'done', 'archived']);
const VALID_TASK_PRIORITIES = new Set(['low', 'medium', 'high']);
const VALID_DELIVERY_MODES = new Set(['action', 'status']);
const VALID_SCOPES = new Set(['local', 'all']);
const VALID_AGENT_STATUSES = new Set(['active', 'archived']);
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MIN_REQUEST_TIMEOUT_MS = 1_000;
const MAX_REQUEST_TIMEOUT_MS = 120_000;
const MAX_TEXT_INPUT_BYTES = 4 * 1024 * 1024;

class CliUsageError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'CliUsageError';
    this.code = code;
  }
}

/** Returns true when `command` is one of the v3.7.0 Agent CLI command groups (`chat`, `task`, `agent`). */
export function isAgentCliCommand(command: string | undefined): command is AgentCliTopCommand {
  return typeof command === 'string' && AGENT_CLI_TOP_COMMANDS.has(command);
}

function expandKnownSecretVariants(secrets: readonly (string | null | undefined)[]): string[] {
  const variants = new Set<string>();
  for (const raw of secrets) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (clean.length < 4) continue;
    variants.add(clean);
    const jsonEscaped = JSON.stringify(clean).slice(1, -1);
    if (jsonEscaped.length >= 4) {
      variants.add(jsonEscaped);
      const doubleEscaped = JSON.stringify(jsonEscaped).slice(1, -1);
      if (doubleEscaped.length >= 4) {
        variants.add(doubleEscaped);
      }
    }
    try {
      const urlEncoded = encodeURIComponent(clean);
      if (urlEncoded.length >= 4) {
        variants.add(urlEncoded);
      }
    } catch {
      // Ignore malformed surrogate sequences.
    }
  }
  return Array.from(variants).sort((a, b) => b.length - a.length);
}

/**
 * Strictly redacts `FRIDAY_ACTOR_TOKEN` (`fmat1.*`), `X-Friday-Actor-Token`, `Bearer` tokens,
 * and exact known secret variants from any CLI error output or diagnostic string.
 */
export function redactActorSecrets(
  raw: string,
  knownSecrets: readonly (string | null | undefined)[] = [],
): string {
  if (!raw) return raw;
  let out = raw;
  for (const variant of expandKnownSecretVariants(knownSecrets)) {
    if (out.includes(variant)) {
      out = out.split(variant).join('[REDACTED]');
    }
  }
  return out
    .replace(/\bfmat1\.[A-Za-z0-9_./+=-]{4,}/g, 'fmat1.[REDACTED]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(
      /(\b(?:x-friday-actor-token|friday_actor_token|x-node-token|x-dispatch-token|authorization)\b["']?\s*[:=]\s*)(["'])((?:\\.|[^"'\\]|(?!\2)["']){4,})\2/gi,
      '$1$2[REDACTED]$2',
    )
    .replace(
      /(\b(?:x-friday-actor-token|friday_actor_token|x-node-token|x-dispatch-token|authorization)\b\\"\s*[:=]\s*\\")((?:(?!\\").){4,})(\\")/gi,
      '$1[REDACTED]$3',
    )
    .replace(
      /(\b(?:x-friday-actor-token|friday_actor_token|x-node-token|x-dispatch-token|authorization)\b["']?\s*[:=]\s*)([^"'\s,;}\]&]{4,})/gi,
      '$1[REDACTED]',
    );
}

function redactPayloadDeep(
  value: unknown,
  knownSecrets: readonly (string | null | undefined)[],
): unknown {
  if (typeof value === 'string') {
    return redactActorSecrets(value, knownSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPayloadDeep(item, knownSecrets));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactPayloadDeep(val, knownSecrets);
    }
    return out;
  }
  return value;
}

async function readProcessStdinUtf8(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliUsageError(
      'STDIN_IS_TTY',
      'Standard input is an interactive TTY; pipe content or redirect a heredoc when using --stdin / --description-stdin.',
    );
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    totalBytes += buf.length;
    if (totalBytes > MAX_TEXT_INPUT_BYTES) {
      throw new CliUsageError(
        'CONTENT_TOO_LARGE',
        `Standard input exceeds maximum allowed size (${MAX_TEXT_INPUT_BYTES} bytes).`,
      );
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readDiskTextFileUtf8(filePath: string): Promise<string> {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new CliUsageError('CONTENT_FILE_INVALID', `Not a regular file: ${filePath}`);
  }
  if (stat.size > MAX_TEXT_INPUT_BYTES) {
    throw new CliUsageError(
      'CONTENT_TOO_LARGE',
      `File exceeds maximum allowed size (${MAX_TEXT_INPUT_BYTES} bytes): ${filePath}`,
    );
  }
  return fs.readFile(filePath, 'utf8');
}

function normalizeMultilineInput(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
}

type OptionSpec = {
  type: 'string' | 'boolean' | 'string[]';
  canonical: string;
};

type ParsedSubcommandArgs = {
  positionals: string[];
  strings: Record<string, string>;
  booleans: Record<string, boolean>;
  lists: Record<string, string[]>;
  pretty: boolean;
  help: boolean;
  serverUrl?: string;
  timeoutMs?: number;
};

function parseBooleanLiteral(raw: string, optionLabel: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (lower === '1' || lower === 'true' || lower === 'yes') return true;
  if (lower === '0' || lower === 'false' || lower === 'no') return false;
  throw new CliUsageError('INVALID_ARGUMENTS', `Invalid boolean value for ${optionLabel}: ${raw}`);
}

function parseSubcommandArgs(
  args: readonly string[],
  specMap: Record<string, OptionSpec>,
): ParsedSubcommandArgs {
  const allSpecs: Record<string, OptionSpec> = {
    '--pretty': { type: 'boolean', canonical: '__pretty' },
    '--help': { type: 'boolean', canonical: '__help' },
    '-h': { type: 'boolean', canonical: '__help' },
    '--server-url': { type: 'string', canonical: '__serverUrl' },
    '--timeout-ms': { type: 'string', canonical: '__timeoutMs' },
    ...specMap,
  };

  const positionals: string[] = [];
  const strings: Record<string, string> = {};
  const booleans: Record<string, boolean> = {};
  const lists: Record<string, string[]> = {};

  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!token.startsWith('-') || token === '-') {
      positionals.push(token);
      continue;
    }

    let flagName = token;
    let inlineValue: string | undefined;
    const eqIndex = token.indexOf('=');
    if (eqIndex > 0) {
      flagName = token.slice(0, eqIndex);
      inlineValue = token.slice(eqIndex + 1);
    }

    const spec = allSpecs[flagName];
    if (!spec) {
      throw new CliUsageError('INVALID_ARGUMENTS', `Unknown option: ${flagName}`);
    }

    if (spec.type === 'boolean') {
      booleans[spec.canonical] =
        inlineValue !== undefined ? parseBooleanLiteral(inlineValue, flagName) : true;
      continue;
    }

    let value: string;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      const next = args[i + 1];
      if (next === undefined || (next.startsWith('--') && next in allSpecs)) {
        throw new CliUsageError('INVALID_ARGUMENTS', `Option ${flagName} requires a value`);
      }
      value = next;
      i += 1;
    }

    if (spec.type === 'string[]') {
      const bucket = lists[spec.canonical] ?? [];
      bucket.push(value);
      lists[spec.canonical] = bucket;
    } else {
      strings[spec.canonical] = value;
    }
  }

  let timeoutMs: number | undefined;
  if (strings.__timeoutMs !== undefined) {
    const parsed = Number.parseInt(strings.__timeoutMs, 10);
    if (!Number.isFinite(parsed) || parsed < MIN_REQUEST_TIMEOUT_MS || parsed > MAX_REQUEST_TIMEOUT_MS) {
      throw new CliUsageError(
        'INVALID_ARGUMENTS',
        `Option --timeout-ms must be an integer between ${MIN_REQUEST_TIMEOUT_MS} and ${MAX_REQUEST_TIMEOUT_MS}`,
      );
    }
    timeoutMs = parsed;
  }

  return {
    positionals,
    strings,
    booleans,
    lists,
    pretty: Boolean(booleans.__pretty),
    help: Boolean(booleans.__help),
    serverUrl: strings.__serverUrl,
    timeoutMs,
  };
}

function requireNoPositionals(positionals: readonly string[], commandLabel: string): void {
  if (positionals.length > 0) {
    throw new CliUsageError(
      'INVALID_ARGUMENTS',
      `Unexpected positional argument(s) for "${commandLabel}": ${positionals.join(' ')}`,
    );
  }
}

function requireSinglePositional(
  positionals: readonly string[],
  argName: string,
  commandLabel: string,
): string {
  const first = positionals[0]?.trim();
  if (!first) {
    throw new CliUsageError('INVALID_ARGUMENTS', `Missing required <${argName}> for "${commandLabel}"`);
  }
  if (positionals.length > 1) {
    throw new CliUsageError(
      'INVALID_ARGUMENTS',
      `Unexpected extra positional argument(s) for "${commandLabel}": ${positionals.slice(1).join(' ')}`,
    );
  }
  return first;
}

function parsePositiveIntOption(raw: string, flagName: string, max?: number): number {
  if (!/^\d+$/.test(raw.trim())) {
    throw new CliUsageError('INVALID_ARGUMENTS', `Option ${flagName} must be a positive integer`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 1 || (max !== undefined && value > max)) {
    throw new CliUsageError(
      'INVALID_ARGUMENTS',
      max !== undefined
        ? `Option ${flagName} must be an integer between 1 and ${max}`
        : `Option ${flagName} must be a positive integer`,
    );
  }
  return value;
}

function validateEnumOption(raw: string, allowed: ReadonlySet<string>, flagName: string): string {
  const clean = raw.trim();
  if (!allowed.has(clean)) {
    throw new CliUsageError(
      'INVALID_ARGUMENTS',
      `Invalid value for ${flagName}: "${raw}". Expected one of: ${Array.from(allowed).join(', ')}`,
    );
  }
  return clean;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (
    normalized === 'localhost'
    || normalized === '::1'
    || normalized === '0:0:0:0:0:0:0:1'
    || normalized.endsWith('.localhost')
  ) {
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/.test(normalized)) {
    const octets = normalized.split('.').map((part) => Number.parseInt(part, 10));
    return octets.every((num) => num >= 0 && num <= 255);
  }
  return false;
}

function resolveServerBaseUrl(env: CliEnvironment, overrideUrl?: string): URL {
  const raw =
    overrideUrl?.trim()
    || env.FRIDAY_SERVER_URL?.trim()
    || `http://127.0.0.1:${env.FRIDAY_SERVER_PORT?.trim() || env.SERVER_PORT?.trim() || env.PORT?.trim() || '3001'}`;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new CliUsageError('INVALID_SERVER_URL', `Invalid FRIDAY server URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CliUsageError(
      'INVALID_SERVER_URL',
      `Unsupported FRIDAY server URL protocol "${parsed.protocol}"; expected http: or https:.`,
    );
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new CliUsageError(
      'NON_LOOPBACK_SERVER_URL',
      `Refusing to send FRIDAY_ACTOR_TOKEN to non-loopback host "${parsed.hostname}".`,
    );
  }
  return parsed;
}

function buildActorEndpointUrl(
  baseUrl: URL,
  endpointPath: string,
  query?: Record<string, string | undefined>,
): string {
  const target = new URL(baseUrl.href);
  const basePath = target.pathname.replace(/\/+$/, '');
  const normalizedEndpoint = endpointPath.startsWith('/') ? endpointPath : `/${endpointPath}`;
  target.pathname = `${basePath}${normalizedEndpoint}`;
  target.search = '';
  target.hash = '';

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') {
        target.searchParams.set(key, value);
      }
    }
  }
  return target.toString();
}

function formatAgentCliHelp(group?: AgentCliTopCommand): string {
  if (group === 'chat') {
    return [
      'Usage: friday chat <subcommand> [options]',
      '',
      'Subcommands:',
      '  send       Send a message to a group/project/DM channel (POST /actor/chat/send)',
      '             Content (pick one): --stdin | --content-file <path> (--file) | --content <text>',
      '             Target: --channel <id> | --to-agent <id> | --to-member <id> | --to-task <id>',
      '                     --to-node <peerId> | --to-session <sid>',
      '             Options: --mention <id> (repeatable) | --mentions <csv> | --delivery-mode action|status',
      '                      --artifact <path> (repeatable) | --needs-user-attention | --client-msg-id <id>',
      '                      --session-id <sid> | --task-id <id> | --task-title <t> | --agent-id <id>',
      '                      --provider <p> | --sender-name <n> | --pretty',
      '  read       Read channel messages (GET /actor/chat/messages)',
      '             Options: --channel <id> | --after <cursor> | --before <cursor> | --limit <n> | --no-mark-read',
      '  channels   List visible channels (GET /actor/chat/channels)',
      '             Options: --include-archived | --include-hidden',
      '  members    List channel/group members (GET /actor/chat/members)',
      '             Options: --channel <id> | --scope local|all | --include-offline | --include-archived',
    ].join('\n');
  }
  if (group === 'task') {
    return [
      'Usage: friday task <subcommand> [options]',
      '',
      'Subcommands:',
      '  list                  List tasks/projects (GET /actor/tasks)',
      '                        Options: --status <s> | --parent <id> | --assignee <agentId> | --assignee-node <peerId>',
      '                                 --query <q> | --include-archived',
      '  get <taskId>          Get task detail & subtasks (GET /actor/tasks/:taskId)',
      '  create                Create a project or 1-level subtask (POST /actor/tasks)',
      '                        Required: --title <t>',
      '                        Options: --id <slug> | --parent <id> | --status <s> | --priority low|medium|high',
      '                                 --description <d> | --description-stdin | --description-file <path>',
      '                                 --assignee <agentId> | --assignee-node <peerId> | --repo <r> (repeatable)',
      '                                 --caller-task-id <id>',
      '  update <taskId>       Update task fields (PATCH /actor/tasks/:taskId)',
      '                        Options: --title <t> | --status <s> | --priority low|medium|high',
      '                                 --description <d> | --description-stdin | --description-file <path>',
      '                                 --assignee <agentId> | --assignee-node <peerId> | --clear-assignee',
      '                                 --repo <r> (repeatable)',
      '  attach <taskId>       Attach an artifact file (POST /actor/tasks/:taskId/artifacts)',
      '                        Required: --path <p>   Optional: --label <l>',
      '  bind <taskId>         Bind a member to a project (POST /actor/tasks/:taskId/members)',
      '                        Required: --agent <agentId>   Optional: --agent-node <peerId> | --role <role>',
      '  unbind <taskId>       Unbind a member from a project (DELETE /actor/tasks/:taskId/members/:agentId)',
      '                        Required: --agent <agentId>   Optional: --agent-node <peerId>',
    ].join('\n');
  }
  if (group === 'agent') {
    return [
      'Usage: friday agent <subcommand> [options]',
      '',
      'Subcommands:',
      '  list                  List persistent agents (GET /actor/agents)',
      '                        Options: --scope local|all | --status active|archived | --query <q> | --include-archived',
      '  get <agentId>         Get full agent profile (GET /actor/agents/:agentId)',
      '  create                Create persistent agent (coordinator-only, POST /actor/agents)',
      '                        Required: --name <n>',
      '                        Options: --id <slug> | --provider <p> | --model <m> | --effort <e>',
      '                                 --service-tier <t> | --avatar <num> | --persona <text> | --persona-stdin',
      '  update <agentId>      Update agent profile (PATCH /actor/agents/:agentId)',
      '                        Options: --name <n> | --status active|archived | --avatar <num>',
      '                                 --provider <p> | --session-id <sid>',
    ].join('\n');
  }
  return [
    'Usage: friday <chat|task|agent> <subcommand> [options]',
    '',
    'Run "friday chat --help", "friday task --help", or "friday agent --help" for subcommand details.',
  ].join('\n');
}

type ActorRequestDescriptor = {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  pretty: boolean;
  serverUrl?: string;
  timeoutMs?: number;
};

async function resolveOptionalTextSource(
  parsed: ParsedSubcommandArgs,
  options: {
    inlineKey: string;
    stdinKey: string;
    fileKey?: string;
    inlineFlag: string;
    stdinFlag: string;
    fileFlag?: string;
    required: boolean;
    allowEmpty?: boolean;
  },
  deps: AgentCliRuntimeDeps,
): Promise<string | undefined> {
  const hasInline = parsed.strings[options.inlineKey] !== undefined;
  const hasStdin = Boolean(parsed.booleans[options.stdinKey]);
  const hasFile = options.fileKey ? parsed.strings[options.fileKey] !== undefined : false;

  const selectedCount = Number(hasInline) + Number(hasStdin) + Number(hasFile);
  if (selectedCount > 1) {
    const choices = [options.stdinFlag, options.fileFlag, options.inlineFlag].filter(Boolean).join(', ');
    throw new CliUsageError(
      'INVALID_ARGUMENTS',
      `Specify only one text source among: ${choices}`,
    );
  }
  if (selectedCount === 0) {
    if (options.required) {
      const choices = [options.stdinFlag, options.fileFlag, options.inlineFlag].filter(Boolean).join(', ');
      throw new CliUsageError(
        'INVALID_ARGUMENTS',
        `Missing required text input; specify one of: ${choices}`,
      );
    }
    return undefined;
  }

  let text: string;
  if (hasStdin) {
    const readStdin = deps.readStdin ?? readProcessStdinUtf8;
    text = normalizeMultilineInput(await readStdin());
  } else if (hasFile && options.fileKey) {
    const filePath = parsed.strings[options.fileKey]!;
    const readTextFile = deps.readTextFile ?? readDiskTextFileUtf8;
    try {
      text = normalizeMultilineInput(await readTextFile(filePath));
    } catch (error) {
      if (error instanceof CliUsageError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new CliUsageError('CONTENT_FILE_READ_FAILED', `Failed to read file "${filePath}": ${msg}`);
    }
  } else {
    text = parsed.strings[options.inlineKey]!;
  }

  if (!options.allowEmpty && text.trim().length === 0) {
    throw new CliUsageError('EMPTY_CONTENT', 'Text content cannot be empty.');
  }
  return text;
}

async function buildChatRequest(
  subcommand: string | undefined,
  restArgs: readonly string[],
  deps: AgentCliRuntimeDeps,
): Promise<ActorRequestDescriptor | { helpText: string }> {
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    return { helpText: formatAgentCliHelp('chat') };
  }

  switch (subcommand) {
    case 'send': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--stdin': { type: 'boolean', canonical: 'stdin' },
        '--content-file': { type: 'string', canonical: 'contentFile' },
        '--file': { type: 'string', canonical: 'contentFile' },
        '--content': { type: 'string', canonical: 'content' },
        '--channel': { type: 'string', canonical: 'channelId' },
        '--to-agent': { type: 'string', canonical: 'toAgentId' },
        '--to-member': { type: 'string', canonical: 'toMemberId' },
        '--to-task': { type: 'string', canonical: 'toTaskId' },
        '--to-node': { type: 'string', canonical: 'toNodeId' },
        '--to-session': { type: 'string', canonical: 'toSessionId' },
        '--mention': { type: 'string[]', canonical: 'mention' },
        '--mentions': { type: 'string[]', canonical: 'mentionsCsv' },
        '--delivery-mode': { type: 'string', canonical: 'deliveryMode' },
        '--artifact': { type: 'string[]', canonical: 'artifact' },
        '--attachments-json': { type: 'string', canonical: 'attachmentsJson' },
        '--needs-user-attention': { type: 'boolean', canonical: 'needsUserAttention' },
        '--client-msg-id': { type: 'string', canonical: 'clientMsgId' },
        '--session-id': { type: 'string', canonical: 'sessionId' },
        '--task-id': { type: 'string', canonical: 'taskId' },
        '--task-title': { type: 'string', canonical: 'taskTitle' },
        '--agent-id': { type: 'string', canonical: 'agentId' },
        '--provider': { type: 'string', canonical: 'provider' },
        '--sender-name': { type: 'string', canonical: 'senderName' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('chat') };
      requireNoPositionals(parsed.positionals, 'friday chat send');

      const content = await resolveOptionalTextSource(
        parsed,
        {
          inlineKey: 'content',
          stdinKey: 'stdin',
          fileKey: 'contentFile',
          inlineFlag: '--content <text>',
          stdinFlag: '--stdin',
          fileFlag: '--content-file <path>',
          required: true,
        },
        deps,
      );

      const mentions: string[] = [];
      const seenMentions = new Set<string>();
      const pushMention = (raw: string) => {
        const clean = raw.trim();
        if (clean && !seenMentions.has(clean)) {
          seenMentions.add(clean);
          mentions.push(clean);
        }
      };
      for (const item of parsed.lists.mention ?? []) {
        pushMention(item);
      }
      for (const csv of parsed.lists.mentionsCsv ?? []) {
        for (const item of csv.split(',')) {
          pushMention(item);
        }
      }

      const artifacts = (parsed.lists.artifact ?? [])
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

      let attachments: unknown[] | undefined;
      if (parsed.strings.attachmentsJson !== undefined) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(parsed.strings.attachmentsJson);
        } catch {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --attachments-json must be valid JSON.');
        }
        if (!Array.isArray(parsedJson)) {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --attachments-json must be a JSON array.');
        }
        attachments = parsedJson;
      }

      const deliveryMode = parsed.strings.deliveryMode !== undefined
        ? validateEnumOption(parsed.strings.deliveryMode, VALID_DELIVERY_MODES, '--delivery-mode')
        : undefined;

      const sessionId =
        parsed.strings.sessionId?.trim()
        || deps.environment.FRIDAY_SESSION_ID?.trim()
        || undefined;

      const body: Record<string, unknown> = {
        content,
        ...(parsed.strings.channelId?.trim() ? { channelId: parsed.strings.channelId.trim() } : {}),
        ...(parsed.strings.toTaskId?.trim() ? { toTaskId: parsed.strings.toTaskId.trim() } : {}),
        ...(parsed.strings.toNodeId?.trim() ? { toNodeId: parsed.strings.toNodeId.trim() } : {}),
        ...(parsed.strings.toSessionId?.trim() ? { toSessionId: parsed.strings.toSessionId.trim() } : {}),
        ...(parsed.strings.toMemberId?.trim() ? { toMemberId: parsed.strings.toMemberId.trim() } : {}),
        ...(parsed.strings.toAgentId?.trim() ? { toAgentId: parsed.strings.toAgentId.trim() } : {}),
        ...(mentions.length > 0 ? { mentions } : {}),
        ...(deliveryMode ? { deliveryMode } : {}),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        ...(attachments ? { attachments } : {}),
        ...(parsed.booleans.needsUserAttention !== undefined
          ? { needsUserAttention: parsed.booleans.needsUserAttention }
          : {}),
        ...(parsed.strings.taskId?.trim() ? { taskId: parsed.strings.taskId.trim() } : {}),
        ...(parsed.strings.taskTitle?.trim() ? { taskTitle: parsed.strings.taskTitle.trim() } : {}),
        ...(parsed.strings.agentId?.trim() ? { agentId: parsed.strings.agentId.trim() } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(parsed.strings.provider?.trim() ? { provider: parsed.strings.provider.trim() } : {}),
        ...(parsed.strings.senderName?.trim() ? { senderName: parsed.strings.senderName.trim() } : {}),
        ...(parsed.strings.clientMsgId?.trim() ? { clientMsgId: parsed.strings.clientMsgId.trim() } : {}),
      };

      return {
        method: 'POST',
        path: '/actor/chat/send',
        body,
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'read': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--channel': { type: 'string', canonical: 'channelId' },
        '--after': { type: 'string', canonical: 'afterCursor' },
        '--after-cursor': { type: 'string', canonical: 'afterCursor' },
        '--before': { type: 'string', canonical: 'beforeCursor' },
        '--before-cursor': { type: 'string', canonical: 'beforeCursor' },
        '--limit': { type: 'string', canonical: 'limit' },
        '--no-mark-read': { type: 'boolean', canonical: 'noMarkRead' },
        '--mark-read': { type: 'boolean', canonical: 'markRead' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('chat') };
      requireNoPositionals(parsed.positionals, 'friday chat read');

      const limit = parsed.strings.limit !== undefined
        ? String(parsePositiveIntOption(parsed.strings.limit, '--limit', 200))
        : undefined;

      let markRead: string | undefined;
      if (parsed.booleans.noMarkRead) {
        markRead = 'false';
      } else if (parsed.booleans.markRead !== undefined) {
        markRead = parsed.booleans.markRead ? 'true' : 'false';
      }

      return {
        method: 'GET',
        path: '/actor/chat/messages',
        query: {
          channelId: parsed.strings.channelId?.trim(),
          afterCursor: parsed.strings.afterCursor?.trim(),
          beforeCursor: parsed.strings.beforeCursor?.trim(),
          limit,
          markRead,
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'channels': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--include-archived': { type: 'boolean', canonical: 'includeArchived' },
        '--include-hidden': { type: 'boolean', canonical: 'includeHidden' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('chat') };
      requireNoPositionals(parsed.positionals, 'friday chat channels');

      return {
        method: 'GET',
        path: '/actor/chat/channels',
        query: {
          includeArchived: parsed.booleans.includeArchived ? '1' : undefined,
          includeHidden: parsed.booleans.includeHidden ? '1' : undefined,
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'members': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--channel': { type: 'string', canonical: 'channelId' },
        '--scope': { type: 'string', canonical: 'scope' },
        '--include-offline': { type: 'boolean', canonical: 'includeOffline' },
        '--include-archived': { type: 'boolean', canonical: 'includeArchived' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('chat') };
      requireNoPositionals(parsed.positionals, 'friday chat members');

      const scope = parsed.strings.scope !== undefined
        ? validateEnumOption(parsed.strings.scope, VALID_SCOPES, '--scope')
        : undefined;

      return {
        method: 'GET',
        path: '/actor/chat/members',
        query: {
          channelId: parsed.strings.channelId?.trim(),
          scope,
          includeOffline: parsed.booleans.includeOffline ? '1' : undefined,
          includeArchived: parsed.booleans.includeArchived ? '1' : undefined,
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    default:
      throw new CliUsageError(
        'UNKNOWN_SUBCOMMAND',
        `Unknown subcommand "friday chat ${subcommand}". Expected one of: send, read, channels, members.`,
      );
  }
}

async function buildTaskRequest(
  subcommand: string | undefined,
  restArgs: readonly string[],
  deps: AgentCliRuntimeDeps,
): Promise<ActorRequestDescriptor | { helpText: string }> {
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    return { helpText: formatAgentCliHelp('task') };
  }

  switch (subcommand) {
    case 'list': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--status': { type: 'string', canonical: 'status' },
        '--parent': { type: 'string', canonical: 'parentId' },
        '--assignee': { type: 'string', canonical: 'assigneeAgentId' },
        '--assignee-node': { type: 'string', canonical: 'assigneeNodeId' },
        '--query': { type: 'string', canonical: 'query' },
        '--include-archived': { type: 'boolean', canonical: 'includeArchived' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('task') };
      requireNoPositionals(parsed.positionals, 'friday task list');

      const status = parsed.strings.status !== undefined
        ? validateEnumOption(parsed.strings.status, VALID_TASK_STATUSES, '--status')
        : undefined;

      return {
        method: 'GET',
        path: '/actor/tasks',
        query: {
          status,
          parentId: parsed.strings.parentId?.trim(),
          assigneeAgentId: parsed.strings.assigneeAgentId?.trim(),
          assigneeNodeId: parsed.strings.assigneeNodeId?.trim(),
          query: parsed.strings.query?.trim(),
          includeArchived: parsed.booleans.includeArchived ? '1' : undefined,
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'get': {
      const parsed = parseSubcommandArgs(restArgs, {});
      if (parsed.help) return { helpText: formatAgentCliHelp('task') };
      const taskId = requireSinglePositional(parsed.positionals, 'taskId', 'friday task get');

      return {
        method: 'GET',
        path: `/actor/tasks/${encodeURIComponent(taskId)}`,
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'create': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--title': { type: 'string', canonical: 'title' },
        '--id': { type: 'string', canonical: 'id' },
        '--parent': { type: 'string', canonical: 'parentId' },
        '--status': { type: 'string', canonical: 'status' },
        '--priority': { type: 'string', canonical: 'priority' },
        '--description': { type: 'string', canonical: 'description' },
        '--description-stdin': { type: 'boolean', canonical: 'descriptionStdin' },
        '--description-file': { type: 'string', canonical: 'descriptionFile' },
        '--assignee': { type: 'string', canonical: 'assigneeAgentId' },
        '--assignee-node': { type: 'string', canonical: 'assigneeNodeId' },
        '--repo': { type: 'string[]', canonical: 'repos' },
        '--member': { type: 'string[]', canonical: 'members' },
        '--members-json': { type: 'string', canonical: 'membersJson' },
        '--caller-task-id': { type: 'string', canonical: 'callerTaskId' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('task') };
      requireNoPositionals(parsed.positionals, 'friday task create');

      const title = parsed.strings.title?.trim();
      if (!title) {
        throw new CliUsageError('INVALID_ARGUMENTS', 'Option --title <t> is required for "friday task create".');
      }

      const status = parsed.strings.status !== undefined
        ? validateEnumOption(parsed.strings.status, VALID_TASK_STATUSES, '--status')
        : undefined;
      const priority = parsed.strings.priority !== undefined
        ? validateEnumOption(parsed.strings.priority, VALID_TASK_PRIORITIES, '--priority')
        : undefined;

      const description = await resolveOptionalTextSource(
        parsed,
        {
          inlineKey: 'description',
          stdinKey: 'descriptionStdin',
          fileKey: 'descriptionFile',
          inlineFlag: '--description <d>',
          stdinFlag: '--description-stdin',
          fileFlag: '--description-file <path>',
          required: false,
          allowEmpty: true,
        },
        deps,
      );

      const repos = (parsed.lists.repos ?? [])
        .map((item) => item.trim())
        .filter((item) => item.length > 0);

      let members: Array<{ agentId: string; agentNodeId?: string; memberRole?: string }> | undefined;
      if (parsed.strings.membersJson !== undefined) {
        let parsedMembers: unknown;
        try {
          parsedMembers = JSON.parse(parsed.strings.membersJson);
        } catch {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --members-json must be valid JSON.');
        }
        if (!Array.isArray(parsedMembers)) {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --members-json must be a JSON array.');
        }
        members = parsedMembers as Array<{ agentId: string; agentNodeId?: string; memberRole?: string }>;
      } else if (parsed.lists.members && parsed.lists.members.length > 0) {
        members = parsed.lists.members
          .map((spec) => spec.trim())
          .filter((spec) => spec.length > 0)
          .map((spec) => {
            const [left, nodePart] = spec.split('@');
            const [agentIdPart, rolePart] = (left ?? '').split(':');
            const agentId = (agentIdPart ?? '').trim();
            if (!agentId) {
              throw new CliUsageError('INVALID_ARGUMENTS', `Invalid --member specification: "${spec}"`);
            }
            const memberRole = rolePart?.trim();
            const agentNodeId = nodePart?.trim();
            return {
              agentId,
              ...(agentNodeId ? { agentNodeId } : {}),
              ...(memberRole ? { memberRole } : {}),
            };
          });
      }

      const body: Record<string, unknown> = {
        title,
        ...(parsed.strings.id?.trim() ? { id: parsed.strings.id.trim() } : {}),
        ...(parsed.strings.parentId?.trim() ? { parentId: parsed.strings.parentId.trim() } : {}),
        ...(status ? { status } : {}),
        ...(priority ? { priority } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(parsed.strings.assigneeAgentId?.trim()
          ? { assigneeAgentId: parsed.strings.assigneeAgentId.trim() }
          : {}),
        ...(parsed.strings.assigneeNodeId?.trim()
          ? { assigneeNodeId: parsed.strings.assigneeNodeId.trim() }
          : {}),
        ...(repos.length > 0 ? { repos } : {}),
        ...(members && members.length > 0 ? { members } : {}),
        ...(parsed.strings.callerTaskId?.trim() ? { callerTaskId: parsed.strings.callerTaskId.trim() } : {}),
      };

      return {
        method: 'POST',
        path: '/actor/tasks',
        body,
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'update': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--title': { type: 'string', canonical: 'title' },
        '--status': { type: 'string', canonical: 'status' },
        '--priority': { type: 'string', canonical: 'priority' },
        '--description': { type: 'string', canonical: 'description' },
        '--description-stdin': { type: 'boolean', canonical: 'descriptionStdin' },
        '--description-file': { type: 'string', canonical: 'descriptionFile' },
        '--assignee': { type: 'string', canonical: 'assigneeAgentId' },
        '--assignee-node': { type: 'string', canonical: 'assigneeNodeId' },
        '--clear-assignee': { type: 'boolean', canonical: 'clearAssignee' },
        '--repo': { type: 'string[]', canonical: 'repos' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('task') };
      const taskId = requireSinglePositional(parsed.positionals, 'taskId', 'friday task update');

      if (parsed.booleans.clearAssignee && parsed.strings.assigneeAgentId !== undefined) {
        throw new CliUsageError(
          'INVALID_ARGUMENTS',
          'Cannot combine --clear-assignee with --assignee.',
        );
      }

      const status = parsed.strings.status !== undefined
        ? validateEnumOption(parsed.strings.status, VALID_TASK_STATUSES, '--status')
        : undefined;
      const priority = parsed.strings.priority !== undefined
        ? validateEnumOption(parsed.strings.priority, VALID_TASK_PRIORITIES, '--priority')
        : undefined;

      const description = await resolveOptionalTextSource(
        parsed,
        {
          inlineKey: 'description',
          stdinKey: 'descriptionStdin',
          fileKey: 'descriptionFile',
          inlineFlag: '--description <d>',
          stdinFlag: '--description-stdin',
          fileFlag: '--description-file <path>',
          required: false,
          allowEmpty: true,
        },
        deps,
      );

      const body: Record<string, unknown> = {};
      if (parsed.strings.title !== undefined) {
        const cleanTitle = parsed.strings.title.trim();
        if (!cleanTitle) {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --title cannot be empty.');
        }
        body.title = cleanTitle;
      }
      if (status) body.status = status;
      if (priority) body.priority = priority;
      if (description !== undefined) body.description = description;
      if (parsed.booleans.clearAssignee) {
        body.assigneeAgentId = null;
        body.assigneeNodeId = null;
      } else {
        if (parsed.strings.assigneeAgentId !== undefined) {
          const cleanAssignee = parsed.strings.assigneeAgentId.trim();
          body.assigneeAgentId = cleanAssignee || null;
        }
        if (parsed.strings.assigneeNodeId !== undefined) {
          const cleanNode = parsed.strings.assigneeNodeId.trim();
          body.assigneeNodeId = cleanNode || null;
        }
      }
      if (parsed.lists.repos !== undefined) {
        body.repos = parsed.lists.repos
          .map((item) => item.trim())
          .filter((item) => item.length > 0);
      }

      if (Object.keys(body).length === 0) {
        throw new CliUsageError(
          'INVALID_ARGUMENTS',
          'At least one update option is required for "friday task update".',
        );
      }

      return {
        method: 'PATCH',
        path: `/actor/tasks/${encodeURIComponent(taskId)}`,
        body,
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'attach': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--path': { type: 'string', canonical: 'path' },
        '--label': { type: 'string', canonical: 'label' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('task') };
      const taskId = requireSinglePositional(parsed.positionals, 'taskId', 'friday task attach');

      const artifactPath = parsed.strings.path?.trim();
      if (!artifactPath) {
        throw new CliUsageError('INVALID_ARGUMENTS', 'Option --path <p> is required for "friday task attach".');
      }

      return {
        method: 'POST',
        path: `/actor/tasks/${encodeURIComponent(taskId)}/artifacts`,
        body: {
          path: artifactPath,
          ...(parsed.strings.label?.trim() ? { label: parsed.strings.label.trim() } : {}),
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'bind': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--agent': { type: 'string', canonical: 'agentId' },
        '--agent-node': { type: 'string', canonical: 'agentNodeId' },
        '--role': { type: 'string', canonical: 'memberRole' },
        '--caller-session-id': { type: 'string', canonical: 'callerSessionId' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('task') };
      const taskId = requireSinglePositional(parsed.positionals, 'taskId', 'friday task bind');

      const agentId = parsed.strings.agentId?.trim();
      if (!agentId) {
        throw new CliUsageError('INVALID_ARGUMENTS', 'Option --agent <agentId> is required for "friday task bind".');
      }
      const callerSessionId =
        parsed.strings.callerSessionId?.trim()
        || deps.environment.FRIDAY_SESSION_ID?.trim()
        || undefined;

      return {
        method: 'POST',
        path: `/actor/tasks/${encodeURIComponent(taskId)}/members`,
        body: {
          agentId,
          ...(parsed.strings.agentNodeId?.trim() ? { agentNodeId: parsed.strings.agentNodeId.trim() } : {}),
          ...(parsed.strings.memberRole?.trim() ? { memberRole: parsed.strings.memberRole.trim() } : {}),
          ...(callerSessionId ? { callerSessionId } : {}),
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'unbind': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--agent': { type: 'string', canonical: 'agentId' },
        '--agent-node': { type: 'string', canonical: 'agentNodeId' },
        '--caller-session-id': { type: 'string', canonical: 'callerSessionId' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('task') };
      const taskId = requireSinglePositional(parsed.positionals, 'taskId', 'friday task unbind');

      const agentId = parsed.strings.agentId?.trim();
      if (!agentId) {
        throw new CliUsageError('INVALID_ARGUMENTS', 'Option --agent <agentId> is required for "friday task unbind".');
      }
      const callerSessionId =
        parsed.strings.callerSessionId?.trim()
        || deps.environment.FRIDAY_SESSION_ID?.trim()
        || undefined;

      return {
        method: 'DELETE',
        path: `/actor/tasks/${encodeURIComponent(taskId)}/members/${encodeURIComponent(agentId)}`,
        query: {
          agentNodeId: parsed.strings.agentNodeId?.trim(),
          callerSessionId,
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    default:
      throw new CliUsageError(
        'UNKNOWN_SUBCOMMAND',
        `Unknown subcommand "friday task ${subcommand}". Expected one of: list, get, create, update, attach, bind, unbind.`,
      );
  }
}

async function buildAgentRequest(
  subcommand: string | undefined,
  restArgs: readonly string[],
  deps: AgentCliRuntimeDeps,
): Promise<ActorRequestDescriptor | { helpText: string }> {
  if (!subcommand || subcommand === '--help' || subcommand === '-h' || subcommand === 'help') {
    return { helpText: formatAgentCliHelp('agent') };
  }

  switch (subcommand) {
    case 'list': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--scope': { type: 'string', canonical: 'scope' },
        '--status': { type: 'string', canonical: 'status' },
        '--query': { type: 'string', canonical: 'query' },
        '--include-archived': { type: 'boolean', canonical: 'includeArchived' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('agent') };
      requireNoPositionals(parsed.positionals, 'friday agent list');

      const scope = parsed.strings.scope !== undefined
        ? validateEnumOption(parsed.strings.scope, VALID_SCOPES, '--scope')
        : undefined;
      const status = parsed.strings.status !== undefined
        ? validateEnumOption(parsed.strings.status, VALID_AGENT_STATUSES, '--status')
        : undefined;

      return {
        method: 'GET',
        path: '/actor/agents',
        query: {
          scope,
          status,
          query: parsed.strings.query?.trim(),
          includeArchived: parsed.booleans.includeArchived ? '1' : undefined,
        },
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'get': {
      const parsed = parseSubcommandArgs(restArgs, {});
      if (parsed.help) return { helpText: formatAgentCliHelp('agent') };
      const agentId = requireSinglePositional(parsed.positionals, 'agentId', 'friday agent get');

      return {
        method: 'GET',
        path: `/actor/agents/${encodeURIComponent(agentId)}`,
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'create': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--name': { type: 'string', canonical: 'name' },
        '--id': { type: 'string', canonical: 'id' },
        '--provider': { type: 'string', canonical: 'provider' },
        '--model': { type: 'string', canonical: 'model' },
        '--effort': { type: 'string', canonical: 'reasoningEffort' },
        '--reasoning-effort': { type: 'string', canonical: 'reasoningEffort' },
        '--service-tier': { type: 'string', canonical: 'serviceTier' },
        '--avatar': { type: 'string', canonical: 'avatar' },
        '--persona': { type: 'string', canonical: 'persona' },
        '--persona-stdin': { type: 'boolean', canonical: 'personaStdin' },
        '--caller-session-id': { type: 'string', canonical: 'callerSessionId' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('agent') };
      requireNoPositionals(parsed.positionals, 'friday agent create');

      const name = parsed.strings.name?.trim();
      if (!name) {
        throw new CliUsageError('INVALID_ARGUMENTS', 'Option --name <n> is required for "friday agent create".');
      }

      const avatarPokemonId = parsed.strings.avatar !== undefined
        ? parsePositiveIntOption(parsed.strings.avatar, '--avatar', 1025)
        : undefined;

      const persona = await resolveOptionalTextSource(
        parsed,
        {
          inlineKey: 'persona',
          stdinKey: 'personaStdin',
          inlineFlag: '--persona <text>',
          stdinFlag: '--persona-stdin',
          required: false,
          allowEmpty: true,
        },
        deps,
      );

      const callerSessionId =
        parsed.strings.callerSessionId?.trim()
        || deps.environment.FRIDAY_SESSION_ID?.trim()
        || undefined;

      const body: Record<string, unknown> = {
        name,
        ...(parsed.strings.id?.trim() ? { id: parsed.strings.id.trim() } : {}),
        ...(parsed.strings.provider?.trim() ? { provider: parsed.strings.provider.trim() } : {}),
        ...(parsed.strings.model?.trim() ? { model: parsed.strings.model.trim() } : {}),
        ...(parsed.strings.reasoningEffort?.trim()
          ? { reasoningEffort: parsed.strings.reasoningEffort.trim() }
          : {}),
        ...(parsed.strings.serviceTier?.trim()
          ? { serviceTier: parsed.strings.serviceTier.trim() }
          : {}),
        ...(avatarPokemonId !== undefined ? { avatarPokemonId } : {}),
        ...(persona !== undefined ? { persona } : {}),
        ...(callerSessionId ? { callerSessionId } : {}),
      };

      return {
        method: 'POST',
        path: '/actor/agents',
        body,
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    case 'update': {
      const parsed = parseSubcommandArgs(restArgs, {
        '--name': { type: 'string', canonical: 'name' },
        '--status': { type: 'string', canonical: 'status' },
        '--avatar': { type: 'string', canonical: 'avatar' },
        '--provider': { type: 'string', canonical: 'provider' },
        '--session-id': { type: 'string', canonical: 'sessionId' },
        '--caller-session-id': { type: 'string', canonical: 'callerSessionId' },
      });
      if (parsed.help) return { helpText: formatAgentCliHelp('agent') };
      const agentId = requireSinglePositional(parsed.positionals, 'agentId', 'friday agent update');

      const status = parsed.strings.status !== undefined
        ? validateEnumOption(parsed.strings.status, VALID_AGENT_STATUSES, '--status')
        : undefined;
      const avatarPokemonId = parsed.strings.avatar !== undefined
        ? parsePositiveIntOption(parsed.strings.avatar, '--avatar', 1025)
        : undefined;

      const body: Record<string, unknown> = {};
      if (parsed.strings.name !== undefined) {
        const cleanName = parsed.strings.name.trim();
        if (!cleanName) {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --name cannot be empty.');
        }
        body.name = cleanName;
      }
      if (status) body.status = status;
      if (avatarPokemonId !== undefined) body.avatarPokemonId = avatarPokemonId;
      if (parsed.strings.provider !== undefined) {
        const cleanProvider = parsed.strings.provider.trim();
        if (!cleanProvider) {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --provider cannot be empty.');
        }
        body.provider = cleanProvider;
      }
      if (parsed.strings.sessionId !== undefined) {
        const cleanSessionId = parsed.strings.sessionId.trim();
        if (!cleanSessionId) {
          throw new CliUsageError('INVALID_ARGUMENTS', 'Option --session-id cannot be empty.');
        }
        body.sessionId = cleanSessionId;
      }

      if (Object.keys(body).length === 0) {
        throw new CliUsageError(
          'INVALID_ARGUMENTS',
          'At least one update option is required for "friday agent update".',
        );
      }

      const callerSessionId =
        parsed.strings.callerSessionId?.trim()
        || deps.environment.FRIDAY_SESSION_ID?.trim()
        || undefined;
      if (callerSessionId) {
        body.callerSessionId = callerSessionId;
      }

      return {
        method: 'PATCH',
        path: `/actor/agents/${encodeURIComponent(agentId)}`,
        body,
        pretty: parsed.pretty,
        serverUrl: parsed.serverUrl,
        timeoutMs: parsed.timeoutMs,
      };
    }

    default:
      throw new CliUsageError(
        'UNKNOWN_SUBCOMMAND',
        `Unknown subcommand "friday agent ${subcommand}". Expected one of: list, get, create, update.`,
      );
  }
}

function serializeJson(payload: unknown, pretty: boolean): string {
  return pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
}

/**
 * Executes a `friday chat | task | agent ...` CLI invocation against the local FRIDAY `/actor/*`
 * loopback HTTP API.
 *
 * - Sends `FRIDAY_ACTOR_TOKEN` via `X-Friday-Actor-Token` and never follows redirects.
 * - Emits compact single-line JSON to stdout on exit 0 (or pretty JSON with `--pretty`).
 * - Emits strictly redacted JSON `{ ok: false, code, error }` to stderr on non-zero exit.
 */
export async function runAgentCliCommand(
  argumentsList: readonly string[],
  deps: AgentCliRuntimeDeps,
): Promise<number> {
  const actorToken = deps.environment.FRIDAY_ACTOR_TOKEN?.trim() || '';
  const knownSecrets = actorToken ? [actorToken] : [];
  let pretty = argumentsList.includes('--pretty');

  const emitError = (
    code: string,
    rawError: string,
    extra?: { statusCode?: number; details?: unknown },
  ): number => {
    const payload: Record<string, unknown> = {
      ok: false,
      code,
      error: redactActorSecrets(rawError, knownSecrets),
      ...(extra?.statusCode !== undefined ? { statusCode: extra.statusCode } : {}),
      ...(extra?.details !== undefined ? { details: redactPayloadDeep(extra.details, knownSecrets) } : {}),
    };
    deps.output.error(serializeJson(payload, pretty));
    return 1;
  };

  try {
    const [topCommand, subcommand, ...restArgs] = argumentsList;
    if (!isAgentCliCommand(topCommand)) {
      return emitError('UNKNOWN_COMMAND', `Unknown agent CLI command: ${topCommand ?? ''}`);
    }

    const built =
      topCommand === 'chat'
        ? await buildChatRequest(subcommand, restArgs, deps)
        : topCommand === 'task'
          ? await buildTaskRequest(subcommand, restArgs, deps)
          : await buildAgentRequest(subcommand, restArgs, deps);

    if ('helpText' in built) {
      deps.output.log(built.helpText);
      return 0;
    }

    pretty = built.pretty;

    if (!actorToken) {
      return emitError(
        'MISSING_ACTOR_TOKEN',
        'Missing FRIDAY_ACTOR_TOKEN environment variable. Run friday chat/task/agent inside a FRIDAY-managed agent session.',
      );
    }

    const baseUrl = resolveServerBaseUrl(deps.environment, built.serverUrl);
    const requestUrl = buildActorEndpointUrl(baseUrl, built.path, built.query);
    const timeoutMs = built.timeoutMs ?? deps.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const fetchFn = deps.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
      return emitError('FETCH_UNAVAILABLE', 'Global fetch API is unavailable in this Node.js runtime.');
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Friday-Actor-Token': actorToken,
    };
    let serializedBody: string | undefined;
    if (built.body !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      serializedBody = JSON.stringify(built.body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    try {
      response = await fetchFn(requestUrl, {
        method: built.method,
        headers,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        redirect: 'error',
        signal: controller.signal,
      });
    } catch (error) {
      const isAbort = error instanceof Error && error.name === 'AbortError';
      const detail = error instanceof Error ? error.message : String(error);
      if (isAbort) {
        return emitError(
          'REQUEST_TIMEOUT',
          `Request to ${built.method} ${built.path} timed out after ${timeoutMs}ms.`,
        );
      }
      return emitError(
        'NETWORK_ERROR',
        `Failed to reach FRIDAY server (${built.method} ${built.path}): ${detail}`,
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = await response.text();
    let parsedJson: unknown = null;
    if (rawText.trim().length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = null;
      }
    }

    if (
      response.ok
      && parsedJson
      && typeof parsedJson === 'object'
      && (parsedJson as { ok?: unknown }).ok !== false
    ) {
      deps.output.log(serializeJson(parsedJson, pretty));
      return 0;
    }

    const rec =
      parsedJson && typeof parsedJson === 'object' ? (parsedJson as Record<string, unknown>) : null;
    const errorCode =
      (rec && typeof rec.code === 'string' && rec.code.trim())
      || (response.ok && !rec ? 'INVALID_RESPONSE' : `HTTP_${response.status}`);
    const errorMessage =
      (rec && typeof rec.error === 'string' && rec.error.trim())
      || (rec && typeof rec.message === 'string' && rec.message.trim())
      || (response.ok && !rec
        ? `Unexpected non-JSON response from FRIDAY server (${built.method} ${built.path})`
        : rawText.trim().slice(0, 400) || `HTTP ${response.status} ${response.statusText || 'Error'}`.trim());

    return emitError(errorCode, errorMessage, {
      statusCode: response.status,
      ...(rec && rec.details !== undefined ? { details: rec.details } : {}),
    });
  } catch (error) {
    if (error instanceof CliUsageError) {
      return emitError(error.code, error.message);
    }
    const detail = error instanceof Error ? error.message : String(error);
    return emitError('CLI_INTERNAL_ERROR', detail);
  }
}
