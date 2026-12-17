import { useSyncExternalStore } from 'react';

import {
  resolveEffectiveAgentModelAndEffort,
  resolvePokemonMegaForm,
  type PokemonMegaForm,
  type PokemonMegaVariant,
} from '@shared/pokemonMega';
import { normalizePeerId } from '@/shared/nodeRouting';
import {
  findProviderProbe,
  getNodeProviderProbes,
  type SharedProviderProbeInfo,
} from '@/shared/providerProbesStore';

export const MEGA_VARIANT_STORAGE_KEY = 'friday.v3.agents.megaVariantByKey';

export type DualMegaVariant = 'x' | 'y';
export type MegaVariantMap = Readonly<Record<string, DualMegaVariant>>;

const EMPTY_VARIANT_MAP: MegaVariantMap = Object.freeze({});
const listeners = new Set<() => void>();

let cachedRaw: string | null | undefined = undefined;
let cachedMap: MegaVariantMap = EMPTY_VARIANT_MAP;
let storageListenerAttached = false;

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

function parseMegaVariantMap(raw: string | null): MegaVariantMap {
  if (!raw) return EMPTY_VARIANT_MAP;
  try {
    const parsed: unknown = JSON.parse(raw);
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
  } catch {
    return EMPTY_VARIANT_MAP;
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === 'undefined') return;
  storageListenerAttached = true;
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === MEGA_VARIANT_STORAGE_KEY) {
      cachedRaw = undefined;
      notifyListeners();
    }
  });
}

export function getMegaVariantMapSnapshot(): MegaVariantMap {
  const raw = readRawFromStorage();
  if (raw === cachedRaw) {
    return cachedMap;
  }
  cachedRaw = raw;
  cachedMap = parseMegaVariantMap(raw);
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
  const keys = Object.keys(nextMap);
  const frozen: MegaVariantMap = keys.length > 0 ? Object.freeze({ ...nextMap }) : EMPTY_VARIANT_MAP;
  const serialized = keys.length > 0 ? JSON.stringify(frozen) : null;
  cachedRaw = serialized;
  cachedMap = frozen;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      if (serialized === null && typeof window.localStorage.removeItem === 'function') {
        window.localStorage.removeItem(MEGA_VARIANT_STORAGE_KEY);
      } else if (serialized !== null) {
        window.localStorage.setItem(MEGA_VARIANT_STORAGE_KEY, serialized);
      }
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
  notifyListeners();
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

/** Test-only helper to reset in-memory cached state after clearing `localStorage`. */
export function __resetMegaVariantStoreForTests(): void {
  cachedRaw = undefined;
  cachedMap = EMPTY_VARIANT_MAP;
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.removeItem === 'function') {
      window.localStorage.removeItem(MEGA_VARIANT_STORAGE_KEY);
    }
  } catch {
    // Ignore test environment storage errors.
  }
  notifyListeners();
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
