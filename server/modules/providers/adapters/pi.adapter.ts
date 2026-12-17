import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import type {
  AgentProviderAdapter,
  HandoffDigestResult,
  ProviderBusyProbeResult,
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
  encodeWorkspaceCwdSlug,
  extractCliHelpFlagDescription,
  probeCliProviderBinary,
  readRuntimeStatusBusySync,
  resolveTranscriptViaCollector,
  runCliTextProbe,
  runRegisteredHandoffExtractor,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  stripAnsiAndSpinnerFrames,
  validateSafeSessionId,
} from '@/modules/providers/adapters/adapter.shared.js';
import {
  ensureFridayPiBridgeExtension,
  FRIDAY_PI_SESSION_ID_ENV,
  FRIDAY_SERVER_PORT_ENV,
  resolvePiRuntimeStatusDir,
} from '@/modules/providers/services/friday-pi-bridge.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';

export const PI_DISPATCH_PROFILE = {
  inputReadyRegex: /(?:escape interrupt|\/ commands|>\s*$|❯|›|\x1b\[\?2004h)/i,
  busyOutputRegex: /(?:working\.\.\.|thinking\.\.\.|esc to abort)/i,
  readySettleMs: 500,
  submitDelayMs: 250,
  maxWaitMs: 30_000,
};

export function resolvePiAgentDir(options?: { homeDir?: string; env?: NodeJS.ProcessEnv }): string {
  const env = options?.env ?? process.env;
  const override = env.PI_CODING_AGENT_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  const homeDir = options?.homeDir ?? os.homedir();
  return path.join(homeDir, '.pi', 'agent');
}

/**
 * Resolves a deterministic, safe Pi JSONL session file path under
 * `~/.pi/agent/sessions/<encoded-cwd>/<sessionId>.jsonl`.
 */
export function resolvePiSessionFilePath(
  sessionId: string,
  cwd: string,
  options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): string {
  const safeSessionId = validateSafeSessionId(sessionId);
  if (!safeSessionId) {
    throw new Error('Invalid Pi sessionId');
  }
  const sessionsRoot = path.join(resolvePiAgentDir(options), 'sessions', encodeWorkspaceCwdSlug(cwd));
  return path.join(sessionsRoot, `${safeSessionId}.jsonl`);
}

/**
 * Ensures a Pi JSONL session file exists with a valid Pi v3 session header line before launching
 * `pi --session <filePath>` (`P0-4`: real `@mariozechner/pi-coding-agent` calls `SessionManager.open(path)`
 * and exits with error if the target `.jsonl` file does not yet exist).
 */
export function ensurePiSessionFileInitialized(
  sessionFilePath: string,
  sessionId: string,
  cwd: string,
): void {
  fs.mkdirSync(path.dirname(sessionFilePath), { recursive: true });
  try {
    const stat = fs.statSync(sessionFilePath);
    if (stat.isFile() && stat.size > 0) {
      return;
    }
  } catch {
    // File does not exist yet — initialize header below.
  }
  const headerLine = `${JSON.stringify({
    type: 'session',
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd: path.resolve(cwd),
  })}\n`;
  fs.writeFileSync(sessionFilePath, headerLine, { encoding: 'utf8', mode: 0o600 });
}

export class PiProviderAdapter implements AgentProviderAdapter {
  readonly id = 'pi' as const;
  readonly displayName = 'Pi';
  readonly rulesFileKind = 'AGENTS.md' as const;

  probeInstalled(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<ProviderInstallProbe> {
    return probeCliProviderBinary({
      provider: this.id,
      displayName: this.displayName,
      commands: ['pi'],
      env,
      platform,
    });
  }

  async probeModels(options?: ProviderModelProbeOptions): Promise<ProviderModelOption[]> {
    const binaryPath = options?.binaryPath?.trim();
    if (!binaryPath) return [];

    const [modelsProbe, helpProbe] = await Promise.all([
      runCliTextProbe(binaryPath, ['--list-models'], {
        env: options?.env,
        platform: options?.platform,
        timeoutMs: 4_000,
      }),
      runCliTextProbe(binaryPath, ['--help'], {
        env: options?.env,
        platform: options?.platform,
        timeoutMs: 2_500,
      }),
    ]);

    const helpText = stripAnsiAndSpinnerFrames(`${helpProbe.stdout}\n${helpProbe.stderr}`);
    let supportedEfforts: string[] | undefined;
    const thinkingBlock = extractCliHelpFlagDescription(helpText, '--thinking');
    if (thinkingBlock) {
      const match = /(?:\(([^)]+)\)|:\s*([a-z,|/\s]+))/i.exec(thinkingBlock);
      const rawList = match?.[1] || match?.[2] || '';
      const parsed: string[] = [];
      const seenEfforts = new Set<string>();
      for (const token of rawList.split(/[,|/\s]+/)) {
        const clean = sanitizeSafeReasoningEffort(token);
        if (
          clean
          && ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(clean)
          && !seenEfforts.has(clean)
        ) {
          seenEfforts.add(clean);
          parsed.push(clean);
        }
      }
      if (parsed.length > 0) {
        supportedEfforts = parsed;
      }
    }

    if (!modelsProbe.ok) {
      return [];
    }

    const cleaned = stripAnsiAndSpinnerFrames(modelsProbe.stdout);
    const models: ProviderModelOption[] = [];
    const seen = new Set<string>();

    for (const rawLine of cleaned.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^[-=─━]+/.test(line)) continue;
      if (/^(?:(?:provider|model)(?:\s|$)|usage:|options:|flags:)/i.test(line)) continue;

      const tokens = line.split(/\s+/);
      let candidate: string | null = null;
      if (tokens[0]?.includes('/')) {
        candidate = sanitizeSafeModelId(tokens[0]);
      } else if (
        tokens.length >= 2
        && /^[a-z0-9][a-z0-9_-]*$/i.test(tokens[0])
        && tokens[0].toLowerCase() !== 'pi-coding-agent'
        && !/^\d+\.\d+\.\d+(?:[-+].*)?$/.test(tokens[1])
      ) {
        candidate = sanitizeSafeModelId(`${tokens[0]}/${tokens[1]}`);
      }

      if (!candidate || seen.has(candidate)) continue;
      seen.add(candidate);
      models.push({
        id: candidate,
        label: candidate,
        ...(supportedEfforts && supportedEfforts.length > 0
          ? { supportedReasoningEfforts: [...supportedEfforts] }
          : {}),
      });
    }

    return models;
  }

  async probeDefaults(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult> {
    const piAgentDir = resolvePiAgentDir({
      homeDir: options?.homeDir,
      env: options?.env,
    });
    const settingsPath = path.join(piAgentDir, 'settings.json');

    let defaultModel: string | null = null;
    let defaultReasoningEffort: string | null = null;

    // Read ONLY whitelisted model/thinking keys from ~/.pi/agent/settings.json (never inspect auth.json).
    try {
      const stat = fs.statSync(settingsPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const rawProvider = typeof parsed.defaultProvider === 'string' ? parsed.defaultProvider.trim() : '';
        const rawModel = typeof parsed.defaultModel === 'string' ? parsed.defaultModel.trim() : '';
        if (rawModel) {
          const combined = rawModel.includes('/')
            ? rawModel
            : (rawProvider ? `${rawProvider}/${rawModel}` : rawModel);
          defaultModel = sanitizeSafeModelId(combined);
        }
        defaultReasoningEffort =
          sanitizeSafeReasoningEffort(parsed.defaultThinkingLevel)
          ?? sanitizeSafeReasoningEffort(parsed.thinkingLevel)
          ?? sanitizeSafeReasoningEffort(parsed.thinking)
          ?? null;
      }
    } catch {
      // Missing or unreadable settings.json returns nulls.
    }

    return {
      defaultModel: defaultModel ?? null,
      defaultReasoningEffort: defaultReasoningEffort ?? null,
    };
  }

  syncWorkspaceRulesFile(_workspaceDir: string): void {
    // Pi natively reads AGENTS.md.
  }

  prepareMcpInjection(ctx: ProviderLaunchContext): ProviderMcpInjectionPlan {
    const dataDir = ctx.dataDir ?? resolveFridayDataDir();
    const extPath = ensureFridayPiBridgeExtension({ dataDir });
    const safeSessionId = validateSafeSessionId(ctx.sessionId);
    return {
      env: {
        [FRIDAY_ACTOR_TOKEN_ENV]: ctx.actorToken,
        FRIDAY_DISPATCH_TOKEN: ctx.dispatchToken,
        [FRIDAY_SERVER_PORT_ENV]: String(ctx.serverPort),
        FRIDAY_DATA_DIR: dataDir,
        ...(safeSessionId ? { [FRIDAY_PI_SESSION_ID_ENV]: safeSessionId } : {}),
      },
      extraArgs: ['-e', extPath],
    };
  }

  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec {
    const safeSessionId = validateSafeSessionId(ctx.sessionId);
    const effectiveSessionId = safeSessionId || crypto.randomUUID();
    const injection = this.prepareMcpInjection({
      ...ctx,
      sessionId: effectiveSessionId,
    });
    const sessionFilePath = resolvePiSessionFilePath(effectiveSessionId, ctx.cwd, {
      homeDir: ctx.homeDir,
      env: ctx.env,
    });
    if (ctx.sessionId) {
      const stat = fs.lstatSync(sessionFilePath, { throwIfNoEntry: false });
      if (!safeSessionId || !stat?.isFile() || !stat.size) throw new Error('Pi 原会话不存在');
    } else {
      ensurePiSessionFileInitialized(sessionFilePath, effectiveSessionId, ctx.cwd);
    }

    return {
      command: 'pi',
      args: [
        ...injection.extraArgs,
        '--session',
        sessionFilePath,
        ...buildProviderModelLaunchArgs('pi', ctx),
      ],
      env: {
        ...injection.env,
        [FRIDAY_PI_SESSION_ID_ENV]: effectiveSessionId,
      },
      preboundSessionId: effectiveSessionId,
      dispatchProfile: PI_DISPATCH_PROFILE,
    };
  }

  resolveTranscriptPath(
    sessionId: string,
    cwd?: string | null,
    options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
  ): Promise<string | null> {
    const safeId = validateSafeSessionId(sessionId);
    if (!safeId) return Promise.resolve(null);
    if (cwd) {
      const direct = resolvePiSessionFilePath(safeId, cwd, options);
      const stat = fs.lstatSync(direct, { throwIfNoEntry: false });
      return Promise.resolve(stat?.isFile() && stat.size > 0 ? direct : null);
    }
    return resolveTranscriptViaCollector(this.id, safeId, options);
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

  probeBusyState(input: { pid?: number | null; sessionId?: string | null }): ProviderBusyProbeResult | null {
    const state = readRuntimeStatusBusySync({
      dirPath: resolvePiRuntimeStatusDir(),
      filePrefix: 'pi-',
      pid: input.pid,
      sessionId: input.sessionId,
    });
    if (!state) return null;
    return {
      busy: state.busy,
      source: 'extension_hook',
      updatedAt: state.updatedAt,
    };
  }
}
