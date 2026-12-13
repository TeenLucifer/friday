import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import Database from 'better-sqlite3';
import express from 'express';

import { createAgentsRouter, createAgentsService } from '@/modules/agents/index.js';
import {
  createWorkbenchAgentsRepository,
  WORKBENCH_AGENTS_TABLES_SCHEMA_SQL,
  WORKBENCH_TASKS_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import {
  buildProviderModelLaunchArgs,
  clearAvailableProvidersCache,
  getProviderAdapter,
  probeAvailableProviders,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
} from '@/modules/providers/index.js';
import { stripAnsiAndSpinnerFrames } from '@/modules/providers/adapters/adapter.shared.js';

function listenEphemeral(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo | null;
      if (!addr) {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function makeFakeExecutable(dir: string, name: string, scriptBody: string): string {
  const fullPath = path.join(dir, name);
  fs.writeFileSync(fullPath, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return fullPath;
}

describe('FRIDAY v3.4.2 — 6-Provider Dynamic Model & Reasoning Effort Discovery, Launch Flags & Agent CRUD/Switch', () => {
  it('probes models & reasoning efforts across all 6 adapters (filtering hidden codex models, stripping ANSI/spinners, never leaking secrets)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-models-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(tmpDir, 'bin');
      const codexHome = path.join(homeDir, '.codex');
      const claudeDir = path.join(homeDir, '.claude');
      const geminiDir = path.join(homeDir, '.gemini');
      const opencodeDir = path.join(homeDir, '.config', 'opencode');
      for (const dir of [binDir, codexHome, claudeDir, geminiDir, opencodeDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // 1. Codex models_cache.json (visible + hidden entries)
      fs.writeFileSync(
        path.join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3-Astra',
              visibility: 'list',
              default_reasoning_level: 'medium',
              supported_reasoning_levels: [
                { effort: 'low', description: 'fast' },
                { effort: 'medium', description: 'balanced' },
                { effort: 'high', description: 'deep' },
                { effort: 'xhigh', description: 'max' },
              ],
            },
            {
              slug: 'gpt-reserve',
              display_name: 'GPT-Reserve',
              visibility: 'hide',
              default_reasoning_level: 'medium',
              supported_reasoning_levels: [{ effort: 'high' }],
            },
          ],
        }),
        'utf8',
      );

      // 2. Claude settings.json (with secret token that MUST NEVER appear in probe output)
      fs.writeFileSync(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify({
          env: {
            ANTHROPIC_AUTH_TOKEN: 'sk-top-secret-never-leak',
            ANTHROPIC_MODEL: 'deepseek-flash[1M]',
          },
        }),
        'utf8',
      );

      // 3. Gemini settings.json
      fs.writeFileSync(
        path.join(geminiDir, 'settings.json'),
        JSON.stringify({ model: { name: 'gemini-3-pro-preview' } }),
        'utf8',
      );

      // 4. OpenCode config
      fs.writeFileSync(
        path.join(opencodeDir, 'opencode.json'),
        JSON.stringify({ model: 'deepseek/deepseek-reasoner' }),
        'utf8',
      );

      if (process.platform !== 'win32') {
        makeFakeExecutable(binDir, 'codex', 'echo "codex-cli 0.177.3"');
        makeFakeExecutable(
          binDir,
          'claude',
          `if [ "$1" = "--help" ]; then
  echo "  --effort <level>   Effort level (low, medium, high, xhigh, max)"
  echo "  --model <model>    Alias e.g. 'fable', 'opus', or 'sonnet'"
else
  echo "2.1.280 (Claude Code)"
fi`,
        );
        makeFakeExecutable(
          binDir,
          'agy',
          `if [ "$1" = "models" ]; then
  printf "\\r⠋ Fetching available models...\\rgemini-4-neon-high\\tGemini 4 Neon (High)\\n"
  printf "gemini-pro-orchestrator\\tOrchestrator (Carbon)\\n"
elif [ "$1" = "--help" ]; then
  echo "  --effort  Reasoning effort (none|low|medium|high|xhigh|max)"
else
  echo "agy 1.2.3"
fi`,
        );
        makeFakeExecutable(
          binDir,
          'opencode',
          `if [ "$1" = "models" ]; then
  echo "anthropic/claude-sonnet-4-5"
  echo "openai/gpt-5.1"
else
  echo "opencode 1.2.3"
fi`,
        );
        makeFakeExecutable(
          binDir,
          'pi',
          `if [ "$1" = "--list-models" ]; then
  echo "PROVIDER   MODEL"
  echo "--------   -----"
  echo "anthropic  claude-sonnet-4-5"
  echo "openai/gpt-5.1"
elif [ "$1" = "--help" ]; then
  echo "  --thinking <level>  Thinking level (off, minimal, low, medium, high, xhigh)"
else
  echo "pi-coding-agent 0.55.1"
fi`,
        );
        makeFakeExecutable(binDir, 'gemini', 'echo "0.24.0"');

        const result = await probeAvailableProviders({
          env: {
            PATH: binDir,
            HOME: homeDir,
            CODEX_HOME: codexHome,
            CLAUDE_CONFIG_DIR: claudeDir,
            GEMINI_CLI_HOME: homeDir,
            XDG_CONFIG_HOME: path.join(homeDir, '.config'),
          },
          homeDir,
          platform: 'linux',
        });

        assert.equal(result.providers.length, 6);
        assert.equal(JSON.stringify(result).includes('sk-top-secret-never-leak'), false);

        const byId = new Map(result.providers.map((p) => [p.provider, p]));

        // Codex
        const codex = byId.get('codex')!;
        assert.equal(codex.installed, true);
        assert.deepEqual(codex.models, [
          {
            id: 'gpt-6.3-astra',
            label: 'GPT-6.3-Astra',
            defaultReasoningEffort: 'medium',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          },
        ]);

        // Claude: strictly returns ONLY models found in local settings.json (no fabricated presets)
        const claude = byId.get('claude')!;
        assert.deepEqual(claude.models, [
          {
            id: 'deepseek-flash[1M]',
            label: 'deepseek-flash[1M]',
            supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          },
        ]);

        // AGY
        const agy = byId.get('agy')!;
        const agyBaked = agy.models?.find((m) => m.id === 'gemini-4-neon-high');
        const agyOpen = agy.models?.find((m) => m.id === 'gemini-pro-orchestrator');
        assert.equal(agyBaked?.label, 'Gemini 4 Neon (High)');
        assert.equal(agyBaked?.supportedReasoningEfforts, undefined);
        assert.equal(agyOpen?.label, 'Orchestrator (Carbon)');
        assert.deepEqual(agyOpen?.supportedReasoningEfforts, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);

        // OpenCode
        const opencode = byId.get('opencode')!;
        assert.deepEqual(
          opencode.models?.map((m) => m.id),
          ['deepseek/deepseek-reasoner', 'anthropic/claude-sonnet-4-5', 'openai/gpt-5.1'],
        );
        assert.equal(opencode.models?.[0]?.supportedReasoningEfforts, undefined);

        // Pi
        const pi = byId.get('pi')!;
        assert.deepEqual(
          pi.models?.map((m) => m.id),
          ['anthropic/claude-sonnet-4-5', 'openai/gpt-5.1'],
        );
        assert.deepEqual(pi.models?.[0]?.supportedReasoningEfforts, [
          'off',
          'minimal',
          'low',
          'medium',
          'high',
          'xhigh',
        ]);

        // Gemini: strictly returns ONLY models found in ~/.gemini/settings.json (no fabricated aliases)
        const gemini = byId.get('gemini')!;
        assert.deepEqual(gemini.models, [
          {
            id: 'gemini-3-pro-preview',
            label: 'gemini-3-pro-preview',
          },
        ]);

        // v3.5.1 regression: adapters NEVER fabricate fallback effort enums or preset aliases
        // when CLI --help omits level enumerations or local settings.json is empty/absent.
        const emptyHome = path.join(tmpDir, 'empty-home');
        const sparseBinDir = path.join(tmpDir, 'sparse-bin');
        fs.mkdirSync(emptyHome, { recursive: true });
        fs.mkdirSync(sparseBinDir, { recursive: true });
        const sparseClaudeBin = makeFakeExecutable(
          sparseBinDir,
          'claude',
          `if [ "$1" = "--help" ]; then
  echo "  --effort <level>         Set effort"
  echo "  --output-format <type>   Output (text, json)"
else
  echo "2.1.280 (Claude Code)"
fi`,
        );
        const wrappedClaudeBin = makeFakeExecutable(
          sparseBinDir,
          'claude-wrapped',
          `if [ "$1" = "--help" ]; then
  echo "  --effort <level>         Effort level for the current session"
  echo "                           (low, medium, high)"
  echo "  --output-format <type>   Output (text, json)"
else
  echo "2.1.280 (Claude Code)"
fi`,
        );
        const sparsePiBin = makeFakeExecutable(
          sparseBinDir,
          'pi',
          `if [ "$1" = "--list-models" ]; then
  echo "custom/my-model"
elif [ "$1" = "--help" ]; then
  echo "  --thinking <level>       Configure thinking budget"
  echo "  --verbosity <level>      Log verbosity (low, high)"
else
  echo "pi-coding-agent 0.55.1"
fi`,
        );
        const claudeCustomOnly = await getProviderAdapter('claude')!.probeModels!({
          binaryPath: sparseClaudeBin,
          env: { CLAUDE_CONFIG_DIR: claudeDir },
          homeDir,
          platform: 'linux',
        });
        assert.deepEqual(claudeCustomOnly, [
          { id: 'deepseek-flash[1M]', label: 'deepseek-flash[1M]' },
        ]);

        // Wrapped continuation line belonging to --effort itself is still parsed accurately
        const claudeWrapped = await getProviderAdapter('claude')!.probeModels!({
          binaryPath: wrappedClaudeBin,
          env: { CLAUDE_CONFIG_DIR: claudeDir },
          homeDir,
          platform: 'linux',
        });
        assert.deepEqual(claudeWrapped, [
          {
            id: 'deepseek-flash[1M]',
            label: 'deepseek-flash[1M]',
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          },
        ]);

        const claudeEmpty = await getProviderAdapter('claude')!.probeModels!({
          binaryPath: sparseClaudeBin,
          env: { HOME: emptyHome },
          homeDir: emptyHome,
          platform: 'linux',
        });
        assert.deepEqual(claudeEmpty, []);

        const geminiEmpty = await getProviderAdapter('gemini')!.probeModels!({
          env: { GEMINI_CLI_HOME: emptyHome },
          homeDir: emptyHome,
          platform: 'linux',
        });
        assert.deepEqual(geminiEmpty, []);

        const piNoEnum = await getProviderAdapter('pi')!.probeModels!({
          binaryPath: sparsePiBin,
          env: { HOME: emptyHome },
          homeDir: emptyHome,
          platform: 'linux',
        });
        assert.deepEqual(piNoEnum, [
          { id: 'custom/my-model', label: 'custom/my-model' },
        ]);

        // v3.5.1 regression: Windows CRLF line endings must NOT be treated as inline CR spinner overwrites.
        assert.equal(stripAnsiAndSpinnerFrames('spinner\rmodel-1\r\nmodel-2\r\n'), 'model-1\nmodel-2\n');

        const crlfAgyBin = makeFakeExecutable(
          sparseBinDir,
          'agy-crlf',
          `if [ "$1" = "models" ]; then
  printf "spinner\\rmodel-1\\r\\nmodel-2\\r\\n"
elif [ "$1" = "--help" ]; then
  printf "  --effort  Reasoning effort (low|medium|high)\\r\\n"
else
  printf "agy 1.2.3\\r\\n"
fi`,
        );
        const crlfClaudeBin = makeFakeExecutable(
          sparseBinDir,
          'claude-crlf',
          `if [ "$1" = "--help" ]; then
  printf "  --effort <level>  Effort (low, medium, high)\\r\\n"
else
  printf "2.1.280 (Claude Code)\\r\\n"
fi`,
        );
        const crlfPiBin = makeFakeExecutable(
          sparseBinDir,
          'pi-crlf',
          `if [ "$1" = "--list-models" ]; then
  printf "spinner\\rprovider-a/model-1\\r\\nprovider-b/model-2\\r\\n"
elif [ "$1" = "--help" ]; then
  printf "  --thinking <level>  Thinking (low, high)\\r\\n"
else
  printf "pi-coding-agent 0.55.1\\r\\n"
fi`,
        );

        const agyCrlf = await getProviderAdapter('agy')!.probeModels!({
          binaryPath: crlfAgyBin,
          env: { HOME: emptyHome },
          homeDir: emptyHome,
          platform: 'linux',
        });
        assert.deepEqual(agyCrlf, [
          { id: 'model-1', label: 'model-1', supportedReasoningEfforts: ['low', 'medium', 'high'] },
          { id: 'model-2', label: 'model-2', supportedReasoningEfforts: ['low', 'medium', 'high'] },
        ]);

        const claudeCrlf = await getProviderAdapter('claude')!.probeModels!({
          binaryPath: crlfClaudeBin,
          env: { CLAUDE_CONFIG_DIR: claudeDir },
          homeDir,
          platform: 'linux',
        });
        assert.deepEqual(claudeCrlf, [
          {
            id: 'deepseek-flash[1M]',
            label: 'deepseek-flash[1M]',
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          },
        ]);

        const piCrlf = await getProviderAdapter('pi')!.probeModels!({
          binaryPath: crlfPiBin,
          env: { HOME: emptyHome },
          homeDir: emptyHome,
          platform: 'linux',
        });
        assert.deepEqual(piCrlf, [
          { id: 'provider-a/model-1', label: 'provider-a/model-1', supportedReasoningEfforts: ['low', 'high'] },
          { id: 'provider-b/model-2', label: 'provider-b/model-2', supportedReasoningEfforts: ['low', 'high'] },
        ]);
      }

      // Codex config.toml fallback when models_cache.json is missing
      fs.unlinkSync(path.join(codexHome, 'models_cache.json'));
      fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-6.2-sol"\n', 'utf8');
      const fallbackModels = await getProviderAdapter('codex')!.probeModels!({
        env: { CODEX_HOME: codexHome },
        homeDir,
      });
      assert.deepEqual(fallbackModels, [{ id: 'gpt-6.2-sol', label: 'gpt-6.2-sol' }]);
    } finally {
      clearAvailableProvidersCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('sanitizes model/effort inputs and emits verified launch flags across all 6 provider adapters', () => {
    // Injection defense
    assert.equal(sanitizeSafeModelId('--dangerously-skip-permissions'), null);
    assert.equal(sanitizeSafeModelId('gpt-6; rm -rf /'), null);
    assert.equal(sanitizeSafeModelId('gpt-6\nwhoami'), null);
    assert.equal(sanitizeSafeModelId('deepseek-flash[1M]'), 'deepseek-flash[1M]');
    assert.equal(sanitizeSafeReasoningEffort('--invalid'), null);
    assert.equal(sanitizeSafeReasoningEffort('HIGH'), 'high');

    // Verified per-provider CLI flags
    assert.deepEqual(
      buildProviderModelLaunchArgs('codex', { model: 'gpt-6.3-astra', reasoningEffort: 'high' }),
      ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort=high'],
    );
    assert.deepEqual(
      buildProviderModelLaunchArgs('claude', { model: 'opus', reasoningEffort: 'xhigh' }),
      ['--model', 'opus', '--effort', 'xhigh'],
    );
    assert.deepEqual(
      buildProviderModelLaunchArgs('agy', { model: 'gemini-pro-orchestrator', reasoningEffort: 'high' }),
      ['--model', 'gemini-pro-orchestrator', '--effort', 'high'],
    );
    assert.deepEqual(
      buildProviderModelLaunchArgs('opencode', { model: 'anthropic/claude-sonnet-4-5', reasoningEffort: 'high' }),
      ['--model', 'anthropic/claude-sonnet-4-5'],
    );
    assert.deepEqual(
      buildProviderModelLaunchArgs('pi', { model: 'anthropic/claude-sonnet-4-5', reasoningEffort: 'medium' }),
      ['--model', 'anthropic/claude-sonnet-4-5', '--thinking', 'medium'],
    );
    assert.deepEqual(
      buildProviderModelLaunchArgs('gemini', { model: 'pro', reasoningEffort: 'high' }),
      ['--model', 'pro'],
    );

    for (const provider of ['codex', 'claude', 'agy', 'opencode', 'pi', 'gemini'] as const) {
      assert.deepEqual(buildProviderModelLaunchArgs(provider, { model: null, reasoningEffort: null }), []);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-launch-'));
    try {
      const baseCtx = {
        agentId: 'test-agent',
        isCoordinator: false,
        actorToken: 'fmat1.test.token',
        dispatchToken: 'dispatch-secret',
        serverPort: 3001,
        cwd: tmpDir,
        workspaceDir: tmpDir,
        platform: 'darwin' as const,
        dataDir: tmpDir,
        homeDir: tmpDir,
      };

      const codexSpec = getProviderAdapter('codex')!.buildLaunchSpec({
        ...baseCtx,
        model: 'gpt-6.3-astra',
        reasoningEffort: 'xhigh',
      });
      assert.ok(codexSpec.args.includes('-m'));
      assert.ok(codexSpec.args.includes('gpt-6.3-astra'));
      assert.ok(codexSpec.args.includes('model_reasoning_effort=xhigh'));

      const claudeSpec = getProviderAdapter('claude')!.buildLaunchSpec({
        ...baseCtx,
        model: 'sonnet',
        reasoningEffort: 'high',
      });
      assert.ok(claudeSpec.args.includes('--model'));
      assert.ok(claudeSpec.args.includes('sonnet'));
      assert.ok(claudeSpec.args.includes('--effort'));
      assert.ok(claudeSpec.args.includes('high'));

      const agySpec = getProviderAdapter('agy')!.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-pro-orchestrator',
        reasoningEffort: 'high',
      });
      assert.ok(agySpec.args.includes('--model'));
      assert.ok(agySpec.args.includes('--effort'));

      const opencodeSpec = getProviderAdapter('opencode')!.buildLaunchSpec({
        ...baseCtx,
        model: 'openai/gpt-5.1',
        reasoningEffort: 'high',
      });
      assert.ok(opencodeSpec.args.includes('--model'));
      assert.equal(opencodeSpec.args.includes('--effort'), false);

      const piSpec = getProviderAdapter('pi')!.buildLaunchSpec({
        ...baseCtx,
        model: 'anthropic/claude-sonnet-4-5',
        reasoningEffort: 'low',
      });
      assert.ok(piSpec.args.includes('--model'));
      assert.ok(piSpec.args.includes('--thinking'));
      assert.ok(piSpec.args.includes('low'));

      const geminiSpec = getProviderAdapter('gemini')!.buildLaunchSpec({
        ...baseCtx,
        model: 'pro',
        reasoningEffort: 'high',
      });
      assert.ok(geminiSpec.args.includes('--model'));
      assert.equal(geminiSpec.args.includes('--effort'), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('persists model/reasoningEffort across agent CRUD and automatically clears stale values on provider switch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-agents-'));
    const dbPath = path.join(tmpDir, 'test.db');
    const db = new Database(dbPath);
    try {
      db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
      db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
      const repo = createWorkbenchAgentsRepository(() => db);

      const service = createAgentsService({
        nodeId: 'node-self',
        nodeName: 'Test Mac',
        workbenchRoot: tmpDir,
        agentsRepository: repo,
        isProviderInstalled: () => true,
        stopManagedPtysForAgent: async () => ({ stoppedCount: 0, ptyKeys: [] }),
        switchFlushDelayMs: 0,
      });

      const app = express();
      app.use(express.json());
      app.use('/api/agents', createAgentsRouter(service));
      const server = http.createServer(app);
      const port = await listenEphemeral(server);

      try {
        // 1. POST /api/agents with model & reasoningEffort
        const createRes = await fetch(`http://127.0.0.1:${port}/api/agents`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: 'codex-model-worker',
            name: '模型专员',
            isCoordinator: false,
            provider: 'codex',
            model: 'gpt-6.3-astra',
            reasoningEffort: 'high',
          }),
        });
        assert.equal(createRes.status, 201);
        const createdBody = (await createRes.json()) as {
          agent: { id: string; provider: string; model: string | null; reasoningEffort: string | null };
        };
        assert.equal(createdBody.agent.model, 'gpt-6.3-astra');
        assert.equal(createdBody.agent.reasoningEffort, 'high');

        // Reload via GET (persists across reads/restarts)
        const getRes = await fetch(`http://127.0.0.1:${port}/api/agents/codex-model-worker`);
        assert.equal(getRes.status, 200);
        const got = (await getRes.json()) as {
          agent: { model: string | null; reasoningEffort: string | null };
        };
        assert.equal(got.agent.model, 'gpt-6.3-astra');
        assert.equal(got.agent.reasoningEffort, 'high');

        // 2. Reject invalid flag-injection model via 400
        const badRes = await fetch(`http://127.0.0.1:${port}/api/agents/codex-model-worker`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: '--evil-flag' }),
        });
        assert.equal(badRes.status, 400);

        // 3. Switch provider WITHOUT model/reasoningEffort -> MUST auto-clear old values to null
        const switchClearRes = await fetch(
          `http://127.0.0.1:${port}/api/agents/codex-model-worker/switch-provider`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ targetProvider: 'claude', generateHandoff: false }),
          },
        );
        assert.equal(switchClearRes.status, 200);
        const switchedClear = (await switchClearRes.json()) as {
          agent: { provider: string; model: string | null; reasoningEffort: string | null };
        };
        assert.equal(switchedClear.agent.provider, 'claude');
        assert.equal(switchedClear.agent.model, null);
        assert.equal(switchedClear.agent.reasoningEffort, null);

        // 4. Switch provider WITH explicit new model + effort -> persists both
        const switchWithModelRes = await fetch(
          `http://127.0.0.1:${port}/api/agents/codex-model-worker/switch-provider`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targetProvider: 'codex',
              model: 'gpt-6.2-sol',
              reasoningEffort: 'xhigh',
              generateHandoff: false,
            }),
          },
        );
        assert.equal(switchWithModelRes.status, 200);
        const switchedWithModel = (await switchWithModelRes.json()) as {
          agent: { provider: string; model: string | null; reasoningEffort: string | null };
        };
        assert.equal(switchedWithModel.agent.provider, 'codex');
        assert.equal(switchedWithModel.agent.model, 'gpt-6.2-sol');
        assert.equal(switchedWithModel.agent.reasoningEffort, 'xhigh');

        // 5. Switch provider WITH new model ONLY -> clears stale reasoningEffort to null
        const switchModelOnlyRes = await fetch(
          `http://127.0.0.1:${port}/api/agents/codex-model-worker/switch-provider`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              targetProvider: 'agy',
              model: 'gemini-4-neon-high',
              generateHandoff: false,
            }),
          },
        );
        assert.equal(switchModelOnlyRes.status, 200);
        const switchedModelOnly = (await switchModelOnlyRes.json()) as {
          agent: { provider: string; model: string | null; reasoningEffort: string | null };
        };
        assert.equal(switchedModelOnly.agent.provider, 'agy');
        assert.equal(switchedModelOnly.agent.model, 'gemini-4-neon-high');
        assert.equal(switchedModelOnly.agent.reasoningEffort, null);

        // 6. PATCH changing provider without model/effort also clears stale values
        const patchProviderRes = await fetch(`http://127.0.0.1:${port}/api/agents/codex-model-worker`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ provider: 'claude' }),
        });
        assert.equal(patchProviderRes.status, 200);
        const patched = (await patchProviderRes.json()) as {
          agent: { provider: string; model: string | null; reasoningEffort: string | null };
        };
        assert.equal(patched.agent.provider, 'claude');
        assert.equal(patched.agent.model, null);
        assert.equal(patched.agent.reasoningEffort, null);
      } finally {
        await closeServer(server);
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
