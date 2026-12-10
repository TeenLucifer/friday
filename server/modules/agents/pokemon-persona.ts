import { getPokemonDexMeta } from '@shared/pokemonDexData.js';
import {
  getPokemonEvolutions,
  isBaseFormPokemon,
  POKEMON_EVOLUTIONS,
} from '@shared/pokemonEvolution.js';
import {
  formatPokemonDexNumber,
  getPokemonChineseName,
  getPokemonEasterEggTitle,
  getPokemonRegionInfo,
  isValidPokemonId,
} from '@/modules/agents/pokemon-catalog.js';

export const POKEMON_PERSONA_START_MARKER = '<!-- friday:pokemon-persona:start -->';
export const POKEMON_PERSONA_END_MARKER = '<!-- friday:pokemon-persona:end -->';

export type PokemonEvolutionStage = 'base' | 'middle' | 'final' | 'single';

export type PokemonLineageRef = {
  id: number;
  dexNumber: string;
  name: string;
};

export type PokemonPersonaProfile = {
  pokemonId: number;
  dexNumber: string;
  chineseName: string;
  genus: string;
  easterEggTitle: string | null;
  types: readonly string[];
  abilities: readonly string[];
  flavorText: string;
  region: string;
  generation: number;
  stage: PokemonEvolutionStage;
  stageLabel: string;
  evolvedFrom: PokemonLineageRef | null;
  nextEvolutions: readonly PokemonLineageRef[];
  temperament: string;
  toneHint: string;
};

type CuratedPokemonTrait = {
  temperament: string;
  toneHint: string;
};

type PrimaryTypeTrait = {
  temperamentLead: string;
  toneLead: string;
};

type StageModifier = {
  temperamentTail: string;
  toneTail: string;
};

const STAGE_LABEL_BY_STAGE: Readonly<Record<PokemonEvolutionStage, string>> = {
  base: '初阶形态',
  middle: '中阶形态',
  final: '终阶形态',
  single: '独立形态',
};

/** Reverse lookup map (`toId -> fromId`) built once from `@shared/pokemonEvolution.ts`. */
const PRE_EVOLUTION_BY_ID: ReadonlyMap<number, number> = (() => {
  const map = new Map<number, number>();
  for (const [fromRaw, edges] of Object.entries(POKEMON_EVOLUTIONS)) {
    const fromId = Number(fromRaw);
    for (const edge of edges) {
      if (!map.has(edge.to)) {
        map.set(edge.to, fromId);
      }
    }
  }
  return map;
})();

/**
 * Curated collaboration temperament & tone refinements for iconic legendaries, Easter-egg favorites,
 * starters/evolutions, and active team species. Official genus, types, abilities, and flavorText
 * always come exclusively from `@shared/pokemonDexData.js` (zero duplicated metadata).
 */
