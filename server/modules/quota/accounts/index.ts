import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isQuotaPoolProvider,
  type QuotaAccountStorageKind,
  type QuotaAccountSummary,
  type QuotaCachedSnapshot,
  type QuotaIsolationMode,
  type QuotaPoolProviderId,
} from '@shared/quota-contract.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import {
  QuotaControlError,
  type QuotaAccountVaultOptions,
  type QuotaAccountVaultPort,
  type QuotaLaunchEnvPatch,
} from '@/modules/quota/quota.vault-port.js';
import { linuxAgy, systemRing, type RingFactory } from '@/modules/quota/accounts/keyring.js';
import {
  createIsolatedAuthTempDir,
  isAgyLinuxIsolationAvailable,
  startAgyLoginBox,
} from '@/modules/quota/accounts/agy-login-linux.js';
import {
  cleanupManagedAccountDir,
  isDirectoryIsolatedProvider,
  materializeManagedAccountDir,
  readManagedDirProfile,
  readProviderQuotaSettings,
  resolveManagedAccountDirPath,
  writeProviderQuotaSettings,
} from '@/modules/quota/accounts/managed-dirs.js';
import { openNative } from '@/modules/quota/accounts/native.js';
import { openLedger } from '@/modules/quota/accounts/ledger.js';
import { hasLedger, withVaultLock } from '@/modules/quota/accounts/private-files.js';
import type { NativeProfile } from '@/modules/quota/accounts/profiles.js';
import {
  cleanSnapshot,
  createProfile,
  defaultAccountLabel,
  describe,
  fingerprint,
  material,
  redactMaterial,
  resolveDisplayAccountLabel,
} from '@/modules/quota/accounts/metadata.js';
import { checkResume } from '@/modules/quota/accounts/resume.js';

type RecordEntry = {
  id: string;
  label: string;
  profile: NativeProfile;
  storageKind?: QuotaAccountStorageKind;
  createdAt: string;
  updatedAt: string;
  lastActivatedAt?: string;
  cachedQuota?: QuotaCachedSnapshot;
};

type Ledger = {
  /** Schema v2 uses directory isolation under `<dataDir>/accounts/{claude,codex}/<id>` for Claude & Codex. */
  schemaVersion?: number;
  /** Authoritative active account ID for directory-isolated providers (`claude` / `codex`). */
  activeAccountId?: string | null;
  selectionRevision?: number;
  revision: number;
  accounts: RecordEntry[];
  recent: Array<{ key: string; accountId: string; revision: number }>;
  dismissed?: string[];
  lastObservedLiveKey?: string | null;
};

export const REMOVE: Record<QuotaPoolProviderId, readonly string[]> = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID', 'CODEX_ACCESS_TOKEN'],
  claude: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_BASE_URL', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_GENAI_USE_VERTEXAI'],
};

function protect(error: unknown): never {
  if (error instanceof QuotaControlError) throw error;
  switch (error instanceof Error ? error.message : '') {
    case 'VAULT_BUSY': throw new QuotaControlError('QUOTA_SWITCH_IN_PROGRESS', '账号正在变更，请稍后重试。');
    case 'ACCOUNT_CHANGED': throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '本机登录已变化，请刷新后重试。');
    case 'UNSAFE_PATH':
    case 'ACCESS_DENIED': throw new QuotaControlError('QUOTA_VAULT_PERMISSION_DENIED', '账号存储路径或权限不安全。');
    case 'CUSTOM_CODEX_PROVIDER':
      throw new QuotaControlError('QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE',
        'Codex 正使用自定义 model_provider，原会话依赖该提供方，无法无损收录。已保留原配置，请先在 CLI 中确认切回内置 openai。');
    case 'UNKNOWN_IDENTITY':
    case 'EXTERNAL_CONFIG':
    case 'UNSUPPORTED_STORE': throw new QuotaControlError('QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE', '无法确认本机账号或认证来源，请先在 CLI 中检查登录。');
    case 'ROLLBACK_FAILED': throw new QuotaControlError('QUOTA_VAULT_UNAVAILABLE', '本机配置发生并发更改，无法完整回滚，请先核对 CLI 登录。');
    case 'STORE_UNAVAILABLE': throw new QuotaControlError('QUOTA_KEYRING_UNAVAILABLE', '无法访问本机系统密钥环，请解锁后重试。');
    default: throw new QuotaControlError('QUOTA_VAULT_UNAVAILABLE', '无法安全读取或写入本机账号，请检查配置和权限。');
  }
}

function checkedRing(factory: RingFactory): RingFactory {
  function run<T>(fn: () => T) {
    try { return fn(); } catch (error) {
      if (error instanceof Error && error.message === 'ACCOUNT_CHANGED') throw error;
      throw new Error('STORE_UNAVAILABLE');
    }
  }
  return (service, account) => {
    const slot = run(() => factory(service, account));
    return { read: () => run(() => slot.read()), replace: (before, after) => run(() => slot.replace(before, after)) };
  };
}

function label(raw: string, profile: NativeProfile) {
  const value = raw.trim();
  if (!value || value.length > 80 || /\p{C}/u.test(value) || redactMaterial(profile, value) !== value) {
    throw new QuotaControlError('QUOTA_INVALID_REQUEST', '请输入不含密钥的账号名称。');
  }
  return value;
}

function resolveStorageKindForEntry(
  provider: QuotaPoolProviderId,
  entry: RecordEntry,
): QuotaAccountStorageKind {
  if (!isDirectoryIsolatedProvider(provider)) return 'native_slot';
  if (entry.storageKind === 'system_default' || entry.storageKind === 'managed_dir') {
    return entry.storageKind;
  }
  return 'managed_dir';
}

function managedEnvKeyForProvider(provider: 'claude' | 'codex'): 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME' {
  return provider === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR';
}

