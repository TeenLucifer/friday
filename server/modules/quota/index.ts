import { createQuotaRouter } from '@/modules/quota/quota.routes.js';
import { createQuotaService, type QuotaServiceOptions } from '@/modules/quota/quota.service.js';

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
export { createQuotaRouter } from '@/modules/quota/quota.routes.js';
export {
  createQuotaService,
  normalizeAggregatedQuotaItems,
  type QuotaService,
  type QuotaServiceOptions,
} from '@/modules/quota/quota.service.js';
export type {
  ProviderQuotaSnapshot,
  QuotaBalance,
  QuotaGroup,
  QuotaProviderId,
  QuotaResponse,
  QuotaScope,
  QuotaStatus,
  QuotaWindow,
} from '@/modules/quota/quota.types.js';

/** Composition root factory used by `server/index.ts` to mount `/api/quota`. */
export function createQuotaModule(options: QuotaServiceOptions = {}) {
  const service = createQuotaService(options);
  const router = createQuotaRouter(service);
  return {
    service,
    router,
  };
}