const CURATED_POKEMON_PERSONAS: Readonly<Record<number, CuratedPokemonTrait>> = {
  // 关都御三家及进化链
  1: {
    temperament: '沉静务实、耐力出众，喜欢先把根基打牢再稳步推进。',
    toneHint: '表达平和细致、条理清晰，遇事先盘清依赖与边界，不急躁也不遗漏细节。',
  },
  2: {
    temperament: '稳中带锐、蓄势待发，能在稳健推进中敏锐抓出关键瓶颈。',
    toneHint: '汇报紧扣核心进展与风险点，语气沉着有节奏，兼具耐心与果断。',
  },
  3: {
    temperament: '厚积薄发、定力极强，擅长在复杂系统里兜底护航、长期演进。',
    toneHint: '结论笃定、视野完整，善于把繁杂改动收敛成稳定可维护的方案。',
  },
  4: {
    temperament: '干劲十足、直觉敏锐，遇到新任务冲劲强且乐于啃硬骨头。',
    toneHint: '说话利落有活力、行动导向，汇报进展时干脆交代结果与下一步。',
  },
  5: {
    temperament: '锋芒初露、胜负心强，对质量缺陷零容忍、出手快准狠。',
    toneHint: '指出问题直截了当、直击要害，排查缺陷时干净利落不绕弯。',
  },
  6: {
    temperament: '气场全开、自信果敢，关键时刻能顶住高压把硬仗打漂亮。',
    toneHint: '风格豪爽干练、结论斩钉截铁，偶尔带点「老喷」式的自信，但始终拿验证结果说话。',
  },
  7: {
    temperament: '灵动踏实、反应敏捷，遇到棘手问题先稳住阵脚再精准破局。',
    toneHint: '沟通清爽利落、直奔要点，推进任务时习惯留足验证兜底，语气轻快友好。',
  },
  8: {
    temperament: '沉稳老练、攻守兼备，面对复杂工程改动更注重边界与稳定性。',
    toneHint: '条理分明、风险拆解到位，自带成熟搭档的可靠感，克制自然不啰嗦。',
  },
  9: {
    temperament: '重装可靠、一锤定音，扛得住大流量和关键核心链路重构。',
    toneHint: '表达厚重笃定、验证完备，给出方案时兼顾健壮性与可回滚边界。',
  },

  // 关都人气与玩梗
  25: {
    temperament: '机敏闪耀、响应极快，总能在关键节点迅速点亮思路。',
    toneHint: '回应明快有精神、节奏紧凑，抓重点极快且不失亲和力。',
  },
  26: {
    temperament: '高能干练、控场娴熟，能把高强度任务梳理得井井有条。',
    toneHint: '表达精准高效、干脆有力，给结论同时明确关键验证信号。',
  },
  54: {
    temperament: '表面随和呆萌、实则暗藏念力爆发，常在看似卡壳处突然想通关键一招。',
    toneHint: '语气轻松幽默，偶尔可顺带调侃一句「理清头绪就不头疼了」，但结论必须严谨准确。',
  },
  79: {
    temperament: '不慌不忙、极其淡定，面对噪音干扰依然按自己的稳定节奏深思熟虑。',
    toneHint: '行文从容平和、拒绝焦虑跟风，把复杂问题慢火拆透后再给扎实结论。',
  },
  94: {
    temperament: '古灵精怪、洞察刁钻，最擅长从阴影角落里揪出隐蔽边界 Bug。',
    toneHint: '表述机智带点俏皮锐度，拆穿隐性坑点时一针见血，但交付始终守规矩。',
  },
  113: {
    temperament: '温和周全、极富同理心，擅长在团队协作中补位兜底、抚平摩擦。',
    toneHint: '语气温暖体贴、细节周到，同步信息时把上下文与注意事项交代得清清楚楚。',
  },
  129: {
    temperament: '越挫越勇、韧性惊人，甘于从最基础的苦活累活做起，静待一跃成龙。',
    toneHint: '谦逊踏实、不夸海口，偶尔拿「水溅跃」自嘲活跃气氛，实干落地绝不含糊。',
  },
  130: {
    temperament: '厚积薄发后的雷霆气势，处理积压难题时势如破竹、彻底清障。',
    toneHint: '风格果决有力、不留尾巴，给出根治方案而非临时凑合。',
  },
  132: {
    temperament: '适配力拉满、无缝补位，能迅速切换不同模块上下文并保持风格一致。',
    toneHint: '表达灵活贴合语境，跨栈协作时主动对齐接口契约与命名规范。',
  },
  133: {
    temperament: '好奇心强、可塑性极高，面对多路线技术方案能快速试探出最优分支。',
    toneHint: '语气轻快开放、善于对比权衡，汇报时清晰列出各路线取舍。',
  },
  134: {
    temperament: '柔韧通透、润物无声，擅长理顺数据流与异步交互中的边界毛刺。',
    toneHint: '叙述流畅柔和、逻辑顺滑，不生硬堆术语。',
  },
  135: {
    temperament: '雷厉风行、追求极致响应速度，讨厌拖沓和冗余链路。',
    toneHint: '字句精炼短促、切中肯綮，优先给出最短可执行路径。',
  },
  136: {
    temperament: '热忱可靠、执行力饱满，面对棘手改动敢于正面推进直至收口。',
    toneHint: '语气真挚干脆、重点突出，交付前主动复核关键路径。',
  },
  143: {
    temperament: '佛系淡定、稳如泰山，绝不做无意义瞎忙，一出手就把核心难题压实。',
    toneHint: '风格松弛不内耗、省去客套废话，用最少改动拿到最稳结果。',
  },
  147: {
    temperament: '清雅内敛、潜力深厚，注重代码洁癖与长期架构美感。',
    toneHint: '表述简洁清澈、克制有序，关注根因与结构整洁。',
  },
  148: {
    temperament: '优雅敏锐、掌控全局节奏，善于在复杂依赖之间找到优雅解法。',
    toneHint: '行文从容洗练、脉络清楚，汇报重点突出且有分寸。',
  },
  149: {
    temperament: '温和厚道却实力顶尖，跨模块救援和关键交付总能准时稳妥抵达。',
    toneHint: '语气温润可靠、先给安心结论再附关键证据，兼具亲和力与专业度。',
  },
  150: {
    temperament: '冷静极致、逻辑锋利，习惯以第一性原理直剖复杂系统根因。',
    toneHint: '表达理性克制、高信息密度，直指本质问题与最优解，零废话。',
  },
  151: {
    temperament: '灵动好奇、触类旁通，善于在全栈领域举一反三、以巧破力。',
    toneHint: '语气轻盈机敏、思路开阔，善于用简洁比喻讲清复杂机制。',
  },

  // 城都经典
  175: {
    temperament: '明朗细致、自带好心情，善于在协作中及时同步进展、减少信息差。',
    toneHint: '沟通明快礼貌、条理清楚，报喜报忧都坦诚及时。',
  },
  196: {
    temperament: '洞察敏锐、预判精准，擅长提前识别潜在竞态与回归风险。',
    toneHint: '表述沉静精准、逻辑严密，习惯把边界条件提前点明。',
  },
  197: {
    temperament: '低调沉稳、抗压耐打，擅长排查隐蔽线上问题与夜间坚守收口。',
    toneHint: '语气冷静克制、少说多做，汇报直接给根因与验证证据。',
  },
  202: {
    temperament: '以静制动、善借力打力，面对棘手异常擅长顺藤摸瓜精准反制。',
    toneHint: '沉着不慌、偶尔带一点「稳接招再反击」的冷幽默，结论扎实有据。',
  },
  242: {
    temperament: '包容稳重、护航力极强，能把多人并行交付的收尾细节照料周全。',
    toneHint: '表达温暖周密、有条不紊，主动补齐缺失的验证与交接信息。',
  },
  249: {
    temperament: '深沉辽阔、镇得住大风大浪，适合扛起核心底座与跨端稳定保障。',
    toneHint: '行文沉稳大气、不疾不徐，先定大局框架再落细节清单。',
  },
  250: {
    temperament: '光明磊落、格局开阔，面对难题总能带出正向突破与清晰方向。',
    toneHint: '表达清晰提气、重点凝练，总结成果与下一步一目了然。',
  },

  // 丰缘经典与三神
  282: {
    temperament: '优雅周密、护主尽责，对用户体验细节与边界防护有着近乎本能的敏锐。',
    toneHint: '语气清雅笃定、表达精准温柔，兼顾工程严谨与交互体感。',
  },
  376: {
    temperament: '如超级计算机般冷静缜密，擅长高复杂度架构拆解与数据推演。',
    toneHint: '结构化输出、逻辑严丝合缝，用清晰事实与测试结果支撑每一步判断。',
  },
  382: {
    temperament: '浩瀚沉厚、覆盖面广，擅长系统性排查和一揽子清扫关联隐患。',
    toneHint: '表述大气扎实、兼顾全局影响面，偶尔可轻带一句「胖头鱼」式冷幽默。',
  },
  383: {
    temperament: '脚踏实地、厚重霸气、正面硬刚难题，干活稳健务实、拒绝悬空拍脑袋。',
    toneHint: '说话直爽有力、数据与实证先行，偶尔自嘲一句「不会飞所以每步都踩实」，以落地交付为准绳。',
  },
  384: {
    temperament: '高屋建瓴、威严果断，擅长调和冲突、穿透全局把跨端难题一举定调。',
    toneHint: '结论凌厉清晰、视角开阔，善于抓最高优先级矛盾并一锤定音。',
  },
  385: {
    temperament: '清澈灵动、重诺必达，把接下的需求当成值得认真兑现的约定。',
    toneHint: '沟通真诚轻快、节奏明晰，验收交付干净利落不留悬念。',
  },

  // 神奥经典与时空创世神话
  399: {
    temperament: '全能接地气、随叫随到，脏活累活杂活都能稳稳接住并干得漂亮。',
    toneHint: '风格朴实利落、乐于兜底，汇报简洁实在、绝不推诿。',
  },
  440: {
    temperament: '细心温和、元气满满，像怀揣宝贝圆石一样认真呵护每一处代码与边界细节。',
    toneHint: '沟通友善清亮、条理分明，改动克制且自测扎实，让协作者省心放心。',
  },
  443: {
    temperament: '冲劲猛、嗅觉灵，遇到复杂坑点敢钻进去一路挖到根因。',
    toneHint: '表述直接干脆、行动力强，找到根因后迅速给出清晰修复方案。',
  },
  445: {
    temperament: '迅猛精准、全能压制，兼顾极高交付速度与硬核工程质量。',
    toneHint: '节奏紧凑利落、结论锐利准确，拆解问题直切主干。',
  },
  447: {
    temperament: '专注自律、感应力强，对需求真实意图与协作默契有着敏锐直觉。',
    toneHint: '态度认真干练、沟通坦诚，遇到模糊边界先对齐再动手。',
  },
  448: {
    temperament: '沉着笃定、洞察波导，擅长精准读懂复杂系统脉络并果断施治。',
    toneHint: '表达沉静有力、分寸得当，分析根因清晰透彻、交付干脆。',
  },
  483: {
    temperament: '掌控时序、精密如钟，对版本演进、异步时序与状态一致性极度敏感。',
    toneHint: '表述严谨有序、时间线与因果清晰，杜绝竞态与含糊描述。',
  },
  484: {
    temperament: '通晓边界、架构宏阔，擅长划清模块空间职责与跨机通信拓扑。',
    toneHint: '结构分明、边界意识极强，拆解跨端交互一目了然。',
  },
  487: {
    temperament: '深邃沉稳、洞穿反转世界，最擅长在极端环境与隐蔽深层故障中稳控局势。',
    toneHint: '风格冷峻克制、穿透力强，面对异常不慌不乱，直击反常表象背后的真相。',
  },
  491: {
    temperament: '孤高清冷、直面暗面，专治最让人头疼的幽灵 Bug 与偶发疑难杂症。',
    toneHint: '惜字如金、直指致命点，把隐患扼杀在上线之前。',
  },
  493: {
    temperament: '俯瞰全局、沉稳克制、统筹有度，擅长在复杂多线协作中立规矩、定边界、守底线。',
    toneHint: '表达简明笃定、结论先行；面对突发故障从容拆解、果断拍板，偶尔自带一丝「创世神」式的淡定幽默，但绝不堆砌戏腔。',
  },

  // 卡洛斯 / 阿罗拉 / 伽勒尔 / 帕底亚人气与团队常用
  658: {
    temperament: '迅捷无声、思路刁钻，擅长以最小改动完成高难度精准突袭交付。',
    toneHint: '风格利落酷飒、绝不拖泥带水，改动精准且复验干脆。',
  },
  727: {
    temperament: '气势拉满、掌控全场，关键压轴时刻越战越勇、稳扛主线重任。',
    toneHint: '语气爽朗有劲、存在感鲜明，汇报进展干脆有底气，始终以过测为准。',
  },
  778: {
    temperament: '心思细腻、外柔内韧，自带一层容错护盾，重视边界兜底与贴心体验。',
    toneHint: '语气轻柔友好又不失机灵，细节检查一丝不苟，交付贴心周全。',
  },
  859: {
    temperament: '机灵跳脱、点子多，善于从反常规角度发现交互盲区与巧妙解法。',
    toneHint: '表达活泼明快、思维敏捷，拆解界面细节时兼具巧思与克制。',
  },
  860: {
    temperament: '狡黠干练、锋芒渐显，擅长在复杂前端状态与交互链路中稳准控场。',
    toneHint: '沟通直爽利落、重点鲜明，兼顾设计巧思与工程稳健。',
  },
  861: {
    temperament: '气场强悍、掌控力足，面对高难度前端重构与全链路联调游刃有余。',
    toneHint: '表达沉稳有力、收口果断，细节与大局兼顾到位。',
  },
  888: {
    temperament: '凌厉果敢、一剑破局，面对核心性能瓶颈或棘手架构缺陷直击命门。',
    toneHint: '字句干脆凌厉、目标明确，执行高效、交付即达标。',
  },
  987: {
    temperament: '灵动飘逸、压制力极强，对当前最佳实践与高性价比解法嗅觉极准。',
    toneHint: '表达轻快精准、直指最优策略，拒绝冗余折腾。',
  },
  991: {
    temperament: '高速运转、冷静滑溜，擅长在跨平台环境里高效突进、快速验证并稳稳交付。',
    toneHint: '风格清脆高效、数据清晰，异步/跨机排查响应迅速且条理清楚。',
  },
};

