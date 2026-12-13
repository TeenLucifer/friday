import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import type { WebSocket } from 'ws';

import { cleanupSessionResources, ptySessionsMap, spawnManagedPtyEntry } from '@/modules/websocket/services/pty-pool.service.js';

it('syncs before explicit interactive and headless launches, never anonymous, inferred or foreign identities', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-launch-'));
  const previous = process.env.WORKBENCH_ROOT;
  process.env.WORKBENCH_ROOT = root;
  t.after(() => {
    if (previous === undefined) delete process.env.WORKBENCH_ROOT;
    else process.env.WORKBENCH_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const id of ['interactive', 'dispatch', 'inferred', 'anonymous', 'remote', 'archived', 'unknown', 'mismatch', 'login', 'plain']) {
    const workspaceDir = path.join(root, 'agents', id);
    fs.mkdirSync(workspaceDir, { recursive: true });
    const cwd = id === 'inferred' ? workspaceDir : root;
    let spawned = false;
    const { sessionEntry } = spawnManagedPtyEntry({
      agentId: id === 'anonymous' ? null : id, taskId: id, ptyKey: id, provider: 'codex',
      ws: id === 'dispatch' ? null : { readyState: 0 } as WebSocket, isLoginCommand: id === 'login', colorScheme: null,
      sessionId: null, resumeSessionId: '', resolvedProjectPath: cwd, displayProjectPath: cwd,
      message: { type: 'init', provider: 'codex', isPlainShell: id === 'plain', agentId: id === 'inferred' ? undefined : id },
      dependencies: {
        getLocalNodeId: () => 'self',
        getAgentById: () => id === 'unknown' ? null : {
          id, workspaceDir, launchCwd: cwd, nodeId: id === 'remote' ? 'away' : 'self',
          status: id === 'archived' ? 'archived' : 'active', provider: id === 'mismatch' ? 'agy' : 'codex',
        },
        resolveProviderSessionId: (value) => value,
        resolveCodexCommandLine: () => ['codex'],
        sessionDiscoveryHomeDir: root, sessionDiscoveryEnv: {},
        spawnPty: () => {
          spawned = true;
          assert.equal(fs.existsSync(path.join(workspaceDir, '.agents/skills/friday-dev/SKILL.md')),
            id === 'interactive' || id === 'dispatch', id);
          assert.equal(fs.existsSync(path.join(root, '.agents')), false);
          return { pid: 424242, onData() {}, onExit() {}, kill() {}, write() {}, resize() {} } as never;
        },
      },
    });
    cleanupSessionResources(sessionEntry);
    ptySessionsMap.delete(id);
    assert.ok(spawned);
  }
});
