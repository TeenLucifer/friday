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
      for (const call of spawnedCalls) {
        const injected = call.env[FRIDAY_ACTOR_TOKEN_ENV];
        assert.ok(injected, 'managed agent PTY must receive FRIDAY_ACTOR_TOKEN');
        const decoded = verifyMcpActorToken(injected!, dispatchToken);
        assert.equal(decoded?.agentId, 'alice');
      }
      const claudeSpawnArgs = spawnedCalls[2].args.join(' ');
      assert.ok(claudeSpawnArgs.includes('--mcp-config'));
      assert.equal(claudeSpawnArgs.includes('/tmp/forged-other-agent.json'), false);

      // 3. Coordinator `_friday` PTY also receives signed FRIDAY_ACTOR_TOKEN.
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

      // 4. Plain shell MUST NOT receive FRIDAY_ACTOR_TOKEN.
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

      // 5. P0-2: Browser handleShellConnection cold-start (unbound fresh sessionId: null) resolves
      //    authoritative agent server-side and injects FRIDAY_ACTOR_TOKEN + server-built --mcp-config!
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
      assert.equal(verifyMcpActorToken(browserToken!, dispatchToken)?.agentId, 'browser-fresh-agent');
      const browserCmd = browserCall.args.join(' ');
      assert.ok(browserCmd.includes('--mcp-config'));
      assert.ok(browserCmd.includes('claude-browser-fresh-agent.json'));
      assert.equal(browserCmd.includes('/tmp/hijack-attempt.json'), false);

      // Clean up generated per-agent config for browser-fresh-agent.
      removePerAgentClaudeMcpConfigFile('browser-fresh-agent');
      removePerAgentClaudeMcpConfigFile('alice');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
