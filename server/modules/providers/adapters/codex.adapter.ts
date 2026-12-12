import { execFile } from 'node:child_process';

import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { registerWorkbenchMcpsForLocalClients } from '@/modules/group-chat/index.js';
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
  sanitizeAddDirs,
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
    args.push('-c', titleConfig);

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
