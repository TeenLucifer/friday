/**
 * Single source of truth for the 50 official Mega Evolution (48) + Primal Reversion (2)
 * forms, reasoning-tier max-level detection, and effective agent model/effort resolution.
 *
 * Shared identically between server (`@shared/pokemonMega.js`) and client (`@shared/pokemonMega`).
 */

import { POKEMON_CHINESE_NAMES } from './pokemonCatalog.js';

export type PokemonMegaVariant = 'default' | 'x' | 'y';

export type PokemonMegaKind = 'mega' | 'primal';

export type PokemonMegaForm = {
  readonly basePokemonId: number;
  readonly formId: number;
  readonly variant: PokemonMegaVariant;
  readonly kind: PokemonMegaKind;
  readonly chineseName: string;
  readonly englishName: string;
  readonly types: readonly string[];
  readonly ability: string;
};

export type ReasoningTierModelOption = {
  readonly id: string;
  readonly label?: string;
  readonly defaultReasoningEffort?: string | null;
  readonly supportedReasoningEfforts?: readonly string[];
};

export type IsMaxReasoningTierInput = {
  readonly model?: string | null;
  readonly reasoningEffort?: string | null;
  readonly supportedReasoningEfforts?: readonly string[] | null;
  readonly providerModels?: readonly ReasoningTierModelOption[] | null;
};

export type ResolveEffectiveAgentModelAndEffortInput = {
  readonly agentModel?: string | null;
  readonly agentReasoningEffort?: string | null;
  readonly providerDefaultModel?: string | null;
  readonly providerDefaultReasoningEffort?: string | null;
  readonly models?: readonly ReasoningTierModelOption[] | null;
};

export type EffectiveAgentModelAndEffort = {
  readonly model: string | null;
  readonly modelLabel: string | null;
  readonly reasoningEffort: string | null;
  readonly supportedReasoningEfforts: readonly string[];
  readonly isMaxTier: boolean;
};

/**
 * All 50 official Mega Evolution (48) + Primal Reversion (2: Kyogre 10077, Groudon 10078)
 * forms, sorted by National Pokédex `basePokemonId` then `formId`.
 * Localized zh-Hans names, types, and abilities match official PokeAPI zh-Hans data.
 */
