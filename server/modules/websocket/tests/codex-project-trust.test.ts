import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import TOML from '@iarna/toml';
import Database from 'better-sqlite3';

import { createAgentsService } from '@/modules/agents/index.js';
import {
  APP_CONFIG_TABLE_SCHEMA_SQL,
  createWorkbenchAgentsRepository,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  dispatchManagedPtySession,
  ensureCodexProjectTrusted,
  formatBracketedPaste,
  formatCodexProjectTableHeader,
  normalizeCodexProjectKey,
  resolveCodexConfigPath,
  spawnManagedPtyEntry,
} from '@/modules/websocket/index.js';
import { schedulePromptInjectionWhenReady } from '@/modules/websocket/services/pty-dispatch.service.js';
import type { PtySessionEntry } from '@/modules/websocket/services/pty-pool.service.js';

function createFakePty(pid = 58001) {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    pid,
    cols: 120,
    rows: 36,
    inputs: [] as string[],
    killed: false,
    onData(listener: (data: string) => void) {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    emitData(data: string) {
      dataListener?.(data);
    },
    emitExit(exitCode = 0) {
      exitListener?.({ exitCode });
    },
    write(data: string) {
      this.inputs.push(data);
    },
    resize() {
      // No-op in fake PTY.
    },
    kill() {
      this.killed = true;
    },
  };
}

