export type GymBadgeRegionKey =
  | 'kanto'
  | 'johto'
  | 'hoenn'
  | 'sinnoh'
  | 'unova'
  | 'kalos'
  | 'alola'
  | 'galar'
  | 'paldea';

export type KantoGymBadgeKey =
  | 'boulder'
  | 'cascade'
  | 'thunder'
  | 'rainbow'
  | 'soul'
  | 'marsh'
  | 'volcano'
  | 'earth';

export type JohtoGymBadgeKey =
  | 'zephyr'
  | 'hive'
  | 'plain'
  | 'fog'
  | 'storm'
  | 'mineral'
  | 'glacier'
  | 'rising';

export type HoennGymBadgeKey =
  | 'stone'
  | 'knuckle'
  | 'dynamo'
  | 'heat'
  | 'balance'
  | 'feather'
  | 'mind'
  | 'rain';

export type SinnohGymBadgeKey =
  | 'coal'
  | 'forest'
  | 'cobble'
  | 'fen'
  | 'relic'
  | 'mine'
  | 'icicle'
  | 'beacon';

export type UnovaGymBadgeKey =
  | 'trio'
  | 'basic'
  | 'insect'
  | 'bolt'
  | 'quake'
  | 'jet'
  | 'freeze'
  | 'legend'
  | 'toxic'
  | 'wave';

export type KalosGymBadgeKey =
  | 'bug'
  | 'cliff'
  | 'rumble'
  | 'plant'
  | 'voltage'
  | 'fairy'
  | 'psychic'
  | 'iceberg';

export type AlolaGymBadgeKey =
  | 'alola-melemele'
  | 'alola-akala'
  | 'alola-ulaula'
  | 'alola-poni';

export type GalarGymBadgeKey =
  | 'galar-grass'
  | 'galar-water'
  | 'galar-fire'
  | 'galar-fighting'
  | 'galar-ghost'
  | 'galar-fairy'
  | 'galar-rock'
  | 'galar-ice'
  | 'galar-dark'
  | 'galar-dragon';

export type PaldeaGymBadgeKey =
  | 'paldea-bug'
  | 'paldea-grass'
  | 'paldea-electric'
  | 'paldea-water'
  | 'paldea-normal'
  | 'paldea-ghost'
  | 'paldea-psychic'
  | 'paldea-ice'
  | 'paldea-rock'
  | 'paldea-flying'
  | 'paldea-steel'
  | 'paldea-ground'
  | 'paldea-dragon'
  | 'paldea-dark'
  | 'paldea-fire'
  | 'paldea-poison'
  | 'paldea-fairy'
  | 'paldea-fighting';

export type GymBadgeKey =
  | KantoGymBadgeKey
  | JohtoGymBadgeKey
  | HoennGymBadgeKey
  | SinnohGymBadgeKey
  | UnovaGymBadgeKey
  | KalosGymBadgeKey
  | AlolaGymBadgeKey
  | GalarGymBadgeKey
  | PaldeaGymBadgeKey;

export type ProjectBadgeKey = GymBadgeKey | 'league';

export type ProjectBadgeId = `badge:${ProjectBadgeKey}`;

export type GymBadgeOption = {
  value: `badge:${GymBadgeKey}`;
  key: GymBadgeKey;
  label: string;
  region: GymBadgeRegionKey;
  /** Local cached official badge PNG path under `/avatars/badges/<key>.png`. */
  src: string;
};

export type GymBadgeRegionGroup = {
  key: GymBadgeRegionKey;
  label: string;
  generation: string;
  badges: readonly GymBadgeOption[];
};

function makeBadge<K extends GymBadgeKey>(
  region: GymBadgeRegionKey,
  key: K,
  label: string,
): GymBadgeOption {
  return {
    value: `badge:${key}`,
    key,
    label,
    region,
    src: `/avatars/badges/${key}.png`,
  };
}

