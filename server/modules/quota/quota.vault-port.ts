import {
  sanitizeLaunchEnvPatch,
  type ProviderQuotaSnapshot,
  type QuotaAccountPoolState,
  type QuotaAccountProtocol,
  type QuotaAccountSummary,
  type QuotaCachedSnapshot,
  type QuotaErrorCode,
  type QuotaLaunchEnvPatch,
  type QuotaPoolProviderId,
  type QuotaWireProtocol,
} from '@shared/quota-contract.js';

export { sanitizeLaunchEnvPatch, type QuotaLaunchEnvPatch };

/**
 * Constructor options passed by `quota-control` into `createQuotaAccountVault` (`accounts/index.ts`).
 */
export type QuotaAccountVaultOptions = {
  homeDir?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  now?: () => Date;
};

/**
 * Active-account collector target returned by `quota-local-vault` so `quota-control`
 * refreshes ONLY the currently active account and isolates official vs API collectors.
 *
 * `apiKey` / `accessToken` are in-memory only for the active HTTP quota request and
 * MUST NEVER be logged, cached in plaintext on disk, or serialized in API responses.
 */
export type QuotaActiveCollectorTarget = {
  mode: 'official' | 'api' | 'unconfigured';
  provider: QuotaPoolProviderId;
  revision: number;
  accountId?: string | null;
  identityKey?: string | null;
  label?: string | null;
  planLabel?: string | null;
  workspaceName?: string | null;
  workspaceId?: string | null;
  baseUrl?: string | null;
  model?: string | null;
  protocol?: QuotaAccountProtocol | null;
  wireProtocol?: QuotaWireProtocol | null;
  apiKey?: string | null;
  accessToken?: string | null;
  /** Optional non-secret env overrides for CLI subprocess collectors (e.g. `agy usage --json`). */
  env?: Record<string, string>;
  unsetEnv?: string[];
};

export type QuotaResumeCompatibilityInput = {
  provider: QuotaPoolProviderId;
  sessionId: string;
  cwd: string;
  transcriptPath?: string | null;
  previousAccountId?: string | null;
  targetAccountId?: string | null;
};

export type QuotaResumeCompatibilityResult = {
  compatible: boolean;
  reasonCode?:
    | 'provider_mismatch'
    | 'encrypted_reasoning_incompatible'
    | 'thinking_incompatible'
    | 'workspace_mismatch'
    | 'transcript_unreadable'
    | 'protocol_incompatible'
    | 'unknown';
  message?: string;
};

export type QuotaProviderPoolSnapshot = Omit<QuotaAccountPoolState, 'sessions'>;

export type QuotaPreparedCollection = {
  pool: QuotaProviderPoolSnapshot;
  target: QuotaActiveCollectorTarget;
  autoRecorded: boolean;
};

export type QuotaCompletedCollection = {
  pool: QuotaProviderPoolSnapshot;
  unchanged: boolean;
  savedSnapshot: boolean;
};

/**
 * Internal port boundary between `quota-control` (Engineer 3) and
 * `server/modules/quota/accounts/` (Engineer 1).
 */
