import type { ReactElement } from 'react';

export type ProjectEmblemCategoryKey = 'balls' | 'stones' | 'types' | 'items';

export type PixelBallKey =
  | 'poke'
  | 'great'
  | 'ultra'
  | 'master'
  | 'premier'
  | 'luxury'
  | 'quick'
  | 'dusk'
  | 'timer'
  | 'dive'
  | 'nest'
  | 'repeat'
  | 'heal'
  | 'love'
  | 'moon'
  | 'fast'
  | 'heavy'
  | 'level'
  | 'lure'
  | 'friend'
  | 'beast'
  | 'dream';

export type PixelBallId = `ball:${PixelBallKey}`;

export type PixelStoneKey =
  | 'fire'
  | 'water'
  | 'thunder'
  | 'leaf'
  | 'moon'
  | 'sun'
  | 'shiny'
  | 'dusk'
  | 'dawn'
  | 'ice'
  | 'eviolite'
  | 'everstone'
  | 'keystone'
  | 'tera-orb';

export type PixelStoneId = `stone:${PixelStoneKey}`;

export type PixelTypeKey =
  | 'normal'
  | 'fire'
  | 'water'
  | 'grass'
  | 'electric'
  | 'ice'
  | 'fighting'
  | 'poison'
  | 'ground'
  | 'flying'
  | 'psychic'
  | 'bug'
  | 'rock'
  | 'ghost'
  | 'dragon'
  | 'dark'
  | 'steel'
  | 'fairy';

export type PixelTypeId = `type:${PixelTypeKey}`;

export type PixelItemKey =
  | 'rare-candy'
  | 'exp-share'
  | 'pokedex'
  | 'poke-flute'
  | 'oran-berry'
  | 'sitrus-berry'
  | 'potion'
  | 'lucky-egg'
  | 'leftovers'
  | 'silph-scope'
  | 'rainbow-wing'
  | 'gs-ball';

export type PixelItemId = `item:${PixelItemKey}`;

export type PixelBallOption = {
  value: PixelBallId;
  key: PixelBallKey;
  label: string;
  englishName: string;
  keywords?: string;
};

export type PixelStoneOption = {
  value: PixelStoneId;
  key: PixelStoneKey;
  label: string;
  englishName: string;
  keywords?: string;
};

export type PixelTypeOption = {
  value: PixelTypeId;
  key: PixelTypeKey;
  label: string;
  englishName: string;
  keywords?: string;
};

export type PixelItemOption = {
  value: PixelItemId;
  key: PixelItemKey;
  label: string;
  englishName: string;
  keywords?: string;
};

/** 22 crisp 16x16 pixel-art Poké Ball emblems (`ball:*`). */
export const PIXEL_BALL_OPTIONS: readonly PixelBallOption[] = [
  { value: 'ball:poke', key: 'poke', label: '精灵球', englishName: 'Poke Ball', keywords: '红白球 经典' },
  { value: 'ball:great', key: 'great', label: '超级球', englishName: 'Great Ball', keywords: '蓝红' },
  { value: 'ball:ultra', key: 'ultra', label: '高级球', englishName: 'Ultra Ball', keywords: '黑黄' },
  { value: 'ball:master', key: 'master', label: '大师球', englishName: 'Master Ball', keywords: '紫球 必中' },
  { value: 'ball:premier', key: 'premier', label: '纪念球', englishName: 'Premier Ball', keywords: '纯白 红腰带' },
  { value: 'ball:luxury', key: 'luxury', label: '豪华球', englishName: 'Luxury Ball', keywords: '黑金 亲密' },
  { value: 'ball:quick', key: 'quick', label: '先机球', englishName: 'Quick Ball', keywords: '蓝黄 首回合' },
  { value: 'ball:dusk', key: 'dusk', label: '黑暗球', englishName: 'Dusk Ball', keywords: '黑绿 夜晚 洞窟' },
  { value: 'ball:timer', key: 'timer', label: '计时球', englishName: 'Timer Ball', keywords: '黑白红 回合' },
  { value: 'ball:dive', key: 'dive', label: '潜水球', englishName: 'Dive Ball', keywords: '海蓝 水系' },
  { value: 'ball:nest', key: 'nest', label: '巢穴球', englishName: 'Nest Ball', keywords: '绿条纹' },
  { value: 'ball:repeat', key: 'repeat', label: '重复球', englishName: 'Repeat Ball', keywords: '红黄圈' },
  { value: 'ball:heal', key: 'heal', label: '治愈球', englishName: 'Heal Ball', keywords: '粉白 恢复' },
  { value: 'ball:love', key: 'love', label: '甜蜜球', englishName: 'Love Ball', keywords: '粉色 爱心 柑果球' },
  { value: 'ball:moon', key: 'moon', label: '月亮球', englishName: 'Moon Ball', keywords: '深蓝 弯月 柑果球' },
  { value: 'ball:fast', key: 'fast', label: '速度球', englishName: 'Fast Ball', keywords: '橙黄 闪电 柑果球' },
  { value: 'ball:heavy', key: 'heavy', label: '重量球', englishName: 'Heavy Ball', keywords: '灰蓝 铆钉 柑果球' },
  { value: 'ball:level', key: 'level', label: '等级球', englishName: 'Level Ball', keywords: '黄黑 红V 柑果球' },
  { value: 'ball:lure', key: 'lure', label: '诱饵球', englishName: 'Lure Ball', keywords: '蓝红 钓鱼 柑果球' },
  { value: 'ball:friend', key: 'friend', label: '友友球', englishName: 'Friend Ball', keywords: '翠绿 亲密度 柑果球' },
  { value: 'ball:beast', key: 'beast', label: '究极球', englishName: 'Beast Ball', keywords: '异兽 蓝金 科技' },
  { value: 'ball:dream', key: 'dream', label: '梦境球', englishName: 'Dream Ball', keywords: '粉紫 梦世界' },
] as const;

/** 14 crisp 16x16 pixel-art Evolution & Power Stone emblems (`stone:*`). */
export const PIXEL_STONE_OPTIONS: readonly PixelStoneOption[] = [
  { value: 'stone:fire', key: 'fire', label: '火之石', englishName: 'Fire Stone', keywords: '进化石 火焰' },
  { value: 'stone:water', key: 'water', label: '水之石', englishName: 'Water Stone', keywords: '进化石 水滴' },
  { value: 'stone:thunder', key: 'thunder', label: '雷之石', englishName: 'Thunder Stone', keywords: '进化石 闪电' },
  { value: 'stone:leaf', key: 'leaf', label: '叶之石', englishName: 'Leaf Stone', keywords: '进化石 树叶' },
  { value: 'stone:moon', key: 'moon', label: '月之石', englishName: 'Moon Stone', keywords: '进化石 月亮' },
  { value: 'stone:sun', key: 'sun', label: '日之石', englishName: 'Sun Stone', keywords: '进化石 太阳' },
  { value: 'stone:shiny', key: 'shiny', label: '光之石', englishName: 'Shiny Stone', keywords: '进化石 光辉' },
  { value: 'stone:dusk', key: 'dusk', label: '暗之石', englishName: 'Dusk Stone', keywords: '进化石 暗影' },
  { value: 'stone:dawn', key: 'dawn', label: '觉醒之石', englishName: 'Dawn Stone', keywords: '进化石 觉醒' },
  { value: 'stone:ice', key: 'ice', label: '冰之石', englishName: 'Ice Stone', keywords: '进化石 冰晶' },
  { value: 'stone:eviolite', key: 'eviolite', label: '进化奇石', englishName: 'Eviolite', keywords: '奇石 辉石 能量石' },
  { value: 'stone:everstone', key: 'everstone', label: '不变之石', englishName: 'Everstone', keywords: '原石 能量石' },
  { value: 'stone:keystone', key: 'keystone', label: '超级钥石', englishName: 'Key Stone', keywords: 'Mega 超级进化 能量石' },
  { value: 'stone:tera-orb', key: 'tera-orb', label: '太晶珠', englishName: 'Tera Orb', keywords: '太晶化 帕底亚 能量石' },
] as const;

