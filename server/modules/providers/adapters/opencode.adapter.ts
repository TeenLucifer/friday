import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import {
  AGENTS_MCP_SERVER_NAME,
  GROUP_MCP_SERVER_NAME,
  resolveMcpStdioBridgeScriptPath,
  TASKS_MCP_SERVER_NAME,
} from '@/modules/group-chat/index.js';
import type {
  AgentProviderAdapter,
  HandoffDigestResult,
  ProviderDefaultsProbeResult,
  ProviderInstallProbe,
  ProviderLaunchContext,
  ProviderLaunchSpec,
  ProviderMcpInjectionPlan,
  ProviderModelOption,
  ProviderModelProbeOptions,
} from '@/modules/providers/adapter.types.js';
import {
  buildProviderModelLaunchArgs,
  collectTokensViaCollector,
  probeCliProviderBinary,
  resolveTranscriptViaCollector,
  runCliTextProbe,
  runRegisteredHandoffExtractor,
  sanitizeAgentIdForFilename,
  sanitizeSafeModelId,
  stripAnsiAndSpinnerFrames,
  validateSafeSessionId,
  writePrivateFileAtomically,
} from '@/modules/providers/adapters/adapter.shared.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';

const MAX_USER_OPENCODE_CONFIG_BYTES = 512 * 1024;
export const FRIDAY_DISPATCH_TOKEN_ENV = 'FRIDAY_DISPATCH_TOKEN';
export const OPENCODE_CONFIG_ENV = 'OPENCODE_CONFIG';

export const OPENCODE_DISPATCH_PROFILE = {
  inputReadyRegex: /(?:>\s*$|❯|›|\x1b\[\?2004h)/,
  busyOutputRegex: /(?:esc to (?:cancel|interrupt)|ctrl\+c to interrupt|thinking|generating)/i,
  readySettleMs: 700,
  submitDelayMs: 300,
  maxWaitMs: 35_000,
};

export type OpenCodeMcpMode = 'remote' | 'local';

export function resolvePerAgentOpenCodeConfigPath(agentId: string, dataDir?: string): string {
  const rootDir = dataDir ?? resolveFridayDataDir();
  const safeId = sanitizeAgentIdForFilename(agentId);
  return path.join(rootDir, 'mcp-actor-configs', `opencode-${safeId}.json`);
}

export function removePerAgentOpenCodeConfigFile(agentId: string, dataDir?: string): boolean {
  const configPath = resolvePerAgentOpenCodeConfigPath(agentId, dataDir);
  try {
    if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
      return true;
    }
  } catch {
    // Best-effort cleanup must never block switch/archive/delete.
  }
  return false;
}

/**
 * Strips JSONC line (`//`) and block (`/* ... *\/`) comments as well as trailing commas
 * while preserving everything inside double-quoted JSON string literals (e.g. `https://...`).
 */
export function stripJsoncComments(raw: string): string {
  // Pass 1: strip // and /* */ comments outside string literals.
  let withoutComments = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      withoutComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      withoutComments += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < raw.length && raw[i] !== '\n') {
        i += 1;
      }
      if (i < raw.length && raw[i] === '\n') {
        withoutComments += '\n';
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') {
          withoutComments += '\n';
        }
        i += 1;
      }
      i += 1; // Advance past closing '/'
      continue;
    }
    withoutComments += ch;
  }

  // Pass 2: strip trailing commas before `}` or `]` outside string literals.
  let result = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < withoutComments.length; i += 1) {
    const ch = withoutComments[i];
    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) {
        j += 1;
      }
      if (withoutComments[j] === '}' || withoutComments[j] === ']') {
        continue;
      }
    }
    result += ch;
  }
  return result;
}

