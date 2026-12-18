import {
  AGENT_POKEMON_POOL,
  FRIDAY_POKEMON,
  getPokemonAvatarById,
  type PokemonAvatarSpec,
} from '@/modules/group-chat';
import {
  resolveActiveAgentDisplayAvatarId,
  type MegaVariantMap,
  type ShinyVariantMap,
} from '@/shared/megaVariantStore';

let cachedPokemonById: Map<number, PokemonAvatarSpec> | null = null;

function getPokemonByIdMap(): Map<number, PokemonAvatarSpec> {
  if (!cachedPokemonById) {
    const map = new Map<number, PokemonAvatarSpec>();
    if (FRIDAY_POKEMON?.id != null) {
      map.set(FRIDAY_POKEMON.id, FRIDAY_POKEMON);
    }
    if (Array.isArray(AGENT_POKEMON_POOL)) {
      for (const spec of AGENT_POKEMON_POOL) {
        map.set(spec.id, spec);
      }
    }
    cachedPokemonById = map;
  }
  return cachedPokemonById;
}

export function resolvePokemonSpecById(pokemonId: number | null | undefined): PokemonAvatarSpec | undefined {
  if (typeof pokemonId !== 'number' || !Number.isFinite(pokemonId)) return undefined;
  return getPokemonAvatarById(pokemonId) ?? getPokemonByIdMap().get(pokemonId);
}

/** Resolves an agent's active display Pokémon spec (honoring live Mega/Primal + Shiny forms for non-archived agents). */
export function resolveTaskAgentDisplaySpec(
  agent: {
    id?: string | null;
    nodeId?: string | null;
    provider?: string | null;
    model?: string | null;
    reasoningEffort?: string | null;
    avatarPokemonId?: number | null;
    status?: string | null;
  } | null | undefined,
  options?: {
    megaVariantMap?: MegaVariantMap;
    shinyVariantMap?: ShinyVariantMap;
    selfPeerId?: string;
  },
): PokemonAvatarSpec | undefined {
  if (!agent) return undefined;
  const displayId =
    agent.status === 'archived'
      ? agent.avatarPokemonId
      : resolveActiveAgentDisplayAvatarId(agent, options);
  return resolvePokemonSpecById(displayId ?? agent.avatarPokemonId);
}
