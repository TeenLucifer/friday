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
  ProviderServiceTierOption,
} from '@/modules/providers/adapter.types.js';
import {
  buildProviderModelLaunchArgs,
  collectTokensViaCollector,
  findExecutableInPath,
  probeCliProviderBinary,
  resolveTranscriptViaCollector,
  runRegisteredHandoffExtractor,
  sanitizeAddDirs,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
  sanitizeSafeServiceTier,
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

type CodexTopLevelConfig = {
  model: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
  modelProvider: string | null;
  hasOpenaiBaseUrl: boolean;
};

type CodexQuotaLockState = {
  kind: 'official' | 'api' | null;
  lockedModel: string | null;
  config: CodexTopLevelConfig;
};

function hasNonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function readCodexTopLevelConfig(configPath: string): CodexTopLevelConfig {
  const empty: CodexTopLevelConfig = {
    model: null,
    reasoningEffort: null,
    serviceTier: null,
    modelProvider: null,
    hasOpenaiBaseUrl: false,
  };
  try {
    const stat = fs.statSync(configPath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 256 * 1024) {
      return empty;
    }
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
      return {
        model: sanitizeSafeModelId(parsedTopLevel.model),
        reasoningEffort: sanitizeSafeReasoningEffort(parsedTopLevel.model_reasoning_effort),
        serviceTier: sanitizeSafeServiceTier(parsedTopLevel.service_tier),
        modelProvider: hasNonEmptyString(parsedTopLevel.model_provider)
          ? String(parsedTopLevel.model_provider).trim().toLowerCase()
          : null,
        hasOpenaiBaseUrl: hasNonEmptyString(parsedTopLevel.openai_base_url),
      };
    }

    // Fallback: scan ONLY top-level lines before the first `[table]` header.
    const rootLines: string[] = [];
    for (const line of content.split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) break;
      rootLines.push(line);
    }
    const rootSection = rootLines.join('\n');
    const modelMatch = /^\s*model\s*=\s*["']([^"'\r\n]+)["']/m.exec(rootSection);
    const effortMatch = /^\s*model_reasoning_effort\s*=\s*["']([^"'\r\n]+)["']/m.exec(rootSection);
    const serviceTierMatch = /^\s*service_tier\s*=\s*["']([^"'\r\n]+)["']/m.exec(rootSection);
    const providerMatch = /^\s*model_provider\s*=\s*["']([^"'\r\n]+)["']/m.exec(rootSection);
    const baseUrlMatch = /^\s*openai_base_url\s*=\s*["']([^"'\r\n]+)["']/m.exec(rootSection);
    return {
      model: sanitizeSafeModelId(modelMatch?.[1]),
      reasoningEffort: sanitizeSafeReasoningEffort(effortMatch?.[1]),
      serviceTier: sanitizeSafeServiceTier(serviceTierMatch?.[1]),
      modelProvider: providerMatch?.[1]?.trim().toLowerCase() || null,
      hasOpenaiBaseUrl: Boolean(baseUrlMatch?.[1]?.trim()),
    };
  } catch {
    return empty;
  }
}

/**
 * Inspects `$CODEX_HOME/config.toml` and `$CODEX_HOME/auth.json` strictly for account kind
 * (`official` vs `api`) and locked API model without ever returning secrets or touching the OS keychain.
 */
