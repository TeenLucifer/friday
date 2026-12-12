import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import { WebSocket } from 'ws';

import {
  FRIDAY_ACTOR_TOKEN_ENV,
  getOrCreateLocalDispatchToken,
  verifyMcpActorToken,
} from '@/modules/auth/index.js';
import {
  FRIDAY_PI_SESSION_ID_ENV,
  FRIDAY_SERVER_PORT_ENV,
  OPENCODE_CONFIG_ENV,
  removePerAgentOpenCodeConfigFile,
  resolvePiSessionFilePath,
} from '@/modules/providers/index.js';
import { createPiSessionBusyReader } from '@/modules/websocket/services/provider-busy-probe.js';
import {
  cleanupSessionResources,
  getManagedPtySnapshot,
  isManagedPtyBusy,
  ptySessionsMap,
  spawnManagedPtyEntry,
} from '@/modules/websocket/services/pty-pool.service.js';
import {
  buildShellCommand,
  SAFE_SESSION_ID_PATTERN,
} from '@/modules/websocket/services/shell-command-builder.js';
import { resolveFridayDataDir } from '@/shared/data-dir.js';

describe('FRIDAY v3.3.0 Track A — Multi-Provider Managed PTY Injection, Busy Probes & CR-1/CR-2 Hardening', () => {
  it('injects strong-identity MCP config/env for OpenCode/Pi/Gemini, blocks forged WS paths & unsafe sessionIds, and keeps plain-shell clean', () => {
    const maliciousLaunch = buildShellCommand(
      { type: 'init', provider: 'gemini', hasSession: true, sessionId: 'evil;id', bypassPermissions: true },
      { resolveProviderSessionId: () => 'evil;id' },
      '/tmp',
    );
    assert.equal(maliciousLaunch.command, 'gemini --yolo');
    assert.equal(maliciousLaunch.command.includes('evil'), false);

    // Forged external WS piExtensionPath must be ignored
    const forgedPi = buildShellCommand(
      { type: 'init', provider: 'pi', piExtensionPath: '/tmp/evil-ext.ts' } as any,
      { resolveProviderSessionId: () => '' },
      '/tmp',
    );
    assert.equal(forgedPi.command.includes('/tmp/evil-ext.ts'), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-pty-'));
    const dispatchSecret = getOrCreateLocalDispatchToken();
    const spawnedCalls: Array<{ args: string[]; env: Record<string, string | undefined>; ptyKey: string }> = [];
    const dataHandlers = new Map<string, (chunk: string) => void>();

    const fakePtyFactory = (key: string) => (_file: string, args: string[], opts: { env: Record<string, string | undefined> }) => {
      spawnedCalls.push({ args, env: { ...opts.env }, ptyKey: key });
      return {
        pid: 42000 + spawnedCalls.length,
        onData: (cb: (chunk: string) => void) => {
          dataHandlers.set(key, cb);
          return { dispose: () => undefined };
        },
        onExit: () => ({ dispose: () => undefined }),
        write: () => undefined,
        resize: () => undefined,
        kill: () => undefined,
      } as any;
    };

    try {
      for (const provider of ['opencode', 'pi', 'gemini'] as const) {
        const key = `v330-test-${provider}`;
        const { sessionEntry } = spawnManagedPtyEntry({
          ptyKey: key,
          message: { type: 'init', provider, bypassPermissions: true },
          resolvedProjectPath: tmpDir,
          displayProjectPath: tmpDir,
          provider,
          sessionId: null,
          resumeSessionId: '',
          isLoginCommand: false,
          colorScheme: null,
          ws: null,
          taskId: `worker-${provider}`,
          agentId: `worker-${provider}`,
          onSessionBound: () => undefined,
          onSocketAuthOutput: () => undefined,
          onProcessExited: () => undefined,
          dependencies: {
            resolveProviderSessionId: () => '',
            spawnPty: fakePtyFactory(key) as any,
          },
        });
        assert.ok(sessionEntry);
        cleanupSessionResources(sessionEntry);
        ptySessionsMap.delete(key);
      }

      const ocCall = spawnedCalls.find((c) => c.ptyKey === 'v330-test-opencode')!;
      assert.ok(ocCall.env[FRIDAY_ACTOR_TOKEN_ENV]);
      assert.equal(verifyMcpActorToken(ocCall.env[FRIDAY_ACTOR_TOKEN_ENV]!, dispatchSecret)?.agentId, 'worker-opencode');
      assert.ok(ocCall.env[OPENCODE_CONFIG_ENV]?.includes('opencode-worker-opencode.json'));
      removePerAgentOpenCodeConfigFile('worker-opencode');

      const piCall = spawnedCalls.find((c) => c.ptyKey === 'v330-test-pi')!;
      assert.equal(verifyMcpActorToken(piCall.env[FRIDAY_ACTOR_TOKEN_ENV]!, dispatchSecret)?.agentId, 'worker-pi');
      assert.ok(piCall.env[FRIDAY_SERVER_PORT_ENV]);
      assert.ok(piCall.env[FRIDAY_PI_SESSION_ID_ENV]);
      assert.equal(piCall.env.FRIDAY_DATA_DIR, resolveFridayDataDir());
      const piCmdStr = piCall.args.join(' ');
      assert.ok(piCmdStr.includes('friday-pi-bridge.ts'));
      assert.ok(piCmdStr.includes('--session'));

      const geminiCall = spawnedCalls.find((c) => c.ptyKey === 'v330-test-gemini')!;
      assert.equal(verifyMcpActorToken(geminiCall.env[FRIDAY_ACTOR_TOKEN_ENV]!, dispatchSecret)?.agentId, 'worker-gemini');
      assert.ok(geminiCall.args.join(' ').includes('gemini --yolo'));

      // Pi 0ms runtime-status busy probe
      const statusDir = path.join(tmpDir, 'runtime-status');
      fs.mkdirSync(statusDir, { recursive: true });
      const piStatusFile = path.join(statusDir, `pi-${process.pid}.json`);
      fs.writeFileSync(
        piStatusFile,
        JSON.stringify({ pid: process.pid, sessionId: 'pi-live-1', status: 'busy', statusUpdatedAt: Date.now(), startedAt: Date.now() }),
        'utf8',
      );
      const piReader = createPiSessionBusyReader({
        runtimeStatusDir: statusDir,
        cacheTtlMs: 0,
        isPidAlive: () => true,
      });
      assert.equal(piReader({ pid: process.pid })?.busy, true);

      // Heuristic busy/idle transition for OpenCode PTY
      const ocSessionKey = 'v330-busy-opencode';
      const { sessionEntry: ocSession } = spawnManagedPtyEntry({
        ptyKey: ocSessionKey,
        message: { type: 'init', provider: 'opencode' },
        resolvedProjectPath: tmpDir,
        displayProjectPath: tmpDir,
        provider: 'opencode',
        sessionId: 'oc-s1',
        resumeSessionId: '',
        isLoginCommand: false,
        colorScheme: null,
        ws: null,
        taskId: 'worker-opencode',
        agentId: 'worker-opencode',
        onSessionBound: () => undefined,
        onSocketAuthOutput: () => undefined,
        onProcessExited: () => undefined,
        dependencies: {
          resolveProviderSessionId: () => '',
          spawnPty: fakePtyFactory(ocSessionKey) as any,
        },
      });
      try {
        assert.equal(isManagedPtyBusy(ocSession, { now: Date.now() + 10_000 }), false);
        dataHandlers.get(ocSessionKey)?.('⠋ Thinking... esc to cancel');
        assert.equal(isManagedPtyBusy(ocSession, { now: Date.now() + 500 }), true);
        assert.equal(isManagedPtyBusy(ocSession, { now: Date.now() + 10_000 }), false);
      } finally {
        cleanupSessionResources(ocSession);
        ptySessionsMap.delete(ocSessionKey);
        removePerAgentOpenCodeConfigFile('worker-opencode');
      }

      // Plain shell MUST NOT receive actor/OpenCode/Pi env vars
      const plainKey = 'v330-plain-shell';
      spawnManagedPtyEntry({
        ptyKey: plainKey,
        message: { type: 'init', isPlainShell: true },
        resolvedProjectPath: tmpDir,
        displayProjectPath: tmpDir,
        provider: 'plain-shell',
        sessionId: null,
        resumeSessionId: '',
        isLoginCommand: false,
        colorScheme: null,
        ws: null,
        dependencies: {
          resolveProviderSessionId: () => '',
          spawnPty: fakePtyFactory(plainKey) as any,
        },
      });
      ptySessionsMap.delete(plainKey);
      const plainCall = spawnedCalls.find((c) => c.ptyKey === plainKey)!;
      assert.equal(plainCall.env[FRIDAY_ACTOR_TOKEN_ENV], undefined);
      assert.equal(plainCall.env[OPENCODE_CONFIG_ENV], undefined);
      assert.equal(plainCall.env[FRIDAY_PI_SESSION_ID_ENV], undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Gate 1 fixes: P1-1 shell hardening, P0-4 Pi v3 header + WS/DB session binding, P0-6 OpenCode/Gemini session discovery, P0-2 snapshot lookup', async () => {
    // P1-1 / R2-P1-1: leading `-`, `..` rejected by both helper and direct regex `.test()`; managed opencode ignores raw initialCommand
    assert.equal(SAFE_SESSION_ID_PATTERN.test('foo..bar'), false);
    assert.equal(SAFE_SESSION_ID_PATTERN.test('abc..'), false);
    assert.equal(SAFE_SESSION_ID_PATTERN.test('-evil'), false);
    assert.equal(SAFE_SESSION_ID_PATTERN.test('valid-session_01:abc'), true);

    const dashLaunch = buildShellCommand(
      { type: 'init', provider: 'opencode', hasSession: true, sessionId: '-evil', initialCommand: 'rm -rf /' },
      { resolveProviderSessionId: () => '-evil' },
      '/tmp',
    );
    assert.equal(dashLaunch.command, 'opencode');

    const dotDotLaunch = buildShellCommand(
      { type: 'init', provider: 'gemini', hasSession: true, sessionId: 'foo..bar' },
      { resolveProviderSessionId: () => 'foo..bar' },
      '/tmp',
    );
    assert.equal(dotDotLaunch.command, 'gemini');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-gate1-pty-'));
    const fakeHome = path.join(tmpDir, 'home');
    const wsDir = path.join(tmpDir, 'workspace');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });

    const createFakePty = () => () => ({
      pid: 43001,
      onData: () => ({ dispose: () => undefined }),
      onExit: () => ({ dispose: () => undefined }),
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
    }) as any;

    const createFakeWs = () => {
      const sent: Array<Record<string, unknown>> = [];
      const ws = {
        readyState: WebSocket.OPEN,
        send: (payload: string) => {
          try {
            sent.push(JSON.parse(payload) as Record<string, unknown>);
          } catch {
            // ignore non-json frames
          }
        },
      } as unknown as WebSocket;
      return { ws, sent };
    };

    try {
      // P0-4 + P0-2: Browser-launched Pi pre-writes Pi v3 header BEFORE spawn, binds sessionId via WS + onSessionBound,
      // and is discoverable via getManagedPtySnapshot({ sessionId }) without explicit provider.
      const piWs = createFakeWs();
      const piBoundIds: string[] = [];
      let piHeaderSeenAtSpawn: Record<string, unknown> | null = null;
      const piKey = 'v330-gate1-pi';
      const { sessionEntry: piSession } = spawnManagedPtyEntry({
        ptyKey: piKey,
        message: { type: 'init', provider: 'pi', trackNewSession: true },
        resolvedProjectPath: wsDir,
        displayProjectPath: wsDir,
        provider: 'pi',
        sessionId: null,
        resumeSessionId: '',
        isLoginCommand: false,
        colorScheme: null,
        ws: piWs.ws,
        taskId: 'worker-pi-gate1',
        agentId: 'worker-pi-gate1',
        onSessionBound: (sid) => piBoundIds.push(sid),
        dependencies: {
          resolveProviderSessionId: () => '',
          spawnPty: ((_file: string, _args: string[], opts: { env: Record<string, string | undefined> }) => {
            const sid = opts.env[FRIDAY_PI_SESSION_ID_ENV];
            if (sid) {
              const sessionFile = resolvePiSessionFilePath(sid, wsDir);
              if (fs.existsSync(sessionFile)) {
                piHeaderSeenAtSpawn = JSON.parse(fs.readFileSync(sessionFile, 'utf8').trim()) as Record<string, unknown>;
              }
            }
            return createFakePty()();
          }) as any,
        },
      });
      try {
        assert.equal(piBoundIds.length, 1);
        const boundPiId = piBoundIds[0]!;
        assert.equal(piSession.providerSessionId, boundPiId);
        assert.ok(piHeaderSeenAtSpawn, 'Pi v3 JSONL session file must exist BEFORE spawnPty');
        assert.equal((piHeaderSeenAtSpawn as Record<string, unknown>).type, 'session');
        assert.equal((piHeaderSeenAtSpawn as Record<string, unknown>).version, 3);
        assert.equal((piHeaderSeenAtSpawn as Record<string, unknown>).id, boundPiId);
        assert.ok(
          piWs.sent.some((frame) => frame.type === 'session' && frame.provider === 'pi' && frame.sessionId === boundPiId),
          'expected WS session frame for browser-launched Pi',
        );

        // P0-2: getManagedPtySnapshot without explicit provider finds Pi PTY
        const piSnap = getManagedPtySnapshot({ sessionId: boundPiId });
        assert.equal(piSnap.ptyKey, piKey);
        assert.equal(piSnap.provider, 'pi');

        // Clean up initialized Pi session file created under real home
        const createdPiFile = resolvePiSessionFilePath(boundPiId, wsDir);
        fs.rmSync(createdPiFile, { force: true });
      } finally {
        cleanupSessionResources(piSession);
        ptySessionsMap.delete(piKey);
      }

      // P0-6: OpenCode PTY automatically discovers & binds session ID from modern opencode.db
      const ocDataDir = path.join(fakeHome, '.local', 'share', 'opencode');
      fs.mkdirSync(ocDataDir, { recursive: true });
      const ocDbPath = path.join(ocDataDir, 'opencode.db');
      const ocWs = createFakeWs();
      const ocBoundIds: string[] = [];
      const ocKey = 'v330-gate1-oc-discover';
      const { sessionEntry: ocSession } = spawnManagedPtyEntry({
        ptyKey: ocKey,
        message: { type: 'init', provider: 'opencode' },
        resolvedProjectPath: wsDir,
        displayProjectPath: wsDir,
        provider: 'opencode',
        sessionId: null,
        resumeSessionId: '',
        isLoginCommand: false,
        colorScheme: null,
        ws: ocWs.ws,
        taskId: 'worker-oc-gate1',
        agentId: 'worker-oc-gate1',
        onSessionBound: (sid) => ocBoundIds.push(sid),
        dependencies: {
          resolveProviderSessionId: () => '',
          spawnPty: createFakePty() as any,
          sessionDiscoveryPollIntervalMs: 50,
          sessionDiscoveryHomeDir: fakeHome,
          sessionDiscoveryEnv: {},
        },
      });
      try {
        // Simulate OpenCode creating its session row right after launch
        const db = new Database(ocDbPath);
        try {
          db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_created INTEGER, time_updated INTEGER);');
          const nowMs = Date.now();
          db.prepare('INSERT INTO session (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
            'ses_oc_live_bound',
            wsDir,
            nowMs,
            nowMs,
          );
        } finally {
          db.close();
        }
        await new Promise((r) => setTimeout(r, 150));
        assert.deepEqual(ocBoundIds, ['ses_oc_live_bound']);
        assert.equal(ocSession.providerSessionId, 'ses_oc_live_bound');
        assert.ok(
          ocWs.sent.some((f) => f.type === 'session' && f.provider === 'opencode' && f.sessionId === 'ses_oc_live_bound'),
        );
      } finally {
        cleanupSessionResources(ocSession);
        ptySessionsMap.delete(ocKey);
        removePerAgentOpenCodeConfigFile('worker-oc-gate1');
      }

      // P0-6 + P0-2: Gemini PTY automatically discovers & binds session ID from ~/.gemini/tmp/<hash>/chats/session-*.json
      const gemWs = createFakeWs();
      const gemBoundIds: string[] = [];
      const gemKey = 'v330-gate1-gem-discover';
      const { sessionEntry: gemSession } = spawnManagedPtyEntry({
        ptyKey: gemKey,
        message: { type: 'init', provider: 'gemini' },
        resolvedProjectPath: wsDir,
        displayProjectPath: wsDir,
        provider: 'gemini',
        sessionId: null,
        resumeSessionId: '',
        isLoginCommand: false,
        colorScheme: null,
        ws: gemWs.ws,
        taskId: 'worker-gem-gate1',
        agentId: 'worker-gem-gate1',
        onSessionBound: (sid) => gemBoundIds.push(sid),
        dependencies: {
          resolveProviderSessionId: () => '',
          spawnPty: createFakePty() as any,
          sessionDiscoveryPollIntervalMs: 50,
          sessionDiscoveryHomeDir: fakeHome,
          sessionDiscoveryEnv: {},
        },
      });
      try {
        const realWsDir = fs.realpathSync(wsDir);
        const wsHash = crypto.createHash('sha256').update(realWsDir).digest('hex');
        const gemChatsDir = path.join(fakeHome, '.gemini', 'tmp', wsHash, 'chats');
        fs.mkdirSync(gemChatsDir, { recursive: true });
        fs.writeFileSync(
          path.join(gemChatsDir, 'session-2026-12-12-gem-live.json'),
          JSON.stringify({ sessionId: 'gem_live_bound', projectHash: wsHash, messages: [] }),
          'utf8',
        );
        await new Promise((r) => setTimeout(r, 150));
        assert.deepEqual(gemBoundIds, ['gem_live_bound']);
        assert.equal(gemSession.providerSessionId, 'gem_live_bound');
        assert.ok(
          gemWs.sent.some((f) => f.type === 'session' && f.provider === 'gemini' && f.sessionId === 'gem_live_bound'),
        );

        // P0-2: getManagedPtySnapshot without explicit provider finds Gemini PTY
        const gemSnap = getManagedPtySnapshot({ sessionId: 'gem_live_bound' });
        assert.equal(gemSnap.ptyKey, gemKey);
        assert.equal(gemSnap.provider, 'gemini');
      } finally {
        cleanupSessionResources(gemSession);
        ptySessionsMap.delete(gemKey);
      }

      // G2-P1-1: Headless Codex PTY automatically discovers & binds rollout-*.jsonl without OSC titles
      const codexWs = createFakeWs();
      const codexBoundIds: string[] = [];
      const codexKey = 'v330-gate2-codex-discover';
      const { sessionEntry: codexSession } = spawnManagedPtyEntry({
        ptyKey: codexKey,
        message: { type: 'init', provider: 'codex' },
        resolvedProjectPath: wsDir,
        displayProjectPath: wsDir,
        provider: 'codex',
        sessionId: null,
        resumeSessionId: '',
        isLoginCommand: false,
        colorScheme: null,
        ws: codexWs.ws,
        taskId: 'worker-codex-g2',
        agentId: 'worker-codex-g2',
        onSessionBound: (sid) => codexBoundIds.push(sid),
        dependencies: {
          resolveProviderSessionId: () => '',
          spawnPty: createFakePty() as any,
          sessionDiscoveryPollIntervalMs: 50,
          sessionDiscoveryHomeDir: fakeHome,
          sessionDiscoveryEnv: {},
        },
      });
      try {
        const codexSessionsDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '12');
        fs.mkdirSync(codexSessionsDir, { recursive: true });
        fs.writeFileSync(
          path.join(codexSessionsDir, 'rollout-2026-12-12T20-28-00-codex-headless-1.jsonl'),
          `${JSON.stringify({
            type: 'session_meta',
            payload: {
              id: 'codex-headless-bound-1',
              cwd: wsDir,
              timestamp: new Date().toISOString(),
              thread_source: 'user',
            },
          })}\n`,
          'utf8',
        );
        await new Promise((r) => setTimeout(r, 150));
        assert.deepEqual(codexBoundIds, ['codex-headless-bound-1']);
        assert.equal(codexSession.providerSessionId, 'codex-headless-bound-1');
        assert.ok(
          codexWs.sent.some((f) => f.type === 'session' && f.provider === 'codex' && f.sessionId === 'codex-headless-bound-1'),
        );
      } finally {
        cleanupSessionResources(codexSession);
        ptySessionsMap.delete(codexKey);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
