import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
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
});