/** 18 crisp 16x16 pixel-art Pokémon Type emblems (`type:*`). */
export const PIXEL_TYPE_OPTIONS: readonly PixelTypeOption[] = [
  { value: 'type:normal', key: 'normal', label: '一般属性', englishName: 'Normal', keywords: '普通' },
  { value: 'type:fire', key: 'fire', label: '火属性', englishName: 'Fire', keywords: '火焰' },
  { value: 'type:water', key: 'water', label: '水属性', englishName: 'Water', keywords: '水流' },
  { value: 'type:grass', key: 'grass', label: '草属性', englishName: 'Grass', keywords: '草木' },
  { value: 'type:electric', key: 'electric', label: '电属性', englishName: 'Electric', keywords: '雷电' },
  { value: 'type:ice', key: 'ice', label: '冰属性', englishName: 'Ice', keywords: '寒冰' },
  { value: 'type:fighting', key: 'fighting', label: '格斗属性', englishName: 'Fighting', keywords: '武道 拳' },
  { value: 'type:poison', key: 'poison', label: '毒属性', englishName: 'Poison', keywords: '剧毒' },
  { value: 'type:ground', key: 'ground', label: '地面属性', englishName: 'Ground', keywords: '大地' },
  { value: 'type:flying', key: 'flying', label: '飞行属性', englishName: 'Flying', keywords: '天空 羽翼' },
  { value: 'type:psychic', key: 'psychic', label: '超能力属性', englishName: 'Psychic', keywords: '超能 心灵' },
  { value: 'type:bug', key: 'bug', label: '虫属性', englishName: 'Bug', keywords: '昆虫' },
  { value: 'type:rock', key: 'rock', label: '岩石属性', englishName: 'Rock', keywords: '岩山' },
  { value: 'type:ghost', key: 'ghost', label: '幽灵属性', englishName: 'Ghost', keywords: '灵界' },
  { value: 'type:dragon', key: 'dragon', label: '龙属性', englishName: 'Dragon', keywords: '神龙' },
  { value: 'type:dark', key: 'dark', label: '恶属性', englishName: 'Dark', keywords: '暗黑' },
  { value: 'type:steel', key: 'steel', label: '钢属性', englishName: 'Steel', keywords: '钢铁 机械' },
  { value: 'type:fairy', key: 'fairy', label: '妖精属性', englishName: 'Fairy', keywords: '仙子' },
] as const;

/** 12 crisp 16x16 pixel-art Classic Adventure Items, Berries & Relics (`item:*`). */
export const PIXEL_ITEM_OPTIONS: readonly PixelItemOption[] = [
  { value: 'item:rare-candy', key: 'rare-candy', label: '神奇糖果', englishName: 'Rare Candy', keywords: '升级 道具' },
  { value: 'item:exp-share', key: 'exp-share', label: '学习装置', englishName: 'Exp. Share', keywords: '经验 道具' },
  { value: 'item:pokedex', key: 'pokedex', label: '宝可梦图鉴', englishName: 'Pokedex', keywords: '图鉴 道具' },
  { value: 'item:poke-flute', key: 'poke-flute', label: '宝可梦之笛', englishName: 'Poke Flute', keywords: '笛子 唤醒 道具' },
  { value: 'item:oran-berry', key: 'oran-berry', label: '橙橙果', englishName: 'Oran Berry', keywords: '树果 蓝果' },
  { value: 'item:sitrus-berry', key: 'sitrus-berry', label: '文柚果', englishName: 'Sitrus Berry', keywords: '树果 黄果' },
  { value: 'item:potion', key: 'potion', label: '伤药', englishName: 'Potion', keywords: '喷雾 恢复 道具' },
  { value: 'item:lucky-egg', key: 'lucky-egg', label: '幸运蛋', englishName: 'Lucky Egg', keywords: '经验 蛋 道具' },
  { value: 'item:leftovers', key: 'leftovers', label: '吃剩的东西', englishName: 'Leftovers', keywords: '剩饭 苹果 道具' },
  { value: 'item:silph-scope', key: 'silph-scope', label: '西尔佛观测镜', englishName: 'Silph Scope', keywords: '护目镜 幽灵 道具' },
  { value: 'item:rainbow-wing', key: 'rainbow-wing', label: '虹色之羽', englishName: 'Rainbow Wing', keywords: '凤王 羽毛 徽记' },
  { value: 'item:gs-ball', key: 'gs-ball', label: 'GS 球', englishName: 'GS Ball', keywords: '时拉比 金银 徽记' },
] as const;

export const PIXEL_BALL_BY_VALUE: ReadonlyMap<string, PixelBallOption> = new Map(
  PIXEL_BALL_OPTIONS.map((opt) => [opt.value, opt]),
);
export const PIXEL_STONE_BY_VALUE: ReadonlyMap<string, PixelStoneOption> = new Map(
  PIXEL_STONE_OPTIONS.map((opt) => [opt.value, opt]),
);
export const PIXEL_TYPE_BY_VALUE: ReadonlyMap<string, PixelTypeOption> = new Map(
  PIXEL_TYPE_OPTIONS.map((opt) => [opt.value, opt]),
);
export const PIXEL_ITEM_BY_VALUE: ReadonlyMap<string, PixelItemOption> = new Map(
  PIXEL_ITEM_OPTIONS.map((opt) => [opt.value, opt]),
);

// ---------------------------------------------------------------------------
// Shared 16x16 crispEdges pixel-art Poké Ball geometry (0..15 x 0..15)
// ---------------------------------------------------------------------------
const BALL_OUTLINE_PATH =
  'M5 0h6v1H5zM3 1h2v1H3zM11 1h2v1h-2zM2 2h1v1H2zM13 2h1v1h-1z'
  + 'M1 3h1v2H1zM14 3h1v2h-1zM0 5h1v6H0zM15 5h1v6h-1z'
  + 'M1 11h1v2H1zM14 11h1v2h-1zM2 13h1v1H2zM13 13h1v1h-1z'
  + 'M3 14h2v1H3zM11 14h2v1h-2zM5 15h6v1H5z';

const BALL_UPPER_DOME_PATH = 'M5 1h6v1H5zM3 2h10v1H3zM2 3h12v2H2zM1 5h14v2H1z';
const BALL_DOME_HIGHLIGHT_PATH = 'M6 1h3v1H6zM7 2h2v1H7z';
const BALL_BELT_PATH = 'M1 7h14v2H1zM7 6h2v1H7zM7 9h2v1H7z';
const BALL_LOWER_BASE_PATH = 'M1 9h14v2H1zM2 11h12v2H2zM3 13h10v1H3zM5 14h6v1H5z';
const BALL_LOWER_SHADE_PATH = 'M13 11h1v1h-1zM12 12h2v1h-2zM9 13h4v1H9zM5 14h6v1H5z';

