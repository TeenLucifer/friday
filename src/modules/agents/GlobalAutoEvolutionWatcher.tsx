import { useCallback, useEffect, useMemo, useState } from 'react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import PokemonEvolutionModal from '@/modules/agents/PokemonEvolutionModal';
import {
  resolveAgentPokemonSpec,
  resolveAgentProgression,
  type AgentRecord,
  type PokemonEvolutionEdge,
} from '@/modules/agents/types';
import { useNodes } from '@/modules/nodes';
import { getMegaVariantKey, useShinyVariantMap } from '@/shared/megaVariantStore';
import { normalizePeerId } from '@/shared/nodeRouting';

/** Session-scoped deduplication key storing dismissed auto-evolution prompts. */
export const DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY = 'friday.v3.dismissedAutoEvolutions';

type ActiveAutoEvolution = {
  agent: AgentRecord;
  evolutions: PokemonEvolutionEdge[];
  dismissKey: string;
};

/**
 * Returns true when popping a global evolution confirmation modal would interrupt
 * a backgrounded tab or collide with an open modal/settings dialog/detail drawer.
 */
export function isAutoEvolutionBlockedByUi(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.hidden || document.visibilityState === 'hidden') return true;
  if (document.querySelector('[data-testid="settings-modal-dialog"]')) return true;
  if (document.querySelector('[data-friday-scrim="true"]')) return true;
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return true;
  return false;
}

/** Builds the canonical deduplication key `${nodeId}:${id}:${avatarPokemonId}:${level}`. */
export function buildAutoEvolutionDismissKey(
  agent: Pick<
    AgentRecord,
    | 'id'
    | 'nodeId'
    | 'name'
    | 'sessionId'
    | 'avatarPokemonId'
    | 'expTokens'
    | 'exp'
    | 'level'
    | 'currentLevelExp'
    | 'nextLevelExp'
    | 'levelProgressPct'
    | 'isMaxLevel'
    | 'everstone'
    | 'availableEvolutions'
  >,
): string {
  const progression = resolveAgentProgression(agent);
  const pokemonId = agent.avatarPokemonId ?? resolveAgentPokemonSpec(agent).id;
  return `${normalizePeerId(agent.nodeId)}:${agent.id}:${pokemonId}:${progression.level}`;
}

export function readDismissedAutoEvolutionKeys(): Set<string> {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return new Set();
    const raw = window.sessionStorage.getItem(DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

export function addDismissedAutoEvolutionKey(key: string): void {
  if (!key) return;
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return;
    const existing = readDismissedAutoEvolutionKeys();
    existing.add(key);
    window.sessionStorage.setItem(
      DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY,
      JSON.stringify(Array.from(existing)),
    );
  } catch {
    // Ignore sessionStorage unavailable / quota errors.
  }
}

/**
 * Global workspace watcher that opens an explicit evolution confirmation prompt
 * whenever any active team agent reaches an unlocked evolution threshold without Everstone,
 * deferring safely when the tab is hidden or another modal/drawer is open.
 */
export default function GlobalAutoEvolutionWatcher() {
  const agentsCtx = useAgentsOptional();
  const nodesCtx = useNodes();
  const shinyVariantMap = useShinyVariantMap();
  const [activeTarget, setActiveTarget] = useState<ActiveAutoEvolution | null>(null);
  const [handledKeys, setHandledKeys] = useState<Set<string>>(() => readDismissedAutoEvolutionKeys());
  const [uiReadyTick, setUiReadyTick] = useState(0);

  const agents = agentsCtx?.agents ?? [];

  const nextEligible = useMemo<ActiveAutoEvolution | null>(() => {
    if (agents.length === 0) return null;
    const storedDismissed = readDismissedAutoEvolutionKeys();
    for (const agent of agents) {
      if (agent.status === 'archived') continue;
      if (nodesCtx?.isNodeOffline?.(agent.nodeId)) continue;
      const progression = resolveAgentProgression(agent);
      if (progression.everstone || progression.availableEvolutions.length === 0) {
        continue;
      }
      const dismissKey = buildAutoEvolutionDismissKey(agent);
      if (handledKeys.has(dismissKey) || storedDismissed.has(dismissKey)) {
        continue;
      }
      return {
        agent,
        evolutions: progression.availableEvolutions,
        dismissKey,
      };
    }
    return null;
  }, [agents, handledKeys, nodesCtx]);

  useEffect(() => {
    if (activeTarget || !nextEligible) return undefined;

    if (!isAutoEvolutionBlockedByUi()) {
      setActiveTarget(nextEligible);
      return undefined;
    }

    const tryFlush = () => {
      if (!isAutoEvolutionBlockedByUi()) {
        setUiReadyTick((tick) => tick + 1);
      }
    };

    document.addEventListener('visibilitychange', tryFlush);
    window.addEventListener('focus', tryFlush);
    const pollId = window.setInterval(tryFlush, 800);

    return () => {
      document.removeEventListener('visibilitychange', tryFlush);
      window.removeEventListener('focus', tryFlush);
      window.clearInterval(pollId);
    };
  }, [activeTarget, nextEligible, uiReadyTick]);

  const handleCancel = useCallback(() => {
    if (!activeTarget) return;
    const key = activeTarget.dismissKey;
    addDismissedAutoEvolutionKey(key);
    setHandledKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, [activeTarget]);

  const handleEvolved = useCallback(() => {
    if (!activeTarget) return;
    const key = activeTarget.dismissKey;
    // Mark pre-evolution key handled in memory so a brief refresh lag cannot re-pop the old form.
    setHandledKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, [activeTarget]);

  const handleClose = useCallback(() => {
    setActiveTarget(null);
  }, []);

  if (!activeTarget) return null;

  const isTargetShiny =
    shinyVariantMap[getMegaVariantKey(activeTarget.agent.nodeId, activeTarget.agent.id)] === 'shiny';

  return (
    <PokemonEvolutionModal
      open
      autoTrigger
      isShiny={isTargetShiny}
      agent={activeTarget.agent}
      evolutions={activeTarget.evolutions}
      onCancel={handleCancel}
      onEvolved={handleEvolved}
      onClose={handleClose}
    />
  );
}
