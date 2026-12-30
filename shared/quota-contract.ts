/**
 * FRIDAY Quota Control & Multi-Account Pool cross-end contract.
 *
 * Pure dependency-free TypeScript so both Node (`server/` via `@shared/quota-contract.js`)
 * and browser bundles (`src/` via `@shared/quota-contract`) share identical canonical types.
 */

export type QuotaProviderId = 'codex' | 'agy' | 'claude' | 'opencode' | 'pi' | 'gemini';
export type QuotaPoolProviderId = 'codex' | 'agy' | 'claude';

export const QUOTA_PROVIDER_ORDER: readonly QuotaProviderId[] = [
  'codex',
  'agy',
  'claude',
  'opencode',
  'pi',
  'gemini',
] as const;

export const QUOTA_POOL_PROVIDERS: readonly QuotaPoolProviderId[] = [
  'codex',
  'agy',
  'claude',
] as const;

export function isQuotaPoolProvider(provider: string): provider is QuotaPoolProviderId {
  return provider === 'codex' || provider === 'agy' || provider === 'claude';
}

export function isQuotaProviderId(provider: string): provider is QuotaProviderId {
  return (
    provider === 'codex'
    || provider === 'agy'
    || provider === 'claude'
    || provider === 'opencode'
    || provider === 'pi'
    || provider === 'gemini'
  );
}

export type QuotaScope = 'local' | 'all';
export type QuotaStatus = 'ok' | 'unconfigured' | 'auth_expired' | 'unsupported' | 'error';
export type QuotaAccountKind = 'official' | 'api';
export type QuotaIsolationMode = 'directory' | 'native_slot';
export type QuotaAccountStorageKind = 'managed_dir' | 'system_default' | 'native_slot';
export type QuotaSkippedSessionReason = 'busy' | 'draft' | 'shared_session';
export type QuotaAccountProtocol =
  | 'codex-responses'
  | 'claude-messages'
  | 'agy-openai'
  | 'agy-gemini-native';

export type QuotaWireProtocol = 'responses' | 'anthropic' | 'openai' | 'gemini';

/** Canonical HTTP header identifying the intended execution node peerId for anti-misrouting / anti-fallback checks. */
export const QUOTA_TARGET_NODE_HEADER = 'x-friday-target-node';

/** Internal HTTP header marking a 1-hop Hub->Node proxy request (used to forbid 2-hop secret relays). */
export const QUOTA_PROXY_HOP_HEADER = 'x-friday-quota-proxy-hop';

export type QuotaWindow = {
  id: string;
  label: string;
  remainingPercent: number;
  usedPercent: number;
  resetAt: string | null;
  windowSeconds?: number;
};

export type QuotaGroup = {
  name: string;
  description?: string;
  windows: QuotaWindow[];
};

export type QuotaBalance = {
  currency: string;
  amount: number;
  display: string;
  note?: string;
};

/** Last quota snapshot captured while this account was active (standby accounts are NEVER polled). */
export type QuotaCachedSnapshot = {
  status: QuotaStatus;
  planLabel?: string | null;
  endpoint?: string | null;
  groups: QuotaGroup[];
  balances: QuotaBalance[];
  lowestRemainingPercent: number | null;
  /** ISO-8601 timestamp when this snapshot was last captured while active. */
  capturedAt: string;
  errorMessage?: string | null;
};