export const POKEMON_MEGA_FORMS: readonly PokemonMegaForm[] = [
  {
    basePokemonId: 3,
    formId: 10033,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级妙蛙花',
    englishName: 'Mega Venusaur',
    types: ['草', '毒'],
    ability: '厚脂肪',
  },
  {
    basePokemonId: 6,
    formId: 10034,
    variant: 'x',
    kind: 'mega',
    chineseName: '超级喷火龙 X',
    englishName: 'Mega Charizard X',
    types: ['火', '龙'],
    ability: '硬爪',
  },
  {
    basePokemonId: 6,
    formId: 10035,
    variant: 'y',
    kind: 'mega',
    chineseName: '超级喷火龙 Y',
    englishName: 'Mega Charizard Y',
    types: ['火', '飞行'],
    ability: '日照',
  },
  {
    basePokemonId: 9,
    formId: 10036,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级水箭龟',
    englishName: 'Mega Blastoise',
    types: ['水'],
    ability: '超级发射器',
  },
  {
    basePokemonId: 15,
    formId: 10090,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级大针蜂',
    englishName: 'Mega Beedrill',
    types: ['虫', '毒'],
    ability: '适应力',
  },
  {
    basePokemonId: 18,
    formId: 10073,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级大比鸟',
    englishName: 'Mega Pidgeot',
    types: ['一般', '飞行'],
    ability: '无防守',
  },
  {
    basePokemonId: 65,
    formId: 10037,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级胡地',
    englishName: 'Mega Alakazam',
    types: ['超能力'],
    ability: '复制',
  },
  {
    basePokemonId: 80,
    formId: 10071,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级呆壳兽',
    englishName: 'Mega Slowbro',
    types: ['水', '超能力'],
    ability: '硬壳盔甲',
  },
  {
    basePokemonId: 94,
    formId: 10038,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级耿鬼',
    englishName: 'Mega Gengar',
    types: ['幽灵', '毒'],
    ability: '踩影',
  },
  {
    basePokemonId: 115,
    formId: 10039,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级袋兽',
    englishName: 'Mega Kangaskhan',
    types: ['一般'],
    ability: '亲子爱',
  },
  {
    basePokemonId: 127,
    formId: 10040,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级凯罗斯',
    englishName: 'Mega Pinsir',
    types: ['虫', '飞行'],
    ability: '飞行皮肤',
  },
  {
    basePokemonId: 130,
    formId: 10041,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级暴鲤龙',
    englishName: 'Mega Gyarados',
    types: ['水', '恶'],
    ability: '破格',
  },
  {
    basePokemonId: 142,
    formId: 10042,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级化石翼龙',
    englishName: 'Mega Aerodactyl',
    types: ['岩石', '飞行'],
    ability: '硬爪',
  },
  {
    basePokemonId: 150,
    formId: 10043,
    variant: 'x',
    kind: 'mega',
    chineseName: '超级超梦 X',
    englishName: 'Mega Mewtwo X',
    types: ['超能力', '格斗'],
    ability: '不屈之心',
  },
  {
    basePokemonId: 150,
    formId: 10044,
    variant: 'y',
    kind: 'mega',
    chineseName: '超级超梦 Y',
    englishName: 'Mega Mewtwo Y',
    types: ['超能力'],
    ability: '不眠',
  },
  {
    basePokemonId: 181,
    formId: 10045,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级电龙',
    englishName: 'Mega Ampharos',
    types: ['电', '龙'],
    ability: '破格',
  },
  {
    basePokemonId: 208,
    formId: 10072,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级大钢蛇',
    englishName: 'Mega Steelix',
    types: ['钢', '地面'],
    ability: '沙之力',
  },
  {
    basePokemonId: 212,
    formId: 10046,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级巨钳螳螂',
    englishName: 'Mega Scizor',
    types: ['虫', '钢'],
    ability: '技术高手',
  },
  {
    basePokemonId: 214,
    formId: 10047,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级赫拉克罗斯',
    englishName: 'Mega Heracross',
    types: ['虫', '格斗'],
    ability: '连续攻击',
  },
  {
    basePokemonId: 229,
    formId: 10048,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级黑鲁加',
    englishName: 'Mega Houndoom',
    types: ['恶', '火'],
    ability: '太阳之力',
  },
  {
    basePokemonId: 248,
    formId: 10049,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级班基拉斯',
    englishName: 'Mega Tyranitar',
    types: ['岩石', '恶'],
    ability: '扬沙',
  },
  {
    basePokemonId: 254,
    formId: 10065,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级蜥蜴王',
    englishName: 'Mega Sceptile',
    types: ['草', '龙'],
    ability: '避雷针',
  },
  {
    basePokemonId: 257,
    formId: 10050,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级火焰鸡',
    englishName: 'Mega Blaziken',
    types: ['火', '格斗'],
    ability: '加速',
  },
  {
    basePokemonId: 260,
    formId: 10064,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级巨沼怪',
    englishName: 'Mega Swampert',
    types: ['水', '地面'],
    ability: '悠游自如',
  },
  {
    basePokemonId: 282,
    formId: 10051,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级沙奈朵',
    englishName: 'Mega Gardevoir',
    types: ['超能力', '妖精'],
    ability: '妖精皮肤',
  },
  {
    basePokemonId: 302,
    formId: 10066,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级勾魂眼',
    englishName: 'Mega Sableye',
    types: ['恶', '幽灵'],
    ability: '魔法镜',
  },
  {
    basePokemonId: 303,
    formId: 10052,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级大嘴娃',
    englishName: 'Mega Mawile',
    types: ['钢', '妖精'],
    ability: '大力士',
  },
  {
    basePokemonId: 306,
    formId: 10053,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级波士可多拉',
    englishName: 'Mega Aggron',
    types: ['钢'],
    ability: '过滤',
  },
  {
    basePokemonId: 308,
    formId: 10054,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级恰雷姆',
    englishName: 'Mega Medicham',
    types: ['格斗', '超能力'],
    ability: '瑜伽之力',
  },
  {
    basePokemonId: 310,
    formId: 10055,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级雷电兽',
    englishName: 'Mega Manectric',
    types: ['电'],
    ability: '威吓',
  },
  {
    basePokemonId: 319,
    formId: 10070,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级巨牙鲨',
    englishName: 'Mega Sharpedo',
    types: ['水', '恶'],
    ability: '强壮之颚',
  },
  {
    basePokemonId: 323,
    formId: 10087,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级喷火驼',
    englishName: 'Mega Camerupt',
    types: ['火', '地面'],
    ability: '强行',
  },
  {
    basePokemonId: 334,
    formId: 10067,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级七夕青鸟',
    englishName: 'Mega Altaria',
    types: ['龙', '妖精'],
    ability: '妖精皮肤',
  },
  {
    basePokemonId: 354,
    formId: 10056,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级诅咒娃娃',
    englishName: 'Mega Banette',
    types: ['幽灵'],
    ability: '恶作剧之心',
  },
  {
    basePokemonId: 359,
    formId: 10057,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级阿勃梭鲁',
    englishName: 'Mega Absol',
    types: ['恶'],
    ability: '魔法镜',
  },
  {
    basePokemonId: 362,
    formId: 10074,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级冰鬼护',
    englishName: 'Mega Glalie',
    types: ['冰'],
    ability: '冰冻皮肤',
  },
  {
    basePokemonId: 373,
    formId: 10089,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级暴飞龙',
    englishName: 'Mega Salamence',
    types: ['龙', '飞行'],
    ability: '飞行皮肤',
  },
  {
    basePokemonId: 376,
    formId: 10076,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级巨金怪',
    englishName: 'Mega Metagross',
    types: ['钢', '超能力'],
    ability: '硬爪',
  },
  {
    basePokemonId: 380,
    formId: 10062,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级拉帝亚斯',
    englishName: 'Mega Latias',
    types: ['龙', '超能力'],
    ability: '飘浮',
  },
  {
    basePokemonId: 381,
    formId: 10063,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级拉帝欧斯',
    englishName: 'Mega Latios',
    types: ['龙', '超能力'],
    ability: '飘浮',
  },
  {
    basePokemonId: 382,
    formId: 10077,
    variant: 'default',
    kind: 'primal',
    chineseName: '原始盖欧卡',
    englishName: 'Primal Kyogre',
    types: ['水'],
    ability: '始源之海',
  },
  {
    basePokemonId: 383,
    formId: 10078,
    variant: 'default',
    kind: 'primal',
    chineseName: '原始固拉多',
    englishName: 'Primal Groudon',
    types: ['地面', '火'],
    ability: '终结之地',
  },
  {
    basePokemonId: 384,
    formId: 10079,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级烈空坐',
    englishName: 'Mega Rayquaza',
    types: ['龙', '飞行'],
    ability: '德尔塔气流',
  },
  {
    basePokemonId: 428,
    formId: 10088,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级长耳兔',
    englishName: 'Mega Lopunny',
    types: ['一般', '格斗'],
    ability: '胆量',
  },
  {
    basePokemonId: 445,
    formId: 10058,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级烈咬陆鲨',
    englishName: 'Mega Garchomp',
    types: ['龙', '地面'],
    ability: '沙之力',
  },
  {
    basePokemonId: 448,
    formId: 10059,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级路卡利欧',
    englishName: 'Mega Lucario',
    types: ['格斗', '钢'],
    ability: '适应力',
  },
  {
    basePokemonId: 460,
    formId: 10060,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级暴雪王',
    englishName: 'Mega Abomasnow',
    types: ['草', '冰'],
    ability: '降雪',
  },
  {
    basePokemonId: 475,
    formId: 10068,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级艾路雷朵',
    englishName: 'Mega Gallade',
    types: ['超能力', '格斗'],
    ability: '精神力',
  },
  {
    basePokemonId: 531,
    formId: 10069,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级差不多娃娃',
    englishName: 'Mega Audino',
    types: ['一般', '妖精'],
    ability: '治愈之心',
  },
  {
    basePokemonId: 719,
    formId: 10075,
    variant: 'default',
    kind: 'mega',
    chineseName: '超级蒂安希',
    englishName: 'Mega Diancie',
    types: ['岩石', '妖精'],
    ability: '魔法镜',
  },
];

