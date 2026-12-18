import { POKEMON_EASTER_EGG_TITLES } from '@shared/pokemonCatalog';
import { getPokemonMegaFormById, getPokemonShinyFormById } from '@shared/pokemonMega';
import { getPokemonChineseName } from '@/modules/group-chat/pokemonChineseNames';
import { getPokemonEnglishName } from '@/modules/group-chat/pokemonEnglishNames';
import { normalizePeerId } from '@/shared/nodeRouting';

export { POKEMON_EASTER_EGG_TITLES };

export type PokemonAvatarSpec = {
  id: number;
  name: string;
  englishName: string;
  src: string;
  bgClass: string;
  ringClass: string;
  fallbackTextClass: string;
};

type BackdropPalette = {
  bgClass: string;
  ringClass: string;
  fallbackTextClass: string;
};

const POKEMON_BACKDROP_PALETTES: readonly BackdropPalette[] = [
  {
    bgClass: 'bg-orange-400/15 dark:bg-orange-400/20',
    ringClass: 'ring-orange-400/40',
    fallbackTextClass: 'text-orange-700 dark:text-orange-300',
  },
  {
    bgClass: 'bg-emerald-400/15 dark:bg-emerald-400/20',
    ringClass: 'ring-emerald-400/40',
    fallbackTextClass: 'text-emerald-700 dark:text-emerald-300',
  },
  {
    bgClass: 'bg-sky-400/15 dark:bg-sky-400/20',
    ringClass: 'ring-sky-400/40',
    fallbackTextClass: 'text-sky-700 dark:text-sky-300',
  },
  {
    bgClass: 'bg-amber-500/15 dark:bg-amber-500/20',
    ringClass: 'ring-amber-500/35',
    fallbackTextClass: 'text-amber-800 dark:text-amber-200',
  },
  {
    bgClass: 'bg-violet-400/15 dark:bg-violet-400/20',
    ringClass: 'ring-violet-400/40',
    fallbackTextClass: 'text-violet-700 dark:text-violet-300',
  },
  {
    bgClass: 'bg-teal-500/15 dark:bg-teal-400/20',
    ringClass: 'ring-teal-500/35',
    fallbackTextClass: 'text-teal-700 dark:text-teal-300',
  },
  {
    bgClass: 'bg-yellow-400/15 dark:bg-yellow-400/20',
    ringClass: 'ring-yellow-400/40',
    fallbackTextClass: 'text-yellow-700 dark:text-yellow-300',
  },
  {
    bgClass: 'bg-pink-400/15 dark:bg-pink-400/20',
    ringClass: 'ring-pink-400/40',
    fallbackTextClass: 'text-pink-700 dark:text-pink-300',
  },
  {
    bgClass: 'bg-red-400/15 dark:bg-red-400/20',
    ringClass: 'ring-red-400/40',
    fallbackTextClass: 'text-red-700 dark:text-red-300',
  },
  {
    bgClass: 'bg-indigo-400/15 dark:bg-indigo-400/20',
    ringClass: 'ring-indigo-400/40',
    fallbackTextClass: 'text-indigo-700 dark:text-indigo-300',
  },
  {
    bgClass: 'bg-cyan-400/15 dark:bg-cyan-400/20',
    ringClass: 'ring-cyan-400/40',
    fallbackTextClass: 'text-cyan-700 dark:text-cyan-300',
  },
  {
    bgClass: 'bg-fuchsia-400/15 dark:bg-fuchsia-400/20',
    ringClass: 'ring-fuchsia-400/40',
    fallbackTextClass: 'text-fuchsia-700 dark:text-fuchsia-300',
  },
];

const CURATED_POKEMON_META: Readonly<Record<number, { name: string; paletteIndex: number }>> = {
  1: { name: '妙蛙种子', paletteIndex: 1 },
  3: { name: '妙蛙花', paletteIndex: 1 },
  4: { name: '小火龙', paletteIndex: 0 },
  6: { name: '喷火龙', paletteIndex: 8 },
  7: { name: '杰尼龟', paletteIndex: 2 },
  9: { name: '水箭龟', paletteIndex: 2 },
  25: { name: '皮卡丘', paletteIndex: 3 },
  38: { name: '九尾', paletteIndex: 6 },
  39: { name: '胖丁', paletteIndex: 7 },
  54: { name: '可达鸭', paletteIndex: 6 },
  59: { name: '风速狗', paletteIndex: 0 },
  79: { name: '呆呆兽', paletteIndex: 7 },
  94: { name: '耿鬼', paletteIndex: 4 },
  131: { name: '拉普拉斯', paletteIndex: 10 },
  133: { name: '伊布', paletteIndex: 3 },
  143: { name: '卡比兽', paletteIndex: 5 },
  149: { name: '快龙', paletteIndex: 3 },
  151: { name: '梦幻', paletteIndex: 11 },
  175: { name: '波克比', paletteIndex: 6 },
  197: { name: '月亮伊布', paletteIndex: 9 },
  282: { name: '沙奈朵', paletteIndex: 1 },
  445: { name: '烈咬陆鲨', paletteIndex: 9 },
  448: { name: '路卡利欧', paletteIndex: 9 },
  493: { name: '阿尔宙斯', paletteIndex: 3 },
  658: { name: '甲贺忍蛙', paletteIndex: 2 },
};

