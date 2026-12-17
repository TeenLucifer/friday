import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { registerGeminiWorkbenchMcps } from '@/modules/group-chat/index.js';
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
  sanitizeSafeModelId,
  syncManagedRulesMirror,
  validateSafeSessionId,
} from '@/modules/providers/adapters/adapter.shared.js';

export const GEMINI_DISPATCH_PROFILE = {
  inputReadyRegex: /(?:>\s*$|❯|›|\x1b\[\?2004h)/,
  busyOutputRegex: /(?:esc to cancel|ctrl\+c to cancel|thinking|working|responding)/i,
  readySettleMs: 700,
  submitDelayMs: 300,
  maxWaitMs: 35_000,
};

export class GeminiProviderAdapter implements AgentProviderAdapter {
  readonly id = 'gemini' as const;
  readonly displayName = 'Gemini CLI';
  readonly rulesFileKind = 'GEMINI.md' as const;

  probeInstalled(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<ProviderInstallProbe> {
    return probeCliProviderBinary({
      provider: this.id,
      displayName: this.displayName,
      commands: ['gemini'],
      env,
      platform,
    });
  }

  async probeModels(options?: ProviderModelProbeOptions): Promise<ProviderModelOption[]> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const geminiHome = env.GEMINI_CLI_HOME?.trim() || homeDir;
    const settingsPath = path.join(geminiHome, '.gemini', 'settings.json');

    const models: ProviderModelOption[] = [];
    const seen = new Set<string>();
    const addModel = (rawId: unknown, label?: string) => {
      const id = sanitizeSafeModelId(rawId);
      if (!id || seen.has(id)) return;
      seen.add(id);
      models.push({ id, label: label?.trim() || id });
    };

    try {
      const stat = fs.statSync(settingsPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const modelSection = parsed.model;
        if (typeof modelSection === 'string') {
          addModel(modelSection);
        } else if (modelSection && typeof modelSection === 'object' && !Array.isArray(modelSection)) {
          addModel((modelSection as Record<string, unknown>).name);
        }
      }
    } catch {
      // Missing or unreadable ~/.gemini/settings.json returns an empty list (never fabricate presets).
    }

    return models;
  }

  async probeDefaults(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const geminiHome = env.GEMINI_CLI_HOME?.trim() || homeDir;
    const settingsPath = path.join(geminiHome, '.gemini', 'settings.json');

    let defaultModel: string | null = null;
    try {
      const stat = fs.statSync(settingsPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const modelSection = parsed.model;
        if (typeof modelSection === 'string') {
          defaultModel = sanitizeSafeModelId(modelSection);
        } else if (modelSection && typeof modelSection === 'object' && !Array.isArray(modelSection)) {
          defaultModel = sanitizeSafeModelId((modelSection as Record<string, unknown>).name);
        }
      }
    } catch {
      // Missing or unreadable settings.json returns null.
    }

    return {
      defaultModel: defaultModel ?? null,
      defaultReasoningEffort: null,
    };
  }

  syncWorkspaceRulesFile(workspaceDir: string): void {
    syncManagedRulesMirror(workspaceDir, 'GEMINI.md');
  }

  prepareMcpInjection(ctx: ProviderLaunchContext): ProviderMcpInjectionPlan {
    return {
      env: {
        [FRIDAY_ACTOR_TOKEN_ENV]: ctx.actorToken,
        FRIDAY_DISPATCH_TOKEN: ctx.dispatchToken,
      },
      extraArgs: [],
      ensureGlobalBridge: () => {
        registerGeminiWorkbenchMcps({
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
    const args: string[] = [];
    const safeSessionId = validateSafeSessionId(ctx.sessionId);
    if (safeSessionId) {
      args.push('--resume', safeSessionId);
    }
    if (ctx.bypassPermissions) {
      args.push('--yolo');
    }
    args.push(...buildProviderModelLaunchArgs('gemini', ctx));

    return {
      command: 'gemini',
      args,
      env: injection.env,
      dispatchProfile: GEMINI_DISPATCH_PROFILE,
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