const MEGA_FORMS_BY_BASE_ID = new Map<number, PokemonMegaForm[]>();
const MEGA_FORM_BY_FORM_ID = new Map<number, PokemonMegaForm>();

for (const form of POKEMON_MEGA_FORMS) {
  MEGA_FORM_BY_FORM_ID.set(form.formId, form);
  const list = MEGA_FORMS_BY_BASE_ID.get(form.basePokemonId);
  if (list) {
    list.push(form);
  } else {
    MEGA_FORMS_BY_BASE_ID.set(form.basePokemonId, [form]);
  }
}

/** Default preferred Mega variant for dual-form species (Charizard -> X, Mewtwo -> Y). */
const DEFAULT_DUAL_MEGA_VARIANT: Readonly<Record<number, PokemonMegaVariant>> = {
  6: 'x',
  150: 'y',
};

const EMPTY_MEGA_FORMS: readonly PokemonMegaForm[] = [];

/** Returns all Mega/Primal forms available for a National Pokédex `basePokemonId`. */
export function getPokemonMegaForms(basePokemonId: number | null | undefined): readonly PokemonMegaForm[] {
  if (typeof basePokemonId !== 'number' || !Number.isInteger(basePokemonId)) {
    return EMPTY_MEGA_FORMS;
  }
  return MEGA_FORMS_BY_BASE_ID.get(basePokemonId) ?? EMPTY_MEGA_FORMS;
}