function probeCodexQuotaLock(codexHome: string): CodexQuotaLockState {
  const config = readCodexTopLevelConfig(path.join(codexHome, 'config.toml'));
  // Custom non-openai model_provider is outside FRIDAY's managed quota API lock.
  if (config.modelProvider && config.modelProvider !== 'openai') {
    return { kind: null, lockedModel: null, config };
  }

  let hasApiKey = false;
  let hasOAuthTokens = false;
  let isApiKeyAuthMode = false;
  const authPath = path.join(codexHome, 'auth.json');
  try {
    const stat = fs.statSync(authPath);
    if (stat.isFile() && stat.size > 0 && stat.size <= 256 * 1024) {
      const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8').replace(/^\uFEFF/, '')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        hasApiKey = hasNonEmptyString(rec.OPENAI_API_KEY);
        isApiKeyAuthMode =
          typeof rec.auth_mode === 'string' && rec.auth_mode.trim().toLowerCase() === 'apikey';
        const tokens = rec.tokens;
        if (tokens && typeof tokens === 'object' && !Array.isArray(tokens)) {
          const tokenRec = tokens as Record<string, unknown>;
          hasOAuthTokens =
            hasNonEmptyString(tokenRec.access_token) || hasNonEmptyString(tokenRec.refresh_token);
        }
      }
    }
  } catch {
    // Missing or unreadable auth.json falls through to config.toml check below.
  }

  // Ambiguous dual credentials: refuse to guess.
  if (hasApiKey && hasOAuthTokens) {
    return { kind: null, lockedModel: null, config };
  }
  if ((hasApiKey || isApiKeyAuthMode) && !hasOAuthTokens) {
    return { kind: 'api', lockedModel: config.model, config };
  }
  if (hasOAuthTokens && !hasApiKey) {
    return { kind: 'official', lockedModel: null, config };
  }
  // Keyring-backed API accounts keep credentials out of auth.json while writing openai_base_url + model in config.toml.
  if (config.hasOpenaiBaseUrl && config.model) {
    return { kind: 'api', lockedModel: config.model, config };
  }
  return { kind: null, lockedModel: null, config };
}

export class CodexProviderAdapter implements AgentProviderAdapter {
  readonly id = 'codex' as const;
  readonly displayName = 'Codex';
  readonly rulesFileKind = 'AGENTS.md' as const;

  private async withTempCodexProbeHome<T>(run: (tempCodexHome: string | null) => Promise<T>): Promise<T> {
    let tempCodexHome: string | null = null;
    try {
      tempCodexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-probe-'));
    } catch {
      tempCodexHome = null;
    }
    try {
      return await run(tempCodexHome);
    } finally {
      if (tempCodexHome) {
        try {
          fs.rmSync(tempCodexHome, { recursive: true, force: true });
        } catch {
          // Ignore best-effort temp probe directory cleanup errors.
        }
      }
    }
  }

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
        const version = await this.withTempCodexProbeHome((tempCodexHome) =>
          new Promise<string | null>((resolve) => {
            try {
              const probeEnv = buildAugmentedCliEnv();
              const child = execFile(
                bin,
                [...baseArgs, '--version'],
                {
                  timeout: 2_500,
                  maxBuffer: 256 * 1024,
                  windowsHide: true,
                  env: tempCodexHome ? { ...probeEnv, CODEX_HOME: tempCodexHome } : probeEnv,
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
          }),
        );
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
    const lock = probeCodexQuotaLock(codexHome);
    if (lock.kind === 'api') {
      return lock.lockedModel ? [{ id: lock.lockedModel, label: lock.lockedModel }] : [];
    }

    const cachePath = path.join(codexHome, 'models_cache.json');
    const models: ProviderModelOption[] = [];
    const seen = new Set<string>();

    const addCatalog = (raw: string) => {
      try {
        const parsed = JSON.parse(raw) as { models?: unknown };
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
          const defaultServiceTier = sanitizeSafeServiceTier(rec.default_service_tier);
          const serviceTiers: ProviderServiceTierOption[] = [];
          const serviceTierSet = new Set<string>();
          if (Array.isArray(rec.service_tiers)) {
            for (const tierItem of rec.service_tiers) {
              if (!tierItem || typeof tierItem !== 'object') continue;
              const tierRec = tierItem as Record<string, unknown>;
              const tierId = sanitizeSafeServiceTier(tierRec.id);
              if (!tierId || serviceTierSet.has(tierId)) continue;
              serviceTierSet.add(tierId);
              const tierLabel =
                typeof tierRec.name === 'string' && tierRec.name.trim()
                  ? tierRec.name.trim()
                  : typeof tierRec.label === 'string' && tierRec.label.trim()
                    ? tierRec.label.trim()
                    : tierId;
              const tierDescription =
                typeof tierRec.description === 'string' && tierRec.description.trim()
                  ? tierRec.description.trim()
                  : undefined;
              serviceTiers.push({
                id: tierId,
                label: tierLabel,
                ...(tierDescription ? { description: tierDescription } : {}),
              });
            }
          }
          models.push({
            id,
            label,
            ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
            ...(efforts.length > 0 ? { supportedReasoningEfforts: efforts } : {}),
            ...(defaultServiceTier ? { defaultServiceTier } : {}),
            ...(serviceTiers.length > 0 ? { supportedServiceTiers: serviceTiers } : {}),
          });
        }
      } catch {
        // Ignore incomplete or unreadable model catalogs.
      }
    };

    try {
      const stat = fs.statSync(cachePath);
      if (stat.isFile() && stat.size > 0 && stat.size <= 4 * 1024 * 1024) {
        addCatalog(fs.readFileSync(cachePath, 'utf8'));
      }
    } catch {
      // Fresh profiles have no models_cache.json yet.
    }

    if (!models.length && lock.kind === 'official') {
      // Ask the installed CLI for its local bundled catalog on all platforms (no model call, no fabricated cache).
      const platform = options?.platform ?? process.platform;
      const cliEnv = buildAugmentedCliEnv({ env, platform });
      const resolvedPath = findExecutableInPath(['codex'], env, platform);
      const commandSpec: [string, ...string[]] | null = resolvedPath
        ? [resolvedPath]
        : (!options?.env && !options?.platform
          ? (resolveCodexCommandLine() as [string, ...string[]] | null)
          : null);
      if (commandSpec && commandSpec.length > 0) {
        const [bin, ...baseArgs] = commandSpec;
        const useShell = platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin);
        const raw = await this.withTempCodexProbeHome((tempCodexHome) =>
          new Promise<string>((resolve) => {
            try {
              const child = execFile(
                bin,
                [...baseArgs, 'debug', 'models', '--bundled'],
                {
                  env: tempCodexHome ? { ...cliEnv, CODEX_HOME: tempCodexHome } : cliEnv,
                  cwd: os.tmpdir(),
                  timeout: 3500,
                  maxBuffer: 4 * 1024 * 1024,
                  windowsHide: true,
                  shell: useShell,
                  encoding: 'utf8',
                },
                (error, stdout) => resolve(error ? '' : stdout),
              );
              child.stdin?.end();
            } catch {
              resolve('');
            }
          }),
        );
        if (raw) addCatalog(raw);
      }
    }

    if (models.length === 0 && lock.config.model) {
      models.push({ id: lock.config.model, label: lock.config.model });
    }

    return models;
  }

