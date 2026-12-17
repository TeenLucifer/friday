import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

import { getProviderAdapter, resolveClaudeProjectDirs, resolvePiSessionFilePath } from '@/modules/providers/index.js';

it('resumes the native ID in the personal bucket and never manufactures a missing Pi transcript', async (t) => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-cwd-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const cwd = path.join(homeDir, 'agents', "成员 A's");
  const old = path.join(homeDir, 'project');
  const sessionId = '12345678-1234-1234-1234-123456789012';
  const opts = { homeDir, env: {} };
  const ctx = { ...opts, agentId: 'a', isCoordinator: false, actorToken: '', dispatchToken: '',
    serverPort: 12345, cwd, workspaceDir: cwd, sessionId, platform: process.platform, dataDir: homeDir };
  const pi = getProviderAdapter('pi')!;
  const claude = getProviderAdapter('claude')!;
  const fileFor = (dir: string) => path.join(resolveClaudeProjectDirs(dir, opts)[0], sessionId + '.jsonl');
  for (const [adapter, resolve] of [
    [claude, fileFor], [pi, (dir: string) => resolvePiSessionFilePath(sessionId, dir, opts)],
  ] as const) {
    const source = resolve(old);
    const target = resolve(cwd);
    fs.mkdirSync(path.dirname(source), { recursive: true });
    fs.writeFileSync(source, '{"legacy":true}\n');
    assert.equal(await adapter.resolveTranscriptPath(sessionId, cwd, opts), null);
    if (adapter === pi) {
      assert.throws(() => pi.buildLaunchSpec(ctx), /Pi 原会话不存在/);
      assert.equal(fs.existsSync(target), false);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
    assert.equal(await adapter.resolveTranscriptPath(sessionId, cwd, opts), null);
    fs.writeFileSync(target, '{"native":true}\n');
    assert.equal(await adapter.resolveTranscriptPath(sessionId, cwd, opts), target);
  }
  assert.ok(pi.buildLaunchSpec(ctx).args.includes(resolvePiSessionFilePath(sessionId, cwd, opts)));
  const args = getProviderAdapter('codex')!.buildLaunchSpec(ctx).args;
  assert.deepEqual(args.slice(args.indexOf('resume'), args.indexOf('resume') + 4), ['resume', sessionId, '-C', cwd]);
});