const MASTER_BALL_SPOTS_PATH = 'M3 2h2v1H3zM11 2h2v1h-2zM2 3h3v1H2zM11 3h3v1h-3zM2 4h2v1H2zM12 4h2v1h-2z';
const MASTER_BALL_SPOTS_HIGHLIGHT_PATH = 'M3 2h1v1H3zM12 2h1v1h-1z';
const MASTER_BALL_M_EMBLEM_PATH = 'M5 2h1v4H5zM10 2h1v4h-1zM6 3h1v1H6zM9 3h1v1H9zM7 4h2v1H7z';
const POKE_BALL_GLINT_PATH = 'M4 2h2v1H4zM3 3h2v1H3zM3 4h1v1H3z';
const GREAT_BALL_STRIPES_PATH = 'M3 2h2v1H3zM11 2h2v1h-2zM2 3h3v1H2zM11 3h3v1h-3zM2 4h2v2H2zM12 4h2v2h-2z';
const GREAT_BALL_STRIPES_HIGHLIGHT_PATH = 'M3 2h1v1H3zM12 2h1v1h-1z';
const ULTRA_BALL_GOLD_BAND_PATH = 'M5 1h6v1H5zM4 2h2v5H4zM10 2h2v5h-2z';
const ULTRA_BALL_GOLD_HIGHLIGHT_PATH = 'M6 1h4v1H6zM4 2h1v2H4z';
const PREMIER_BALL_UPPER_SHADE_PATH = 'M13 5h2v2h-2zM12 3h2v2h-2z';