/** Strictly sanitized account summary. Plaintext API keys, OAuth tokens, and cookies MUST NEVER appear here. */
export type QuotaAccountSummary = {
  id: string;
  provider: QuotaPoolProviderId;
  kind: QuotaAccountKind;
  label: string;
  subtitle?: string | null;
  /** Stable non-secret fingerprint / dedupe key (never raw token/key). */
  identityKey: string;
  accountEmailMasked?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  planLabel?: string | null;
  baseUrl?: string | null;
  model?: string | null;
  protocol?: QuotaAccountProtocol | null;
  wireProtocol?: QuotaWireProtocol | null;
  /** Masked hint only (e.g. "sk-...9a2f"); NEVER plaintext secret. */
  secretHint?: string | null;
  hasSecret?: boolean;
  /** How this account's runtime credentials are stored (`managed_dir` | `system_default` | `native_slot`). */
  storageKind?: QuotaAccountStorageKind;
  isActive: boolean;
  /** Last active-time quota snapshot; null if never captured while active. */
  cachedQuota?: QuotaCachedSnapshot | null;
  createdAt: string;
  updatedAt: string;
  lastActivatedAt?: string | null;
};

/** Populated when the CLI currently has a live login/config that has not yet been captured into the local vault. */
export type QuotaCurrentUnmanagedLogin = {
  kind: QuotaAccountKind;
  suggestedLabel: string;
  subtitle?: string | null;
  identityKey: string;
  accountEmailMasked?: string | null;
  workspaceId?: string | null;
  workspaceName?: string | null;
  planLabel?: string | null;
  baseUrl?: string | null;
  model?: string | null;
  protocol?: QuotaAccountProtocol | null;
  wireProtocol?: QuotaWireProtocol | null;
  secretHint?: string | null;
  canCapture: boolean;
  captureBlockedReason?: string | null;
};

export type QuotaSessionReopenSkipReason =
  | 'busy'
  | 'has_draft'
  | 'user_typing'
  | 'shared_session'
  | 'external_locked'
  | 'untracked_session_id'
  | 'transcript_unreadable'
  | 'resume_incompatible'
  | 'already_on_target_account'
  | 'reopen_failed';

export type QuotaSessionReopenOutcome =
  | 'reopened'
  | 'skipped_busy'
  | 'skipped_draft'
  | 'skipped_shared_session'
  | 'skipped_locked'
  | 'skipped_already_active'
  | 'incompatible'
  | 'failed';

export type QuotaSkippedSessionItem = {
  ptyKey: string;
  sessionId?: string | null;
  agentId?: string | null;
  agentName?: string | null;
  reason: QuotaSkippedSessionReason;
  canReopenWhenIdle: boolean;
};

export type QuotaProviderSessionItemStatus = {
  ptyKey: string;
  agentId: string | null;
  agentName: string | null;
  taskId: string | null;
  sessionId: string | null;
  cwd: string | null;
  /** Real account ID stamped when this PTY was spawned (null if unmanaged or unknown). */
  launchedAccountId: string | null;
  /** Real identity fingerprint stamped when this PTY was spawned (null if unknown). */
  launchedIdentityKey: string | null;
  /** Real provider pool revision stamped when this PTY was spawned (null if spawned before tracking). */
  launchedRevision: number | null;
  /** True when this live process was not launched under the current active account/revision. */
  needsReopen: boolean;
  /** True when the session is actively running / generating / pending injection. */
  busy: boolean;
  /** True when the user has unsubmitted terminal input / active typing draft. */
  hasDraft: boolean;
  /** True when safe manual original-session reopen is eligible right now. */
  canReopenNow: boolean;
  blockedReason?: QuotaSessionReopenSkipReason | null;
};

export type QuotaProviderSessionSummary = {
  /** Total live managed PTYs for this provider on this node. */
  liveTotal: number;
  /** Live PTYs still running on a previous or unknown account/revision. */
  staleCount: number;
  /** Subset of stale PTYs that are idle, draft-free, unlocked, and have a resumable sessionId. */
  idleReopenableCount: number;
  /** Subset of stale PTYs currently busy (never interrupted). */
  busyCount: number;
  /** Subset of stale PTYs with unsubmitted draft / user typing (never interrupted). */
  draftCount: number;
  /** Subset of stale PTYs externally locked or lacking a verified resumable session. */
  nonResumableCount: number;
  /** True when a switch happened and at least one live session has not yet reopened onto the active account. */
  pendingSwitchBanner: boolean;
  /** True while the per-provider background auto-reopen watcher is actively monitoring (busy/draft/2-tick debounce). */
  autoReopenActive?: boolean;
  targetAccountLabel?: string | null;
  previousAccountId?: string | null;
  previousAccountLabel?: string | null;
  /** Fine-grained list of stale sessions skipped due to busy, draft, or shared_session protection. */
  skippedSessions?: QuotaSkippedSessionItem[];
  sessions: QuotaProviderSessionItemStatus[];
};

