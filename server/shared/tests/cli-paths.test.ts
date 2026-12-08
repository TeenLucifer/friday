import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';

import {
  buildAugmentedCliEnv,
  getPathEnvKey,
  resolveAgyDataDir,
  resolveClaudeConfigDir,
  resolveCodexHomeDir,
  resolveWorkbenchRoot,
} from '@/shared/cli-paths.js';

test('resolveWorkbenchRoot follows WORKBENCH_ROOT -> WORKSPACES_ROOT -> <home>/workbench precedence', () => {
  const homeDir = '/Users/dev';

  assert.equal(
    resolveWorkbenchRoot({ homeDir, env: {} }),
    path.resolve('/Users/dev/workbench'),
  );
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
