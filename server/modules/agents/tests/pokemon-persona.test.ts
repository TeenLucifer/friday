import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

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

describe('pokemon-persona deterministic generator', () => {
  it('ships complete #1-#1025 Chinese catalog and Easter-egg titles without gaps', () => {
    assert.equal(POKEMON_CHINESE_NAMES.length, POKEDEX_MAX_ID);
    for (let id = POKEDEX_MIN_ID; id <= POKEDEX_MAX_ID; id += 1) {
      const name = getPokemonChineseName(id);
      assert.ok(name && name.trim().length > 0, `Missing Chinese name for #${id}`);
    }
    assert.equal(getPokemonChineseName(1), '妙蛙种子');
    assert.equal(getPokemonChineseName(7), '杰尼龟');
    assert.equal(getPokemonChineseName(383), '固拉多');
    assert.equal(getPokemonChineseName(440), '小福蛋');
    assert.equal(getPokemonChineseName(487), '骑拉帝纳');
    assert.equal(getPokemonChineseName(493), '阿尔宙斯');
    assert.equal(getPokemonChineseName(1025), '桃歹郎');

    assert.equal(getPokemonEasterEggTitle(493), '创世神');
    assert.equal(getPokemonEasterEggTitle(383), '不会飞');
    assert.equal(getPokemonEasterEggTitle(487), '冥王龙');
    assert.equal(getPokemonEasterEggTitle(7), null);
  });

  it('deterministically generates rich persona profiles & evolution lineage across all #1-#1025 species', () => {
    assert.equal(buildPokemonPersonaProfile(null), null);
    assert.equal(buildPokemonPersonaProfile(undefined), null);
    assert.equal(buildPokemonPersonaProfile(0), null);
    assert.equal(buildPokemonPersonaProfile(1026), null);
    assert.equal(renderPokemonPersonaSection(null), null);

    // Legendary with Easter egg: Arceus #493
    const arceus = buildPokemonPersonaProfile(493);
    assert.ok(arceus);
    assert.equal(arceus.dexNumber, '#0493');
    assert.equal(arceus.chineseName, '阿尔宙斯');
    assert.equal(arceus.easterEggTitle, '创世神');
    assert.equal(arceus.stage, 'single');
    assert.equal(arceus.region, '神奥');
    const arceusMd = renderPokemonPersonaSection(493);
    assert.ok(arceusMd);
    assert.ok(arceusMd.includes(POKEMON_PERSONA_START_MARKER));
    assert.ok(arceusMd.includes(POKEMON_PERSONA_END_MARKER));
    assert.ok(arceusMd.includes('`#0493` 阿尔宙斯'));
    assert.ok(arceusMd.includes('彩蛋称号「创世神」'));
    assert.ok(arceusMd.includes('属性：一般（千宙腕）'));

    // Groudon #383 with Easter egg "不会飞"
    const groudonMd = renderPokemonPersonaSection(383);
    assert.ok(groudonMd);
    assert.ok(groudonMd.includes('`#0383` 固拉多'));
    assert.ok(groudonMd.includes('彩蛋称号「不会飞」'));
    assert.ok(groudonMd.includes('属性：地面'));

    // 3-stage evolution chain (#7 -> #8 -> #9) tracks lineage accurately from @shared/pokemonEvolution.ts
    const squirtle = buildPokemonPersonaProfile(7);
    const wartortle = buildPokemonPersonaProfile(8);
    const blastoise = buildPokemonPersonaProfile(9);
    assert.ok(squirtle && wartortle && blastoise);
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
    assert.ok(wartortleMd.includes('中阶形态'));
    assert.ok(wartortleMd.includes('进化自 杰尼龟 `#0007`'));
    assert.ok(wartortleMd.includes('可进化为 水箭龟 `#0009`'));

    // Exhaustive determinism check across all 1,025 Pokémon
    for (let id = POKEDEX_MIN_ID; id <= POKEDEX_MAX_ID; id += 1) {
      const first = renderPokemonPersonaSection(id);
      const second = renderPokemonPersonaSection(id);
      assert.ok(first && first.includes(POKEMON_PERSONA_START_MARKER), `Invalid persona section for #${id}`);
      assert.equal(first, second, `Non-deterministic persona section for #${id}`);
    }
  });

  it('losslessly inserts, evolves in-place, preserves BOM/CRLF/custom content, and stays idempotent', () => {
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
    assert.ok(inserted.includes('`#0007` 杰尼龟'));
    assert.ok(inserted.includes('严禁覆盖这条自定义规范。'));
    assert.ok(
      inserted.indexOf(POKEMON_PERSONA_END_MARKER) < inserted.indexOf('## 通用协作规范'),
      'Persona section must appear cleanly before the first level-2 section',
    );

    // 2. Idempotent repeat call produces zero diff.
    assert.equal(upsertPokemonPersonaInAgentsMd(inserted, 7), inserted);

    // 3. Evolving #7 -> #8 replaces ONLY the marked block and preserves custom notes above and below.
    const withCustomNote = `${inserted}\n## 手写补充\n\n- 保留我\n`;
    const evolved = upsertPokemonPersonaInAgentsMd(withCustomNote, 8);
    assert.equal(evolved.includes('`#0007` 杰尼龟 · 属性：水'), false);
    assert.ok(evolved.includes('`#0008` 卡咪龟'));
    assert.ok(evolved.includes('严禁覆盖这条自定义规范。'));
    assert.ok(evolved.includes('## 手写补充\n\n- 保留我\n'));

    // 4. Preserves UTF-8 BOM and CRLF line endings on Windows workspaces.
    const winDoc = '\uFEFF# 星期五（Win 总控）\r\n\r\n你是 Win 节点总控。\r\n\r\n## 启动习惯\r\n\r\n- 先读 memory.md\r\n';
    const winWithPersona = upsertPokemonPersonaInAgentsMd(winDoc, 383);
    assert.ok(winWithPersona.startsWith('\uFEFF# 星期五（Win 总控）\r\n'));
    assert.ok(winWithPersona.includes('\r\n## 宝可梦身份与性格特质\r\n'));
    assert.ok(winWithPersona.includes('`#0383` 固拉多'));
    assert.ok(winWithPersona.includes('## 启动习惯\r\n\r\n- 先读 memory.md\r\n'));
    assert.equal(winWithPersona.replace(/\r\n/g, '').includes('\n'), false, 'Must keep pure CRLF endings');

    // 5. Respects `insertIfMissing: false` when no marker exists.
    assert.equal(upsertPokemonPersonaInAgentsMd(legacyTemplate, 7, { insertIfMissing: false }), legacyTemplate);
  });
});
