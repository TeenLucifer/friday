import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildEditorLaunchCommand,
  createEditorSyncService,
  listEditorBinaryCandidates,
} from '@/modules/editor-sync/editor-sync.service.js';
import { computeFileRev, validateEditorSyncPath } from '@/modules/editor-sync/editor-sync.path-policy.js';
import { buildUpstreamNodeWsUrl } from '@/modules/nodes/index.js';

test('editor-sync prepare builds safe POSIX & Windows commands without -u and supports vim/none fallbacks', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-editor-sync-svc-'));
  const workbench = path.join(tmpRoot, 'workbench');
  const cnDir = path.join(workbench, '目录 B');
  const sampleFile = path.join(cnDir, "my 'note' 文件.md");
  fs.mkdirSync(cnDir, { recursive: true });
  fs.writeFileSync(sampleFile, '# title\nline 2\n', 'utf8');

  try {
    // 1. Neovim available (POSIX)
    const nvimSvc = createEditorSyncService({
      workbenchRoot: workbench,
      homeDir: tmpRoot,
      platform: 'darwin',
      probeBinary: async (bin) =>
        bin === 'nvim' ? { installed: true, version: '0.12.7' } : { installed: true, version: '9.1' },
    });

    const caps = await nvimSvc.probeCapabilities();
    assert.deepEqual(caps, {
      nvim: true,
      nvimVersion: '0.12.7',
      vim: true,
      platform: 'darwin',
      workbenchRoot: workbench,
    });

    const prepared = await nvimSvc.prepareSession({
      syncSessionId: 'sess_abc-1',
      filePath: sampleFile,
      line: 12,
    });
    assert.equal(prepared.available, true);
    assert.equal(prepared.editor, 'nvim');
    assert.equal(prepared.ipcAddress, '/tmp/friday-nvim-sess_abc-1.sock');
    assert.ok(prepared.command);
    assert.ok(prepared.command.includes('--listen'));
    assert.ok(prepared.command.includes('+12'));
    assert.ok(!/\s-u(\s|$)/.test(prepared.command), 'command must NEVER pass -u to override user init.lua');
    assert.ok(prepared.command.includes(`'\\''note'\\''`), 'POSIX single quotes must be safely escaped');

    // 2. Windows PowerShell quoting & Named Pipe (including spaced Program Files executable with `& '...'`)
    const winCmd = buildEditorLaunchCommand({
      editor: 'nvim',
      executablePath: 'C:\\Program Files\\Neovim\\bin\\nvim.exe',
      filePath: "D:\\workbench\\目录 B\\it's.md",
      line: 7,
      ipcAddress: '\\\\.\\pipe\\friday-nvim-win1',
      platform: 'win32',
    });
    assert.equal(
      winCmd,
      "& 'C:\\Program Files\\Neovim\\bin\\nvim.exe' --listen '\\\\.\\pipe\\friday-nvim-win1' +7 'D:\\workbench\\目录 B\\it''s.md'",
    );
    assert.ok(!/\s-u(\s|$)/.test(winCmd));

    // 2b. 3-OS fallback binary candidates include ~/.local/bin/nvim (systemd Linux), /opt/homebrew/bin/nvim (macOS), and Windows Program Files / LOCALAPPDATA
    const linuxCandidates = listEditorBinaryCandidates('nvim', { platform: 'linux', homeDir: '/home/xiaoxin' });
    assert.ok(linuxCandidates.includes('/home/xiaoxin/.local/bin/nvim'));
    assert.ok(linuxCandidates.includes('/opt/homebrew/bin/nvim'));
    const winCandidates = listEditorBinaryCandidates('nvim', {
      platform: 'win32',
      homeDir: 'C:\\Users\\admin',
      env: { LOCALAPPDATA: 'C:\\Users\\admin\\AppData\\Local' },
    });
    assert.ok(winCandidates.includes('C:\\Program Files\\Neovim\\bin\\nvim.exe'));
    assert.ok(winCandidates.includes('C:\\Users\\admin\\AppData\\Local\\Programs\\Neovim\\bin\\nvim.exe'));

    const linuxResolvedCmd = buildEditorLaunchCommand({
      editor: 'nvim',
      executablePath: '/home/xiaoxin/.local/bin/nvim',
      filePath: '/home/xiaoxin/workbench/README.md',
      line: 2,
      ipcAddress: '/tmp/friday-nvim-s1.sock',
      platform: 'linux',
    });
    assert.ok(linuxResolvedCmd.startsWith('/home/xiaoxin/.local/bin/nvim --listen '));

    // 2c. computeFileRev matches `<trunc(mtimeMs)>-<size>` contract used by file-tree readTextFile
    const stat = fs.statSync(sampleFile);
    assert.equal(await computeFileRev(sampleFile), `${Math.trunc(stat.mtimeMs)}-${stat.size}`);

    // 3. Vim graceful degradation when nvim is missing
    const vimSvc = createEditorSyncService({
      workbenchRoot: workbench,
      homeDir: tmpRoot,
      platform: 'linux',
      probeBinary: async (bin) => (bin === 'vim' ? { installed: true, version: '9.1' } : { installed: false }),
    });
    const vimPrepared = await vimSvc.prepareSession({
      syncSessionId: 'sess_vim_1',
      filePath: sampleFile,
      line: 3,
    });
    assert.equal(vimPrepared.available, true);
    assert.equal(vimPrepared.editor, 'vim');
    assert.equal(vimPrepared.ipcAddress, undefined);
    assert.ok(vimPrepared.command?.startsWith('vim +3 '));
    assert.ok(!/\s-u(\s|$)/.test(vimPrepared.command ?? ''));
    assert.ok(vimPrepared.hint?.includes('Vim'));

    // 4. Neither nvim nor vim installed
    const noneSvc = createEditorSyncService({
      workbenchRoot: workbench,
      homeDir: tmpRoot,
      platform: 'linux',
      probeBinary: async () => ({ installed: false }),
    });
    const nonePrepared = await noneSvc.prepareSession({
      syncSessionId: 'sess_none_1',
      filePath: sampleFile,
    });
    assert.equal(nonePrepared.available, false);
    assert.equal(nonePrepared.editor, 'none');
    assert.equal(nonePrepared.command, undefined);
    assert.ok(nonePrepared.hint);

    // 5. Security: reject sensitive paths, traversal, and invalid syncSessionId
    await assert.rejects(
      () => nvimSvc.prepareSession({ syncSessionId: 'bad;rm -rf', filePath: sampleFile }),
      /Invalid syncSessionId/,
    );
    await assert.rejects(
      () => nvimSvc.prepareSession({ syncSessionId: 'ok_1', filePath: '/etc/passwd' }),
      /sensitive|outside/i,
    );
    await assert.rejects(
      () => nvimSvc.prepareSession({ syncSessionId: 'ok_2', filePath: `${workbench}/../secret.txt` }),
      /traversal/i,
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildUpstreamNodeWsUrl relays /shell, /editor-sync, and /file-tree while stripping browser auth token', () => {
  assert.equal(
    buildUpstreamNodeWsUrl('https://10.10.24.218:3443/prefix/', '/editor-sync', '?token=secret&foo=bar'),
    'wss://10.10.24.218:3443/prefix/editor-sync?foo=bar',
  );
  assert.equal(
    buildUpstreamNodeWsUrl('http://192.168.124.200:3001', '/file-tree', '?token=jwt123'),
    'ws://192.168.124.200:3001/file-tree',
  );
  assert.equal(
    buildUpstreamNodeWsUrl('http://192.168.124.200:3001', '/shell', '?token=jwt&cols=120'),
    'ws://192.168.124.200:3001/shell?cols=120',
  );
});

test('validateEditorSyncPath re-anchors realpath back onto symlinked logical workbenchRoot while blocking outside escapes', async () => {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-editor-sync-symlink-')));
  const realWb = path.join(tmpBase, 'real-wb');
  const linkWb = path.join(tmpBase, 'link-wb');
  const outsideDir = path.join(tmpBase, 'outside');
  const realFile = path.join(realWb, 'mew-qa', 'rich-demo.md');
  const logicalFile = path.join(linkWb, 'mew-qa', 'rich-demo.md');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  const escapeLink = path.join(realWb, 'mew-qa', 'escape.txt');

  fs.mkdirSync(path.dirname(realFile), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(realFile, '# rich\n', 'utf8');
  fs.writeFileSync(outsideFile, 'secret\n', 'utf8');
  fs.symlinkSync(realWb, linkWb, process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(outsideFile, escapeLink, 'file');

  try {
    const policy = { workbenchRoot: linkWb, homeDir: tmpBase };

    // Outbound Neovim realpath -> mapped back to logical workbenchRoot (no breadcrumb jump)
    const fromReal = await validateEditorSyncPath(realFile, policy);
    assert.equal(fromReal.valid, true);
    if (fromReal.valid) {
      assert.equal(fromReal.resolvedPath, logicalFile);
    }

    // Inbound logical path -> stays anchored on logical workbenchRoot
    const fromLogical = await validateEditorSyncPath(logicalFile, policy);
    assert.equal(fromLogical.valid, true);
    if (fromLogical.valid) {
      assert.equal(fromLogical.resolvedPath, logicalFile);
    }

    // Symlink inside workbench pointing outside -> still rejected!
    const fromEscape = await validateEditorSyncPath(escapeLink, policy);
    assert.equal(fromEscape.valid, false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('validateEditorSyncPath enforces ~/.friday/{tasks,agents} isolation and live dynamic mounted folder roots', async () => {
  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-editor-sync-v3521-')));
  const homeDir = path.join(tmpBase, 'home');
  const fridayDir = path.join(homeDir, '.friday');
  const taskDoc = path.join(fridayDir, 'tasks', 'demo', 'memory.md');
  const agentDoc = path.join(fridayDir, 'agents', 'ag-1', 'AGENTS.md');
  const authDb = path.join(fridayDir, 'auth.db');
  const nodeToken = path.join(fridayDir, 'node-token');
  const quotaFile = path.join(fridayDir, 'quota-accounts', 'pool.json');
  const escapeLink = path.join(fridayDir, 'tasks', 'demo', 'escape.md');
  const shopFile = path.join(homeDir, 'Code', 'shop', 'index.ts');
  const privateFile = path.join(homeDir, 'Documents', 'private.txt');

  fs.mkdirSync(path.dirname(taskDoc), { recursive: true });
  fs.mkdirSync(path.dirname(agentDoc), { recursive: true });
  fs.mkdirSync(path.dirname(quotaFile), { recursive: true });
  fs.mkdirSync(path.dirname(shopFile), { recursive: true });
  fs.mkdirSync(path.dirname(privateFile), { recursive: true });
  fs.writeFileSync(taskDoc, '# mem\n', 'utf8');
  fs.writeFileSync(agentDoc, '# agent\n', 'utf8');
  fs.writeFileSync(authDb, 'secret', 'utf8');
  fs.writeFileSync(nodeToken, 'secret', 'utf8');
  fs.writeFileSync(quotaFile, '{}', 'utf8');
  fs.writeFileSync(shopFile, 'export {};\n', 'utf8');
  fs.writeFileSync(privateFile, 'private', 'utf8');
  fs.symlinkSync(authDb, escapeLink, 'file');

  let dynamicRoots: string[] = [];
  const policy = {
    workbenchRoot: fridayDir,
    isLegacyWorkbench: false,
    fridayDataDir: fridayDir,
    homeDir,
    getExtraAllowedRoots: () => dynamicRoots,
  };

  try {
    // ~/.friday/tasks and ~/.friday/agents docs are allowed
    assert.equal((await validateEditorSyncPath(taskDoc, policy)).valid, true);
    assert.equal((await validateEditorSyncPath(agentDoc, policy)).valid, true);

    // ~/.friday root, secrets, symlink escape, and unmounted home files are strictly rejected
    for (const blocked of [authDb, nodeToken, quotaFile, escapeLink, privateFile, shopFile]) {
      const res = await validateEditorSyncPath(blocked, policy);
      assert.equal(res.valid, false, `Expected editor-sync to reject ${blocked}`);
    }

    // Mounting ~/Code/shop dynamically immediately allows shopFile while keeping secrets/private blocked
    dynamicRoots = [path.join(homeDir, 'Code', 'shop')];
    assert.equal((await validateEditorSyncPath(shopFile, policy)).valid, true);
    assert.equal((await validateEditorSyncPath(privateFile, policy)).valid, false);
    assert.equal((await validateEditorSyncPath(authDb, policy)).valid, false);

    // Unmounting immediately revokes access
    dynamicRoots = [];
    assert.equal((await validateEditorSyncPath(shopFile, policy)).valid, false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
