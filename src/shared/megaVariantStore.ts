import { useSyncExternalStore } from 'react';

import {
  hasPokemonShinyForm,
  resolveEffectiveAgentModelAndEffort,
  resolvePokemonMegaForm,
  resolvePokemonShinyForm,
  type PokemonMegaForm,
  type PokemonMegaVariant,
  type PokemonShinyVariant,
} from '@shared/pokemonMega';
import { normalizePeerId } from '@/shared/nodeRouting';
import {
  findProviderProbe,
  getNodeProviderProbes,
  type SharedProviderProbeInfo,
} from '@/shared/providerProbesStore';
import {
  __clearUserPreferenceForTests,
  readUserPreference,
  subscribeToUserPreferences,
  syncUserPreferencesFromMirror,
  writeUserPreference,
} from '@/shared/userSettings';

export const MEGA_VARIANT_STORAGE_KEY = 'friday.v3.agents.megaVariantByKey';
export const SHINY_VARIANT_STORAGE_KEY = 'friday.v3.agents.shinyVariantByKey';
const USER_PREFERENCES_MIRROR_KEY = 'user-preferences';

export type DualMegaVariant = 'x' | 'y';
export type MegaVariantMap = Readonly<Record<string, DualMegaVariant>>;
export type ShinyVariantMap = Readonly<Record<string, PokemonShinyVariant>>;

const EMPTY_VARIANT_MAP: MegaVariantMap = Object.freeze({});
const EMPTY_SHINY_MAP: ShinyVariantMap = Object.freeze({});
const listeners = new Set<() => void>();
const shinyListeners = new Set<() => void>();

let cachedFingerprint: string | null | undefined = undefined;
let cachedMap: MegaVariantMap = EMPTY_VARIANT_MAP;
let cachedShinyFingerprint: string | null | undefined = undefined;
let cachedShinyMap: ShinyVariantMap = EMPTY_SHINY_MAP;
let storageListenerAttached = false;
let userPrefsSubscriptionAttached = false;

/** Canonical storage key `${normalizedNodeId}:${agentId}` for dual-Mega preference lookups. */
export function getMegaVariantKey(
  nodeId: string | null | undefined,
  agentId: string | null | undefined,
  selfPeerId?: string,
): string {
  const normNode = normalizePeerId(nodeId, selfPeerId);
  const cleanId = (agentId ?? '').trim();
  return `${normNode}:${cleanId}`;
}

function readRawFromStorage(): string | null {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
      return null;
    }
    return window.localStorage.getItem(MEGA_VARIANT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function sanitizeMegaVariantObject(parsed: unknown): MegaVariantMap {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return EMPTY_VARIANT_MAP;
  }
  const clean: Record<string, DualMegaVariant> = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (rawVal === 'x' || rawVal === 'y') {
      clean[key] = rawVal;
      count += 1;
    }
  }
  return count > 0 ? Object.freeze(clean) : EMPTY_VARIANT_MAP;
}

function parseMegaVariantMap(raw: string | null): MegaVariantMap {
  if (!raw) return EMPTY_VARIANT_MAP;
  try {
    return sanitizeMegaVariantObject(JSON.parse(raw));
  } catch {
    return EMPTY_VARIANT_MAP;
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function notifyShinyListeners(): void {
  for (const listener of shinyListeners) {
    listener();
  }
}

function readRawShinyFromStorage(): string | null {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') {
      return null;
    }
    return window.localStorage.getItem(SHINY_VARIANT_STORAGE_KEY);
  } catch {
    return null;
  }
}

function sanitizeShinyVariantObject(parsed: unknown): ShinyVariantMap {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return EMPTY_SHINY_MAP;
  }
  const clean: Record<string, PokemonShinyVariant> = {};
  let count = 0;
  for (const [rawKey, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    const key = rawKey.trim();
    if (!key) continue;
    if (rawVal === 'shiny') {
      clean[key] = 'shiny';
      count += 1;
    }
  }
  return count > 0 ? Object.freeze(clean) : EMPTY_SHINY_MAP;
}

function parseShinyVariantMap(raw: string | null): ShinyVariantMap {
  if (!raw) return EMPTY_SHINY_MAP;
  try {
    return sanitizeShinyVariantObject(JSON.parse(raw));
  } catch {
    return EMPTY_SHINY_MAP;
  }
}

function computeMegaSnapshot(): { fingerprint: string; map: MegaVariantMap } {
  const fromPrefs = readUserPreference<unknown>('agentMegaVariants', undefined);
  const map = fromPrefs !== undefined
    ? sanitizeMegaVariantObject(fromPrefs)
    : parseMegaVariantMap(readRawFromStorage());
  const keys = Object.keys(map);
  const fingerprint = keys.length > 0 ? JSON.stringify(map) : '';
  return { fingerprint, map };
}