/** Local quota-control port. The second parameter lets isolated tests substitute a private keyring. */
export function createQuotaAccountVault(
  options: QuotaAccountVaultOptions = {},
  keyring: RingFactory = systemRing,
): QuotaAccountVaultPort {
  const home = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const dataDir = path.resolve(options.dataDir ?? resolveFridayDataDir({ homeDir: home, env }));
  const root = path.join(dataDir, 'quota-accounts');
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const ring = checkedRing(keyring);

  function session(provider: QuotaPoolProviderId, sessionOpts?: { strictHost?: boolean }) {
    const directoryIsolated = isDirectoryIsolatedProvider(provider);
    const isolationMode: QuotaIsolationMode = directoryIsolated ? 'directory' : 'native_slot';
    const providerSettings = readProviderQuotaSettings(root, provider);
    const vault = openLedger<Ledger>(root, provider, ring, { revision: 0, accounts: [], recent: [] });
    const { data } = vault;
    const identity = (profile: NativeProfile) => fingerprint(provider, profile);

    const selectedById = directoryIsolated && data.activeAccountId
      ? data.accounts.find((x) => x.id === data.activeAccountId)
      : undefined;
    const activeIsManagedDir = Boolean(
      directoryIsolated
      && selectedById
      && resolveStorageKindForEntry(provider, selectedById) === 'managed_dir',
    );

    // Open host native CLI state. For directory-isolated providers where a managed_dir account is
    // actively selected (and the caller didn't ask for strict host capture), do not let unrelated
    // host `~/.claude` / `~/.codex` issues break managed-dir operations.
    let native: ReturnType<typeof openNative> | null = null;
    let hostNativeError: unknown = null;
    if (!directoryIsolated || sessionOpts?.strictHost || !activeIsManagedDir) {
      native = openNative(provider, home, env, ring, options.platform);
    } else {
      try {
        native = openNative(provider, home, env, ring, options.platform);
      } catch (err) {
        hostNativeError = err;
        native = null;
      }
    }

    const systemLive = native?.profile ?? null;
    const systemKey = systemLive ? identity(systemLive) : null;

    // In-memory legacy v1 -> v2 storageKind view (persisted on migration/write).
    const needsLegacyMigration = Boolean(
      directoryIsolated && data.accounts.length > 0 && data.schemaVersion !== 2,
    );
    const effectiveStorageKind = (item: RecordEntry): QuotaAccountStorageKind => {
      if (!directoryIsolated) return 'native_slot';
      if (item.storageKind === 'system_default' || item.storageKind === 'managed_dir') {
        return item.storageKind;
      }
      if (needsLegacyMigration && systemKey && identity(item.profile) === systemKey) {
        return 'system_default';
      }
      return 'managed_dir';
    };

    const readLiveManagedProfile = (item: RecordEntry): { dir: string; profile: NativeProfile; rotated: boolean } | null => {
      if (!isDirectoryIsolatedProvider(provider)) return null;
      const dir = resolveManagedAccountDirPath(dataDir, provider, item.id);
      try {
        const read = readManagedDirProfile({ dataDir, provider, accountId: item.id });
        if (read.exists && read.profile && identity(read.profile) === identity(item.profile)) {
          const rotated = JSON.stringify(read.profile) !== JSON.stringify(item.profile);
          return { dir: read.dir, profile: read.profile, rotated };
        }
      } catch {
        // Fall back to encrypted ledger backup if dir is absent or unreadable.
      }
      return { dir, profile: item.profile, rotated: false };
    };

    const ensureMaterialized = (item: RecordEntry, profileOverride?: NativeProfile): string => {
      if (!isDirectoryIsolatedProvider(provider)) {
        throw new Error('INVALID_INPUT');
      }
      return materializeManagedAccountDir({
        dataDir,
        provider,
        accountId: item.id,
        profile: profileOverride ?? item.profile,
        homeDir: home,
        env,
        platform: options.platform,
      });
    };

    function isDismissedLive(liveKey: string | null): boolean {
      return Boolean(
        liveKey
        && data.lastObservedLiveKey === liveKey
        && Array.isArray(data.dismissed)
        && data.dismissed.includes(liveKey),
      );
    }

    function clearDismissal(): boolean {
      const had = (Array.isArray(data.dismissed) && data.dismissed.length > 0) || Boolean(data.lastObservedLiveKey);
      if (had) {
        data.dismissed = [];
        data.lastObservedLiveKey = null;
      }
      return had;
    }

    // Resolve active entry & live profile.
    let active: RecordEntry | undefined;
    let live: NativeProfile | null = systemLive;
    let key: string | null = systemKey;
    let activeManagedDir: string | null = null;
    let activeManagedRotated = false;

    if (!directoryIsolated) {
      active = data.accounts.find((x) => identity(x.profile) === systemKey);
      live = systemLive;
      key = systemKey;
    } else if (selectedById) {
      const kind = effectiveStorageKind(selectedById);
      if (kind === 'managed_dir') {
        const managed = readLiveManagedProfile(selectedById)!;
        active = selectedById;
        live = managed.profile;
        key = identity(managed.profile);
        activeManagedDir = managed.dir;
        activeManagedRotated = managed.rotated;
      } else {
        // Selected account is `system_default`: follow host default directory when it still matches.
        if (systemLive && systemKey === identity(selectedById.profile)) {
          active = selectedById;
          live = systemLive;
          key = systemKey;
        } else {
          // Host login changed externally while `system_default` was selected.
          const matchedHost = systemKey
            ? data.accounts.find((x) => identity(x.profile) === systemKey)
            : undefined;
          if (matchedHost && !isDismissedLive(systemKey)) {
            active = matchedHost;
            live = systemLive;
            key = systemKey;
          } else {
            active = undefined;
            live = systemLive;
            key = systemKey;
          }
        }
      }
    } else {
      // No explicit `activeAccountId` recorded yet (fresh install, legacy ledger, or deleted active).
      const matchedHost = systemKey
        ? data.accounts.find((x) => identity(x.profile) === systemKey)
        : undefined;
      if (matchedHost && !isDismissedLive(systemKey)) {
        active = matchedHost;
        live = systemLive;
        key = systemKey;
      } else {
        active = undefined;
        live = systemLive;
        key = systemKey;
      }
    }

    function displayLabel(item: RecordEntry, meta = describe(provider, item.profile)): string {
      const fullEmail = meta.accountEmailMasked;
      if (!fullEmail) return item.label;
      const hasDuplicateEmail = data.accounts.some(
        (other) => other !== item && describe(provider, other.profile).accountEmailMasked === fullEmail,
      );
      return resolveDisplayAccountLabel(item.label, fullEmail, hasDuplicateEmail);
    }

    function pickAutoLabel(profile: NativeProfile): string {
      const base = defaultAccountLabel(provider, profile);
      const used = new Set(data.accounts.map((x) => displayLabel(x)));
      if (!used.has(base)) return base;
      const suffix = ` (${identity(profile).slice(-4)})`;
      const prefix = base.slice(0, Math.max(1, 80 - suffix.length)).trimEnd();
      return `${prefix}${suffix}`;
    }

    function launchPatch(): QuotaLaunchEnvPatch & { model: string | null } {
      const profile = live;
      const identityKey = profile ? identity(profile) : null;
      const item = active;
      const model = profile?.model ?? profile?.settings.model;
      const set: Record<string, string> = {};
      if (item && directoryIsolated && effectiveStorageKind(item) === 'managed_dir') {
        const managedDir = activeManagedDir ?? resolveManagedAccountDirPath(dataDir, provider, item.id);
        if (!fs.existsSync(managedDir)) {
          ensureMaterialized(item, profile ?? item.profile);
        }
        set[managedEnvKeyForProvider(provider)] = managedDir;
      }
      return {
        model:
          item
          && typeof model === 'string'
          && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,149}$/.test(model)
          && redactMaterial(profile!, model) === model
            ? model
            : null,
        kind: profile?.kind ?? null,
        accountId: item?.id ?? null,
        identityKey,
        revision: data.revision,
        set,
        unset: item ? [...REMOVE[provider]] : [],
      };
    }

    function check(expected?: number) {
      if (expected !== undefined && expected !== data.revision) {
        throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号列表已变化，请刷新。', { revision: data.revision });
      }
    }

    function find(id: string) {
      const entry = data.accounts.find((x) => x.id === id);
      if (!entry) throw new QuotaControlError('QUOTA_ACCOUNT_NOT_FOUND', '账号已不存在。');
      return entry;
    }

    function summary(item: RecordEntry, isActive = item === active): QuotaAccountSummary {
      const { id, createdAt, updatedAt, lastActivatedAt, cachedQuota } = item;
      const meta = describe(provider, item.profile);
      return {
        provider,
        id,
        label: displayLabel(item, meta),
        createdAt,
        updatedAt,
        lastActivatedAt,
        ...meta,
        storageKind: effectiveStorageKind(item),
        isActive,
        hasSecret: true,
        cachedQuota: cachedQuota ? structuredClone(cachedQuota) : null,
      };
    }

    function poolSnapshot(activeEntry: RecordEntry | undefined = active, activeProfileOverride?: NativeProfile | null) {
      const resolvedActiveProfile = activeProfileOverride !== undefined
        ? activeProfileOverride
        : (activeEntry === active ? live : (activeEntry?.profile ?? null));
      const resolvedActiveKey = resolvedActiveProfile ? identity(resolvedActiveProfile) : null;
      const hostMatchedAccount = systemKey
        ? data.accounts.some((x) => identity(x.profile) === systemKey)
        : false;
      const unmanagedProfile = directoryIsolated
        ? (systemLive && !hostMatchedAccount ? systemLive : null)
        : (live && !activeEntry ? live : null);
      return {
        isolationMode,
        autoSwitchOnLimit: providerSettings.autoSwitchOnLimit,
        revision: data.revision,
        ...(data.selectionRevision !== undefined ? { selectionRevision: data.selectionRevision } : {}),
        activeAccountId: activeEntry?.id ?? null,
        activeIdentityKey: resolvedActiveKey,
        activeKind: resolvedActiveProfile?.kind ?? null,
        currentUnmanaged: unmanagedProfile
          ? {
              ...describe(provider, unmanagedProfile),
              canCapture: true,
              suggestedLabel: defaultAccountLabel(provider, unmanagedProfile),
            }
          : null,
        accounts: data.accounts.map((item) => summary(item, item === activeEntry)),
      };
    }

    function collectorTargetForProfile(
      profile: NativeProfile | null,
      entry: RecordEntry | undefined,
      includeUnsetEnv: boolean,
      managedDirOverride?: string | null,
    ) {
      const profileKey = profile ? identity(profile) : null;
      const base = { provider, accountId: entry?.id ?? null, identityKey: profileKey, revision: data.revision };
      if (!profile) return { ...base, mode: 'unconfigured' as const };
      const meta = describe(provider, profile);
      const { protocol, wireProtocol, workspaceName } = meta;
      const targetEnv: Record<string, string> | undefined =
        managedDirOverride && isDirectoryIsolatedProvider(provider)
          ? { [managedEnvKeyForProvider(provider)]: managedDirOverride }
          : undefined;
      return {
        ...base,
        mode: profile.kind,
        label: entry ? displayLabel(entry, meta) : undefined,
        ...material(profile),
        protocol,
        wireProtocol,
        workspaceName,
        baseUrl: profile.baseUrl,
        model: profile.model,
        ...(targetEnv ? { env: targetEnv } : {}),
        unsetEnv: includeUnsetEnv ? [...REMOVE[provider]] : [],
      };
    }

    function collectorTarget(activeEntry: RecordEntry | undefined = active) {
      if (activeEntry && directoryIsolated && effectiveStorageKind(activeEntry) === 'managed_dir') {
        const managed = readLiveManagedProfile(activeEntry)!;
        return collectorTargetForProfile(managed.profile, activeEntry, true, managed.dir);
      }
      const effectiveProfile = activeEntry === active ? live : (activeEntry?.profile ?? live);
      return collectorTargetForProfile(effectiveProfile, activeEntry, Boolean(activeEntry));
    }

    function unique(profile: NativeProfile, except?: RecordEntry) {
      if (data.accounts.some((x) => x !== except && identity(x.profile) === identity(profile))) {
        throw new QuotaControlError('QUOTA_ACCOUNT_DUPLICATE', '此账号已在本机列表中。');
      }
    }

    function add(profile: NativeProfile, name?: string, storageKind?: QuotaAccountStorageKind) {
      unique(profile);
      const title = name?.trim() || pickAutoLabel(profile);
      const entry: RecordEntry = {
        id: randomUUID(),
        label: label(title, profile),
        profile,
        storageKind: storageKind ?? (directoryIsolated ? 'managed_dir' : 'native_slot'),
        createdAt: now(),
        updatedAt: now(),
      };
      data.accounts.push(entry);
      return entry;
    }

    function migrateLegacyEntriesIfNeeded(): boolean {
      if (!needsLegacyMigration) return false;
      let matchedDefaultId: string | null = null;
      for (const item of data.accounts) {
        if (!item.storageKind) {
          if (systemKey && identity(item.profile) === systemKey && matchedDefaultId === null) {
            item.storageKind = 'system_default';
            matchedDefaultId = item.id;
          } else {
            item.storageKind = 'managed_dir';
            ensureMaterialized(item);
          }
        } else if (item.storageKind === 'managed_dir') {
          const dir = resolveManagedAccountDirPath(dataDir, provider as 'claude' | 'codex', item.id);
          if (!fs.existsSync(dir)) {
            ensureMaterialized(item);
          }
        }
      }
      if (data.activeAccountId === undefined) {
        data.activeAccountId = matchedDefaultId;
      }
      data.schemaVersion = 2;
      return true;
    }

    function stashUnmanagedHostAsSystemDefault(): RecordEntry | undefined {
      if (!systemLive || !systemKey || isDismissedLive(systemKey)) return undefined;
      const existing = data.accounts.find((x) => identity(x.profile) === systemKey);
      if (existing) {
        existing.profile = systemLive;
        existing.updatedAt = now();
        return existing;
      }
      // If another account previously claimed system_default, preserve it in its own managed dir.
      for (const other of data.accounts) {
        if (effectiveStorageKind(other) === 'system_default') {
          other.storageKind = 'managed_dir';
          ensureMaterialized(other);
        }
      }
      return add(systemLive, undefined, 'system_default');
    }

    function save(target?: RecordEntry, standbyOnly = false) {
      if (directoryIsolated) {
        migrateLegacyEntriesIfNeeded();
        data.schemaVersion = 2;
        let previous = active;
        if (target && target !== active) {
          if (active && effectiveStorageKind(active) === 'managed_dir') {
            const latestPrev = readLiveManagedProfile(active);
            if (latestPrev) {
              active.profile = latestPrev.profile;
              active.updatedAt = now();
            }
          } else if (active && effectiveStorageKind(active) === 'system_default' && systemLive && systemKey === identity(active.profile)) {
            active.profile = systemLive;
            active.updatedAt = now();
          } else if (!active && systemLive && identity(target.profile) !== systemKey) {
            previous = stashUnmanagedHostAsSystemDefault();
          }
        }
        if (target) {
          if (effectiveStorageKind(target) === 'system_default') {
            if (hostNativeError) throw hostNativeError;
            if (!systemLive || systemKey !== identity(target.profile)) {
              // Host `~/.claude`/`~/.codex` changed or logged out underneath system_default:
              // materialize into an isolated managed dir instead of overwriting the host!
              target.storageKind = 'managed_dir';
              ensureMaterialized(target);
            }
          } else {
            const latestTarget = readLiveManagedProfile(target);
            if (latestTarget?.rotated) {
              target.profile = latestTarget.profile;
              target.updatedAt = now();
            }
            target.storageKind = 'managed_dir';
            ensureMaterialized(target, target.profile);
          }
          data.activeAccountId = target.id;
          target.lastActivatedAt = now();
          clearDismissal();
        }
        if (standbyOnly) data.selectionRevision ??= data.revision;
        else delete data.selectionRevision;
        data.revision++;
        const commit = vault.prepare();
        commit();
        return previous;
      }

      // Native-slot path (AGY): preserve v3.5.25 atomic swap + rollback semantics.
      let previous = active;
      if (target && live && target !== active && identity(target.profile) !== key) {
        if (!isDismissedLive(key)) {
          previous ??= add(live, undefined, 'native_slot');
          previous.profile = live;
          previous.updatedAt = now();
        }
      }
      if (target) {
        target.lastActivatedAt = now();
        clearDismissal();
      }
      if (standbyOnly) data.selectionRevision ??= data.revision;
      else delete data.selectionRevision;
      data.revision++;
      const commit = vault.prepare();
      if (target) native!.activate(target.profile, commit);
      else { native!.assertFresh(); commit(); }
      return previous;
    }

    return {
      directoryIsolated,
      isolationMode,
      providerSettings,
      data,
      native,
      hostNativeError,
      systemLive,
      systemKey,
      active,
      key,
      live,
      activeManagedDir,
      activeManagedRotated,
      effectiveStorageKind,
      readLiveManagedProfile,
      ensureMaterialized,
      migrateLegacyEntriesIfNeeded,
      stashUnmanagedHostAsSystemDefault,
      find,
      displayLabel,
      summary,
      poolSnapshot,
      collectorTarget,
      collectorTargetForProfile,
      isDismissedLive,
      clearDismissal,
      unique,
      add,
      save,
      check,
      launchPatch,
      prepare: vault.prepare,
    };
  }

  function run<T>(
    provider: QuotaPoolProviderId,
    op: (state: ReturnType<typeof session>) => T,
    sessionOpts?: { strictHost?: boolean },
  ) {
    if (!isQuotaPoolProvider(provider)) throw new QuotaControlError('QUOTA_INVALID_REQUEST', '引擎不支持账号管理。');
    try {
      return withVaultLock(root, () => op(session(provider, sessionOpts)));
    } catch (error) {
      return protect(error);
    }
  }

  /**
   * AGY self-healing helper: if `assertFresh()` failed ONLY because `agy` CLI rotated its own
   * OAuth access token in-place for the EXACT SAME account identity, re-reads native state,
   * syncs `activeEntry.profile`, and commits without emitting a spurious 409 or discarding quota.
   */
  function tryHealSameIdentityAgyCommit(
    s: ReturnType<typeof session>,
    expectedIdentityKey: string,
    activeEntry: RecordEntry,
  ): boolean {
    if (s.directoryIsolated) return false;
    try {
      const freshNative = openNative('agy', home, env, ring, options.platform);
      if (!freshNative.profile || fingerprint('agy', freshNative.profile) !== expectedIdentityKey) {
        return false;
      }
      activeEntry.profile = freshNative.profile;
      activeEntry.updatedAt = now();
      const retryCommit = s.prepare();
      freshNative.assertFresh();
      retryCommit();
      return true;
    } catch {
      return false;
    }
  }

  return {
    async getProviderPoolState(provider) {
      return run(provider, (s) => s.poolSnapshot());
    },

    async getProviderSettings(provider) {
      if (!isQuotaPoolProvider(provider)) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '引擎不支持账号管理。');
      }
      return readProviderQuotaSettings(root, provider);
    },

    async updateProviderSettings(input) {
      if (!isQuotaPoolProvider(input.provider)) {
        throw new QuotaControlError('QUOTA_INVALID_REQUEST', '引擎不支持账号管理。');
      }
      try {
        return withVaultLock(root, () => {
          let revision = 0;
          if (hasLedger(root, input.provider)) {
            const vault = openLedger<Ledger>(root, input.provider, ring, { revision: 0, accounts: [], recent: [] });
            if (input.expectedRevision !== undefined && vault.data.revision !== input.expectedRevision) {
              throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号列表已变化，请刷新。', {
                revision: vault.data.revision,
              });
            }
            revision = vault.data.revision;
          } else if (input.expectedRevision !== undefined && input.expectedRevision !== 0) {
            throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号列表已变化，请刷新。', { revision: 0 });
          }
          const persisted = writeProviderQuotaSettings(root, input.provider, input.autoSwitchOnLimit);
          return {
            provider: input.provider,
            autoSwitchOnLimit: persisted.autoSwitchOnLimit,
            revision,
          };
        });
      } catch (error) {
        return protect(error);
      }
    },

    async resolveActiveCollectorTarget(provider) {
      return run(provider, (s) => s.collectorTarget());
    },

    async withIsolatedAgyUsage(input, collect) {
      const targetPlatform = options.platform ?? process.platform;
      if (!isAgyLinuxIsolationAvailable(targetPlatform)) {
        throw new QuotaControlError('QUOTA_STANDBY_REFRESH_UNSUPPORTED', 'AGY 官方备用号需切到该号后才能查最新额度');
      }
      const profile = run('agy', (s) => {
        s.check(input.expectedRevision);
        const entry = s.find(input.accountId);
        if (entry === s.active || entry.profile.kind !== 'official') {
          throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号已变化，请刷新。');
        }
        return entry.profile;
      });
      const base: NodeJS.ProcessEnv = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      for (const [k, v] of Object.entries(env)) {
        if (/^(PATH|LANG|LC_ALL|HOME|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(k) && v) base[k] = v;
      }
      const dir = createIsolatedAuthTempDir({
        dataDir,
        prefix: 'agy-usage-',
        requireShortDbusSocket: true,
      });
      let box: Awaited<ReturnType<typeof startAgyLoginBox>> | undefined;
      try {
        box = await startAgyLoginBox(dir, base);
        const source = box.env;
        if (source.DBUS_SESSION_BUS_ADDRESS === env.DBUS_SESSION_BUS_ADDRESS || source.HOME !== dir) {
          throw new QuotaControlError('QUOTA_STANDBY_REFRESH_UNSUPPORTED', '无法独立查询此账号。');
        }
        fs.mkdirSync(path.join(dir, '.gemini', 'config'), { mode: 0o700, recursive: true });
        const open = () => openNative('agy', dir, source, (_, name) => linuxAgy(name, source), 'linux');
        const isolated = open();
        if (isolated.profile) throw new Error('EXTERNAL_CONFIG');
        isolated.activate(profile, () => {});
        const result = await collect(source);
        const refreshed = open().profile;
        if (!refreshed || refreshed.kind !== 'official' || fingerprint('agy', refreshed) !== fingerprint('agy', profile)) {
          throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号已变化，请刷新。');
        }
        run('agy', (s) => {
          s.check(input.expectedRevision);
          const entry = s.find(input.accountId);
          if (s.active === entry || JSON.stringify(entry.profile) !== JSON.stringify(profile)) {
            throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '账号已变化，请刷新。');
          }
          if (JSON.stringify(refreshed.auth) !== JSON.stringify(profile.auth)) {
            entry.profile = { ...entry.profile, auth: refreshed.auth, agyStorage: refreshed.agyStorage };
            entry.updatedAt = now();
            s.prepare()();
          }
        });
        return result;
      } finally {
        box?.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },

    async resolveAccountCollectorTarget(input) {
      return run(input.provider, (s) => {
        s.check(input.expectedRevision);
        const entry = s.find(input.accountId);
        const isActive = s.active === entry;
        if (s.directoryIsolated) {
          const kind = s.effectiveStorageKind(entry);
          if (kind === 'managed_dir') {
            const managed = s.readLiveManagedProfile(entry)!;
            return {
              target: s.collectorTargetForProfile(managed.profile, entry, true, managed.dir),
              isActive,
              account: s.summary(entry, isActive),
              revision: s.data.revision,
            };
          }
          const profile = s.systemLive && s.systemKey === fingerprint(input.provider, entry.profile)
            ? s.systemLive
            : entry.profile;
          return {
            target: s.collectorTargetForProfile(profile, entry, true),
            isActive,
            account: s.summary(entry, isActive),
            revision: s.data.revision,
          };
        }
        const profile = isActive && s.live ? s.live : entry.profile;
        return {
          target: s.collectorTargetForProfile(profile, entry, true),
          isActive,
          account: s.summary(entry, isActive),
          revision: s.data.revision,
        };
      });
    },

    async saveAccountQuotaSnapshot(input) {
      return run(input.provider, (s) => {
        const entry = s.find(input.accountId);
        const isActive = s.active === entry;
        if (fingerprint(input.provider, entry.profile) !== input.identityKey) {
          return { account: s.summary(entry, isActive), pool: s.poolSnapshot(), saved: false };
        }
        const next = cleanSnapshot(entry.profile, input.snapshot);
        if (entry.cachedQuota && entry.cachedQuota.capturedAt > next.capturedAt) {
          return { account: s.summary(entry, isActive), pool: s.poolSnapshot(), saved: false };
        }
        entry.cachedQuota = next;
        const commit = s.prepare();
        if (isActive && !s.directoryIsolated && s.native) {
          try {
            s.native.assertFresh();
            commit();
          } catch (error) {
            if (
              error instanceof Error
              && error.message === 'ACCOUNT_CHANGED'
              && tryHealSameIdentityAgyCommit(s, input.identityKey, entry)
            ) {
              return { account: s.summary(entry, isActive), pool: s.poolSnapshot(), saved: true };
            }
            throw error;
          }
        } else {
          commit();
        }
        return { account: s.summary(entry, isActive), pool: s.poolSnapshot(), saved: true };
      });
    },

    async prepareQuotaCollection(provider) {
      return run(provider, (s) => {
        const prevActiveEntry = s.active;
        const prevActiveProfile = prevActiveEntry?.profile;
        const prevActiveUpdatedAt = prevActiveEntry?.updatedAt;
        const prevAccountsLen = s.data.accounts.length;
        const prevRevision = s.data.revision;
        const prevActiveAccountId = s.data.activeAccountId;
        const prevSchemaVersion = s.data.schemaVersion;
        const prevDismissed = Array.isArray(s.data.dismissed) ? [...s.data.dismissed] : s.data.dismissed;
        const prevLastObservedLiveKey = s.data.lastObservedLiveKey;
        let activeEntry = s.active;
        let dirty = false;
        let autoRecorded = false;
        let syncedStorage = false;
        const demotedDefaults: Array<{ entry: RecordEntry; prevKind: QuotaAccountStorageKind | undefined }> = [];

        if (s.directoryIsolated && s.migrateLegacyEntriesIfNeeded()) {
          dirty = true;
        }

        const hasDismissed = Array.isArray(s.data.dismissed) && s.data.dismissed.length > 0;
        if (hasDismissed && s.systemKey !== (s.data.lastObservedLiveKey ?? null)) {
          s.clearDismissal();
          dirty = true;
        }

        if (s.directoryIsolated) {
          if (activeEntry && s.activeManagedRotated && s.live) {
            // CLI refreshed tokens inside its isolated managed directory: sync ledger copy silently.
            activeEntry.profile = s.live;
            activeEntry.updatedAt = now();
            syncedStorage = true;
            dirty = true;
          } else if (
            activeEntry
            && s.effectiveStorageKind(activeEntry) === 'system_default'
            && s.systemLive
            && s.systemKey === fingerprint(provider, activeEntry.profile)
            && JSON.stringify(s.systemLive) !== JSON.stringify(activeEntry.profile)
          ) {
            activeEntry.profile = s.systemLive;
            activeEntry.updatedAt = now();
            syncedStorage = true;
            dirty = true;
          } else if (!activeEntry && s.systemLive && !s.isDismissedLive(s.systemKey)) {
            for (const other of s.data.accounts) {
              if (s.effectiveStorageKind(other) === 'system_default') {
                demotedDefaults.push({ entry: other, prevKind: other.storageKind });
                other.storageKind = 'managed_dir';
                s.ensureMaterialized(other);
              }
            }
            const entry = s.add(s.systemLive, undefined, 'system_default');
            entry.lastActivatedAt = now();
            s.data.activeAccountId = entry.id;
            s.data.schemaVersion = 2;
            s.clearDismissal();
            s.data.revision++;
            activeEntry = entry;
            autoRecorded = true;
            dirty = true;
          }
        } else {
          if (s.live && !activeEntry && !s.isDismissedLive(s.key)) {
            const entry = s.add(s.live, undefined, 'native_slot');
            entry.lastActivatedAt = now();
            s.clearDismissal();
            s.data.revision++;
            activeEntry = entry;
            autoRecorded = true;
            dirty = true;
          } else if (
            s.live
            && activeEntry
            && JSON.stringify(s.live) !== JSON.stringify(activeEntry.profile)
          ) {
            // Same-account AGY token refresh OR slot/encoding/backend upgrade: auto-sync vault copy.
            activeEntry.profile = s.live;
            activeEntry.updatedAt = now();
            syncedStorage = true;
            dirty = true;
          }
        }

        if (dirty) {
          try {
            const commit = s.prepare();
            if (!s.directoryIsolated && s.native) {
              s.native.assertFresh();
            }
            commit();
          } catch (error) {
            if ((autoRecorded || syncedStorage) && error instanceof Error && error.message === 'STORE_UNAVAILABLE') {
              s.data.accounts.length = prevAccountsLen;
              s.data.revision = prevRevision;
              s.data.activeAccountId = prevActiveAccountId;
              s.data.schemaVersion = prevSchemaVersion;
              s.data.dismissed = prevDismissed;
              s.data.lastObservedLiveKey = prevLastObservedLiveKey;
              if (prevActiveEntry && syncedStorage && prevActiveProfile && prevActiveUpdatedAt) {
                prevActiveEntry.profile = prevActiveProfile;
                prevActiveEntry.updatedAt = prevActiveUpdatedAt;
              }
              for (const demoted of demotedDefaults) {
                demoted.entry.storageKind = demoted.prevKind;
              }
              activeEntry = prevActiveEntry;
              autoRecorded = false;
            } else if (
              !s.directoryIsolated
              && activeEntry
              && s.key
              && error instanceof Error
              && error.message === 'ACCOUNT_CHANGED'
              && tryHealSameIdentityAgyCommit(s, s.key, activeEntry)
            ) {
              // Healed same-identity AGY token refresh cleanly.
            } else {
              throw error;
            }
          }
        }

        return {
          pool: s.poolSnapshot(activeEntry, activeEntry ? (activeEntry === s.active ? s.live : activeEntry.profile) : s.live),
          target: s.collectorTarget(activeEntry),
          autoRecorded,
        };
      });
    },

    async completeQuotaCollection(input) {
      return run(input.provider, (s) => {
        const unchanged =
          s.data.revision === input.expectedRevision
          && (s.active?.id ?? null) === input.expectedAccountId
          && s.key === input.expectedIdentityKey;
        if (!unchanged) {
          return { pool: s.poolSnapshot(), unchanged: false, savedSnapshot: false };
        }
        let savedSnapshot = false;
        if (input.snapshot && s.active && s.live && s.active.id === input.expectedAccountId && s.key === input.expectedIdentityKey) {
          const next = cleanSnapshot(s.live, input.snapshot);
          if (!s.active.cachedQuota || s.active.cachedQuota.capturedAt < next.capturedAt) {
            const prevCachedQuota = s.active.cachedQuota;
            const prevProfile = s.active.profile;
            s.active.cachedQuota = next;
            s.active.profile = s.live;
            try {
              const commit = s.prepare();
              if (!s.directoryIsolated && s.native) {
                s.native.assertFresh();
              }
              commit();
              savedSnapshot = true;
            } catch (error) {
              if (
                !s.directoryIsolated
                && error instanceof Error
                && error.message === 'ACCOUNT_CHANGED'
                && input.expectedIdentityKey
                && tryHealSameIdentityAgyCommit(s, input.expectedIdentityKey, s.active)
              ) {
                savedSnapshot = true;
              } else {
                s.active.cachedQuota = prevCachedQuota;
                s.active.profile = prevProfile;
                if (error instanceof Error && error.message === 'ACCOUNT_CHANGED') {
                  return { pool: s.poolSnapshot(), unchanged: false, savedSnapshot: false };
                }
              }
            }
          }
        }
        return { pool: s.poolSnapshot(), unchanged: true, savedSnapshot };
      });
    },

    getLaunchEnv(provider) {
      // A second server process or an external CLI login can replace the
      // identity between two spawns. Never reuse an old account/model stamp.
      try {
        if (isQuotaPoolProvider(provider) && hasLedger(root, provider)) {
          return run(provider, (state) => state.launchPatch());
        }
      } catch (error) {
        return protect(error);
      }
      return { set: {}, unset: [], kind: null, identityKey: null, accountId: null, revision: 0, model: null };
    },

    async captureCurrentLogin({ provider, label: name, expectedRevision }) {
      return run(
        provider,
        (s) => {
          s.check(expectedRevision);
          const hostProfile = s.directoryIsolated ? s.systemLive : s.live;
          if (!hostProfile) {
            throw new QuotaControlError('QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE', '未找到可收录的当前登录。');
          }
          if (s.directoryIsolated) {
            s.migrateLegacyEntriesIfNeeded();
            // If another account previously held `system_default`, preserve it as `managed_dir`.
            for (const other of s.data.accounts) {
              if (s.effectiveStorageKind(other) === 'system_default') {
                other.storageKind = 'managed_dir';
                s.ensureMaterialized(other);
              }
            }
          }
          const entry = s.add(hostProfile, name, s.directoryIsolated ? 'system_default' : 'native_slot');
          entry.lastActivatedAt = now();
          if (s.directoryIsolated) {
            s.data.activeAccountId = entry.id;
            s.data.schemaVersion = 2;
          }
          s.clearDismissal();
          s.save();
          return { account: s.summary(entry, true), revision: s.data.revision };
        },
        { strictHost: true },
      );
    },

    async createApiAccount(input) {
      return run(input.provider, (s) => {
        s.check(input.expectedRevision);
        const profile = createProfile(input);
        const entry = s.add(profile, input.label, s.directoryIsolated ? 'managed_dir' : 'native_slot');
        if (s.directoryIsolated) {
          s.migrateLegacyEntriesIfNeeded();
          s.ensureMaterialized(entry, profile);
          const activate = Boolean(input.activate);
          try {
            s.save(activate ? entry : undefined, !activate);
          } catch (err) {
            cleanupManagedAccountDir({
              dataDir,
              provider: input.provider as 'claude' | 'codex',
              accountId: entry.id,
            });
            throw err;
          }
          return { account: s.summary(entry, activate), activated: activate, revision: s.data.revision };
        }
        const same = s.key === fingerprint(input.provider, profile);
        if (same && s.live) {
          entry.profile = s.live;
          s.clearDismissal();
        }
        s.save(input.activate && !same ? entry : undefined, !input.activate && !same);
        const activated = Boolean(input.activate || same);
        return { account: s.summary(entry, activated), activated, revision: s.data.revision };
      });
    },

    async updateAccount(input) {
      return run(input.provider, (s) => {
        s.check(input.expectedRevision);
        const item = s.find(input.accountId);
        const isActive = s.active === item;
        if (isActive && s.live) item.profile = s.live;
        if (input.label !== undefined) item.label = label(input.label, item.profile);
        const edit = [input.baseUrl, input.model, input.protocol, input.wireProtocol].some((x) => x !== undefined)
          || Boolean(input.apiKey?.trim());
        if (edit) {
          if (item.profile.kind !== 'api') throw new QuotaControlError('QUOTA_INVALID_REQUEST', '官方账号仅支持改名。');
          const old = item.profile;
          const meta = describe(input.provider, old);
          const profile = createProfile({
            ...input,
            label: item.label,
            baseUrl: input.baseUrl ?? old.baseUrl!,
            apiKey: input.apiKey?.trim() || material(old).apiKey!,
            model: input.model ?? old.model,
            protocol: input.protocol ?? (input.wireProtocol ? undefined : meta.protocol),
          });
          if (!input.apiKey?.trim() && new URL(profile.baseUrl!).origin !== new URL(old.baseUrl!).origin) {
            throw new QuotaControlError('QUOTA_INVALID_REQUEST', '接口来源已变更，请重新填写 API 密钥。');
          }
          s.unique(profile, item);
          item.label = label(item.label, profile);
          item.profile = profile;
          item.cachedQuota = undefined;
          if (s.directoryIsolated) {
            item.storageKind = 'managed_dir';
            s.ensureMaterialized(item, profile);
          }
        }
        item.updatedAt = now();
        s.save(isActive && edit ? item : undefined, !(isActive && edit));
        return { account: s.summary(item, isActive), isActive, revision: s.data.revision };
      });
    },

    async deleteAccount(input) {
      return run(input.provider, (s) => {
        s.check(input.expectedRevision);
        const entry = s.find(input.accountId);
        const wasActive = s.active === entry && Boolean(s.key);
        const kind = s.effectiveStorageKind(entry);
        s.data.accounts.splice(s.data.accounts.indexOf(entry), 1);
        if (s.directoryIsolated) {
          s.migrateLegacyEntriesIfNeeded();
          if (wasActive) {
            s.data.activeAccountId = null;
            if (kind === 'system_default' && s.systemKey) {
              s.data.dismissed = [s.systemKey];
              s.data.lastObservedLiveKey = s.systemKey;
            }
          }
          const activeChanged = wasActive && kind === 'managed_dir';
          s.save(undefined, !activeChanged);
          if (kind === 'managed_dir') {
            cleanupManagedAccountDir({
              dataDir,
              provider: input.provider as 'claude' | 'codex',
              accountId: entry.id,
            });
          }
          return { deletedAccountId: input.accountId, revision: s.data.revision, wasActive };
        }
        if (wasActive && s.key) {
          s.data.dismissed = [s.key];
          s.data.lastObservedLiveKey = s.key;
        }
        // Removing a list entry leaves the native account unchanged.
        s.save(undefined, true);
        return { deletedAccountId: input.accountId, revision: s.data.revision, wasActive };
      });
    },

    async activateAccount(input) {
      let observedAgyKeyBefore: string | null = null;
      const attemptActivate = () => run(input.provider, (s) => {
        observedAgyKeyBefore = s.key;
        const key = input.idempotencyKey ? createHash('sha256').update(input.idempotencyKey).digest('hex') : null;
        const replay = s.data.recent.find((x) => x.key === key);
        if (replay && (replay.accountId !== input.accountId || replay.revision !== s.data.revision || s.active?.id !== input.accountId)) {
          throw new QuotaControlError('QUOTA_REVISION_CONFLICT', '原切换请求已失效，请刷新。', { revision: s.data.revision });
        }
        if (!replay) s.check(input.expectedRevision);
        const target = s.find(input.accountId);
        const alreadyActive = s.active === target;
        let cleared = false;
        if (alreadyActive) {
          cleared = s.clearDismissal();
        }
        if (key && !replay) {
          s.data.recent = [
            ...s.data.recent.slice(-31),
            { key, accountId: target.id, revision: s.data.revision + Number(!alreadyActive) },
          ];
          if (alreadyActive) s.prepare()();
        } else if (alreadyActive && cleared) {
          s.prepare()();
        }
        const previous = alreadyActive ? s.active : s.save(target);
        return {
          alreadyActive,
          previousAccountId: previous?.id ?? null,
          previousAccountLabel: previous ? s.displayLabel(previous) : null,
          activeAccount: s.summary(target, true),
          revision: s.data.revision,
        };
      });

      try {
        return attemptActivate();
      } catch (error) {
        // AGY self-healing: retry once ONLY when `agy` CLI rotated its own active token in-place
        // for the EXACT SAME account identity during the read-before-write window (never when
        // a different AGY account took over on disk/keychain).
        if (
          input.provider === 'agy'
          && observedAgyKeyBefore !== null
          && error instanceof QuotaControlError
          && error.code === 'QUOTA_REVISION_CONFLICT'
          && error.revision === undefined
        ) {
          let sameIdentityNow = false;
          try {
            const fresh = openNative('agy', home, env, ring, options.platform);
            sameIdentityNow = Boolean(fresh.profile && fingerprint('agy', fresh.profile) === observedAgyKeyBefore);
          } catch {
            sameIdentityNow = false;
          }
          if (sameIdentityNow) {
            return attemptActivate();
          }
        }
        throw error;
      }
    },

    async saveActiveQuotaSnapshot(input) {
      run(input.provider, (s) => {
        if (!s.active || !s.live || s.active.id !== input.accountId || s.key !== input.identityKey) return;
        const next = cleanSnapshot(s.live, input.snapshot);
        if (s.active.cachedQuota && s.active.cachedQuota.capturedAt >= next.capturedAt) return;
        s.active.cachedQuota = next;
        s.active.profile = s.live;
        const commit = s.prepare();
        if (!s.directoryIsolated && s.native) {
          try {
            s.native.assertFresh();
            commit();
          } catch (error) {
            if (
              error instanceof Error
              && error.message === 'ACCOUNT_CHANGED'
              && tryHealSameIdentityAgyCommit(s, input.identityKey, s.active)
            ) {
              return;
            }
            throw error;
          }
        } else {
          commit();
        }
      });
    },

    async importOfficialProfile(input) {
      return run(input.provider, (s) => {
        s.check(input.expectedRevision);
        const source = input.sourceEnv;
        const isolatedAgy = input.provider === 'agy' && input.addOnly;
        const targetPlatform = options.platform ?? process.platform;
        if (isolatedAgy && (!source.HOME || source.HOME === home || !source.DBUS_SESSION_BUS_ADDRESS
          || source.DBUS_SESSION_BUS_ADDRESS === env.DBUS_SESSION_BUS_ADDRESS || targetPlatform !== 'linux')) {
          throw new QuotaControlError('QUOTA_LOGIN_UNAVAILABLE', 'AGY 登录环境未隔离，已停止导入。');
        }
        const isolated = isolatedAgy
          ? openNative('agy', source.HOME!, source, (_, account) => linuxAgy(account, source), 'linux')
          : openNative(input.provider, home, source, ring, options.platform);
        if (!isolated.profile || isolated.profile.kind !== 'official') {
          throw new QuotaControlError('QUOTA_UNMANAGED_CAPTURE_UNAVAILABLE', '未能读取到新的官方登录凭证，请重试。');
        }
        // Inspect live state inside the vault lock. Existing standby entries do not count as a default.
        const chooseDefault = Boolean(input.activateIfUnconfigured && !s.live && !s.active);
        const importedKey = fingerprint(input.provider, isolated.profile);
        let target = s.data.accounts.find((x) => fingerprint(input.provider, x.profile) === importedKey);
        const sameLive = Boolean(s.key && s.key === importedKey);
        // The isolated Codex login carries no routing settings. Keep a returning
        // account's own preferences, without copying credentials into the child.
        if (input.provider === 'codex') {
          const previous = (target && target === s.active) || sameLive ? s.live : target?.profile;
          if (previous?.kind === 'official') {
            isolated.profile.settings = { ...previous.settings };
          } else if (!target && s.live) {
            const model = s.live.settings.model;
            const knownOfficial = s.live.kind === 'official' ? s.live : s.data.accounts
              .find((a) => a.profile.kind === 'official' && a.profile.settings.model === model)?.profile;
            if (knownOfficial && typeof model === 'string' && !knownOfficial.settings.openai_base_url
                && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,149}$/.test(model) && redactMaterial(s.live, model) === model) {
              isolated.profile.settings.model = model;
              const effort = s.live.kind === 'official' ? s.live.settings.model_reasoning_effort : null;
              if (typeof effort === 'string') isolated.profile.settings.model_reasoning_effort = effort;
            }
          }
        }
        const createdNew = !target;
        if (target) {
          target.profile = isolated.profile;
          target.cachedQuota = undefined;
          target.updatedAt = now();
          if (s.directoryIsolated) {
            target.storageKind = 'managed_dir';
          }
        } else {
          target = s.add(isolated.profile, undefined, s.directoryIsolated ? 'managed_dir' : 'native_slot');
        }
        if (s.directoryIsolated) {
          s.migrateLegacyEntriesIfNeeded();
          s.ensureMaterialized(target, isolated.profile);
        }
        const renewedInPlace = s.active === target || sameLive;
        const useNow = !input.addOnly || chooseDefault || renewedInPlace;
        let previous: RecordEntry | undefined;
        try {
          previous = s.save(useNow ? target : undefined, Boolean(input.addOnly && !chooseDefault));
        } catch (err) {
          if (s.directoryIsolated && createdNew) {
            cleanupManagedAccountDir({
              dataDir,
              provider: input.provider as 'claude' | 'codex',
              accountId: target.id,
            });
          }
          throw err;
        }
        return {
          account: s.summary(target, useNow),
          previousAccountId: previous?.id ?? null,
          previousAccountLabel: previous ? s.displayLabel(previous) : null,
          revision: s.data.revision,
          ...(renewedInPlace ? { renewedInPlace: true } : {}),
        };
      });
    },

    async checkSessionResumeCompatibility(input) {
      return run(input.provider, (s) => checkResume(input, s.active?.id, s.live));
    },
  };
}