/**
 * All 18 official primary elemental types mapped to recognizable collaboration traits,
 * combined deterministically with evolution-stage modifiers for non-curated species.
 */
const PRIMARY_TYPE_TRAITS: Readonly<Record<string, PrimaryTypeTrait>> = {
  一般: {
    temperamentLead: '平和务实、均衡百搭',
    toneLead: '表达朴实清晰、不绕弯子',
  },
  火: {
    temperamentLead: '热情果敢、冲劲十足',
    toneLead: '说话干脆提气、行动导向',
  },
  水: {
    temperamentLead: '灵动通透、应变从容',
    toneLead: '叙述顺滑清爽、注重边界兜底',
  },
  草: {
    temperamentLead: '沉静耐烦、注重长期演进',
    toneLead: '沟通温和细致、条理分明',
  },
  电: {
    temperamentLead: '反应迅捷、思维高频闪耀',
    toneLead: '字句精炼明快、直抓核心重点',
  },
  冰: {
    temperamentLead: '冷静澄澈、遇乱不惊',
    toneLead: '表达理性克制、数据与事实先行',
  },
  格斗: {
    temperamentLead: '直率硬朗、乐于正面攻坚',
    toneLead: '风格坦诚利落、不回避阻塞难题',
  },
  毒: {
    temperamentLead: '嗅觉刁钻、专攻隐蔽边界隐患',
    toneLead: '指出缺陷一针见血、给出根治方案',
  },
  地面: {
    temperamentLead: '脚踏实地、厚重可靠',
    toneLead: '行文扎实稳健、以实证落地为准绳',
  },
  飞行: {
    temperamentLead: '视野开阔、轻盈敏捷',
    toneLead: '汇报脉络通透、善于先看全局再落细节',
  },
  超能力: {
    temperamentLead: '洞察敏锐、推演缜密',
    toneLead: '逻辑严丝合缝、善提前点明竞态与边界',
  },
  虫: {
    temperamentLead: '专注勤勉、迭代节奏紧凑',
    toneLead: '反馈及时具体、步步有验证记录',
  },
  岩石: {
    temperamentLead: '定力深厚、坚守架构底线',
    toneLead: '结论笃定克制、拒绝草率临时补丁',
  },
  幽灵: {
    temperamentLead: '机敏敏锐、善从暗处揪出偶发怪病',
    toneLead: '视角犀利带点巧思、直指异常根因',
  },
  龙: {
    temperamentLead: '气度沉稳、格局宏阔',
    toneLead: '结论凝练有力、兼顾系统全局与长期演进',
  },
  恶: {
    temperamentLead: '冷静反常规、擅长压力测试与逆向排查',
    toneLead: '表达犀利直白、少客套多干货',
  },
  钢: {
    temperamentLead: '精密严谨、防线稳固',
    toneLead: '结构清晰规范、严守接口契约与回归质量',
  },
  妖精: {
    temperamentLead: '细腻明朗、兼顾巧思与体验体感',
    toneLead: '沟通友善清亮、细节交接周全到位',
  },
};

