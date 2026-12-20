import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import toml from '@iarna/toml';

import {
  AGENTS_MCP_SERVER_NAME,
  GROUP_MCP_SERVER_NAME,
  registerGroupChatMcpForLocalClients,
  registerWorkbenchMcpsForLocalClients,
  TASKS_MCP_SERVER_NAME,
  upsertCodexMcpServerToml,
} from '@/modules/group-chat/index.js';

function withTempHome(run: (homeDir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-mcp-reg-'));
  try {
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('group-chat MCP auto-registrar', () => {
  it('idempotently registers friday-group across AGY, Codex, and Claude while preserving existing config', () => {
    withTempHome((homeDir) => {
      // Seed AGY with an existing 0-byte mcp_config.json (matching real-world default state).
      const agyDir = path.join(homeDir, '.gemini', 'config');
      fs.mkdirSync(agyDir, { recursive: true });
      const agyPath = path.join(agyDir, 'mcp_config.json');
      fs.writeFileSync(agyPath, '', 'utf8');

      // Seed Codex with comments, existing MCP servers, and unrelated sections.
      const codexDir = path.join(homeDir, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      const codexPath = path.join(codexDir, 'config.toml');
      const initialCodexToml = [
        '# Top-level user comment',
        'model = "o3"',
        '',
        '[mcp_servers.openaiDeveloperDocs]',
        'url = "https://developers.openai.com/mcp"',
        '',
        '[tui]',
        'theme = "dracula"',
        '',
      ].join('\n');
      fs.writeFileSync(codexPath, initialCodexToml, 'utf8');

      // Seed Claude with unrelated keys and an existing MCP server.
      const claudePath = path.join(homeDir, '.claude.json');
      fs.writeFileSync(
        claudePath,
        JSON.stringify(
          {
            numStartups: 42,
            mcpServers: {
              existingTool: { command: 'npx', args: ['existing-mcp'] },
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      // First run -> all 3 clients updated.
      const first = registerGroupChatMcpForLocalClients({
        homeDir,
        env: {},
        serverPort: 3001,
        dispatchToken: 'token-v1',
      });
      assert.deepEqual(
        first.map((o) => [o.client, o.status]),
        [
          ['agy', 'updated'],
          ['codex', 'updated'],
          ['claude', 'updated'],
        ],
      );

      // Verify AGY JSON (v3.1.0: stdio bridge forwarding PTY FRIDAY_ACTOR_TOKEN).
      const agyJson = JSON.parse(fs.readFileSync(agyPath, 'utf8'));
      assert.equal(agyJson.mcpServers[GROUP_MCP_SERVER_NAME].command, process.execPath);
      assert.equal(agyJson.mcpServers[GROUP_MCP_SERVER_NAME].args.length, 2);
      assert.ok(String(agyJson.mcpServers[GROUP_MCP_SERVER_NAME].args[0]).includes('mcp-stdio-bridge'));
      assert.equal(agyJson.mcpServers[GROUP_MCP_SERVER_NAME].args[1], 'http://127.0.0.1:3001/mcp/group');
      assert.deepEqual(agyJson.mcpServers[GROUP_MCP_SERVER_NAME].env, { FRIDAY_DISPATCH_TOKEN: 'token-v1' });

      // Verify Codex TOML parses cleanly and preserves comments & other sections.
      const codexRaw = fs.readFileSync(codexPath, 'utf8');
      assert.ok(codexRaw.includes('# Top-level user comment'));
      assert.ok(codexRaw.includes('[tui]\ntheme = "dracula"'));
      const codexParsed = toml.parse(codexRaw) as Record<string, any>;
      assert.equal(codexParsed.model, 'o3');
      assert.equal(codexParsed.mcp_servers.openaiDeveloperDocs.url, 'https://developers.openai.com/mcp');
      assert.equal(codexParsed.mcp_servers[GROUP_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/group');
      assert.equal(codexParsed.mcp_servers[GROUP_MCP_SERVER_NAME].http_headers['X-Dispatch-Token'], 'token-v1');
      assert.equal(
        codexParsed.mcp_servers[GROUP_MCP_SERVER_NAME].env_http_headers['X-Friday-Actor-Token'],
        'FRIDAY_ACTOR_TOKEN',
      );

      // Verify Claude JSON preserves numStartups & existingTool.
      const claudeJson = JSON.parse(fs.readFileSync(claudePath, 'utf8'));
      assert.equal(claudeJson.numStartups, 42);
      assert.deepEqual(claudeJson.mcpServers.existingTool, { command: 'npx', args: ['existing-mcp'] });
      assert.deepEqual(claudeJson.mcpServers[GROUP_MCP_SERVER_NAME], {
        type: 'http',
        url: 'http://127.0.0.1:3001/mcp/group',
        headers: { 'X-Dispatch-Token': 'token-v1' },
      });

      // Second run with identical values -> unchanged (no-op, does not rewrite).
      const second = registerGroupChatMcpForLocalClients({
        homeDir,
        env: {},
        serverPort: 3001,
        dispatchToken: 'token-v1',
      });
      assert.deepEqual(
        second.map((o) => [o.client, o.status]),
        [
          ['agy', 'unchanged'],
          ['codex', 'unchanged'],
          ['claude', 'unchanged'],
        ],
      );

      // Third run with rotated token & custom port -> updates all 3 in place without duplicating sections.
      const third = registerGroupChatMcpForLocalClients({
        homeDir,
        env: {},
        serverPort: 3999,
        dispatchToken: 'token-v2',
      });
      assert.deepEqual(
        third.map((o) => [o.client, o.status]),
        [
          ['agy', 'updated'],
          ['codex', 'updated'],
          ['claude', 'updated'],
        ],
      );

      const codexAfter = fs.readFileSync(codexPath, 'utf8');
      assert.equal(codexAfter.match(/\[mcp_servers\.friday-group\]/g)?.length, 1);
      const codexParsedAfter = toml.parse(codexAfter) as Record<string, any>;
      assert.equal(codexParsedAfter.mcp_servers[GROUP_MCP_SERVER_NAME].url, 'http://127.0.0.1:3999/mcp/group');
      assert.equal(codexParsedAfter.mcp_servers[GROUP_MCP_SERVER_NAME].http_headers['X-Dispatch-Token'], 'token-v2');
      assert.equal(codexParsedAfter.tui.theme, 'dracula');
    });
  });

  it('skips uninstalled CLIs and isolates malformed config errors without blocking other clients', () => {
    withTempHome((homeDir) => {
      // Only Claude exists, and AGY has corrupted JSON; Codex is absent.
      const agyDir = path.join(homeDir, '.gemini', 'config');
      fs.mkdirSync(agyDir, { recursive: true });
      fs.writeFileSync(path.join(agyDir, 'mcp_config.json'), '{not-valid-json', 'utf8');

      const claudePath = path.join(homeDir, '.claude.json');
      fs.writeFileSync(claudePath, '{}', 'utf8');

      const outcomes = registerGroupChatMcpForLocalClients({
        homeDir,
        env: {},
        serverPort: 3001,
        dispatchToken: 'tok-isolated',
      });
      assert.deepEqual(
        outcomes.map((o) => [o.client, o.status]),
        [
          ['agy', 'error'],
          ['codex', 'skipped'],
          ['claude', 'updated'],
        ],
      );
    });
  });

  it('preserves Windows CRLF line endings and replaces quoted TOML table variants cleanly', () => {
    const crlfToml = '# Windows config\r\n[mcp_servers."friday-group"]\r\nurl = "http://old"\r\n\r\n[mcp_servers."friday-group".http_headers]\r\nX-Dispatch-Token = "old"\r\n\r\n[desktop]\r\nenabled = true\r\n';
    const result = upsertCodexMcpServerToml(crlfToml, {
      serverName: 'friday-group',
      url: 'http://127.0.0.1:3001/mcp/group',
      dispatchToken: 'fresh-token',
    });

    assert.equal(result.changed, true);
    assert.ok(result.content.includes('\r\n'));
    assert.ok(result.content.includes('# Windows config'));
    assert.ok(result.content.includes('[desktop]\r\nenabled = true'));
    const parsed = toml.parse(result.content) as Record<string, any>;
    assert.equal(parsed.mcp_servers['friday-group'].url, 'http://127.0.0.1:3001/mcp/group');
    assert.equal(parsed.mcp_servers['friday-group'].http_headers['X-Dispatch-Token'], 'fresh-token');
    assert.equal(parsed.desktop.enabled, true);
  });

  it('registerWorkbenchMcpsForLocalClients idempotently registers friday-group, friday-tasks, and friday-agents across AGY, Codex, and Claude', () => {
    withTempHome((homeDir) => {
      const agyDir = path.join(homeDir, '.gemini', 'config');
      const codexDir = path.join(homeDir, '.codex');
      fs.mkdirSync(agyDir, { recursive: true });
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(path.join(homeDir, '.claude.json'), '{}', 'utf8');

      const first = registerWorkbenchMcpsForLocalClients({
        homeDir,
        env: {},
        serverPort: 3001,
        dispatchToken: 'wb-token-1',
      });
      assert.equal(first.length, 9);
      assert.ok(first.every((o) => o.status === 'updated'));

      const agyJson = JSON.parse(fs.readFileSync(path.join(agyDir, 'mcp_config.json'), 'utf8'));
      assert.equal(agyJson.mcpServers[GROUP_MCP_SERVER_NAME].args[1], 'http://127.0.0.1:3001/mcp/group');
      assert.equal(agyJson.mcpServers[TASKS_MCP_SERVER_NAME].args[1], 'http://127.0.0.1:3001/mcp/tasks');
      assert.equal(agyJson.mcpServers[AGENTS_MCP_SERVER_NAME].args[1], 'http://127.0.0.1:3001/mcp/agents');
      assert.equal(agyJson.mcpServers[GROUP_MCP_SERVER_NAME].env.FRIDAY_DISPATCH_TOKEN, 'wb-token-1');

      const codexParsed = toml.parse(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8')) as Record<string, any>;
      assert.equal(codexParsed.mcp_servers[GROUP_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/group');
      assert.equal(codexParsed.mcp_servers[TASKS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/tasks');
      assert.equal(codexParsed.mcp_servers[AGENTS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/agents');

      const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
      assert.equal(claudeJson.mcpServers[GROUP_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/group');
      assert.equal(claudeJson.mcpServers[TASKS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/tasks');
      assert.equal(claudeJson.mcpServers[TASKS_MCP_SERVER_NAME].type, 'http');
      assert.equal(claudeJson.mcpServers[AGENTS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/agents');
      assert.equal(claudeJson.mcpServers[AGENTS_MCP_SERVER_NAME].type, 'http');

      // Second run is completely unchanged across all 9 entries.
      const second = registerWorkbenchMcpsForLocalClients({
        homeDir,
        env: {},
        serverPort: 3001,
        dispatchToken: 'wb-token-1',
      });
      assert.equal(second.length, 9);
      assert.ok(second.every((o) => o.status === 'unchanged'));
    });
  });

  it('registers only Claude without creating ~/.codex or ~/.gemini when only Claude is installed', () => {
    withTempHome((homeDir) => {
      const fakeBinDir = path.join(homeDir, 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      const claudeBin = path.join(fakeBinDir, 'claude');
      fs.writeFileSync(claudeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

      const first = registerWorkbenchMcpsForLocalClients({
        homeDir,
        env: { PATH: fakeBinDir },
        platform: 'linux',
        serverPort: 3001,
        dispatchToken: 'linux-claude-only',
      });

      const byClient = (client: 'agy' | 'codex' | 'claude') =>
        first.filter((o) => o.client === client).map((o) => o.status);

      assert.deepEqual(byClient('agy'), ['skipped', 'skipped', 'skipped']);
      assert.deepEqual(byClient('codex'), ['skipped', 'skipped', 'skipped']);
      assert.deepEqual(byClient('claude'), ['updated', 'updated', 'updated']);

      // Must NOT create ~/.codex or ~/.gemini directories on a Claude-only machine.
      assert.equal(fs.existsSync(path.join(homeDir, '.codex')), false);
      assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false);

      const claudeJson = JSON.parse(fs.readFileSync(path.join(homeDir, '.claude.json'), 'utf8'));
      assert.equal(claudeJson.mcpServers[GROUP_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/group');
      assert.equal(claudeJson.mcpServers[TASKS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/tasks');
      assert.equal(claudeJson.mcpServers[AGENTS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3001/mcp/agents');

      // Second run remains idempotent and still does not create ~/.codex or ~/.gemini.
      const second = registerWorkbenchMcpsForLocalClients({
        homeDir,
        env: { PATH: fakeBinDir },
        platform: 'linux',
        serverPort: 3001,
        dispatchToken: 'linux-claude-only',
      });
      assert.deepEqual(second.filter((o) => o.client === 'claude').map((o) => o.status), [
        'unchanged',
        'unchanged',
        'unchanged',
      ]);
      assert.equal(fs.existsSync(path.join(homeDir, '.codex')), false);
      assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false);
    });
  });

  it('detects all three CLIs via PATH and supports explicit custom config path overrides', () => {
    withTempHome((homeDir) => {
      const fakeBinDir = path.join(homeDir, 'bin');
      fs.mkdirSync(fakeBinDir, { recursive: true });
      for (const bin of ['agy', 'codex', 'claude']) {
        fs.writeFileSync(path.join(fakeBinDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }

      const first = registerWorkbenchMcpsForLocalClients({
        homeDir,
        env: { PATH: fakeBinDir },
        platform: 'linux',
        serverPort: 3001,
        dispatchToken: 'all-path-token',
      });
      assert.equal(first.length, 9);
      assert.ok(first.every((o) => o.status === 'updated'));

      const second = registerWorkbenchMcpsForLocalClients({
        homeDir,
        env: { PATH: fakeBinDir },
        platform: 'linux',
        serverPort: 3001,
        dispatchToken: 'all-path-token',
      });
      assert.equal(second.length, 9);
      assert.ok(second.every((o) => o.status === 'unchanged'));
    });

    withTempHome((homeDir) => {
      const customCodexPath = path.join(homeDir, 'custom', 'codex.toml');
      const outcomes = registerWorkbenchMcpsForLocalClients({
        homeDir,
        env: {},
        platform: 'linux',
        codexConfigPath: customCodexPath,
        serverPort: 3001,
        dispatchToken: 'override-token',
      });
      assert.deepEqual(outcomes.filter((o) => o.client === 'agy').map((o) => o.status), [
        'skipped',
        'skipped',
        'skipped',
      ]);
      assert.deepEqual(outcomes.filter((o) => o.client === 'codex').map((o) => o.status), [
        'updated',
        'updated',
        'updated',
      ]);
      assert.deepEqual(outcomes.filter((o) => o.client === 'claude').map((o) => o.status), [
        'skipped',
        'skipped',
        'skipped',
      ]);
      assert.equal(fs.existsSync(customCodexPath), true);
      assert.equal(fs.existsSync(path.join(homeDir, '.gemini')), false);
      assert.equal(fs.existsSync(path.join(homeDir, '.claude.json')), false);
    });
  });

  it(
    'creates 0700 config dirs and 0600 MCP config files under POSIX umask 0002 without altering existing HOME mode',
    { skip: process.platform === 'win32' },
    () => {
      withTempHome((homeDir) => {
        // Pre-existing HOME with typical 0755 permissions must never be chmodded by MCP registration.
        fs.chmodSync(homeDir, 0o755);
        const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-mcp-bin-'));
        const prevUmask = process.umask(0o002);
        try {
          for (const bin of ['agy', 'codex', 'claude', 'gemini']) {
            fs.writeFileSync(path.join(fakeBinDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
          }

          const outcomes = registerWorkbenchMcpsForLocalClients({
            homeDir,
            env: { PATH: fakeBinDir },
            platform: process.platform,
            serverPort: 3001,
            dispatchToken: 'umask-0002-secret-token',
          });
          assert.equal(outcomes.length, 12);
          assert.ok(outcomes.every((o) => o.status === 'updated'));

          // Existing HOME directory mode remains untouched.
          assert.equal(fs.statSync(homeDir).mode & 0o777, 0o755);

          // Newly created config directories must be owner-only (0700), never 0775 under umask 0002.
          const codexDir = path.join(homeDir, '.codex');
          const geminiDir = path.join(homeDir, '.gemini');
          const geminiConfigDir = path.join(geminiDir, 'config');
          assert.equal(fs.statSync(codexDir).mode & 0o777, 0o700);
          assert.equal(fs.statSync(geminiDir).mode & 0o777, 0o700);
          assert.equal(fs.statSync(geminiConfigDir).mode & 0o777, 0o700);

          // All written MCP config files containing dispatch tokens must be 0600 (no group/other bits).
          const configFiles = [
            path.join(codexDir, 'config.toml'),
            path.join(homeDir, '.claude.json'),
            path.join(geminiConfigDir, 'mcp_config.json'),
            path.join(geminiDir, 'settings.json'),
          ];
          for (const cfgPath of configFiles) {
            const mode = fs.statSync(cfgPath).mode & 0o777;
            assert.equal(mode, 0o600, `expected 0600 for ${cfgPath}, got 0${mode.toString(8)}`);
            assert.equal(mode & 0o022, 0, `${cfgPath} must not have group/other write bits`);
          }

          // Re-writing over a pre-existing group-writable file (0664) must tighten it back to 0600.
          const codexConfigPath = path.join(codexDir, 'config.toml');
          fs.chmodSync(codexConfigPath, 0o664);
          const refreshed = registerWorkbenchMcpsForLocalClients({
            homeDir,
            env: { PATH: fakeBinDir },
            platform: process.platform,
            serverPort: 3002,
            dispatchToken: 'umask-0002-rotated-token',
          });
          assert.ok(refreshed.every((o) => o.status === 'updated'));
          assert.equal(fs.statSync(codexConfigPath).mode & 0o777, 0o600);
          assert.equal(fs.statSync(homeDir).mode & 0o777, 0o755);
        } finally {
          process.umask(prevUmask);
          fs.rmSync(fakeBinDir, { recursive: true, force: true });
        }
      });
    },
  );
});
