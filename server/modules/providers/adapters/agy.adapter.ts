import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { registerWorkbenchMcpsForLocalClients } from '@/modules/group-chat/index.js';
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
  AGY_EFFORT_ORDER,
  collectTokensViaCollector,
  extractCliHelpFlagDescription,
  probeCliProviderBinary,
  resolveAgyModelLaunchArgs,
  resolveTranscriptViaCollector,
  runCliTextProbe,
  runRegisteredHandoffExtractor,
  sanitizeAddDirs,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  setAgyVariantCatalogCache,
  splitAgyEffortSuffix,
  stripAnsiAndSpinnerFrames,
  validateSafeSessionId,
  type AgyVariantCatalogCache,
  type AgyVariantFamilyCacheEntry,
} from '@/modules/providers/adapters/adapter.shared.js';
import { readAgyConversationSummary } from '@/modules/providers/list/agy/agy-session-synchronizer.provider.js';

export const AGY_DISPATCH_PROFILE = {
  inputReadyRegex: /(?:>\s*$|❯|›|\x1b\[\?2004h)/,
  busyOutputRegex: /(?:Thinking|Working|Running|Streaming|esc to cancel)/i,
  readySettleMs: 600,
  submitDelayMs: 250,
  maxWaitMs: 30_000,
};

const AGY_TRAILING_VARIANT_LABEL_REGEX =
  /\s*\((?:(?:none|minimal|low|medium|high|xhigh|max|default)(?:\s*[,/|·-]\s*(?:none|minimal|low|medium|high|xhigh|max|default))*)\)\s*$/i;

function stripAgyEffortVariantLabel(rawLabel: string, fallbackBaseId: string): string {
  let result = rawLabel.trim();
  while (AGY_TRAILING_VARIANT_LABEL_REGEX.test(result)) {
    result = result.replace(AGY_TRAILING_VARIANT_LABEL_REGEX, '').trim();
  }
  return result || fallbackBaseId;
}

function sortAgyEffortsAscending(efforts: Iterable<string>): string[] {
  return [...efforts].sort((a, b) => {
    const rankA = AGY_EFFORT_ORDER[a] ?? Number.MAX_SAFE_INTEGER;
    const rankB = AGY_EFFORT_ORDER[b] ?? Number.MAX_SAFE_INTEGER;
    return rankA - rankB;
  });
}

export class AgyProviderAdapter implements AgentProviderAdapter {
  readonly id = 'agy' as const;
  readonly displayName = 'AGY';
  readonly rulesFileKind = 'AGENTS.md' as const;

  private variantCatalogCache: AgyVariantCatalogCache = {
    hasProbed: false,
    families: new Map(),
    nonSuffixedModelIds: new Set(),
    defaultModelId: null,
  };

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
        timeoutMs: 10_000,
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
    const seenRawIds = new Set<string>();

    type OrderedEntry =
      | {
          kind: 'family';
          baseId: string;
          label: string;
          firstEffort: string;
          explicitDefaultEffort: string | null;
          variantsByEffort: Map<string, string>;
        }
      | {
          kind: 'plain';
          id: string;
          label: string;
        };

    const orderedEntries: OrderedEntry[] = [];
    const familyByLowerBaseId = new Map<string, Extract<OrderedEntry, { kind: 'family' }>>();
    const nonSuffixedModelIds = new Set<string>();
    let explicitDefaultModelId: string | null = null;

    for (const rawLine of cleaned.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^(?:usage|flags|available|fetching|error|model\s+name)\b/i.test(line)) continue;
      const parts = line.includes('\t') ? line.split('\t') : line.split(/\s{2,}/);
      const id = sanitizeSafeModelId(parts[0]);
      if (!id || seenRawIds.has(id)) continue;
      // Ignore plain version banners (e.g. `agy 1.2.3`) or single words with no hyphen/dot/slash.
      if (parts.length === 1 && !/[-./:]/.test(id)) continue;
      const rawLabel = parts.slice(1).join(' ').trim();
      const label = rawLabel || id;
      if (/^\d+\.\d+\.\d+/.test(label)) continue;
      seenRawIds.add(id);

      const isExplicitDefault = /\bdefault\b/i.test(rawLabel);
      const suffixed = splitAgyEffortSuffix(id);

      if (suffixed) {
        const lowerBaseId = suffixed.baseId.toLowerCase();
        const cleanFamilyLabel = rawLabel
          ? stripAgyEffortVariantLabel(rawLabel, suffixed.baseId)
          : suffixed.baseId;

        let family = familyByLowerBaseId.get(lowerBaseId);
        if (!family) {
          family = {
            kind: 'family',
            baseId: suffixed.baseId,
            label: cleanFamilyLabel,
            firstEffort: suffixed.effort,
            explicitDefaultEffort: isExplicitDefault ? suffixed.effort : null,
            variantsByEffort: new Map([[suffixed.effort, id]]),
          };
          familyByLowerBaseId.set(lowerBaseId, family);
          orderedEntries.push(family);
        } else {
          if (!family.variantsByEffort.has(suffixed.effort)) {
            family.variantsByEffort.set(suffixed.effort, id);
          }
          if (isExplicitDefault && !family.explicitDefaultEffort) {
            family.explicitDefaultEffort = suffixed.effort;
          }
          if (family.label === family.baseId && cleanFamilyLabel !== suffixed.baseId) {
            family.label = cleanFamilyLabel;
          }
        }

        if (isExplicitDefault && !explicitDefaultModelId) {
          explicitDefaultModelId = family.baseId;
        }
      } else {
        nonSuffixedModelIds.add(id.toLowerCase());
        orderedEntries.push({
          kind: 'plain',
          id,
          label,
        });
        if (isExplicitDefault && !explicitDefaultModelId) {
          explicitDefaultModelId = id;
        }
      }
    }

    const familiesCache = new Map<string, AgyVariantFamilyCacheEntry>();
    const models: ProviderModelOption[] = [];

    for (const entry of orderedEntries) {
      if (entry.kind === 'family') {
        const defaultEffort = entry.explicitDefaultEffort ?? entry.firstEffort;
        const sortedEfforts = sortAgyEffortsAscending(entry.variantsByEffort.keys());
        familiesCache.set(entry.baseId.toLowerCase(), {
          baseId: entry.baseId,
          defaultEffort,
          variantsByEffort: new Map(entry.variantsByEffort),
        });
        models.push({
          id: entry.baseId,
          label: entry.label,
          defaultReasoningEffort: defaultEffort,
          supportedReasoningEfforts: sortedEfforts,
        });
      } else {
        models.push({
          id: entry.id,
          label: entry.label,
          ...(supportedEfforts && supportedEfforts.length > 0
            ? { supportedReasoningEfforts: [...supportedEfforts] }
            : {}),
        });
      }
    }

    this.variantCatalogCache = {
      hasProbed: true,
      families: familiesCache,
      nonSuffixedModelIds,
      defaultModelId: explicitDefaultModelId,
    };
    setAgyVariantCatalogCache(this.variantCatalogCache);

    return models;
  }

  async probeDefaults(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const agyDir = env.ANTIGRAVITY_CLI_DIR?.trim() || path.join(homeDir, '.gemini', 'antigravity-cli');
    const settingsPath = path.join(agyDir, 'settings.json');

    let settingsModel: string | null = null;
    let settingsEffort: string | null = null;

    // Read ONLY whitelisted model/effort keys from ~/.gemini/antigravity-cli/settings.json (never inspect gateway keys/secrets).
    try {
      const stat = fs.statSync(settingsPath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 2 * 1024 * 1024) {
        const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
        const modelsObj =
          parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
            ? (parsed.models as Record<string, unknown>)
            : null;
        settingsModel =
          sanitizeSafeModelId(parsed.model)
          ?? sanitizeSafeModelId(modelsObj?.defaultModelId)
          ?? null;
        settingsEffort =
          sanitizeSafeReasoningEffort(parsed.effort)
          ?? sanitizeSafeReasoningEffort(parsed.reasoningEffort)
          ?? sanitizeSafeReasoningEffort(parsed.reasoning_effort)
          ?? null;
      }
    } catch {
      // Missing or unreadable settings.json falls through to `agy models` default/first entry.
    }

    if (settingsModel) {
      const suffixed = splitAgyEffortSuffix(settingsModel);
      if (suffixed) {
        return {
          defaultModel: suffixed.baseId,
          defaultReasoningEffort: suffixed.effort,
        };
      }

      if (settingsEffort) {
        return {
          defaultModel: settingsModel,
          defaultReasoningEffort: settingsEffort,
        };
      }

      const matched = options?.discoveredModels?.find(
        (item) => item.id.toLowerCase() === settingsModel!.toLowerCase(),
      );
      return {
        defaultModel: settingsModel,
        defaultReasoningEffort: sanitizeSafeReasoningEffort(matched?.defaultReasoningEffort) ?? null,
      };
    }

    const models =
      options?.discoveredModels
      ?? (options?.binaryPath ? await this.probeModels(options) : []);
    const cachedDefaultId = this.variantCatalogCache.defaultModelId;
    const defaultEntry =
      models.find((item) => /\bdefault\b/i.test(item.label ?? ''))
      ?? (cachedDefaultId ? models.find((item) => item.id === cachedDefaultId) : undefined)
      ?? models[0];
    const rawDefaultModel = sanitizeSafeModelId(defaultEntry?.id);

    if (!rawDefaultModel) {
      return {
        defaultModel: null,
        defaultReasoningEffort: settingsEffort ?? null,
      };
    }

    const suffixedDefault = splitAgyEffortSuffix(rawDefaultModel);
    if (suffixedDefault) {
      return {
        defaultModel: suffixedDefault.baseId,
        defaultReasoningEffort: suffixedDefault.effort,
      };
    }

    return {
      defaultModel: rawDefaultModel,
      defaultReasoningEffort:
        settingsEffort
        ?? sanitizeSafeReasoningEffort(defaultEntry?.defaultReasoningEffort)
        ?? null,
    };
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
    args.push(...resolveAgyModelLaunchArgs(ctx, this.variantCatalogCache));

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
