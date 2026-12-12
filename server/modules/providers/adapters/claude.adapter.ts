import crypto from 'node:crypto';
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
  ProviderInstallProbe,
  ProviderLaunchContext,
  ProviderLaunchSpec,
  ProviderMcpInjectionPlan,
} from '@/modules/providers/adapter.types.js';
import {
  collectTokensViaCollector,
  probeCliProviderBinary,
  readRuntimeStatusBusySync,
  resolveTranscriptViaCollector,
  runRegisteredHandoffExtractor,
  sanitizeAddDirs,
  syncManagedRulesMirror,
  validateSafeSessionId,
} from '@/modules/providers/adapters/adapter.shared.js';
import { resolveClaudeConfigDir } from '@/shared/cli-paths.js';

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

  syncWorkspaceRulesFile(workspaceDir: string): void {
    syncManagedRulesMirror(workspaceDir, 'CLAUDE.md');
  }

  prepareMcpInjection(ctx: ProviderLaunchContext): ProviderMcpInjectionPlan {
    const configPath = ensurePerAgentClaudeMcpConfigFile({
      agentId: ctx.agentId,
      actorToken: ctx.actorToken,
      dispatchToken: ctx.dispatchToken,
      serverPort: ctx.serverPort,
      dataDir: ctx.dataDir,
    });
    return {
      env: {
        [FRIDAY_ACTOR_TOKEN_ENV]: ctx.actorToken,
      },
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

  probeBusyState(input: { pid?: number | null; sessionId?: string | null }): ProviderBusyProbeResult | null {
    const state = readRuntimeStatusBusySync({
      dirPath: path.join(resolveClaudeConfigDir(), 'sessions'),
      pid: input.pid,
      sessionId: input.sessionId,
    });
    if (!state) return null;
    return {
      busy: state.busy,
      source: 'native_status_file',
      updatedAt: state.updatedAt,
    };
  }

  cleanupAgentArtifacts(agentId: string, options?: { dataDir?: string }): void {
    removePerAgentClaudeMcpConfigFile(agentId, options?.dataDir);
  }
}
