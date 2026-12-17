import { POKEMON_CHINESE_NAMES } from '@shared/pokemonCatalog';
import { getPokemonEnglishName } from '@/modules/group-chat/pokemonEnglishNames';

export { POKEMON_CHINESE_NAMES };

/** Returns the official Simplified Chinese Pokédex name for #1–#1025, falling back to English name if out of range. */
export function getPokemonChineseName(id: number): string {
  if (Number.isInteger(id) && id >= 1 && id <= POKEMON_CHINESE_NAMES.length) {
    return POKEMON_CHINESE_NAMES[id - 1];
  }
  return getPokemonEnglishName(id);
}
