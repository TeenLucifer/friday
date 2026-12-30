import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import toml from '@iarna/toml';

import { FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV } from '@shared/friday-cli-contract.js';
import {
  AGENTS_MCP_SERVER_NAME,
  GROUP_MCP_SERVER_NAME,
  LEGACY_WORKBENCH_MCP_SERVER_NAMES,
  registerGeminiWorkbenchMcps,
  registerWorkbenchMcpsForLocalClients,
  removeCodexMcpServersToml,
  removeJsonMcpServerEntries,
  TASKS_MCP_SERVER_NAME,
  unregisterLegacyWorkbenchMcpsForLocalClients,
} from '@/modules/group-chat/index.js';
import { listManagedAccountDirs, resolveManagedAccountDir } from '@/shared/cli-paths.js';

function makeTempDir(t: TestContext): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-legacy-mcp-cleanup-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('v3.7.1 Track B — Legacy FRIDAY MCP surgical cleanup', () => {
  it('surgically removes ONLY friday-group/friday-tasks/friday-agents across all 4 clients (JSON & TOML), preserves user MCPs/comments/arrays, keeps 0o600, and is idempotent', (t) => {
    const root = makeTempDir(t);
    const homeDir = path.join(root, 'home');
    const customClaudeDir = path.join(root, 'claude-custom');
    const customCodexHome = path.join(root, 'codex-custom');
    const customGeminiHome = path.join(root, 'gemini-custom');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(customClaudeDir, { recursive: true });
    fs.mkdirSync(customCodexHome, { recursive: true });
    fs.mkdirSync(customGeminiHome, { recursive: true });

    // 1. Claude primary (`~/.claude.json`) + `CLAUDE_CONFIG_DIR/.claude.json`.
    const claudePrimary = path.join(homeDir, '.claude.json');
    fs.writeFileSync(
      claudePrimary,
      JSON.stringify(
        {
          theme: 'dark',
          numStartups: 99,
          mcpServers: {
            'friday-group': { type: 'http', url: 'http://127.0.0.1:3001/mcp/group' },
            'friday-tasks': { type: 'http', url: 'http://127.0.0.1:3001/mcp/tasks' },
            'friday-agents': { type: 'http', url: 'http://127.0.0.1:3001/mcp/agents' },
            'friday-group-custom': { type: 'http', url: 'https://user.example/custom-friday' },
            'chrome-devtools': { command: 'npx', args: ['chrome-devtools-mcp'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const claudeSecondary = path.join(customClaudeDir, '.claude.json');
    fs.writeFileSync(
      claudeSecondary,
      JSON.stringify(
        {
          customFlag: true,
          mcpServers: {
            'friday-group': { type: 'http', url: 'http://127.0.0.1:3001/mcp/group' },
            'user-local-mcp': { command: 'node', args: ['user.js'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 2. Codex (`CODEX_HOME/config.toml`) with subtables, comments before next section, [[array_table]], and triple-quoted string.
    const codexTomlPath = path.join(customCodexHome, 'config.toml');
    const codexRaw = [
      '# Top-level user comment',
      'model = "gpt-5.4"',
      'note = """',
      '[mcp_servers.friday-group]',
      'inside_multiline = true',
      '"""',
      '',
      '[mcp_servers.openaiDeveloperDocs]',
      'url = "https://developers.openai.com/mcp"',
      '',
      '[mcp_servers.friday-group-custom]',
      'url = "https://keep-me.example/mcp"',
      '',
      '[mcp_servers.friday-group]',
      'url = "http://127.0.0.1:3001/mcp/group"',
      'http_headers = { "X-Dispatch-Token" = "tok" }',
      '',
      '[mcp_servers.friday-group.env]',
      'FOO = "bar"',
      '',
      '[mcp_servers."friday-tasks".http_headers]',
      '"X-Dispatch-Token" = "tok"',
      '',
      "[mcp_servers.'friday-agents']",
      'url = "http://127.0.0.1:3001/mcp/agents"',
      '',
      '# Important comment for TUI section',
      '[tui]',
      'theme = "dracula"',
      '',
      '[mcp_servers.friday-tasks]',
      'url = "http://127.0.0.1:3001/mcp/tasks"',
      '',
      '[[user_hooks]]',
      'name = "keep-array-table"',
      '',
    ].join('\n');
    fs.writeFileSync(codexTomlPath, codexRaw, 'utf8');

    // 3. AGY across all 3 historical directories.
    const agyPaths = [
      path.join(homeDir, '.gemini', 'config', 'mcp_config.json'),
      path.join(homeDir, '.gemini', 'antigravity-cli', 'mcp_config.json'),
      path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
    ];
    for (const [idx, agyPath] of agyPaths.entries()) {
      fs.mkdirSync(path.dirname(agyPath), { recursive: true });
      fs.writeFileSync(
        agyPath,
        JSON.stringify(
          {
            mcpServers: {
              'friday-group': { command: 'node', args: ['bridge.js'] },
              'friday-tasks': { command: 'node', args: ['bridge.js'] },
              [`user-agy-${idx}`]: { command: 'npx', args: [`tool-${idx}`] },
            },
          },
          null,
          2,
        ),
        'utf8',
      );
    }

    // 4. Gemini CLI (`GEMINI_CLI_HOME/settings.json`).
    const geminiSettingsPath = path.join(customGeminiHome, 'settings.json');
    fs.writeFileSync(
      geminiSettingsPath,
      JSON.stringify(
        {
          contextFileName: ['AGENTS.md', 'GEMINI.md'],
          mcpServers: {
            'friday-agents': { command: 'node', args: ['bridge.js'] },
            'user-gemini-mcp': { command: 'npx', args: ['gemini-tool'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const env: NodeJS.ProcessEnv = {
      CLAUDE_CONFIG_DIR: customClaudeDir,
      CODEX_HOME: customCodexHome,
      GEMINI_CLI_HOME: customGeminiHome,
    };

    // First cleanup pass -> all 7 existing files updated cleanly.
    const first = unregisterLegacyWorkbenchMcpsForLocalClients({ homeDir, env });
    assert.equal(first.length, 7);
    assert.ok(first.every((item) => item.status === 'updated'));

    // Verify Claude primary + secondary.
    const claudePrimaryJson = JSON.parse(fs.readFileSync(claudePrimary, 'utf8'));
    assert.equal(claudePrimaryJson.theme, 'dark');
    assert.equal(claudePrimaryJson.numStartups, 99);
    assert.deepEqual(Object.keys(claudePrimaryJson.mcpServers).sort(), [
      'chrome-devtools',
      'friday-group-custom',
    ]);
    const claudeSecondaryJson = JSON.parse(fs.readFileSync(claudeSecondary, 'utf8'));
    assert.equal(claudeSecondaryJson.customFlag, true);
    assert.deepEqual(Object.keys(claudeSecondaryJson.mcpServers), ['user-local-mcp']);

    // Verify Codex TOML parses cleanly and preserved user comments, multiline string, similar-prefix MCP, [tui], and [[user_hooks]].
    const codexAfter = fs.readFileSync(codexTomlPath, 'utf8');
    assert.ok(codexAfter.includes('# Top-level user comment'));
    assert.ok(codexAfter.includes('# Important comment for TUI section'));
    assert.ok(codexAfter.includes('[[user_hooks]]'));
    const codexParsed = toml.parse(codexAfter) as Record<string, any>;
    assert.equal(codexParsed.model, 'gpt-5.4');
    assert.ok(String(codexParsed.note).includes('[mcp_servers.friday-group]'));
    assert.equal(codexParsed.tui.theme, 'dracula');
    assert.deepEqual(codexParsed.user_hooks, [{ name: 'keep-array-table' }]);
    assert.deepEqual(Object.keys(codexParsed.mcp_servers).sort(), [
      'friday-group-custom',
      'openaiDeveloperDocs',
    ]);

    // Verify AGY all 3 files + Gemini CLI.
    for (const [idx, agyPath] of agyPaths.entries()) {
      const agyJson = JSON.parse(fs.readFileSync(agyPath, 'utf8'));
      assert.deepEqual(Object.keys(agyJson.mcpServers), [`user-agy-${idx}`]);
    }
    const geminiJson = JSON.parse(fs.readFileSync(geminiSettingsPath, 'utf8'));
    assert.deepEqual(geminiJson.contextFileName, ['AGENTS.md', 'GEMINI.md']);
    assert.deepEqual(Object.keys(geminiJson.mcpServers), ['user-gemini-mcp']);

    // Verify POSIX 0o600 permissions preserved on rewritten configs.
    if (process.platform !== 'win32') {
      assert.equal(fs.lstatSync(claudePrimary).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(codexTomlPath).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(agyPaths[0]!).mode & 0o777, 0o600);
      assert.equal(fs.lstatSync(geminiSettingsPath).mode & 0o777, 0o600);
    }

    // Second cleanup pass -> 100% idempotent (`unchanged`, zero rewrites).
    const second = unregisterLegacyWorkbenchMcpsForLocalClients({ homeDir, env });
    assert.equal(second.length, 7);
    assert.ok(second.every((item) => item.status === 'unchanged' && item.removed.length === 0));
  });

  it('cleans managed isolated Claude/Codex account directories via extra*ConfigPaths', (t) => {
    const root = makeTempDir(t);
    const homeDir = path.join(root, 'home');
    const dataDir = path.join(root, 'friday-data');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const managedClaudeDir = resolveManagedAccountDir('claude', 'acct-claude-1', { dataDir });
    const managedCodexDir = resolveManagedAccountDir('codex', 'acct-codex-1', { dataDir });
    fs.mkdirSync(managedClaudeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(managedCodexDir, { recursive: true, mode: 0o700 });

    const managedClaudeJson = path.join(managedClaudeDir, '.claude.json');
    fs.writeFileSync(
      managedClaudeJson,
      JSON.stringify(
        {
          oauthAccount: { emailAddress: 'dev@example.com' },
          mcpServers: {
            [GROUP_MCP_SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:3001/mcp/group' },
            [TASKS_MCP_SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:3001/mcp/tasks' },
            'user-managed-mcp': { type: 'http', url: 'https://keep.example/mcp' },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const managedCodexToml = path.join(managedCodexDir, 'config.toml');
    fs.writeFileSync(
      managedCodexToml,
      [
        'cli_auth_credentials_store = "file"',
        '',
        '[mcp_servers.friday-agents]',
        'url = "http://127.0.0.1:3001/mcp/agents"',
        '',
        '[mcp_servers.user_tool]',
        'url = "https://user-tool.example/mcp"',
        '',
      ].join('\r\n'),
      'utf8',
    );

    const extraClaudeConfigPaths = listManagedAccountDirs('claude', { dataDir }).map((d) =>
      path.join(d, '.claude.json'),
    );
    const extraCodexConfigPaths = listManagedAccountDirs('codex', { dataDir }).map((d) =>
      path.join(d, 'config.toml'),
    );

    const outcomes = unregisterLegacyWorkbenchMcpsForLocalClients({
      homeDir,
      env: {},
      extraClaudeConfigPaths,
      extraCodexConfigPaths,
    });

    const claudeManagedOutcome = outcomes.find((o) => o.configPath === managedClaudeJson);
    assert.equal(claudeManagedOutcome?.status, 'updated');
    assert.deepEqual(claudeManagedOutcome?.removed, [GROUP_MCP_SERVER_NAME, TASKS_MCP_SERVER_NAME]);

    const codexManagedOutcome = outcomes.find((o) => o.configPath === managedCodexToml);
    assert.equal(codexManagedOutcome?.status, 'updated');
    assert.deepEqual(codexManagedOutcome?.removed, [AGENTS_MCP_SERVER_NAME]);

    const parsedClaude = JSON.parse(fs.readFileSync(managedClaudeJson, 'utf8'));
    assert.equal(parsedClaude.oauthAccount.emailAddress, 'dev@example.com');
    assert.deepEqual(Object.keys(parsedClaude.mcpServers), ['user-managed-mcp']);

    const codexAfter = fs.readFileSync(managedCodexToml, 'utf8');
    assert.ok(codexAfter.includes('\r\n'), 'CRLF line endings should be preserved');
    const parsedCodex = toml.parse(codexAfter) as Record<string, any>;
    assert.equal(parsedCodex.cli_auth_credentials_store, 'file');
    assert.deepEqual(Object.keys(parsedCodex.mcp_servers), ['user_tool']);

    // Host files that did not exist must NEVER be created.
    assert.equal(fs.existsSync(path.join(homeDir, '.claude.json')), false);
    assert.equal(fs.existsSync(path.join(homeDir, '.codex', 'config.toml')), false);
  });

  it('never creates missing files, never overwrites corrupt JSON or symlinks, and never touches unchanged files', (t) => {
    const root = makeTempDir(t);
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(homeDir, { recursive: true });

    // 1. Corrupt JSON must be skipped with raw bytes untouched.
    const corruptClaude = path.join(homeDir, '.claude.json');
    const corruptRaw = '{ "mcpServers": { "friday-group": BROKEN_JSON';
    fs.writeFileSync(corruptClaude, corruptRaw, 'utf8');

    // 2. Non-object JSON root must also be skipped without overwriting.
    const arrayAgyDir = path.join(homeDir, '.gemini', 'config');
    fs.mkdirSync(arrayAgyDir, { recursive: true });
    const arrayAgyPath = path.join(arrayAgyDir, 'mcp_config.json');
    const arrayRaw = '["not-an-object"]\n';
    fs.writeFileSync(arrayAgyPath, arrayRaw, 'utf8');

    // 3. Symlink config must be skipped without touching its target.
    const decoyTarget = path.join(root, 'decoy-settings.json');
    const decoyRaw = JSON.stringify({ mcpServers: { 'friday-group': { url: 'http://127.0.0.1:3001/mcp/group' } } });
    fs.writeFileSync(decoyTarget, decoyRaw, 'utf8');
    const geminiSymlink = path.join(homeDir, '.gemini', 'settings.json');
    fs.symlinkSync(decoyTarget, geminiSymlink);

    // 4. Clean file with no legacy FRIDAY keys must stay byte-for-byte unchanged.
    const cleanJsonPath = path.join(root, 'clean.json');
    const cleanRaw = '{"custom":1,"mcpServers":{"other":{"url":"https://x.test"}}}\n';
    fs.writeFileSync(cleanJsonPath, cleanRaw, 'utf8');

    const cleanRes = removeJsonMcpServerEntries({ configPath: cleanJsonPath });
    assert.equal(cleanRes.status, 'unchanged');
    assert.equal(fs.readFileSync(cleanJsonPath, 'utf8'), cleanRaw);

    const missingRes = removeJsonMcpServerEntries({ configPath: path.join(root, 'does-not-exist.json') });
    assert.equal(missingRes.status, 'skipped');
    assert.equal(fs.existsSync(path.join(root, 'does-not-exist.json')), false);

    const outcomes = unregisterLegacyWorkbenchMcpsForLocalClients({ homeDir, env: {} });
    const claudeOutcome = outcomes.find((o) => o.configPath === corruptClaude);
    assert.equal(claudeOutcome?.status, 'skipped');
    assert.ok(claudeOutcome?.reason);
    assert.equal(fs.readFileSync(corruptClaude, 'utf8'), corruptRaw);

    const agyOutcome = outcomes.find((o) => o.configPath === arrayAgyPath);
    assert.equal(agyOutcome?.status, 'skipped');
    assert.equal(fs.readFileSync(arrayAgyPath, 'utf8'), arrayRaw);

    const geminiOutcome = outcomes.find((o) => o.configPath === geminiSymlink);
    assert.equal(geminiOutcome?.status, 'skipped');
    assert.equal(fs.readFileSync(decoyTarget, 'utf8'), decoyRaw);

    // Missing Codex and other AGY paths remain skipped & absent.
    assert.equal(fs.existsSync(path.join(homeDir, '.codex', 'config.toml')), false);
    assert.equal(fs.existsSync(path.join(homeDir, '.gemini', 'antigravity-cli', 'mcp_config.json')), false);

    // Pure TOML helper returns changed=false without modifying input when no target matches.
    const untouchedToml = 'model = "gpt-5.4"\n[mcp_servers.other]\nurl = "https://x.test"\n';
    const tomlRes = removeCodexMcpServersToml(untouchedToml, LEGACY_WORKBENCH_MCP_SERVER_NAMES);
    assert.equal(tomlRes.changed, false);
    assert.equal(tomlRes.content, untouchedToml);
    assert.deepEqual(tomlRes.removed, []);
  });

  it('does NOT clean legacy MCP entries when FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1', (t) => {
    const root = makeTempDir(t);
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(homeDir, { recursive: true });

    const claudePath = path.join(homeDir, '.claude.json');
    const beforeRaw = JSON.stringify(
      {
        mcpServers: {
          'friday-group': { type: 'http', url: 'http://127.0.0.1:3001/mcp/group' },
          'friday-tasks': { type: 'http', url: 'http://127.0.0.1:3001/mcp/tasks' },
        },
      },
      null,
      2,
    );
    fs.writeFileSync(claudePath, beforeRaw, 'utf8');

    const outcomes = unregisterLegacyWorkbenchMcpsForLocalClients({
      homeDir,
      env: { [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: '1' },
    });
    assert.deepEqual(outcomes, []);
    assert.equal(fs.readFileSync(claudePath, 'utf8'), beforeRaw);
  });

  it('round-trips registerWorkbenchMcpsForLocalClients + registerGeminiWorkbenchMcps -> unregisterLegacyWorkbenchMcpsForLocalClients cleanly across all 4 clients', (t) => {
    const root = makeTempDir(t);
    const homeDir = path.join(root, 'home');
    fs.mkdirSync(path.join(homeDir, '.codex'), { recursive: true });
    fs.mkdirSync(path.join(homeDir, '.gemini', 'config'), { recursive: true });

    const claudePath = path.join(homeDir, '.claude.json');
    fs.writeFileSync(
      claudePath,
      JSON.stringify(
        {
          theme: 'light',
          mcpServers: {
            'user-mcp': { command: 'npx', args: ['user-mcp'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const codexPath = path.join(homeDir, '.codex', 'config.toml');
    fs.writeFileSync(
      codexPath,
      [
        '# User Codex settings',
        'model = "gpt-5.4"',
        '',
        '[mcp_servers.user_codex_mcp]',
        'url = "https://keep.example/mcp"',
        '',
      ].join('\n'),
      'utf8',
    );

    const agyPath = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
    fs.writeFileSync(
      agyPath,
      JSON.stringify(
        {
          mcpServers: {
            'keep-agy-mcp': { command: 'npx', args: ['keep'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const geminiPath = path.join(homeDir, '.gemini', 'settings.json');
    fs.writeFileSync(
      geminiPath,
      JSON.stringify(
        {
          mcpServers: {
            'keep-gemini-mcp': { command: 'npx', args: ['keep-gemini'] },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    // 1. Simulate legacy v3.6.x registration across all 4 clients.
    registerWorkbenchMcpsForLocalClients({
      homeDir,
      env: {},
      serverPort: 3099,
      dispatchToken: 'legacy-dispatch-token-123456',
    });
    registerGeminiWorkbenchMcps({
      homeDir,
      env: {},
      serverPort: 3099,
      dispatchToken: 'legacy-dispatch-token-123456',
    });

    // Confirm all 3 legacy FRIDAY MCPs were actually written first.
    for (const key of LEGACY_WORKBENCH_MCP_SERVER_NAMES) {
      assert.ok(JSON.parse(fs.readFileSync(claudePath, 'utf8')).mcpServers[key]);
      assert.ok(JSON.parse(fs.readFileSync(agyPath, 'utf8')).mcpServers[key]);
      assert.ok(JSON.parse(fs.readFileSync(geminiPath, 'utf8')).mcpServers[key]);
      assert.ok((toml.parse(fs.readFileSync(codexPath, 'utf8')) as Record<string, any>).mcp_servers[key]);
    }

    // 2. Run v3.7.1 cleanup -> removes all 3 legacy keys from every client while preserving all user MCPs & comments.
    const outcomes = unregisterLegacyWorkbenchMcpsForLocalClients({ homeDir, env: {} });
    const updated = outcomes.filter((o) => o.status === 'updated');
    assert.equal(updated.length, 4);
    for (const item of updated) {
      assert.deepEqual(item.removed, [...LEGACY_WORKBENCH_MCP_SERVER_NAMES]);
    }

    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(claudePath, 'utf8')).mcpServers), ['user-mcp']);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(agyPath, 'utf8')).mcpServers), ['keep-agy-mcp']);
    const geminiAfter = JSON.parse(fs.readFileSync(geminiPath, 'utf8'));
    assert.deepEqual(Object.keys(geminiAfter.mcpServers), ['keep-gemini-mcp']);
    assert.deepEqual(geminiAfter.contextFileName, ['AGENTS.md', 'GEMINI.md']);

    const codexRawAfter = fs.readFileSync(codexPath, 'utf8');
    assert.ok(codexRawAfter.includes('# User Codex settings'));
    const codexParsed = toml.parse(codexRawAfter) as Record<string, any>;
    assert.equal(codexParsed.model, 'gpt-5.4');
    assert.deepEqual(Object.keys(codexParsed.mcp_servers), ['user_codex_mcp']);

    // 3. Passing arbitrary non-FRIDAY serverNames is strictly filtered out (defense in depth).
    const filtered = unregisterLegacyWorkbenchMcpsForLocalClients({
      homeDir,
      env: {},
      serverNames: ['user-mcp', 'user_codex_mcp'],
    });
    assert.deepEqual(filtered, []);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(claudePath, 'utf8')).mcpServers), ['user-mcp']);
  });
});
