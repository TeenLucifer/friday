import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { registerWorkbenchMcpsForLocalClients } from '@/modules/group-chat/index.js';
import type {
  AgentProviderAdapter,
  HandoffDigestResult,
  ProviderBusyProbeResult,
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
  resolveTranscriptViaCollector,
  runCliTextProbe,
  runRegisteredHandoffExtractor,
  sanitizeAddDirs,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  stripAnsiAndSpinnerFrames,
  validateSafeSessionId,
} from '@/modules/providers/adapters/adapter.shared.js';
import { readAgyConversationSummary } from '@/modules/providers/list/agy/agy-session-synchronizer.provider.js';

export const AGY_DISPATCH_PROFILE = {
  inputReadyRegex: /(?:>\s*$|❯|›|\x1b\[\?2004h)/,
  busyOutputRegex: /(?:Thinking|Working|Running|Streaming|esc to cancel)/i,
  readySettleMs: 600,
  submitDelayMs: 250,
  maxWaitMs: 30_000,
};

export class AgyProviderAdapter implements AgentProviderAdapter {
  readonly id = 'agy' as const;
  readonly displayName = 'AGY';
  readonly rulesFileKind = 'AGENTS.md' as const;

  probeInstalled(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<ProviderInstallProbe> {
    return probeCliProviderBinary({
      provider: this.id,
      displayName: this.displayName,
      commands: ['agy', 'antigravity-cli', 'antigravity'],
      env,
      platform,
    });
  }

  async probeModels(options?: ProviderModelProbeOptions): Promise<ProviderModelOption[]> {
    const binaryPath = options?.binaryPath?.trim();
    if (!binaryPath) return [];

    const [modelsProbe, helpProbe] = await Promise.all([
      runCliTextProbe(binaryPath, ['models'], {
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
    const effortBlock = extractCliHelpFlagDescription(helpText, '--effort');
    if (effortBlock) {
      const match = /\(([^)]+)\)/.exec(effortBlock);
      const parsed: string[] = [];
      const seenEfforts = new Set<string>();
      if (match?.[1]) {
        for (const raw of match[1].split(/[|,/\s]+/)) {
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

    if (!modelsProbe.ok) {
      return [];
    }

    const cleaned = stripAnsiAndSpinnerFrames(modelsProbe.stdout);
    const models: ProviderModelOption[] = [];
    const seen = new Set<string>();
    const bakedEffortSuffixRegex = /-(?:none|minimal|low|medium|high|xhigh|max)$/i;

    for (const rawLine of cleaned.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(?:usage|flags|available|fetching|error|model\s+name)\b/i.test(line)) continue;
      const parts = line.includes('\t') ? line.split('\t') : line.split(/\s{2,}/);
      const id = sanitizeSafeModelId(parts[0]);
      if (!id || seen.has(id)) continue;
      // Ignore plain version banners (e.g. `agy 1.2.3`) or single words with no hyphen/dot/slash.
      if (parts.length === 1 && !/[-./:]/.test(id)) continue;
      const label = parts.slice(1).join(' ').trim() || id;
      if (/^\d+\.\d+\.\d+/.test(label)) continue;
      seen.add(id);

      const hasBakedEffort = bakedEffortSuffixRegex.test(id);
      models.push({
        id,
        label,
        ...(!hasBakedEffort && supportedEfforts && supportedEfforts.length > 0
          ? { supportedReasoningEfforts: [...supportedEfforts] }
          : {}),
      });
    }

    return models;
  }

  syncWorkspaceRulesFile(_workspaceDir: string): void {
    // AGY natively reads AGENTS.md.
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
    const args: string[] = [];
    const safeSessionId = validateSafeSessionId(ctx.sessionId);
    let sessionDiscoveryLogFile: string | undefined;

    if (safeSessionId) {
      args.push('--resume', safeSessionId);
    } else {
      sessionDiscoveryLogFile = path.join(os.tmpdir(), `cloudcli-agy-${crypto.randomUUID()}.log`);
      args.push('--log-file', sessionDiscoveryLogFile);
    }

    for (const dir of sanitizeAddDirs(ctx.addDirs)) {
      args.push('--add-dir', dir);
    }
    if (ctx.bypassPermissions) {
      args.push('--dangerously-skip-permissions');
    }
    args.push(...buildProviderModelLaunchArgs('agy', ctx));

    return {
      command: 'agy',
      args,
      env: injection.env,
      ...(sessionDiscoveryLogFile ? { sessionDiscoveryLogFile } : {}),
      dispatchProfile: AGY_DISPATCH_PROFILE,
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
    const safeSessionId = validateSafeSessionId(input.sessionId);
    if (!safeSessionId) return null;
    const summary = readAgyConversationSummary(safeSessionId);
    if (!summary) return null;
    const updatedAt = summary.lastModifiedAt ? Date.parse(summary.lastModifiedAt) : null;
    return {
      busy: summary.status === 'running',
      source: 'native_status_file',
      updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : null,
    };
  }
}