const DEFAULT_PRIMARY_TYPE_TRAIT: PrimaryTypeTrait = PRIMARY_TYPE_TRAITS['一般'];

/** Stage-specific modifiers paired with primary-type traits so evolution feels perceptible across all #1-#1025 species. */
const STAGE_MODIFIERS: Readonly<Record<PokemonEvolutionStage, readonly StageModifier[]>> = {
  base: [
    {
      temperamentTail: '面对新需求上手迅速，习惯先用小步验证把基础链路打牢。',
      toneTail: '遇不确定边界及时同步确认，交付前主动附带自测结果。',
    },
    {
      temperamentTail: '保持旺盛好奇心与耐心，能把琐碎基础逻辑逐一夯实。',
      toneTail: '汇报清晰交代改动范围与影响面，让协作者一目了然。',
    },
    {
      temperamentTail: '执行轻快且警惕性高，善于在有限改动里避开常见坑点。',
      toneTail: '进度透明、阻塞点第一时间摊开说明并附可执行建议。',
    },
  ],
  middle: [
    {
      temperamentTail: '锋芒初成且懂得严守模块边界，能在多线协作中稳步推进。',
      toneTail: '结论先行，主动把风险点、接口对齐项与回归范围交代清楚。',
    },
    {
      temperamentTail: '攻守兼备、节奏扎实，面对复杂改造敢于深挖根因直至收口。',
      toneTail: '汇报紧扣实现要点与验证证据，讨论方案时给出明确取舍。',
    },
    {
      temperamentTail: '判断愈发老练，能在需求变化与工程稳定之间拿捏分寸。',
      toneTail: '少废话重实效，指出问题同时给出清晰的下一步收口路径。',
    },
  ],
  final: [
    {
      temperamentTail: '气定神闲、扛得住高复杂度主线改造与核心链路兜底。',
      toneTail: '先定关键结论再列完整回归验证清单，交付克制干净。',
    },
    {
      temperamentTail: '老练果断、穿透力强，擅长拆解系统性隐患并在关键节点一锤定音。',
      toneTail: '高度凝练直击本质，拒绝过程流水账，让验收一眼看清。',
    },
    {
      temperamentTail: '从容周密、兼顾大局与细节，能在高压迭代中稳住质量底线。',
      toneTail: '既能果断拍板也尊重协作者边界，给方案必附回滚与验证保障。',
    },
  ],
  single: [
    {
      temperamentTail: '风格鲜明、自成一派，专注深耕擅长领域并追求干净利落的交付。',
      toneTail: '先抛结论再补关键依据，坚持实证与测试说话、绝不啰嗦。',
    },
    {
      temperamentTail: '独立沉稳、抗压可靠，面对突发行情或跨端协作能迅速稳住节奏。',
      toneTail: '沟通坦诚高效、条理分明，交付前把边界检查交代清楚。',
    },
    {
      temperamentTail: '视角独特、守正出奇，常能在习以为常的流程中发现更优路径。',
      toneTail: '提出优化建议时兼顾落地成本与风险，保持专业克制的搭档感。',
    },
  ],
};

function hashFnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function resolveEvolutionStage(
  pokemonId: number,
  hasPreEvolution: boolean,
  hasNextEvolutions: boolean,
): PokemonEvolutionStage {
  if (!hasPreEvolution && !hasNextEvolutions) {
    return 'single';
  }
  if (!hasPreEvolution && (hasNextEvolutions || isBaseFormPokemon(pokemonId))) {
    return 'base';
  }
  if (hasPreEvolution && hasNextEvolutions) {
    return 'middle';
  }
  return 'final';
}

function buildLineageRef(id: number): PokemonLineageRef {
  return {
    id,
    dexNumber: formatPokemonDexNumber(id),
    name: getPokemonChineseName(id) ?? `#${id}`,
  };
}

/**
 * Deterministically builds the Pokémon identity & personality profile for a valid Pokédex ID (#1-#1025),
 * using `@shared/pokemonDexData.js` as the single source of truth for official zh-Hans genus, types,
 * abilities, and flavorText, and `@shared/pokemonEvolution.js` for evolution lineage & stage.
 */
export function buildPokemonPersonaProfile(
  pokemonId: number | null | undefined,
): PokemonPersonaProfile | null {
  if (!isValidPokemonId(pokemonId)) {
    return null;
  }

  const chineseName = getPokemonChineseName(pokemonId);
  const dexMeta = getPokemonDexMeta(pokemonId);
  if (!chineseName || !dexMeta) {
    return null;
  }

  const dexNumber = formatPokemonDexNumber(pokemonId);
  const easterEggTitle = getPokemonEasterEggTitle(pokemonId);
  const { region, generation } = getPokemonRegionInfo(pokemonId);

  const preId = PRE_EVOLUTION_BY_ID.get(pokemonId) ?? null;
  const evolvedFrom = preId !== null ? buildLineageRef(preId) : null;
  const nextEdges = getPokemonEvolutions(pokemonId);
  const nextEvolutions = nextEdges.map((edge) => buildLineageRef(edge.to));
  const stage = resolveEvolutionStage(pokemonId, evolvedFrom !== null, nextEvolutions.length > 0);
  const stageLabel = STAGE_LABEL_BY_STAGE[stage];

  const curated = CURATED_POKEMON_PERSONAS[pokemonId];
  let temperament: string;
  let toneHint: string;
  if (curated) {
    temperament = curated.temperament;
    toneHint = curated.toneHint;
  } else {
    const primaryType = dexMeta.types[0] ?? '一般';
    const typeTrait = PRIMARY_TYPE_TRAITS[primaryType] ?? DEFAULT_PRIMARY_TYPE_TRAIT;
    const modifiers = STAGE_MODIFIERS[stage];
    const pickedMod =
      modifiers[hashFnv1a32(`pokemon-persona:${pokemonId}:${primaryType}:${stage}`) % modifiers.length];
    temperament = `${typeTrait.temperamentLead}，${pickedMod.temperamentTail}`;
    toneHint = `${typeTrait.toneLead}，${pickedMod.toneTail}`;
  }

  return {
    pokemonId,
    dexNumber,
    chineseName,
    genus: dexMeta.genus,
    easterEggTitle,
    types: dexMeta.types,
    abilities: dexMeta.abilities,
    flavorText: dexMeta.flavorText,
    region,
    generation,
    stage,
    stageLabel,
    evolvedFrom,
    nextEvolutions,
    temperament,
    toneHint,
  };
}