export type QuotaAccountPoolState = {
  /** Directory isolation (`directory` for Claude/Codex) vs native slot swap (`native_slot` for AGY). */
  isolationMode?: QuotaIsolationMode;
  /** Whether automatic switching to the next healthy account on quota exhaustion is enabled (default false). */
  autoSwitchOnLimit?: boolean;
  /** Whether this provider on the current platform supports fully isolated official login (no disruption to active account/sessions; add-only by default). */
  isolatedOfficialLogin?: boolean;
  /** Whether this provider on the current platform supports refreshing a standby official account without switching the active account. */
  supportsStandbyOfficialRefresh?: boolean;
  /** Earlier session stamps remain valid when only the standby list changes or the current account renews in place. */
  selectionRevision?: number;
  /** Monotonic per-provider revision counter used for optimistic concurrency & anti-stale refresh. */
  revision: number;
  activeAccountId: string | null;
  activeIdentityKey: string | null;
  activeKind: QuotaAccountKind | null;
  currentUnmanaged: QuotaCurrentUnmanagedLogin | null;
  accounts: QuotaAccountSummary[];
  sessions: QuotaProviderSessionSummary;
};

export type ProviderQuotaSnapshot = {
  provider: QuotaProviderId;
  displayName: string;
  nodeId: string;
  nodeName: string;
  platform: string;
  installed: boolean;
  /**
   * True when this engine should be rendered as a V2 card; false when folded as uninstalled/unactivated.
   * Server always populates a concrete boolean (`status === 'unsupported'` with installed CLI & active config => `true`).
   */
  enabled?: boolean;
  /** True strictly for `codex | agy | claude` (always populated by server). */
  supportsAccountPool?: boolean;
  /** Directory isolation (`directory` for Claude/Codex) vs native slot swap (`native_slot` for AGY). */
  isolationMode?: QuotaIsolationMode;
  /** Whether automatic switching to the next healthy account on quota exhaustion is enabled (default false). */
  autoSwitchOnLimit?: boolean;
  status: QuotaStatus;
  source: string;
  planLabel?: string | null;
  endpoint?: string | null;
  accountFingerprint?: string | null;
  activeAccountId?: string | null;
  activeAccountLabel?: string | null;
  activeAccountKind?: QuotaAccountKind | null;
  accountPool?: QuotaAccountPoolState | null;
  groups: QuotaGroup[];
  balances: QuotaBalance[];
  lowestRemainingPercent: number | null;
  fetchedAt: string;
  stale?: boolean;
  errorMessage?: string | null;
};

export type QuotaResponse = {
  nodeId?: string;
  nodeName?: string;
  platform?: string;
  items: ProviderQuotaSnapshot[];
  lowestRemainingPercent: number | null;
  queriedAt: string;
  cached: boolean;
  /** True when served from instant-open SWR cache/vault snapshot while a background refresh runs. */
  stale?: boolean;
};

// ---------------------------------------------------------------------------
// REST Request & Response Payloads
// ---------------------------------------------------------------------------

export type QuotaCaptureAccountRequest = {
  provider: QuotaPoolProviderId;
  label?: string;
  expectedRevision?: number;
};

export type QuotaCreateApiAccountRequest = {
  provider: QuotaPoolProviderId;
  kind?: 'api';
  label: string;
  baseUrl: string;
  apiKey: string;
  model?: string | null;
  protocol?: QuotaAccountProtocol;
  wireProtocol?: QuotaWireProtocol;
  activate?: boolean;
  expectedRevision?: number;
};

