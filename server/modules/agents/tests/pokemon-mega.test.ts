import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { POKEMON_CHINESE_NAMES } from '@shared/pokemonCatalog.js';
import {
  getBasePokemonIdForFormId,
  getPokemonMegaFormById,
  getPokemonMegaForms,
  getPokemonShinyFormById,
  hasDualMegaForms,
  hasPokemonShinyForm,
  isMaxReasoningTier,
  POKEMON_MEGA_FORMS,
  POKEMON_SHINY_FORMS,
  resolveEffectiveAgentModelAndEffort,
  resolvePokemonMegaForm,
  resolvePokemonShinyForm,
} from '@shared/pokemonMega.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const POKEMON_AVATARS_DIR = path.join(REPO_ROOT, 'public', 'avatars', 'pokemon');

const VALID_CHINESE_TYPES = new Set([
  '草', '毒', '火', '飞行', '水', '虫', '一般', '电', '地面',
  '妖精', '格斗', '超能力', '岩石', '钢', '冰', '幽灵', '龙', '恶',
]);

describe('shared/pokemonMega — 50 Mega/Primal catalog, sprites & max-tier resolution', () => {
  it('contains exactly 48 official Mega forms + 2 Primal Reversion forms with valid metadata', () => {
    assert.equal(POKEMON_MEGA_FORMS.length, 50);

    const megaCount = POKEMON_MEGA_FORMS.filter((f) => f.kind === 'mega').length;
    const primalCount = POKEMON_MEGA_FORMS.filter((f) => f.kind === 'primal').length;
    assert.equal(megaCount, 48);
    assert.equal(primalCount, 2);

    const formIds = new Set<number>();
    const baseIds = new Set<number>();

    for (const form of POKEMON_MEGA_FORMS) {
      assert.ok(Number.isInteger(form.formId) && form.formId >= 10033);
      assert.equal(formIds.has(form.formId), false, `duplicate formId ${form.formId}`);
      formIds.add(form.formId);
      baseIds.add(form.basePokemonId);

      assert.ok(form.basePokemonId >= 1 && form.basePokemonId <= POKEMON_CHINESE_NAMES.length);
      const baseZhName = POKEMON_CHINESE_NAMES[form.basePokemonId - 1];
      assert.ok(baseZhName && form.chineseName.includes(baseZhName), `${form.chineseName} should include ${baseZhName}`);
      assert.ok(form.englishName.length > 0);
      assert.ok(form.ability.length > 0);
      assert.ok(form.types.length >= 1 && form.types.length <= 2);
      for (const typeName of form.types) {
        assert.ok(VALID_CHINESE_TYPES.has(typeName), `invalid Chinese type "${typeName}" on ${form.formId}`);
      }
      assert.deepEqual(getPokemonMegaFormById(form.formId), form);
    }

    // 48 unique base species (Charizard #6 and Mewtwo #150 each have X and Y)
    assert.equal(baseIds.size, 48);

    const primalKyogre = getPokemonMegaFormById(10077);
    const primalGroudon = getPokemonMegaFormById(10078);
    assert.equal(primalKyogre?.basePokemonId, 382);
    assert.equal(primalKyogre?.kind, 'primal');
    assert.equal(primalKyogre?.chineseName, '原始盖欧卡');
    assert.equal(primalGroudon?.basePokemonId, 383);
    assert.equal(primalGroudon?.kind, 'primal');
    assert.equal(primalGroudon?.chineseName, '原始固拉多');
  });

  it('has all 50 trimmed transparent RGBA PNG sprites present and readable on disk', async () => {
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    for (const form of POKEMON_MEGA_FORMS) {
      const spritePath = path.join(POKEMON_AVATARS_DIR, `${form.formId}.png`);
      assert.equal(fs.existsSync(spritePath), true, `missing sprite ${spritePath}`);
      const buf = fs.readFileSync(spritePath);
      assert.ok(buf.length > 100, `sprite ${form.formId}.png unexpectedly tiny (${buf.length} bytes)`);
      assert.equal(buf.subarray(0, 8).equals(pngSignature), true, `${form.formId}.png invalid PNG header`);

      const meta = await sharp(buf).metadata();
      assert.equal(meta.format, 'png');
      assert.equal(meta.channels, 4, `${form.formId}.png must be RGBA`);
      assert.equal(meta.hasAlpha, true, `${form.formId}.png must preserve alpha`);
      assert.ok(meta.width && meta.height && meta.width === meta.height, `${form.formId}.png must be square`);
      assert.ok(meta.width >= 32 && meta.width <= 128, `${form.formId}.png size out of range: ${meta.width}`);
    }
  });

  it('resolves single, dual (Charizard X default / Mewtwo Y default), and non-Mega species accurately', () => {
    // Dual forms: Charizard (#6) & Mewtwo (#150) only
    assert.equal(hasDualMegaForms(6), true);
    assert.equal(hasDualMegaForms(150), true);
    assert.equal(hasDualMegaForms(3), false);
    assert.equal(hasDualMegaForms(382), false);
    assert.equal(hasDualMegaForms(25), false);
    assert.equal(hasDualMegaForms(null), false);

    assert.equal(getPokemonMegaForms(6).length, 2);
    assert.equal(getPokemonMegaForms(150).length, 2);
    assert.equal(getPokemonMegaForms(3).length, 1);
    assert.equal(getPokemonMegaForms(25).length, 0);

    // Charizard defaults to X (black Charizard)
    assert.equal(resolvePokemonMegaForm(6)?.formId, 10034);
    assert.equal(resolvePokemonMegaForm(6, 'x')?.formId, 10034);
    assert.equal(resolvePokemonMegaForm(6, 'y')?.formId, 10035);

    // Mewtwo defaults to Y
    assert.equal(resolvePokemonMegaForm(150)?.formId, 10044);
    assert.equal(resolvePokemonMegaForm(150, 'y')?.formId, 10044);
    assert.equal(resolvePokemonMegaForm(150, 'x')?.formId, 10043);

    // Single-form Mega & Primal
    assert.equal(resolvePokemonMegaForm(3)?.formId, 10033);
    assert.equal(resolvePokemonMegaForm(382)?.formId, 10077);
    assert.equal(resolvePokemonMegaForm(383)?.formId, 10078);
    assert.equal(resolvePokemonMegaForm(384)?.formId, 10079);

    // Non-Mega species
    assert.equal(resolvePokemonMegaForm(25), null);
    assert.equal(resolvePokemonMegaForm(151), null);
    assert.equal(resolvePokemonMegaForm(undefined), null);
  });

  it('evaluates isMaxReasoningTier strictly across multi-tier, unordered, unknown-top, single-tier, and baked-variant models', () => {
    // Multi-tier standard Codex / Claude / AGY / Pi lists
    assert.equal(
      isMaxReasoningTier({
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      true,
    );
    assert.equal(
      isMaxReasoningTier({
        model: 'gpt-6.3-astra',
        reasoningEffort: 'high',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      }),
      false,
    );
    assert.equal(
      isMaxReasoningTier({
        model: 'claude-opus-4-6-thinking',
        reasoningEffort: 'MAX',
        supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      }),
      true,
    );
    assert.equal(
      isMaxReasoningTier({
        model: 'claude-opus-4-6-thinking',
        reasoningEffort: null,
        supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      }),
      false,
    );

    // Unordered known tiers still pick canonical highest rank
    assert.equal(
      isMaxReasoningTier({
        model: 'unordered-model',
        reasoningEffort: 'high',
        supportedReasoningEfforts: ['high', 'low', 'medium'],
      }),
      true,
    );
    assert.equal(
      isMaxReasoningTier({
        model: 'unordered-model',
        reasoningEffort: 'medium',
        supportedReasoningEfforts: ['high', 'low', 'medium'],
      }),
      false,
    );

    // Unknown custom top tier falls back to last item
    assert.equal(
      isMaxReasoningTier({
        model: 'future-model',
        reasoningEffort: 'ultra',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'ultra'],
      }),
      true,
    );
    assert.equal(
      isMaxReasoningTier({
        model: 'future-model',
        reasoningEffort: 'high',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'ultra'],
      }),
      false,
    );

    // Single-tier effort list NEVER falsely lights up Mega
    assert.equal(
      isMaxReasoningTier({
        model: 'single-effort-model',
        reasoningEffort: 'high',
        supportedReasoningEfforts: ['high'],
      }),
      false,
    );

    // Baked-effort variants without independent reasoning efforts
    const bakedModels = [
      { id: 'gemini-3.1-pro-low', label: 'Gemini 3.1 Pro (Low)' },
      { id: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)' },
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'tiered-high', label: 'Tiered (High)' },
      { id: 'tiered-max', label: 'Tiered (Max)' },
      { id: 'gemini-3-pro-preview', label: 'Gemini 3 Pro Preview' },
      { id: 'unlabeled-high', label: 'Unlabeled Custom Model' },
    ];

    assert.equal(isMaxReasoningTier({ model: 'gemini-3.1-pro-high', providerModels: bakedModels }), true);
    assert.equal(isMaxReasoningTier({ model: 'gemini-3.1-pro-low', providerModels: bakedModels }), false);
    assert.equal(isMaxReasoningTier({ model: 'gemini-4-neon-high', providerModels: bakedModels }), true);
    assert.equal(isMaxReasoningTier({ model: 'tiered-high', providerModels: bakedModels }), false);
    assert.equal(isMaxReasoningTier({ model: 'tiered-max', providerModels: bakedModels }), true);
    assert.equal(isMaxReasoningTier({ model: 'gemini-3-pro-preview', providerModels: bakedModels }), false);
    assert.equal(isMaxReasoningTier({ model: 'unlabeled-high', providerModels: bakedModels }), false);
  });

  it('resolves legacy null agent model/effort from provider defaults and computes isMaxTier accurately', () => {
    const codexModels = [
      {
        id: 'gpt-6.3-astra',
        label: 'GPT-6.3-Astra',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
      },
    ];

    // Legacy null agent inherits provider default model + xhigh -> Mega active!
    const inheritedMax = resolveEffectiveAgentModelAndEffort({
      agentModel: null,
      agentReasoningEffort: null,
      providerDefaultModel: 'gpt-6.3-astra',
      providerDefaultReasoningEffort: 'xhigh',
      models: codexModels,
    });
    assert.deepEqual(inheritedMax, {
      model: 'gpt-6.3-astra',
      modelLabel: 'GPT-6.3-Astra',
      reasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      isMaxTier: true,
    });

    // When provider default effort is unsupported by selected model, falls back to model's defaultReasoningEffort
    const modelFallback = resolveEffectiveAgentModelAndEffort({
      agentModel: 'gpt-6.2-sol',
      agentReasoningEffort: null,
      providerDefaultModel: 'gpt-6.3-astra',
      providerDefaultReasoningEffort: 'xhigh',
      models: codexModels,
    });
    assert.equal(modelFallback.model, 'gpt-6.2-sol');
    assert.equal(modelFallback.reasoningEffort, 'low');
    assert.equal(modelFallback.isMaxTier, false);

    // When neither provider nor model supplies a default effort, stays null (never fabricates first tier like 'none')
    const unknownEffort = resolveEffectiveAgentModelAndEffort({
      agentModel: null,
      agentReasoningEffort: null,
      providerDefaultModel: 'claude-opus-4-6-thinking',
      providerDefaultReasoningEffort: null,
      models: [
        {
          id: 'claude-opus-4-6-thinking',
          label: 'Claude Opus 4.6 Thinking',
          supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
      ],
    });
    assert.equal(unknownEffort.model, 'claude-opus-4-6-thinking');
    assert.equal(unknownEffort.reasoningEffort, null);
    assert.equal(unknownEffort.isMaxTier, false);

    // Baked high-tier model with no independent effort list resolves effort=null and isMaxTier=true
    const bakedHigh = resolveEffectiveAgentModelAndEffort({
      agentModel: null,
      agentReasoningEffort: null,
      providerDefaultModel: 'gemini-4-neon-high',
      providerDefaultReasoningEffort: 'high',
      models: [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }],
    });
    assert.equal(bakedHigh.model, 'gemini-4-neon-high');
    assert.equal(bakedHigh.reasoningEffort, null);
    assert.equal(bakedHigh.isMaxTier, true);

    // Seamless legacy compatibility: DB still holds baked-suffix ID (`gemini-4-neon-high`)
    // while AGY catalog is now aggregated into `gemini-4-neon` with independent effort tiers
    const aggregatedAgyModels = [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        defaultReasoningEffort: 'high',
        supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      },
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
      },
    ];

    const normalizedLegacyHigh = resolveEffectiveAgentModelAndEffort({
      agentModel: 'gemini-4-neon-high',
      agentReasoningEffort: null,
      providerDefaultModel: 'gemini-4-neon',
      providerDefaultReasoningEffort: 'low',
      models: aggregatedAgyModels,
    });
    assert.deepEqual(normalizedLegacyHigh, {
      model: 'gemini-4-neon',
      modelLabel: 'Gemini 4 Neon',
      reasoningEffort: 'high',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      isMaxTier: false,
    });

    const normalizedLegacyXhigh = resolveEffectiveAgentModelAndEffort({
      agentModel: 'gemini-4-neon-xhigh',
      agentReasoningEffort: null,
      models: aggregatedAgyModels,
    });
    assert.deepEqual(normalizedLegacyXhigh, {
      model: 'gemini-4-neon',
      modelLabel: 'Gemini 4 Neon',
      reasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      isMaxTier: true,
    });

    // Explicit agentReasoningEffort overrides suffix effort on legacy DB rows
    const normalizedLegacyExplicitOverride = resolveEffectiveAgentModelAndEffort({
      agentModel: 'gemini-4-neon-high',
      agentReasoningEffort: 'xhigh',
      models: aggregatedAgyModels,
    });
    assert.deepEqual(normalizedLegacyExplicitOverride, {
      model: 'gemini-4-neon',
      modelLabel: 'Gemini 4 Neon',
      reasoningEffort: 'xhigh',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
      isMaxTier: true,
    });

    // Legacy suffixed model whose suffix IS the highest tier in its aggregated family activates Mega
    const normalizedOpusHigh = resolveEffectiveAgentModelAndEffort({
      agentModel: 'claude-opus-5-5-high',
      agentReasoningEffort: null,
      models: aggregatedAgyModels,
    });
    assert.equal(normalizedOpusHigh.model, 'claude-opus-5-5');
    assert.equal(normalizedOpusHigh.modelLabel, 'Claude Opus 5.5');
    assert.equal(normalizedOpusHigh.reasoningEffort, 'high');
    assert.equal(normalizedOpusHigh.isMaxTier, true);

    // Direct isMaxReasoningTier also evaluates legacy suffixed IDs accurately against aggregated catalog
    assert.equal(
      isMaxReasoningTier({ model: 'gemini-4-neon-high', providerModels: aggregatedAgyModels }),
      false,
    );
    assert.equal(
      isMaxReasoningTier({ model: 'gemini-4-neon-xhigh', providerModels: aggregatedAgyModels }),
      true,
    );
  });

  it('supports universal official Shiny forms across all #1-#1025 species and all 50 Mega/Primal forms on disk', async () => {
    // Shiny catalog stays cleanly separate from the 50 official Mega/Primal catalog entries.
    assert.equal(POKEMON_MEGA_FORMS.length, 50);
    assert.equal(hasPokemonShinyForm(384), true);
    assert.equal(hasPokemonShinyForm(6), true);
    assert.equal(hasPokemonShinyForm(151), true);
    assert.equal(hasPokemonShinyForm(1025), true);
    assert.equal(hasPokemonShinyForm(0), false);
    assert.equal(hasPokemonShinyForm(1026), false);
    assert.equal(hasPokemonShinyForm(null), false);

    // Rayquaza curated black names
    const shinyBase = resolvePokemonShinyForm(384, null);
    const shinyMega = resolvePokemonShinyForm(384, 10079);
    assert.ok(shinyBase);
    assert.ok(shinyMega);
    assert.equal(shinyBase.shinyId, 20384);
    assert.equal(shinyBase.spriteFile, '384-shiny.png');
    assert.equal(shinyBase.chineseName, '黑色烈空坐');
    assert.equal(shinyMega.shinyId, 30079);
    assert.equal(shinyMega.spriteFile, '10079-shiny.png');
    assert.equal(shinyMega.chineseName, '黑色超级烈空坐');

    // Universal base + Mega + Primal shiny resolution (Mew, Deoxys, Mega Gardevoir, Primal Groudon, Dual Charizard X/Y)
    assert.equal(resolvePokemonShinyForm(151, null)?.shinyId, 20151);
    assert.equal(resolvePokemonShinyForm(151, null)?.chineseName, '闪光梦幻');
    assert.equal(resolvePokemonShinyForm(386, null)?.shinyId, 20386);
    assert.equal(resolvePokemonShinyForm(386, null)?.chineseName, '闪光代欧奇希斯');
    assert.equal(resolvePokemonShinyForm(282, 10051)?.shinyId, 30051);
    assert.equal(resolvePokemonShinyForm(282, 10051)?.chineseName, '闪光超级沙奈朵');
    assert.equal(resolvePokemonShinyForm(383, 10078)?.shinyId, 30078);
    assert.equal(resolvePokemonShinyForm(383, 10078)?.chineseName, '闪光原始固拉多');
    assert.equal(resolvePokemonShinyForm(6, 10034)?.shinyId, 30034);
    assert.equal(resolvePokemonShinyForm(6, 10035)?.shinyId, 30035);
    // Rejects mismatched (basePokemonId, megaFormId) pair
    assert.equal(resolvePokemonShinyForm(151, 10079), null);

    assert.deepEqual(getPokemonShinyFormById(20384), shinyBase);
    assert.deepEqual(getPokemonShinyFormById(30079), shinyMega);
    assert.equal(getPokemonShinyFormById(20151)?.basePokemonId, 151);
    assert.equal(getPokemonShinyFormById(30051)?.basePokemonId, 282);
    assert.equal(getPokemonShinyFormById(10079), null);
    assert.equal(getBasePokemonIdForFormId(384), 384);
    assert.equal(getBasePokemonIdForFormId(10079), 384);
    assert.equal(getBasePokemonIdForFormId(20384), 384);
    assert.equal(getBasePokemonIdForFormId(30079), 384);
    assert.equal(getBasePokemonIdForFormId(20151), 151);
    assert.equal(getBasePokemonIdForFormId(30051), 282);

    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // Verify ALL 1,025 base shiny sprites exist with valid PNG header
    for (let id = 1; id <= POKEMON_CHINESE_NAMES.length; id += 1) {
      const shinyPath = path.join(POKEMON_AVATARS_DIR, `${id}-shiny.png`);
      assert.equal(fs.existsSync(shinyPath), true, `missing base shiny sprite ${shinyPath}`);
      const fd = fs.openSync(shinyPath, 'r');
      try {
        const header = Buffer.alloc(8);
        fs.readSync(fd, header, 0, 8, 0);
        assert.equal(header.equals(pngSignature), true, `${id}-shiny.png invalid PNG header`);
      } finally {
        fs.closeSync(fd);
      }
    }

    // Verify ALL 50 Mega/Primal shiny sprites exist as square RGBA PNGs matching their normal Mega/Primal dimensions
    for (const mega of POKEMON_MEGA_FORMS) {
      const shinyPath = path.join(POKEMON_AVATARS_DIR, `${mega.formId}-shiny.png`);
      const refPath = path.join(POKEMON_AVATARS_DIR, `${mega.formId}.png`);
      assert.equal(fs.existsSync(shinyPath), true, `missing mega shiny sprite ${shinyPath}`);
      const buf = fs.readFileSync(shinyPath);
      assert.equal(buf.subarray(0, 8).equals(pngSignature), true, `${mega.formId}-shiny.png invalid PNG header`);
      const [meta, refMeta] = await Promise.all([sharp(buf).metadata(), sharp(refPath).metadata()]);
      assert.equal(meta.format, 'png');
      assert.equal(meta.channels, 4, `${mega.formId}-shiny.png must be RGBA`);
      assert.equal(meta.hasAlpha, true, `${mega.formId}-shiny.png must preserve alpha`);
      assert.equal(meta.width, refMeta.width, `${mega.formId}-shiny.png width should match ${mega.formId}.png`);
      assert.equal(meta.height, refMeta.height, `${mega.formId}-shiny.png height should match ${mega.formId}.png`);
    }
    assert.equal(POKEMON_SHINY_FORMS.length >= 2, true);
  });
});