/** Looks up a Mega/Primal form directly by its PokeAPI `formId` (e.g. `10034`, `10077`). */
export function getPokemonMegaFormById(formId: number | null | undefined): PokemonMegaForm | null {
  if (typeof formId !== 'number' || !Number.isInteger(formId)) {
    return null;
  }
  return MEGA_FORM_BY_FORM_ID.get(formId) ?? null;
}

/** Returns `true` for species with dual X / Y Mega evolutions (Charizard #6, Mewtwo #150). */
export function hasDualMegaForms(basePokemonId: number | null | undefined): boolean {
  return getPokemonMegaForms(basePokemonId).length > 1;
}

/**
 * Resolves the active Mega/Primal form for `basePokemonId`.
 * Dual-form species honor `preferredVariant` (`'x'` / `'y'`) and default to
 * Charizard `#6 -> 'x'` (Mega Charizard X) and Mewtwo `#150 -> 'y'` (Mega Mewtwo Y).
 */
export function resolvePokemonMegaForm(
  basePokemonId: number | null | undefined,
  preferredVariant?: PokemonMegaVariant | null,
): PokemonMegaForm | null {
  const forms = getPokemonMegaForms(basePokemonId);
  if (forms.length === 0) return null;
  if (forms.length === 1) return forms[0]!;

  const normalizedVariant =
    preferredVariant === 'x' || preferredVariant === 'y'
      ? preferredVariant
      : (DEFAULT_DUAL_MEGA_VARIANT[basePokemonId as number] ?? forms[0]!.variant);
  return forms.find((item) => item.variant === normalizedVariant) ?? forms[0]!;
}

/** Supported color/shiny variant states for Pokémon shiny form toggling. */
export type PokemonShinyVariant = 'normal' | 'shiny';

/** Official Shiny form descriptor (covers all #1–#1025 base species and all 50 Mega/Primal forms). */
export type PokemonShinyForm = {
  /** National Pokédex ID of the base species (e.g. `384` for Rayquaza, `6` for Charizard). */
  basePokemonId: number;
  /**
   * Non-colliding synthetic avatar ID used across UI/avatar indices:
   * - Base shiny: `20000 + basePokemonId` (`20001..21025`, e.g. `20384`)
   * - Mega/Primal shiny: `20000 + megaFormId` (`30033..30090`, e.g. `30079`)
   */
  shinyId: number;
  /** Associated Mega/Primal `formId` when representing a shiny Mega/Primal form, or `null` for base shiny form. */
  megaFormId: number | null;
  /** Sprite file basename under `public/avatars/pokemon/` (e.g. `384-shiny.png`, `10079-shiny.png`). */
  spriteFile: string;
  chineseName: string;
  englishName: string;
};

/** Offset used to encode non-colliding synthetic shiny IDs (`20000 + baseOrMegaId`). */
export const SHINY_FORM_ID_OFFSET = 20000;

