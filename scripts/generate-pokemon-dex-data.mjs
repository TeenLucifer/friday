#!/usr/bin/env node
/**
 * Offline generator for `shared/pokemonDexData.ts` (#1-#1025 official zh-Hans Pokédex data).
 *
 * Primary source: PokeAPI official CSV dataset (`language_id = 12`, zh-Hans):
 *   - pokemon_species_names.csv (genus + zh-Hans name)
 *   - pokemon_species_flavor_text.csv (official zh-Hans Pokédex flavor text)
 *   - pokemon_types.csv + type_names.csv (official zh-Hans types ordered by slot)
 *   - pokemon_abilities.csv + ability_names.csv (official zh-Hans abilities ordered by slot, deduped)
 *
 * Fallback for the 5 mythicals whose zh-Hans flavor text is missing in PokeAPI
 * (#494 比克提尼, #648 美洛耶塔, #649 盖诺赛克特, #720 胡帕, #721 波尔凯尼恩):
 *   - `42arch/pokemon-dataset-zh` official mainline `pokedex_entries` (excluding multi-form concatenated text).
 *
 * Usage:
 *   node scripts/generate-pokemon-dex-data.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(REPO_ROOT, 'shared', 'pokemonDexData.ts');

const MAX_POKEMON_ID = 1025;
const ZH_HANS_LANGUAGE_ID = 12;

const POKEAPI_CSV_BASE = 'https://raw.githubusercontent.com/PokeAPI/pokeapi/master/data/v2/csv';
const ARCH42_POKEMON_BASE = 'https://raw.githubusercontent.com/42arch/pokemon-dataset-zh/main/data/pokemon';

/**
 * Preferred mainline version priority (higher index = higher priority).
 * Newer official mainline games are preferred over older generations.
 */
const PREFERRED_VERSION_IDS = [
  23, // x
  24, // y
  25, // omega-ruby
  26, // alpha-sapphire
  27, // sun
  28, // moon
  29, // ultra-sun
  30, // ultra-moon
  31, // lets-go-pikachu
  32, // lets-go-eevee
  35, // the-isle-of-armor-sword
  50, // the-isle-of-armor-shield
  36, // the-crown-tundra-sword
  51, // the-crown-tundra-shield
  33, // sword
  34, // shield
  37, // brilliant-diamond
  38, // shining-pearl
  39, // legends-arceus
  42, // the-teal-mask-scarlet
  52, // the-teal-mask-violet
  43, // the-indigo-disk-scarlet
  53, // the-indigo-disk-violet
  40, // scarlet
  41, // violet
  47, // legends-za
];

const VERSION_PRIORITY = new Map(PREFERRED_VERSION_IDS.map((id, idx) => [id, idx + 1]));

/** RFC-4180 CSV parser supporting quoted multiline fields and escaped `""`. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function csvToObjects(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return [];
  const header = rows[0].map((col) => col.trim());
  const out = [];
  for (let i = 1; i < rows.length; i += 1) {
    const r = rows[i];
    if (r.length === 1 && r[0] === '') continue;
    const obj = {};
    for (let j = 0; j < header.length; j += 1) {
      obj[header[j]] = r[j] ?? '';
    }
    out.push(obj);
  }
  return out;
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return res.text();
}

/**
 * Cleans official zh-Hans Pokédex flavor text into a single tidy Chinese sentence:
 * - Removes control characters (`\f`, `\r`, `\n`, `\t`, soft hyphens, zero-width chars);
 * - Preserves a single space only when an ASCII alphanumeric token borders another ASCII alphanumeric token;
 * - Collapses redundant whitespace and trims.
 */
function cleanFlavorText(raw) {
  let s = String(raw ?? '');
  // Preserve word boundary if newline/control separates two ASCII word chars.
  s = s.replace(/([A-Za-z0-9])[\r\n\f\t]+([A-Za-z0-9])/g, '$1 $2');
  // Strip remaining line breaks, form feeds, tabs, and other ASCII control chars.
  s = s.replace(/[\u0000-\u001F\u007F\u00AD\u200B-\u200D\uFEFF]+/g, '');
  // Replace ideographic space with regular space, then remove spaces adjacent to CJK/full-width punctuation.
  s = s.replace(/\u3000+/g, ' ');
  s = s.replace(/([\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF])\s+/g, '$1');
  s = s.replace(/\s+([\u3000-\u303F\u4E00-\u9FFF\uFF00-\uFFEF])/g, '$1');
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s;
}