export type QuotaUpdateAccountRequest = {
  provider: QuotaPoolProviderId;
  label?: string;
  baseUrl?: string;
  /** Omit or leave empty string to preserve the stored secret. */
  apiKey?: string;
  model?: string | null;
  protocol?: QuotaAccountProtocol;
  wireProtocol?: QuotaWireProtocol;
  expectedRevision?: number;
};

export type QuotaActivateAccountRequest = {
  provider: QuotaPoolProviderId;
  expectedRevision?: number;
  idempotencyKey?: string;
};

export type QuotaRefreshAccountRequest = {
  provider: QuotaPoolProviderId;
  expectedRevision?: number;
};

export type QuotaReopenSessionsRequest = {
  provider: QuotaPoolProviderId;
  ptyKeys?: string[];
  agentIds?: string[];
  expectedRevision?: number;
};

export type QuotaSettingsUpdateRequest = {
  provider: QuotaPoolProviderId;
  autoSwitchOnLimit: boolean;
  expectedRevision?: number;
};

export type QuotaSettingsUpdateResponse = {
  ok: true;
  nodeId: string;
  provider: QuotaPoolProviderId;
  autoSwitchOnLimit: boolean;
  revision: number;
  snapshot?: ProviderQuotaSnapshot;
};

export type QuotaAccountMutationResponse = {
  ok: true;
  nodeId: string;
  provider: QuotaPoolProviderId;
  revision: number;
  account: QuotaAccountSummary;
  snapshot: ProviderQuotaSnapshot;
  autoReopen?: QuotaSessionReopenResponse | null;
};

export type QuotaRefreshAccountResponse = {
  ok: true;
  nodeId: string;
  provider: QuotaPoolProviderId;
  accountId: string;
  revision: number;
  account: QuotaAccountSummary;
  snapshot: ProviderQuotaSnapshot;
};

export type QuotaDeleteAccountResponse = {
  ok: true;
  nodeId: string;
  provider: QuotaPoolProviderId;
  revision: number;
  deletedAccountId: string;
  snapshot: ProviderQuotaSnapshot;
};

export type QuotaActivateAccountResponse = {
  ok: true;
  nodeId: string;
  provider: QuotaPoolProviderId;
  revision: number;
  alreadyActive: boolean;
  previousAccountId: string | null;
  previousAccountLabel: string | null;
  activeAccountId: string;
  account: QuotaAccountSummary;
  snapshot: ProviderQuotaSnapshot;
  sessions: QuotaProviderSessionSummary;
  skippedSessions?: QuotaSkippedSessionItem[];
  autoReopen?: QuotaSessionReopenResponse | null;
};

export type QuotaSessionReopenItemResult = {
  ptyKey: string;
  agentId: string | null;
  agentName: string | null;
  sessionId: string | null;
  outcome: QuotaSessionReopenOutcome;
  reason?: QuotaSessionReopenSkipReason | null;
  /** Always true on incompatible/failed outcomes: original agent<->session binding is preserved intact. */
  bindingPreserved: boolean;
  /** True when the UI can offer a one-click switch back to `rollbackAccountId`. */
  canRollback: boolean;
  rollbackAccountId?: string | null;
  message: string;
};

export type QuotaSessionReopenResponse = {
  ok: boolean;
  nodeId: string;
  provider: QuotaPoolProviderId;
  activeAccountId: string | null;
  revision: number;
  summary: {
    reopened: number;
    skippedBusy: number;
    skippedDraft: number;
    skippedOther: number;
    incompatible: number;
    failed: number;
  };
  results: QuotaSessionReopenItemResult[];
  sessions: QuotaProviderSessionSummary;
  skippedSessions?: QuotaSkippedSessionItem[];
  canRollback: boolean;
  rollbackAccountId: string | null;
  rollbackAccountLabel: string | null;
};