/** Renders any of the 22 crisp 16x16 integer-grid pixel-art Poké Balls (`ball:*`). */
export function renderPixelBallSvg(ballKey: PixelBallKey): ReactElement {
  switch (ballKey) {
    case 'master':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#7e22ce" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#a855f7" />
          <path d={MASTER_BALL_SPOTS_PATH} fill="#e11d8a" />
          <path d={MASTER_BALL_SPOTS_HIGHLIGHT_PATH} fill="#f472b6" />
          <path data-testid="master-ball-m-emblem" d={MASTER_BALL_M_EMBLEM_PATH} fill="#ffffff" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#181826" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
        </svg>
      );
    case 'poke':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#dc2626" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#ef4444" />
          <path d={POKE_BALL_GLINT_PATH} fill="#fca5a5" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#181826" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
        </svg>
      );
    case 'great':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#2563eb" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#60a5fa" />
          <path data-testid="great-ball-stripes" d={GREAT_BALL_STRIPES_PATH} fill="#dc2626" />
          <path d={GREAT_BALL_STRIPES_HIGHLIGHT_PATH} fill="#f87171" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#181826" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
        </svg>
      );
    case 'ultra':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#27273a" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#3f3f5c" />
          <path data-testid="ultra-ball-gold-band" d={ULTRA_BALL_GOLD_BAND_PATH} fill="#eab308" />
          <path d={ULTRA_BALL_GOLD_HIGHLIGHT_PATH} fill="#fde047" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#181826" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
        </svg>
      );
    case 'premier':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#ffffff" />
          <path d={PREMIER_BALL_UPPER_SHADE_PATH} fill="#e2e8f0" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#dc2626" />
          <rect x="7" y="7" width="2" height="2" fill="#ffffff" />
          <path d={BALL_OUTLINE_PATH} fill="#334155" />
        </svg>
      );
    case 'luxury':
      // Matte obsidian ball with gold-red regal trim and gold-ringed button.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#1e293b" />
          <path d={BALL_LOWER_BASE_PATH} fill="#1e293b" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#0f172a" />
          <path d="M5 1h6v1H5zM4 2h8v1H4z" fill="#eab308" />
          <path d="M5 2h6v1H5z" fill="#dc2626" />
          <path d="M1 6h14v1H1zM1 9h14v1H1z" fill="#facc15" />
          <path d="M1 7h14v2H1z" fill="#dc2626" />
          <rect x="6" y="6" width="4" height="4" fill="#eab308" />
          <rect x="7" y="7" width="2" height="2" fill="#fef9c3" />
          <path d={BALL_OUTLINE_PATH} fill="#09090b" />
        </svg>
      );
    case 'quick':
      // Vivid sky-blue ball with bright yellow X-cross stripes.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#0284c7" />
          <path d={BALL_LOWER_BASE_PATH} fill="#0369a1" />
          <path d="M6 1h4v2H6zM7 3h2v4H7zM2 5h12v2H2zM3 10h2v3H3zM11 10h2v3h-2zM7 11h2v3H7z" fill="#facc15" />
          <path d="M7 1h2v2H7zM4 5h2v1H4z" fill="#fef08a" />
          <path d={BALL_BELT_PATH} fill="#0f172a" />
          <rect x="7" y="7" width="2" height="2" fill="#fef08a" />
          <path d={BALL_OUTLINE_PATH} fill="#0c192c" />
        </svg>
      );
    case 'dusk':
      // Forest green & midnight black patches with crimson belt.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#15803d" />
          <path d="M2 3h4v3H2zM10 3h4v3h-4zM6 1h4v2H6z" fill="#18181b" />
          <path d="M4 2h2v1H4zM6 4h4v2H6z" fill="#22c55e" />
          <path d={BALL_LOWER_BASE_PATH} fill="#18181b" />
          <path d="M3 11h4v2H3zM10 10h3v2h-3z" fill="#166534" />
          <path d={BALL_BELT_PATH} fill="#dc2626" />
          <rect x="7" y="7" width="2" height="2" fill="#f97316" />
          <path d={BALL_OUTLINE_PATH} fill="#09090b" />
        </svg>
      );
    case 'timer':
      // White dome with black flank triangles and bold crimson top mohawk.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#f8fafc" />
          <path d="M1 4h4v3H1zM11 4h4v3h-4z" fill="#1e293b" />
          <path d="M6 1h4v4H6zM7 5h2v1H7z" fill="#dc2626" />
          <path d="M7 1h2v2H7z" fill="#f87171" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#1e293b" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#181826" />
        </svg>
      );
    case 'dive':
      // Ocean azure top, wave-foam cyan band, pale glacial lower half.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#0284c7" />
          <path d="M5 1h6v2H5zM3 3h10v1H3z" fill="#0369a1" />
          <path d="M2 5h12v2H2zM4 4h3v1H4zM9 4h3v1H9z" fill="#38bdf8" />
          <path d="M1 6h14v1H1z" fill="#e0f2fe" />
          <path d={BALL_LOWER_BASE_PATH} fill="#bae6fd" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#7dd3fc" />
          <path d={BALL_BELT_PATH} fill="#0c4a6e" />
          <rect x="7" y="7" width="2" height="2" fill="#f0f9ff" />
          <path d={BALL_OUTLINE_PATH} fill="#082f49" />
        </svg>
      );
    case 'nest':
      // Leaf-green dome with warm sandy-yellow nest bands.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#65a30d" />
          <path d="M3 2h10v1H3zM1 5h14v1H1z" fill="#facc15" />
          <path d="M5 3h6v1H5z" fill="#a16207" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#a3e635" />
          <path d={BALL_LOWER_BASE_PATH} fill="#fefce8" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#e2e8f0" />
          <path d={BALL_BELT_PATH} fill="#365314" />
          <rect x="7" y="7" width="2" height="2" fill="#fef9c3" />
          <path d={BALL_OUTLINE_PATH} fill="#1a2e05" />
        </svg>
      );
    case 'repeat':
      // Vermilion dome with black & golden concentric repeat rings.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#ea580c" />
          <path d="M2 3h12v1H2zM5 1h6v1H5z" fill="#18181b" />
          <path d="M3 4h10v2H3z" fill="#facc15" />
          <path d="M5 4h6v1H5z" fill="#18181b" />
          <path d="M6 5h4v1H6z" fill="#ef4444" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#18181b" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#181826" />
        </svg>
      );
    case 'heal':
      // Pastel pink ball with cheerful yellow & sky-blue heal ribbons.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#f472b6" />
          <path d="M5 1h6v2H5zM2 5h12v2H2z" fill="#fde047" />
          <path d="M6 2h4v2H6z" fill="#38bdf8" />
          <path d={BALL_LOWER_BASE_PATH} fill="#fbcfe8" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#f9a8d4" />
          <path d={BALL_BELT_PATH} fill="#0284c7" />
          <rect x="7" y="7" width="2" height="2" fill="#fef08a" />
          <path d={BALL_OUTLINE_PATH} fill="#831843" />
        </svg>
      );
    case 'love':
      // Rose-pink Apricorn ball featuring a crisp white pixel heart on the dome.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#ec4899" />
          <path d="M5 1h6v1H5z" fill="#f472b6" />
          <path d="M5 2h2v1H5zM9 2h2v1H9zM4 3h8v1H4zM5 4h6v1H5zM6 5h4v1H6zM7 6h2v1H7z" fill="#fff1f2" />
          <path d="M6 3h1v1H6zM9 3h1v1H9zM7 4h2v1H7z" fill="#f9a8d4" />
          <path d={BALL_LOWER_BASE_PATH} fill="#fff1f2" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#fbcfe8" />
          <path d={BALL_BELT_PATH} fill="#3b0764" />
          <rect x="7" y="7" width="2" height="2" fill="#ffffff" />
          <path d={BALL_OUTLINE_PATH} fill="#500724" />
        </svg>
      );
    case 'moon':
      // Deep midnight-indigo & teal dome with bright golden crescent moon.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#1e293b" />
          <path d="M1 4h4v3H1zM11 4h4v3h-4z" fill="#0d9488" />
          <path d="M6 2h4v1H6zM5 3h3v2H5zM6 5h4v1H6z" fill="#facc15" />
          <path d="M6 2h2v1H6zM5 3h2v1H5z" fill="#fef08a" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#0f172a" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#0f172a" />
        </svg>
      );
    case 'fast':
      // Fiery orange-red ball with vivid yellow lightning bolt accent.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#ef4444" />
          <path d="M1 5h14v2H1z" fill="#f97316" />
          <path d="M8 1h2v2H8zM6 3h4v1H6zM7 4h2v2H7zM2 4h3v1H2zM11 4h3v1h-3z" fill="#facc15" />
          <path d="M8 1h1v2H8zM7 4h1v1H7z" fill="#fef08a" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#1e1b2e" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#1e1b2e" />
        </svg>
      );
    case 'heavy':
      // Forged steel-slate dome with 3 cobalt-blue pixel weight rivets.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#64748b" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#94a3b8" />
          <rect x="6" y="2" width="4" height="2" fill="#2563eb" />
          <rect x="2" y="4" width="3" height="2" fill="#2563eb" />
          <rect x="11" y="4" width="3" height="2" fill="#2563eb" />
          <rect x="7" y="2" width="2" height="1" fill="#60a5fa" />
          <path d={BALL_LOWER_BASE_PATH} fill="#e2e8f0" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#94a3b8" />
          <path d={BALL_BELT_PATH} fill="#1e293b" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#0f172a" />
        </svg>
      );
    case 'level':
      // Gold & obsidian split dome crowned by a crimson V-chevron.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#eab308" />
          <path d="M5 1h6v3H5zM3 2h10v2H3z" fill="#1e293b" />
          <path d="M5 3h2v2H5zM9 3h2v2H9zM6 5h4v1H6zM7 6h2v1H7z" fill="#dc2626" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#1e293b" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#181826" />
        </svg>
      );
    case 'lure':
      // Cerulean sea-blue dome with twin red angler fin accents + gold center crest.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#0ea5e9" />
          <path d="M6 1h4v2H6zM7 3h2v2H7z" fill="#dc2626" />
          <path d="M2 4h3v2H2zM11 4h3v2h-3z" fill="#dc2626" />
          <rect x="7" y="4" width="2" height="2" fill="#facc15" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#1e293b" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#0c4a6e" />
        </svg>
      );
    case 'friend':
      // Vibrant emerald green Apricorn ball with red & gold friendship dots.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#16a34a" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#4ade80" />
          <rect x="7" y="2" width="2" height="2" fill="#dc2626" />
          <rect x="3" y="4" width="2" height="2" fill="#facc15" />
          <rect x="11" y="4" width="2" height="2" fill="#facc15" />
          <rect x="7" y="5" width="2" height="1" fill="#facc15" />
          <path d={BALL_LOWER_BASE_PATH} fill="#f8fafc" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#cbd5e1" />
          <path d={BALL_BELT_PATH} fill="#14532d" />
          <rect x="7" y="7" width="2" height="2" fill="#f8fafc" />
          <path d={BALL_OUTLINE_PATH} fill="#052e16" />
        </svg>
      );
    case 'beast':
      // Deep ultramarine tech-ball with golden mechanical prongs & glowing cyan core.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#1d4ed8" />
          <path d={BALL_LOWER_BASE_PATH} fill="#1e3a8a" />
          <path d="M2 3h3v2H2zM11 3h3v2h-3zM2 11h3v2H2zM11 11h3v2h-3zM6 1h4v2H6zM6 13h4v2H6z" fill="#facc15" />
          <path d="M1 7h14v2H1z" fill="#0f172a" />
          <rect x="6" y="6" width="4" height="4" fill="#38bdf8" />
          <rect x="7" y="7" width="2" height="2" fill="#e0f2fe" />
          <path d={BALL_OUTLINE_PATH} fill="#0f172a" />
        </svg>
      );
    case 'dream':
      // Soft pink-lavender dome with magenta cloud cap & powder-blue base.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#f472b6" />
          <path d="M5 1h6v2H5zM4 3h8v1H4z" fill="#db2777" />
          <path d="M2 5h12v2H2z" fill="#fbcfe8" />
          <path d={BALL_LOWER_BASE_PATH} fill="#e0f2fe" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#bae6fd" />
          <path d={BALL_BELT_PATH} fill="#701a75" />
          <rect x="7" y="7" width="2" height="2" fill="#fdf4ff" />
          <path d={BALL_OUTLINE_PATH} fill="#4a044e" />
        </svg>
      );
  }
}

// ---------------------------------------------------------------------------
// 14 Crisp 16x16 Pixel-Art Evolution & Power Stones (`stone:*`)
// ---------------------------------------------------------------------------
const GEM_OUTLINE_PATH =
  'M6 1h4v1H6zM4 2h2v1H4zM10 2h2v1h-2zM3 3h1v2H3zM12 3h1v2h-1z'
  + 'M2 5h1v6H2zM13 5h1v6h-1zM3 11h1v2H3zM12 11h1v2h-1z'
  + 'M4 13h2v1H4zM10 13h2v1h-2zM6 14h4v1H6z';
