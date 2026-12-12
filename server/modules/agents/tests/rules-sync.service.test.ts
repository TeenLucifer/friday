import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  isManagedRulesMirrorContent,
  MANAGED_RULES_MIRROR_HEADER,
  refreshManagedRulesMirrors,
  resolveProviderRulesMirrorFilename,
  syncWorkspaceRulesFile,
} from '@/modules/agents/services/rules-sync.service.js';

describe('rules-sync.service (CR-6 cross-platform rules mirror)', () => {
  it('maps claude -> CLAUDE.md, gemini -> GEMINI.md, and returns null for other providers', () => {
    assert.equal(resolveProviderRulesMirrorFilename('claude'), 'CLAUDE.md');
    assert.equal(resolveProviderRulesMirrorFilename('gemini'), 'GEMINI.md');
    assert.equal(resolveProviderRulesMirrorFilename('agy'), null);
    assert.equal(resolveProviderRulesMirrorFilename('codex'), null);
    assert.equal(resolveProviderRulesMirrorFilename('opencode'), null);
    assert.equal(resolveProviderRulesMirrorFilename('pi'), null);
  });

  it('writes regular file mirrors (zero symlinks) with managed header for claude and gemini', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-rules-sync-'));
    try {
      const agentsMd = '# Agent 档案：工程 3 号\n\n请保持代码整洁。\n';
      await fs.writeFile(path.join(dir, 'AGENTS.md'), agentsMd, 'utf8');

      const claudeRes = await syncWorkspaceRulesFile(dir, 'claude');
      assert.equal(claudeRes.synced, true);
      assert.equal(claudeRes.mirrorFilename, 'CLAUDE.md');
      assert.equal(claudeRes.backupPath, null);

      const claudeStat = await fs.lstat(path.join(dir, 'CLAUDE.md'));
      assert.equal(claudeStat.isSymbolicLink(), false, 'must never create symlinks');
      assert.equal(claudeStat.isFile(), true);
      const claudeBody = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
      assert.ok(isManagedRulesMirrorContent(claudeBody));
      assert.ok(claudeBody.startsWith(MANAGED_RULES_MIRROR_HEADER));
      assert.ok(claudeBody.includes('请保持代码整洁。'));

      const geminiRes = await syncWorkspaceRulesFile(dir, 'gemini');
      assert.equal(geminiRes.synced, true);
      assert.equal(geminiRes.mirrorFilename, 'GEMINI.md');
      const geminiStat = await fs.lstat(path.join(dir, 'GEMINI.md'));
      assert.equal(geminiStat.isSymbolicLink(), false);
      const geminiBody = await fs.readFile(path.join(dir, 'GEMINI.md'), 'utf8');
      assert.ok(isManagedRulesMirrorContent(geminiBody));
      assert.ok(geminiBody.includes('请保持代码整洁。'));

      // Non-mirror providers are clean no-ops
      const codexRes = await syncWorkspaceRulesFile(dir, 'codex');
      assert.equal(codexRes.synced, false);
      assert.equal(codexRes.reason, 'no_mirror_needed');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('backs up pre-existing hand-written CLAUDE.md / GEMINI.md to .bak.<ts> before overwriting', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-rules-backup-'));
    try {
      await fs.writeFile(path.join(dir, 'AGENTS.md'), '# Source AGENTS\n', 'utf8');
      const handWritten = '# My custom hand-written Claude rules\nDo not lose me!\n';
      await fs.writeFile(path.join(dir, 'CLAUDE.md'), handWritten, 'utf8');

      const first = await syncWorkspaceRulesFile(dir, 'claude', { now: () => 1700000001234 });
      assert.equal(first.synced, true);
      assert.ok(first.backupPath);
      assert.equal(path.basename(first.backupPath!), 'CLAUDE.md.bak.1700000001234');
      assert.equal(await fs.readFile(first.backupPath!, 'utf8'), handWritten);

      const managedNow = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
      assert.ok(isManagedRulesMirrorContent(managedNow));

      // Second sync sees managed header and does NOT create another .bak file.
      const second = await syncWorkspaceRulesFile(dir, 'claude', { now: () => 1700000009999 });
      assert.equal(second.synced, true);
      assert.equal(second.backupPath, null);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('refreshManagedRulesMirrors updates managed mirrors on AGENTS.md edit while sparing unmanaged files', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'friday-rules-refresh-'));
    try {
      await fs.writeFile(path.join(dir, 'AGENTS.md'), '# V1\n', 'utf8');
      await syncWorkspaceRulesFile(dir, 'claude');
      await fs.writeFile(path.join(dir, 'GEMINI.md'), '# Hand-written Gemini rules\n', 'utf8');

      await fs.writeFile(path.join(dir, 'AGENTS.md'), '# V2 Updated Rules\n', 'utf8');
      const refreshed = await refreshManagedRulesMirrors(dir);
      assert.deepEqual(refreshed, ['CLAUDE.md']);

      const claudeText = await fs.readFile(path.join(dir, 'CLAUDE.md'), 'utf8');
      assert.ok(claudeText.includes('# V2 Updated Rules'));
      const geminiText = await fs.readFile(path.join(dir, 'GEMINI.md'), 'utf8');
      assert.equal(geminiText, '# Hand-written Gemini rules\n');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