const SHINY_BASE_MIN_ID = 1;
const SHINY_BASE_MAX_ID = POKEMON_CHINESE_NAMES.length;

/** Special curated Chinese names for iconic shiny forms (defaults to `闪光${name}`). */
const CURATED_SHINY_CHINESE_NAMES: Readonly<Record<number, string>> = {
  384: '黑色烈空坐',
  10079: '黑色超级烈空坐',
};

/** Iconic black/obsidian shiny species/forms rendered with the Obsidian Black & Imperial Gold Hero Card theme. */
const OBSIDIAN_SHINY_BASE_IDS = new Set<number>([6, 197, 384, 658, 778, 823]);
const OBSIDIAN_SHINY_MEGA_IDS = new Set<number>([10035, 10040, 10051, 10077, 10078, 10079]);

/**
 * Curated highlight list (Rayquaza base + Mega) retained for backwards-compatible inspection;
 * full coverage spans all `#1–#1025` base species + all 50 Mega/Primal forms (`1,075` total).
 */
export const POKEMON_SHINY_FORMS: readonly PokemonShinyForm[] = [
  {
    basePokemonId: 384,
    shinyId: SHINY_FORM_ID_OFFSET + 384,
    megaFormId: null,
    spriteFile: '384-shiny.png',
    chineseName: '黑色烈空坐',
    englishName: 'Shiny Rayquaza',
  },
  {
    basePokemonId: 384,
    shinyId: SHINY_FORM_ID_OFFSET + 10079,
    megaFormId: 10079,
    spriteFile: '10079-shiny.png',
    chineseName: '黑色超级烈空坐',
    englishName: 'Shiny Mega Rayquaza',
  },
];

const SHINY_FORM_CACHE = new Map<number, PokemonShinyForm>();
for (const form of POKEMON_SHINY_FORMS) {
  SHINY_FORM_CACHE.set(form.shinyId, form);
}

/** Returns `true` when `basePokemonId` is a valid National Pokédex species (`#1–#1025`) with a shiny sprite. */
export function hasPokemonShinyForm(basePokemonId: number | null | undefined): boolean {
  if (typeof basePokemonId !== 'number' || !Number.isInteger(basePokemonId)) {
    return false;
  }
  return basePokemonId >= SHINY_BASE_MIN_ID && basePokemonId <= SHINY_BASE_MAX_ID;
}

/** Returns `true` when the active shiny species/form should use the Obsidian Black & Imperial Gold theme. */
export function isObsidianShinyForm(
  basePokemonId: number | null | undefined,
  megaFormId?: number | null,
): boolean {
  if (typeof megaFormId === 'number' && Number.isInteger(megaFormId)) {
    return OBSIDIAN_SHINY_MEGA_IDS.has(megaFormId);
  }
  if (typeof basePokemonId === 'number' && Number.isInteger(basePokemonId)) {
    return OBSIDIAN_SHINY_BASE_IDS.has(basePokemonId);
  }
  return false;
}

function buildBaseShinyForm(basePokemonId: number): PokemonShinyForm {
  const shinyId = SHINY_FORM_ID_OFFSET + basePokemonId;
  const cached = SHINY_FORM_CACHE.get(shinyId);
  if (cached) return cached;
  const baseZhName = POKEMON_CHINESE_NAMES[basePokemonId - 1] ?? `#${basePokemonId}`;
  const form: PokemonShinyForm = {
    basePokemonId,
    shinyId,
    megaFormId: null,
    spriteFile: `${basePokemonId}-shiny.png`,
    chineseName: CURATED_SHINY_CHINESE_NAMES[basePokemonId] ?? `闪光${baseZhName}`,
    englishName: `Shiny #${basePokemonId}`,
  };
  SHINY_FORM_CACHE.set(shinyId, form);
  return form;
}