function readUserBaseOpenCodeConfig(options: {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  excludeConfigPath: string;
}): Record<string, unknown> {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || path.join(homeDir, '.config');
  const explicit = env.OPENCODE_CONFIG?.trim() ? path.resolve(env.OPENCODE_CONFIG.trim()) : '';
  const excludedResolved = path.resolve(options.excludeConfigPath);

  const candidates = [
    ...(explicit && explicit !== excludedResolved ? [explicit] : []),
    path.join(xdgConfig, 'opencode', 'opencode.jsonc'),
    path.join(xdgConfig, 'opencode', 'opencode.json'),
    path.join(xdgConfig, 'opencode', 'config.jsonc'),
    path.join(xdgConfig, 'opencode', 'config.json'),
    path.join(homeDir, '.opencode', 'opencode.jsonc'),
    path.join(homeDir, '.opencode', 'config.jsonc'),
    path.join(homeDir, '.opencode', 'config.json'),
    ...(env.APPDATA?.trim()
      ? [
          path.join(env.APPDATA.trim(), 'opencode', 'opencode.jsonc'),
          path.join(env.APPDATA.trim(), 'opencode', 'opencode.json'),
        ]
      : []),
  ];

  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_USER_OPENCODE_CONFIG_BYTES) {
        continue;
      }
      const raw = fs.readFileSync(candidate, 'utf8');
      const parsed = JSON.parse(stripJsoncComments(raw)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore missing or unreadable base configs.
    }
  }
  return {};
}

/**
 * Generates (idempotently) a private `0600` per-agent OpenCode config under
 * `<dataDir>/mcp-actor-configs/opencode-<agentId>.json` merging the user's base OpenCode config
 * with FRIDAY's 3 MCP servers.
 *
 * Security (`CR-1`): NEVER writes raw `FRIDAY_ACTOR_TOKEN` or `FRIDAY_DISPATCH_TOKEN` to disk!
 * - `remote` mode: uses `{env:FRIDAY_ACTOR_TOKEN}` & `{env:FRIDAY_DISPATCH_TOKEN}` header interpolation.
 * - `local` mode: launches `mcp-stdio-bridge` which reads both tokens strictly from the PTY env.
 */
