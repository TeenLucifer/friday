import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeConfigDir, resolveCodexHomeDir } from '@/shared/cli-paths.js';
import { fileSlot } from '@/modules/quota/accounts/private-files.js';
import {
  codexBackend,
  readProfile,
  renderProfile,
  type AgyStorageBackend,
  type NativeProfile,
} from '@/modules/quota/accounts/profiles.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const PREFIX = 'go-keyring-base64:';
const AGY_UNIFIED_SLOT = 'antigravity-unified';
const AGY_LEGACY_SLOT = 'antigravity';
type Slot = ReturnType<typeof fileSlot>;

type AgyNativeState = {
  fileForced: boolean;
  backend: AgyStorageBackend;
  slotName: typeof AGY_UNIFIED_SLOT | typeof AGY_LEGACY_SLOT;
  keyringUnavailable: boolean;
  openRingSlot: (name: string) => Slot;
  keyringUnifiedFlag: Slot;
  keyringFlagBefore: string | null;
  fileUnified: Slot;
  fileLegacy: Slot;
  fileUnifiedFlag: Slot;
  fileFlagBefore: string | null;
};

function readEnvValue(env: NodeJS.ProcessEnv, key: string, caseInsensitive: boolean): string | undefined {
  if (!caseInsensitive) return env[key];
  const direct = env[key];
  if (direct !== undefined) return direct;
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Mirrors `agy` 1.6.x `composite_token_storage.go`: file-based token storage under
 * `~/.gemini/antigravity-cli/` is forced when `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is `1` or
 * `true` (case-insensitive), or when running inside an SSH session (`SSH_CONNECTION`,
 * `SSH_CLIENT`, or `SSH_TTY` is non-empty).
 */
export function isAgyFileStorageForced(env: NodeJS.ProcessEnv, platform = process.platform): boolean {
  const caseInsensitive = platform === 'win32';
  const forceRaw = readEnvValue(env, 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', caseInsensitive)?.trim();
  if (forceRaw === '1' || (forceRaw !== undefined && /^true$/i.test(forceRaw))) {
    return true;
  }
  for (const key of ['SSH_CONNECTION', 'SSH_CLIENT', 'SSH_TTY'] as const) {
    const val = readEnvValue(env, key, caseInsensitive);
    if (typeof val === 'string' && val.length > 0) {
      return true;
    }
  }
  return false;
}

function decodeAgy(raw: string | null) {
  return raw?.startsWith(PREFIX) ? Buffer.from(raw.slice(PREFIX.length), 'base64').toString('utf8') : raw;
}

function codexSlot(ring: RingFactory, dir: string, mode: string): Slot {
  const file = fileSlot(path.join(dir, 'auth.json'), true, { allowCodexSandboxReadOnly: true });
  if (mode === 'file') return file;
  const slot = ring('Codex Auth', 'cli|' + hash(realpathSync(dir)).slice(0, 16));
  const fallback = file.read();
  if (fallback === null) return slot;
  // An ambiguous fallback can reappear after removing the active entry.
  if (mode !== 'auto' || slot.read() !== null) throw new Error('EXTERNAL_CONFIG');
  return file;
}

/** Fixed local paths used by the vault; callers cannot supply a file or keychain slot. */
export function openNative(provider: string, homeDir: string, env: NodeJS.ProcessEnv, ring: RingFactory, platform = process.platform) {
  const options = { homeDir, env };
  const codex = provider === 'codex';
  const claude = provider === 'claude';
  const dir = codex ? resolveCodexHomeDir(options) : claude ? resolveClaudeConfigDir(options) : path.join(homeDir, '.gemini', 'config');
  const config = fileSlot(path.join(dir, codex ? 'config.toml' : claude ? 'settings.json' : 'config.json'));
  const settings = config.read();
  let account: Slot | undefined;
  let credentials: Slot;
  let raw: string | null;
  let agyState: AgyNativeState | undefined;

  if (codex) {
    credentials = codexSlot(ring, dir, codexBackend(settings));
    raw = credentials.read();
  } else if (claude) {
    const custom = Boolean(env.CLAUDE_CONFIG_DIR?.trim());
    account = fileSlot(path.join(custom ? dir : homeDir, '.claude.json'));
    const file = fileSlot(path.join(dir, '.credentials.json'), true);
    if (platform === 'darwin') {
      const suffix = custom ? '-' + hash(dir).slice(0, 8) : '';
      const slot = ring('Claude Code-credentials' + suffix, os.userInfo().username);
      const fallback = file.read();
      if (fallback !== null && slot.read() !== null) throw new Error('EXTERNAL_CONFIG');
      credentials = fallback === null ? slot : file;
    } else credentials = file;
    raw = credentials.read();
  } else if (provider === 'agy') {
    const geminiDir = path.join(homeDir, '.gemini');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    const ringSlots = new Map<string, Slot>();
    const openRingSlot = (name: string): Slot => {
      let slot = ringSlots.get(name);
      if (!slot) {
        slot = ring('gemini', name);
        ringSlots.set(name, slot);
      }
      return slot;
    };
    const keyringUnifiedFlag = fileSlot(path.join(geminiDir, 'antigravity-unified-session'));
    const fileUnified = fileSlot(path.join(cliDir, 'antigravity-oauth-token-unified'), true, { allowCodexSandboxReadOnly: true });
    const fileLegacy = fileSlot(path.join(cliDir, 'antigravity-oauth-token'), true, { allowCodexSandboxReadOnly: true });
    const fileUnifiedFlag = fileSlot(path.join(cliDir, 'antigravity-oauth-token-unified-session'));

    const fileForced = isAgyFileStorageForced(env, platform);
    let backend: AgyStorageBackend = fileForced ? 'file' : 'keyring';
    let slotName: typeof AGY_UNIFIED_SLOT | typeof AGY_LEGACY_SLOT = AGY_LEGACY_SLOT;
    let keyringUnavailable = false;
    let keyringFlagBefore: string | null = null;
    let fileFlagBefore: string | null = null;

    const tryReadKeyring = (name: string): { slot: Slot | null; value: string | null } => {
      try {
        const slot = openRingSlot(name);
        return { slot, value: slot.read() };
      } catch (error) {
        if (error instanceof Error && error.message === 'ACCOUNT_CHANGED') throw error;
        keyringUnavailable = true;
        return { slot: null, value: null };
      }
    };

    if (fileForced) {
      // File-forced mode (`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1|true` or SSH_*):
      // `agy` ignores OS keyring completely and uses `~/.gemini/antigravity-cli/antigravity-oauth-token-unified-session`
      // to select between `antigravity-oauth-token-unified` and `antigravity-oauth-token`.
      fileFlagBefore = fileUnifiedFlag.read();
      slotName = fileFlagBefore !== null ? AGY_UNIFIED_SLOT : AGY_LEGACY_SLOT;
      credentials = slotName === AGY_UNIFIED_SLOT ? fileUnified : fileLegacy;
      raw = credentials.read();
    } else {
      // Default composite mode: OS keyring takes priority using `~/.gemini/antigravity-unified-session`.
      // If keyring is empty or unavailable, `agy` falls back to file storage using the SAME
      // `~/.gemini/antigravity-unified-session` marker. Skip file fallback when `config.json` already
      // selects API gateway mode so leftover pre-v3.5.25 `antigravity-cli` files never break existing API setups.
      const isApiConfig = (() => {
        try {
          return readProfile(provider, settings, null, null)?.kind === 'api';
        } catch {
          return false;
        }
      })();
      keyringFlagBefore = keyringUnifiedFlag.read();
      if (keyringFlagBefore !== null) {
        const { slot: ringUnified, value: ringVal } = tryReadKeyring(AGY_UNIFIED_SLOT);
        if (ringVal !== null && ringUnified) {
          backend = 'keyring';
          slotName = AGY_UNIFIED_SLOT;
          credentials = ringUnified;
          raw = ringVal;
        } else {
          const fileVal = isApiConfig ? null : fileUnified.read();
          if (fileVal !== null) {
            backend = 'file';
            slotName = AGY_UNIFIED_SLOT;
            credentials = fileUnified;
            raw = fileVal;
          } else if (keyringUnavailable || !ringUnified) {
            throw new Error('STORE_UNAVAILABLE');
          } else {
            backend = 'keyring';
            slotName = AGY_UNIFIED_SLOT;
            credentials = ringUnified;
            raw = null;
          }
        }
      } else {
        const { slot: ringUnified, value: ringUnifiedVal } = tryReadKeyring(AGY_UNIFIED_SLOT);
        const { slot: ringLegacy, value: ringLegacyVal } = keyringUnavailable
          ? { slot: null, value: null }
          : tryReadKeyring(AGY_LEGACY_SLOT);
        if (ringUnifiedVal !== null && ringUnified) {
          if (keyringUnavailable) throw new Error('STORE_UNAVAILABLE');
          if (ringLegacyVal !== null) throw new Error('EXTERNAL_CONFIG');
          backend = 'keyring';
          slotName = AGY_UNIFIED_SLOT;
          credentials = ringUnified;
          raw = ringUnifiedVal;
        } else if (ringLegacyVal !== null && ringLegacy) {
          backend = 'keyring';
          slotName = AGY_LEGACY_SLOT;
          credentials = ringLegacy;
          raw = ringLegacyVal;
        } else {
          const fileVal = isApiConfig ? null : fileLegacy.read();
          if (fileVal !== null) {
            backend = 'file';
            slotName = AGY_LEGACY_SLOT;
            credentials = fileLegacy;
            raw = fileVal;
          } else if (keyringUnavailable || !ringLegacy) {
            throw new Error('STORE_UNAVAILABLE');
          } else {
            backend = 'keyring';
            slotName = AGY_LEGACY_SLOT;
            credentials = ringLegacy;
            raw = null;
          }
        }
      }
    }

    agyState = {
      fileForced,
      backend,
      slotName,
      keyringUnavailable,
      openRingSlot,
      keyringUnifiedFlag,
      keyringFlagBefore,
      fileUnified,
      fileLegacy,
      fileUnifiedFlag,
      fileFlagBefore,
    };
  } else throw new Error('INVALID_INPUT');

  const user = account?.read() ?? null;
  const decoded = provider === 'agy' ? decodeAgy(raw) : raw;
  const profile = readProfile(provider, settings, decoded, user);
  if (provider === 'agy' && agyState && profile) {
    if (profile.kind === 'api' && raw !== null) throw new Error('EXTERNAL_CONFIG');
    if (profile.kind === 'official') {
      profile.agyStorage = {
        slot: agyState.slotName,
        encoded: raw?.startsWith(PREFIX) ?? false,
        backend: agyState.backend,
      };
    }
  }

  function assertFresh() {
    if (settings !== config.read() || raw !== credentials.read() || user !== (account?.read() ?? null)) {
      throw new Error('ACCOUNT_CHANGED');
    }
    if (agyState) {
      if (agyState.fileForced) {
        if (agyState.fileFlagBefore !== agyState.fileUnifiedFlag.read()) {
          throw new Error('ACCOUNT_CHANGED');
        }
      } else {
        if (agyState.keyringFlagBefore !== agyState.keyringUnifiedFlag.read()) {
          throw new Error('ACCOUNT_CHANGED');
        }
        if (agyState.backend === 'file' && !agyState.keyringUnavailable) {
          if (
            agyState.openRingSlot(AGY_UNIFIED_SLOT).read() !== null
            || (agyState.slotName === AGY_LEGACY_SLOT && agyState.openRingSlot(AGY_LEGACY_SLOT).read() !== null)
          ) {
            throw new Error('ACCOUNT_CHANGED');
          }
        }
      }
    }
  }

  function activate(target: NativeProfile, commit: () => void) {
    const next = renderProfile(provider, target, settings, decoded, user);
    const changes: Array<{ slot: Slot; from: string | null; to: string | null }> = [];
    const change = (slot: Slot, from: string | null, to: string | null) => {
      if (from === to) return;
      slot.replace(from, to);
      changes.push({ slot, from, to });
      if (slot.read() !== to) throw new Error('WRITE_FAILED');
    };

    if (provider === 'agy' && agyState) {
      const targetBackend: AgyStorageBackend = (agyState.fileForced || agyState.keyringUnavailable)
        ? 'file'
        : 'keyring';
      const activePrimary = targetBackend === 'file' ? agyState.fileUnified : agyState.openRingSlot(AGY_UNIFIED_SLOT);
      const activeFallback = targetBackend === 'file' ? agyState.fileLegacy : agyState.openRingSlot(AGY_LEGACY_SLOT);
      const activeFlag = agyState.fileForced ? agyState.fileUnifiedFlag : agyState.keyringUnifiedFlag;
      const activeFlagBefore = agyState.fileForced ? agyState.fileFlagBefore : agyState.keyringFlagBefore;
      const activeFlagContent = agyState.fileForced ? '' : '1\n';
      const otherFlag = agyState.fileForced ? agyState.keyringUnifiedFlag : agyState.fileUnifiedFlag;

      const primaryBefore = credentials === activePrimary ? raw : activePrimary.read();
      const fallbackBefore = credentials === activeFallback ? raw : activeFallback.read();
      const otherFlagBefore = otherFlag.read();

      // Snapshot stale slots in the inactive backend so switching cleans conflicting leftovers
      // and can still roll back atomically if any write fails.
      let staleRingUnified: Slot | null = null;
      let staleRingLegacy: Slot | null = null;
      let staleRingUnifiedBefore: string | null = null;
      let staleRingLegacyBefore: string | null = null;
      let staleFileUnifiedBefore: string | null = null;
      let staleFileLegacyBefore: string | null = null;
      if (targetBackend === 'file') {
        if (!agyState.keyringUnavailable) {
          try {
            staleRingUnified = agyState.openRingSlot(AGY_UNIFIED_SLOT);
            staleRingLegacy = agyState.openRingSlot(AGY_LEGACY_SLOT);
            staleRingUnifiedBefore = staleRingUnified.read();
            staleRingLegacyBefore = staleRingLegacy.read();
          } catch (error) {
            if (error instanceof Error && error.message === 'ACCOUNT_CHANGED') throw error;
            staleRingUnified = null;
            staleRingLegacy = null;
            staleRingUnifiedBefore = null;
            staleRingLegacyBefore = null;
          }
        }
      } else {
        staleFileUnifiedBefore = credentials === agyState.fileUnified ? raw : agyState.fileUnified.read();
        staleFileLegacyBefore = credentials === agyState.fileLegacy ? raw : agyState.fileLegacy.read();
      }

      const clearStaleOtherBackend = () => {
        if (otherFlagBefore !== null) change(otherFlag, otherFlagBefore, null);
        if (targetBackend === 'file') {
          for (const [slot, before] of [
            [staleRingUnified, staleRingUnifiedBefore],
            [staleRingLegacy, staleRingLegacyBefore],
          ] as const) {
            if (!slot || before === null) continue;
            try {
              slot.replace(before, null);
            } catch (error) {
              if (error instanceof Error && error.message === 'ACCOUNT_CHANGED') throw error;
              continue;
            }
            changes.push({ slot, from: before, to: null });
          }
        } else {
          if (staleFileUnifiedBefore !== null) change(agyState.fileUnified, staleFileUnifiedBefore, null);
          if (staleFileLegacyBefore !== null) change(agyState.fileLegacy, staleFileLegacyBefore, null);
        }
      };

      let targetSlot: string | null = null;
      if (next.credentials !== null) {
        targetSlot = target.agyStorage?.slot
          ?? (target.auth?.unified === true ? AGY_UNIFIED_SLOT : AGY_LEGACY_SLOT);
        if (targetSlot !== AGY_UNIFIED_SLOT && targetSlot !== AGY_LEGACY_SLOT) {
          throw new Error('EXTERNAL_CONFIG');
        }
        // File storage ALWAYS expects raw UTF-8 JSON (never `go-keyring-base64:` prefix).
        const defaultKeyringEncoded = platform === 'win32'
          ? false
          : (platform === 'darwin' || targetSlot === AGY_LEGACY_SLOT);
        const targetEncoded = targetBackend === 'file'
          ? false
          : (target.agyStorage?.backend === 'file'
            ? defaultKeyringEncoded
            : (target.agyStorage?.encoded ?? defaultKeyringEncoded));
        if (targetEncoded) {
          next.credentials = PREFIX + Buffer.from(next.credentials).toString('base64');
        }
      }

      assertFresh();
      try {
        if (next.credentials === null) {
          // Switching TO api: clear active and stale credential slots + markers, then write config.json.
          if (primaryBefore !== null) change(activePrimary, primaryBefore, null);
          if (fallbackBefore !== null) change(activeFallback, fallbackBefore, null);
          if (activeFlagBefore !== null) change(activeFlag, activeFlagBefore, null);
          clearStaleOtherBackend();
          change(config, settings, next.config);
          const live = readProfile(provider, config.read(), null, null);
          if (
            live?.kind !== target.kind
            || live.identity !== target.identity
            || activePrimary.read() !== null
            || activeFallback.read() !== null
            || activeFlag.read() !== null
          ) {
            throw new Error('ACCOUNT_CHANGED');
          }
        } else if (targetSlot === AGY_UNIFIED_SLOT) {
          // Switching TO antigravity-unified: clear legacy & stale slots, clear old primary if changing,
          // update config.json, write unified credentials, ensure unified session marker exists.
          if (fallbackBefore !== null) change(activeFallback, fallbackBefore, null);
          clearStaleOtherBackend();
          if (primaryBefore !== next.credentials && primaryBefore !== null) {
            change(activePrimary, primaryBefore, null);
          }
          change(config, settings, next.config);
          if (primaryBefore !== next.credentials) {
            change(activePrimary, null, next.credentials);
          }
          if (activeFlagBefore === null) {
            change(activeFlag, null, activeFlagContent);
          }
          const restored = activePrimary.read();
          const live = readProfile(provider, config.read(), decodeAgy(restored), null);
          if (
            live?.kind !== target.kind
            || live.identity !== target.identity
            || activeFlag.read() === null
            || activeFallback.read() !== null
          ) {
            throw new Error('ACCOUNT_CHANGED');
          }
        } else {
          // Switching TO antigravity (legacy): clear unified slot, marker, and stale slots,
          // clear old legacy if changing, update config.json, write legacy credentials.
          if (primaryBefore !== null) change(activePrimary, primaryBefore, null);
          if (activeFlagBefore !== null) change(activeFlag, activeFlagBefore, null);
          clearStaleOtherBackend();
          if (fallbackBefore !== next.credentials && fallbackBefore !== null) {
            change(activeFallback, fallbackBefore, null);
          }
          change(config, settings, next.config);
          if (fallbackBefore !== next.credentials) {
            change(activeFallback, null, next.credentials);
          }
          const restored = activeFallback.read();
          const live = readProfile(provider, config.read(), decodeAgy(restored), null);
          if (
            live?.kind !== target.kind
            || live.identity !== target.identity
            || activeFlag.read() !== null
            || activePrimary.read() !== null
          ) {
            throw new Error('ACCOUNT_CHANGED');
          }
        }
        commit();
      } catch (error) {
        for (const { slot, from, to } of changes.reverse()) {
          try { slot.replace(to, from); } catch { throw new Error('ROLLBACK_FAILED'); }
        }
        throw error;
      }
      return;
    }

    assertFresh();
    try {
      // Remove the old auth before changing destinations. A racing CLI may see
      // an unauthenticated state, but never the old secret at the new endpoint.
      if (raw !== next.credentials) change(credentials, raw, null);
      if (account) change(account, user, next.account);
      change(config, settings, next.config);
      if (raw !== next.credentials) change(credentials, null, next.credentials);
      const restored = credentials.read();
      const live = readProfile(provider, config.read(), restored, account?.read() ?? null);
      if (live?.kind !== target.kind || live.identity !== target.identity) throw new Error('ACCOUNT_CHANGED');
      commit();
    } catch (error) {
      // Do not overwrite a concurrent refresh. Stop before putting credentials
      // back if the corresponding endpoint can no longer be restored.
      for (const { slot, from, to } of changes.reverse()) {
        try { slot.replace(to, from); } catch { throw new Error('ROLLBACK_FAILED'); }
      }
      throw error;
    }
  }

  return { profile, assertFresh, activate };
}