function computeShinySnapshot(): { fingerprint: string; map: ShinyVariantMap } {
  const fromPrefs = readUserPreference<unknown>('agentShinyVariants', undefined);
  const map = fromPrefs !== undefined
    ? sanitizeShinyVariantObject(fromPrefs)
    : parseShinyVariantMap(readRawShinyFromStorage());
  const keys = Object.keys(map);
  const fingerprint = keys.length > 0 ? JSON.stringify(map) : '';
  return { fingerprint, map };
}

function syncFromUserPreferences(): void {
  const nextMega = computeMegaSnapshot();
  if (nextMega.fingerprint !== cachedFingerprint) {
    cachedFingerprint = nextMega.fingerprint;
    cachedMap = nextMega.map;
    notifyListeners();
  }
  const nextShiny = computeShinySnapshot();
  if (nextShiny.fingerprint !== cachedShinyFingerprint) {
    cachedShinyFingerprint = nextShiny.fingerprint;
    cachedShinyMap = nextShiny.map;
    notifyShinyListeners();
  }
}

function ensureUserPrefsSubscription(): void {
  if (userPrefsSubscriptionAttached) return;
  userPrefsSubscriptionAttached = true;
  subscribeToUserPreferences(syncFromUserPreferences);
}

function ensureStorageListener(): void {
  ensureUserPrefsSubscription();
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === USER_PREFERENCES_MIRROR_KEY) {
      syncUserPreferencesFromMirror();
    }
    if (event.key === null || event.key === MEGA_VARIANT_STORAGE_KEY) {
      cachedFingerprint = undefined;
      notifyListeners();
    }
    if (event.key === null || event.key === SHINY_VARIANT_STORAGE_KEY) {
      cachedShinyFingerprint = undefined;
      notifyShinyListeners();
    }
  });
}

export function getMegaVariantMapSnapshot(): MegaVariantMap {
  ensureUserPrefsSubscription();
  const next = computeMegaSnapshot();
  if (next.fingerprint === cachedFingerprint) {
    return cachedMap;
  }
  cachedFingerprint = next.fingerprint;
  cachedMap = next.map;
  return cachedMap;
}