export type QuotaAccountVaultPort = {
  /** Read-only inspection of live CLI state & saved accounts for one provider (NEVER polls network). */
  getProviderPoolState(provider: QuotaPoolProviderId): Promise<QuotaProviderPoolSnapshot>;

  /** Resolves the currently active collector target for active-only quota refresh. */
  resolveActiveCollectorTarget(provider: QuotaPoolProviderId): Promise<QuotaActiveCollectorTarget>;

  /**
   * Resolves an in-memory collector target for any saved vault account (active or standby)
   * without touching live CLI files or keychain.
   */
  withIsolatedAgyUsage?(
    input: { accountId: string; expectedRevision: number },
    collect: (isolatedEnv: NodeJS.ProcessEnv) => Promise<ProviderQuotaSnapshot>,
  ): Promise<ProviderQuotaSnapshot>;
  resolveAccountCollectorTarget?(input: {
    provider: QuotaPoolProviderId;
    accountId: string;
    expectedRevision?: number;
  }): Promise<{
    target: QuotaActiveCollectorTarget;
    isActive: boolean;
    account: QuotaAccountSummary;
    revision: number;
  }>;

  /**
   * Persists a sanitized quota snapshot ONLY onto the specified vault account entry
   * (`accountId` + `identityKey` must still match), without mutating live CLI files or other accounts.
   */
  saveAccountQuotaSnapshot?(input: {
    provider: QuotaPoolProviderId;
    accountId: string;
    identityKey: string;
    snapshot: QuotaCachedSnapshot;
  }): Promise<{
    account: QuotaAccountSummary;
    pool: QuotaProviderPoolSnapshot;
    saved: boolean;
  }>;

  /**
   * Single-lock pre-collection read + auto-record of eligible unmanaged CLI logins into the local
   * encrypted ledger (never mutates CLI native files; zero disk writes in steady state).
   */
  prepareQuotaCollection?(provider: QuotaPoolProviderId): Promise<QuotaPreparedCollection>;

  /**
   * Single-lock post-collection consistency check and optional active-quota snapshot writeback.
   */
  completeQuotaCollection?(input: {
    provider: QuotaPoolProviderId;
    expectedRevision: number;
    expectedAccountId: string | null;
    expectedIdentityKey: string | null;
    snapshot?: QuotaCachedSnapshot | null;
  }): Promise<QuotaCompletedCollection>;

  /**
   * Synchronous non-secret launch environment patch for newly spawned / reopened CLI PTYs.
   * Must never return plaintext login materials in `set`.
   */
  getLaunchEnv(provider: QuotaPoolProviderId): QuotaLaunchEnvPatch;

  /** Captures the current unmanaged live login/config into the local vault. */
  captureCurrentLogin(input: {
    provider: QuotaPoolProviderId;
    label?: string;
    expectedRevision?: number;
  }): Promise<{ account: QuotaAccountSummary; revision: number }>;

  /** Adds a new API account (validating protocol compatibility without gateway fallback). */
  createApiAccount(input: {
    provider: QuotaPoolProviderId;
    label: string;
    baseUrl: string;
    apiKey: string;
    model?: string | null;
    protocol?: QuotaAccountProtocol;
    wireProtocol?: QuotaWireProtocol;
    activate?: boolean;
    expectedRevision?: number;
  }): Promise<{ account: QuotaAccountSummary; revision: number; activated: boolean }>;

  /** Updates account label or API settings (empty/omitted `apiKey` preserves stored secret). */
  updateAccount(input: {
    provider: QuotaPoolProviderId;
    accountId: string;
    label?: string;
    baseUrl?: string;
    apiKey?: string;
    model?: string | null;
    protocol?: QuotaAccountProtocol;
    wireProtocol?: QuotaWireProtocol;
    expectedRevision?: number;
  }): Promise<{ account: QuotaAccountSummary; revision: number; isActive: boolean }>;

  /** Removes ONLY the vault copy; never deletes live active CLI production credentials. */
  deleteAccount(input: {
    provider: QuotaPoolProviderId;
    accountId: string;
    expectedRevision?: number;
  }): Promise<{ deletedAccountId: string; revision: number; wasActive?: boolean }>;

  /** Switches active account atomically with backup/rollback, idempotency, and revision mutex. */
  activateAccount(input: {
    provider: QuotaPoolProviderId;
    accountId: string;
    expectedRevision?: number;
    idempotencyKey?: string;
  }): Promise<{
    alreadyActive: boolean;
    previousAccountId: string | null;
    previousAccountLabel: string | null;
    activeAccount: QuotaAccountSummary;
    revision: number;
  }>;

  /** Persists a sanitized active-time quota snapshot if `accountId` + `identityKey` still match. */
  saveActiveQuotaSnapshot(input: {
    provider: QuotaPoolProviderId;
    accountId: string;
    identityKey: string;
    snapshot: QuotaCachedSnapshot;
  }): Promise<void>;

  /**
   * Imports a newly obtained official CLI login from an isolated config directory
   * (e.g. Claude temporary `CLAUDE_CONFIG_DIR`) into the encrypted vault and activates it,
   * preserving any prior active account in the pool first.
   */
  importOfficialProfile?(input: {
    provider: QuotaPoolProviderId;
    sourceEnv: NodeJS.ProcessEnv;
    addOnly?: boolean;
    /** Auto-activate only when the CLI currently has no active/unmanaged account. Saved standby entries do not count. */
    activateIfUnconfigured?: boolean;
    expectedRevision?: number;
  }): Promise<{
    account: QuotaAccountSummary;
    previousAccountId: string | null;
    previousAccountLabel: string | null;
    revision: number;
    renewedInPlace?: boolean;
  }>;

  /** Read-only inspection of per-provider non-secret settings (e.g. `autoSwitchOnLimit`). */
  getProviderSettings?(provider: QuotaPoolProviderId): Promise<{ autoSwitchOnLimit: boolean }>;

  /** Updates persisted per-provider non-secret settings (e.g. `autoSwitchOnLimit`). */
  updateProviderSettings?(input: {
    provider: QuotaPoolProviderId;
    autoSwitchOnLimit: boolean;
    expectedRevision?: number;
  }): Promise<{
    provider: QuotaPoolProviderId;
    autoSwitchOnLimit: boolean;
    revision: number;
  }>;

  /** Read-only pre-flight check verifying whether an existing session can resume under the current active account. */
  checkSessionResumeCompatibility?(
    input: QuotaResumeCompatibilityInput,
  ): Promise<QuotaResumeCompatibilityResult>;
};

export type CreateQuotaAccountVaultFn = (
  options?: QuotaAccountVaultOptions,
) => QuotaAccountVaultPort;

