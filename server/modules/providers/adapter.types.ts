export type SupportedAgentProvider =
  | 'agy'
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'pi'
  | 'gemini';

export const SUPPORTED_AGENT_PROVIDERS: readonly SupportedAgentProvider[] = [
  'agy',
  'claude',
  'codex',
  'opencode',
  'pi',
  'gemini',
] as const;

const SUPPORTED_AGENT_PROVIDER_SET = new Set<string>(SUPPORTED_AGENT_PROVIDERS);

/** Type guard confirming a value is one of FRIDAY's 6 first-class managed Coding Agent providers. */
export function isSupportedAgentProvider(value: unknown): value is SupportedAgentProvider {
  return typeof value === 'string' && SUPPORTED_AGENT_PROVIDER_SET.has(value.trim().toLowerCase());
}

/** Normalizes provider aliases (`antigravity` -> `agy`, `claude-code` -> `claude`, etc.) to canonical IDs. */
export function normalizeSupportedAgentProvider(value: unknown): SupportedAgentProvider | null {
  if (typeof value !== 'string') return null;
  const clean = value.trim().toLowerCase();
  if (clean === 'agy' || clean === 'antigravity' || clean === 'antigravity-cli') return 'agy';
  if (clean === 'claude' || clean === 'claude-code') return 'claude';
  if (clean === 'codex') return 'codex';
  if (clean === 'opencode') return 'opencode';
  if (clean === 'pi' || clean === 'pi-coding-agent') return 'pi';
  if (clean === 'gemini' || clean === 'gemini-cli') return 'gemini';
  return null;
}

export type ProviderServiceTierOption = {
  id: string;
  label: string;
  description?: string;
};

export type ProviderModelOption = {
  id: string;
  label?: string;
  defaultReasoningEffort?: string | null;
  supportedReasoningEfforts?: string[];
  defaultServiceTier?: string | null;
  supportedServiceTiers?: ProviderServiceTierOption[];
};

export type ProviderModelProbeOptions = {
  binaryPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Optional already-discovered models from `probeModels()` to avoid duplicate CLI spawns inside `probeDefaults()`. */
  discoveredModels?: readonly ProviderModelOption[];
};

export type ProviderDefaultsProbeResult = {
  defaultModel?: string | null;
  defaultReasoningEffort?: string | null;
  defaultServiceTier?: string | null;
  /** Active quota-pool account kind when known without triggering secrets/keychain prompts. */
  quotaAccountKind?: 'official' | 'api' | null;
  /** Model locked by an active third-party API quota account (e.g. Codex API account `model`). */
  quotaLockedModel?: string | null;
};

export type ProviderInstallProbe = {
  provider: SupportedAgentProvider;
  installed: boolean;
  binaryPath: string | null;
  version: string | null;
  /** Whether this provider can run as a managed FRIDAY employee (PTY + MCP actor identity + session resume). */
  supportsManagedAgent: boolean;
  /** Optional dynamically discovered models & supported reasoning efforts for this engine on this node. */
  models?: ProviderModelOption[];
  /** Real default model configured in this CLI on this node (`null` when unconfigured/unavailable). */
  defaultModel?: string | null;
  /** Real default reasoning effort configured in this CLI on this node (`null` when unconfigured/unsupported). */
  defaultReasoningEffort?: string | null;
  /** Real default service tier configured in this CLI on this node (Codex only; omitted for engines without tiers). */
  defaultServiceTier?: string | null;
  /** Active quota-pool account kind when known without triggering secrets/keychain prompts. */
  quotaAccountKind?: 'official' | 'api' | null;
  /** Model locked by an active third-party API quota account (e.g. Codex API account `model`). */
  quotaLockedModel?: string | null;
  /** Optional UI guidance when missing or degraded (MUST NEVER contain secrets). */
  diagnostics?: string;
};

export type ProviderMcpInjectionPlan = {
  /** Per-PTY child process environment variables (including `FRIDAY_ACTOR_TOKEN`, etc.). */
  env: Record<string, string>;
  /** Extra CLI launch flags (e.g. Claude `--mcp-config`, Pi `-e <extPath>`). */
  extraArgs: string[];
  /** Private `0600` per-agent config files stored under `resolveFridayDataDir()/mcp-actor-configs/`, cleaned on archive/switch. */
  privateConfigFiles?: string[];
  /** Idempotent global MCP bridge registration (MUST NEVER write personal actor tokens). */
  ensureGlobalBridge?: () => void;
};

