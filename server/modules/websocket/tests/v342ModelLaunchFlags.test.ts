import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { spawnManagedPtyEntry } from '@/modules/websocket/services/pty-pool.service.js';
import { buildShellCommand } from '@/modules/websocket/services/shell-command-builder.js';

describe('FRIDAY v3.4.2 — PTY Shell Launch Flags for Per-Agent Model & Reasoning Effort', () => {
  it('emits verified CLI model & reasoning-effort flags across all 6 engines and keeps legacy null agents unchanged', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-pty-flags-'));
    try {
      const deps = {
        resolveProviderSessionId: (sid: string) => sid,
        resolveCodexCommandLine: () => null,
      };

      const codexCmd = buildShellCommand(
        { type: 'init', provider: 'codex', projectPath: tmpDir },
        deps,
        tmpDir,
        { model: 'gpt-6.3-astra', reasoningEffort: 'high' },
      ).command;
      assert.ok(codexCmd.includes("-m 'gpt-6.3-astra'"));
      assert.ok(codexCmd.includes("-c 'model_reasoning_effort=high'"));

      const codexResumeCmd = buildShellCommand(
        { type: 'init', provider: 'codex', projectPath: tmpDir, sessionId: 'sid-1', hasSession: true },
        deps,
        tmpDir,
        { model: 'gpt-6.3-astra', reasoningEffort: 'xhigh' },
      ).command;
      assert.ok(codexResumeCmd.includes('resume "sid-1"'));
      assert.ok(codexResumeCmd.includes("-m 'gpt-6.3-astra'"));
      assert.ok(codexResumeCmd.includes("-c 'model_reasoning_effort=xhigh'"));

      const claudeCmd = buildShellCommand(
        { type: 'init', provider: 'claude', projectPath: tmpDir, sessionId: 'sess-1', hasSession: true },
        deps,
        tmpDir,
        { model: 'opus', reasoningEffort: 'xhigh' },
      ).command;
      assert.ok(claudeCmd.includes("--model 'opus'"));
      assert.ok(claudeCmd.includes("--effort 'xhigh'"));

      const agyCmd = buildShellCommand(
        { type: 'init', provider: 'agy', projectPath: tmpDir },
        deps,
        tmpDir,
        { model: 'gemini-pro-orchestrator', reasoningEffort: 'high' },
      ).command;
      assert.ok(agyCmd.includes("--model 'gemini-pro-orchestrator'"));
      assert.ok(agyCmd.includes("--effort 'high'"));

      const agyAggregatedCmd = buildShellCommand(
        { type: 'init', provider: 'agy', projectPath: tmpDir },
        deps,
        tmpDir,
        { model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      ).command;
      assert.ok(agyAggregatedCmd.includes("--model 'gemini-4-neon-xhigh'"));
      assert.equal(agyAggregatedCmd.includes('--effort'), false);

      const agyLegacyOverrideCmd = buildShellCommand(
        { type: 'init', provider: 'agy', projectPath: tmpDir },
        deps,
        tmpDir,
        { model: 'gemini-4-neon-high', reasoningEffort: 'xhigh' },
      ).command;
      assert.ok(agyLegacyOverrideCmd.includes("--model 'gemini-4-neon-xhigh'"));
      assert.equal(agyLegacyOverrideCmd.includes('--effort'), false);

      const opencodeCmd = buildShellCommand(
        { type: 'init', provider: 'opencode', projectPath: tmpDir },
        deps,
        tmpDir,
        { model: 'openai/gpt-5.1', reasoningEffort: 'high' },
      ).command;
      assert.ok(opencodeCmd.includes("--model 'openai/gpt-5.1'"));
      assert.equal(opencodeCmd.includes('--effort'), false);
      assert.equal(opencodeCmd.includes('--variant'), false);

      const piCmd = buildShellCommand(
        { type: 'init', provider: 'pi', projectPath: tmpDir },
        deps,
        tmpDir,
        { model: 'anthropic/claude-sonnet-4-5', reasoningEffort: 'high' },
      ).command;
      assert.ok(piCmd.includes("--model 'anthropic/claude-sonnet-4-5'"));
      assert.ok(piCmd.includes("--thinking 'high'"));

      const geminiCmd = buildShellCommand(
        { type: 'init', provider: 'gemini', projectPath: tmpDir },
        deps,
        tmpDir,
        { model: 'pro', reasoningEffort: 'high' },
      ).command;
      assert.ok(geminiCmd.includes("--model 'pro'"));
      assert.equal(geminiCmd.includes('--effort'), false);

      // Existing agent with no model/effort emits zero extra flags
      const legacyCodexCmd = buildShellCommand(
        { type: 'init', provider: 'codex', projectPath: tmpDir },
        deps,
        tmpDir,
      ).command;
      assert.equal(legacyCodexCmd.includes(' -m '), false);
      assert.equal(legacyCodexCmd.includes('model_reasoning_effort'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('wires resolved agent model & reasoningEffort into spawnManagedPtyEntry and blocks cross-provider leakage', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-pty-spawn-'));
    try {
      const spawnedCommands: string[] = [];
      const fakeSpawn = ((_file: string, args: string[]) => {
        spawnedCommands.push(args.join(' '));
        return {
          pid: 99999,
          onData: () => ({ dispose: () => undefined }),
          onExit: () => ({ dispose: () => undefined }),
          write: () => undefined,
          resize: () => undefined,
          kill: () => undefined,
        };
      }) as unknown as Parameters<typeof spawnManagedPtyEntry>[0]['dependencies']['spawnPty'];

      spawnManagedPtyEntry({
        ptyKey: 'v342-test-match',
        message: { type: 'init', provider: 'codex', projectPath: tmpDir },
        resolvedProjectPath: tmpDir,
        displayProjectPath: tmpDir,
        provider: 'codex',
        sessionId: null,
        resumeSessionId: '',
        colorScheme: null,
        isLoginCommand: false,
        ws: null,
        dependencies: {
          resolveProviderSessionId: (sid) => sid,
          resolveCodexCommandLine: () => null,
          spawnPty: fakeSpawn,
          resolveAgentForShell: () => ({
            id: 'mock-codex-agent',
            isCoordinator: false,
            provider: 'codex',
            model: 'gpt-6.3-astra',
            reasoningEffort: 'high',
          }),
        },
      });
      assert.ok(spawnedCommands[0]?.includes("-m 'gpt-6.3-astra'"));
      assert.ok(spawnedCommands[0]?.includes("-c 'model_reasoning_effort=high'"));

      // Mismatched provider MUST NOT leak codex's model/effort into claude PTY
      spawnManagedPtyEntry({
        ptyKey: 'v342-test-mismatch',
        message: { type: 'init', provider: 'claude', projectPath: tmpDir },
        resolvedProjectPath: tmpDir,
        displayProjectPath: tmpDir,
        provider: 'claude',
        sessionId: null,
        resumeSessionId: '',
        colorScheme: null,
        isLoginCommand: false,
        ws: null,
        dependencies: {
          resolveProviderSessionId: (sid) => sid,
          spawnPty: fakeSpawn,
          resolveAgentForShell: () => ({
            id: 'mock-codex-agent',
            isCoordinator: false,
            provider: 'codex',
            model: 'gpt-6.3-astra',
            reasoningEffort: 'high',
          }),
        },
      });
      assert.equal(spawnedCommands[1]?.includes('gpt-6.3-astra'), false);
      assert.equal(spawnedCommands[1]?.includes('--effort'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
