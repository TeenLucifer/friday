import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  isRealUserDatabasePath,
  isTestEnvironment,
  listFridayAssetDirectories,
  resolveFridayDataDir,
  resolveFridayDatabasePath,
} from '../data-dir.js';

describe('resolveFridayDataDir (~/.friday with seamless ~/.cloudcli fallback)', () => {
  it('defaults to ~/.friday on a fresh host when neither ~/.friday nor ~/.cloudcli exists', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-fresh-'));
    try {
      const resolved = resolveFridayDataDir({ homeDir: tmpHome, env: {} });
      assert.equal(resolved, path.join(tmpHome, '.friday'));
      assert.equal(
        resolveFridayDatabasePath({ homeDir: tmpHome, env: {} }),
        path.join(tmpHome, '.friday', 'auth.db'),
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('seamlessly falls back to ~/.cloudcli when ~/.friday does not exist yet and ~/.cloudcli exists', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-legacy-'));
    try {
      const legacyDir = path.join(tmpHome, '.cloudcli');
      fs.mkdirSync(legacyDir, { recursive: true });

      const resolved = resolveFridayDataDir({ homeDir: tmpHome, env: {} });
      assert.equal(resolved, legacyDir);
      assert.equal(
        resolveFridayDatabasePath({ homeDir: tmpHome, env: {} }),
        path.join(legacyDir, 'auth.db'),
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('switches to ~/.friday automatically once ~/.friday exists even if ~/.cloudcli still exists', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-migrated-'));
    try {
      const legacyDir = path.join(tmpHome, '.cloudcli');
      const fridayDir = path.join(tmpHome, '.friday');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.mkdirSync(fridayDir, { recursive: true });

      const resolved = resolveFridayDataDir({ homeDir: tmpHome, env: {} });
      assert.equal(resolved, fridayDir);
      assert.equal(
        resolveFridayDatabasePath({ homeDir: tmpHome, env: {} }),
        path.join(fridayDir, 'auth.db'),
      );

      // Asset directory allowlist includes active ~/.friday/assets first AND retains ~/.cloudcli/assets for legacy images.
      const assetDirs = listFridayAssetDirectories({ homeDir: tmpHome, env: {} });
      assert.deepEqual(assetDirs, [
        path.join(fridayDir, 'assets'),
        path.join(legacyDir, 'assets'),
      ]);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('honors FRIDAY_DATA_DIR over legacy CLOUDCLI_* env vars and DATABASE_PATH over default db location', () => {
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

      assert.equal(
        resolveFridayDataDir({
          homeDir: tmpHome,
          env: {
            CLOUDCLI_CONFIG_DIR: customCloudcli,
          },
        }),
        customCloudcli,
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

  it('strictly isolates test environments away from real ~/.cloudcli/auth.db and ~/.friday/auth.db when DATABASE_PATH is unset or points to prod DB', () => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-datadir-test-iso-'));
    const realHome = os.homedir();
    const realCloudcliDb = path.resolve(path.join(realHome, '.cloudcli', 'auth.db'));
    const realFridayDb = path.resolve(path.join(realHome, '.friday', 'auth.db'));
    const tmpRoot = path.resolve(os.tmpdir());
    try {
      assert.equal(isTestEnvironment({ env: { NODE_ENV: 'test' } }), true);
      assert.equal(isTestEnvironment({ env: { NODE_TEST_CONTEXT: 'child-v8' } }), true);
      assert.equal(isTestEnvironment({ env: {}, argv: ['node', '--test', 'foo.test.ts'] }), true);
      assert.equal(isTestEnvironment({ env: {}, argv: ['node', 'server/index.js'] }), false);

      // Default call inside this test runner with unset DATABASE_PATH must stay in os.tmpdir().
      const resolvedUnset = path.resolve(resolveFridayDatabasePath({ env: { NODE_ENV: 'test' } }));
      assert.notEqual(resolvedUnset, realCloudcliDb);
      assert.notEqual(resolvedUnset, realFridayDb);
      assert.ok(resolvedUnset.startsWith(tmpRoot), `Expected isolated temp DB under ${tmpRoot}, got ${resolvedUnset}`);

      // Even if someone accidentally passes ~/.cloudcli/auth.db or ~/.friday/auth.db during tests, guard overrides it.
      const resolvedProdCloudcli = path.resolve(
        resolveFridayDatabasePath({
          homeDir: tmpHome,
          env: { NODE_ENV: 'test', DATABASE_PATH: path.join(tmpHome, '.cloudcli', 'auth.db') },
        }),
      );
      assert.equal(isRealUserDatabasePath(path.join(tmpHome, '.cloudcli', 'auth.db'), tmpHome), true);
      assert.equal(isRealUserDatabasePath(path.join(tmpHome, '.friday', 'auth.db'), tmpHome), true);
      assert.notEqual(resolvedProdCloudcli, path.resolve(path.join(tmpHome, '.cloudcli', 'auth.db')));
      assert.ok(resolvedProdCloudcli.startsWith(tmpRoot));

      // Explicit isolated temp path is still honored in test mode.
      const explicitIsolated = path.join(tmpHome, 'isolated-test.db');
      assert.equal(
        resolveFridayDatabasePath({
          homeDir: tmpHome,
          env: { NODE_ENV: 'test', DATABASE_PATH: explicitIsolated },
        }),
        explicitIsolated,
      );
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