const GEM_FILL_PATH = 'M6 2h4v1H6zM4 3h8v2H4zM3 5h10v6H3zM4 11h8v2H4zM6 13h4v1H6z';

/** Renders any of the 14 crisp 16x16 integer-grid pixel-art Evolution & Power Stones (`stone:*`). */
export function renderPixelStoneSvg(stoneKey: PixelStoneKey): ReactElement {
  switch (stoneKey) {
    case 'fire':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#450a0a" />
          <path d={GEM_FILL_PATH} fill="#ea580c" />
          <path d="M6 2h4v2H6zM4 4h4v2H4z" fill="#fb923c" />
          <path d="M7 4h2v2H7zM6 6h4v4H6zM7 10h2v2H7z" fill="#dc2626" />
          <path d="M7 6h2v3H7zM6 8h1v2H6z" fill="#fde047" />
          <rect x="7" y="7" width="1" height="2" fill="#fef9c3" />
        </svg>
      );
    case 'water':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#0c4a6e" />
          <path d={GEM_FILL_PATH} fill="#0284c7" />
          <path d="M4 3h5v3H4zM3 6h3v3H3z" fill="#38bdf8" />
          <rect x="5" y="4" width="2" height="2" fill="#e0f2fe" />
          <rect x="8" y="8" width="3" height="3" fill="#7dd3fc" />
          <rect x="9" y="9" width="1" height="1" fill="#ffffff" />
          <path d="M10 6h3v5h-3zM6 12h6v1H6z" fill="#0369a1" />
        </svg>
      );
    case 'thunder':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#052e16" />
          <path d={GEM_FILL_PATH} fill="#0d9488" />
          <path d="M4 3h4v3H4z" fill="#2dd4bf" />
          <path d="M8 3h3v2H8zM6 5h4v2H6zM5 7h6v2H5zM7 9h3v2H7zM6 11h2v2H6z" fill="#facc15" />
          <path d="M8 4h2v1H8zM7 7h2v1H7z" fill="#fef9c3" />
        </svg>
      );
    case 'leaf':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#052e16" />
          <path d={GEM_FILL_PATH} fill="#22c55e" />
          <path d="M4 3h4v4H4z" fill="#86efac" />
          <path d="M10 4h1v2h-1zM9 6h1v2H9zM7 7h2v2H7zM6 9h2v2H6zM5 11h1v2H5z" fill="#14532d" />
          <path d="M8 5h1v1H8zM6 7h1v1H6zM9 9h2v1H9z" fill="#15803d" />
        </svg>
      );
    case 'moon':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#1e1b4b" />
          <path d={GEM_FILL_PATH} fill="#475569" />
          <path d="M4 3h8v4H4z" fill="#64748b" />
          <path d="M7 4h4v1H7zM5 5h3v4H5zM7 9h4v2H7zM6 10h2v1H6z" fill="#e2e8f0" />
          <path d="M6 5h2v2H6z" fill="#ffffff" />
          <path d="M9 6h3v3H9z" fill="#334155" />
        </svg>
      );
    case 'sun':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M7 0h2v2H7zM7 14h2v2H7zM0 7h2v2H0zM14 7h2v2h-2zM2 2h2v2H2zM12 2h2v2h-2zM2 12h2v2H2zM12 12h2v2h-2z" fill="#9a3412" />
          <path d="M5 2h6v1H5zM3 3h10v2H3zM2 5h12v6H2zM3 11h10v2H3zM5 13h6v1H5z" fill="#ea580c" />
          <path d="M5 4h6v8H5zM4 5h8v6H4z" fill="#f97316" />
          <path d="M6 6h4v4H6z" fill="#fde047" />
          <rect x="7" y="7" width="2" height="2" fill="#fef9c3" />
        </svg>
      );
    case 'shiny':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#713f12" />
          <path d={GEM_FILL_PATH} fill="#fde047" />
          <path d="M4 3h8v4H4z" fill="#fef08a" />
          <path d="M7 3h2v10H7zM3 7h10v2H3z" fill="#ffffff" />
          <rect x="6" y="6" width="4" height="4" fill="#fef9c3" />
          <path d="M10 10h3v2h-3zM6 13h4v1H6z" fill="#eab308" />
        </svg>
      );
    case 'dusk':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#09090b" />
          <path d={GEM_FILL_PATH} fill="#3b0764" />
          <path d="M4 3h5v4H4z" fill="#6b21a8" />
          <rect x="6" y="6" width="4" height="4" fill="#18181b" />
          <path d="M5 5h2v2H5zM9 9h2v2H9z" fill="#c084fc" />
          <rect x="7" y="7" width="2" height="2" fill="#a855f7" />
        </svg>
      );
    case 'dawn':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#164e63" />
          <path d={GEM_FILL_PATH} fill="#06b6d4" />
          <path d="M5 3h6v3H5zM4 6h8v4H4z" fill="#67e8f9" />
          <path d="M6 5h4v6H6z" fill="#ecfeff" />
          <rect x="7" y="7" width="2" height="2" fill="#0ea5e9" />
          <path d="M10 10h2v2h-2zM6 13h4v1H6z" fill="#0e7490" />
        </svg>
      );
    case 'ice':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#0c4a6e" />
          <path d={GEM_FILL_PATH} fill="#7dd3fc" />
          <path d="M4 3h5v3H4z" fill="#e0f2fe" />
          <path d="M7 3h2v10H7zM4 7h8v2H4zM5 5h2v2H5zM9 5h2v2H9zM5 9h2v2H5zM9 9h2v2H9z" fill="#ffffff" />
          <rect x="7" y="7" width="2" height="2" fill="#38bdf8" />
        </svg>
      );
    case 'eviolite':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={GEM_OUTLINE_PATH} fill="#4a044e" />
          <path d={GEM_FILL_PATH} fill="#c026d3" />
          <path d="M4 3h4v4H4z" fill="#f0abfc" />
          <path d="M6 5h4v6H6z" fill="#e879f9" />
          <rect x="7" y="6" width="2" height="3" fill="#fdf4ff" />
          <path d="M10 5h3v6h-3zM6 12h6v1H6z" fill="#86198f" />
        </svg>
      );
    case 'everstone':
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M5 2h6v1H5zM3 3h2v1H3zM11 3h2v1h-2zM2 4h1v2H2zM13 4h1v2h-1zM1 6h1v5H1zM14 6h1v5h-1zM2 11h2v1H2zM12 11h2v1h-2zM4 12h2v1H4zM10 12h2v1h-2zM6 13h4v1H6z" fill="#1e293b" />
          <path d="M5 3h6v1H5zM3 4h10v2H3zM2 6h12v5H2zM4 11h8v1H4zM6 12h4v1H6z" fill="#94a3b8" />
          <path d="M5 4h5v2H5zM3 6h4v2H3z" fill="#cbd5e1" />
          <rect x="5" y="5" width="2" height="1" fill="#f1f5f9" />
          <rect x="10" y="7" width="2" height="2" fill="#64748b" />
          <rect x="5" y="9" width="2" height="1" fill="#64748b" />
          <path d="M10 10h3v1h-3zM6 12h4v1H6z" fill="#475569" />
        </svg>
      );
    case 'keystone':
      // Mega Evolution Key Stone: iridescent pearl sphere with pixel DNA rainbow helix.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_OUTLINE_PATH} fill="#1e1b4b" />
          <path d="M5 1h6v1H5zM3 2h10v1H3zM2 3h12v2H2zM1 5h14v6H1zM2 11h12v2H2zM3 13h10v1H3zM5 14h6v1H5z" fill="#e0e7ff" />
          <path d="M4 3h8v10H4zM3 5h10v6H3z" fill="#c7d2fe" />
          <path d="M5 3h2v2H5zM9 3h2v2H9z" fill="#ec4899" />
          <path d="M6 5h4v2H6z" fill="#facc15" />
          <path d="M7 7h2v2H7z" fill="#22c55e" />
          <path d="M6 9h4v2H6z" fill="#06b6d4" />
          <path d="M5 11h2v2H5zM9 11h2v2H9z" fill="#8b5cf6" />
          <rect x="4" y="4" width="1" height="2" fill="#ffffff" />
        </svg>
      );
    case 'tera-orb':
      // Paldea Tera Orb: crystalline diamond prism orb with cyan-magenta crystal facets.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_OUTLINE_PATH} fill="#1e1b4b" />
          <path d="M5 1h6v1H5zM3 2h10v1H3zM2 3h12v2H2zM1 5h14v6H1zM2 11h12v2H2zM3 13h10v1H3zM5 14h6v1H5z" fill="#38bdf8" />
          <path d="M5 2h6v3H5zM3 5h4v5H3z" fill="#e0f2fe" />
          <path d="M9 5h4v5H9zM5 10h6v3H5z" fill="#a855f7" />
          <path d="M7 3h2v2H7zM5 5h6v6H5zM7 11h2v2H7z" fill="#f472b6" />
          <path d="M7 5h2v6H7zM5 7h6v2H5z" fill="#ffffff" />
          <rect x="7" y="7" width="2" height="2" fill="#fde047" />
        </svg>
      );
  }
}

