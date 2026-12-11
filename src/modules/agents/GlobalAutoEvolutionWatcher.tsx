import { useCallback, useEffect, useState } from 'react';

import { useAgentsOptional } from '@/modules/agents/AgentsContext';
import PokemonEvolutionModal from '@/modules/agents/PokemonEvolutionModal';
import {
  resolveAgentPokemonSpec,
  resolveAgentProgression,
  type AgentRecord,
  type PokemonEvolutionEdge,
} from '@/modules/agents/types';
import { useNodes } from '@/modules/nodes';
import { normalizePeerId } from '@/shared/nodeRouting';

/** Session-scoped deduplication key storing dismissed auto-evolution prompts. */
export const DISMISSED_AUTO_EVOLUTIONS_STORAGE_KEY = 'friday.v3.dismissedAutoEvolutions';

type ActiveAutoEvolution = {
  agent: AgentRecord;
  evolutions: PokemonEvolutionEdge[];
  dismissKey: string;
};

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
 * Global workspace watcher that automatically opens the authentic GBA evolution cutscene
 * whenever any active team agent reaches an unlocked evolution threshold without Everstone.
 */
export default function GlobalAutoEvolutionWatcher() {
  const agentsCtx = useAgentsOptional();
  const nodesCtx = useNodes();
  const [activeTarget, setActiveTarget] = useState<ActiveAutoEvolution | null>(null);
  const [handledKeys, setHandledKeys] = useState<Set<string>>(() => readDismissedAutoEvolutionKeys());

  const agents = agentsCtx?.agents ?? [];

  useEffect(() => {
    if (activeTarget) return;
    if (agents.length === 0) return;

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
      setActiveTarget({
        agent,
        evolutions: progression.availableEvolutions,
        dismissKey,
      });
      return;
    }
  }, [activeTarget, agents, handledKeys, nodesCtx]);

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

  return (
    <PokemonEvolutionModal
      open
      autoTrigger
      agent={activeTarget.agent}
      evolutions={activeTarget.evolutions}
      onCancel={handleCancel}
      onEvolved={handleEvolved}
      onClose={handleClose}
    />
  );
}