export function subscribeMegaVariantMap(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function writeMegaVariantMap(nextMap: Record<string, DualMegaVariant>): void {
  ensureUserPrefsSubscription();
  const clean: Record<string, DualMegaVariant> = {};
  for (const [rawKey, rawVal] of Object.entries(nextMap)) {
    const key = rawKey.trim();
    if (key && (rawVal === 'x' || rawVal === 'y')) {
      clean[key] = rawVal;
    }
  }
  const keys = Object.keys(clean);
  const frozen: MegaVariantMap = keys.length > 0 ? Object.freeze({ ...clean }) : EMPTY_VARIANT_MAP;
  const fingerprint = keys.length > 0 ? JSON.stringify(frozen) : '';
  const changed = fingerprint !== cachedFingerprint;
  cachedFingerprint = fingerprint;
  cachedMap = frozen;
  writeUserPreference('agentMegaVariants', clean);
  if (changed) {
    notifyListeners();
  }
}

/** Explicitly persists a dual-Mega variant (`'x'` or `'y'`) for `(nodeId, agentId)`. */
export function setPreferredMegaVariant(
  nodeId: string | null | undefined,
  agentId: string | null | undefined,
  variant: DualMegaVariant,
  selfPeerId?: string,
): DualMegaVariant {
  const key = getMegaVariantKey(nodeId, agentId, selfPeerId);
  const current = getMegaVariantMapSnapshot();
  if (current[key] === variant) return variant;
  writeMegaVariantMap({
    ...current,
    [key]: variant,
  });
  return variant;
}

/**
 * Toggles (or explicitly sets when `nextVariant` is given) the persisted dual-Mega variant
 * (`'x' <-> 'y'`) for `(nodeId, agentId)`.
 */
export function togglePreferredMegaVariant(
  nodeId: string | null | undefined,
  agentId: string | null | undefined,
  options?: {
    nextVariant?: DualMegaVariant;
    basePokemonId?: number | null;
    selfPeerId?: string;
  },
): DualMegaVariant {
  const key = getMegaVariantKey(nodeId, agentId, options?.selfPeerId);
  const current = getMegaVariantMapSnapshot();
  if (options?.nextVariant === 'x' || options?.nextVariant === 'y') {
    return setPreferredMegaVariant(nodeId, agentId, options.nextVariant, options.selfPeerId);
  }
  const existing = current[key];
  const resolvedDefault = resolvePokemonMegaForm(options?.basePokemonId)?.variant;
  const active = existing ?? (resolvedDefault === 'y' ? 'y' : 'x');
  const flipped: DualMegaVariant = active === 'x' ? 'y' : 'x';
  return setPreferredMegaVariant(nodeId, agentId, flipped, options?.selfPeerId);
}

/** React hook keeping persisted dual-Mega X/Y selections synchronized across all views. */
export function useMegaVariantMap(): MegaVariantMap {
  return useSyncExternalStore(
    subscribeMegaVariantMap,
    getMegaVariantMapSnapshot,
    () => EMPTY_VARIANT_MAP,
  );
}

export function getShinyVariantMapSnapshot(): ShinyVariantMap {
  ensureUserPrefsSubscription();
  const next = computeShinySnapshot();
  if (next.fingerprint === cachedShinyFingerprint) {
    return cachedShinyMap;
  }
  cachedShinyFingerprint = next.fingerprint;
  cachedShinyMap = next.map;
  return cachedShinyMap;
}

export function subscribeShinyVariantMap(listener: () => void): () => void {
  ensureStorageListener();
  shinyListeners.add(listener);
  return () => {
    shinyListeners.delete(listener);
  };
}

function writeShinyVariantMap(nextMap: Record<string, PokemonShinyVariant>): void {
  ensureUserPrefsSubscription();
  const clean: Record<string, 'shiny'> = {};
  for (const [rawKey, rawVal] of Object.entries(nextMap)) {
    const key = rawKey.trim();
    if (key && rawVal === 'shiny') clean[key] = 'shiny';
  }
  const keys = Object.keys(clean);
  const frozen: ShinyVariantMap = keys.length > 0 ? Object.freeze({ ...clean }) : EMPTY_SHINY_MAP;
  const fingerprint = keys.length > 0 ? JSON.stringify(frozen) : '';
  const changed = fingerprint !== cachedShinyFingerprint;
  cachedShinyFingerprint = fingerprint;
  cachedShinyMap = frozen;
  writeUserPreference('agentShinyVariants', clean);
  if (changed) {
    notifyShinyListeners();
  }
}

/** Explicitly persists a shiny variant (`'normal'` or `'shiny'`) for `(nodeId, agentId)`. */
export function setPreferredShinyVariant(
  nodeId: string | null | undefined,
  agentId: string | null | undefined,
  variant: PokemonShinyVariant,
  selfPeerId?: string,
): PokemonShinyVariant {
  const key = getMegaVariantKey(nodeId, agentId, selfPeerId);
  const current = getShinyVariantMapSnapshot();
  const existing: PokemonShinyVariant = current[key] === 'shiny' ? 'shiny' : 'normal';
  if (existing === variant) return variant;
  const next: Record<string, PokemonShinyVariant> = { ...current };
  if (variant === 'shiny') {
    next[key] = 'shiny';
  } else {
    delete next[key];
  }
  writeShinyVariantMap(next);
  return variant;
}

/** Toggles (or explicitly sets) the persisted shiny variant (`'normal' <-> 'shiny'`) for `(nodeId, agentId)`. */
export function togglePreferredShinyVariant(
  nodeId: string | null | undefined,
  agentId: string | null | undefined,
  options?: {
    nextVariant?: PokemonShinyVariant;
    selfPeerId?: string;
  },
): PokemonShinyVariant {
  const key = getMegaVariantKey(nodeId, agentId, options?.selfPeerId);
  if (options?.nextVariant === 'normal' || options?.nextVariant === 'shiny') {
    return setPreferredShinyVariant(nodeId, agentId, options.nextVariant, options.selfPeerId);
  }
  const current = getShinyVariantMapSnapshot();
  const flipped: PokemonShinyVariant = current[key] === 'shiny' ? 'normal' : 'shiny';
  return setPreferredShinyVariant(nodeId, agentId, flipped, options?.selfPeerId);
}

/** React hook keeping persisted shiny form selections synchronized across all views. */
export function useShinyVariantMap(): ShinyVariantMap {
  return useSyncExternalStore(
    subscribeShinyVariantMap,
    getShinyVariantMapSnapshot,
    () => EMPTY_SHINY_MAP,
  );
}

/** Test-only helper to reset in-memory cached state after clearing `localStorage`. */
export function __resetMegaVariantStoreForTests(): void {
  cachedFingerprint = undefined;
  cachedMap = EMPTY_VARIANT_MAP;
  cachedShinyFingerprint = undefined;
  cachedShinyMap = EMPTY_SHINY_MAP;
  __clearUserPreferenceForTests('agentMegaVariants');
  __clearUserPreferenceForTests('agentShinyVariants');
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.removeItem === 'function') {
      window.localStorage.removeItem(MEGA_VARIANT_STORAGE_KEY);
      window.localStorage.removeItem(SHINY_VARIANT_STORAGE_KEY);
    }
  } catch {
    // Ignore test environment storage errors.
  }
  notifyListeners();
  notifyShinyListeners();
}

