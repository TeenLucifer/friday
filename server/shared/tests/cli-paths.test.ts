import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildAugmentedCliEnv,
  getPathEnvKey,
  isForbiddenMountFolderPath,
  isSensitiveFridayOrSystemPath,
  listAllowedWorkspaceDocRoots,
  resolveAgyDataDir,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
  resolveWorkbenchLayout,
  resolveWorkbenchRoot,
} from '@/shared/cli-paths.js';

test('resolveWorkbenchLayout defaults to ~/.friday/{tasks,agents} on fresh installs and honors legacy/env/desktop overrides', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-cli-paths-'));
  const homeDir = path.join(tmpRoot, 'home');
  fs.mkdirSync(homeDir, { recursive: true });

  try {
    // 1. Fresh install -> ~/.friday/{tasks,agents} with isLegacyWorkbench = false
    const fresh = resolveWorkbenchLayout({ homeDir, env: {} });
    assert.equal(fresh.workbenchRoot, path.resolve(homeDir, '.friday'));
    assert.equal(fresh.tasksRoot, path.resolve(homeDir, '.friday', 'tasks'));
    assert.equal(fresh.agentsRoot, path.resolve(homeDir, '.friday', 'agents'));
    assert.equal(fresh.isLegacyWorkbench, false);
    assert.equal(fresh.source, 'friday_data_dir');
    assert.equal(resolveWorkbenchRoot({ homeDir, env: {} }), path.resolve(homeDir, '.friday'));

    // Fresh layout MUST NEVER include ~/.friday root in allowed workspace doc roots!
    const freshDocRoots = listAllowedWorkspaceDocRoots(fresh);
    assert.deepEqual(freshDocRoots, [fresh.tasksRoot, fresh.agentsRoot]);
    assert.ok(!freshDocRoots.includes(fresh.workbenchRoot));

    // 2. Explicit FRIDAY_DATA_DIR on fresh install -> <FRIDAY_DATA_DIR>/{tasks,agents}
    const customData = path.join(tmpRoot, 'custom-friday');
    const withDataDir = resolveWorkbenchLayout({
      homeDir,
      env: { FRIDAY_DATA_DIR: customData },
    });
    assert.equal(withDataDir.workbenchRoot, path.resolve(customData));
    assert.equal(withDataDir.tasksRoot, path.resolve(customData, 'tasks'));
    assert.equal(withDataDir.agentsRoot, path.resolve(customData, 'agents'));
    assert.equal(withDataDir.isLegacyWorkbench, false);

    // 3. Empty ~/workbench (no tasks/ or agents/) still defaults to fresh ~/.friday layout
    fs.mkdirSync(path.join(homeDir, 'workbench'), { recursive: true });
    assert.equal(resolveWorkbenchLayout({ homeDir, env: {} }).isLegacyWorkbench, false);

    // 4. Existing legacy ~/workbench/tasks -> seamlessly detected as isLegacyWorkbench = true
    fs.mkdirSync(path.join(homeDir, 'workbench', 'tasks'), { recursive: true });
    const legacy = resolveWorkbenchLayout({ homeDir, env: {} });
    assert.equal(legacy.workbenchRoot, path.resolve(homeDir, 'workbench'));
    assert.equal(legacy.tasksRoot, path.resolve(homeDir, 'workbench', 'tasks'));
    assert.equal(legacy.agentsRoot, path.resolve(homeDir, 'workbench', 'agents'));
    assert.equal(legacy.isLegacyWorkbench, true);
    assert.equal(legacy.source, 'legacy_dir');
    assert.ok(listAllowedWorkspaceDocRoots(legacy).includes(legacy.workbenchRoot));

    // 5. Explicit desktop.json workspaceDir overrides legacy ~/workbench
    const desktopWs = path.join(tmpRoot, 'desktop-ws');
    fs.mkdirSync(path.join(homeDir, '.friday'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.friday', 'desktop.json'),
      JSON.stringify({ workspaceDir: desktopWs }),
      'utf8',
    );
    const fromDesktop = resolveWorkbenchLayout({ homeDir, env: {} });
    assert.equal(fromDesktop.workbenchRoot, path.resolve(desktopWs));
    assert.equal(fromDesktop.isLegacyWorkbench, true);
    assert.equal(fromDesktop.source, 'desktop_config');

    // 6. Explicit WORKBENCH_ROOT -> WORKSPACES_ROOT takes highest precedence
    assert.equal(
      resolveWorkbenchRoot({ homeDir, env: { WORKSPACES_ROOT: '/srv/spaces' } }),
      path.resolve('/srv/spaces'),
    );
    assert.equal(
      resolveWorkbenchRoot({
        homeDir,
        env: { WORKBENCH_ROOT: '/srv/bench', WORKSPACES_ROOT: '/srv/spaces' },
      }),
      path.resolve('/srv/bench'),
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('security path policy allows ~/.friday/{tasks,agents} docs while blocking ~/.friday root, secrets, and broad mount roots', () => {
  const homeDir = '/Users/dev';
  const fridayDataDir = '/Users/dev/.friday';
  const assetRoot = '/Users/dev/.friday/assets';

  // Allowed doc & asset paths
  assert.equal(
    isSensitiveFridayOrSystemPath('/Users/dev/.friday/tasks/demo/memory.md', { homeDir, fridayDataDir, safeAssetRoots: [assetRoot] }),
    false,
  );
  assert.equal(
    isSensitiveFridayOrSystemPath('/Users/dev/.friday/agents/ag-1/AGENTS.md', { homeDir, fridayDataDir, safeAssetRoots: [assetRoot] }),
    false,
  );
  assert.equal(
    isSensitiveFridayOrSystemPath('/Users/dev/.friday/assets/pic.png', { homeDir, fridayDataDir, safeAssetRoots: [assetRoot] }),
    false,
  );

  // Blocked ~/.friday root & internal secrets
  for (const blocked of [
    '/Users/dev/.friday',
    '/Users/dev/.friday/auth.db',
    '/Users/dev/.friday/auth.db-wal',
    '/Users/dev/.friday/node-token',
    '/Users/dev/.friday/local-dispatch-token',
    '/Users/dev/.friday/nodes.json',
    '/Users/dev/.friday/desktop.json',
    '/Users/dev/.friday/desktop-config.json',
    '/Users/dev/.friday/quota-accounts/pool.json',
    '/Users/dev/.friday/mcp-actor-configs/a.json',
    '/Users/dev/.friday/backups/backup.db',
    '/Users/dev/.friday/logs/server.log',
    '/Users/dev/.friday/tasks/demo/auth.db',
    '/Users/dev/.cloudcli/auth.db',
    '/Users/dev/.cloudcli/tasks/a.md',
    '/Users/dev/.ssh/id_rsa',
    '/etc/passwd',
  ]) {
    assert.equal(
      isSensitiveFridayOrSystemPath(blocked, { homeDir, fridayDataDir, safeAssetRoots: [assetRoot] }),
      true,
      `Expected sensitive block for ${blocked}`,
    );
  }

  // Forbidden mount roots (/, C:\, $HOME, /etc, ~/.ssh, ~/.friday root & non-doc)
  for (const forbiddenMount of [
    '/',
    'C:\\',
    'D:/',
    homeDir,
    '/etc',
    '/Users/dev/.ssh',
    '/Users/dev/.friday',
    '/Users/dev/.friday/quota-accounts',
    '/Users/dev/.friday/assets',
    '/Users/dev/.cloudcli',
  ]) {
    assert.equal(
      isForbiddenMountFolderPath(forbiddenMount, { homeDir, fridayDataDir }),
      true,
      `Expected forbidden mount for ${forbiddenMount}`,
    );
  }

  // Normal project directory IS mountable
  assert.equal(
    isForbiddenMountFolderPath('/Users/dev/Code/shop', { homeDir, fridayDataDir }),
    false,
  );
});

test('CLI config directory resolvers respect env overrides and fall back to standard home paths', () => {
  const homeDir = '/Users/dev';

  assert.equal(resolveClaudeConfigDir({ homeDir, env: {} }), path.resolve('/Users/dev/.claude'));
  assert.equal(
    resolveClaudeConfigDir({ homeDir, env: { CLAUDE_CONFIG_DIR: '/custom/claude-cfg' } }),
    path.resolve('/custom/claude-cfg'),
  );

  assert.equal(resolveCodexHomeDir({ homeDir, env: {} }), path.resolve('/Users/dev/.codex'));
  assert.equal(
    resolveCodexHomeDir({ homeDir, env: { CODEX_HOME: '/custom/codex-home' } }),
    path.resolve('/custom/codex-home'),
  );

  assert.equal(
    resolveAgyDataDir({ homeDir, env: {} }),
    path.resolve('/Users/dev/.gemini/antigravity-cli'),
  );
  assert.equal(
    resolveAgyDataDir({ homeDir, env: { ANTIGRAVITY_CLI_DIR: '/custom/agy-data' } }),
    path.resolve('/custom/agy-data'),
  );
});

test('buildAugmentedCliEnv appends standard POSIX CLI directories and prioritizes npm global bin when requested', () => {
  const posixEnv = buildAugmentedCliEnv({
    platform: 'darwin',
    homeDir: '/Users/dev',
    env: {
      PATH: '/usr/bin:/bin:/Users/dev/.npm-global/bin',
    },
    prioritizeNpmGlobal: true,
  });

  const segments = (posixEnv.PATH ?? '').split(':');
  assert.equal(segments[0], '/Users/dev/.npm-global/bin');
  assert.ok(segments.includes('/opt/homebrew/bin'));
  assert.ok(segments.includes('/usr/local/bin'));
  assert.ok(segments.includes('/Users/dev/.local/bin'));
  assert.ok(segments.includes('/Users/dev/.cargo/bin'));

  const winEnv = buildAugmentedCliEnv({
    platform: 'win32',
    homeDir: 'C:\\Users\\dev',
    env: {
      Path: 'C:\\Windows\\System32;C:\\Users\\dev\\AppData\\Roaming\\npm',
      APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
    },
    prioritizeNpmGlobal: true,
  });
  assert.equal(getPathEnvKey(winEnv), 'Path');
  assert.equal(
    (winEnv.Path ?? '').split(';')[0],
    'C:\\Users\\dev\\AppData\\Roaming\\npm',
  );
});