/** Classic 8 Kanto Gym Badges — also used for deterministic default hashing on uncustomized projects. */
export const KANTO_GYM_BADGE_OPTIONS: readonly GymBadgeOption[] = [
  makeBadge('kanto', 'boulder', '灰色徽章'),
  makeBadge('kanto', 'cascade', '蓝色徽章'),
  makeBadge('kanto', 'thunder', '橙色徽章'),
  makeBadge('kanto', 'rainbow', '彩虹徽章'),
  makeBadge('kanto', 'soul', '粉红徽章'),
  makeBadge('kanto', 'marsh', '金色徽章'),
  makeBadge('kanto', 'volcano', '深红徽章'),
  makeBadge('kanto', 'earth', '绿色徽章'),
] as const;

/** All-generations Pokémon Gym Badges & Trial Z-Crystals (Gen 1 Kanto ～ Gen 9 Paldea, 82 total) grouped by region. */
export const GYM_BADGE_REGIONS: readonly GymBadgeRegionGroup[] = [
  {
    key: 'kanto',
    label: '关都',
    generation: 'Gen 1',
    badges: KANTO_GYM_BADGE_OPTIONS,
  },
  {
    key: 'johto',
    label: '城都',
    generation: 'Gen 2',
    badges: [
      makeBadge('johto', 'zephyr', '飞翼徽章'),
      makeBadge('johto', 'hive', '昆虫徽章'),
      makeBadge('johto', 'plain', '常规徽章'),
      makeBadge('johto', 'fog', '幻影徽章'),
      makeBadge('johto', 'storm', '打击徽章'),
      makeBadge('johto', 'mineral', '钢铁徽章'),
      makeBadge('johto', 'glacier', '冰雪徽章'),
      makeBadge('johto', 'rising', '升龙徽章'),
    ],
  },
  {
    key: 'hoenn',
    label: '丰缘',
    generation: 'Gen 3',
    badges: [
      makeBadge('hoenn', 'stone', '岩石徽章'),
      makeBadge('hoenn', 'knuckle', '拳击徽章'),
      makeBadge('hoenn', 'dynamo', '电力徽章'),
      makeBadge('hoenn', 'heat', '烈焰徽章'),
      makeBadge('hoenn', 'balance', '天秤徽章'),
      makeBadge('hoenn', 'feather', '白羽徽章'),
      makeBadge('hoenn', 'mind', '心灵徽章'),
      makeBadge('hoenn', 'rain', '雨滴徽章'),
    ],
  },
  {
    key: 'sinnoh',
    label: '神奥',
    generation: 'Gen 4',
    badges: [
      makeBadge('sinnoh', 'coal', '煤炭徽章'),
      makeBadge('sinnoh', 'forest', '森林徽章'),
      makeBadge('sinnoh', 'cobble', '铺石徽章'),
      makeBadge('sinnoh', 'fen', '湿地徽章'),
      makeBadge('sinnoh', 'relic', '遗迹徽章'),
      makeBadge('sinnoh', 'mine', '矿山徽章'),
      makeBadge('sinnoh', 'icicle', '冰河徽章'),
      makeBadge('sinnoh', 'beacon', '灯塔徽章'),
    ],
  },
  {
    key: 'unova',
    label: '合众',
    generation: 'Gen 5',
    badges: [
      makeBadge('unova', 'trio', '三元徽章'),
      makeBadge('unova', 'basic', '基础徽章'),
      makeBadge('unova', 'insect', '甲虫徽章'),
      makeBadge('unova', 'bolt', '伏特徽章'),
      makeBadge('unova', 'quake', '震动徽章'),
      makeBadge('unova', 'jet', '喷射徽章'),
      makeBadge('unova', 'freeze', '冰柱徽章'),
      makeBadge('unova', 'legend', '传说徽章'),
      makeBadge('unova', 'toxic', '毒烟徽章'),
      makeBadge('unova', 'wave', '海浪徽章'),
    ],
  },
  {
    key: 'kalos',
    label: '卡洛斯',
    generation: 'Gen 6',
    badges: [
      makeBadge('kalos', 'bug', '虫虫徽章'),
      makeBadge('kalos', 'cliff', '岩壁徽章'),
      makeBadge('kalos', 'rumble', '战斗徽章'),
      makeBadge('kalos', 'plant', '植物徽章'),
      makeBadge('kalos', 'voltage', '电压徽章'),
      makeBadge('kalos', 'fairy', '妖精徽章'),
      makeBadge('kalos', 'psychic', '超能徽章'),
      makeBadge('kalos', 'iceberg', '冰山徽章'),
    ],
  },
  {
    key: 'alola',
    label: '阿罗拉',
    generation: 'Gen 7',
    badges: [
      makeBadge('alola', 'alola-melemele', '美乐美乐·格斗Z'),
      makeBadge('alola', 'alola-akala', '阿卡拉·岩石Z'),
      makeBadge('alola', 'alola-ulaula', '乌拉乌拉·恶Z'),
      makeBadge('alola', 'alola-poni', '波尼·地面Z'),
    ],
  },
  {
    key: 'galar',
    label: '伽勒尔',
    generation: 'Gen 8',
    badges: [
      makeBadge('galar', 'galar-grass', '草之徽章'),
      makeBadge('galar', 'galar-water', '水之徽章'),
      makeBadge('galar', 'galar-fire', '火之徽章'),
      makeBadge('galar', 'galar-fighting', '格斗徽章'),
      makeBadge('galar', 'galar-ghost', '幽灵徽章'),
      makeBadge('galar', 'galar-fairy', '妖精徽章'),
      makeBadge('galar', 'galar-rock', '岩石徽章'),
      makeBadge('galar', 'galar-ice', '冰之徽章'),
      makeBadge('galar', 'galar-dark', '恶之徽章'),
      makeBadge('galar', 'galar-dragon', '龙之徽章'),
    ],
  },
  {
    key: 'paldea',
    label: '帕底亚',
    generation: 'Gen 9',
    badges: [
      makeBadge('paldea', 'paldea-bug', '虫徽章'),
      makeBadge('paldea', 'paldea-grass', '草徽章'),
      makeBadge('paldea', 'paldea-electric', '电徽章'),
      makeBadge('paldea', 'paldea-water', '水徽章'),
      makeBadge('paldea', 'paldea-normal', '一般徽章'),
      makeBadge('paldea', 'paldea-ghost', '幽灵徽章'),
      makeBadge('paldea', 'paldea-psychic', '超能力徽章'),
      makeBadge('paldea', 'paldea-ice', '冰徽章'),
      makeBadge('paldea', 'paldea-rock', '岩石徽章'),
      makeBadge('paldea', 'paldea-flying', '飞行徽章'),
      makeBadge('paldea', 'paldea-steel', '钢徽章'),
      makeBadge('paldea', 'paldea-ground', '地面徽章'),
      makeBadge('paldea', 'paldea-dragon', '龙徽章'),
      makeBadge('paldea', 'paldea-dark', '恶徽章'),
      makeBadge('paldea', 'paldea-fire', '火徽章'),
      makeBadge('paldea', 'paldea-poison', '毒徽章'),
      makeBadge('paldea', 'paldea-fairy', '妖精徽章'),
      makeBadge('paldea', 'paldea-fighting', '格斗徽章'),
    ],
  },
] as const;