export const POKEDEX_MIN_ID = 1;
export const POKEDEX_MAX_ID = 1025;
export const USER_RESERVED_POKEMON_ID = 25;
export const FRIDAY_POKEMON_ID = 493;
export const USER_AVATAR_SRC = '/avatars/user-pikachu.jpg';

/** Returns true when `id` is a valid National Pokédex ID (#1-#1025), Mega/Primal form ID, or Shiny form ID. */
export function isValidPokemonOrMegaId(id?: number | null): id is number {
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    return false;
  }
  if (id >= POKEDEX_MIN_ID && id <= POKEDEX_MAX_ID) {
    return true;
  }
  return Boolean(getPokemonMegaFormById(id) || getPokemonShinyFormById(id));
}

/** Returns the curated Easter-egg title for a Pokédex ID (#1-#1025), Mega/Primal form ID, or Shiny form ID, or null when none is configured. */
export function getPokemonEasterEggTitle(pokemonId?: number | null): string | null {
  if (typeof pokemonId !== 'number' || !Number.isInteger(pokemonId)) {
    return null;
  }
  const direct = POKEMON_EASTER_EGG_TITLES[pokemonId];
  if (direct) return direct;
  const mega = getPokemonMegaFormById(pokemonId);
  if (mega) return POKEMON_EASTER_EGG_TITLES[mega.basePokemonId] ?? null;
  const shiny = getPokemonShinyFormById(pokemonId);
  return shiny ? (POKEMON_EASTER_EGG_TITLES[shiny.basePokemonId] ?? null) : null;
}

const RESERVED_POKEMON_IDS = new Set<number>([USER_RESERVED_POKEMON_ID, FRIDAY_POKEMON_ID]);

export const FRIDAY_POKEMON: PokemonAvatarSpec = {
  id: FRIDAY_POKEMON_ID,
  name: getPokemonChineseName(FRIDAY_POKEMON_ID),
  englishName: getPokemonEnglishName(FRIDAY_POKEMON_ID),
  src: `/avatars/pokemon/${FRIDAY_POKEMON_ID}.png`,
  bgClass: 'bg-amber-200/30 dark:bg-amber-300/20',
  ringClass: 'ring-amber-400/55',
  fallbackTextClass: 'text-amber-800 dark:text-amber-200',
};

function buildPokemonSpec(id: number): PokemonAvatarSpec {
  const curated = CURATED_POKEMON_META[id];
  const palette = POKEMON_BACKDROP_PALETTES[
    curated ? curated.paletteIndex : id % POKEMON_BACKDROP_PALETTES.length
  ];
  return {
    id,
    name: getPokemonChineseName(id),
    englishName: getPokemonEnglishName(id),
    src: `/avatars/pokemon/${id}.png`,
    bgClass: palette.bgClass,
    ringClass: palette.ringClass,
    fallbackTextClass: palette.fallbackTextClass,
  };
}

/** Full National Pokédex specs (#1–#1025, 1-indexed lookup cache) including Pikachu #25 and Arceus #493. */
const POKEMON_SPEC_BY_ID = new Map<number, PokemonAvatarSpec>(
  Array.from({ length: POKEDEX_MAX_ID - POKEDEX_MIN_ID + 1 }, (_, index) => {
    const id = POKEDEX_MIN_ID + index;
    return [id, id === FRIDAY_POKEMON_ID ? FRIDAY_POKEMON : buildPokemonSpec(id)] as const;
  }),
);

const MEGA_SPEC_BY_ID = new Map<number, PokemonAvatarSpec>();