export type QuotaOfficialLoginMode = 'browser' | 'paste_code' | 'device_code';
export type QuotaOfficialLoginState = 'pending' | 'completed' | 'failed' | 'cancelled' | 'expired';

export type QuotaOfficialLoginStartRequest = {
  provider: QuotaPoolProviderId;
  expectedRevision?: number;
  /** Default 'auto': local -> 'browser'; cross-node proxy (req.isNodeAuth) -> remote-safe ('paste_code' for agy/claude, 'device_code' for codex). */
  mode?: 'auto' | QuotaOfficialLoginMode;
};

export type QuotaOfficialLoginFlowSnapshot = {
  ok?: boolean;
  flowId: string;
  nodeId: string;
  provider: QuotaPoolProviderId;
  mode: QuotaOfficialLoginMode;
  state: QuotaOfficialLoginState;
  /** Strictly allowlisted official HTTPS authorize URL (null only if unavailable). */
  authUrl: string | null;
  /** One-time device code for Codex --device-auth (null otherwise). */
  userCode: string | null;
  /** True when user can submit a callback URL or auth code via POST /login/:flowId/paste. */
  supportsPaste: boolean;
  /** ISO-8601 expiration timestamp. */
  expiresAt: string;
  /** Sanitized user-facing status/failure message (NEVER leaks raw tokens/paths/stderr dumps). */
  message?: string | null;
  /** Populated when state === 'completed'. */
  account?: QuotaAccountSummary | null;
  revision?: number;
  snapshot?: ProviderQuotaSnapshot | null;
  autoReopen?: QuotaSessionReopenResponse | null;
};

export type QuotaOfficialLoginPasteRequest = {
  provider: QuotaPoolProviderId;
  value: string;
};

export type QuotaOfficialLoginCancelResponse = {
  ok: true;
  flowId: string;
  nodeId: string;
  provider: QuotaPoolProviderId;
  state: 'cancelled' | 'completed' | 'expired';
};

export type QuotaErrorCode =
  | 'NODE_TARGET_MISMATCH'
  | 'PLAINTEXT_SECRET_RELAY_FORBIDDEN'
  | 'QUOTA_SEAL_KEY_UNAVAILABLE'
  | 'QUOTA_RELAY_FORBIDDEN'
  | 'QUOTA_REVISION_CONFLICT'
  | 'QUOTA_SWITCH_IN_PROGRESS'
  | 'QUOTA_ACCOUNT_NOT_FOUND'
  | 'QUOTA_ACCOUNT_DUPLICATE'
  | 'QUOTA_PROTOCOL_INCOMPATIBLE'
  | 'QUOTA_VAULT_PERMISSION_DENIED'
  | 'QUOTA_KEYRING_UNAVAILABLE'
  | 'QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE'
  | 'QUOTA_VAULT_UNAVAILABLE'
  | 'QUOTA_LOGIN_IN_PROGRESS'
  | 'QUOTA_LOGIN_NOT_FOUND'
  | 'QUOTA_LOGIN_UNAVAILABLE'
  | 'QUOTA_LOGIN_INVALID_PASTE'
  | 'QUOTA_STANDBY_REFRESH_UNSUPPORTED'
  | 'QUOTA_INVALID_REQUEST'
  | 'QUOTA_INTERNAL_ERROR';

export type QuotaControlErrorCode = QuotaErrorCode;

export type QuotaErrorResponse = {
  ok: false;
  error: {
    code: QuotaErrorCode;
    message: string;
    revision?: number;
  };
};

/**
 * Target-exclusive asymmetric public key response returned by `GET /api/quota/seal-key`.
 * The matching X25519 private key NEVER leaves the target node; `proof` authenticates the
 * public key binding with HMAC-SHA256(nodeToken) to stop active key-substitution MITM.
 */