export type MegaResolvableAgent = {
  id?: string | null;
  nodeId?: string | null;
  provider?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  avatarPokemonId?: number | null;
  status?: string | null;
};

/**
 * Single authoritative frontend Mega resolver backed by `@shared/pokemonMega`:
 * returns the active `PokemonMegaForm` ONLY when the agent is non-archived and its
 * effective `(model, reasoningEffort)` hits the maximum reasoning tier (`isMaxTier === true`);
 * otherwise returns `null`.
 */
export function resolveActiveAgentMegaForm(
  agent: MegaResolvableAgent | null | undefined,
  availableProviders?: readonly SharedProviderProbeInfo[] | null,
  preferredVariant?: PokemonMegaVariant | null,
): PokemonMegaForm | null {
  if (!agent || agent.status === 'archived') return null;
  const basePokemonId = agent.avatarPokemonId;
  if (typeof basePokemonId !== 'number' || !Number.isInteger(basePokemonId)) return null;

  const matchedProbe = findProviderProbe(availableProviders, agent.provider);
  // Third-party API quota accounts lock the model and strip official reasoning effort tiers;
  // suppress false official Mega transformation while locked to an API account.
  if (matchedProbe?.quotaAccountKind === 'api') {
    return null;
  }
  const resolved = resolveEffectiveAgentModelAndEffort({
    agentModel: agent.model,
    agentReasoningEffort: agent.reasoningEffort,
    providerDefaultModel: matchedProbe?.defaultModel ?? null,
    providerDefaultReasoningEffort: matchedProbe?.defaultReasoningEffort ?? null,
    models: matchedProbe?.models ?? null,
  });

  if (!resolved.isMaxTier) return null;
  return resolvePokemonMegaForm(basePokemonId, preferredVariant);
}

/**
 * Convenience helper resolving the active Mega `formId` using the shared per-node provider probe cache
 * and persisted dual-Mega variant map (returning `null` when normal form should be shown).
 */
export function resolveActiveAgentMegaFormId(
  agent: MegaResolvableAgent | null | undefined,
  options?: {
    availableProviders?: readonly SharedProviderProbeInfo[] | null;
    megaVariantMap?: MegaVariantMap | null;
    selfPeerId?: string;
  },
): number | null {
  if (!agent) return null;
  const normNode = normalizePeerId(agent.nodeId, options?.selfPeerId);
  const providers = options?.availableProviders ?? getNodeProviderProbes(normNode);
  const variantMap = options?.megaVariantMap ?? getMegaVariantMapSnapshot();
  const preferred = agent.id ? variantMap[getMegaVariantKey(normNode, agent.id, options?.selfPeerId)] : undefined;
  return resolveActiveAgentMegaForm(agent, providers, preferred)?.formId ?? null;
}

/**
 * Authoritative full-site display avatar resolver combining Mega/Primal evolution and Shiny form toggles:
 * - Active Shiny Mega (e.g. Shiny Mega Rayquaza -> `30079`)
 * - Active Mega / Primal (e.g. Mega Rayquaza -> `10079`)
 * - Active Base Shiny (e.g. Shiny Rayquaza -> `20384`)
 * - Returns `null` when the base Pokédex sprite should be displayed unchanged.
 */
export function resolveActiveAgentDisplayAvatarId(
  agent: MegaResolvableAgent | null | undefined,
  options?: {
    availableProviders?: readonly SharedProviderProbeInfo[] | null;
    megaVariantMap?: MegaVariantMap | null;
    shinyVariantMap?: ShinyVariantMap | null;
    selfPeerId?: string;
  },
): number | null {
  if (!agent || agent.status === 'archived') return null;
  const basePokemonId = agent.avatarPokemonId;
  if (typeof basePokemonId !== 'number' || !Number.isInteger(basePokemonId)) return null;

  const normNode = normalizePeerId(agent.nodeId, options?.selfPeerId);
  const activeMegaFormId = resolveActiveAgentMegaFormId(agent, {
    availableProviders: options?.availableProviders,
    megaVariantMap: options?.megaVariantMap,
    selfPeerId: options?.selfPeerId,
  });

  const shinyMap = options?.shinyVariantMap ?? getShinyVariantMapSnapshot();
  const key = agent.id ? getMegaVariantKey(normNode, agent.id, options?.selfPeerId) : '';
  const isShiny = Boolean(key && shinyMap[key] === 'shiny' && hasPokemonShinyForm(basePokemonId));

  if (isShiny) {
    const shinyForm = resolvePokemonShinyForm(basePokemonId, activeMegaFormId);
    if (shinyForm) {
      return shinyForm.shinyId;
    }
  }
  return activeMegaFormId;
}
