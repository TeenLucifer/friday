import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  getPokemonDexMeta,
  POKEMON_DEX_MAX_ID,
  POKEMON_DEX_MIN_ID,
} from '@shared/pokemonDexData.js';
import {
  getPokemonChineseName,
  getPokemonEasterEggTitle,
  POKEDEX_MAX_ID,
  POKEDEX_MIN_ID,
  POKEMON_CHINESE_NAMES,
} from '@/modules/agents/pokemon-catalog.js';
import {
  buildPokemonPersonaProfile,
  hasPokemonPersonaSection,
  POKEMON_PERSONA_END_MARKER,
  POKEMON_PERSONA_START_MARKER,
  renderPokemonPersonaSection,
  upsertPokemonPersonaInAgentsMd,
} from '@/modules/agents/pokemon-persona.js';

const OFFICIAL_18_TYPES = new Set([
  '一般', '火', '水', '草', '电', '冰', '格斗', '毒', '地面',
  '飞行', '超能力', '虫', '岩石', '幽灵', '龙', '恶', '钢', '妖精',
]);

describe('pokemon-persona & official Pokédex SSOT', () => {
  it('ships complete #1-#1025 Chinese catalog, Easter-egg titles, and 100% official zh-Hans Pokédex data without gaps or control chars', () => {
    assert.equal(POKEMON_CHINESE_NAMES.length, POKEDEX_MAX_ID);
    assert.equal(POKEMON_DEX_MIN_ID, POKEDEX_MIN_ID);
    assert.equal(POKEMON_DEX_MAX_ID, POKEDEX_MAX_ID);

    assert.equal(getPokemonDexMeta(null), null);
    assert.equal(getPokemonDexMeta(undefined), null);
    assert.equal(getPokemonDexMeta(0), null);
    assert.equal(getPokemonDexMeta(-5), null);
    assert.equal(getPokemonDexMeta(1026), null);
    assert.equal(getPokemonDexMeta(7.5), null);
    assert.equal(getPokemonDexMeta(Number.NaN), null);

    const observedTypes = new Set<string>();
    for (let id = POKEDEX_MIN_ID; id <= POKEDEX_MAX_ID; id += 1) {
      const name = getPokemonChineseName(id);
      assert.ok(name && name.trim().length > 0, `Missing Chinese name for #${id}`);

      const meta = getPokemonDexMeta(id);
      assert.ok(meta, `Missing Pokédex metadata for #${id}`);
      assert.equal(meta.id, id);
      assert.ok(meta.genus.trim().length > 0, `Empty genus for #${id}`);
      assert.ok(meta.types.length >= 1 && meta.types.length <= 2, `Invalid types count for #${id}`);
      for (const typeName of meta.types) {
        assert.ok(OFFICIAL_18_TYPES.has(typeName), `Unexpected type "${typeName}" for #${id}`);
        observedTypes.add(typeName);
      }
      assert.ok(meta.abilities.length >= 1, `Empty abilities for #${id}`);
      assert.equal(
        new Set(meta.abilities).size,
        meta.abilities.length,
        `Duplicate abilities for #${id}: ${meta.abilities.join(', ')}`,
      );
      for (const abilityName of meta.abilities) {
        assert.ok(abilityName.trim().length > 0, `Empty ability name for #${id}`);
      }
      assert.ok(meta.flavorText.trim().length >= 8, `Too short/empty flavorText for #${id}`);
      assert.equal(
        /[\u0000-\u001F\u007F]/.test(meta.flavorText),
        false,
        `Control character leaked into flavorText for #${id}: ${JSON.stringify(meta.flavorText)}`,
      );
    }

    assert.equal(observedTypes.size, 18, 'All 18 official types must be represented across #1-#1025');

    assert.equal(getPokemonChineseName(1), '妙蛙种子');
    assert.equal(getPokemonChineseName(7), '杰尼龟');
    assert.equal(getPokemonChineseName(383), '固拉多');
    assert.equal(getPokemonChineseName(386), '代欧奇希斯');
    assert.equal(getPokemonChineseName(440), '小福蛋');
    assert.equal(getPokemonChineseName(487), '骑拉帝纳');
    assert.equal(getPokemonChineseName(493), '阿尔宙斯');
    assert.equal(getPokemonChineseName(1025), '桃歹郎');

    assert.equal(getPokemonEasterEggTitle(493), '创世神');
    assert.equal(getPokemonEasterEggTitle(383), '不会飞');
    assert.equal(getPokemonEasterEggTitle(386), '外星人');
    assert.equal(getPokemonEasterEggTitle(487), '冥王龙');
    assert.equal(getPokemonEasterEggTitle(7), null);

    // Verify all 5 mythicals filled from 42arch/pokemon-dataset-zh official mainline entries
    const mythicals: Array<{ id: number; name: string; genus: string; types: string[]; ability: string }> = [
      { id: 494, name: '比克提尼', genus: '胜利宝可梦', types: ['超能力', '火'], ability: '胜利之星' },
      { id: 648, name: '美洛耶塔', genus: '旋律宝可梦', types: ['一般', '超能力'], ability: '天恩' },
      { id: 649, name: '盖诺赛克特', genus: '古生代宝可梦', types: ['虫', '钢'], ability: '下载' },
      { id: 720, name: '胡帕', genus: '顽童宝可梦', types: ['超能力', '幽灵'], ability: '魔术师' },
      { id: 721, name: '波尔凯尼恩', genus: '蒸汽宝可梦', types: ['火', '水'], ability: '储水' },
    ];
    for (const m of mythicals) {
      assert.equal(getPokemonChineseName(m.id), m.name);
      const dex = getPokemonDexMeta(m.id)!;
      assert.equal(dex.genus, m.genus);
      assert.deepEqual([...dex.types], m.types);
      assert.ok(dex.abilities.includes(m.ability));
      assert.ok(dex.flavorText.length >= 15);
      assert.equal(/（[^）]*(?:形态|卡带|胡帕)）/.test(dex.flavorText), false, `No multi-form noise in #${m.id}`);
    }
  });

  it('deterministically generates rich persona profiles with official dex metadata & type+stage traits across all #1-#1025 species', () => {
    assert.equal(buildPokemonPersonaProfile(null), null);
    assert.equal(buildPokemonPersonaProfile(undefined), null);
    assert.equal(buildPokemonPersonaProfile(0), null);
    assert.equal(buildPokemonPersonaProfile(1026), null);
    assert.equal(renderPokemonPersonaSection(null), null);

    // Legendary with Easter egg: Arceus #493 (exact official format)
    const arceus = buildPokemonPersonaProfile(493);
    assert.ok(arceus);
    assert.equal(arceus.dexNumber, '#0493');
    assert.equal(arceus.chineseName, '阿尔宙斯');
    assert.equal(arceus.genus, '创造宝可梦');
    assert.equal(arceus.easterEggTitle, '创世神');
    assert.deepEqual([...arceus.types], ['一般']);
    assert.deepEqual([...arceus.abilities], ['多属性']);
    assert.ok(arceus.flavorText.length > 0);
    assert.equal(arceus.stage, 'single');
    assert.equal(arceus.region, '神奥');

    const arceusMd = renderPokemonPersonaSection(493);
    assert.ok(arceusMd);
    assert.ok(arceusMd.includes(POKEMON_PERSONA_START_MARKER));
    assert.ok(arceusMd.includes(POKEMON_PERSONA_END_MARKER));
    assert.ok(
      arceusMd.includes(
        '- **伙伴形态**：`#0493` 阿尔宙斯（创造宝可梦） · 彩蛋称号「创世神」 · 属性：一般 · 特性：多属性 · 神奥（独立形态）',
      ),
    );
    assert.ok(arceusMd.includes(`- **官方图鉴**：${arceus.flavorText}`));

    // Groudon #383 with Easter egg "不会飞"
    const groudonMd = renderPokemonPersonaSection(383);
    assert.ok(groudonMd);
    assert.ok(groudonMd.includes('`#0383` 固拉多（大陆宝可梦）'));
    assert.ok(groudonMd.includes('彩蛋称号「不会飞」'));
    assert.ok(groudonMd.includes('属性：地面'));
    assert.ok(groudonMd.includes('特性：日照'));
    assert.ok(groudonMd.includes('- **官方图鉴**：'));

    // 3-stage evolution chain (#7 -> #8 -> #9) tracks lineage & official metadata accurately
    const squirtle = buildPokemonPersonaProfile(7);
    const wartortle = buildPokemonPersonaProfile(8);
    const blastoise = buildPokemonPersonaProfile(9);
    assert.ok(squirtle && wartortle && blastoise);
    assert.equal(squirtle.genus, '小龟宝可梦');
    assert.deepEqual([...squirtle.types], ['水']);
    assert.deepEqual([...squirtle.abilities], ['激流', '雨盘']);
    assert.equal(squirtle.stage, 'base');
    assert.equal(squirtle.evolvedFrom, null);
    assert.deepEqual(squirtle.nextEvolutions.map((n) => n.id), [8]);

    assert.equal(wartortle.stage, 'middle');
    assert.equal(wartortle.evolvedFrom?.id, 7);
    assert.deepEqual(wartortle.nextEvolutions.map((n) => n.id), [9]);

    assert.equal(blastoise.stage, 'final');
    assert.equal(blastoise.evolvedFrom?.id, 8);
    assert.deepEqual(blastoise.nextEvolutions, []);

    const wartortleMd = renderPokemonPersonaSection(8)!;
    assert.ok(wartortleMd.includes('`#0008` 卡咪龟（龟宝可梦）'));
    assert.ok(wartortleMd.includes('特性：激流 / 雨盘'));
    assert.ok(wartortleMd.includes('中阶形态'));
    assert.ok(wartortleMd.includes('进化自 杰尼龟 `#0007`'));
    assert.ok(wartortleMd.includes('可进化为 水箭龟 `#0009`'));

    // Non-curated species derive distinct temperament/toneHint from primary type + evolution stage
    const vulpix = buildPokemonPersonaProfile(37)!; // 火 / base
    const aron = buildPokemonPersonaProfile(304)!; // 钢 / base
    assert.equal(vulpix.types[0], '火');
    assert.equal(aron.types[0], '钢');
    assert.notEqual(vulpix.temperament, aron.temperament);
    assert.notEqual(vulpix.toneHint, aron.toneHint);

    // Exhaustive determinism & non-empty metadata check across all 1,025 Pokémon
    for (let id = POKEDEX_MIN_ID; id <= POKEDEX_MAX_ID; id += 1) {
      const profile = buildPokemonPersonaProfile(id);
      assert.ok(profile, `Missing persona profile for #${id}`);
      assert.ok(profile.genus.length > 0);
      assert.ok(profile.types.length > 0);
      assert.ok(profile.abilities.length > 0);
      assert.ok(profile.flavorText.length > 0);
      const first = renderPokemonPersonaSection(id);
      const second = renderPokemonPersonaSection(id);
      assert.ok(first && first.includes(POKEMON_PERSONA_START_MARKER), `Invalid persona section for #${id}`);
      assert.ok(first.includes('- **官方图鉴**：'), `Missing flavorText line for #${id}`);
      assert.equal(first, second, `Non-deterministic persona section for #${id}`);
    }
  });

  it('losslessly inserts, refreshes legacy blocks in-place, evolves, preserves BOM/CRLF/custom content, and stays idempotent', () => {
    const legacyTemplate = [
      '# Agent 档案：前端工程（`eng-fe`）',
      '',
      '- **人员 ID**：`eng-fe`',
      '- **职能分类**：`工程全栈`',
      '',
      '## 通用协作规范',
      '',
      '- 严禁覆盖这条自定义规范。',
      '',
    ].join('\n');

    // 1. Insert before first `## ` heading without touching existing sections.
    const inserted = upsertPokemonPersonaInAgentsMd(legacyTemplate, 7);
    assert.equal(hasPokemonPersonaSection(inserted), true);
    assert.ok(inserted.includes('`#0007` 杰尼龟（小龟宝可梦）'));
    assert.ok(inserted.includes('特性：激流 / 雨盘'));
    assert.ok(inserted.includes('- **官方图鉴**：'));
    assert.ok(inserted.includes('严禁覆盖这条自定义规范。'));
    assert.ok(
      inserted.indexOf(POKEMON_PERSONA_END_MARKER) < inserted.indexOf('## 通用协作规范'),
      'Persona section must appear cleanly before the first level-2 section',
    );

    // 2. Idempotent repeat call produces zero diff.
    assert.equal(upsertPokemonPersonaInAgentsMd(inserted, 7), inserted);

    // 3. Refreshing a legacy pre-v2.8.0 marked block upgrades ONLY the marked block in-place.
    const preV280AgentsMd = [
      '# Agent 档案：总控（`friday-high`）',
      '',
      POKEMON_PERSONA_START_MARKER,
      '## 宝可梦身份与性格特质',
      '',
      '- **伙伴形态**：`#0493` 阿尔宙斯 · 彩蛋称号「创世神」 · 属性：一般（千宙腕） · 神奥（独立形态）',
      '- **性格气质**：旧文案',
      POKEMON_PERSONA_END_MARKER,
      '',
      '## 自定义守则',
      '',
      '- 绝对保留这条守则。',
    ].join('\n');
    const refreshed = upsertPokemonPersonaInAgentsMd(preV280AgentsMd, 493);
    assert.ok(refreshed.includes('`#0493` 阿尔宙斯（创造宝可梦） · 彩蛋称号「创世神」 · 属性：一般 · 特性：多属性'));
    assert.ok(refreshed.includes('- **官方图鉴**：'));
    assert.equal(refreshed.includes('一般（千宙腕）'), false);
    assert.ok(refreshed.includes('## 自定义守则\n\n- 绝对保留这条守则。'));
    assert.equal(upsertPokemonPersonaInAgentsMd(refreshed, 493), refreshed);

    // 4. Evolving #7 -> #8 replaces ONLY the marked block and preserves custom notes above and below.
    const withCustomNote = `${inserted}\n## 手写补充\n\n- 保留我\n`;
    const evolved = upsertPokemonPersonaInAgentsMd(withCustomNote, 8);
    assert.equal(evolved.includes('`#0007` 杰尼龟（小龟宝可梦）'), false);
    assert.ok(evolved.includes('`#0008` 卡咪龟（龟宝可梦）'));
    assert.ok(evolved.includes('严禁覆盖这条自定义规范。'));
    assert.ok(evolved.includes('## 手写补充\n\n- 保留我\n'));

    // 5. Preserves UTF-8 BOM and CRLF line endings on Windows workspaces.
    const winDoc = '\uFEFF# 星期五（Win 总控）\r\n\r\n你是 Win 节点总控。\r\n\r\n## 启动习惯\r\n\r\n- 先读 memory.md\r\n';
    const winWithPersona = upsertPokemonPersonaInAgentsMd(winDoc, 383);
    assert.ok(winWithPersona.startsWith('\uFEFF# 星期五（Win 总控）\r\n'));
    assert.ok(winWithPersona.includes('\r\n## 宝可梦身份与性格特质\r\n'));
    assert.ok(winWithPersona.includes('`#0383` 固拉多（大陆宝可梦）'));
    assert.ok(winWithPersona.includes('\r\n- **官方图鉴**：'));
    assert.ok(winWithPersona.includes('## 启动习惯\r\n\r\n- 先读 memory.md\r\n'));
    assert.equal(winWithPersona.replace(/\r\n/g, '').includes('\n'), false, 'Must keep pure CRLF endings');

    // 6. Respects `insertIfMissing: false` when no marker exists.
    assert.equal(upsertPokemonPersonaInAgentsMd(legacyTemplate, 7, { insertIfMissing: false }), legacyTemplate);
  });
});
