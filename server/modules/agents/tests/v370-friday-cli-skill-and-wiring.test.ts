import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { LOCAL_SKILLS } from '@/modules/agents/services/local-skills.content.js';
import { syncAgentLocalSkills } from '@/modules/agents/services/local-skills.service.js';
import { FRIDAY_ACTOR_TOKEN_ENV } from '@/modules/auth/index.js';
import { DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT } from '@/modules/database/index.js';
import {
  buildDmWakeupPrompt,
  buildMainGroupUserMentionPrompt,
  buildOwnerWakeupPrompt,
  buildProjectGroupWakeupPrompt,
  buildProjectOffboardingPrompt,
  buildProjectOnboardingPrompt,
} from '@/modules/group-chat/index.js';
import { ClaudeProviderAdapter } from '@/modules/providers/index.js';
import {
  buildFridayAgentsTemplate,
  buildTaskAgentsTemplate,
} from '@/modules/tasks/index.js';
import {
  buildManagedAgentCliEnv,
  buildPosixFridayCliWrapperScript,
  buildWindowsFridayCliWrapperScript,
  ensureFridayCliWrapperBin,
  FRIDAY_AGENT_ID_ENV,
  FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV,
  FRIDAY_PEER_ID_ENV,
  FRIDAY_SERVER_URL_ENV,
  FRIDAY_SESSION_ID_ENV,
  isLegacyMcpRegistrationEnabled,
  prependPathEnv,
  resolveFridayCliEntrypoint,
  resolveFridayServerUrl,
  stripAmbientFridayActorEnv,
} from '@/shared/friday-cli-bin.js';
import type { GroupMessageRecord } from '@/shared/types.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('v3.7.0 Phase 1 Track 3 — friday-cli wrapper bin, Skill, templates & Claude --mcp-config gating', () => {
  it('resolves dist vs dev tsx CLI entrypoints and server URL deterministically', () => {
    const distRes = resolveFridayCliEntrypoint({
      repoRoot: '/opt/friday',
      platform: 'linux',
      existsSync: (p) => p === '/opt/friday/dist-server/server/modules/cli/cli.js',
    });
    assert.equal(distRes.mode, 'dist');
    assert.equal(distRes.entryPath, '/opt/friday/dist-server/server/modules/cli/cli.js');

    const devWithLocalTsx = resolveFridayCliEntrypoint({
      repoRoot: '/dev/friday',
      platform: 'darwin',
      existsSync: (p) =>
        p === '/dev/friday/server/modules/cli/cli.ts'
        || p === '/dev/friday/node_modules/tsx/dist/cli.mjs',
    });
    assert.equal(devWithLocalTsx.mode, 'tsx');
    assert.equal(devWithLocalTsx.entryPath, '/dev/friday/server/modules/cli/cli.ts');
    assert.equal(devWithLocalTsx.tsxCliPath, '/dev/friday/node_modules/tsx/dist/cli.mjs');

    const devGlobalTsx = resolveFridayCliEntrypoint({
      repoRoot: '/dev/friday',
      platform: 'linux',
      existsSync: (p) => p === '/dev/friday/server/modules/cli/cli.ts',
    });
    assert.equal(devGlobalTsx.mode, 'tsx');
    assert.equal(devGlobalTsx.tsxCliPath, undefined);
    const globalSh = buildPosixFridayCliWrapperScript('/usr/bin/node', devGlobalTsx);
    assert.ok(globalSh.includes("exec tsx --tsconfig '/dev/friday/server/tsconfig.json' '/dev/friday/server/modules/cli/cli.ts' \"$@\""));

    assert.equal(resolveFridayServerUrl({ serverPort: 4321, env: {} }), 'http://127.0.0.1:4321');
    assert.equal(
      resolveFridayServerUrl({ env: { FRIDAY_SERVER_URL: 'http://127.0.0.1:3888/extra' } }),
      'http://127.0.0.1:3888',
    );
    assert.equal(resolveFridayServerUrl({ env: { FRIDAY_SERVER_PORT: '3999' } }), 'http://127.0.0.1:3999');
    assert.equal(resolveFridayServerUrl({ env: { SERVER_PORT: '3777' } }), 'http://127.0.0.1:3777');
    assert.equal(resolveFridayServerUrl({ env: {} }), 'http://127.0.0.1:3001');

    assert.equal(isLegacyMcpRegistrationEnabled({}), false);
    assert.equal(isLegacyMcpRegistrationEnabled({ [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: '0' }), false);
    assert.equal(isLegacyMcpRegistrationEnabled({ [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: '1' }), true);
  });

  it('generates executable POSIX wrapper (0700), idempotent updates, symlink rejection, and executes with stdin/argv/exitCode passthrough', { skip: process.platform === 'win32' }, () => {
    const tmpRoot = createTempDir('friday-cli-bin-posix-');
    try {
      const dataDir = path.join(tmpRoot, 'data dir');
      const fakeRepo = path.join(tmpRoot, "repo's dir");
      const stubEntry = path.join(fakeRepo, 'dist-server', 'server', 'modules', 'cli', 'cli.js');
      fs.mkdirSync(path.dirname(stubEntry), { recursive: true });
      fs.writeFileSync(
        stubEntry,
        [
          'let stdin = "";',
          'process.stdin.setEncoding("utf8");',
          'process.stdin.on("data", (c) => { stdin += c; });',
          'process.stdin.on("end", () => {',
          '  const args = process.argv.slice(2);',
          '  if (args.includes("--fail")) { process.stderr.write(JSON.stringify({ ok: false, code: "BOOM" })); process.exit(7); }',
          '  process.stdout.write(JSON.stringify({ ok: true, args, stdin }));',
          '});',
        ].join('\n'),
        'utf8',
      );

      const first = ensureFridayCliWrapperBin({
        dataDir,
        platform: 'darwin',
        repoRoot: fakeRepo,
        execPath: process.execPath,
      });
      assert.equal(first.executablePath, path.join(dataDir, 'bin', 'friday'));
      assert.equal(fs.statSync(first.binDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(first.posixPath).mode & 0o777, 0o700);

      // Idempotent mtime preservation when content is unchanged.
      fs.utimesSync(first.posixPath, 100, 100);
      ensureFridayCliWrapperBin({
        dataDir,
        platform: 'darwin',
        repoRoot: fakeRepo,
        execPath: process.execPath,
      });
      assert.equal(fs.statSync(first.posixPath).mtimeMs, 100_000);

      // Real execution via wrapper preserves args (including quotes/spaces) and stdin.
      const stdout = execFileSync(first.posixPath, ['chat', 'send', '--channel', 'project:alpha', '--stdin'], {
        input: 'line1 `code` "quoted"\nline2',
        encoding: 'utf8',
      });
      const parsed = JSON.parse(stdout) as { ok: boolean; args: string[]; stdin: string };
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.args, ['chat', 'send', '--channel', 'project:alpha', '--stdin']);
      assert.equal(parsed.stdin, 'line1 `code` "quoted"\nline2');

      // Non-zero exit code propagates cleanly.
      let caughtStatus: number | undefined;
      try {
        execFileSync(first.posixPath, ['--fail'], { input: '', encoding: 'utf8', stdio: 'pipe' });
      } catch (err) {
        caughtStatus = (err as { status?: number }).status;
      }
      assert.equal(caughtStatus, 7);

      // Symlink target MUST be refused.
      const symlinkDataDir = path.join(tmpRoot, 'symlink-data');
      const outside = path.join(tmpRoot, 'outside-target');
      fs.mkdirSync(path.join(symlinkDataDir, 'bin'), { recursive: true });
      fs.writeFileSync(outside, 'keep', 'utf8');
      fs.symlinkSync(outside, path.join(symlinkDataDir, 'bin', 'friday'));
      assert.throws(() => {
        ensureFridayCliWrapperBin({ dataDir: symlinkDataDir, platform: 'darwin', repoRoot: fakeRepo });
      }, /unsafe/i);
      assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('generates Windows friday.cmd with DisableDelayedExpansion, CRLF, percent escaping, and deduplicates Path case-insensitively', () => {
    const tmpRoot = createTempDir('friday-cli-bin-win-');
    try {
      const dataDir = path.join(tmpRoot, 'win-data');
      const res = ensureFridayCliWrapperBin({
        dataDir,
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        repoRoot: 'D:\\workbench\\100%friday',
        existsSync: (p) => p.endsWith('dist-server\\server\\modules\\cli\\cli.js'),
      });
      assert.equal(res.executablePath, res.cmdPath);
      const cmdContent = fs.readFileSync(res.cmdPath, 'utf8');
      assert.ok(cmdContent.includes('@echo off\r\n'));
      assert.ok(cmdContent.includes('setlocal DisableDelayedExpansion\r\n'));
      assert.ok(cmdContent.includes('"C:\\Program Files\\nodejs\\node.exe" "D:\\workbench\\100%%friday\\dist-server\\server\\modules\\cli\\cli.js" %*\r\n'));
      assert.ok(cmdContent.includes('exit /b %ERRORLEVEL%\r\n'));

      const devCmd = buildWindowsFridayCliWrapperScript('C:\\node.exe', {
        mode: 'tsx',
        repoRoot: 'D:\\friday',
        entryPath: 'D:\\friday\\server\\modules\\cli\\cli.ts',
        tsconfigPath: 'D:\\friday\\server\\tsconfig.json',
        tsxCliPath: 'D:\\friday\\node_modules\\tsx\\dist\\cli.mjs',
      });
      assert.ok(devCmd.includes('setlocal DisableDelayedExpansion\r\n'));
      assert.ok(devCmd.includes('"D:\\friday\\node_modules\\tsx\\dist\\cli.mjs" --tsconfig "D:\\friday\\server\\tsconfig.json" "D:\\friday\\server\\modules\\cli\\cli.ts" %*'));

      const winEnv = prependPathEnv(
        { Path: 'C:\\Windows\\System32;D:\\DATA\\BIN\\;C:\\Tools' },
        'd:\\data\\bin',
        'win32',
      );
      assert.equal(winEnv.Path, 'd:\\data\\bin;C:\\Windows\\System32;C:\\Tools');

      const posixEnv = prependPathEnv(
        { PATH: '/usr/bin:/tmp/f/bin/:/bin' },
        '/tmp/f/bin',
        'darwin',
      );
      assert.equal(posixEnv.PATH, '/tmp/f/bin:/usr/bin:/bin');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('defaults Claude adapter to zero --mcp-config and zero disk config file, restoring legacy --mcp-config only when FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1', () => {
    const tmpRoot = createTempDir('friday-claude-mcp-gate-');
    try {
      const adapter = new ClaudeProviderAdapter();
      const baseCtx = {
        agentId: 'eng-3',
        isCoordinator: false,
        actorToken: 'fmat1.test.sig',
        dispatchToken: 'dispatch-secret',
        serverPort: 3222,
        cwd: tmpRoot,
        workspaceDir: tmpRoot,
        dataDir: tmpRoot,
        platform: process.platform,
      };

      const defaultPlan = adapter.prepareMcpInjection({ ...baseCtx, env: {} });
      assert.equal(defaultPlan.env[FRIDAY_ACTOR_TOKEN_ENV], 'fmat1.test.sig');
      assert.deepEqual(defaultPlan.extraArgs, []);
      assert.equal(defaultPlan.privateConfigFiles, undefined);

      const defaultSpec = adapter.buildLaunchSpec({ ...baseCtx, env: {} });
      assert.equal(defaultSpec.args.includes('--mcp-config'), false);
      assert.equal(fs.existsSync(path.join(tmpRoot, 'mcp-configs', 'claude-eng-3.json')), false);

      const legacyPlan = adapter.prepareMcpInjection({
        ...baseCtx,
        env: { [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: '1' },
      });
      assert.equal(legacyPlan.extraArgs[0], '--mcp-config');
      assert.ok(legacyPlan.privateConfigFiles?.[0]);
      assert.equal(fs.existsSync(legacyPlan.privateConfigFiles![0]!), true);

      const legacySpec = adapter.buildLaunchSpec({
        ...baseCtx,
        env: { [FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV]: '1' },
      });
      assert.equal(legacySpec.args.includes('--mcp-config'), true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('wires buildManagedAgentCliEnv & stripAmbientFridayActorEnv cleanly', () => {
    const tmpRoot = createTempDir('friday-managed-env-');
    try {
      const dirtyEnv: Record<string, string | undefined> = {
        PATH: '/usr/bin:/bin',
        [FRIDAY_SERVER_URL_ENV]: 'http://127.0.0.1:9999',
        [FRIDAY_SESSION_ID_ENV]: 'stale-sess',
        [FRIDAY_AGENT_ID_ENV]: 'stale-agent',
        [FRIDAY_PEER_ID_ENV]: 'stale-peer',
      };
      stripAmbientFridayActorEnv(dirtyEnv);
      assert.equal(dirtyEnv[FRIDAY_SERVER_URL_ENV], undefined);
      assert.equal(dirtyEnv[FRIDAY_SESSION_ID_ENV], undefined);
      assert.equal(dirtyEnv[FRIDAY_AGENT_ID_ENV], undefined);
      assert.equal(dirtyEnv[FRIDAY_PEER_ID_ENV], undefined);

      const built = buildManagedAgentCliEnv({
        baseEnv: { PATH: '/usr/bin:/bin' },
        serverPort: 3456,
        sessionId: 'sess-live-1',
        agentId: 'eng-3',
        peerId: 'node-mac-1',
        dataDir: tmpRoot,
        platform: process.platform,
      });
      assert.ok(fs.existsSync(built.executablePath));
      const pathValue = built.env.PATH ?? built.env.Path ?? '';
      assert.ok(pathValue.startsWith(built.binDir));
      assert.equal(built.env[FRIDAY_SERVER_URL_ENV], 'http://127.0.0.1:3456');
      assert.equal(built.env[FRIDAY_SESSION_ID_ENV], 'sess-live-1');
      assert.equal(built.env[FRIDAY_AGENT_ID_ENV], 'eng-3');
      assert.equal(built.env[FRIDAY_PEER_ID_ENV], 'node-mac-1');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('bundles friday-cli skill and migrates AGENTS.md templates and wakeup prompts from MCP to friday CLI', () => {
    const tmpRoot = createTempDir('friday-skill-and-prompts-');
    try {
      const workspaceDir = path.join(tmpRoot, 'agents', 'eng-3');
      fs.mkdirSync(workspaceDir, { recursive: true });
      syncAgentLocalSkills(tmpRoot, { id: 'eng-3', workspaceDir }, 'claude');
      assert.deepEqual(
        fs.readdirSync(path.join(workspaceDir, '.claude', 'skills')).sort(),
        ['friday-cli', 'friday-dev', 'friday-pm', 'friday-qa'],
      );
      const cliSkill = LOCAL_SKILLS['friday-cli'];
      for (const token of [
        'friday chat send',
        'friday chat read',
        'friday chat channels',
        'friday chat members',
        'friday task list',
        'friday task get',
        'friday task create',
        'friday task update',
        'friday task attach',
        'friday task bind',
        'friday task unbind',
        'friday agent list',
        'friday agent get',
        'friday agent create',
        'friday agent update',
        '--stdin',
        '--content-file',
        '--description-stdin',
        '--delivery-mode',
      ]) {
        assert.ok(cliSkill.includes(token), `friday-cli skill missing token: ${token}`);
      }

      // AGENTS.md templates
      assert.ok(DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT.includes('friday task'));
      assert.ok(DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT.includes('friday chat send'));
      assert.equal(DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT.includes('friday-tasks` MCP'), false);
      assert.equal(DEFAULT_GLOBAL_AGENT_TEMPLATE_CONTENT.includes('friday-group` MCP'), false);

      const fridayAgentsMd = buildFridayAgentsTemplate({
        workbenchRoot: '/Users/dev/workbench',
        serverPort: 4123,
        platform: 'darwin',
      });
      assert.ok(fridayAgentsMd.includes('FRIDAY_SERVER_URL=http://127.0.0.1:4123'));
      assert.ok(fridayAgentsMd.includes('friday chat send'));
      assert.ok(fridayAgentsMd.includes('friday task list'));
      assert.ok(fridayAgentsMd.includes('friday agent'));
      assert.equal(fridayAgentsMd.includes('/mcp/group'), false);

      const taskAgentsMd = buildTaskAgentsTemplate({
        id: 'proj-1',
        title: '测试项目',
        workbenchRoot: '/Users/dev/workbench',
        platform: 'darwin',
      });
      assert.ok(taskAgentsMd.includes('friday chat send'));
      assert.ok(taskAgentsMd.includes('friday task'));
      assert.equal(taskAgentsMd.includes('friday-group` MCP'), false);

      // Wakeup prompts
      const sampleMsg: GroupMessageRecord = {
        msgUid: 'msg-1',
        sortKey: '00001:msg-1',
        channelId: 'project:alpha',
        senderType: 'user',
        senderName: '黄皮耗子',
        nodeId: 'node-mac',
        nodeName: 'MacBook',
        taskId: null,
        taskTitle: null,
        agentId: null,
        sessionId: null,
        provider: null,
        kind: 'chat',
        background: null,
        conclusion: null,
        content: 'hello',
        artifacts: [],
        attachments: [],
        mentions: [],
        needsUserAttention: false,
        createdAt: '2026-12-29T04:00:00.000Z',
      };

      const prompts = [
        buildOwnerWakeupPrompt([sampleMsg], { targetSessionId: 'sess-1' }),
        buildDmWakeupPrompt({
          channelId: 'dm:a__b',
          targetTaskId: 'eng-3',
          targetSessionId: 'sess-1',
          messages: [sampleMsg],
          hasEarlierHistory: true,
        }),
        buildProjectGroupWakeupPrompt({
          channelId: 'project:alpha',
          channelTitle: '测试群',
          targetTaskId: 'eng-3',
          targetSessionId: 'sess-1',
          messages: [sampleMsg],
          hasEarlierHistory: true,
        }),
        buildMainGroupUserMentionPrompt({
          targetTaskId: 'eng-3',
          targetSessionId: 'sess-1',
          messages: [sampleMsg],
        }),
        buildProjectOnboardingPrompt({
          projectId: 'alpha',
          projectTitle: '测试项目',
          projectChannelId: 'project:alpha',
          agentId: 'eng-3',
        }),
        buildProjectOffboardingPrompt({
          projectNodeId: 'node-mac',
          projectId: 'alpha',
          projectTitle: '测试项目',
          agentId: 'eng-3',
        }),
      ];

      for (const prompt of prompts) {
        assert.ok(prompt.includes('friday chat send'), `prompt must mention friday chat send: ${prompt.slice(0, 120)}`);
        assert.equal(prompt.includes('friday-group` MCP'), false);
        assert.equal(prompt.includes('ToolSearch'), false);
      }
      assert.ok(prompts[1]!.includes('friday chat read'));
      assert.ok(prompts[2]!.includes('friday chat read'));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