/** Returns the deterministic PokemonAvatarSpec for an explicit Pokédex ID (#1–#1025) or Mega/Primal form ID, or null if invalid. */
export function getPokemonAvatarById(id?: number | null): PokemonAvatarSpec | null {
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    return null;
  }
  if (id >= POKEDEX_MIN_ID && id <= POKEDEX_MAX_ID) {
    return POKEMON_SPEC_BY_ID.get(id) ?? null;
  }
  const cachedMega = MEGA_SPEC_BY_ID.get(id);
  if (cachedMega) {
    return cachedMega;
  }
  const mega = getPokemonMegaFormById(id);
  if (mega) {
    const baseSpec = POKEMON_SPEC_BY_ID.get(mega.basePokemonId);
    const fallbackPalette =
      POKEMON_BACKDROP_PALETTES[mega.basePokemonId % POKEMON_BACKDROP_PALETTES.length];
    const megaSpec: PokemonAvatarSpec = {
      id: mega.formId,
      name: mega.chineseName,
      englishName: mega.englishName,
      src: `/avatars/pokemon/${mega.formId}.png`,
      bgClass: baseSpec?.bgClass ?? fallbackPalette.bgClass,
      ringClass: baseSpec?.ringClass ?? fallbackPalette.ringClass,
      fallbackTextClass: baseSpec?.fallbackTextClass ?? fallbackPalette.fallbackTextClass,
    };
    MEGA_SPEC_BY_ID.set(id, megaSpec);
    return megaSpec;
  }
  const shiny = getPokemonShinyFormById(id);
  if (!shiny) {
    return null;
  }
  const baseSpec = POKEMON_SPEC_BY_ID.get(shiny.basePokemonId);
  const shinyEnglishName =
    shiny.megaFormId === null && baseSpec?.englishName
      ? `Shiny ${baseSpec.englishName}`
      : shiny.englishName;
  const shinySpec: PokemonAvatarSpec = {
    id: shiny.shinyId,
    name: shiny.chineseName,
    englishName: shinyEnglishName,
    src: `/avatars/pokemon/${shiny.spriteFile}`,
    bgClass: 'bg-amber-400/15 dark:bg-amber-400/20',
    ringClass: 'ring-amber-400/55',
    fallbackTextClass: 'text-amber-800 dark:text-amber-200',
  };
  MEGA_SPEC_BY_ID.set(id, shinySpec);
  return shinySpec;
}

/** Full National Pokédex pool (#1–#1025 excluding boss Pikachu #25 and Friday Arceus #493) for deterministic agent avatars. */
export const AGENT_POKEMON_POOL: readonly PokemonAvatarSpec[] = Array.from(
  { length: POKEDEX_MAX_ID - POKEDEX_MIN_ID + 1 },
  (_, index) => POKEDEX_MIN_ID + index,
)
  .filter((id) => !RESERVED_POKEMON_IDS.has(id))
  .map((id) => POKEMON_SPEC_BY_ID.get(id)!);

/** Total local Pokémon sprites shipped under `public/avatars/pokemon/` (#1–#1025). */
export const POKEDEX_TOTAL_COUNT = POKEDEX_MAX_ID - POKEDEX_MIN_ID + 1;

/** Stable FNV-1a 32-bit hash so every `(nodeId, taskId)` maps deterministically to the same Pokémon. */
export function hashAvatarKey(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Resolves the canonical Pokémon avatar for an agent session or task.
 * - Whenever a valid `explicitPokemonId` (#1-#1025) is provided, it ALWAYS takes priority (including for `_friday` coordinators).
 * - Otherwise `_friday` defaults to Arceus (`#493`) as its fallback emblem.
 * - For all other tasks, when `sessionId` is present, hashes `(nodeId, sessionId)` so 1 session = 1
 *   dedicated Pokémon from the 1,023-Pokémon pool (excluding boss Pikachu `#25` and Arceus `#493`).
 * - Otherwise falls back to `(nodeId, taskId)` for task-level or unassigned records.
 */
export function getPokemonAvatarForTask(
  taskId?: string | null,
  nodeId?: string | null,
  fallbackLabel?: string | null,
  sessionId?: string | null,
  explicitPokemonId?: number | null,
): PokemonAvatarSpec {
  const explicitSpec = getPokemonAvatarById(explicitPokemonId);
  if (explicitSpec) {
    return explicitSpec;
  }
  const trimmedTask = taskId?.trim();
  if (trimmedTask === '_friday') {
    return FRIDAY_POKEMON;
  }
  const normalizedNode = normalizePeerId(nodeId);
  const trimmedSession = sessionId?.trim();
  const seed = trimmedSession
    ? `${normalizedNode}:session:${trimmedSession}`
    : trimmedTask
      ? `${normalizedNode}:${trimmedTask}`
      : `${normalizedNode}:${fallbackLabel?.trim() || 'agent'}`;
  const index = hashAvatarKey(seed) % AGENT_POKEMON_POOL.length;
  return AGENT_POKEMON_POOL[index];
}

/** Extracts a clean single-character fallback monogram when a sprite image fails to load. */
export function getAvatarFallbackInitial(label?: string | null): string {
  const trimmed = label?.trim();
  if (!trimmed) return 'A';
  return Array.from(trimmed)[0].toUpperCase();
}

export {
  PIXEL_BALL_BY_VALUE,
  PIXEL_BALL_OPTIONS,
  PIXEL_ITEM_BY_VALUE,
  PIXEL_ITEM_OPTIONS,
  PIXEL_STONE_BY_VALUE,
  PIXEL_STONE_OPTIONS,
  PIXEL_TYPE_BY_VALUE,
  PIXEL_TYPE_OPTIONS,
  TOTAL_NON_POKEMON_EMBLEM_COUNT,
  type PixelBallId,
  type PixelBallKey,
  type PixelBallOption,
  type PixelItemId,
  type PixelItemKey,
  type PixelItemOption,
  type PixelStoneId,
  type PixelStoneKey,
  type PixelStoneOption,
  type PixelTypeId,
  type PixelTypeKey,
  type PixelTypeOption,
  type ProjectEmblemCategoryKey,
} from '@/modules/group-chat/projectEmblems';
