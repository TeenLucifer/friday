/**
 * FRIDAY v3.6.1 Runtime Operations & Provider Readiness cross-end contract (Contract C).
 *
 * Pure dependency-free TypeScript shared between Node (`server/` via `@shared/runtime-ops-contract.js`)
 * and browser bundles (`src/` via `@shared/runtime-ops-contract`).
 */

// ---------------------------------------------------------------------------
// 1. Node Runtime Health & Safe Orphan PTY Cleanup
// ---------------------------------------------------------------------------

export type RuntimeHealthProcessMemory = {
  rssBytes: number;
  heapUsedBytes: number;
  heapTotalBytes: number;
  externalBytes: number;
};

export type RuntimeHealthSessionMode = 'pty' | 'headless';

export type RuntimeHealthSummary = {
  totalPtys: number;
  activeWsPtys: number;
  busyPtys: number;
  orphanPtys: number;
  totalPtyRssBytes: number;
  /** Optional v3.7.1 count of active on-demand headless runners alongside interactive PTYs. */
  headlessRunners?: number;
};

export type RuntimeHealthPtyItem = {
  ptyKey: string;
  pid: number | null;
  rssBytes: number | null;
  provider: string | null;
  agentId: string | null;
  agentName: string | null;
  taskId: string | null;
  sessionId: string | null;
  cwd: string | null;
  hasActiveWs: boolean;
  wsCount: number;
  busy: boolean;
  hasDraft: boolean;
  isOrphan: boolean;
  idleMs: number;
  protected: boolean;
  protectedReason: string | null;
  /** Optional v3.7.1 runtime mode (`'pty'` interactive terminal vs `'headless'` background runner). */
  runtimeMode?: RuntimeHealthSessionMode;
};

export type NodeRuntimeHealthSnapshot = {
  ok: true;
  nodeId: string;
  nodeName: string;
  platform: string;
  capturedAt: string;
  processMemory: RuntimeHealthProcessMemory;
  summary: RuntimeHealthSummary;
  ptys: RuntimeHealthPtyItem[];
};

export type RuntimeHealthCleanupMode = 'orphans' | 'selected';

export type RuntimeHealthCleanupSkipReason =
  | 'busy'
  | 'has_draft'
  | 'attached'
  | 'claimed'
  | 'protected'
  | 'not_found';

export type RuntimeHealthCleanupSkippedItem = {
  ptyKey: string;
  reason: RuntimeHealthCleanupSkipReason;
};

export type RuntimeHealthCleanupRequest = {
  mode: RuntimeHealthCleanupMode;
  ptyKeys?: string[];
};

export type RuntimeHealthCleanupResponse = {
  ok: true;
  nodeId: string;
  terminated: string[];
  skipped: RuntimeHealthCleanupSkippedItem[];
  snapshot: NodeRuntimeHealthSnapshot;
};

// ---------------------------------------------------------------------------
// 2. Provider Collaboration Readiness Matrix & One-Click Repair
// ---------------------------------------------------------------------------

export type ProviderReadinessId = 'claude' | 'codex' | 'agy';

export type ProviderReadinessStatus = 'ready' | 'partial' | 'missing' | 'not_installed';

/** Active FRIDAY collaboration channel on the inspected node (`'cli_skill'` default since v3.7.0). */
export type ProviderIntegrationMode = 'cli_skill' | 'legacy_mcp';

export const PROVIDER_READINESS_ORDER: readonly ProviderReadinessId[] = [
  'claude',
  'codex',
  'agy',
] as const;

export function isProviderReadinessId(value: string): value is ProviderReadinessId {
  return value === 'claude' || value === 'codex' || value === 'agy';
}

export type ProviderReadinessItem = {
  provider: ProviderReadinessId;
  displayName: string;
  installed: boolean;
  /** Collaboration mode active on this provider's node (`'cli_skill'` by default since v3.7.0). */
  mode?: ProviderIntegrationMode;
  /** Readiness of FRIDAY's built-in `friday` CLI entry in `'cli_skill'` mode. */
  cliStatus?: ProviderReadinessStatus;
  /** Legacy host MCP registration status (`'ready'` when `'cli_skill'` mode disables legacy MCP checks). */
  mcpStatus: ProviderReadinessStatus;
  missingMcps: string[];
  skillStatus: ProviderReadinessStatus;
  missingSkills: string[];
  repairable: boolean;
  detail?: string | null;
};

export type ProvidersReadinessResponse = {
  ok: true;
  nodeId: string;
  nodeName: string;
  platform: string;
  checkedAt: string;
  /** Active collaboration mode on the inspected node (`'cli_skill'` default, `'legacy_mcp'` opt-in). */
  integrationMode?: ProviderIntegrationMode;
  providers: ProviderReadinessItem[];
};

export type ProviderReadinessRepairRequest = {
  provider?: ProviderReadinessId;
};

export type ProviderReadinessRepairError = {
  provider: string;
  message: string;
};

export type ProviderReadinessRepairResponse = {
  ok: true;
  nodeId: string;
  repairedProviders: string[];
  errors: ProviderReadinessRepairError[];
  readiness: ProvidersReadinessResponse;
};
