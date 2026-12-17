import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  assertNoUnmigratedLegacyDataDir,
  isRealUserDatabasePath,
  isRealUserDataDir,
  isTestEnvironment,
  listFridayAssetDirectories,
  resolveFridayDataDir,
  resolveFridayDatabasePath,
} from '../data-dir.js';

describe('resolveFridayDataDir (strict ~/.friday + explicit FRIDAY_DATA_DIR override, zero .cloudcli fallback)', () => {
  it('always resolves to ~/.friday on both fresh and legacy-only hosts with zero .cloudcli fallback', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-strict-'));
    try {
      const fridayDir = path.join(tmpHome, '.friday');
      const legacyDir = path.join(tmpHome, '.cloudcli');

      // Fresh host
      assert.equal(resolveFridayDataDir({ homeDir: tmpHome, env: {} }), fridayDir);
      assert.equal(resolveFridayDatabasePath({ homeDir: tmpHome, env: {} }), path.join(fridayDir, 'auth.db'));
      assert.deepEqual(listFridayAssetDirectories({ homeDir: tmpHome, env: {} }), [
        path.join(fridayDir, 'assets'),
      ]);

      // Even when ~/.cloudcli exists on disk and ~/.friday does NOT, runtime NEVER falls back to ~/.cloudcli.
      fs.mkdirSync(legacyDir, { recursive: true });
      assert.equal(resolveFridayDataDir({ homeDir: tmpHome, env: {} }), fridayDir);
      assert.equal(resolveFridayDatabasePath({ homeDir: tmpHome, env: {} }), path.join(fridayDir, 'auth.db'));
      assert.deepEqual(listFridayAssetDirectories({ homeDir: tmpHome, env: {} }), [
        path.join(fridayDir, 'assets'),
      ]);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('honors only FRIDAY_DATA_DIR and DATABASE_PATH overrides and ignores legacy CLOUDCLI_* / FRIDAY_CONFIG_DIR env vars', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-env-'));
    try {
      const customFriday = path.join(tmpHome, 'custom-friday');
      const customCloudcli = path.join(tmpHome, 'custom-cloudcli');
      const customDb = path.join(tmpHome, 'custom.db');

      assert.equal(
        resolveFridayDataDir({
          homeDir: tmpHome,
          env: {
            FRIDAY_DATA_DIR: customFriday,
            CLOUDCLI_CONFIG_DIR: customCloudcli,
          },
        }),
        customFriday,
      );

      // Asset directory allowlist stays strictly inside the isolated FRIDAY_DATA_DIR (no ~/.friday or ~/.cloudcli bleed).
      assert.deepEqual(
        listFridayAssetDirectories({
          homeDir: tmpHome,
          env: { FRIDAY_DATA_DIR: customFriday },
        }),
        [path.join(customFriday, 'assets')],
      );

      // Legacy env vars are ignored in runtime.
      assert.equal(
        resolveFridayDataDir({
          homeDir: tmpHome,
          env: {
            FRIDAY_CONFIG_DIR: customCloudcli,
            CLOUDCLI_DATA_DIR: customCloudcli,
            CLOUDCLI_CONFIG_DIR: customCloudcli,
          },
        }),
        path.join(tmpHome, '.friday'),
      );

      assert.equal(
        resolveFridayDatabasePath({
          homeDir: tmpHome,
          env: {
            FRIDAY_DATA_DIR: customFriday,
            DATABASE_PATH: customDb,
          },
        }),
        customDb,
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('refuses unmigrated host startup when ~/.friday/auth.db is missing while ~/.cloudcli/auth.db exists', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-guard-'));
    try {
      const legacyDir = path.join(tmpHome, '.cloudcli');
      const fridayDir = path.join(tmpHome, '.friday');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'auth.db'), 'legacy-db');

      // 1. Default unset env with missing ~/.friday/auth.db -> refused.
      assert.throws(
        () => assertNoUnmigratedLegacyDataDir({ homeDir: tmpHome, env: {} }),
        (err: unknown) =>
          err instanceof Error
          && (err as Error & { code?: string }).code === 'UNMIGRATED_LEGACY_DATA_DIR'
          && err.message.includes('migrate-friday-data.mjs'),
      );

      // 2. 0-byte ~/.friday/auth.db placeholder -> STILL refused!
      fs.mkdirSync(fridayDir, { recursive: true });
      fs.writeFileSync(path.join(fridayDir, 'auth.db'), '');
      assert.throws(
        () => assertNoUnmigratedLegacyDataDir({ homeDir: tmpHome, env: {} }),
        (err: unknown) =>
          err instanceof Error
          && (err as Error & { code?: string }).code === 'UNMIGRATED_LEGACY_DATA_DIR',
      );

      // 3. Explicit FRIDAY_DATA_DIR / DATABASE_PATH pointing at default ~/.friday -> STILL refused!
      fs.unlinkSync(path.join(fridayDir, 'auth.db'));
      assert.throws(
        () =>
          assertNoUnmigratedLegacyDataDir({
            homeDir: tmpHome,
            env: {
              FRIDAY_DATA_DIR: fridayDir,
              DATABASE_PATH: path.join(fridayDir, 'auth.db'),
            },
          }),
        (err: unknown) =>
          err instanceof Error
          && (err as Error & { code?: string }).code === 'UNMIGRATED_LEGACY_DATA_DIR',
      );

      // 4. Genuinely separate isolated directory/DB outside ~/.friday -> allowed!
      assert.doesNotThrow(() =>
        assertNoUnmigratedLegacyDataDir({
          homeDir: tmpHome,
          env: { FRIDAY_DATA_DIR: path.join(tmpHome, 'isolated') },
        }),
      );
      assert.doesNotThrow(() =>
        assertNoUnmigratedLegacyDataDir({
          homeDir: tmpHome,
          env: {
            FRIDAY_DATA_DIR: path.join(tmpHome, 'isolated'),
            DATABASE_PATH: path.join(tmpHome, 'isolated', 'auth.db'),
          },
        }),
      );

      // 5. Once ~/.friday/auth.db is non-empty (migrated) while ~/.cloudcli stays as rollback backup -> startup succeeds.
      fs.writeFileSync(path.join(fridayDir, 'auth.db'), 'migrated-db');
      assert.doesNotThrow(() => assertNoUnmigratedLegacyDataDir({ homeDir: tmpHome, env: {} }));

      // 6. Windows split-DB host: .cloudcli has 0-byte auth.db placeholder + nodes.json & assets,
      //    while real DB lived outside. Removing old DATABASE_PATH before migration MUST be refused!
      fs.writeFileSync(path.join(legacyDir, 'auth.db'), '');
      fs.writeFileSync(path.join(legacyDir, 'nodes.json'), '{"nodes":[]}');
      fs.mkdirSync(path.join(legacyDir, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'assets', 'example.txt'), 'keep');
      fs.unlinkSync(path.join(fridayDir, 'auth.db'));
      assert.throws(
        () => assertNoUnmigratedLegacyDataDir({ homeDir: tmpHome, env: {} }),
        (err: unknown) =>
          err instanceof Error
          && (err as Error & { code?: string }).code === 'UNMIGRATED_LEGACY_DATA_DIR',
      );

      // 7. Same split-DB host with explicit non-empty external DATABASE_PATH -> allowed!
      const separateDb = path.join(tmpHome, 'separate', 'actual.db');
      fs.mkdirSync(path.dirname(separateDb), { recursive: true });
      fs.writeFileSync(separateDb, 'real-external-db');
      assert.doesNotThrow(() =>
        assertNoUnmigratedLegacyDataDir({
          homeDir: tmpHome,
          env: { DATABASE_PATH: separateDb },
        }),
      );

      // 8. Same split-DB host once ~/.friday/auth.db is migrated (non-empty) -> allowed!
      fs.writeFileSync(path.join(fridayDir, 'auth.db'), 'migrated-split-db');
      assert.doesNotThrow(() => assertNoUnmigratedLegacyDataDir({ homeDir: tmpHome, env: {} }));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('strictly isolates test environments away from real ~/.friday and ~/.cloudcli', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-test-iso-'));
    const realHome = os.homedir();
    const realCloudcliDir = path.resolve(path.join(realHome, '.cloudcli'));
    const realFridayDir = path.resolve(path.join(realHome, '.friday'));
    const realCloudcliDb = path.resolve(path.join(realCloudcliDir, 'auth.db'));
    const realFridayDb = path.resolve(path.join(realFridayDir, 'auth.db'));
    const tmpRoot = path.resolve(os.tmpdir());
    try {
      assert.equal(isTestEnvironment({ env: { NODE_ENV: 'test' } }), true);
      assert.equal(isTestEnvironment({ env: { NODE_TEST_CONTEXT: 'child-v8' } }), true);
      assert.equal(isTestEnvironment({ env: {}, argv: ['node', '--test', 'foo.test.ts'] }), true);
      assert.equal(isTestEnvironment({ env: {}, argv: ['node', 'server/index.js'] }), false);

      // Unset env in test mode isolates BOTH data dir and DB under os.tmpdir().
      const resolvedTestDir = path.resolve(resolveFridayDataDir({ env: { NODE_ENV: 'test' } }));
      const resolvedTestDb = path.resolve(resolveFridayDatabasePath({ env: { NODE_ENV: 'test' } }));
      assert.notEqual(resolvedTestDir, realCloudcliDir);
      assert.notEqual(resolvedTestDir, realFridayDir);
      assert.ok(resolvedTestDir.startsWith(tmpRoot));
      assert.notEqual(resolvedTestDb, realCloudcliDb);
      assert.notEqual(resolvedTestDb, realFridayDb);
      assert.ok(resolvedTestDb.startsWith(tmpRoot));

      // Guard overrides accidental prod paths in test mode.
      assert.equal(isRealUserDataDir(path.join(tmpHome, '.friday'), tmpHome), true);
      assert.equal(isRealUserDataDir(path.join(tmpHome, '.cloudcli'), tmpHome), true);
      assert.equal(isRealUserDataDir(path.join(tmpHome, 'isolated-dir'), tmpHome), false);
      assert.equal(isRealUserDatabasePath(path.join(tmpHome, '.cloudcli', 'auth.db'), tmpHome), true);
      assert.equal(isRealUserDatabasePath(path.join(tmpHome, '.friday', 'auth.db'), tmpHome), true);

      const guardedDir = path.resolve(
        resolveFridayDataDir({
          homeDir: tmpHome,
          env: { NODE_ENV: 'test', FRIDAY_DATA_DIR: path.join(tmpHome, '.friday') },
        }),
      );
      assert.ok(guardedDir.startsWith(tmpRoot));

      const guardedDb = path.resolve(
        resolveFridayDatabasePath({
          homeDir: tmpHome,
          env: { NODE_ENV: 'test', DATABASE_PATH: path.join(tmpHome, '.cloudcli', 'auth.db') },
        }),
      );
      assert.ok(guardedDb.startsWith(tmpRoot));

      // Explicit isolated temp paths are honored in test mode; when DATABASE_PATH is unset or
      // points to a real prod DB, resolveFridayDatabasePath ALWAYS isolates under os.tmpdir()
      // even when FRIDAY_DATA_DIR is set outside os.tmpdir().
      const explicitIsolatedDir = path.join(tmpHome, 'isolated-data');
      const outsideTmpDataDir = path.join(path.parse(tmpRoot).root, 'non-tmp-friday-data');
      const explicitIsolatedDb = path.join(tmpHome, 'isolated-test.db');
      assert.equal(
        resolveFridayDataDir({
          homeDir: tmpHome,
          env: { NODE_ENV: 'test', FRIDAY_DATA_DIR: explicitIsolatedDir },
        }),
        explicitIsolatedDir,
      );
      const dbWithUnsetAndOutsideDataDir = path.resolve(
        resolveFridayDatabasePath({
          homeDir: tmpHome,
          env: { NODE_ENV: 'test', FRIDAY_DATA_DIR: outsideTmpDataDir },
        }),
      );
      assert.ok(dbWithUnsetAndOutsideDataDir.startsWith(tmpRoot));
      const dbWithProdDbAndOutsideDataDir = path.resolve(
        resolveFridayDatabasePath({
          homeDir: tmpHome,
          env: {
            NODE_ENV: 'test',
            FRIDAY_DATA_DIR: outsideTmpDataDir,
            DATABASE_PATH: path.join(tmpHome, '.friday', 'auth.db'),
          },
        }),
      );
      assert.ok(dbWithProdDbAndOutsideDataDir.startsWith(tmpRoot));
      assert.equal(
        resolveFridayDatabasePath({
          homeDir: tmpHome,
          env: { NODE_ENV: 'test', DATABASE_PATH: explicitIsolatedDb },
        }),
        explicitIsolatedDb,
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