/**
 * Selects a clean single-form official mainline entry from `42arch/pokemon-dataset-zh`
 * `pokedex_entries` (avoiding multi-form concatenated entries containing `（...形态）`/`（...卡带）`/`（...胡帕）`).
 */
function pickCleanArch42Entry(pokedexEntries) {
  if (!Array.isArray(pokedexEntries)) return null;
  const multiFormNoisePattern = /（[^）]{1,12}(?:形态|卡带|胡帕|的样子)）/;

  const candidates = [];
  for (let genIdx = 0; genIdx < pokedexEntries.length; genIdx += 1) {
    const gen = pokedexEntries[genIdx];
    if (!gen || !Array.isArray(gen.versions)) continue;
    for (let verIdx = 0; verIdx < gen.versions.length; verIdx += 1) {
      const ver = gen.versions[verIdx];
      const cleaned = cleanFlavorText(ver?.text ?? '');
      if (!cleaned) continue;
      if (multiFormNoisePattern.test(cleaned)) continue;
      candidates.push({
        genIdx,
        verIdx,
        text: cleaned,
      });
    }
  }

  if (candidates.length === 0) return null;
  // Prefer newest generation, then latest version within that generation.
  candidates.sort((a, b) => (b.genIdx - a.genIdx) || (b.verIdx - a.verIdx));
  return candidates[0].text;
}

async function fetchArch42FallbackFlavorText(id, zhName) {
  const padded = String(id).padStart(4, '0');
  const fileName = `${padded}-${zhName}.json`;
  const url = `${ARCH42_POKEMON_BASE}/${encodeURIComponent(fileName)}`;
  const rawJson = await fetchText(url);
  const parsed = JSON.parse(rawJson);
  const picked = pickCleanArch42Entry(parsed.pokedex_entries);
  if (!picked) {
    throw new Error(`No clean pokedex_entries found in 42arch dataset for #${id} ${zhName}`);
  }
  return picked;
}