  async probeDefaults(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult> {
    const env = options?.env ?? process.env;
    const homeDir = options?.homeDir ?? os.homedir();
    const codexHome = env.CODEX_HOME?.trim() || path.join(homeDir, '.codex');
    const lock = probeCodexQuotaLock(codexHome);

    if (lock.kind === 'api') {
      return {
        defaultModel: lock.lockedModel ?? null,
        defaultReasoningEffort: null,
        defaultServiceTier: null,
        quotaAccountKind: 'api',
        quotaLockedModel: lock.lockedModel ?? null,
      };
    }

    let defaultModel: string | null = lock.config.model;
    let defaultReasoningEffort: string | null = lock.config.reasoningEffort;
    let defaultServiceTier: string | null = lock.config.serviceTier;

    if (!defaultModel || !defaultReasoningEffort || !defaultServiceTier) {
      const models = options?.discoveredModels ?? (await this.probeModels(options));
      if (!defaultModel) {
        defaultModel = sanitizeSafeModelId(models[0]?.id);
      }
      if (defaultModel) {
        const matched = models.find((item) => item.id === defaultModel);
        if (!defaultReasoningEffort) {
          defaultReasoningEffort = sanitizeSafeReasoningEffort(matched?.defaultReasoningEffort);
        }
        if (!defaultServiceTier) {
          defaultServiceTier = sanitizeSafeServiceTier(matched?.defaultServiceTier);
        }
      }
    }

    return {
      defaultModel: defaultModel ?? null,
      defaultReasoningEffort: defaultReasoningEffort ?? null,
      defaultServiceTier: defaultServiceTier ?? null,
      ...(lock.kind ? { quotaAccountKind: lock.kind, quotaLockedModel: null } : {}),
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
