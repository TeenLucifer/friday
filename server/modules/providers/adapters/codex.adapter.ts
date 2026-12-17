import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { registerWorkbenchMcpsForLocalClients } from '@/modules/group-chat/index.js';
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
  runRegisteredHandoffExtractor,
  sanitizeAddDirs,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  validateSafeSessionId,
} from '@/modules/providers/adapters/adapter.shared.js';
import { resolveCodexCommandLine } from '@/modules/providers/list/codex/codex-cli.js';
import { buildAugmentedCliEnv } from '@/shared/cli-paths.js';

export const CODEX_DISPATCH_PROFILE = {
  inputReadyRegex: /(?:›|❯|>\s*$|\x1b\[\?2004h)/,
  busyOutputRegex: /(?:esc to interrupt|working|running)/i,
  readySettleMs: 600,
  submitDelayMs: 250,
  maxWaitMs: 30_000,
};

export class CodexProviderAdapter implements AgentProviderAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex';
  readonly rulesFileKind = 'AGENTS.md' as const;

  async probeInstalled(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<ProviderInstallProbe> {
    const direct = await probeCliProviderBinary({
      provider: this.id,
      displayName: this.displayName,
      commands: ['codex'],
      env,
      platform,
    });
    if (direct.installed) {
      return direct;
    }

    // P2-5: Recognize FRIDAY's bundled `@openai/codex` wrapper when not overriding PATH in isolated tests.
    if (!env && !platform) {
      const bundledCmd = resolveCodexCommandLine();
      if (bundledCmd && bundledCmd.length > 0) {
        const [bin, ...baseArgs] = bundledCmd;
        const version = await new Promise<string | null>((resolve) => {
          try {
            const child = execFile(
              bin,
              [...baseArgs, '--version'],
              {
                timeout: 2_500,
                maxBuffer: 256 * 1024,
                windowsHide: true,
                env: buildAugmentedCliEnv(),
              },
              (_err, stdout, stderr) => {
                const combined = `${typeof stdout === 'string' ? stdout : ''} ${typeof stderr === 'string' ? stderr : ''}`;
                const match = /\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?\b/.exec(combined);
                resolve(match ? match[0] : null);
              },
            );
            child.stdin?.end();
          } catch {
            resolve(null);
          }
        });
        return {
          provider: this.id,
          installed: true,
          binaryPath: bin,
          version,
          supportsManagedAgent: true,
        };
      }
    }

    return direct;
  }

  async probeModels(options?: ProviderModelProbeOptions): Promise<ProviderModelOption[]> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const codexHome = env.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
    const cachePath = path.join(codexHome, 'models_cache.json');
    const models: ProviderModelOption[] = [];
    const seen = new Set<string>();

    try {
      const stat = fs.statSync(cachePath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 4 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as { models?: unknown };
        const rawList = Array.isArray(parsed?.models) ? parsed.models : [];
        for (const item of rawList) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const visibility = typeof rec.visibility === 'string' ? rec.visibility.trim().toLowerCase() : 'list';
          if (visibility === 'hide' || visibility === 'hidden') continue;
          const id = sanitizeSafeModelId(rec.slug ?? rec.id);
          if (!id || seen.has(id)) continue;
          seen.add(id);

          const label =
            typeof rec.display_name === 'string' && rec.display_name.trim()
              ? rec.display_name.trim()
              : id;
          const defaultReasoningEffort = sanitizeSafeReasoningEffort(rec.default_reasoning_level);
          const efforts: string[] = [];
          const effortSet = new Set<string>();
          if (Array.isArray(rec.supported_reasoning_levels)) {
            for (const lvl of rec.supported_reasoning_levels) {
              const rawEffort =
                typeof lvl === 'string'
                  ? lvl
                  : lvl && typeof lvl === 'object'
                    ? (lvl as Record<string, unknown>).effort
                    : null;
              const effort = sanitizeSafeReasoningEffort(rawEffort);
              if (effort && !effortSet.has(effort)) {
                effortSet.add(effort);
                efforts.push(effort);
              }
            }
          }
          models.push({
            id,
            label,
            ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
            ...(efforts.length > 0 ? { supportedReasoningEfforts: efforts } : {}),
          });
        }
      }
    } catch {
      // Missing or unreadable models_cache.json falls through to config.toml fallback.
    }

    if (models.length === 0) {
      const configPath = path.join(codexHome, 'config.toml');
      try {
        const stat = fs.statSync(configPath);
        if (stat.isFile() && stat.size > 0 && stat.size <= 256 * 1024) {
          const content = fs.readFileSync(configPath, 'utf8');
          const match = /^\s*model\s*=\s*["']([^"'\r\n]+)["']/m.exec(content);
          const id = sanitizeSafeModelId(match?.[1]);
          if (id) {
            models.push({ id, label: id });
          }
        }
      } catch {
        // Best-effort fallback only.
      }
    }

    return models;
  }

  async probeDefaults(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const codexHome = env.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
    const configPath = path.join(codexHome, 'config.toml');

    let defaultModel: string | null = null;
    let defaultReasoningEffort: string | null = null;

    // Read ONLY top-level `model` and `model_reasoning_effort` from config.toml (never inspect secrets).
    try {
      const stat = fs.statSync(configPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 256 * 1024) {
        const content = fs.readFileSync(configPath, 'utf8');
        let parsedTopLevel: Record<string, unknown> | null = null;
        try {
          const parsed = TOML.parse(content);
          if (parsed && typeof parsed === 'object') {
            parsedTopLevel = parsed as Record<string, unknown>;
          }
        } catch {
          parsedTopLevel = null;
        }
        if (parsedTopLevel) {
          defaultModel = sanitizeSafeModelId(parsedTopLevel.model);
          defaultReasoningEffort = sanitizeSafeReasoningEffort(parsedTopLevel.model_reasoning_effort);
        } else {
          // Fallback: scan ONLY top-level lines before the first `[table]` header.
          const rootLines: string[] = [];
          for (const line of content.split(/\r?\n/)) {
            if (/^\s*\[/.test(line)) break;
            rootLines.push(line);
          }
          const rootSection = rootLines.join('\n');
          const modelMatch = /^\s*model\s*=\s*["']([^"'\r\n]+)["']/m.exec(rootSection);
          const effortMatch = /^\s*model_reasoning_effort\s*=\s*["']([^"'\r\n]+)["']/m.exec(rootSection);
          defaultModel = sanitizeSafeModelId(modelMatch?.[1]);
          defaultReasoningEffort = sanitizeSafeReasoningEffort(effortMatch?.[1]);
        }
      }
    } catch {
      // Missing or unreadable config.toml falls through to models_cache.json fallback below.
    }

    if (!defaultModel || !defaultReasoningEffort) {
      const models = options?.discoveredModels ?? (await this.probeModels(options));
      if (!defaultModel) {
        defaultModel = sanitizeSafeModelId(models[0]?.id);
      }
      if (!defaultReasoningEffort && defaultModel) {
        const matched = models.find((item) => item.id === defaultModel);
        defaultReasoningEffort = sanitizeSafeReasoningEffort(matched?.defaultReasoningEffort);
      }
    }

    return {
      defaultModel: defaultModel ?? null,
      defaultReasoningEffort: defaultReasoningEffort ?? null,
    };
  }

  syncWorkspaceRulesFile(_workspaceDir: string): void {
    // Codex natively reads AGENTS.md.
  }

  prepareMcpInjection(ctx: ProviderLaunchContext): ProviderMcpInjectionPlan {
    return {
      env: {
        [FRIDAY_ACTOR_TOKEN_ENV]: ctx.actorToken,
      },
      extraArgs: [],
      ensureGlobalBridge: () => {
        registerWorkbenchMcpsForLocalClients({
          serverPort: ctx.serverPort,
          dispatchToken: ctx.dispatchToken,
          homeDir: ctx.homeDir,
          env: ctx.env,
          platform: ctx.platform,
        });
      },
    };
  }

  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec {
    const injection = this.prepareMcpInjection(ctx);
    const resolvedCmdLine = resolveCodexCommandLine();
    const command = resolvedCmdLine?.[0] || 'codex';
    const args: string[] = resolvedCmdLine ? resolvedCmdLine.slice(1) : [];

    const safeSessionId = validateSafeSessionId(ctx.sessionId);
    if (safeSessionId) {
      args.push('resume', safeSessionId);
    }

    const titleConfig =
      ctx.platform === 'win32'
        ? "tui.terminal_title=['session-id']"
        : 'tui.terminal_title=["session-id"]';
    args.push('-C', ctx.workspaceDir, '-c', titleConfig);
    args.push(...buildProviderModelLaunchArgs('codex', ctx));

    for (const dir of sanitizeAddDirs(ctx.addDirs)) {
      args.push('--add-dir', dir);
    }
    if (ctx.bypassPermissions) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    }

    return {
      command,
      args,
      env: injection.env,
      dispatchProfile: CODEX_DISPATCH_PROFILE,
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
}
