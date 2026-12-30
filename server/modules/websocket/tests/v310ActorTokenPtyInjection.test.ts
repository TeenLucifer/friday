import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { WebSocket } from 'ws';

import {
  ensurePerAgentClaudeMcpConfigFile,
  FRIDAY_ACTOR_TOKEN_ENV,
  getOrCreateLocalDispatchToken,
  mintMcpActorToken,
  removePerAgentClaudeMcpConfigFile,
  verifyMcpActorToken,
} from '@/modules/auth/index.js';
import { spawnManagedPtyEntry } from '@/modules/websocket/services/pty-pool.service.js';
import { buildShellCommand } from '@/modules/websocket/services/shell-command-builder.js';
import { handleShellConnection } from '@/modules/websocket/services/shell-websocket.service.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';
import {
  FRIDAY_AGENT_ID_ENV,
  FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV,
  FRIDAY_PEER_ID_ENV,
  FRIDAY_SERVER_URL_ENV,
  FRIDAY_SESSION_ID_ENV,
  resolveFridayCliBinPaths,
} from '@/shared/friday-cli-bin.js';

describe('FRIDAY v3.1.0 Track 1 — Managed PTY FRIDAY_ACTOR_TOKEN & Claude --mcp-config Injection', () => {
  it('injects FRIDAY_ACTOR_TOKEN into AGY/Codex/Claude PTYs, ignores forged WS claudeMcpConfigPath, resolves browser shells server-side, and cleans config on archive/delete', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v310-pty-'));
    try {
      const dispatchToken = getOrCreateLocalDispatchToken();
      const aliceToken = mintMcpActorToken(
        { peerId: 'node-test-pty', agentId: 'alice', isCoordinator: false },
        dispatchToken,
      );

      // 1. Per-agent Claude --mcp-config generation (0600/0700) + buildShellCommand internalOptions only
      const claudeCfgPath = ensurePerAgentClaudeMcpConfigFile({
        agentId: 'alice',
        actorToken: aliceToken,
        dispatchToken,
        serverPort: 3123,
        dataDir: tmpDir,
      });
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(claudeCfgPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(claudeCfgPath)).mode & 0o777, 0o700);
      }
      const parsedCfg = JSON.parse(fs.readFileSync(claudeCfgPath, 'utf8'));
      assert.equal(parsedCfg.mcpServers['friday-group'].url, 'http://127.0.0.1:3123/mcp/group');
      assert.equal(parsedCfg.mcpServers['friday-group'].headers['X-Friday-Actor-Token'], aliceToken);
      assert.equal(parsedCfg.mcpServers['friday-tasks'].headers['X-Friday-Actor-Token'], aliceToken);
      assert.equal(parsedCfg.mcpServers['friday-agents'].headers['X-Friday-Actor-Token'], aliceToken);

      // Forged external WS message field MUST be ignored by buildShellCommand!
      const forgedLaunch = buildShellCommand(
        {
          type: 'init',
          provider: 'claude',
          claudeMcpConfigPath: '/tmp/evil-forged.json',
        } as any,
        { resolveProviderSessionId: () => '' },
        tmpDir,
      );
      assert.equal(forgedLaunch.command.includes('/tmp/evil-forged.json'), false);

      // Server-internal 4th arg IS respected.
      const claudeLaunch = buildShellCommand(
        {
          type: 'init',
          provider: 'claude',
        },
        { resolveProviderSessionId: () => '' },
        tmpDir,
        { claudeMcpConfigPath: claudeCfgPath },
      );
      assert.ok(claudeLaunch.command.includes('--mcp-config'));
      assert.ok(claudeLaunch.command.includes(claudeCfgPath));

      // Cleanup helper deletes per-agent config cleanly.
      assert.equal(removePerAgentClaudeMcpConfigFile('alice', tmpDir), true);
      assert.equal(fs.existsSync(claudeCfgPath), false);
      assert.equal(removePerAgentClaudeMcpConfigFile('alice', tmpDir), false);

      // 2. Managed PTY spawns inject FRIDAY_ACTOR_TOKEN into AGY/Codex/Claude (and ignore forged message.claudeMcpConfigPath)
      const spawnedCalls: Array<{ args: string[]; env: Record<string, string | undefined> }> = [];
      const fakePtyFactory = (_file: string, args: string[], opts: { env: Record<string, string | undefined> }) => {
        spawnedCalls.push({ args, env: { ...opts.env } });
        return {
          pid: 12345,
          onData: () => ({ dispose: () => undefined }),
          onExit: () => ({ dispose: () => undefined }),
          write: () => undefined,
          resize: () => undefined,
          kill: () => undefined,
        } as any;
      };

      const expectedBinPaths = resolveFridayCliBinPaths(resolveFridayDataDir(), process.platform);
      const savedLegacyFlag = process.env[FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV];
      const savedSessionEnv = process.env[FRIDAY_SESSION_ID_ENV];
      const savedAgentEnv = process.env[FRIDAY_AGENT_ID_ENV];
      const savedPeerEnv = process.env[FRIDAY_PEER_ID_ENV];
      const savedServerUrlEnv = process.env[FRIDAY_SERVER_URL_ENV];
      delete process.env[FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV];
      process.env[FRIDAY_SESSION_ID_ENV] = 'leaked-parent-session';
      process.env[FRIDAY_AGENT_ID_ENV] = 'leaked-parent-agent';
      process.env[FRIDAY_PEER_ID_ENV] = 'leaked-parent-peer';
      process.env[FRIDAY_SERVER_URL_ENV] = 'http://127.0.0.1:9999';

      try {
        for (const provider of ['agy', 'codex', 'claude'] as const) {
          const { sessionEntry } = spawnManagedPtyEntry({
            ptyKey: `v310-test-${provider}`,
            message: { type: 'init', provider, claudeMcpConfigPath: '/tmp/forged-other-agent.json' } as any,
            resolvedProjectPath: tmpDir,
            displayProjectPath: tmpDir,
            provider,
            sessionId: `sess-${provider}`,
            resumeSessionId: '',
            isLoginCommand: false,
            colorScheme: null,
            ws: null,
            taskId: 'alice',
            agentId: 'alice',
            onSessionBound: () => undefined,
            onSocketAuthOutput: () => undefined,
            onProcessExited: () => undefined,
            dependencies: {
              resolveProviderSessionId: () => '',
              spawnPty: fakePtyFactory as any,
            },
          });
          assert.ok(sessionEntry);
        }
        assert.equal(spawnedCalls.length, 3);
        assert.equal(fs.existsSync(expectedBinPaths.executablePath), true);
        for (const [idx, provider] of (['agy', 'codex', 'claude'] as const).entries()) {
          const call = spawnedCalls[idx]!;
          const injected = call.env[FRIDAY_ACTOR_TOKEN_ENV];
          assert.ok(injected, 'managed agent PTY must receive FRIDAY_ACTOR_TOKEN');
          const decoded = verifyMcpActorToken(injected!, dispatchToken);
          assert.equal(decoded?.agentId, 'alice');
          const pathVal = call.env.PATH ?? call.env.Path ?? '';
          assert.ok(pathVal.startsWith(expectedBinPaths.binDir), 'managed PTY PATH must prepend <dataDir>/bin');
          assert.ok(call.env[FRIDAY_SERVER_URL_ENV]?.startsWith('http://127.0.0.1:'));
          assert.equal(call.env[FRIDAY_SESSION_ID_ENV], `sess-${provider}`);
          assert.equal(call.env[FRIDAY_AGENT_ID_ENV], 'alice');
          assert.ok(call.env[FRIDAY_PEER_ID_ENV]);
        }
        // Phase 1 (v3.7.0): Claude omits --mcp-config by default when FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION !== '1'.
        const claudeSpawnArgs = spawnedCalls[2].args.join(' ');
        assert.equal(claudeSpawnArgs.includes('--mcp-config'), false);
        assert.equal(claudeSpawnArgs.includes('/tmp/forged-other-agent.json'), false);

        // 3. Coordinator `_friday` PTY also receives signed FRIDAY_ACTOR_TOKEN + CLI env.
        spawnManagedPtyEntry({
          ptyKey: 'v310-test-coordinator',
          message: { type: 'init', provider: 'agy' },
          resolvedProjectPath: tmpDir,
          displayProjectPath: tmpDir,
          provider: 'agy',
          sessionId: 'sess-coord',
          resumeSessionId: '',
          isLoginCommand: false,
          colorScheme: null,
          ws: null,
          taskId: '_friday',
          agentId: null,
          onSessionBound: () => undefined,
          onSocketAuthOutput: () => undefined,
          onProcessExited: () => undefined,
          dependencies: {
            resolveProviderSessionId: () => '',
            spawnPty: fakePtyFactory as any,
          },
        });
        const coordToken = spawnedCalls[3].env[FRIDAY_ACTOR_TOKEN_ENV];
        assert.ok(coordToken);
        assert.equal(verifyMcpActorToken(coordToken!, dispatchToken)?.agentId, '_friday');
        assert.equal(spawnedCalls[3].env[FRIDAY_AGENT_ID_ENV], '_friday');
        assert.equal(spawnedCalls[3].env[FRIDAY_SESSION_ID_ENV], 'sess-coord');

        // 4. Plain shell MUST NOT receive FRIDAY_ACTOR_TOKEN or leaked ambient FRIDAY_* actor metadata.
        spawnManagedPtyEntry({
          ptyKey: 'v310-test-plain-shell',
          message: { type: 'init', isPlainShell: true },
          resolvedProjectPath: tmpDir,
          displayProjectPath: tmpDir,
          provider: 'plain-shell',
          sessionId: null,
          resumeSessionId: '',
          isLoginCommand: false,
          colorScheme: null,
          ws: null,
          taskId: 'alice',
          agentId: 'alice',
          onSessionBound: () => undefined,
          onSocketAuthOutput: () => undefined,
          onProcessExited: () => undefined,
          dependencies: {
            resolveProviderSessionId: () => '',
            spawnPty: fakePtyFactory as any,
          },
        });
        assert.equal(spawnedCalls[4].env[FRIDAY_ACTOR_TOKEN_ENV], undefined);
        assert.equal(spawnedCalls[4].env[FRIDAY_SERVER_URL_ENV], undefined);
        assert.equal(spawnedCalls[4].env[FRIDAY_SESSION_ID_ENV], undefined);
        assert.equal(spawnedCalls[4].env[FRIDAY_AGENT_ID_ENV], undefined);
        assert.equal(spawnedCalls[4].env[FRIDAY_PEER_ID_ENV], undefined);

        // 5. Browser handleShellConnection cold-start resolves authoritative agent server-side,
        //    injects FRIDAY_ACTOR_TOKEN + CLI env, omits --mcp-config by default, and ignores forged path.
        const fakeWs = Object.assign(new EventEmitter(), {
          readyState: WebSocket.OPEN,
          send: () => undefined,
        }) as unknown as WebSocket;

        handleShellConnection(fakeWs, {
          resolveProviderSessionId: () => '',
          spawnPty: fakePtyFactory as any,
          resolveAgentForShell: ({ projectPath }) =>
            path.resolve(projectPath) === path.resolve(tmpDir)
              ? { id: 'browser-fresh-agent', nodeId: 'node-test-pty', isCoordinator: false }
              : null,
        });

        fakeWs.emit(
          'message',
          JSON.stringify({
            type: 'init',
            projectPath: tmpDir,
            sessionId: null,
            hasSession: false,
            provider: 'claude',
            isPlainShell: false,
            claudeMcpConfigPath: '/tmp/hijack-attempt.json',
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 10));

        assert.equal(spawnedCalls.length, 6);
        const browserCall = spawnedCalls[5];
        const browserToken = browserCall.env[FRIDAY_ACTOR_TOKEN_ENV];
        assert.ok(browserToken, 'browser-started unbound agent shell MUST receive FRIDAY_ACTOR_TOKEN');
        const decodedBrowserToken = verifyMcpActorToken(browserToken!, dispatchToken);
        assert.equal(decodedBrowserToken?.agentId, 'browser-fresh-agent');
        assert.equal(browserCall.env[FRIDAY_AGENT_ID_ENV], 'browser-fresh-agent');
        assert.equal(browserCall.env[FRIDAY_PEER_ID_ENV], decodedBrowserToken?.peerId);
        const browserCmd = browserCall.args.join(' ');
        assert.equal(browserCmd.includes('--mcp-config'), false);
        assert.equal(browserCmd.includes('/tmp/hijack-attempt.json'), false);

        // 6. Gemini PTY in default mode receives CLI env & actor token WITHOUT mutating host ~/.gemini/settings.json.
        const geminiSettingsPath = path.join(os.homedir(), '.gemini', 'settings.json');
        const geminiSettingsExistedBefore = fs.existsSync(geminiSettingsPath);
        spawnManagedPtyEntry({
          ptyKey: 'v310-test-gemini-default',
          message: { type: 'init', provider: 'gemini' },
          resolvedProjectPath: tmpDir,
          displayProjectPath: tmpDir,
          provider: 'gemini',
          sessionId: 'sess-gemini',
          resumeSessionId: '',
          isLoginCommand: false,
          colorScheme: null,
          ws: null,
          taskId: 'alice',
          agentId: 'alice',
          onSessionBound: () => undefined,
          onSocketAuthOutput: () => undefined,
          onProcessExited: () => undefined,
          dependencies: {
            resolveProviderSessionId: () => '',
            spawnPty: fakePtyFactory as any,
          },
        });
        assert.equal(spawnedCalls.length, 7);
        assert.ok(spawnedCalls[6].env[FRIDAY_ACTOR_TOKEN_ENV]);
        assert.equal(spawnedCalls[6].env[FRIDAY_SESSION_ID_ENV], 'sess-gemini');
        if (!geminiSettingsExistedBefore) {
          assert.equal(fs.existsSync(geminiSettingsPath), false, 'default Gemini spawn must not pollute ~/.gemini/settings.json');
        }

        // 7. Legacy opt-in (`FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1`) restores per-agent Claude `--mcp-config`.
        process.env[FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV] = '1';
        spawnManagedPtyEntry({
          ptyKey: 'v310-test-claude-legacy-mcp',
          message: { type: 'init', provider: 'claude', claudeMcpConfigPath: '/tmp/forged-other-agent.json' } as any,
          resolvedProjectPath: tmpDir,
          displayProjectPath: tmpDir,
          provider: 'claude',
          sessionId: 'sess-claude-legacy',
          resumeSessionId: '',
          isLoginCommand: false,
          colorScheme: null,
          ws: null,
          taskId: 'alice',
          agentId: 'alice',
          onSessionBound: () => undefined,
          onSocketAuthOutput: () => undefined,
          onProcessExited: () => undefined,
          dependencies: {
            resolveProviderSessionId: () => '',
            spawnPty: fakePtyFactory as any,
          },
        });
        assert.equal(spawnedCalls.length, 8);
        const legacyClaudeCmd = spawnedCalls[7].args.join(' ');
        assert.ok(legacyClaudeCmd.includes('--mcp-config'));
        assert.ok(legacyClaudeCmd.includes('claude-alice.json'));
        assert.equal(legacyClaudeCmd.includes('/tmp/forged-other-agent.json'), false);

        // Clean up generated per-agent config for browser-fresh-agent / alice.
        removePerAgentClaudeMcpConfigFile('browser-fresh-agent');
        removePerAgentClaudeMcpConfigFile('alice');
      } finally {
        if (savedLegacyFlag === undefined) delete process.env[FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV];
        else process.env[FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION_ENV] = savedLegacyFlag;
        if (savedSessionEnv === undefined) delete process.env[FRIDAY_SESSION_ID_ENV];
        else process.env[FRIDAY_SESSION_ID_ENV] = savedSessionEnv;
        if (savedAgentEnv === undefined) delete process.env[FRIDAY_AGENT_ID_ENV];
        else process.env[FRIDAY_AGENT_ID_ENV] = savedAgentEnv;
        if (savedPeerEnv === undefined) delete process.env[FRIDAY_PEER_ID_ENV];
        else process.env[FRIDAY_PEER_ID_ENV] = savedPeerEnv;
        if (savedServerUrlEnv === undefined) delete process.env[FRIDAY_SERVER_URL_ENV];
        else process.env[FRIDAY_SERVER_URL_ENV] = savedServerUrlEnv;
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
