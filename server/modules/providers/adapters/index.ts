import {
  normalizeSupportedAgentProvider,
  SUPPORTED_AGENT_PROVIDERS,
  type AgentProviderAdapter,
  type ProviderInstallProbe,
  type ProviderModelOption,
  type SupportedAgentProvider,
} from '@/modules/providers/adapter.types.js';
import { AgyProviderAdapter } from '@/modules/providers/adapters/agy.adapter.js';
import { ClaudeProviderAdapter } from '@/modules/providers/adapters/claude.adapter.js';
import { CodexProviderAdapter } from '@/modules/providers/adapters/codex.adapter.js';
import { GeminiProviderAdapter } from '@/modules/providers/adapters/gemini.adapter.js';
import { OpenCodeProviderAdapter } from '@/modules/providers/adapters/opencode.adapter.js';
import { PiProviderAdapter } from '@/modules/providers/adapters/pi.adapter.js';

const DEFAULT_AVAILABLE_CACHE_TTL_MS = 30_000;

const ADAPTERS_BY_ID: Record<SupportedAgentProvider, AgentProviderAdapter> = {
  agy: new AgyProviderAdapter(),
  claude: new ClaudeProviderAdapter(),
  codex: new CodexProviderAdapter(),
  opencode: new OpenCodeProviderAdapter(),
  pi: new PiProviderAdapter(),
  gemini: new GeminiProviderAdapter(),
};

/** Returns the unified adapter for a supported Coding Agent provider (or `null` if unknown). */
export function getProviderAdapter(id: string | null | undefined): AgentProviderAdapter | null {
  const normalized = normalizeSupportedAgentProvider(id);
  return normalized ? ADAPTERS_BY_ID[normalized] : null;
}

/** Returns all 6 registered Coding Agent adapters in canonical order (`agy -> claude -> codex -> opencode -> pi -> gemini`). */
export function listProviderAdapters(): AgentProviderAdapter[] {
  return SUPPORTED_AGENT_PROVIDERS.map((id) => ADAPTERS_BY_ID[id]);
}

type AvailableProbeCacheEntry = {
  probedAtMs: number;
  probedAt: string;
  providers: ProviderInstallProbe[];
};

let availableCache: AvailableProbeCacheEntry | null = null;
let inFlightProbe: Promise<{ providers: ProviderInstallProbe[]; probedAt: string; cached: boolean }> | null = null;

export function clearAvailableProvidersCache(): void {
  availableCache = null;
  inFlightProbe = null;
}

export type ProbeAvailableProvidersOptions = {
  refresh?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  cacheTtlMs?: number;
  now?: () => number;
  adapters?: readonly AgentProviderAdapter[];
};

/**
 * Probes all 6 Coding Agent adapters for local CLI availability with a 30s cache
 * and in-flight request coalescing (bypassed on `refresh: true` or custom env/adapters).
 */
