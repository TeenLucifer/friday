import { createQuotaRouter, type QuotaRouterOptions } from '@/modules/quota/quota.routes.js';
import { createQuotaService, type QuotaServiceOptions } from '@/modules/quota/quota.service.js';

export {
  AGY_GATEWAY_ENABLED_LOGIN_MESSAGE,
  AGY_MULTI_PLAN_LOGIN_MESSAGE,
  createOfficialLoginManager,
  extractAllowlistedAuthUrl,
  extractDeviceUserCode,
  validateOfficialAuthUrl,
  type OfficialLoginOptions,
  type OfficialLoginProcessHandle,
  type OfficialLoginRunner,
  type OfficialLoginSpawnRequest,
} from '@/modules/quota/accounts/official-login.js';
export {
  collectAgyQuota,
  collectClaudeQuota,
  collectCodexQuota,
  collectGeminiQuota,
  collectOpenCodeQuota,
  collectPiQuota,
  computeLowestRemainingPercent,
  defaultExecCommand,
  defaultFetchJson,
  defaultIsCommandInstalled,
  defaultReadTextFile,
  formatBalanceDisplay,
  parseFiniteNumber,
  roundPercent,
  sha256Short,
  type ExecCommandResult,
  type HttpJsonRequestOptions,
  type HttpJsonResponse,
  type QuotaCollectorContext,
} from '@/modules/quota/quota.collectors.js';
export { createQuotaRouter, type QuotaRouterOptions } from '@/modules/quota/quota.routes.js';
export {
  buildQuotaSealPublicKeyResponse,
  buildQuotaSecretAad,
  clearQuotaSecretReplayCacheForTests,
  computeQuotaSealKeyProof,
  createQuotaSealKeyPair,
  getOrCreateProcessQuotaSealKeyPair,
  isQuotaAccountSecretPath,
  isQuotaApiPath,
  isQuotaSealedSecretEnvelope,
  sealQuotaSecretWithPublicKey,
  unsealQuotaSecretWithPrivateKey,
  verifyQuotaSealPublicKeyResponse,
  type QuotaNodeSealKeyPair,
  type QuotaSecretAadContext,
} from '@/modules/quota/quota.secret-envelope.js';
export {
  inspectProviderSessions,
  reopenProviderSessions,
  type QuotaActiveAccountMeta,
  type QuotaLastSwitchRecord,
  type QuotaSessionReopenExecutorInput,
  type QuotaSessionReopenExecutorResult,
  type QuotaSessionsManagerDependencies,
} from '@/modules/quota/quota.sessions.js';
export {
  createQuotaService,
  normalizeAggregatedQuotaItems,
  type QuotaService,
  type QuotaServiceOptions,
} from '@/modules/quota/quota.service.js';
export {
  isQuotaPoolProvider,
  isQuotaProviderId,
  QUOTA_POOL_PROVIDERS,
  QUOTA_PROVIDER_ORDER,
  QUOTA_PROXY_HOP_HEADER,
  QUOTA_TARGET_NODE_HEADER,
  resolveProviderQuotaEnabled,
  type ProviderQuotaSnapshot,
  type QuotaAccountKind,
  type QuotaAccountMutationResponse,
  type QuotaAccountPoolState,
  type QuotaAccountProtocol,
  type QuotaAccountStorageKind,
  type QuotaAccountSummary,
  type QuotaActivateAccountRequest,
  type QuotaActivateAccountResponse,
  type QuotaBalance,
  type QuotaCachedSnapshot,
  type QuotaCaptureAccountRequest,
  type QuotaControlErrorCode,
  type QuotaCreateApiAccountRequest,
  type QuotaCurrentUnmanagedLogin,
  type QuotaDeleteAccountResponse,
  type QuotaErrorCode,
  type QuotaErrorResponse,
  type QuotaGroup,
  type QuotaIsolationMode,
  type QuotaOfficialLoginCancelResponse,
  type QuotaOfficialLoginFlowSnapshot,
  type QuotaOfficialLoginMode,
  type QuotaOfficialLoginPasteRequest,
  type QuotaOfficialLoginStartRequest,
  type QuotaOfficialLoginState,
  type QuotaPoolProviderId,
  type QuotaProviderId,
  type QuotaProviderSessionItemStatus,
  type QuotaProviderSessionSummary,
  type QuotaRefreshAccountRequest,
  type QuotaRefreshAccountResponse,
  type QuotaReopenSessionsRequest,
  type QuotaResponse,
  type QuotaScope,
  type QuotaSealedSecretEnvelope,
  type QuotaSealPublicKeyResponse,
  type QuotaSessionReopenItemResult,
  type QuotaSessionReopenOutcome,
  type QuotaSessionReopenResponse,
  type QuotaSessionReopenSkipReason,
  type QuotaSettingsUpdateRequest,
  type QuotaSettingsUpdateResponse,
  type QuotaSkippedSessionItem,
  type QuotaSkippedSessionReason,
  type QuotaStatus,
  type QuotaUpdateAccountRequest,
  type QuotaWindow,
  type QuotaWireProtocol,
} from '@/modules/quota/quota.types.js';
export {
  mapQuotaErrorCodeToHttpStatus,
  normalizeQuotaError,
  QuotaControlError,
  redactQuotaSecrets,
  sanitizeLaunchEnvPatch,
  type CreateQuotaAccountVaultFn,
  type QuotaAccountVaultOptions,
  type QuotaAccountVaultPort,
  type QuotaActiveCollectorTarget,
  type QuotaLaunchEnvPatch,
  type QuotaProviderPoolSnapshot,
  type QuotaResumeCompatibilityInput,
  type QuotaResumeCompatibilityResult,
} from '@/modules/quota/quota.vault-port.js';

export type CreateQuotaModuleOptions = QuotaServiceOptions & {
  routerOptions?: QuotaRouterOptions;
};

/** Composition root factory used by `server/index.ts` to mount `/api/quota`. */
export function createQuotaModule(options: CreateQuotaModuleOptions = {}) {
  const { routerOptions, ...serviceOptions } = options;
  const service = createQuotaService(serviceOptions);
  const router = createQuotaRouter(service, routerOptions);
  return {
    service,
    router,
  };
}