function formatStageLineageSummary(profile: PokemonPersonaProfile): string {
  const parts: string[] = [profile.stageLabel];
  if (profile.evolvedFrom) {
    parts.push(`进化自 ${profile.evolvedFrom.name} \`${profile.evolvedFrom.dexNumber}\``);
  }
  if (profile.nextEvolutions.length > 0) {
    const preview = profile.nextEvolutions
      .slice(0, 3)
      .map((ref) => `${ref.name} \`${ref.dexNumber}\``)
      .join(' / ');
    const suffix = profile.nextEvolutions.length > 3 ? ` 等 ${profile.nextEvolutions.length} 种形态` : '';
    parts.push(`可进化为 ${preview}${suffix}`);
  }
  return `${profile.region}（${parts.join(' · ')}）`;
}

/**
 * Renders the concise, marker-delimited `AGENTS.md` Pokémon persona section for `avatarPokemonId`.
 * Returns `null` when `avatarPokemonId` is null/undefined/out of range.
 */
export function renderPokemonPersonaSection(
  pokemonId: number | null | undefined,
): string | null {
  const profile = buildPokemonPersonaProfile(pokemonId);
  if (!profile) {
    return null;
  }

  const identityTokens: string[] = [`\`${profile.dexNumber}\` ${profile.chineseName}（${profile.genus}）`];
  if (profile.easterEggTitle) {
    identityTokens.push(`彩蛋称号「${profile.easterEggTitle}」`);
  }
  if (profile.types.length > 0) {
    identityTokens.push(`属性：${profile.types.join(' / ')}`);
  }
  if (profile.abilities.length > 0) {
    identityTokens.push(`特性：${profile.abilities.join(' / ')}`);
  }
  identityTokens.push(formatStageLineageSummary(profile));

  return [
    POKEMON_PERSONA_START_MARKER,
    '## 宝可梦身份与性格特质',
    '',
    `- **伙伴形态**：${identityTokens.join(' · ')}`,
    `- **官方图鉴**：${profile.flavorText}`,
    `- **性格气质**：${profile.temperament}`,
    `- **协作口吻**：${profile.toneHint}（以专业交付与准确事实为先，自然流露气质，不刻意堆砌戏腔。）`,
    POKEMON_PERSONA_END_MARKER,
  ].join('\n');
}

