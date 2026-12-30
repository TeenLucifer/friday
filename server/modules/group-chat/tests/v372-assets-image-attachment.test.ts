import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import { resolveGroupMessageAttachments } from '@/modules/group-chat/index.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XQAAAAASUVORK5CYII=',
  'base64',
);

function makeTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v372-assets-img-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('v3.7.2 — ~/.friday/assets image attachment resolution & sensitive path rejection', () => {
  it('resolves pasted screenshots in ~/.friday/assets (and /api/assets/images URLs) as kind="image" instead of downgrading to file', async (t) => {
    const tmpRoot = makeTempDir(t);
    const homeDir = path.join(tmpRoot, 'home');
    const fridayDataDir = path.join(homeDir, '.friday');
    const assetsDir = path.join(fridayDataDir, 'assets');
    const workbenchRoot = path.join(homeDir, 'workbench');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(workbenchRoot, { recursive: true });

    const pastedFilename = '1798597000123-abcd1234-image.png';
    const pastedPath = path.join(assetsDir, pastedFilename);
    fs.writeFileSync(pastedPath, TINY_PNG);

    // 1. Absolute path inside ~/.friday/assets/
    const byAbsPath = await resolveGroupMessageAttachments({
      items: [pastedPath],
      defaultNodeId: 'node-mac',
      workbenchRoot,
      homeDir,
      assetsDir,
    });
    assert.equal(byAbsPath.attachments.length, 1);
    const imgByAbs = byAbsPath.attachments[0]!;
    assert.equal(imgByAbs.kind, 'image');
    assert.equal(imgByAbs.filename, pastedFilename);
    assert.equal(imgByAbs.url, `/api/assets/images/${encodeURIComponent(pastedFilename)}`);

    // 2. `/api/assets/images/<filename>` URL form
    const byApiUrl = await resolveGroupMessageAttachments({
      items: [`/api/assets/images/${pastedFilename}`],
      defaultNodeId: 'node-mac',
      workbenchRoot,
      homeDir,
      assetsDir,
    });
    assert.equal(byApiUrl.attachments.length, 1);
    const imgByUrl = byApiUrl.attachments[0]!;
    assert.equal(imgByUrl.kind, 'image');
    assert.equal(imgByUrl.filename, pastedFilename);

    // 3. Fresh `~/.friday` workbench mode (`workbenchRoot === fridayDataDir`) also resolves ~/.friday/assets images cleanly.
    const inFreshMode = await resolveGroupMessageAttachments({
      items: [pastedPath],
      defaultNodeId: 'node-mac',
      workbenchRoot: fridayDataDir,
      homeDir,
      assetsDir,
    });
    assert.equal(inFreshMode.attachments.length, 1);
    assert.equal(inFreshMode.attachments[0]?.kind, 'image');
  });

  it('strictly rejects sensitive ~/.friday internal files, secret filenames, and symlink escapes out of assetsDir', async (t) => {
    const tmpRoot = makeTempDir(t);
    const homeDir = path.join(tmpRoot, 'home');
    const fridayDataDir = path.join(homeDir, '.friday');
    const assetsDir = path.join(fridayDataDir, 'assets');
    const quotaDir = path.join(fridayDataDir, 'quota-accounts');
    const sshDir = path.join(homeDir, '.ssh');
    const workbenchRoot = path.join(homeDir, 'workbench');
    fs.mkdirSync(assetsDir, { recursive: true });
    fs.mkdirSync(quotaDir, { recursive: true });
    fs.mkdirSync(sshDir, { recursive: true });
    fs.mkdirSync(workbenchRoot, { recursive: true });

    // Sensitive files disguised with `.png` extension or real names
    const authDbPath = path.join(fridayDataDir, 'auth.db');
    const quotaDisguisedPng = path.join(quotaDir, 'secret.png');
    const sshDisguisedPng = path.join(sshDir, 'id_rsa.png');
    const secretNamedInAssets = path.join(assetsDir, 'local-dispatch-token.png');
    fs.writeFileSync(authDbPath, 'sqlite-bytes', 'utf8');
    fs.writeFileSync(quotaDisguisedPng, TINY_PNG);
    fs.writeFileSync(sshDisguisedPng, TINY_PNG);
    fs.writeFileSync(secretNamedInAssets, TINY_PNG);

    const sensitiveItems = [authDbPath, quotaDisguisedPng, sshDisguisedPng, secretNamedInAssets];

    if (process.platform !== 'win32') {
      const symlinkEscapePath = path.join(assetsDir, 'escape-quota.png');
      fs.symlinkSync(quotaDisguisedPng, symlinkEscapePath);
      sensitiveItems.push(symlinkEscapePath);
    }

    const res = await resolveGroupMessageAttachments({
      items: sensitiveItems,
      defaultNodeId: 'node-mac',
      workbenchRoot,
      homeDir,
      assetsDir,
    });
    assert.equal(res.attachments.length, sensitiveItems.length);
    for (const att of res.attachments) {
      assert.equal(
        att.kind,
        'file',
        `Sensitive path MUST NEVER be archived/served as image: ${JSON.stringify(att)}`,
      );
    }

    // Even if assetsDir itself is symlinked to `~/.friday/quota-accounts`, images inside MUST be rejected!
    if (process.platform !== 'win32') {
      const symlinkAssetsDir = path.join(tmpRoot, 'evil-assets-link');
      fs.symlinkSync(quotaDir, symlinkAssetsDir);
      const symlinkRootRes = await resolveGroupMessageAttachments({
        items: [path.join(symlinkAssetsDir, 'secret.png')],
        defaultNodeId: 'node-mac',
        workbenchRoot,
        homeDir,
        assetsDir: symlinkAssetsDir,
      });
      assert.equal(symlinkRootRes.attachments[0]?.kind, 'file');
    }
  });
});