export async function probeAvailableProviders(
  options: ProbeAvailableProvidersOptions = {},
): Promise<{ providers: ProviderInstallProbe[]; probedAt: string; cached: boolean }> {
  const nowMs = options.now ? options.now() : Date.now();
  const ttlMs = options.cacheTtlMs ?? DEFAULT_AVAILABLE_CACHE_TTL_MS;
  const usesCustomContext = Boolean(options.env || options.platform || options.homeDir || options.adapters);

  if (!options.refresh && !usesCustomContext && availableCache && nowMs - availableCache.probedAtMs < ttlMs) {
    return {
      providers: availableCache.providers,
      probedAt: availableCache.probedAt,
      cached: true,
    };
  }

  if (!options.refresh && !usesCustomContext && inFlightProbe) {
    return inFlightProbe;
  }

  const targetAdapters = options.adapters ?? listProviderAdapters();
  const runProbe = async (): Promise<{ providers: ProviderInstallProbe[]; probedAt: string; cached: boolean }> => {
    const settled = await Promise.allSettled(
      targetAdapters.map(async (adapter): Promise<ProviderInstallProbe> => {
        const probe = await adapter.probeInstalled(options.env, options.platform);
        const probeOptions = {
          binaryPath: probe.binaryPath,
          env: options.env,
          platform: options.platform,
          homeDir: options.homeDir,
        };

        let models: ProviderModelOption[];
        if (probe.models !== undefined) {
          models = probe.models;
        } else if (!probe.installed || !probe.supportsManagedAgent || typeof adapter.probeModels !== 'function') {
          models = [];
        } else {
          models = [];
          try {
            const discovered = await adapter.probeModels(probeOptions);
            if (Array.isArray(discovered)) {
              models = discovered;
            }
          } catch {
            models = [];
          }
        }

        let defaultModel: string | null = probe.defaultModel ?? null;
        let defaultReasoningEffort: string | null = probe.defaultReasoningEffort ?? null;
        let defaultServiceTier: string | null | undefined = probe.defaultServiceTier;
        let quotaAccountKind = probe.quotaAccountKind;
        let quotaLockedModel = probe.quotaLockedModel;
        const hasPrepopulatedDefaults =
          probe.defaultModel !== undefined
          || probe.defaultReasoningEffort !== undefined
          || probe.defaultServiceTier !== undefined;

        if (
          !hasPrepopulatedDefaults
          && probe.installed
          && probe.supportsManagedAgent
          && typeof adapter.probeDefaults === 'function'
        ) {
          try {
            const discoveredDefaults = await adapter.probeDefaults({
              ...probeOptions,
              discoveredModels: models,
            });
            if (discoveredDefaults && typeof discoveredDefaults === 'object') {
              defaultModel = discoveredDefaults.defaultModel ?? null;
              defaultReasoningEffort = discoveredDefaults.defaultReasoningEffort ?? null;
              if (discoveredDefaults.defaultServiceTier !== undefined) {
                defaultServiceTier = discoveredDefaults.defaultServiceTier ?? null;
              }
              if (discoveredDefaults.quotaAccountKind !== undefined) {
                quotaAccountKind = discoveredDefaults.quotaAccountKind;
              }
              if (discoveredDefaults.quotaLockedModel !== undefined) {
                quotaLockedModel = discoveredDefaults.quotaLockedModel;
              }
            }
          } catch {
            defaultModel = null;
            defaultReasoningEffort = null;
            if (adapter.id === 'codex') {
              defaultServiceTier = null;
            }
          }
        }

        return {
          ...probe,
          models,
          defaultModel,
          defaultReasoningEffort,
          ...(defaultServiceTier !== undefined ? { defaultServiceTier } : {}),
          ...(quotaAccountKind !== undefined ? { quotaAccountKind } : {}),
          ...(quotaLockedModel !== undefined ? { quotaLockedModel } : {}),
        };
      }),
    );
    const providers: ProviderInstallProbe[] = settled.map((result, idx) => {
      const adapter = targetAdapters[idx]!;
      if (result.status === 'fulfilled') {
        return result.value;
      }
      const cliLabel = /\bCLI$/i.test(adapter.displayName)
        ? adapter.displayName
        : `${adapter.displayName} CLI`;
      return {
        provider: adapter.id,
        installed: false,
        binaryPath: null,
        version: null,
        supportsManagedAgent: false,
        models: [],
        defaultModel: null,
        defaultReasoningEffort: null,
        diagnostics: `探测 ${cliLabel} 失败`,
      };
    });
    const finishMs = options.now ? options.now() : Date.now();
    const probedAt = new Date(finishMs).toISOString();
    if (!usesCustomContext) {
      availableCache = { probedAtMs: finishMs, probedAt, providers };
    }
    return { providers, probedAt, cached: false };
  };

  if (usesCustomContext) {
    return runProbe();
  }

  const pending = runProbe().finally(() => {
    if (inFlightProbe === pending) {
      inFlightProbe = null;
    }
  });
  inFlightProbe = pending;
  return pending;
}

export {
  AgyProviderAdapter,
  ClaudeProviderAdapter,
  CodexProviderAdapter,
  GeminiProviderAdapter,
  OpenCodeProviderAdapter,
  PiProviderAdapter,
};
export {
  ensurePerAgentOpenCodeConfigFile,
  FRIDAY_DISPATCH_TOKEN_ENV,
  OPENCODE_CONFIG_ENV,
  removePerAgentOpenCodeConfigFile,
  resolvePerAgentOpenCodeConfigPath,
  stripJsoncComments,
  type OpenCodeMcpMode,
} from '@/modules/providers/adapters/opencode.adapter.js';
export {
  ensurePiSessionFileInitialized,
  resolvePiAgentDir,
  resolvePiSessionFilePath,
} from '@/modules/providers/adapters/pi.adapter.js';
export {
  buildProviderModelLaunchArgs,
  findExecutableInPath,
  MANAGED_RULES_MIRROR_HEADER,
  MODEL_PROBE_TIMEOUT_MS,
  probeCliProviderBinary,
  registerHandoffDigestExtractor,
  runCliTextProbe,
  SAFE_ADAPTER_SESSION_ID_PATTERN,
  SAFE_MODEL_ID_PATTERN,
  SAFE_REASONING_EFFORT_PATTERN,
  SAFE_SERVICE_TIER_PATTERN,
  sanitizeAddDirs,
  sanitizeAgentIdForFilename,
  sanitizeSafeCliPath,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  sanitizeSafeServiceTier,
  stripAnsiAndSpinnerFrames,
  syncManagedRulesMirror,
  validateSafeSessionId,
} from '@/modules/providers/adapters/adapter.shared.js';