function buildMegaShinyForm(mega: PokemonMegaForm): PokemonShinyForm {
  const shinyId = SHINY_FORM_ID_OFFSET + mega.formId;
  const cached = SHINY_FORM_CACHE.get(shinyId);
  if (cached) return cached;
  const form: PokemonShinyForm = {
    basePokemonId: mega.basePokemonId,
    shinyId,
    megaFormId: mega.formId,
    spriteFile: `${mega.formId}-shiny.png`,
    chineseName: CURATED_SHINY_CHINESE_NAMES[mega.formId] ?? `闪光${mega.chineseName}`,
    englishName: `Shiny ${mega.englishName}`,
  };
  SHINY_FORM_CACHE.set(shinyId, form);
  return form;
}

/** Looks up any shiny form directly by its synthetic `shinyId` (`20001..21025` or `30033..30090`). */
export function getPokemonShinyFormById(shinyId: number | null | undefined): PokemonShinyForm | null {
  if (typeof shinyId !== 'number' || !Number.isInteger(shinyId) || shinyId <= SHINY_FORM_ID_OFFSET) {
    return null;
  }
  const cached = SHINY_FORM_CACHE.get(shinyId);
  if (cached) return cached;

  const underlyingId = shinyId - SHINY_FORM_ID_OFFSET;
  if (hasPokemonShinyForm(underlyingId)) {
    return buildBaseShinyForm(underlyingId);
  }
  const mega = MEGA_FORM_BY_FORM_ID.get(underlyingId);
  if (mega) {
    return buildMegaShinyForm(mega);
  }
  return null;
}

/**
 * Resolves the official shiny form for any `(basePokemonId, megaFormId)` pair:
 * - When `megaFormId` is provided and belongs to `basePokemonId`, returns its shiny Mega/Primal form (`20000 + megaFormId`).
 * - Otherwise returns the base shiny form (`20000 + basePokemonId`).
 */
export function resolvePokemonShinyForm(
  basePokemonId: number | null | undefined,
  megaFormId?: number | null,
): PokemonShinyForm | null {
  if (!hasPokemonShinyForm(basePokemonId)) {
    return null;
  }
  const cleanBaseId = basePokemonId as number;
  if (typeof megaFormId === 'number' && Number.isInteger(megaFormId)) {
    const mega = MEGA_FORM_BY_FORM_ID.get(megaFormId);
    if (mega && mega.basePokemonId === cleanBaseId) {
      return buildMegaShinyForm(mega);
    }
    return null;
  }
  return buildBaseShinyForm(cleanBaseId);
}

/** Resolves any base Pokédex ID, Mega/Primal `formId`, or Shiny `shinyId` back to its base Pokédex ID. */
export function getBasePokemonIdForFormId(id: number | null | undefined): number | null {
  if (typeof id !== 'number' || !Number.isInteger(id)) {
    return null;
  }
  const mega = MEGA_FORM_BY_FORM_ID.get(id);
  if (mega) return mega.basePokemonId;
  const shiny = getPokemonShinyFormById(id);
  if (shiny) return shiny.basePokemonId;
  return id;
}

/** Canonical ascending order of reasoning effort tiers. */
const REASONING_EFFORT_RANK: Readonly<Record<string, number>> = {
  off: 0,
  none: 1,
  minimal: 2,
  low: 3,
  medium: 4,
  high: 5,
  xhigh: 6,
  max: 7,
};

const BAKED_EFFORT_SUFFIX_REGEX = /^(.*)-(off|none|minimal|low|medium|high|xhigh|max)$/i;
const BAKED_HIGH_TIER_SUFFIX_REGEX = /^(.*)-(high|xhigh|max)$/i;
const EXPLICIT_HIGH_LABEL_REGEX = /(?:\(|\[|\s)(?:high|xhigh|max|最高|高档)(?:\)|\]|$)/i;

function cleanNonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeEffortToken(value: string | null | undefined): string | null {
  const clean = cleanNonEmptyString(value);
  return clean ? clean.toLowerCase() : null;
}

function normalizeEffortList(efforts: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(efforts) || efforts.length === 0) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const raw of efforts) {
    const clean = normalizeEffortToken(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    result.push(clean);
  }
  return result;
}

function findProviderModel(
  modelId: string | null,
  models: readonly ReasoningTierModelOption[] | null | undefined,
): ReasoningTierModelOption | null {
  if (!modelId || !Array.isArray(models) || models.length === 0) return null;
  const exact = models.find((item) => item.id === modelId);
  if (exact) return exact;
  const lower = modelId.toLowerCase();
  return models.find((item) => item.id.toLowerCase() === lower) ?? null;
}

