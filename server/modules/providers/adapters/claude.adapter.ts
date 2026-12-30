import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ensurePerAgentClaudeMcpConfigFile,
  FRIDAY_ACTOR_TOKEN_ENV,
  removePerAgentClaudeMcpConfigFile,
} from '@/modules/auth/index.js';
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
  extractCliHelpFlagDescription,
  probeCliProviderBinary,
  readRuntimeStatusBusySync,
  resolveTranscriptViaCollector,
  runCliTextProbe,
  runRegisteredHandoffExtractor,
  sanitizeAddDirs,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  stripAnsiAndSpinnerFrames,
  syncManagedRulesMirror,
  validateSafeSessionId,
} from '@/modules/providers/adapters/adapter.shared.js';
import { resolveClaudeProjectDirs } from '@/modules/providers/services/claude-project-dirs.js';
import { listAllClaudeConfigDirs, resolveClaudeConfigDir } from '@/shared/cli-paths.js';
import { isLegacyMcpRegistrationEnabled } from '@/shared/friday-cli-bin.js';

export const CLAUDE_DISPATCH_PROFILE = {
  inputReadyRegex: /(?:❯|›|>\s*$|\x1b\[\?2004h)/,
  busyOutputRegex: /(?:esc to interrupt|ctrl\+c to interrupt|Thinking|Running)/i,
  trustPromptRegex: /Do you trust the files in this folder|Yes,\s*proceed/i,
  readySettleMs: 700,
  submitDelayMs: 300,
  maxWaitMs: 35_000,
};

export class ClaudeProviderAdapter implements AgentProviderAdapter {
  readonly id = 'claude' as const;
  readonly displayName = 'Claude Code';
  readonly rulesFileKind = 'CLAUDE.md' as const;

  probeInstalled(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<ProviderInstallProbe> {
    return probeCliProviderBinary({
      provider: this.id,
      displayName: this.displayName,
      commands: ['claude'],
      env,
      platform,
    });
  }

  async probeModels(options?: ProviderModelProbeOptions): Promise<ProviderModelOption[]> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, '.claude');

    let supportedEfforts: string[] | undefined;

    if (options?.binaryPath) {
      const help = await runCliTextProbe(options.binaryPath, ['--help'], {
        env,
        platform: options.platform,
        timeoutMs: 2_500,
      });
      const combined = stripAnsiAndSpinnerFrames(`${help.stdout}\n${help.stderr}`);
      const effortBlock = extractCliHelpFlagDescription(combined, '--effort');
      if (effortBlock) {
        const effortMatch = /\(([^)]+)\)/.exec(effortBlock);
        const parsed: string[] = [];
        const seenEfforts = new Set<string>();
        if (effortMatch?.[1]) {
          for (const raw of effortMatch[1].split(/[,/|]+/)) {
            const clean = sanitizeSafeReasoningEffort(raw);
            if (clean && !seenEfforts.has(clean)) {
              seenEfforts.add(clean);
              parsed.push(clean);
            }
          }
        }
        if (parsed.length > 0) {
          supportedEfforts = parsed;
        }
      }
    }

    const models: ProviderModelOption[] = [];
    const seen = new Set<string>();
    const addModel = (rawId: unknown, label?: string) => {
      const id = sanitizeSafeModelId(rawId);
      if (!id || seen.has(id)) return;
      seen.add(id);
      models.push({
        id,
        label: label?.trim() || id,
        ...(supportedEfforts && supportedEfforts.length > 0
          ? { supportedReasoningEfforts: [...supportedEfforts] }
          : {}),
      });
    };

    // Read ONLY whitelisted model keys from ~/.claude/settings.json (never inspect auth tokens,
    // and never fabricate hardcoded model aliases when not present in local config).
    const settingsPath = path.join(configDir, 'settings.json');
    try {
      const stat = fs.statSync(settingsPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        addModel(parsed.model);
        if (parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)) {
          const settingsEnv = parsed.env as Record<string, unknown>;
          addModel(settingsEnv.ANTHROPIC_MODEL);
          addModel(settingsEnv.ANTHROPIC_DEFAULT_OPUS_MODEL);
          addModel(settingsEnv.ANTHROPIC_DEFAULT_SONNET_MODEL);
          addModel(settingsEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL);
          addModel(settingsEnv.ANTHROPIC_DEFAULT_FABLE_MODEL);
        }
      }
    } catch {
      // Missing or unreadable settings.json returns whatever was probed (empty array).
    }

    return models;
  }

  async probeDefaults(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const configDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(homeDir, '.claude');
    const settingsPath = path.join(configDir, 'settings.json');

    let defaultModel: string | null = null;
    let defaultReasoningEffort: string | null = null;

    // Read ONLY whitelisted model/effort keys from ~/.claude/settings.json (never inspect auth tokens).
    try {
      const stat = fs.statSync(settingsPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const settingsEnv =
          parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env)
            ? (parsed.env as Record<string, unknown>)
            : null;
        defaultModel =
          sanitizeSafeModelId(parsed.model)
          ?? sanitizeSafeModelId(settingsEnv?.ANTHROPIC_MODEL)
          ?? null;
        defaultReasoningEffort =
          sanitizeSafeReasoningEffort(parsed.effortLevel)
          ?? sanitizeSafeReasoningEffort(settingsEnv?.CLAUDE_CODE_EFFORT_LEVEL)
          ?? null;
      }
    } catch {
      // Missing or unreadable settings.json returns nulls.
    }

    return {
      defaultModel,
      defaultReasoningEffort,
    };
  }

  syncWorkspaceRulesFile(workspaceDir: string): void {
    syncManagedRulesMirror(workspaceDir, 'CLAUDE.md');
  }

  prepareMcpInjection(ctx: ProviderLaunchContext): ProviderMcpInjectionPlan {
    const env: Record<string, string> = {
      [FRIDAY_ACTOR_TOKEN_ENV]: ctx.actorToken,
    };
    if (!isLegacyMcpRegistrationEnabled(ctx.env)) {
      return {
        env,
        extraArgs: [],
      };
    }
    const configPath = ensurePerAgentClaudeMcpConfigFile({
      agentId: ctx.agentId,
      actorToken: ctx.actorToken,
      dispatchToken: ctx.dispatchToken,
      serverPort: ctx.serverPort,
      dataDir: ctx.dataDir,
    });
    return {
      env,
      extraArgs: ['--mcp-config', configPath],
      privateConfigFiles: [configPath],
    };
  }

  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec {
    const injection = this.prepareMcpInjection(ctx);
    const args: string[] = [];
    const safeSessionId = validateSafeSessionId(ctx.sessionId);
    let preboundSessionId: string | undefined;

    if (safeSessionId) {
      args.push('--resume', safeSessionId);
    } else {
      preboundSessionId = crypto.randomUUID();
      args.push('--session-id', preboundSessionId);
    }

    for (const dir of sanitizeAddDirs(ctx.addDirs)) {
      args.push('--add-dir', dir);
    }
    if (ctx.bypassPermissions) {
      args.push('--dangerously-skip-permissions');
    }
    args.push(...buildProviderModelLaunchArgs('claude', ctx));
    args.push(...injection.extraArgs);

    return {
      command: 'claude',
      args,
      env: injection.env,
      ...(preboundSessionId ? { preboundSessionId } : {}),
      dispatchProfile: CLAUDE_DISPATCH_PROFILE,
    };
  }

  resolveTranscriptPath(
    sessionId: string,
    cwd?: string | null,
    options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
  ): Promise<string | null> {
    if (!cwd) return resolveTranscriptViaCollector(this.id, sessionId, options);
    const id = validateSafeSessionId(sessionId);
    if (!id) return Promise.resolve(null);
    let bestPath: string | null = null;
    let bestMtimeMs = -1;
    let bestSize = -1;
    for (const dir of resolveClaudeProjectDirs(cwd, options)) {
      const file = path.join(dir, `${id}.jsonl`);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size <= 0) continue;
      if (
        bestPath === null
        || stat.mtimeMs > bestMtimeMs
        || (stat.mtimeMs === bestMtimeMs && stat.size > bestSize)
      ) {
        bestPath = file;
        bestMtimeMs = stat.mtimeMs;
        bestSize = stat.size;
      }
    }
    return Promise.resolve(bestPath);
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
    let best: { busy: boolean; updatedAt: number | null } | null = null;
    for (const configDir of listAllClaudeConfigDirs()) {
      const state = readRuntimeStatusBusySync({
        dirPath: path.join(configDir, 'sessions'),
        pid: input.pid,
        sessionId: input.sessionId,
      });
      if (!state) continue;
      if (
        !best
        || (state.busy && !best.busy)
        || (state.busy === best.busy && (state.updatedAt ?? 0) > (best.updatedAt ?? 0))
      ) {
        best = state;
      }
    }
    if (!best) return null;
    return {
      busy: best.busy,
      source: 'native_status_file',
      updatedAt: best.updatedAt,
    };
  }

  cleanupAgentArtifacts(agentId: string, options?: { dataDir?: string }): void {
    removePerAgentClaudeMcpConfigFile(agentId, options?.dataDir);
  }
}
