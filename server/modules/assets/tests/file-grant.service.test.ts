import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fsPromises } from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import express from 'express';

import assetsRoutes from '@/modules/assets/assets.routes.js';
import {
  clearFileGrantsForTests,
  FILE_OUTSIDE_ALLOWED_ROOTS_CODE,
  issueFileGrant,
  revokeFileGrant,
  verifyFileGrant,
} from '@/modules/assets/services/file-grant.service.js';

const testDirectory = path.dirname(fileURLToPath(import.meta.url));

async function withAssetsServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const app = express();
  app.use('/api/assets', assetsRoutes);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as AddressInfo).port;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test('file-grant.service issues and verifies canonical single-file grants with TTL expiry, revocation, and path isolation', async () => {
  clearFileGrantsForTests();
  const tmpRoot = await fsPromises.mkdtemp(path.join(testDirectory, '.tmp-file-grant-'));
  const homeDir = path.join(tmpRoot, 'home');
  const fridayDataDir = path.join(homeDir, '.friday');
  const docsDir = path.join(tmpRoot, 'external-docs');

  try {
    await fsPromises.mkdir(fridayDataDir, { recursive: true });
    await fsPromises.mkdir(docsDir, { recursive: true });

    const fileA = path.join(docsDir, 'design.png');
    const fileB = path.join(docsDir, 'other.png');
    const symlinkA = path.join(docsDir, 'design-link.png');
    await fsPromises.writeFile(fileA, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await fsPromises.writeFile(fileB, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));
    await fsPromises.symlink(fileA, symlinkA);

    let nowMs = 1_700_000_000_000;
    const realA = await fsPromises.realpath(fileA);

    const granted = issueFileGrant(symlinkA, {
      ttlMs: 5_000,
      nodeId: 'node-local',
      homeDir,
      fridayDataDir,
      now: () => nowMs,
    });
    assert.ok(granted.grantId.length >= 24);
    assert.equal(granted.expiresAt, nowMs + 5_000);

    // Matches canonical realpath via both real path and symlink path.
    const ok1 = verifyFileGrant(granted.grantId, fileA, { homeDir, fridayDataDir, now: () => nowMs + 1_000 });
    assert.deepEqual(ok1, { ok: true, realPath: realA, nodeId: 'node-local' });

    const ok2 = verifyFileGrant(granted.grantId, symlinkA, { homeDir, fridayDataDir, now: () => nowMs + 2_000 });
    assert.deepEqual(ok2, { ok: true, realPath: realA, nodeId: 'node-local' });

    // Refuses a sibling file with the same grantId.
    const wrongFile = verifyFileGrant(granted.grantId, fileB, { homeDir, fridayDataDir, now: () => nowMs + 2_000 });
    assert.equal(wrongFile.ok, false);
    if (!wrongFile.ok) assert.equal(wrongFile.reason, 'PATH_MISMATCH');

    // Expires deterministically at TTL boundary.
    nowMs += 5_000;
    const expired = verifyFileGrant(granted.grantId, fileA, { homeDir, fridayDataDir, now: () => nowMs });
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.reason, 'GRANT_EXPIRED');

    // Second check after auto-eviction returns GRANT_NOT_FOUND.
    const gone = verifyFileGrant(granted.grantId, fileA, { homeDir, fridayDataDir, now: () => nowMs });
    assert.equal(gone.ok, false);
    if (!gone.ok) assert.equal(gone.reason, 'GRANT_NOT_FOUND');

    // Explicit revocation invalidates an active grant immediately.
    const granted2 = issueFileGrant(fileA, { homeDir, fridayDataDir, now: () => nowMs });
    assert.equal(revokeFileGrant(granted2.grantId), true);
    const revoked = verifyFileGrant(granted2.grantId, fileA, { homeDir, fridayDataDir, now: () => nowMs });
    assert.equal(revoked.ok, false);
  } finally {
    clearFileGrantsForTests();
    await fsPromises.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('file-grant.service refuses directories, traversal, TOCTOU swaps, system secrets, .vault, and internal .friday files', async () => {
  clearFileGrantsForTests();
  const tmpRoot = await fsPromises.mkdtemp(path.join(testDirectory, '.tmp-file-grant-sec-'));
  const homeDir = path.join(tmpRoot, 'home');
  const fridayDataDir = path.join(homeDir, '.friday');
  const customDataDir = path.join(tmpRoot, 'custom-friday-data');
  const sshDir = path.join(homeDir, '.ssh');
  const safeDir = path.join(tmpRoot, 'safe-dir');

  try {
    await fsPromises.mkdir(path.join(fridayDataDir, 'quota-accounts'), { recursive: true });
    await fsPromises.mkdir(path.join(fridayDataDir, 'accounts', 'claude', 'acc-1'), { recursive: true });
    await fsPromises.mkdir(path.join(customDataDir, 'accounts', 'codex', 'acc-2'), { recursive: true });
    await fsPromises.mkdir(sshDir, { recursive: true });
    await fsPromises.mkdir(safeDir, { recursive: true });

    const authDb = path.join(fridayDataDir, 'auth.db');
    const quotaVault = path.join(fridayDataDir, 'quota-accounts', 'agy.vault');
    const accountCreds = path.join(fridayDataDir, 'accounts', 'claude', 'acc-1', 'creds.json');
    const customInternal = path.join(customDataDir, 'accounts', 'codex', 'acc-2', 'auth.json');
    const sshKey = path.join(sshDir, 'id_ed25519');
    const strayVault = path.join(safeDir, 'backup.vault');
    const symlinkToAuth = path.join(safeDir, 'innocent.png');
    const swapTarget = path.join(safeDir, 'swap-target.txt');

    await fsPromises.writeFile(authDb, 'sqlite', 'utf8');
    await fsPromises.writeFile(quotaVault, 'vault', 'utf8');
    await fsPromises.writeFile(accountCreds, '{}', 'utf8');
    await fsPromises.writeFile(customInternal, '{}', 'utf8');
    await fsPromises.writeFile(sshKey, 'private-key', 'utf8');
    await fsPromises.writeFile(strayVault, 'encrypted-vault', 'utf8');
    await fsPromises.symlink(authDb, symlinkToAuth);
    await fsPromises.writeFile(swapTarget, 'hello', 'utf8');

    // Directories, relative paths, traversal, null bytes, and missing files are all rejected.
    assert.throws(() => issueFileGrant(safeDir, { homeDir, fridayDataDir }), /NOT_A_REGULAR_FILE/);
    assert.throws(() => issueFileGrant('relative/file.txt', { homeDir, fridayDataDir }), /INVALID_GRANT_PATH/);
    assert.throws(() => issueFileGrant(`${safeDir}/../safe-dir/swap-target.txt`, { homeDir, fridayDataDir }), /FORBIDDEN_GRANT_PATH/);
    assert.throws(() => issueFileGrant(`${swapTarget}\0.png`, { homeDir, fridayDataDir }), /INVALID_GRANT_PATH/);
    assert.throws(() => issueFileGrant(path.join(safeDir, 'missing.txt'), { homeDir, fridayDataDir }), /FILE_NOT_FOUND/);

    // Sensitive paths & symlinks to sensitive paths are rejected.
    const forbidden = [
      authDb,
      quotaVault,
      accountCreds,
      sshKey,
      strayVault,
      symlinkToAuth,
      ...(process.platform !== 'win32' ? ['/etc/passwd', '/dev/null'] : []),
    ];
    for (const target of forbidden) {
      assert.throws(
        () => issueFileGrant(target, { homeDir, fridayDataDir }),
        /FORBIDDEN_GRANT_PATH|NOT_A_REGULAR_FILE/,
        `Expected issueFileGrant to refuse ${target}`,
      );
    }

    // Custom FRIDAY_DATA_DIR outside `~/.friday` also blocks internal non-doc subtrees.
    assert.throws(
      () => issueFileGrant(customInternal, { homeDir, fridayDataDir: customDataDir }),
      /FORBIDDEN_GRANT_PATH/,
    );

    // TOCTOU swap: replace granted file with a directory -> verifyFileGrant rejects & evicts.
    const granted = issueFileGrant(swapTarget, { homeDir, fridayDataDir });
    await fsPromises.unlink(swapTarget);
    await fsPromises.mkdir(swapTarget);
    const afterSwap = verifyFileGrant(granted.grantId, swapTarget, { homeDir, fridayDataDir });
    assert.equal(afterSwap.ok, false);
    if (!afterSwap.ok) assert.equal(afterSwap.reason, 'NOT_A_REGULAR_FILE');
  } finally {
    clearFileGrantsForTests();
    await fsPromises.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('assets HTTP routes serve granted files via ?grantId= and return 403 FILE_OUTSIDE_ALLOWED_ROOTS on invalid/expired grants', async () => {
  clearFileGrantsForTests();
  const tmpRoot = await fsPromises.mkdtemp(path.join(os.tmpdir(), 'friday-assets-grant-http-'));
  const outsideDir = path.join(tmpRoot, 'external');
  await fsPromises.mkdir(outsideDir, { recursive: true });

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
  const pngFile = path.join(outsideDir, '外部预览.png');
  const svgFile = path.join(outsideDir, '矢量图.svg');
  const xhtmlFile = path.join(outsideDir, '文档.xhtml');
  const xmlFile = path.join(outsideDir, '数据.xml');
  await fsPromises.writeFile(pngFile, pngBytes);
  await fsPromises.writeFile(svgFile, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
  await fsPromises.writeFile(xhtmlFile, '<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>', 'utf8');
  await fsPromises.writeFile(xmlFile, '<?xml version="1.0"?><root/>', 'utf8');

  try {
    await withAssetsServer(async (baseUrl) => {
      const pngGrant = issueFileGrant(pngFile);
      const svgGrant = issueFileGrant(svgFile);
      const xhtmlGrant = issueFileGrant(xhtmlFile);
      const xmlGrant = issueFileGrant(xmlFile);

      // 1. GET /api/assets/granted?grantId=...
      const grantedRes = await fetch(`${baseUrl}/api/assets/granted?grantId=${encodeURIComponent(pngGrant.grantId)}`);
      assert.equal(grantedRes.status, 200);
      assert.equal(grantedRes.headers.get('content-type'), 'image/png');
      assert.equal(grantedRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(grantedRes.headers.get('cache-control'), 'private, no-store');
      assert.deepEqual(Buffer.from(await grantedRes.arrayBuffer()), pngBytes);

      // 2. SVG, XHTML, and XML force attachment disposition safely without ERR_INVALID_CHAR.
      for (const url of [
        `${baseUrl}/api/assets/images/preview.svg?grantId=${encodeURIComponent(svgGrant.grantId)}`,
        `${baseUrl}/api/assets/granted?grantId=${encodeURIComponent(xhtmlGrant.grantId)}`,
        `${baseUrl}/api/assets/granted?grantId=${encodeURIComponent(xmlGrant.grantId)}`,
      ]) {
        const activeRes = await fetch(url);
        assert.equal(activeRes.status, 200);
        assert.equal(activeRes.headers.get('x-content-type-options'), 'nosniff');
        assert.match(activeRes.headers.get('content-disposition') ?? '', /attachment/i);
        assert.match(activeRes.headers.get('content-disposition') ?? '', /UTF-8''/);
      }

      // 3. /api/assets/files/:filename?grantId=... forces download.
      const fileRes = await fetch(`${baseUrl}/api/assets/files/any.png?grantId=${encodeURIComponent(pngGrant.grantId)}`);
      assert.equal(fileRes.status, 200);
      assert.match(fileRes.headers.get('content-disposition') ?? '', /attachment/i);
      assert.deepEqual(Buffer.from(await fileRes.arrayBuffer()), pngBytes);

      // 4. Invalid grant returns 403 with Contract B code FILE_OUTSIDE_ALLOWED_ROOTS across all endpoints.
      for (const badUrl of [
        `${baseUrl}/api/assets/granted?grantId=invalid-token`,
        `${baseUrl}/api/assets/images/any.png?grantId=invalid-token`,
        `${baseUrl}/api/assets/files/any.txt?grantId=invalid-token`,
        `${baseUrl}/api/assets/granted?grantId=${encodeURIComponent(pngGrant.grantId)}&path=${encodeURIComponent(svgFile)}`,
      ]) {
        const res = await fetch(badUrl);
        assert.equal(res.status, 403, `Expected 403 for ${badUrl}`);
        const body = (await res.json()) as { code?: string };
        assert.equal(body.code, FILE_OUTSIDE_ALLOWED_ROOTS_CODE, `Expected FILE_OUTSIDE_ALLOWED_ROOTS for ${badUrl}`);
      }
    });
  } finally {
    clearFileGrantsForTests();
    await fsPromises.rm(tmpRoot, { recursive: true, force: true });
  }
});
