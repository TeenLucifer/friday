import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { runMigrations } from '@/modules/database/migrations.js';
import { createWorkbenchAgentsRepository } from '@/modules/database/repositories/agents.db.js';
import { INIT_SCHEMA_SQL, WORKBENCH_AGENTS_TABLES_SCHEMA_SQL } from '@/modules/database/schema.js';
import {
  BASE_FORM_POKEMON_IDS,
  calcAgentProgression,
  calcExpForLevel,
  calcExpFromTokens,
  calcLevelFromExp,
  EXP_CURVE_FACTOR,
  getPokemonEvolutions,
  isBaseFormPokemon,
  MAX_POKEMON_EXP,
  MAX_POKEMON_LEVEL,
  POKEMON_EVOLUTIONS,
  TOKENS_PER_EXP,
} from '@/shared/index.js';

describe('Pokémon agent progression, offline 1..1025 evolution catalog, and workbench_agents DB persistence', () => {
  it('computes smooth quadratic 18 * L^2 level curve accurately across all 1..100 level boundaries', () => {
    assert.equal(TOKENS_PER_EXP, 2_000);
    assert.equal(EXP_CURVE_FACTOR, 18);
    assert.equal(MAX_POKEMON_EXP, 180_000);
    assert.equal(calcExpFromTokens(-50_000), 0);
    assert.equal(calcExpFromTokens(0), 0);
    assert.equal(calcExpFromTokens(1_999), 0);
    assert.equal(calcExpFromTokens(2_000), 1);
    assert.equal(calcExpFromTokens(5_394_000), 2_697);
    assert.equal(calcExpFromTokens(Number.NaN), 0);

    // Lv.1 starts at 0 EXP, Lv.2 starts at 72 EXP, Lv.16 at 4,608 EXP (~9.2M tokens), Lv.100 caps at 180,000 EXP (360M tokens)
    assert.equal(calcExpForLevel(1), 0);
    assert.equal(calcExpForLevel(2), 72);
    assert.equal(calcExpForLevel(16), 4_608);
    assert.equal(calcExpForLevel(36), 23_328);
    assert.equal(calcExpForLevel(55), 54_450);
    assert.equal(calcExpForLevel(100), 180_000);

    assert.equal(calcLevelFromExp(-10), 1);
    assert.equal(calcLevelFromExp(0), 1);
    assert.equal(calcLevelFromExp(71), 1);

    for (let level = 2; level <= MAX_POKEMON_LEVEL; level += 1) {
      const threshold = EXP_CURVE_FACTOR * level ** 2;
      assert.equal(calcLevelFromExp(threshold - 1), level - 1, `threshold-1 for Lv.${level}`);
      assert.equal(calcLevelFromExp(threshold), level, `exact threshold for Lv.${level}`);
    }
    assert.equal(calcLevelFromExp(MAX_POKEMON_EXP + 999_999), MAX_POKEMON_LEVEL);
  });

  it('contains valid offline evolution chains for 1..1025 including Squirtle, Chansey, Eevee, Haunter, and identical server/client files', () => {
    // 1. Structural invariants across every edge
    const entries = Object.entries(POKEMON_EVOLUTIONS);
    assert.ok(entries.length >= 450, `expected >=450 evolving species, got ${entries.length}`);
    for (const [fromKey, edges] of entries) {
      const fromId = Number(fromKey);
      assert.ok(Number.isInteger(fromId) && fromId >= 1 && fromId <= 1025);
      assert.ok(edges.length >= 1);
      for (const edge of edges) {
        assert.ok(Number.isInteger(edge.to) && edge.to >= 1 && edge.to <= 1025 && edge.to !== fromId);
        assert.ok(Number.isInteger(edge.minLevel) && edge.minLevel >= 2);
        assert.ok(['level-up', 'item', 'happiness', 'trade', 'other'].includes(edge.trigger));
      }
    }

    // 2. Representative species
    assert.deepEqual(getPokemonEvolutions(7), [{ to: 8, minLevel: 16, trigger: 'level-up' }]);
    assert.deepEqual(getPokemonEvolutions(8), [{ to: 9, minLevel: 36, trigger: 'level-up' }]);
    assert.deepEqual(getPokemonEvolutions(9), []);
    assert.deepEqual(getPokemonEvolutions(113), [{ to: 242, minLevel: 20, trigger: 'happiness' }]);
    assert.deepEqual(getPokemonEvolutions(93), [{ to: 94, minLevel: 36, trigger: 'trade' }]);

    // Eevee (#133): all 8 branches (3 happiness @20, 5 item @32)
    const eeveeEdges = getPokemonEvolutions(133);
    assert.equal(eeveeEdges.length, 8);
    assert.deepEqual(
      eeveeEdges.filter((e) => e.trigger === 'happiness').map((e) => [e.to, e.minLevel]),
      [
        [196, 20],
        [197, 20],
        [700, 20],
      ],
    );
    assert.deepEqual(
      eeveeEdges.filter((e) => e.trigger === 'item').map((e) => [e.to, e.minLevel]),
      [
        [134, 32],
        [135, 32],
        [136, 32],
        [470, 32],
        [471, 32],
      ],
    );

    // 3. Base forms set for starter picker
    assert.ok(BASE_FORM_POKEMON_IDS.size >= 500);
    assert.equal(isBaseFormPokemon(1), true);
    assert.equal(isBaseFormPokemon(4), true);
    assert.equal(isBaseFormPokemon(7), true);
    assert.equal(isBaseFormPokemon(133), true);
    assert.equal(isBaseFormPokemon(172), true);
    assert.equal(isBaseFormPokemon(440), true);
    assert.equal(isBaseFormPokemon(493), true);
    assert.equal(isBaseFormPokemon(8), false);
    assert.equal(isBaseFormPokemon(9), false);
    assert.equal(isBaseFormPokemon(242), false);
    assert.equal(isBaseFormPokemon(134), false);

    // 4. Root shared/pokemonEvolution.ts is the single source of truth; server & client re-export it
    const repoRoot = process.cwd();
    const sharedPath = path.join(repoRoot, 'shared/pokemonEvolution.ts');
    assert.equal(fs.existsSync(sharedPath), true);
    const sharedSrc = fs.readFileSync(sharedPath, 'utf8');
    assert.match(sharedSrc, /export const POKEMON_EVOLUTIONS/);

    const serverSrc = fs.readFileSync(path.join(repoRoot, 'server/shared/pokemonEvolution.ts'), 'utf8').trim();
    const clientSrc = fs.readFileSync(path.join(repoRoot, 'src/shared/pokemonEvolution.ts'), 'utf8').trim();
    assert.match(serverSrc, /^export \* from ['"]@shared\/pokemonEvolution(?:\.js)?['"];?$/);
    assert.match(clientSrc, /^export \* from ['"]@shared\/pokemonEvolution(?:\.js)?['"];?$/);
  });

  it('calcAgentProgression handles unlocking evolutions, Eevee staged unlocks, everstone locking, and Lv.100 cap', () => {
    // Squirtle (#7) at 5.394M tokens -> 2,697 EXP -> Lv.12 (18*12^2=2,592 .. 18*13^2=3,042; below 16 -> not ready to evolve)
    const lv12 = calcAgentProgression(5_394_000, 7, false);
    assert.equal(lv12.expTokens, 5_394_000);
    assert.equal(lv12.exp, 2_697);
    assert.equal(lv12.level, 12);
    assert.equal(lv12.currentLevelExp, 2_592);
    assert.equal(lv12.nextLevelExp, 3_042);
    assert.equal(lv12.isMaxLevel, false);
    assert.equal(lv12.everstone, false);
    assert.deepEqual(lv12.availableEvolutions, []);

    // Squirtle (#7) at 9.216M tokens -> 4,608 EXP (18*16^2) -> Lv.16 -> unlocks Wartortle (#8)
    const lv16 = calcAgentProgression(9_216_000, 7, false);
    assert.equal(lv16.level, 16);
    assert.deepEqual(lv16.availableEvolutions, [{ to: 8, minLevel: 16, trigger: 'level-up' }]);

    // Everstone locks evolution even above required level
    const locked = calcAgentProgression(128_000_000, 7, true);
    assert.equal(locked.everstone, true);
    assert.deepEqual(locked.availableEvolutions, []);

    // Eevee (#133) at Lv.20 (7,200 EXP) unlocks only the 3 happiness branches; at Lv.32 (18,432 EXP) unlocks all 8
    const eeveeLv20 = calcAgentProgression(EXP_CURVE_FACTOR * 20 ** 2 * TOKENS_PER_EXP, 133, false);
    assert.equal(eeveeLv20.level, 20);
    assert.equal(eeveeLv20.availableEvolutions.length, 3);
    const eeveeLv32 = calcAgentProgression(EXP_CURVE_FACTOR * 32 ** 2 * TOKENS_PER_EXP, 133, false);
    assert.equal(eeveeLv32.level, 32);
    assert.equal(eeveeLv32.availableEvolutions.length, 8);

    // Lv.100 cap (360M tokens = 180,000 EXP)
    const maxProg = calcAgentProgression(400_000_000, 9, false);
    assert.equal(maxProg.level, 100);
    assert.equal(maxProg.isMaxLevel, true);
    assert.equal(maxProg.progressPct, 100);
    assert.equal(maxProg.currentLevelExp, 180_000);
    assert.equal(maxProg.nextLevelExp, 180_000);
    assert.deepEqual(maxProg.availableEvolutions, []);
  });

  it('migrates legacy workbench_agents idempotently and accumulates recordSessionTokens monotonically across sessions', () => {
    const db = new Database(':memory:');
    try {
      // Seed full baseline schema then replace `workbench_agents` with legacy table missing the 3 evolution columns.
      db.exec(INIT_SCHEMA_SQL);
      db.exec('DROP TABLE IF EXISTS workbench_agents;');
      db.exec(`
        CREATE TABLE workbench_agents (
          id TEXT PRIMARY KEY NOT NULL,
          node_id TEXT NOT NULL DEFAULT 'local',
          name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'general',
          provider TEXT NOT NULL DEFAULT 'agy',
          session_id TEXT,
          avatar_pokemon_id INTEGER,
          workspace_dir TEXT NOT NULL DEFAULT '',
          launch_cwd TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        INSERT INTO workbench_agents (id, node_id, name, role, provider, session_id, avatar_pokemon_id)
        VALUES ('eng-1', 'local', '工程 1 号', '工程全栈', 'agy', 'sess-1', 7);
      `);

      // Run migrations twice to verify full idempotency.
      runMigrations(db);
      runMigrations(db);

      const cols = (db.prepare('PRAGMA table_info(workbench_agents)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      assert.ok(cols.includes('exp_tokens'));
      assert.ok(cols.includes('session_token_snapshots_json'));
      assert.ok(cols.includes('everstone'));

      const repo = createWorkbenchAgentsRepository(() => db);
      const initial = repo.getAgent('eng-1');
      assert.ok(initial);
      assert.equal(initial.expTokens, 0);
      assert.deepEqual(initial.sessionTokenSnapshots, {});
      assert.equal(initial.everstone, false);

      // Monotonic & idempotent session token accumulation
      const r1 = repo.recordSessionTokens('eng-1', 'sess-1', 150_000, 'local');
      assert.equal(r1.updated, true);
      assert.equal(r1.delta, 150_000);
      assert.equal(r1.expTokens, 150_000);
      assert.deepEqual(r1.agent?.sessionTokenSnapshots, { 'sess-1': 150_000 });

      // Duplicate scan -> zero delta
      const r2 = repo.recordSessionTokens('eng-1', 'sess-1', 150_000, 'local');
      assert.equal(r2.updated, false);
      assert.equal(r2.delta, 0);
      assert.equal(r2.expTokens, 150_000);

      // Lower / truncated reading -> ignored, never decreases exp_tokens or snapshot
      const r3 = repo.recordSessionTokens('eng-1', 'sess-1', 80_000, 'local');
      assert.equal(r3.updated, false);
      assert.equal(r3.delta, 0);
      assert.equal(r3.expTokens, 150_000);
      assert.deepEqual(repo.getAgent('eng-1')?.sessionTokenSnapshots, { 'sess-1': 150_000 });

      // Incremental growth on same session -> only delta added
      const r4 = repo.recordSessionTokens('eng-1', 'sess-1', 220_000, 'local');
      assert.equal(r4.updated, true);
      assert.equal(r4.delta, 70_000);
      assert.equal(r4.expTokens, 220_000);

      // Switching to a brand-new session preserves previous EXP and adds new session's tokens
      const r5 = repo.recordSessionTokens('eng-1', 'sess-2', 90_000, 'local');
      assert.equal(r5.updated, true);
      assert.equal(r5.delta, 90_000);
      assert.equal(r5.expTokens, 310_000);
      assert.deepEqual(r5.agent?.sessionTokenSnapshots, { 'sess-1': 220_000, 'sess-2': 90_000 });

      // Wrong nodeId -> no-op
      const wrongNode = repo.recordSessionTokens('eng-1', 'sess-2', 500_000, 'node-remote');
      assert.equal(wrongNode.updated, false);
      assert.equal(wrongNode.agent, null);
      assert.equal(repo.getAgent('eng-1')?.expTokens, 310_000);

      // updateAgent preserves expTokens & snapshots when updating everstone / name
      const locked = repo.updateAgent('eng-1', { everstone: true });
      assert.equal(locked?.everstone, true);
      assert.equal(locked?.expTokens, 310_000);
      assert.deepEqual(locked?.sessionTokenSnapshots, { 'sess-1': 220_000, 'sess-2': 90_000 });

      // createAgent also works on fresh WORKBENCH_AGENTS_TABLES_SCHEMA_SQL with explicit fields
      const freshDb = new Database(':memory:');
      try {
        freshDb.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
        const freshRepo = createWorkbenchAgentsRepository(() => freshDb);
        const created = freshRepo.createAgent({
          id: 'eng-new',
          name: '新伙伴',
          avatarPokemonId: 133,
          expTokens: 80_000_000,
          sessionTokenSnapshots: { 'init-s1': 80_000_000 },
          everstone: true,
        });
        assert.equal(created.expTokens, 80_000_000);
        assert.deepEqual(created.sessionTokenSnapshots, { 'init-s1': 80_000_000 });
        assert.equal(created.everstone, true);
      } finally {
        freshDb.close();
      }
    } finally {
      db.close();
    }
  });

  it('idempotently recalculates replicated_agents level & exp from total_tokens on migration without bumping rev', () => {
    const db = new Database(':memory:');
    try {
      db.exec(INIT_SCHEMA_SQL);
      runMigrations(db);

      // Seed stale 10,000-tokens/EXP rows (online & offline cached remote agents)
      db.prepare(
        `INSERT INTO replicated_agents (
           owner_peer_id, agent_id, name, is_coordinator, avatar_pokemon_id,
           level, exp, total_tokens, everstone, status, rev, updated_hlc
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('peer-remote', 'remote-squirtle', '远端杰尼龟', 0, 7, 9, 819, 9_216_000, 0, 'active', 7, 'hlc-7');

      db.prepare(
        `INSERT INTO replicated_agents (
           owner_peer_id, agent_id, name, is_coordinator, avatar_pokemon_id,
           level, exp, total_tokens, everstone, status, rev, updated_hlc
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('peer-offline', 'offline-zero', '零经验缓存', 0, 1, 5, 125, 0, 0, 'active', 3, 'hlc-3');

      // Run migrations twice: both rows recalculate accurately and preserve rev / updated_hlc.
      runMigrations(db);
      runMigrations(db);

      const sq = db
        .prepare('SELECT level, exp, total_tokens, rev, updated_hlc FROM replicated_agents WHERE agent_id = ?')
        .get('remote-squirtle') as { level: number; exp: number; total_tokens: number; rev: number; updated_hlc: string };
      assert.equal(sq.exp, 4_608);
      assert.equal(sq.level, 16);
      assert.equal(sq.total_tokens, 9_216_000);
      assert.equal(sq.rev, 7);
      assert.equal(sq.updated_hlc, 'hlc-7');

      const zero = db
        .prepare('SELECT level, exp, rev, updated_hlc FROM replicated_agents WHERE agent_id = ?')
        .get('offline-zero') as { level: number; exp: number; rev: number; updated_hlc: string };
      assert.equal(zero.exp, 0);
      assert.equal(zero.level, 1);
      assert.equal(zero.rev, 3);
      assert.equal(zero.updated_hlc, 'hlc-3');
    } finally {
      db.close();
    }
  });
});