export type ProviderLaunchContext = {
  agentId: string;
  isCoordinator: boolean;
  actorToken: string;
  dispatchToken: string;
  serverPort: number;
  cwd: string;
  workspaceDir: string;
  sessionId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  serviceTier?: string | null;
  addDirs?: string[];
  bypassPermissions?: boolean;
  colorScheme?: 'light' | 'dark' | null;
  platform: NodeJS.Platform;
  dataDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
};

export type ProviderDispatchProfile = {
  inputReadyRegex: RegExp;
  busyOutputRegex?: RegExp;
  trustPromptRegex?: RegExp;
  readySettleMs: number;
  submitDelayMs: number;
  maxWaitMs: number;
};

export type ProviderLaunchSpec = {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Pre-allocated session identifier (e.g. Claude `--session-id`, Pi `--session <path>`). */
  preboundSessionId?: string;
  /** Per-PTY log file tailed asynchronously to discover sessionId (e.g. AGY `--log-file`). */
  sessionDiscoveryLogFile?: string;
  /** Dispatch readiness & prompt-detection profile for `pty-dispatch.service.ts`. */
  dispatchProfile: ProviderDispatchProfile;
};

export type ProviderBusyProbeResult = {
  busy: boolean;
  source: 'native_status_file' | 'extension_hook' | 'pty_output_heuristic';
  updatedAt?: number | null;
};

export type HandoffDigestResult = {
  provider: SupportedAgentProvider;
  sessionId: string;
  sourceTranscriptPath: string | null;
  turnCountIncluded: number;
  bytes: number;
  truncated: boolean;
  markdown: string;
};

export type HandoffDigestExtractorFn = (
  provider: SupportedAgentProvider,
  sessionId: string,
  options: { cwd?: string | null; maxBytes?: number; recentTurns?: number },
) => Promise<HandoffDigestResult | null>;

export interface AgentProviderAdapter {
  readonly id: SupportedAgentProvider;
  readonly displayName: string;
  readonly rulesFileKind: 'AGENTS.md' | 'CLAUDE.md' | 'GEMINI.md';

  probeInstalled(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<ProviderInstallProbe>;

  /** Dynamically probes selectable models and reasoning efforts for this engine (best-effort, bounded timeout). */
  probeModels?(options?: ProviderModelProbeOptions): Promise<ProviderModelOption[]>;

  /** Probes this engine's real configured default model & reasoning effort without fabricating values or leaking secrets. */
  probeDefaults?(options?: ProviderModelProbeOptions): Promise<ProviderDefaultsProbeResult>;

  /** Aligns the workspace rules file with the single source of truth `AGENTS.md` (cross-platform, zero symlinks). */
  syncWorkspaceRulesFile(workspaceDir: string): void;

  /** Builds per-PTY strong-identity MCP injection plan (`FRIDAY_ACTOR_TOKEN`). */
  prepareMcpInjection(ctx: ProviderLaunchContext): ProviderMcpInjectionPlan;

  /** Builds safe PTY launch specification (new session & resume). */
  buildLaunchSpec(ctx: ProviderLaunchContext): ProviderLaunchSpec;

  /** Locates the local transcript file for a session (reused by handoff extraction and token collection). */
  resolveTranscriptPath(
    sessionId: string,
    cwd?: string | null,
    options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
  ): Promise<string | null>;

  /** Extracts real non-cached tokens for EXP/level computation. */
  collectNonCachedTokens(
    sessionId: string,
    cwd?: string | null,
    options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
  ): Promise<number | null>;

  /** Deterministically extracts a sanitized handoff digest from the prior session transcript. */
  extractHandoffDigest(
    sessionId: string,
    options?: { cwd?: string | null; maxBytes?: number; recentTurns?: number },
  ): Promise<HandoffDigestResult | null>;

  /** Real-time busy/idle probe for this provider. */
  probeBusyState?(input: { pid?: number | null; sessionId?: string | null }): ProviderBusyProbeResult | null;

  /** Removes private per-agent artifacts generated for this provider (e.g. 0600 MCP configs). */
  cleanupAgentArtifacts?(agentId: string, options?: { dataDir?: string }): void;
}