function pickHighestEffort(efforts: readonly string[]): string | null {
  if (efforts.length === 0) return null;
  const allKnown = efforts.every((effort) => effort in REASONING_EFFORT_RANK);
  if (allKnown) {
    let best = efforts[0]!;
    let bestRank = REASONING_EFFORT_RANK[best]!;
    for (let i = 1; i < efforts.length; i += 1) {
      const candidate = efforts[i]!;
      const rank = REASONING_EFFORT_RANK[candidate]!;
      if (rank > bestRank) {
        best = candidate;
        bestRank = rank;
      }
    }
    return best;
  }
  return efforts[efforts.length - 1]!;
}

/**
 * Determines whether the effective model + reasoning effort hits the maximum reasoning tier
 * (triggering Mega Evolution / Primal Reversion).
 *
 * Rules:
 * 1. When `>= 2` independent reasoning efforts exist, strictly matches the highest tier
 *    (ordered by `off < none < minimal < low < medium < high < xhigh < max`, falling back
 *    to the last element if unknown tiers exist).
 * 2. When only `1` effort exists, never falsely marks a single-tier default as max.
 * 3. When no independent effort tiers exist, only explicit `-high` / `-xhigh` / `-max`
 *    baked variants qualify—and when `providerModels` is supplied, requires no higher
 *    same-series sibling and either a lower same-series sibling, an explicit `-xhigh`/`-max`
 *    suffix, or an explicit high-tier label (e.g. `(High)` / `(Max)`).
 */
export function isMaxReasoningTier(input: IsMaxReasoningTierInput): boolean {
  const model = cleanNonEmptyString(input.model);
  let effort = normalizeEffortToken(input.reasoningEffort);
  let matchedModel = findProviderModel(model, input.providerModels);

  if (!matchedModel && model) {
    const bakedMatch = BAKED_EFFORT_SUFFIX_REGEX.exec(model);
    if (bakedMatch) {
      const baseMatched = findProviderModel(bakedMatch[1]!, input.providerModels);
      if (baseMatched && normalizeEffortList(baseMatched.supportedReasoningEfforts).length > 0) {
        matchedModel = baseMatched;
        effort = effort ?? bakedMatch[2]!.toLowerCase();
      }
    }
  }

  const effectiveEfforts =
    normalizeEffortList(input.supportedReasoningEfforts).length > 0
      ? normalizeEffortList(input.supportedReasoningEfforts)
      : normalizeEffortList(matchedModel?.supportedReasoningEfforts);

  if (effectiveEfforts.length >= 2) {
    if (!effort) return false;
    const maxEffort = pickHighestEffort(effectiveEfforts);
    return maxEffort !== null && effort === maxEffort;
  }

  if (effectiveEfforts.length === 1) {
    return false;
  }

  if (!model) return false;
  const highMatch = BAKED_HIGH_TIER_SUFFIX_REGEX.exec(model);
  if (!highMatch) return false;

  const stemLower = highMatch[1]!.toLowerCase();
  const bakedTier = highMatch[2]!.toLowerCase();
  const bakedRank = REASONING_EFFORT_RANK[bakedTier] ?? 0;

  if (!Array.isArray(input.providerModels) || input.providerModels.length === 0) {
    return true;
  }

  let hasLowerSibling = false;
  let hasHigherSibling = false;

  for (const candidate of input.providerModels) {
    const candidateId = cleanNonEmptyString(candidate.id);
    if (!candidateId) continue;
    const candidateLower = candidateId.toLowerCase();
    if (candidateLower === model.toLowerCase()) continue;

    if (candidateLower === stemLower) {
      // Bare base variant (e.g. `foo` alongside `foo-high`) counts as a lower sibling.
      hasLowerSibling = true;
      continue;
    }

    const siblingMatch = BAKED_EFFORT_SUFFIX_REGEX.exec(candidateId);
    if (!siblingMatch || siblingMatch[1]!.toLowerCase() !== stemLower) continue;

    const siblingRank = REASONING_EFFORT_RANK[siblingMatch[2]!.toLowerCase()] ?? -1;
    if (siblingRank > bakedRank) {
      hasHigherSibling = true;
    } else if (siblingRank >= 0 && siblingRank < bakedRank) {
      hasLowerSibling = true;
    }
  }

  if (hasHigherSibling) return false;
  if (hasLowerSibling) return true;
  if (bakedTier === 'xhigh' || bakedTier === 'max') return true;

  const label = cleanNonEmptyString(matchedModel?.label);
  return Boolean(label && EXPLICIT_HIGH_LABEL_REGEX.test(label));
}