export function ensurePerAgentOpenCodeConfigFile(options: {
  agentId: string;
  serverPort?: number;
  bypassPermissions?: boolean;
  mcpMode?: OpenCodeMcpMode;
  dataDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  const port = options.serverPort ?? (Number.parseInt(process.env.SERVER_PORT || '3001', 10) || 3001);
  const env = options.env ?? process.env;
  const mcpMode: OpenCodeMcpMode =
    options.mcpMode
    ?? (env.FRIDAY_OPENCODE_MCP_MODE?.trim().toLowerCase() === 'local' ? 'local' : 'remote');
  const configPath = resolvePerAgentOpenCodeConfigPath(options.agentId, options.dataDir);
  const baseConfig = readUserBaseOpenCodeConfig({
    homeDir: options.homeDir,
    env,
    excludeConfigPath: configPath,
  });

  const existingMcp =
    baseConfig.mcp && typeof baseConfig.mcp === 'object' && !Array.isArray(baseConfig.mcp)
      ? (baseConfig.mcp as Record<string, unknown>)
      : {};

  const bridgeScriptPath = resolveMcpStdioBridgeScriptPath();
  const buildServerEntry = (endpointPath: string): Record<string, unknown> => {
    const url = `http://127.0.0.1:${port}${endpointPath}`;
    if (mcpMode === 'local') {
      return {
        type: 'local',
        command: [process.execPath, bridgeScriptPath, url],
        enabled: true,
      };
    }
    return {
      type: 'remote',
      url,
      oauth: false,
      headers: {
        'X-Dispatch-Token': `{env:${FRIDAY_DISPATCH_TOKEN_ENV}}`,
        'X-Friday-Actor-Token': `{env:${FRIDAY_ACTOR_TOKEN_ENV}}`,
      },
      enabled: true,
    };
  };

  const mergedConfig: Record<string, unknown> = {
    ...baseConfig,
    ...(options.bypassPermissions ? { permission: 'allow' } : {}),
    mcp: {
      ...existingMcp,
      [GROUP_MCP_SERVER_NAME]: buildServerEntry('/mcp/group'),
      [TASKS_MCP_SERVER_NAME]: buildServerEntry('/mcp/tasks'),
      [AGENTS_MCP_SERVER_NAME]: buildServerEntry('/mcp/agents'),
    },
  };

  const serialized = `${JSON.stringify(mergedConfig, null, 2)}\n`;
  let existing = '';
  try {
    if (fs.existsSync(configPath)) {
      existing = fs.readFileSync(configPath, 'utf8');
    }
  } catch {
    existing = '';
  }
  if (existing !== serialized) {
    writePrivateFileAtomically(configPath, serialized);
  }
  return configPath;
}

export class OpenCodeProviderAdapter implements AgentProviderAdapter {
  readonly id = 'opencode' as const;
  readonly displayName = 'OpenCode';
  readonly rulesFileKind = 'AGENTS.md' as const;

  probeInstalled(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<ProviderInstallProbe> {
    const homeDir = os.homedir();
    return probeCliProviderBinary({
      provider: this.id,
      displayName: this.displayName,
      commands: ['opencode'],
      env,
      platform,
      extraSearchDirs: [path.join(homeDir, '.opencode', 'bin')],
    });
  }

  async probeModels(options?: ProviderModelProbeOptions): Promise<ProviderModelOption[]> {
    const models: ProviderModelOption[] = [];
    const seen = new Set<string>();
    const addModel = (rawId: unknown) => {
      const id = sanitizeSafeModelId(rawId);
      // OpenCode model identifiers use `<provider>/<model>` (rejects version banners like `opencode 1.2.3`).
      if (!id || !id.includes('/') || seen.has(id)) return;
      seen.add(id);
      models.push({ id, label: id });
    };

    const baseConfig = readUserBaseOpenCodeConfig({
      homeDir: options?.homeDir,
      env: options?.env,
      excludeConfigPath: '',
    });
    if (typeof baseConfig.model === 'string') {
      addModel(baseConfig.model);
    }

    const binaryPath = options?.binaryPath?.trim();
    if (binaryPath) {
      const probe = await runCliTextProbe(binaryPath, ['models'], {
        env: options?.env,
        platform: options?.platform,
        timeoutMs: 4_000,
      });
      if (probe.ok) {
        const cleaned = stripAnsiAndSpinnerFrames(probe.stdout);
        for (const rawLine of cleaned.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line) continue;
          const firstToken = line.split(/\s+/)[0];
          addModel(firstToken);
        }
      }
    }

    return models;
  }

  async probeDefaults(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult> {
    const baseConfig = readUserBaseOpenCodeConfig({
      homeDir: options?.homeDir,
      env: options?.env,
      excludeConfigPath: '',
    });
    const rawModel = typeof baseConfig.model === 'string' ? sanitizeSafeModelId(baseConfig.model) : null;
    const defaultModel = rawModel && rawModel.includes('/') ? rawModel : null;
    return {
      defaultModel,
      defaultReasoningEffort: null,
    };
  }

  syncWorkspaceRulesFile(_workspaceDir: string): void {
    // OpenCode natively reads AGENTS.md.
  }

  prepareMcpInjection(ctx: ProviderLaunchContext): ProviderMcpInjectionPlan {
    const configPath = ensurePerAgentOpenCodeConfigFile({
      agentId: ctx.agentId,
      serverPort: ctx.serverPort,
      bypassPermissions: ctx.bypassPermissions,
      dataDir: ctx.dataDir,
      homeDir: ctx.homeDir,
      env: ctx.env,
    });
    return {
      env: {
        [FRIDAY_ACTOR_TOKEN_ENV]: ctx.actorToken,
        [FRIDAY_DISPATCH_TOKEN_ENV]: ctx.dispatchToken,
        [OPENCODE_CONFIG_ENV]: configPath,
      },
      extraArgs: [],
      privateConfigFiles: [configPath],
    };
  }

  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec {
    const injection = this.prepareMcpInjection(ctx);
    const args: string[] = [];
    const safeSessionId = validateSafeSessionId(ctx.sessionId);
    if (safeSessionId) {
      args.push('--session', safeSessionId);
    }
    args.push(...buildProviderModelLaunchArgs('opencode', ctx));

    return {
      command: 'opencode',
      args,
      env: injection.env,
      dispatchProfile: OPENCODE_DISPATCH_PROFILE,
    };
  }

  resolveTranscriptPath(
    sessionId: string,
    _cwd?: string | null,
    options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
  ): Promise<string | null> {
    return resolveTranscriptViaCollector(this.id, sessionId, options);
  }

  collectNonCachedTokens(
    sessionId: string,
    _cwd?: string | null,
    options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
  ): Promise<number | null> {
    return collectTokensViaCollector(this.id, sessionId, options);
  }

  extractHandoffDigest(
    sessionId: string,
    options?: { cwd?: string | null; maxBytes?: number; recentTurns?: number },
  ): Promise<HandoffDigestResult | null> {
    return runRegisteredHandoffExtractor(this.id, sessionId, options);
  }

  cleanupAgentArtifacts(agentId: string, options?: { dataDir?: string }): void {
    removePerAgentOpenCodeConfigFile(agentId, options?.dataDir);
  }
}