export type QuotaSealPublicKeyResponse = {
  ok: true;
  nodeId: string;
  keyId: string;
  alg: 'x25519-aes-256-gcm';
  publicKey: string;
  proof: string;
};

/**
 * Ephemeral-static X25519 + AES-256-GCM sealed secret envelope used between Hub `nodes.proxy.ts`
 * and a paired remote node so plaintext `apiKey` cannot be recovered by any passive eavesdropper
 * on HTTP even if `X-Node-Token` is observed on the wire.
 */
export type QuotaSealedSecretEnvelope = {
  alg: 'x25519-aes-256-gcm';
  v: 2;
  keyId: string;
  ephemeralPublicKey: string;
  iv: string;
  tag: string;
  ciphertext: string;
  ts: number;
  nonce: string;
};

/**
 * Synchronous launch environment patch consumed by `pty-pool.service.ts` on spawn/reopen.
 *
 * SECURITY INVARIANT: `set` MUST NEVER carry raw login materials (API keys, OAuth tokens,
 * refresh tokens, cookies). Only non-secret runtime toggles / config paths and stale
 * override cleanup keys are permitted.
 */
export type QuotaLaunchEnvPatch = {
  set: Record<string, string>;
  unset: string[];
  accountId: string | null;
  identityKey: string | null;
  kind: QuotaAccountKind | null;
  /** Optional explicit model name for managed API (or preserved official) sessions (e.g. Codex `-m`). */
  model?: string | null;
  revision: number;
};

const FORBIDDEN_LAUNCH_SECRET_ENV_PATTERN =
  /(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|ID_TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL)/i;

/**
 * Filters a vault-supplied launch env patch to guarantee zero login materials enter `set`
 * even if a misbehaving adapter attempts to pass one, while preserving optional `model`.
 */
export function sanitizeLaunchEnvPatch(patch: QuotaLaunchEnvPatch | null | undefined): QuotaLaunchEnvPatch {
  const safeSet: Record<string, string> = {};
  if (patch?.set) {
    for (const [key, value] of Object.entries(patch.set)) {
      const cleanKey = key.trim();
      if (!cleanKey || typeof value !== 'string') continue;
      if (FORBIDDEN_LAUNCH_SECRET_ENV_PATTERN.test(cleanKey)) {
        continue;
      }
      safeSet[cleanKey] = value;
    }
  }
  const safeUnset = Array.isArray(patch?.unset)
    ? [...new Set(patch.unset.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean))]
    : [];
  const safeModel = typeof patch?.model === 'string' && patch.model.trim()
    ? patch.model.trim()
    : null;
  return {
    set: safeSet,
    unset: safeUnset,
    accountId: patch?.accountId ?? null,
    identityKey: patch?.identityKey ?? null,
    kind: patch?.kind ?? null,
    model: safeModel,
    revision: typeof patch?.revision === 'number' && Number.isFinite(patch.revision) ? patch.revision : 0,
  };
}

/**
 * Computes the canonical `enabled` flag for a provider card.
 * - Uninstalled CLI (`installed === false`) is always folded (`enabled = false`).
 * - Installed CLI with `status !== 'unconfigured'` (including `'unsupported'`, `'auth_expired'`, `'error'`) is enabled.
 * - Installed CLI with `status === 'unconfigured'` is enabled only when its account pool already has saved accounts
 *   or an active unmanaged login.
 */
export function resolveProviderQuotaEnabled(input: {
  installed: boolean;
  status: QuotaStatus;
  accountPool?: Pick<QuotaAccountPoolState, 'accounts' | 'currentUnmanaged'> | null;
}): boolean {
  if (!input.installed) return false;
  if (input.status !== 'unconfigured') return true;
  if (input.accountPool) {
    if (input.accountPool.accounts.length > 0) return true;
    if (input.accountPool.currentUnmanaged !== null) return true;
  }
  return false;
}
