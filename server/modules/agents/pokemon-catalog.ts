/**
 * Read-only National Pokédex (#1-#1025) Simplified Chinese names, curated Easter-egg titles,
 * and region/generation metadata for server-side Agent persona generation.
 *
 * Chinese names and Easter-egg titles are sourced from `@shared/pokemonCatalog.js`.
 */

import {
  POKEMON_CHINESE_NAMES,
  POKEMON_EASTER_EGG_TITLES,
} from '@shared/pokemonCatalog.js';

export { POKEMON_CHINESE_NAMES, POKEMON_EASTER_EGG_TITLES };

export const POKEDEX_MIN_ID = 1;
export const POKEDEX_MAX_ID = 1025;

export type PokemonRegionInfo = {
  region: string;
  generation: number;
};

/** Returns true when `id` is a valid National Pokédex integer (#1-#1025). */
export function isValidPokemonId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id >= POKEDEX_MIN_ID && id <= POKEDEX_MAX_ID;
}

/** Formats a Pokédex ID as zero-padded 4-digit `#0007` / `#0493` / `#1025`. */
export function formatPokemonDexNumber(id: number): string {
  return `#${String(id).padStart(4, '0')}`;
}

/** Returns the official Simplified Chinese Pokédex name for #1-#1025, or null if out of range. */
export function getPokemonChineseName(id: unknown): string | null {
  if (!isValidPokemonId(id)) return null;
  return POKEMON_CHINESE_NAMES[id - 1] ?? null;
}

/** Returns the curated Easter-egg title for a Pokédex ID (#1-#1025), or null when none is configured. */
export function getPokemonEasterEggTitle(id: unknown): string | null {
  if (!isValidPokemonId(id)) return null;
  return POKEMON_EASTER_EGG_TITLES[id] ?? null;
}

/** Returns the canonical region and generation for a National Pokédex ID (#1-#1025). */
export function getPokemonRegionInfo(id: number): PokemonRegionInfo {
  if (id <= 151) return { region: '关都', generation: 1 };
  if (id <= 251) return { region: '城都', generation: 2 };
  if (id <= 386) return { region: '丰缘', generation: 3 };
  if (id <= 493) return { region: '神奥', generation: 4 };
  if (id <= 649) return { region: '合众', generation: 5 };
  if (id <= 721) return { region: '卡洛斯', generation: 6 };
  if (id <= 809) return { region: '阿罗拉', generation: 7 };
  if (id <= 905) return { region: '伽勒尔 / 洗翠', generation: 8 };
  return { region: '帕底亚', generation: 9 };
}