/**
 * Resolves an Agent's effective model, reasoning effort, supported effort list, and max-tier
 * flag, automatically filling legacy `null` values from the provider's real probed defaults
 * and normalizing legacy baked-suffix model IDs (e.g. `gemini-4-neon-high`) when the provider
 * catalog has aggregated them into a base family (`gemini-4-neon`).
 */
export function resolveEffectiveAgentModelAndEffort(
  input: ResolveEffectiveAgentModelAndEffortInput,
): EffectiveAgentModelAndEffort {
  const models = input.models ?? null;
  const explicitAgentModel = cleanNonEmptyString(input.agentModel);
  const providerDefaultModel = cleanNonEmptyString(input.providerDefaultModel);
  const firstProbedModel = cleanNonEmptyString(models?.[0]?.id);

  const rawEffectiveModel = explicitAgentModel ?? providerDefaultModel ?? firstProbedModel ?? null;
  let effectiveModel = rawEffectiveModel;
  let matchedModel = findProviderModel(rawEffectiveModel, models);
  let inferredSuffixEffort: string | null = null;

  // Seamless legacy compatibility: if DB still holds a baked-suffix model ID (e.g. `gemini-4-neon-high`)
  // while the provider catalog is now aggregated by base family (`gemini-4-neon`), normalize both model & effort.
  if (!matchedModel && rawEffectiveModel) {
    const bakedMatch = BAKED_EFFORT_SUFFIX_REGEX.exec(rawEffectiveModel);
    if (bakedMatch) {
      const baseMatched = findProviderModel(bakedMatch[1]!, models);
      if (baseMatched && normalizeEffortList(baseMatched.supportedReasoningEfforts).length > 0) {
        effectiveModel = baseMatched.id;
        matchedModel = baseMatched;
        inferredSuffixEffort = bakedMatch[2]!.toLowerCase();
      }
    }
  }

  const modelLabel = cleanNonEmptyString(matchedModel?.label) ?? effectiveModel;
  const supportedReasoningEfforts = normalizeEffortList(matchedModel?.supportedReasoningEfforts);

  const explicitAgentEffort = normalizeEffortToken(input.agentReasoningEffort);
  const providerDefaultEffort = normalizeEffortToken(input.providerDefaultReasoningEffort);
  const modelDefaultEffort = normalizeEffortToken(matchedModel?.defaultReasoningEffort);

  let effectiveEffort: string | null = null;
  if (matchedModel && supportedReasoningEfforts.length === 0) {
    // Model is known from the provider catalog and does not support independent effort levels.
    effectiveEffort = null;
  } else if (supportedReasoningEfforts.length > 0) {
    if (explicitAgentEffort) {
      effectiveEffort = explicitAgentEffort;
    } else if (inferredSuffixEffort) {
      effectiveEffort = inferredSuffixEffort;
    } else if (providerDefaultEffort && supportedReasoningEfforts.includes(providerDefaultEffort)) {
      effectiveEffort = providerDefaultEffort;
    } else if (modelDefaultEffort && supportedReasoningEfforts.includes(modelDefaultEffort)) {
      effectiveEffort = modelDefaultEffort;
    } else {
      effectiveEffort = null;
    }
  } else {
    // Model catalog not yet loaded / offline: preserve real configured effort without guessing.
    effectiveEffort = explicitAgentEffort ?? providerDefaultEffort ?? null;
  }

  const isMaxTier = isMaxReasoningTier({
    model: effectiveModel,
    reasoningEffort: effectiveEffort,
    supportedReasoningEfforts,
    providerModels: models,
  });

  return {
    model: effectiveModel,
    modelLabel,
    reasoningEffort: effectiveEffort,
    supportedReasoningEfforts,
    isMaxTier,
  };
}
