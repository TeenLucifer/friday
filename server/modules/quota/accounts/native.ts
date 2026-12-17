import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeConfigDir, resolveCodexHomeDir } from '@/shared/cli-paths.js';
import { fileSlot } from '@/modules/quota/accounts/private-files.js';
import { codexBackend, readProfile, renderProfile, type NativeProfile } from '@/modules/quota/accounts/profiles.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const PREFIX = 'go-keyring-base64:';
type Slot = ReturnType<typeof fileSlot>;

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
  const unified = 'antigravity-unified';
  const legacy = 'antigravity';
  let agyName = legacy;
  let agyPrimary: Slot | undefined;
  let agyFallback: Slot | undefined;
  let unifiedFlag: Slot | undefined;
  let flagBefore: string | null = null;
  if (codex) {
    credentials = codexSlot(ring, dir, codexBackend(settings));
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
  } else if (provider === 'agy') {
    // When the unified session marker exists, `agy` deterministically reads `antigravity-unified`
    // and ignores any leftover legacy entry. Without the marker, refuse ambiguous dual entries.
    agyPrimary = ring('gemini', unified);
    agyFallback = ring('gemini', legacy);
    unifiedFlag = fileSlot(path.join(homeDir, '.gemini', 'antigravity-unified-session'));
    flagBefore = unifiedFlag.read();
    if (flagBefore !== null) {
      agyName = unified;
    } else if (agyPrimary.read() !== null) {
      if (agyFallback.read() !== null) throw new Error('EXTERNAL_CONFIG');
      agyName = unified;
    }
    credentials = agyName === unified ? agyPrimary : agyFallback;
  } else throw new Error('INVALID_INPUT');
  const raw = credentials.read();
  const user = account?.read() ?? null;
  const decoded = provider === 'agy' ? decodeAgy(raw) : raw;
  const profile = readProfile(provider, settings, decoded, user);
  if (provider === 'agy' && profile) {
    if (profile.kind === 'api' && raw !== null) throw new Error('EXTERNAL_CONFIG');
    profile.agyStorage = { slot: agyName, encoded: raw?.startsWith(PREFIX) ?? false };
  }

  function assertFresh() {
    if (
      settings !== config.read()
      || raw !== credentials.read()
      || user !== (account?.read() ?? null)
      || (unifiedFlag && flagBefore !== unifiedFlag.read())
    ) {
      throw new Error('ACCOUNT_CHANGED');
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

    if (provider === 'agy' && agyPrimary && agyFallback && unifiedFlag) {
      const primaryBefore = agyName === unified ? raw : agyPrimary.read();
      const fallbackBefore = agyName === legacy ? raw : agyFallback.read();
      let targetSlot: string | null = null;
      if (next.credentials !== null) {
        targetSlot = target.agyStorage?.slot
          ?? (target.auth?.unified === true ? unified : legacy);
        if (targetSlot !== unified && targetSlot !== legacy) {
          throw new Error('EXTERNAL_CONFIG');
        }
        const targetEncoded = target.agyStorage?.encoded
          ?? (platform === 'win32' ? false : (platform === 'darwin' || targetSlot === legacy));
        if (targetEncoded) {
          next.credentials = PREFIX + Buffer.from(next.credentials).toString('base64');
        }
      }
      assertFresh();
      try {
        if (next.credentials === null) {
          // Switching TO api: clear active keychain slot(s) and unified marker, then write config.json.
          if (primaryBefore !== null) change(agyPrimary, primaryBefore, null);
          if (fallbackBefore !== null) change(agyFallback, fallbackBefore, null);
          if (flagBefore !== null) change(unifiedFlag, flagBefore, null);
          change(config, settings, next.config);
          const live = readProfile(provider, config.read(), null, null);
          if (live?.kind !== target.kind || live.identity !== target.identity) throw new Error('ACCOUNT_CHANGED');
        } else if (targetSlot === unified) {
          // Switching TO antigravity-unified: clear legacy slot, clear old primary if changing,
          // update config.json, write unified credentials, ensure unified marker exists (0o600).
          if (fallbackBefore !== null) change(agyFallback, fallbackBefore, null);
          if (primaryBefore !== next.credentials && primaryBefore !== null) {
            change(agyPrimary, primaryBefore, null);
          }
          change(config, settings, next.config);
          if (primaryBefore !== next.credentials) {
            change(agyPrimary, null, next.credentials);
          }
          if (flagBefore === null) {
            change(unifiedFlag, null, '1\n');
          }
          const restored = agyPrimary.read();
          const live = readProfile(provider, config.read(), decodeAgy(restored), null);
          if (live?.kind !== target.kind || live.identity !== target.identity || unifiedFlag.read() === null) {
            throw new Error('ACCOUNT_CHANGED');
          }
        } else {
          // Switching TO antigravity (legacy): clear unified slot, remove marker file,
          // clear old legacy if changing, update config.json, write legacy credentials.
          if (primaryBefore !== null) change(agyPrimary, primaryBefore, null);
          if (flagBefore !== null) change(unifiedFlag, flagBefore, null);
          if (fallbackBefore !== next.credentials && fallbackBefore !== null) {
            change(agyFallback, fallbackBefore, null);
          }
          change(config, settings, next.config);
          if (fallbackBefore !== next.credentials) {
            change(agyFallback, null, next.credentials);
          }
          const restored = agyFallback.read();
          const live = readProfile(provider, config.read(), decodeAgy(restored), null);
          if (
            live?.kind !== target.kind
            || live.identity !== target.identity
            || unifiedFlag.read() !== null
            || agyPrimary.read() !== null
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
