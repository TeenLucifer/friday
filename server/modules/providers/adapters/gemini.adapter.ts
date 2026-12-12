import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { registerGeminiWorkbenchMcps } from '@/modules/group-chat/index.js';
import type {
  AgentProviderAdapter,
  HandoffDigestResult,
  ProviderInstallProbe,
  ProviderLaunchContext,
  ProviderLaunchSpec,
  ProviderMcpInjectionPlan,
} from '@/modules/providers/adapter.types.js';
import {
  collectTokensViaCollector,
  probeCliProviderBinary,
  resolveTranscriptViaCollector,
  runRegisteredHandoffExtractor,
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