/** Flat catalog of all 82 Gen 1 ～ Gen 9 Gym Badges & Z-Crystals. */
export const GYM_BADGE_OPTIONS: readonly GymBadgeOption[] = GYM_BADGE_REGIONS.flatMap(
  (region) => region.badges,
);

export const GYM_BADGE_BY_VALUE: ReadonlyMap<string, GymBadgeOption> = new Map(
  GYM_BADGE_OPTIONS.map((opt) => [opt.value, opt]),
);

export const GYM_BADGE_BY_KEY: ReadonlyMap<GymBadgeKey, GymBadgeOption> = new Map(
  GYM_BADGE_OPTIONS.map((opt) => [opt.key, opt]),
);

export const LEAGUE_BADGE_OPTION = {
  value: 'badge:league' as const,
  key: 'league' as const,
  label: '联盟徽章',
};

const KANTO_KEY_SET = new Set<string>(KANTO_GYM_BADGE_OPTIONS.map((opt) => opt.key));

export function isKantoGymBadgeKey(key: string): key is KantoGymBadgeKey {
  return KANTO_KEY_SET.has(key);
}

/** Returns the region containing a given `badge:<key>` value, defaulting to `'kanto'`. */
export function getGymBadgeRegionForValue(value?: string | null): GymBadgeRegionKey {
  const matched = value ? GYM_BADGE_BY_VALUE.get(value.trim()) : undefined;
  return matched?.region ?? 'kanto';
}