async function main() {
  console.log('Fetching PokeAPI official CSV files...');
  const [
    speciesNamesCsv,
    flavorTextCsv,
    pokemonTypesCsv,
    typeNamesCsv,
    pokemonAbilitiesCsv,
    abilityNamesCsv,
  ] = await Promise.all([
    fetchText(`${POKEAPI_CSV_BASE}/pokemon_species_names.csv`),
    fetchText(`${POKEAPI_CSV_BASE}/pokemon_species_flavor_text.csv`),
    fetchText(`${POKEAPI_CSV_BASE}/pokemon_types.csv`),
    fetchText(`${POKEAPI_CSV_BASE}/type_names.csv`),
    fetchText(`${POKEAPI_CSV_BASE}/pokemon_abilities.csv`),
    fetchText(`${POKEAPI_CSV_BASE}/ability_names.csv`),
  ]);

  // 1. Species zh-Hans name & genus
  const zhNameById = new Map();
  const genusById = new Map();
  for (const row of csvToObjects(speciesNamesCsv)) {
    const id = Number(row.pokemon_species_id);
    const langId = Number(row.local_language_id);
    if (langId !== ZH_HANS_LANGUAGE_ID || id < 1 || id > MAX_POKEMON_ID) continue;
    const name = row.name.trim();
    const genus = row.genus.trim();
    if (name) zhNameById.set(id, name);
    if (genus) genusById.set(id, genus);
  }

  // 2. Type names (zh-Hans) & pokemon types ordered by slot
  const typeNameById = new Map();
  for (const row of csvToObjects(typeNamesCsv)) {
    const typeId = Number(row.type_id);
    const langId = Number(row.local_language_id);
    if (langId === ZH_HANS_LANGUAGE_ID && row.name.trim()) {
      typeNameById.set(typeId, row.name.trim());
    }
  }

  const rawTypesByPokemon = new Map();
  for (const row of csvToObjects(pokemonTypesCsv)) {
    const pokemonId = Number(row.pokemon_id);
    if (pokemonId < 1 || pokemonId > MAX_POKEMON_ID) continue;
    const typeId = Number(row.type_id);
    const slot = Number(row.slot);
    const list = rawTypesByPokemon.get(pokemonId) ?? [];
    list.push({ slot, typeId });
    rawTypesByPokemon.set(pokemonId, list);
  }

  // 3. Ability names (zh-Hans) & pokemon abilities ordered by slot (deduped)
  const abilityNameById = new Map();
  for (const row of csvToObjects(abilityNamesCsv)) {
    const abilityId = Number(row.ability_id);
    const langId = Number(row.local_language_id);
    if (langId === ZH_HANS_LANGUAGE_ID && row.name.trim()) {
      abilityNameById.set(abilityId, row.name.trim());
    }
  }

  const rawAbilitiesByPokemon = new Map();
  for (const row of csvToObjects(pokemonAbilitiesCsv)) {
    const pokemonId = Number(row.pokemon_id);
    if (pokemonId < 1 || pokemonId > MAX_POKEMON_ID) continue;
    const abilityId = Number(row.ability_id);
    const slot = Number(row.slot);
    const list = rawAbilitiesByPokemon.get(pokemonId) ?? [];
    list.push({ slot, abilityId });
    rawAbilitiesByPokemon.set(pokemonId, list);
  }

  // 4. Flavor text (zh-Hans) preferring newer mainline versions
  const bestFlavorById = new Map();
  for (const row of csvToObjects(flavorTextCsv)) {
    const id = Number(row.species_id);
    const langId = Number(row.language_id);
    if (langId !== ZH_HANS_LANGUAGE_ID || id < 1 || id > MAX_POKEMON_ID) continue;
    const cleaned = cleanFlavorText(row.flavor_text);
    if (!cleaned) continue;
    const versionId = Number(row.version_id);
    const priority = VERSION_PRIORITY.get(versionId) ?? 0;
    const prev = bestFlavorById.get(id);
    if (!prev || priority > prev.priority || (priority === prev.priority && versionId > prev.versionId)) {
      bestFlavorById.set(id, { priority, versionId, text: cleaned });
    }
  }

  // 5. Fill missing flavor texts from 42arch/pokemon-dataset-zh
  const missingFlavorIds = [];
  for (let id = 1; id <= MAX_POKEMON_ID; id += 1) {
    if (!bestFlavorById.has(id)) {
      missingFlavorIds.push(id);
    }
  }
  console.log(`PokeAPI zh-Hans flavor_text coverage: ${MAX_POKEMON_ID - missingFlavorIds.length}/${MAX_POKEMON_ID}. Filling ${missingFlavorIds.length} missing species from 42arch/pokemon-dataset-zh: [${missingFlavorIds.join(', ')}]`);

  for (const id of missingFlavorIds) {
    const zhName = zhNameById.get(id);
    if (!zhName) {
      throw new Error(`Missing zh-Hans species name for #${id}`);
    }
    const text = await fetchArch42FallbackFlavorText(id, zhName);
    console.log(`  Filled #${id} ${zhName}: ${text}`);
    bestFlavorById.set(id, { priority: -1, versionId: 0, text });
  }

  // 6. Build indexed dictionaries + compact tuple table
  const typeDict = [];
  const typeIndexMap = new Map();
  const internType = (name) => {
    let idx = typeIndexMap.get(name);
    if (idx === undefined) {
      idx = typeDict.length;
      typeDict.push(name);
      typeIndexMap.set(name, idx);
    }
    return idx;
  };

  const abilityDict = [];
  const abilityIndexMap = new Map();
  const internAbility = (name) => {
    let idx = abilityIndexMap.get(name);
    if (idx === undefined) {
      idx = abilityDict.length;
      abilityDict.push(name);
      abilityIndexMap.set(name, idx);
    }
    return idx;
  };

  const genusDict = [];
  const genusIndexMap = new Map();
  const internGenus = (name) => {
    let idx = genusIndexMap.get(name);
    if (idx === undefined) {
      idx = genusDict.length;
      genusDict.push(name);
      genusIndexMap.set(name, idx);
    }
    return idx;
  };

  const compactRows = [];
  for (let id = 1; id <= MAX_POKEMON_ID; id += 1) {
    const genus = genusById.get(id);
    if (!genus) {
      throw new Error(`Missing zh-Hans genus for #${id}`);
    }

    const typeEntries = (rawTypesByPokemon.get(id) ?? []).sort((a, b) => a.slot - b.slot);
    const typeNames = [];
    for (const entry of typeEntries) {
      const name = typeNameById.get(entry.typeId);
      if (!name) throw new Error(`Missing zh-Hans type name for type_id=${entry.typeId} (pokemon #${id})`);
      if (!typeNames.includes(name)) typeNames.push(name);
    }
    if (typeNames.length === 0) {
      throw new Error(`Missing types for #${id}`);
    }

    const abilityEntries = (rawAbilitiesByPokemon.get(id) ?? []).sort((a, b) => a.slot - b.slot);
    const abilityNames = [];
    for (const entry of abilityEntries) {
      const name = abilityNameById.get(entry.abilityId);
      if (!name) throw new Error(`Missing zh-Hans ability name for ability_id=${entry.abilityId} (pokemon #${id})`);
      if (!abilityNames.includes(name)) abilityNames.push(name);
    }
    if (abilityNames.length === 0) {
      throw new Error(`Missing abilities for #${id}`);
    }

    const flavorText = bestFlavorById.get(id)?.text ?? '';
    if (!flavorText) {
      throw new Error(`Missing flavorText for #${id}`);
    }
    if (/[\r\n\f\t]/.test(flavorText)) {
      throw new Error(`Uncleaned control char in flavorText for #${id}: ${JSON.stringify(flavorText)}`);
    }

    compactRows.push([
      internGenus(genus),
      typeNames.map(internType),
      abilityNames.map(internAbility),
      flavorText,
    ]);
  }

  // 7. Emit compact TypeScript module
  const formatStringArrayLines = (items, perLine = 10) => {
    const lines = [];
    for (let i = 0; i < items.length; i += perLine) {
      lines.push(`  ${items.slice(i, i + perLine).map((item) => JSON.stringify(item)).join(', ')},`);
    }
    return lines.join('\n');
  };

  const rowLines = compactRows.map((tuple) => `  ${JSON.stringify(tuple)},`).join('\n');

  const tsContent = `/**
 * Offline National Pokédex (#1-#1025) official Simplified Chinese (zh-Hans) metadata catalog.
 *
 * Single source of truth shared between server (\`@shared/pokemonDexData.js\`) and client
 * (\`@shared/pokemonDexData\`). Generated offline by \`scripts/generate-pokemon-dex-data.mjs\`
 * from PokeAPI official CSVs (1025/1025 genus, types, abilities; 1020/1025 flavor texts)
 * plus \`42arch/pokemon-dataset-zh\` official mainline entries for the 5 missing mythicals
 * (#494, #648, #649, #720, #721).
 */

export type PokemonDexMeta = {
  readonly id: number;
  readonly genus: string;
  readonly types: readonly string[];
  readonly abilities: readonly string[];
  readonly flavorText: string;
};

export const POKEMON_DEX_MIN_ID = 1;
export const POKEMON_DEX_MAX_ID = ${MAX_POKEMON_ID};

const TYPE_DICT: readonly string[] = [
${formatStringArrayLines(typeDict, 18)}
];

const ABILITY_DICT: readonly string[] = [
${formatStringArrayLines(abilityDict, 12)}
];

const GENUS_DICT: readonly string[] = [
${formatStringArrayLines(genusDict, 10)}
];

type CompactPokemonDexRow = readonly [
  genusIdx: number,
  typeIndices: readonly number[],
  abilityIndices: readonly number[],
  flavorText: string,
];

const COMPACT_DEX_ROWS: readonly CompactPokemonDexRow[] = [
${rowLines}
];

const DEX_META_CACHE: Array<PokemonDexMeta | undefined> = new Array(POKEMON_DEX_MAX_ID + 1);

/**
 * Returns official zh-Hans Pokédex metadata (genus, types, abilities, flavorText)
 * for any valid National Pokédex ID (#1-#1025), or \`null\` otherwise.
 */
export function getPokemonDexMeta(pokemonId: number | null | undefined): PokemonDexMeta | null {
  if (
    typeof pokemonId !== 'number'
    || !Number.isInteger(pokemonId)
    || pokemonId < POKEMON_DEX_MIN_ID
    || pokemonId > POKEMON_DEX_MAX_ID
  ) {
    return null;
  }

  const cached = DEX_META_CACHE[pokemonId];
  if (cached) {
    return cached;
  }

  const row = COMPACT_DEX_ROWS[pokemonId - 1];
  if (!row) {
    return null;
  }

  const meta: PokemonDexMeta = Object.freeze({
    id: pokemonId,
    genus: GENUS_DICT[row[0]] ?? '',
    types: Object.freeze(row[1].map((idx) => TYPE_DICT[idx] ?? '')),
    abilities: Object.freeze(row[2].map((idx) => ABILITY_DICT[idx] ?? '')),
    flavorText: row[3],
  });
  DEX_META_CACHE[pokemonId] = meta;
  return meta;
}
`;

  fs.writeFileSync(OUTPUT_PATH, tsContent, 'utf8');
  const stats = fs.statSync(OUTPUT_PATH);
  console.log(
    `Generated ${path.relative(REPO_ROOT, OUTPUT_PATH)}: ${compactRows.length} species, `
    + `${typeDict.length} types, ${abilityDict.length} abilities, ${genusDict.length} genera, `
    + `${(stats.size / 1024).toFixed(1)} KB.`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