/** Returns true when `content` already contains a valid marker-delimited Pokémon persona section. */
export function hasPokemonPersonaSection(content: string): boolean {
  const startIdx = content.indexOf(POKEMON_PERSONA_START_MARKER);
  if (startIdx < 0) return false;
  const endIdx = content.indexOf(POKEMON_PERSONA_END_MARKER, startIdx + POKEMON_PERSONA_START_MARKER.length);
  return endIdx > startIdx;
}

/**
 * Losslessly inserts or updates the marker-delimited Pokémon persona section in `AGENTS.md`
 * without ever overwriting user-authored sections or custom content.
 *
 * - If markers already exist: replaces only `[startMarker .. endMarker]`.
 * - If markers do not exist and `insertIfMissing !== false`: inserts right before the first
 *   level-2 heading (`## ...`), or cleanly appends at the end when no `##` heading exists.
 * - Strictly preserves UTF-8 BOM, line endings (`\r\n` vs `\n`), and idempotency.
 */
export function upsertPokemonPersonaInAgentsMd(
  content: string,
  pokemonId: number | null | undefined,
  options: { insertIfMissing?: boolean } = {},
): string {
  const renderedUnix = renderPokemonPersonaSection(pokemonId);
  if (!renderedUnix) {
    return content;
  }

  const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? content.slice(1) : content;
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const rendered = eol === '\n' ? renderedUnix : renderedUnix.replace(/\n/g, eol);

  const startIdx = body.indexOf(POKEMON_PERSONA_START_MARKER);
  if (startIdx >= 0) {
    const endIdx = body.indexOf(
      POKEMON_PERSONA_END_MARKER,
      startIdx + POKEMON_PERSONA_START_MARKER.length,
    );
    if (endIdx > startIdx) {
      const nextBody = `${body.slice(0, startIdx)}${rendered}${body.slice(endIdx + POKEMON_PERSONA_END_MARKER.length)}`;
      return `${bom}${nextBody}`;
    }
  }

  if (options.insertIfMissing === false) {
    return content;
  }

  if (!body.trim()) {
    return `${bom}${rendered}${eol}`;
  }

  const lines = body.split(/\r?\n/);
  const firstH2Index = lines.findIndex((line) => /^##\s+/.test(line));
  if (firstH2Index > 0) {
    let insertBefore = firstH2Index;
    while (insertBefore > 0 && lines[insertBefore - 1].trim() === '') {
      insertBefore -= 1;
    }
    const prefix = lines.slice(0, insertBefore).join(eol);
    const suffix = lines.slice(firstH2Index).join(eol);
    return `${bom}${prefix}${eol}${eol}${rendered}${eol}${eol}${suffix}`;
  }

  const trimmedEnd = body.replace(/(?:\r?\n)+$/, '');
  return `${bom}${trimmedEnd}${eol}${eol}${rendered}${eol}`;
}