const ERROR_HTTP_STATUS_MAP: Record<QuotaErrorCode, number> = {
  NODE_TARGET_MISMATCH: 409,
  PLAINTEXT_SECRET_RELAY_FORBIDDEN: 400,
  QUOTA_SEAL_KEY_UNAVAILABLE: 503,
  QUOTA_RELAY_FORBIDDEN: 403,
  QUOTA_REVISION_CONFLICT: 409,
  QUOTA_SWITCH_IN_PROGRESS: 409,
  QUOTA_ACCOUNT_NOT_FOUND: 404,
  QUOTA_ACCOUNT_DUPLICATE: 409,
  QUOTA_PROTOCOL_INCOMPATIBLE: 400,
  QUOTA_VAULT_PERMISSION_DENIED: 403,
  QUOTA_KEYRING_UNAVAILABLE: 503,
  QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE: 400,
  QUOTA_VAULT_UNAVAILABLE: 503,
  QUOTA_LOGIN_IN_PROGRESS: 409,
  QUOTA_LOGIN_NOT_FOUND: 404,
  QUOTA_LOGIN_UNAVAILABLE: 400,
  QUOTA_LOGIN_INVALID_PASTE: 400,
  QUOTA_STANDBY_REFRESH_UNSUPPORTED: 400,
  QUOTA_INVALID_REQUEST: 400,
  QUOTA_INTERNAL_ERROR: 500,
};

export function mapQuotaErrorCodeToHttpStatus(code: QuotaErrorCode): number {
  return ERROR_HTTP_STATUS_MAP[code] ?? 500;
}

export class QuotaControlError extends Error {
  readonly code: QuotaErrorCode;
  readonly status: number;
  readonly revision?: number;

  constructor(
    code: QuotaErrorCode,
    message: string,
    options?: { status?: number; revision?: number },
  ) {
    super(message);
    this.name = 'QuotaControlError';
    this.code = code;
    this.status = options?.status ?? mapQuotaErrorCodeToHttpStatus(code);
    this.revision = options?.revision;
  }
}

const VALID_QUOTA_ERROR_CODES = new Set<string>(Object.keys(ERROR_HTTP_STATUS_MAP));

const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-proj-[A-Za-z0-9_-]{8,}\b/g,
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|authorization|secret)\s*[:=]\s*["']?[^\s"',;}{]{6,}["']?/gi,
];

/** Redacts any accidental token/key substrings from error messages or diagnostics. */
export function redactQuotaSecrets(raw: string, extraSecrets?: readonly (string | null | undefined)[]): string {
  let sanitized = raw;
  if (extraSecrets) {
    for (const secret of extraSecrets) {
      if (typeof secret === 'string' && secret.trim().length >= 6) {
        sanitized = sanitized.split(secret.trim()).join('[REDACTED]');
      }
    }
  }
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match) => {
      if (/^bearer\s+/i.test(match)) return 'Bearer [REDACTED]';
      const eqIdx = match.search(/[:=]/);
      if (eqIdx > 0) return `${match.slice(0, eqIdx + 1)}[REDACTED]`;
      return '[REDACTED]';
    });
  }
  return sanitized;
}

/** Normalizes any vault or service error into a sanitized `QuotaControlError` with deterministic HTTP status. */
export function normalizeQuotaError(
  error: unknown,
  extraSecrets?: readonly (string | null | undefined)[],
): QuotaControlError {
  if (error instanceof QuotaControlError) {
    const cleanMsg = redactQuotaSecrets(error.message, extraSecrets);
    if (cleanMsg === error.message) return error;
    return new QuotaControlError(error.code, cleanMsg, {
      status: error.status,
      revision: error.revision,
    });
  }
  if (error && typeof error === 'object') {
    const candidate = error as {
      code?: unknown;
      message?: unknown;
      status?: unknown;
      statusCode?: unknown;
      revision?: unknown;
    };
    if (typeof candidate.code === 'string' && VALID_QUOTA_ERROR_CODES.has(candidate.code)) {
      const code = candidate.code as QuotaErrorCode;
      const rawMsg = typeof candidate.message === 'string' && candidate.message.trim()
        ? candidate.message.trim()
        : code;
      const status = typeof candidate.status === 'number'
        ? candidate.status
        : (typeof candidate.statusCode === 'number' ? candidate.statusCode : mapQuotaErrorCodeToHttpStatus(code));
      const revision = typeof candidate.revision === 'number' && Number.isInteger(candidate.revision)
        ? candidate.revision
        : undefined;
      return new QuotaControlError(code, redactQuotaSecrets(rawMsg, extraSecrets), { status, revision });
    }
  }
  const fallbackMsg = error instanceof Error && error.message.trim()
    ? redactQuotaSecrets(error.message.trim(), extraSecrets)
    : '额度操作失败';
  return new QuotaControlError('QUOTA_INTERNAL_ERROR', fallbackMsg, { status: 500 });
}