// ---------------------------------------------------------------------------
// 18 Crisp 16x16 Pixel-Art Pokémon Type Icons (`type:*`)
// ---------------------------------------------------------------------------
const TYPE_TILE_OUTLINE =
  'M3 0h10v1H3zM1 1h2v1H1zM13 1h2v1h-2zM0 2h1v12H0zM15 2h1v12h-1z'
  + 'M1 14h2v1H1zM13 14h2v1h-2zM3 15h10v1H3z';
const TYPE_TILE_FILL = 'M3 1h10v1H3zM1 2h14v12H1zM3 14h10v1H3z';

function renderTypeTileFrame(bg: string, shade: string, border: string, glyph: ReactElement): ReactElement {
  return (
    <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
      <path d={TYPE_TILE_OUTLINE} fill={border} />
      <path d={TYPE_TILE_FILL} fill={bg} />
      <path d="M1 12h14v2H1zM3 14h10v1H3z" fill={shade} />
      {glyph}
    </svg>
  );
}

/** Renders any of the 18 crisp 16x16 integer-grid pixel-art Pokémon Type icons (`type:*`). */
export function renderPixelTypeSvg(typeKey: PixelTypeKey): ReactElement {
  switch (typeKey) {
    case 'normal':
      return renderTypeTileFrame('#94a3b8', '#64748b', '#334155', (
        <>
          <path d="M5 4h6v1H5zM4 5h1v6H4zM11 5h1v6h-1zM5 11h6v1H5z" fill="#ffffff" />
          <rect x="6" y="6" width="4" height="4" fill="#f8fafc" />
        </>
      ));
    case 'fire':
      return renderTypeTileFrame('#ea580c', '#c2410c', '#7c2d12', (
        <>
          <path d="M7 3h2v2H7zM6 5h4v2H6zM4 7h8v4H4zM5 11h6v2H5z" fill="#ffffff" />
          <path d="M7 8h2v3H7z" fill="#fde047" />
        </>
      ));
    case 'water':
      return renderTypeTileFrame('#0284c7', '#0369a1', '#0c4a6e', (
        <>
          <path d="M7 3h2v2H7zM6 5h4v2H6zM5 7h6v4H5zM6 11h4v2H6z" fill="#ffffff" />
          <rect x="6" y="8" width="2" height="2" fill="#bae6fd" />
        </>
      ));
    case 'grass':
      return renderTypeTileFrame('#16a34a', '#15803d', '#14532d', (
        <>
          <path d="M8 3h4v4H8zM5 5h6v5H5zM4 8h4v4H4zM3 11h2v2H3z" fill="#ffffff" />
          <path d="M5 10h1v1H5zM6 9h2v1H6zM8 7h2v1H8z" fill="#16a34a" />
        </>
      ));
    case 'electric':
      return renderTypeTileFrame('#eab308', '#ca8a04', '#713f12', (
        <path d="M8 2h3v3H8zM6 5h4v2H6zM4 7h8v2H4zM7 9h3v2H7zM5 11h3v3H5z" fill="#ffffff" />
      ));
    case 'ice':
      return renderTypeTileFrame('#06b6d4', '#0891b2', '#164e63', (
        <>
          <path d="M7 2h2v12H7zM2 7h12v2H2zM4 4h2v2H4zM10 4h2v2h-2zM4 10h2v2H4zM10 10h2v2h-2z" fill="#ffffff" />
          <rect x="7" y="7" width="2" height="2" fill="#06b6d4" />
        </>
      ));
    case 'fighting':
      return renderTypeTileFrame('#b91c1c', '#991b1b', '#450a0a', (
        <>
          <path d="M4 4h8v5H4zM5 9h6v3H5zM3 6h2v4H3z" fill="#ffffff" />
          <path d="M6 4h1v3H6zM8 4h1v3H8zM10 4h1v3h-1z" fill="#b91c1c" />
        </>
      ));
    case 'poison':
      return renderTypeTileFrame('#9333ea', '#7e22ce', '#3b0764', (
        <>
          <path d="M5 3h6v2H5zM4 5h8v5H4zM5 10h6v2H5z" fill="#ffffff" />
          <rect x="5" y="6" width="2" height="2" fill="#9333ea" />
          <rect x="9" y="6" width="2" height="2" fill="#9333ea" />
          <rect x="7" y="9" width="2" height="2" fill="#9333ea" />
        </>
      ));
    case 'ground':
      return renderTypeTileFrame('#ca8a04', '#a16207', '#422006', (
        <>
          <path d="M4 7h3v4H4zM3 9h5v3H3zM9 4h2v8H9zM8 6h4v6H8zM7 8h6v4H7z" fill="#ffffff" />
          <rect x="2" y="12" width="12" height="1" fill="#fef08a" />
        </>
      ));
    case 'flying':
      return renderTypeTileFrame('#6366f1', '#4f46e5', '#312e81', (
        <>
          <path d="M3 4h9v2H3zM5 6h8v2H5zM7 8h5v2H7zM9 10h3v2H9z" fill="#ffffff" />
          <rect x="4" y="8" width="3" height="1" fill="#e0e7ff" />
        </>
      ));
    case 'psychic':
      return renderTypeTileFrame('#ec4899', '#db2777', '#831843', (
        <>
          <path d="M5 3h6v2H5zM3 5h2v6H3zM11 5h2v6h-2zM5 11h6v2H5z" fill="#ffffff" />
          <path d="M6 6h4v4H6z" fill="#ffffff" />
          <rect x="7" y="7" width="2" height="2" fill="#ec4899" />
        </>
      ));
    case 'bug':
      return renderTypeTileFrame('#65a30d', '#4d7c0f', '#1a2e05', (
        <>
          <path d="M5 3h1v2H5zM10 3h1v2h-1zM6 5h4v2H6zM4 7h8v5H4zM6 12h4v1H6z" fill="#ffffff" />
          <rect x="7" y="7" width="2" height="5" fill="#65a30d" />
          <path d="M2 7h2v1H2zM12 7h2v1h-2zM2 10h2v1H2zM12 10h2v1h-2z" fill="#ffffff" />
        </>
      ));
    case 'rock':
      return renderTypeTileFrame('#a16207', '#854d0e', '#422006', (
        <>
          <path d="M5 3h6v2H5zM3 5h10v6H3zM5 11h6v2H5z" fill="#ffffff" />
          <path d="M4 6h3v3H4z" fill="#fef3c7" />
          <path d="M9 7h3v3H9zM6 10h4v2H6z" fill="#d6d3d1" />
        </>
      ));
    case 'ghost':
      return renderTypeTileFrame('#4338ca', '#3730a3', '#1e1b4b', (
        <>
          <path d="M5 3h6v2H5zM4 5h8v6H4zM4 11h2v2H4zM7 11h2v2H7zM10 11h2v2h-2z" fill="#ffffff" />
          <rect x="5" y="6" width="2" height="2" fill="#4338ca" />
          <rect x="9" y="6" width="2" height="2" fill="#4338ca" />
        </>
      ));
    case 'dragon':
      return renderTypeTileFrame('#2563eb', '#1d4ed8', '#172554', (
        <>
          <path d="M4 3h2v3H4zM10 3h2v3h-2zM5 5h6v5H5zM4 9h8v3H4zM6 12h4v1H6z" fill="#ffffff" />
          <rect x="6" y="7" width="1" height="2" fill="#2563eb" />
          <rect x="9" y="7" width="1" height="2" fill="#2563eb" />
        </>
      ));
    case 'dark':
      return renderTypeTileFrame('#334155', '#1e293b', '#09090b', (
        <path d="M6 3h5v2H6zM4 5h4v6H4zM6 11h5v2H6zM8 5h2v1H8zM8 10h2v1H8z" fill="#f8fafc" />
      ));
    case 'steel':
      return renderTypeTileFrame('#64748b', '#475569', '#1e293b', (
        <>
          <path d="M5 3h6v2H5zM3 5h10v6H3zM5 11h6v2H5z" fill="#ffffff" />
          <rect x="6" y="6" width="4" height="4" fill="#64748b" />
        </>
      ));
    case 'fairy':
      // Crisp single pixel diamond-butterfly crest (zero 3-star sparkle clutter).
      return renderTypeTileFrame('#f472b6', '#ec4899', '#831843', (
        <>
          <path d="M7 2h2v12H7zM3 4h3v4H3zM10 4h3v4h-3zM4 9h2v3H4zM10 9h2v3h-2z" fill="#ffffff" />
          <rect x="6" y="6" width="4" height="4" fill="#fdf2f8" />
        </>
      ));
  }
}

