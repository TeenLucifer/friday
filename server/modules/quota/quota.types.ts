export type QuotaProviderId = 'agy' | 'codex' | 'claude' | 'opencode' | 'pi' | 'gemini';

export type QuotaStatus = 'ok' | 'unconfigured' | 'auth_expired' | 'unsupported' | 'error';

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

export type ProviderQuotaSnapshot = {
  provider: QuotaProviderId;
  displayName: string;
  nodeId: string;
  nodeName: string;
  platform: string;
  installed: boolean;
  status: QuotaStatus;
  source: string;
  planLabel?: string;
  endpoint?: string;
  accountFingerprint?: string;
  groups: QuotaGroup[];
  balances: QuotaBalance[];
  lowestRemainingPercent: number | null;
  fetchedAt: string;
  stale?: boolean;
  errorMessage?: string;
};

export type QuotaResponse = {
  items: ProviderQuotaSnapshot[];
  lowestRemainingPercent: number | null;
  queriedAt: string;
  cached: boolean;
};

export type QuotaScope = 'local' | 'all';
