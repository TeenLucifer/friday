import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { resolveImageAssetFile } from '@/modules/assets/index.js';
import {
  MIGRATION_MANIFEST_FILENAME,
  MigrateDataHomeError,
  migrateFridayDataHome,
  rewriteLegacyDataPath,
  rollbackFridayDataHomeMigration,
} from '@/modules/database/migrate-data-home.js';
import { INIT_SCHEMA_SQL } from '@/modules/database/schema.js';
import {
  assertNoUnmigratedLegacyDataDir,
  resolveFridayDataDir,
} from '@/shared/data-dir.js';

function createLegacyHostFixture(options: { splitWindowsStyleDb?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-migrate-home-'));
  const homeDir = path.join(root, 'home');
  const legacyDir = path.join(homeDir, '.cloudcli');
  const separateDbDir = path.join(root, 'legacy-win-data');
  const sourceDbDir = options.splitWindowsStyleDb ? separateDbDir : legacyDir;
  const sourceDbPath = path.join(sourceDbDir, 'auth.db');
  const targetDir = path.join(homeDir, '.friday');

  fs.mkdirSync(path.join(legacyDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(legacyDir, 'sync-blobs'), { recursive: true });
  fs.mkdirSync(path.join(legacyDir, 'mcp-actor-configs'), { recursive: true });
  fs.mkdirSync(path.join(legacyDir, 'extensions'), { recursive: true });
  fs.mkdirSync(path.join(legacyDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(legacyDir, 'backups'), { recursive: true });
  fs.mkdirSync(sourceDbDir, { recursive: true });

  // Core runtime files
  fs.writeFileSync(path.join(legacyDir, 'nodes.json'), JSON.stringify({ selfId: 'node-test-1', nodes: [{ id: 'node-win' }] }));
  fs.writeFileSync(path.join(legacyDir, 'node-token'), 'a'.repeat(64) + '\n');
  fs.writeFileSync(path.join(legacyDir, 'local-dispatch-token'), 'b'.repeat(64) + '\n');
  fs.writeFileSync(path.join(legacyDir, 'desktop.json'), JSON.stringify({ workspaceDir: '/tmp/ws', port: 3001 }));
  fs.writeFileSync(path.join(legacyDir, 'claude-shell-theme-light.json'), '{"theme":"light"}');
  fs.writeFileSync(path.join(legacyDir, 'mcp-actor-configs', 'agent-1.json'), '{"token":"secret"}');
  fs.writeFileSync(path.join(legacyDir, 'extensions', 'friday-pi-bridge.mjs'), '// bridge');
  fs.writeFileSync(path.join(legacyDir, 'logs', 'desktop-app.log'), 'hello log\n');
  fs.writeFileSync(path.join(legacyDir, 'auth.db.bak-old'), 'old backup');
  fs.writeFileSync(path.join(legacyDir, 'local-server.json'), JSON.stringify({ pid: 99999999, port: 3001 }));

  // Assets and sync blobs
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
  const assetName = '1797000000000-abcd1234-shot.png';
  const legacyAssetPath = path.join(legacyDir, 'assets', assetName);
  fs.writeFileSync(legacyAssetPath, pngBytes);

  const blobSha = 'c'.repeat(64);
  const legacyBlobPath = path.join(legacyDir, 'sync-blobs', `${blobSha}.png`);
  fs.writeFileSync(legacyBlobPath, pngBytes);

  // Create SQLite DB in WAL mode with uncommitted WAL frames to verify WAL preservation.
  const db = new Database(sourceDbPath);
  db.pragma('journal_mode = WAL');
  db.exec(INIT_SCHEMA_SQL);
  db.prepare(
    "INSERT INTO users (username, password_hash) VALUES ('boss', 'hash123')",
  ).run();
  db.prepare(
    "INSERT INTO workbench_agents (id, node_id, name, is_coordinator, provider, session_id) VALUES ('_friday', 'node-test-1', '阿尔宙斯', 1, 'codex', 'sess-coord')",
  ).run();
  db.prepare(
    "INSERT INTO workbench_tasks (node_id, id, title, status, task_dir) VALUES ('node-test-1', 'proj-1', '项目一', 'in_progress', '/tmp/ws/tasks/proj-1')",
  ).run();
  db.prepare(
    'INSERT INTO workbench_task_artifacts (node_id, task_id, path, label) VALUES (?, ?, ?, ?)',
  ).run('node-test-1', 'proj-1', legacyAssetPath.replace(/\\/g, '/'), '截图');
  db.prepare(
    'INSERT INTO sync_blobs (sha256, local_path, mime_type, size_bytes, status) VALUES (?, ?, ?, ?, ?)',
  ).run(blobSha, legacyBlobPath, 'image/png', pngBytes.length, 'ready');

  const remoteLegacyAsset = '/Users/remote/.cloudcli/assets/remote-pic.png';
  const artifactsJson = JSON.stringify([
    legacyAssetPath.replace(/\\/g, '/'),
    '~/.cloudcli/assets/tilde-pic.png',
    remoteLegacyAsset,
  ]);
  const attachmentsJson = JSON.stringify([
    {
      kind: 'image',
      filename: assetName,
      url: `/api/assets/images/${assetName}`,
      name: 'shot.png',
      nodeId: 'node-test-1',
      originalPath: legacyAssetPath.replace(/\\/g, '/'),
    },
    {
      kind: 'image',
      filename: 'remote-pic.png',
      url: '/api/assets/images/remote-pic.png',
      name: 'remote-pic.png',
      nodeId: 'node-remote',
      originalPath: remoteLegacyAsset,
    },
  ]);
  db.prepare(
    `INSERT INTO group_messages (msg_uid, sort_key, channel_id, sender_type, sender_name, node_id, kind, content, artifacts_json, attachments_json)
     VALUES ('msg-1', '0001_0000_node-test-1:ep:1', 'group', 'user', '老板', 'node-test-1', 'chat', '看图', ?, ?)`,
  ).run(artifactsJson, attachmentsJson);

  db.prepare(
    `INSERT INTO sync_ops (origin_peer_id, origin_epoch, origin_seq, hlc, domain, entity_key, op_type, payload_json, local_change_seq)
     VALUES ('node-test-1', 'ep-1', 1, '0001_0000_node-test-1', 'message', 'msg-1', 'upsert', ?, 1)`,
  ).run(JSON.stringify({
    msgUid: 'msg-1',
    artifacts: [legacyAssetPath.replace(/\\/g, '/')],
    attachments: [{ kind: 'image', filename: assetName, originalPath: legacyAssetPath.replace(/\\/g, '/') }],
  }));
  db.close();

  const cleanup = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, homeDir, legacyDir, sourceDbPath, targetDir, assetName, blobSha, pngBytes, cleanup };
}

describe('migrate-data-home (one-shot offline migration, conflict refusal, path rewrites & rollback)', () => {
  it('rewrites POSIX, Windows, tilde, and cross-node legacy .cloudcli paths cleanly', () => {
    const ctx = {
      sourceDirs: ['/Users/dev/.cloudcli', 'D:\\software\\ClaudeCodeUI\\data'],
      targetDir: '/Users/dev/.friday',
    };
    assert.equal(
      rewriteLegacyDataPath('/Users/dev/.cloudcli/assets/pic.png', ctx),
      '/Users/dev/.friday/assets/pic.png',
    );
    assert.equal(
      rewriteLegacyDataPath('~/.cloudcli/assets/pic.png', ctx),
      '~/.friday/assets/pic.png',
    );
    assert.equal(
      rewriteLegacyDataPath('/Users/other/.cloudcli/assets/remote.png', ctx),
      '/Users/other/.friday/assets/remote.png',
    );
    assert.equal(
      rewriteLegacyDataPath('C:\\Users\\admin\\.cloudcli\\assets\\win.png', {
        sourceDirs: ['C:\\Users\\admin\\.cloudcli'],
        targetDir: 'C:\\Users\\admin\\.friday',
      }),
      'C:\\Users\\admin\\.friday\\assets\\win.png',
    );
    assert.equal(
      rewriteLegacyDataPath('C:/Users/admin/.cloudcli/assets/win.png', {
        sourceDirs: ['C:\\Users\\admin\\.cloudcli'],
        targetDir: 'C:\\Users\\admin\\.friday',
      }),
      'C:/Users/admin/.friday/assets/win.png',
    );
    // Unrelated workspace path must remain untouched.
    assert.equal(
      rewriteLegacyDataPath('/Users/dev/workbench/friday/README.md', ctx),
      '/Users/dev/workbench/friday/README.md',
    );
  });

  it('supports dry-run with zero writes, migrates atomically with DB path rewrites, keeps historical assets readable, refuses rerun conflicts, and rolls back cleanly', () => {
    const fx = createLegacyHostFixture();
    const prevDataDir = process.env.FRIDAY_DATA_DIR;
    try {
      // Before migration, unmigrated startup guard MUST refuse to boot with empty ~/.friday/auth.db.
      assert.throws(
        () => assertNoUnmigratedLegacyDataDir({ homeDir: fx.homeDir, env: {} }),
        /UNMIGRATED_LEGACY_DATA_DIR|Refusing to start/,
      );

      // 1. Dry-run checks conflicts & previews counts/rewrites without creating targetDir.
      const dryReport = migrateFridayDataHome({
        homeDir: fx.homeDir,
        sourceDir: fx.legacyDir,
        targetDir: fx.targetDir,
        dryRun: true,
        isPidAlive: () => false,
      });
      assert.equal(dryReport.dryRun, true);
      assert.equal(fs.existsSync(fx.targetDir), false);
      assert.equal(dryReport.tableCounts.users, 1);
      assert.equal(dryReport.tableCounts.group_messages, 1);
      assert.equal(dryReport.rewrittenRows.syncBlobs, 1);
      assert.equal(dryReport.rewrittenRows.groupMessageArtifacts, 1);
      assert.equal(dryReport.rewrittenRows.groupMessageAttachments, 1);
      assert.equal(dryReport.rewrittenRows.syncOpsPayloads, 1);
      assert.equal(dryReport.rewrittenRows.taskArtifacts, 1);

      // 2. Live migration copies files, folds WAL, rewrites DB paths, writes manifest, preserves source untouched.
      const report = migrateFridayDataHome({
        homeDir: fx.homeDir,
        sourceDir: fx.legacyDir,
        targetDir: fx.targetDir,
        isPidAlive: () => false,
      });
      assert.equal(report.dryRun, false);
      assert.equal(report.warnings.length, 0);
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'auth.db')));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'nodes.json')));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'node-token')));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'local-dispatch-token')));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'desktop.json')));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'claude-shell-theme-light.json')));
      assert.ok(fs.existsSync(path.join(fx.targetDir, MIGRATION_MANIFEST_FILENAME)));
      // Ephemeral marker & old backups are skipped in target, while source remains completely untouched!
      assert.equal(fs.existsSync(path.join(fx.targetDir, 'local-server.json')), false);
      assert.equal(fs.existsSync(path.join(fx.targetDir, 'auth.db.bak-old')), false);
      assert.ok(fs.existsSync(path.join(fx.legacyDir, 'auth.db')));
      assert.ok(fs.existsSync(path.join(fx.legacyDir, 'auth.db.bak-old')));

      // After migration, startup guard passes cleanly while ~/.cloudcli stays as rollback backup!
      assert.doesNotThrow(() => assertNoUnmigratedLegacyDataDir({ homeDir: fx.homeDir, env: {} }));
      assert.equal(resolveFridayDataDir({ homeDir: fx.homeDir, env: {} }), fx.targetDir);

      // Verify migrated DB contents & rewritten paths!
      const migratedDb = new Database(path.join(fx.targetDir, 'auth.db'), { readonly: true });
      try {
        const blob = migratedDb
          .prepare('SELECT local_path FROM sync_blobs WHERE sha256 = ?')
          .get(fx.blobSha) as { local_path: string };
        assert.equal(blob.local_path, path.join(fx.targetDir, 'sync-blobs', `${fx.blobSha}.png`));
        assert.ok(fs.existsSync(blob.local_path));

        const msg = migratedDb
          .prepare("SELECT artifacts_json, attachments_json FROM group_messages WHERE msg_uid = 'msg-1'")
          .get() as { artifacts_json: string; attachments_json: string };
        const arts = JSON.parse(msg.artifacts_json) as string[];
        assert.equal(arts[0], path.join(fx.targetDir, 'assets', fx.assetName).replace(/\\/g, '/'));
        assert.equal(arts[1], '~/.friday/assets/tilde-pic.png');
        assert.equal(arts[2], '/Users/remote/.friday/assets/remote-pic.png');
        const atts = JSON.parse(msg.attachments_json) as Array<{ originalPath: string }>;
        assert.equal(atts[0]!.originalPath, path.join(fx.targetDir, 'assets', fx.assetName).replace(/\\/g, '/'));
        assert.equal(atts[1]!.originalPath, '/Users/remote/.friday/assets/remote-pic.png');

        const op = migratedDb
          .prepare("SELECT payload_json FROM sync_ops WHERE entity_key = 'msg-1'")
          .get() as { payload_json: string };
        assert.ok(!op.payload_json.includes('.cloudcli'));
        assert.ok(op.payload_json.includes('.friday'));

        const taskArt = migratedDb
          .prepare("SELECT path FROM workbench_task_artifacts WHERE task_id = 'proj-1'")
          .get() as { path: string };
        assert.equal(taskArt.path, path.join(fx.targetDir, 'assets', fx.assetName).replace(/\\/g, '/'));
      } finally {
        migratedDb.close();
      }

      // Historical attachment is readable under pure `.friday` runtime (even if legacy asset is absent!).
      process.env.FRIDAY_DATA_DIR = fx.targetDir;
      const resolvedAsset = resolveImageAssetFile(fx.assetName);
      assert.equal(resolvedAsset, path.resolve(fx.targetDir, 'assets', fx.assetName));
      assert.deepEqual(fs.readFileSync(resolvedAsset!), fx.pngBytes);

      // 3. Running migration again against populated target MUST refuse with TARGET_CONFLICT.
      assert.throws(
        () =>
          migrateFridayDataHome({
            homeDir: fx.homeDir,
            sourceDir: fx.legacyDir,
            targetDir: fx.targetDir,
            isPidAlive: () => false,
          }),
        (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'TARGET_CONFLICT',
      );

      // 4. Rollback archives target aside and leaves original legacy source intact!
      const rb = rollbackFridayDataHomeMigration({
        targetDir: fx.targetDir,
        isPidAlive: () => false,
      });
      assert.equal(fs.existsSync(fx.targetDir), false);
      assert.ok(fs.existsSync(rb.archivedTargetDir));
      assert.ok(fs.existsSync(fx.sourceDbPath));
    } finally {
      if (prevDataDir === undefined) delete process.env.FRIDAY_DATA_DIR;
      else process.env.FRIDAY_DATA_DIR = prevDataDir;
      fx.cleanup();
    }
  });

  it('refuses migration while source server PID is alive and supports Windows-style split --from-db via CLI wrapper', () => {
    const fx = createLegacyHostFixture({ splitWindowsStyleDb: true });
    try {
      // Live source PID refusal
      assert.throws(
        () =>
          migrateFridayDataHome({
            homeDir: fx.homeDir,
            sourceDir: fx.legacyDir,
            sourceDbPath: fx.sourceDbPath,
            targetDir: fx.targetDir,
            isPidAlive: (pid) => pid === 99999999,
          }),
        (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'SOURCE_SERVER_RUNNING',
      );
      assert.equal(fs.existsSync(fx.targetDir), false);

      // Remove stale marker so real CLI wrapper can migrate split `--from` + `--from-db` cleanly.
      fs.unlinkSync(path.join(fx.legacyDir, 'local-server.json'));
      const repoRoot = path.resolve(process.cwd());
      const cliScript = path.join(repoRoot, 'scripts', 'migrate-friday-data.mjs');
      const run = spawnSync(
        process.execPath,
        [cliScript, '--from', fx.legacyDir, '--from-db', fx.sourceDbPath, '--to', fx.targetDir],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      assert.equal(run.status, 0, `CLI stderr: ${run.stderr}`);
      const parsed = JSON.parse(run.stdout) as { tableCounts: { users: number }; targetDbPath: string };
      assert.equal(parsed.tableCounts.users, 1);
      assert.ok(fs.existsSync(parsed.targetDbPath));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'nodes.json')));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'assets', fx.assetName)));
    } finally {
      fx.cleanup();
    }
  });

  it('rejects 0-byte source DB, dual non-empty differing DBs, and differing multi-source asset collisions in both dry-run and live modes', () => {
    // 1. 0-byte source DB -> SOURCE_DB_EMPTY in both dry-run and live mode, target untouched.
    const emptyFx = createLegacyHostFixture({ splitWindowsStyleDb: true });
    try {
      const zeroByteDb = path.join(emptyFx.legacyDir, 'auth.db');
      fs.writeFileSync(zeroByteDb, '');
      for (const dryRun of [true, false]) {
        assert.throws(
          () =>
            migrateFridayDataHome({
              homeDir: emptyFx.homeDir,
              sourceDir: emptyFx.legacyDir,
              sourceDbPath: zeroByteDb,
              targetDir: emptyFx.targetDir,
              dryRun,
              isPidAlive: () => false,
            }),
          (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'SOURCE_DB_EMPTY',
        );
      }
      assert.equal(fs.existsSync(emptyFx.targetDir), false);
    } finally {
      emptyFx.cleanup();
    }

    // 2. Two non-empty differing DBs (split --from-db + non-empty .cloudcli/auth.db) -> SOURCE_CONFLICT in both modes.
    const dualConflictFx = createLegacyHostFixture({ splitWindowsStyleDb: true });
    try {
      const secondaryDbPath = path.join(dualConflictFx.legacyDir, 'auth.db');
      const secDb = new Database(secondaryDbPath);
      secDb.exec('CREATE TABLE marker (val TEXT); INSERT INTO marker VALUES (\'secondary\');');
      secDb.close();
      for (const dryRun of [true, false]) {
        assert.throws(
          () =>
            migrateFridayDataHome({
              homeDir: dualConflictFx.homeDir,
              sourceDir: dualConflictFx.legacyDir,
              sourceDbPath: dualConflictFx.sourceDbPath,
              targetDir: dualConflictFx.targetDir,
              dryRun,
              isPidAlive: () => false,
            }),
          (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'SOURCE_CONFLICT',
        );
      }
      assert.equal(fs.existsSync(dualConflictFx.targetDir), false);
    } finally {
      dualConflictFx.cleanup();
    }

    // 3. Same relative asset path with differing content across sourceDir & sourceDbDir -> SOURCE_CONFLICT in both modes.
    const assetCollisionFx = createLegacyHostFixture({ splitWindowsStyleDb: true });
    try {
      fs.writeFileSync(path.join(assetCollisionFx.legacyDir, 'auth.db'), ''); // 0-byte placeholder is allowed
      const dbDirAssets = path.join(path.dirname(assetCollisionFx.sourceDbPath), 'assets');
      fs.mkdirSync(dbDirAssets, { recursive: true });
      fs.writeFileSync(path.join(assetCollisionFx.legacyDir, 'assets', 'dup.png'), 'content-from-cloudcli');
      fs.writeFileSync(path.join(dbDirAssets, 'dup.png'), 'content-from-dbdir');
      for (const dryRun of [true, false]) {
        assert.throws(
          () =>
            migrateFridayDataHome({
              homeDir: assetCollisionFx.homeDir,
              sourceDir: assetCollisionFx.legacyDir,
              sourceDbPath: assetCollisionFx.sourceDbPath,
              targetDir: assetCollisionFx.targetDir,
              dryRun,
              isPidAlive: () => false,
            }),
          (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'SOURCE_CONFLICT',
        );
      }
      assert.equal(fs.existsSync(assetCollisionFx.targetDir), false);
    } finally {
      assetCollisionFx.cleanup();
    }
  });

  it('allows split --from-db with a 0-byte placeholder in sourceDir and deduplicates identical multi-source assets', () => {
    const fx = createLegacyHostFixture({ splitWindowsStyleDb: true });
    try {
      // 0-byte placeholder in .cloudcli/auth.db + identical asset bytes in both sourceDir and sourceDbDir.
      fs.writeFileSync(path.join(fx.legacyDir, 'auth.db'), '');
      const dbDirAssets = path.join(path.dirname(fx.sourceDbPath), 'assets');
      fs.mkdirSync(dbDirAssets, { recursive: true });
      fs.writeFileSync(path.join(fx.legacyDir, 'assets', 'shared.png'), 'identical-bytes');
      fs.writeFileSync(path.join(dbDirAssets, 'shared.png'), 'identical-bytes');

      const dryReport = migrateFridayDataHome({
        homeDir: fx.homeDir,
        sourceDir: fx.legacyDir,
        sourceDbPath: fx.sourceDbPath,
        targetDir: fx.targetDir,
        dryRun: true,
        isPidAlive: () => false,
      });
      assert.equal(dryReport.dryRun, true);
      assert.equal(dryReport.copiedDirectories.assets?.fileCount, 2); // assetName + deduplicated shared.png

      const liveReport = migrateFridayDataHome({
        homeDir: fx.homeDir,
        sourceDir: fx.legacyDir,
        sourceDbPath: fx.sourceDbPath,
        targetDir: fx.targetDir,
        isPidAlive: () => false,
      });
      assert.equal(liveReport.copiedDirectories.assets?.fileCount, 2);
      assert.equal(
        fs.readFileSync(path.join(fx.targetDir, 'assets', 'shared.png'), 'utf8'),
        'identical-bytes',
      );
    } finally {
      fx.cleanup();
    }
  });

  it('refuses rollback on non-manifest JSON, empty/mismatched manifests, and --dry-run --rollback without mutating target', () => {
    const fx = createLegacyHostFixture();
    const repoRoot = path.resolve(process.cwd());
    const cliScript = path.join(repoRoot, 'scripts', 'migrate-friday-data.mjs');
    try {
      // 1. Ordinary JSON `{}` inside an unrelated directory -> refused & directory stays intact.
      const unrelatedDir = path.join(fx.homeDir, 'unrelated');
      fs.mkdirSync(unrelatedDir, { recursive: true });
      const ordinaryJson = path.join(unrelatedDir, 'ordinary.json');
      fs.writeFileSync(ordinaryJson, '{}\n');
      assert.throws(
        () => rollbackFridayDataHomeMigration({ homeDir: fx.homeDir, targetDir: ordinaryJson, isPidAlive: () => false }),
        (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'INVALID_MANIFEST',
      );
      assert.ok(fs.existsSync(unrelatedDir));

      // 2. Fake `{}` file named `migration-manifest.json` -> refused & directory stays intact.
      fs.writeFileSync(path.join(unrelatedDir, MIGRATION_MANIFEST_FILENAME), '{}\n');
      assert.throws(
        () => rollbackFridayDataHomeMigration({ homeDir: fx.homeDir, targetDir: unrelatedDir, isPidAlive: () => false }),
        (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'INVALID_MANIFEST',
      );
      assert.ok(fs.existsSync(unrelatedDir));

      // 3. Migrate cleanly, then verify copied manifest into another dir is refused by path check.
      migrateFridayDataHome({
        homeDir: fx.homeDir,
        sourceDir: fx.legacyDir,
        targetDir: fx.targetDir,
        isPidAlive: () => false,
      });
      fs.copyFileSync(
        path.join(fx.targetDir, MIGRATION_MANIFEST_FILENAME),
        path.join(unrelatedDir, MIGRATION_MANIFEST_FILENAME),
      );
      assert.throws(
        () => rollbackFridayDataHomeMigration({ homeDir: fx.homeDir, targetDir: unrelatedDir, isPidAlive: () => false }),
        (err: unknown) => err instanceof MigrateDataHomeError && err.code === 'INVALID_MANIFEST',
      );
      assert.ok(fs.existsSync(unrelatedDir));

      // 4. `--dry-run --rollback` via CLI MUST refuse with INVALID_OPTIONS and leave targetDir intact!
      const dryRollback = spawnSync(
        process.execPath,
        [cliScript, '--dry-run', '--rollback', fx.targetDir],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      assert.notEqual(dryRollback.status, 0);
      assert.match(dryRollback.stderr, /INVALID_OPTIONS/);
      assert.ok(fs.existsSync(fx.targetDir));
      assert.ok(fs.existsSync(path.join(fx.targetDir, 'auth.db')));

      // 5. Real rollback (without --dry-run) succeeds cleanly.
      const realRollback = spawnSync(
        process.execPath,
        [cliScript, '--rollback', fx.targetDir],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      assert.equal(realRollback.status, 0, `stderr: ${realRollback.stderr}`);
      assert.equal(fs.existsSync(fx.targetDir), false);
    } finally {
      fx.cleanup();
    }
  });

  it('aborts migration without promoting target when SQLite UPDATE fails via ABORT or IGNORE triggers, and never mutates WAL/SHM sidecars in sourceDir during dry-run', () => {
    // 1. WAL-mode source DB without existing -wal/-shm sidecars: dry-run MUST NOT create -wal/-shm in sourceDir!
    const walFx = createLegacyHostFixture();
    try {
      // Remove any sidecars left after close so sourceDir has only auth.db in WAL journal mode.
      for (const suffix of ['-wal', '-shm']) {
        const p = `${walFx.sourceDbPath}${suffix}`;
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      const beforeFiles = fs.readdirSync(walFx.legacyDir).sort();
      const beforeDbBytes = fs.readFileSync(walFx.sourceDbPath);

      const dry = migrateFridayDataHome({
        homeDir: walFx.homeDir,
        sourceDir: walFx.legacyDir,
        targetDir: walFx.targetDir,
        dryRun: true,
        isPidAlive: () => false,
      });
      assert.equal(dry.dryRun, true);
      assert.deepEqual(fs.readdirSync(walFx.legacyDir).sort(), beforeFiles);
      assert.deepEqual(fs.readFileSync(walFx.sourceDbPath), beforeDbBytes);
      assert.equal(fs.existsSync(`${walFx.sourceDbPath}-shm`), false);
      assert.equal(fs.existsSync(`${walFx.sourceDbPath}-wal`), false);
    } finally {
      walFx.cleanup();
    }

    // 2. SQLite ABORT and IGNORE triggers on group_messages & sync_ops MUST abort migration without promoting target!
    for (const mode of ['ABORT', 'IGNORE'] as const) {
      const trigFx = createLegacyHostFixture();
      try {
        const db = new Database(trigFx.sourceDbPath);
        const expr = mode === 'ABORT' ? "RAISE(ABORT, 'simulated failure')" : 'RAISE(IGNORE)';
        db.exec(`CREATE TRIGGER fail_msg BEFORE UPDATE ON group_messages BEGIN SELECT ${expr}; END;`);
        db.close();

        assert.throws(
          () =>
            migrateFridayDataHome({
              homeDir: trigFx.homeDir,
              sourceDir: trigFx.legacyDir,
              targetDir: trigFx.targetDir,
              isPidAlive: () => false,
            }),
          (err: unknown) =>
            mode === 'ABORT'
              ? err instanceof Error && /simulated failure/i.test(err.message)
              : err instanceof MigrateDataHomeError && err.code === 'DB_REWRITE_FAILED',
        );
        assert.equal(fs.existsSync(trigFx.targetDir), false);
      } finally {
        trigFx.cleanup();
      }

      const syncOpsFx = createLegacyHostFixture();
      try {
        const db = new Database(syncOpsFx.sourceDbPath);
        const expr = mode === 'ABORT' ? "RAISE(ABORT, 'sync_ops abort')" : 'RAISE(IGNORE)';
        db.exec(`CREATE TRIGGER fail_op BEFORE UPDATE ON sync_ops BEGIN SELECT ${expr}; END;`);
        db.close();

        assert.throws(
          () =>
            migrateFridayDataHome({
              homeDir: syncOpsFx.homeDir,
              sourceDir: syncOpsFx.legacyDir,
              targetDir: syncOpsFx.targetDir,
              isPidAlive: () => false,
            }),
          (err: unknown) =>
            mode === 'ABORT'
              ? err instanceof Error && /sync_ops abort/i.test(err.message)
              : err instanceof MigrateDataHomeError && err.code === 'DB_REWRITE_FAILED',
        );
        assert.equal(fs.existsSync(syncOpsFx.targetDir), false);
      } finally {
        syncOpsFx.cleanup();
      }
    }
  });
});