describe('codex-project-trust — cross-platform Codex config.toml pre-trust & wiring', () => {
  it('resolves $CODEX_HOME/config.toml and ~/.codex/config.toml and formats Windows/POSIX project keys accurately', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-trust-paths-'));
    try {
      assert.equal(
        resolveCodexConfigPath({ codexHome: path.join(tmpRoot, 'custom-codex') }),
        path.join(path.resolve(tmpRoot, 'custom-codex'), 'config.toml'),
      );
      assert.equal(
        resolveCodexConfigPath({ env: { CODEX_HOME: path.join(tmpRoot, 'env-codex') } }),
        path.join(path.resolve(tmpRoot, 'env-codex'), 'config.toml'),
      );
      assert.equal(
        resolveCodexConfigPath({ homeDir: tmpRoot, env: {} }),
        path.join(path.resolve(tmpRoot), '.codex', 'config.toml'),
      );
      assert.equal(
        resolveCodexConfigPath({ env: { USERPROFILE: tmpRoot } }),
        path.join(path.resolve(tmpRoot), '.codex', 'config.toml'),
      );

      // Windows normalization: lowercase drive letter + backslashes + single-quoted literal string
      const winKey = normalizeCodexProjectKey('D:\\workbench\\agents\\agent-e70247\\', 'win32');
      assert.equal(winKey, 'd:\\workbench\\agents\\agent-e70247');
      assert.equal(
        formatCodexProjectTableHeader(winKey, 'win32'),
        "[projects.'d:\\workbench\\agents\\agent-e70247']",
      );
      assert.equal(
        normalizeCodexProjectKey('D:/workbench/agents/agent-e70247', 'win32'),
        'd:\\workbench\\agents\\agent-e70247',
      );

      // Windows path containing a single quote safely falls back to TOML double-quoted basic string
      const winQuotedKey = normalizeCodexProjectKey("D:\\users\\o'connor\\agents\\demo", 'win32');
      const winQuotedHeader = formatCodexProjectTableHeader(winQuotedKey, 'win32');
      assert.equal(winQuotedHeader, '[projects."d:\\\\users\\\\o\'connor\\\\agents\\\\demo"]');
      const parsedQuoted = TOML.parse(`${winQuotedHeader}\ntrust_level = "trusted"\n`) as {
        projects: Record<string, { trust_level: string }>;
      };
      assert.equal(parsedQuoted.projects[winQuotedKey]?.trust_level, 'trusted');

      // POSIX normalization: double-quoted TOML basic string
      const posixKey = normalizeCodexProjectKey('/Users/alice/workbench/agents/agent-1/', 'darwin');
      assert.equal(posixKey, '/Users/alice/workbench/agents/agent-1');
      assert.equal(
        formatCodexProjectTableHeader(posixKey, 'darwin'),
        '[projects."/Users/alice/workbench/agents/agent-1"]',
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('creates missing config.toml with 0600 mode, preserves comments/MCP/model_providers/multiline strings, and deduplicates case & quote variants', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-trust-io-'));
    try {
      // 1. Missing file: creates parent directory + writes POSIX format with 0600 permissions
      const freshCodexHome = path.join(tmpRoot, 'fresh-codex');
      const posixCwd = '/Users/alice/workbench/agents/rayquaza';
      assert.equal(
        ensureCodexProjectTrusted(posixCwd, { codexHome: freshCodexHome, platform: 'darwin' }),
        true,
      );
      const freshConfigPath = path.join(freshCodexHome, 'config.toml');
      const freshContent = fs.readFileSync(freshConfigPath, 'utf8');
      assert.equal(freshContent, `[projects."${posixCwd}"]\ntrust_level = "trusted"\n`);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(freshConfigPath).mode & 0o777, 0o600);
      }

      // 2. Complex Windows config.toml with comments, MCP, model_providers, NUX, multiline string, CRLF
      const winConfigPath = path.join(tmpRoot, 'win-config.toml');
      const originalWinToml = [
        '# Top-level user comment MUST survive untouched',
        'model = "gpt-5.4"',
        'model_reasoning_effort = "high"',
        '',
        '[model_providers.custom_gw]',
        'name = "Custom Gateway"',
        'base_url = "https://gw.example.com/v1"',
        'notes = """',
        '[projects."d:\\\\workbench\\\\agents\\\\agent-e70247"]',
        'trust_level = "untrusted"',
        '"""',
        '',
        '[mcp_servers.friday-group]',
        'command = "node"',
        'args = ["bridge.mjs"]',
        '',
        '[tui.model_availability_nux]',
        '"gpt-5.4" = 1',
        '',
        "[projects.'c:\\users\\admin\\existing']",
        'trust_level = "trusted"',
        '',
      ].join('\r\n');
      fs.writeFileSync(winConfigPath, originalWinToml, 'utf8');

      const winCwd = 'D:\\workbench\\agents\\agent-e70247';
      assert.equal(
        ensureCodexProjectTrusted(winCwd, { configPath: winConfigPath, platform: 'win32' }),
        true,
      );
      const afterAppend = fs.readFileSync(winConfigPath, 'utf8');
      assert.ok(afterAppend.includes('# Top-level user comment MUST survive untouched\r\n'));
      assert.ok(afterAppend.includes('[model_providers.custom_gw]\r\n'));
      assert.ok(afterAppend.includes('[mcp_servers.friday-group]\r\n'));
      assert.ok(afterAppend.includes('[tui.model_availability_nux]\r\n'));
      assert.ok(
        afterAppend.endsWith("[projects.'d:\\workbench\\agents\\agent-e70247']\r\ntrust_level = \"trusted\"\r\n"),
      );

      const parsedAfter = TOML.parse(afterAppend) as {
        model: string;
        model_providers: Record<string, { notes: string }>;
        mcp_servers: Record<string, { command: string }>;
        projects: Record<string, { trust_level: string }>;
      };
      assert.equal(parsedAfter.model, 'gpt-5.4');
      assert.equal(parsedAfter.mcp_servers['friday-group']?.command, 'node');
      assert.ok(parsedAfter.model_providers.custom_gw?.notes.includes('trust_level = "untrusted"'));
      assert.equal(parsedAfter.projects['c:\\users\\admin\\existing']?.trust_level, 'trusted');
      assert.equal(parsedAfter.projects['d:\\workbench\\agents\\agent-e70247']?.trust_level, 'trusted');

      // 3. Idempotent re-calls (different drive letter casing & slashes) must NOT rewrite file
      const past = new Date('2022-01-01T00:00:00Z');
      fs.utimesSync(winConfigPath, past, past);
      assert.equal(
        ensureCodexProjectTrusted('d:\\workbench\\agents\\agent-e70247', { configPath: winConfigPath, platform: 'win32' }),
        true,
      );
      assert.equal(
        ensureCodexProjectTrusted('D:/workbench/agents/agent-e70247/', { configPath: winConfigPath, platform: 'win32' }),
        true,
      );
      assert.equal(fs.statSync(winConfigPath).mtimeMs, past.getTime());

      // 4. Dedup against existing double-quoted uppercase-drive Windows entry
      const doubleQuotedPath = path.join(tmpRoot, 'double-quoted.toml');
      fs.writeFileSync(
        doubleQuotedPath,
        '[projects."D:\\\\workbench\\\\agents\\\\quoted"]\ntrust_level = "trusted"\n',
        'utf8',
      );
      fs.utimesSync(doubleQuotedPath, past, past);
      assert.equal(
        ensureCodexProjectTrusted('d:\\workbench\\agents\\quoted', { configPath: doubleQuotedPath, platform: 'win32' }),
        true,
      );
      assert.equal(fs.statSync(doubleQuotedPath).mtimeMs, past.getTime());

      // 5. Existing untrusted section with extra keys is updated in-place without duplicating header
      const untrustedPath = path.join(tmpRoot, 'untrusted.toml');
      fs.writeFileSync(
        untrustedPath,
        [
          '# keep comment',
          "[projects.'D:\\workbench\\agents\\upgrade-me']",
          'model = "gpt-5.4"',
          'trust_level = "untrusted"',
          '',
          '[features]',
          'shell_snapshot = true',
          '',
        ].join('\n'),
        'utf8',
      );
      assert.equal(
        ensureCodexProjectTrusted('d:\\workbench\\agents\\upgrade-me', { configPath: untrustedPath, platform: 'win32' }),
        true,
      );
      const updatedUntrusted = fs.readFileSync(untrustedPath, 'utf8');
      assert.equal((updatedUntrusted.match(/\[projects\./g) ?? []).length, 1);
      assert.ok(updatedUntrusted.includes('# keep comment'));
      const parsedUpdated = TOML.parse(updatedUntrusted) as {
        projects: Record<string, { model?: string; trust_level?: string }>;
        features: { shell_snapshot: boolean };
      };
      assert.deepEqual(parsedUpdated.projects['D:\\workbench\\agents\\upgrade-me'], {
        model: 'gpt-5.4',
        trust_level: 'trusted',
      });
      assert.equal(parsedUpdated.features.shell_snapshot, true);

      // 6. Corrupt TOML and invalid inputs fail safely (return false, never clobber file)
      const corruptPath = path.join(tmpRoot, 'corrupt.toml');
      const corruptRaw = '[[[broken toml ==\n';
      fs.writeFileSync(corruptPath, corruptRaw, 'utf8');
      assert.equal(
        ensureCodexProjectTrusted(posixCwd, { configPath: corruptPath, platform: 'darwin' }),
        false,
      );
      assert.equal(fs.readFileSync(corruptPath, 'utf8'), corruptRaw);
      assert.equal(ensureCodexProjectTrusted('', { configPath: freshConfigPath }), false);
      assert.equal(ensureCodexProjectTrusted('/tmp/bad\npath', { configPath: freshConfigPath }), false);
      assert.equal(ensureCodexProjectTrusted(posixCwd, { configPath: tmpRoot }), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wires Codex pre-trust across agents.service lifecycle (create, update, switch, startup) and PTY launch paths', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-trust-wiring-'));
    const db = new Database(':memory:');
    const spawnedPtys: Array<ReturnType<typeof createFakePty>> = [];
    try {
      db.exec(APP_CONFIG_TABLE_SCHEMA_SQL);
      db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
      db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
      const agentsRepository = createWorkbenchAgentsRepository(() => db);

      const trustedCodexDirs: string[] = [];
      const service = createAgentsService({
        nodeId: 'node-self',
        nodeName: 'Trust Wiring Test',
        workbenchRoot: tmpRoot,
        agentsRepository,
        isProviderInstalled: () => true,
        ensureClaudeProjectTrusted: () => true,
        ensureCodexProjectTrusted: (cwd) => {
          trustedCodexDirs.push(cwd);
          return true;
        },
        stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
        switchFlushDelayMs: 0,
      });

      // 1. createAgent(codex) calls pre-trust; createAgent(agy) does not
      const agyAgent = await service.createAgent({
        id: 'agy-no-codex-trust',
        name: 'AGY 成员',
        provider: 'agy',
        skipSessionBootstrap: true,
      });
      assert.equal(trustedCodexDirs.length, 0);

      const codexAgent = await service.createAgent({
        id: 'codex-rayquaza',
        name: '裂空座',
        provider: 'codex',
        skipSessionBootstrap: true,
      });
      assert.deepEqual(trustedCodexDirs, [codexAgent.workspaceDir]);

      // 2. updateAgent switching provider from agy -> codex calls pre-trust
      await service.updateAgent(agyAgent.id, { provider: 'codex' });
      assert.deepEqual(trustedCodexDirs, [codexAgent.workspaceDir, agyAgent.workspaceDir]);

      // 3. switchAgentProvider from claude -> codex calls pre-trust
      const claudeAgent = await service.createAgent({
        id: 'claude-to-codex',
        name: '切引擎测试',
        provider: 'claude',
        skipSessionBootstrap: true,
      });
      await service.switchAgentProvider(claudeAgent.id, {
        targetProvider: 'codex',
        generateHandoff: false,
      });
      assert.ok(trustedCodexDirs.includes(claudeAgent.workspaceDir));

      // 4. ensureStartupCoordinator pre-trusts existing active local codex agents on upgrade/startup
      trustedCodexDirs.length = 0;
      await service.ensureStartupCoordinator();
      assert.ok(trustedCodexDirs.includes(codexAgent.workspaceDir));
      assert.ok(trustedCodexDirs.includes(agyAgent.workspaceDir));
      assert.ok(trustedCodexDirs.includes(claudeAgent.workspaceDir));

      // 5. PTY dispatch & direct spawnManagedPtyEntry both pre-trust Codex cwd before spawn
      const isolatedCodexHome = path.join(tmpRoot, 'isolated-codex-home');
      const ptyCwd = path.join(tmpRoot, 'agents', 'codex-rayquaza');
      const proc1 = createFakePty(58101);
      spawnedPtys.push(proc1);
      dispatchManagedPtySession(
        {
          taskId: 'trust-dispatch-task',
          agentId: 'codex-rayquaza',
          provider: 'codex',
          prompt: 'hello',
          cwd: ptyCwd,
          timing: { platform: 'linux', submitDelayMs: 0, readySettleMs: 0, maxWaitMs: 1000, busyGraceMs: 0 },
        },
        {
          resolveProviderSessionId: (sid) => sid,
          getAgentById: (id) => agentsRepository.getAgent(id),
          getLocalNodeId: () => 'node-self',
          codexHome: isolatedCodexHome,
          resolveCodexCommandLine: () => ['codex'],
          spawnPty: () => proc1 as never,
        },
      );
      const writtenToml = TOML.parse(
        fs.readFileSync(path.join(isolatedCodexHome, 'config.toml'), 'utf8'),
      ) as { projects: Record<string, { trust_level: string }> };
      assert.equal(writtenToml.projects[normalizeCodexProjectKey(ptyCwd)]?.trust_level, 'trusted');

      // Throwing pre-trust hook must NEVER abort spawnManagedPtyEntry
      const proc2 = createFakePty(58102);
      spawnedPtys.push(proc2);
      let spyCalls = 0;
      spawnManagedPtyEntry({
        ptyKey: 'codex-trust-throw-safe',
        message: { type: 'init', provider: 'codex', projectPath: ptyCwd },
        resolvedProjectPath: ptyCwd,
        displayProjectPath: ptyCwd,
        provider: 'codex',
        sessionId: null,
        resumeSessionId: '',
        colorScheme: null,
        isLoginCommand: false,
        ws: null,
        dependencies: {
          resolveProviderSessionId: (sid) => sid,
          resolveCodexCommandLine: () => ['codex'],
          ensureCodexProjectTrusted: () => {
            spyCalls += 1;
            throw new Error('simulated disk error');
          },
          spawnPty: () => proc2 as never,
        },
      });
      assert.equal(spyCalls, 1);
    } finally {
      for (const proc of spawnedPtys) proc.emitExit();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('recognizes Codex 0.177.x context-left percentage footers on Windows while failing closed on directory trust prompts', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const win = { platform: 'win32', busyGraceMs: 0 } as const;

    const makeSession = () => {
      const pty = createFakePty();
      const session = {
        provider: 'codex',
        pty,
        buffer: [],
        onDataHooks: new Set(),
        lastInjectionCompletedAt: null,
      } as unknown as PtySessionEntry;
      const emit = (chunk: string) => {
        session.buffer.push(chunk);
        session.onDataHooks.forEach((hook) => hook(chunk));
      };
      return { session, emit, inputs: pty.inputs };
    };

    // Ready footers with Codex 0.177.x–0.179+ percentage badge, ultra/persistent efforts, and fast speed tier
    for (const badge of [
      'gpt-5.4 high · 100% left · D:\\workbench\\agents\\agent-e70247',
      'gpt-5.4 xhigh · 98% context left · ~\\agents\\demo',
      'gpt-5.4 max · 100% left',
      'deepseek-chat · 100% left · D:\\workbench\\agents\\demo',
      'GPT-6.3-Astra ultra fast · D:\\workbench\\agents\\agent-e70247 · 审阅并处理单聊消息 · Main [default]',
      'GPT-6.3-Astra persistent · D:\\workbench\\agents\\agent-e70247',
      'GPT-6.3-Astra fast · D:\\workbench\\agents\\agent-e70247',
      'GPT-6.3-Astra ultra fast',
      'GPT-6.3-Astra persistent · 95% left',
    ]) {
      const { session, emit, inputs } = makeSession();
      schedulePromptInjectionWhenReady(session, 'ping', win);
      emit('› Ask Codex to do anything ? for shortcuts');
      emit(badge);
      t.mock.timers.tick(1000);
      t.mock.timers.tick(600);
      assert.deepEqual(inputs, [formatBracketedPaste('ping'), '\r'], `failed to match footer: ${badge}`);
    }

    // Interactive directory trust modal MUST still fail closed (never inject prompt into trust dialog)
    {
      const { session, emit, inputs } = makeSession();
      let aborted = 0;
      schedulePromptInjectionWhenReady(session, 'ping', win, { onAborted: () => { aborted += 1; } });
      emit('Do you trust the contents of this directory?\r\n› 1. Yes, continue\r\n  2. No, quit');
      t.mock.timers.tick(31_000);
      assert.equal(aborted, 1);
      assert.deepEqual(inputs, []);
    }
  });
});