// ---------------------------------------------------------------------------
// 12 Crisp 16x16 Pixel-Art Classic Adventure Items, Berries & Relics (`item:*`)
// ---------------------------------------------------------------------------

/** Renders any of the 12 crisp 16x16 integer-grid pixel-art Adventure Items & Berries (`item:*`). */
export function renderPixelItemSvg(itemKey: PixelItemKey): ReactElement {
  switch (itemKey) {
    case 'rare-candy':
      // Iconic sky-blue wrapped pixel Rare Candy.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M1 4h2v2H1zM3 5h2v2H3zM13 10h2v2h-2zM11 9h2v2h-2zM2 6h2v3H2zM12 7h2v3h-2z" fill="#0284c7" />
          <path d="M6 2h4v1H6zM4 3h2v1H4zM10 3h2v1h-2zM3 4h1v2H3zM12 4h1v2h-1zM2 6h1v4H2zM13 6h1v4h-1zM3 10h1v2H3zM12 10h1v2h-1zM4 12h2v1H4zM10 12h2v1h-2zM6 13h4v1H6z" fill="#0c4a6e" />
          <path d="M6 3h4v1H6zM4 4h8v2H4zM3 6h10v4H3zM4 10h8v2H4zM6 12h4v1H6z" fill="#38bdf8" />
          <path d="M5 4h4v2H5zM4 6h3v2H4z" fill="#bae6fd" />
          <rect x="5" y="5" width="2" height="1" fill="#ffffff" />
          <path d="M9 8h4v2H9zM6 11h5v1H6z" fill="#0284c7" />
        </svg>
      );
    case 'exp-share':
      // Red & silver pixel Exp. Share visor/headset.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M5 2h6v1H5zM3 3h2v2H3zM11 3h2v2h-2zM2 5h1v6H2zM13 5h1v6h-1zM3 11h10v1H3z" fill="#1e293b" />
          <path d="M5 3h6v2H5zM4 5h8v3H4z" fill="#e2e8f0" />
          <path d="M3 7h10v4H3z" fill="#dc2626" />
          <path d="M4 8h8v2H4z" fill="#38bdf8" />
          <rect x="5" y="8" width="3" height="1" fill="#e0f2fe" />
          <rect x="7" y="4" width="2" height="2" fill="#facc15" />
        </svg>
      );
    case 'pokedex':
      // Classic crimson Kanto Pokédex with blue sensor lens & screen.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M3 1h10v1H3zM2 2h1v12H2zM13 2h1v12h-1zM3 14h10v1H3z" fill="#450a0a" />
          <path d="M3 2h10v12H3z" fill="#dc2626" />
          <rect x="4" y="3" width="3" height="3" fill="#38bdf8" />
          <rect x="4" y="3" width="1" height="1" fill="#e0f2fe" />
          <rect x="8" y="3" width="1" height="1" fill="#facc15" />
          <rect x="10" y="3" width="1" height="1" fill="#22c55e" />
          <rect x="4" y="7" width="8" height="4" fill="#1e293b" />
          <rect x="5" y="8" width="6" height="2" fill="#86efac" />
          <rect x="4" y="12" width="3" height="1" fill="#1e293b" />
          <rect x="9" y="12" width="3" height="1" fill="#facc15" />
        </svg>
      );
    case 'poke-flute':
      // Ivory-gold diagonal pixel Poké Flute.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M11 2h3v3h-3zM9 4h3v3H9zM7 6h3v3H7zM5 8h3v3H5zM3 10h3v3H3zM2 12h2v2H2z" fill="#78350f" />
          <path d="M11 3h2v2h-2zM9 5h2v2H9zM7 7h2v2H7zM5 9h2v2H5zM3 11h2v2H3z" fill="#fef3c7" />
          <path d="M12 2h2v1h-2zM10 4h1v1h-1zM8 6h1v1H8zM6 8h1v1H6zM4 10h1v1H4z" fill="#f59e0b" />
          <rect x="9" y="6" width="1" height="1" fill="#1e293b" />
          <rect x="7" y="8" width="1" height="1" fill="#1e293b" />
          <rect x="5" y="10" width="1" height="1" fill="#1e293b" />
        </svg>
      );
    case 'oran-berry':
      // Cobalt-blue round pixel Oran Berry topped with green leaves.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M7 1h2v2H7zM4 2h3v2H4zM9 2h3v2H9z" fill="#16a34a" />
          <path d="M5 2h2v1H5zM9 2h2v1H9z" fill="#4ade80" />
          <path d="M5 4h6v1H5zM3 5h2v1H3zM11 5h2v1h-2zM2 6h1v6H2zM13 6h1v6h-1zM3 12h2v1H3zM11 12h2v1h-2zM5 13h6v1H5z" fill="#172554" />
          <path d="M5 5h6v1H5zM3 6h10v6H3zM5 12h6v1H5z" fill="#2563eb" />
          <path d="M4 6h4v3H4z" fill="#60a5fa" />
          <rect x="5" y="7" width="2" height="1" fill="#dbeafe" />
          <path d="M9 9h4v3H9zM5 12h6v1H5z" fill="#1d4ed8" />
        </svg>
      );
    case 'sitrus-berry':
      // Golden pear-shaped pixel Sitrus Berry with leaf crown.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M7 1h2v2H7zM5 2h2v1H5zM9 2h2v1H9z" fill="#16a34a" />
          <path d="M6 3h4v1H6zM5 4h1v2H5zM10 4h1v2h-1zM3 6h2v1H3zM11 6h2v1h-2zM2 7h1v5H2zM13 7h1v5h-1zM3 12h2v1H3zM11 12h2v1h-2zM5 13h6v1H5z" fill="#713f12" />
          <path d="M6 4h4v2H6zM4 6h8v1H4zM3 7h10v5H3zM5 12h6v1H5z" fill="#facc15" />
          <path d="M5 7h3v3H5zM6 5h2v2H6z" fill="#fef08a" />
          <rect x="5" y="8" width="1" height="2" fill="#ffffff" />
          <path d="M10 8h3v4h-3zM5 12h6v1H5z" fill="#eab308" />
        </svg>
      );
    case 'potion':
      // Classic purple-blue pixel Potion spray bottle.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M6 1h4v2H6zM9 2h3v2H9zM5 3h5v2H5z" fill="#eab308" />
          <path d="M4 5h8v1H4zM3 6h1v7H3zM12 6h1v7h-1zM4 13h8v1H4z" fill="#3b0764" />
          <path d="M4 6h8v7H4z" fill="#9333ea" />
          <path d="M5 7h3v5H5z" fill="#c084fc" />
          <rect x="5" y="8" width="6" height="3" fill="#e0f2fe" />
          <rect x="6" y="9" width="4" height="1" fill="#38bdf8" />
        </svg>
      );
    case 'lucky-egg':
      // Soft cream-gold pixel Lucky Egg with warm pastel highlight.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M6 1h4v1H6zM5 2h1v2H5zM10 2h1v2h-1zM4 4h1v2H4zM11 4h1v2h-1zM3 6h1v6H3zM12 6h1v6h-1zM4 12h1v1H4zM11 12h1v1h-1zM5 13h6v1H5z" fill="#78350f" />
          <path d="M6 2h4v2H6zM5 4h6v2H5zM4 6h8v6H4zM5 12h6v1H5z" fill="#fef3c7" />
          <path d="M5 5h3v4H5z" fill="#ffffff" />
          <path d="M4 10h8v2H4zM5 12h6v1H5z" fill="#fcd34d" />
          <rect x="6" y="8" width="2" height="2" fill="#f9a8d4" />
          <rect x="9" y="7" width="1" height="2" fill="#f9a8d4" />
        </svg>
      );
    case 'leftovers':
      // Classic pixel apple core (Leftovers).
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <rect x="7" y="1" width="2" height="2" fill="#78350f" />
          <rect x="9" y="1" width="3" height="2" fill="#22c55e" />
          <path d="M4 3h8v3H4zM4 11h8v3H4z" fill="#dc2626" />
          <path d="M5 3h3v2H5z" fill="#f87171" />
          <path d="M6 6h4v5H6z" fill="#fef3c7" />
          <rect x="7" y="7" width="1" height="2" fill="#78350f" />
          <rect x="9" y="8" width="1" height="1" fill="#78350f" />
          <path d="M4 2h8v1H4zM3 3h1v3H3zM12 3h1v3h-1zM5 6h1v5H5zM10 6h1v5h-1zM3 11h1v3H3zM12 11h1v3h-1zM4 14h8v1H4z" fill="#450a0a" />
        </svg>
      );
    case 'silph-scope':
      // Silph Co. amber-lens tactical pixel goggles.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M2 5h12v1H2zM1 6h1v5H1zM14 6h1v5h-1zM2 11h5v1H2zM9 11h5v1H9zM7 10h2v1H7z" fill="#1e293b" />
          <path d="M2 6h12v5H2z" fill="#64748b" />
          <rect x="3" y="7" width="4" height="3" fill="#f59e0b" />
          <rect x="9" y="7" width="4" height="3" fill="#f59e0b" />
          <rect x="3" y="7" width="2" height="1" fill="#fef08a" />
          <rect x="9" y="7" width="2" height="1" fill="#fef08a" />
          <rect x="7" y="7" width="2" height="2" fill="#334155" />
        </svg>
      );
    case 'rainbow-wing':
      // Vibrant Ho-Oh Rainbow Wing pixel feather.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d="M10 2h3v3h-3zM8 3h3v3H8z" fill="#ef4444" />
          <path d="M6 5h5v2H6z" fill="#f97316" />
          <path d="M5 7h5v2H5z" fill="#facc15" />
          <path d="M4 9h5v2H4z" fill="#22c55e" />
          <path d="M3 11h4v2H3z" fill="#38bdf8" />
          <path d="M2 13h3v2H2z" fill="#8b5cf6" />
          <path d="M12 3h1v1h-1zM10 5h1v1h-1zM8 7h1v1H8zM6 9h1v1H6zM4 11h1v1H4zM2 13h1v1H2z" fill="#fef9c3" />
        </svg>
      );
    case 'gs-ball':
      // Iconic Golden-Silver GS Ball relic.
      return (
        <svg viewBox="0 0 16 16" shapeRendering="crispEdges" className="h-full w-full select-none" role="presentation">
          <path d={BALL_UPPER_DOME_PATH} fill="#eab308" />
          <path d={BALL_DOME_HIGHLIGHT_PATH} fill="#fef08a" />
          <path d="M4 3h2v3H4zM10 3h2v3h-2z" fill="#ca8a04" />
          <path d={BALL_LOWER_BASE_PATH} fill="#e2e8f0" />
          <path d={BALL_LOWER_SHADE_PATH} fill="#94a3b8" />
          <path d={BALL_BELT_PATH} fill="#713f12" />
          <rect x="7" y="7" width="2" height="2" fill="#fef08a" />
          <path d={BALL_OUTLINE_PATH} fill="#422006" />
        </svg>
      );
  }
}

export const TOTAL_NON_POKEMON_EMBLEM_COUNT =
  PIXEL_BALL_OPTIONS.length
  + PIXEL_STONE_OPTIONS.length
  + PIXEL_TYPE_OPTIONS.length
  + PIXEL_ITEM_OPTIONS.length;
