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
  AgyProviderAdapter,
  buildProviderModelLaunchArgs,
  clearAvailableProvidersCache,
  getProviderAdapter,
  probeAvailableProviders,
  sanitizeSafeModelId,
  sanitizeSafeReasoningEffort,
} from '@/modules/providers/index.js';
import {
  clearAgyVariantCatalogCache,
  stripAnsiAndSpinnerFrames,
} from '@/modules/providers/adapters/adapter.shared.js';
import type { ManagedPtyStatusSnapshot } from '@/modules/websocket/index.js';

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

        // AGY: suffixed variants aggregate into base family while non-suffixed models keep --help efforts
        const agy = byId.get('agy')!;
        const agyAggregated = agy.models?.find((m) => m.id === 'gemini-4-neon');
        const agyOpen = agy.models?.find((m) => m.id === 'gemini-pro-orchestrator');
        assert.equal(agyAggregated?.label, 'Gemini 4 Neon');
        assert.equal(agyAggregated?.defaultReasoningEffort, 'high');
        assert.deepEqual(agyAggregated?.supportedReasoningEfforts, ['high']);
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

  it('probes real defaultModel & defaultReasoningEffort across all 6 adapters and forwards them via /api/agents/available-providers without leaking secrets', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-defaults-'));
    const dbPath = path.join(tmpDir, 'defaults-test.db');
    const db = new Database(dbPath);
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(tmpDir, 'bin');
      const codexHome = path.join(homeDir, '.codex');
      const claudeDir = path.join(homeDir, '.claude');
      const agyDir = path.join(homeDir, '.gemini', 'antigravity-cli');
      const geminiDir = path.join(homeDir, '.gemini');
      const piDir = path.join(homeDir, '.pi', 'agent');
      const opencodeDir = path.join(homeDir, '.config', 'opencode');
      for (const dir of [binDir, codexHome, claudeDir, agyDir, geminiDir, piDir, opencodeDir]) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // 1. Codex: config.toml overrides models_cache.json, and ignores [subtable] model keys
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        [
          'model = "gpt-6.3-astra"',
          'model_reasoning_effort = "xhigh"',
          '',
          '[profiles.other]',
          'model = "should-not-win"',
          'model_reasoning_effort = "low"',
        ].join('\n'),
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3-Astra',
              visibility: 'list',
              default_reasoning_level: 'medium',
              supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
            },
          ],
        }),
        'utf8',
      );

      // 2. Claude: settings.json env.ANTHROPIC_MODEL + effortLevel + secret that MUST NEVER leak
      fs.writeFileSync(
        path.join(claudeDir, 'settings.json'),
        JSON.stringify({
          effortLevel: 'max',
          env: {
            ANTHROPIC_AUTH_TOKEN: 'sk-claude-secret-do-not-leak',
            ANTHROPIC_MODEL: 'deepseek-flash',
          },
        }),
        'utf8',
      );

      // 3. AGY: settings.json explicit model + effort + gateway secret that MUST NEVER leak
      fs.writeFileSync(
        path.join(agyDir, 'settings.json'),
        JSON.stringify({
          model: 'claude-opus-4-6-thinking',
          effort: 'high',
          gateway: { enabled: true, apiKey: 'sk-agy-secret-do-not-leak', url: 'https://example.invalid' },
        }),
        'utf8',
      );

      // 4. Pi: settings.json defaultProvider + defaultModel + defaultThinkingLevel
      fs.writeFileSync(
        path.join(piDir, 'settings.json'),
        JSON.stringify({
          defaultProvider: 'anthropic',
          defaultModel: 'claude-sonnet-4-5',
          defaultThinkingLevel: 'high',
        }),
        'utf8',
      );

      // 5. OpenCode: JSONC config with model
      fs.writeFileSync(
        path.join(opencodeDir, 'opencode.jsonc'),
        '// user default\n{\n  "model": "deepseek/deepseek-reasoner",\n}\n',
        'utf8',
      );

      // 6. Gemini: ~/.gemini/settings.json model object
      fs.writeFileSync(
        path.join(geminiDir, 'settings.json'),
        JSON.stringify({ model: { name: 'gemini-3-pro-preview' } }),
        'utf8',
      );

      makeFakeExecutable(binDir, 'codex', 'echo "codex-cli 0.177.4"');
      makeFakeExecutable(
        binDir,
        'claude',
        `if [ "$1" = "--help" ]; then
  echo "  --effort <level>   Effort level (low, medium, high, max)"
else
  echo "2.1.346 (Claude Code)"
fi`,
      );
      makeFakeExecutable(
        binDir,
        'agy',
        `if [ "$1" = "models" ]; then
  printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"
  printf "claude-opus-4-6-thinking\\tClaude Opus 4.6 Thinking\\n"
elif [ "$1" = "--help" ]; then
  echo "  --effort  Reasoning effort (none|low|medium|high|xhigh|max)"
else
  echo "agy 1.5.30"
fi`,
      );
      makeFakeExecutable(
        binDir,
        'opencode',
        `if [ "$1" = "models" ]; then
  echo "deepseek/deepseek-reasoner"
else
  echo "opencode 1.2.3"
fi`,
      );
      makeFakeExecutable(
        binDir,
        'pi',
        `if [ "$1" = "--list-models" ]; then
  echo "anthropic/claude-sonnet-4-5"
elif [ "$1" = "--help" ]; then
  echo "  --thinking <level>  Thinking level (off, minimal, low, medium, high, xhigh)"
else
  echo "pi-coding-agent 0.55.1"
fi`,
      );
      makeFakeExecutable(binDir, 'gemini', 'echo "0.24.0"');

      const testEnv: NodeJS.ProcessEnv = {
        PATH: binDir,
        HOME: homeDir,
        CODEX_HOME: codexHome,
        CLAUDE_CONFIG_DIR: claudeDir,
        ANTIGRAVITY_CLI_DIR: agyDir,
        PI_CODING_AGENT_DIR: piDir,
        GEMINI_CLI_HOME: homeDir,
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
      };

      const probed = await probeAvailableProviders({
        env: testEnv,
        homeDir,
        platform: 'linux',
      });

      const serialized = JSON.stringify(probed);
      assert.equal(serialized.includes('sk-claude-secret-do-not-leak'), false);
      assert.equal(serialized.includes('sk-agy-secret-do-not-leak'), false);

      const byId = new Map(probed.providers.map((p) => [p.provider, p]));
      assert.equal(byId.get('codex')?.defaultModel, 'gpt-6.3-astra');
      assert.equal(byId.get('codex')?.defaultReasoningEffort, 'xhigh');

      assert.equal(byId.get('claude')?.defaultModel, 'deepseek-flash');
      assert.equal(byId.get('claude')?.defaultReasoningEffort, 'max');

      assert.equal(byId.get('agy')?.defaultModel, 'claude-opus-4-6-thinking');
      assert.equal(byId.get('agy')?.defaultReasoningEffort, 'high');

      assert.equal(byId.get('pi')?.defaultModel, 'anthropic/claude-sonnet-4-5');
      assert.equal(byId.get('pi')?.defaultReasoningEffort, 'high');

      assert.equal(byId.get('opencode')?.defaultModel, 'deepseek/deepseek-reasoner');
      assert.equal(byId.get('opencode')?.defaultReasoningEffort, null);

      assert.equal(byId.get('gemini')?.defaultModel, 'gemini-3-pro-preview');
      assert.equal(byId.get('gemini')?.defaultReasoningEffort, null);

      // Verify /api/agents/available-providers exposes defaultModel & defaultReasoningEffort cleanly
      db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
      db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
      const repo = createWorkbenchAgentsRepository(() => db);
      const service = createAgentsService({
        nodeId: 'node-self',
        nodeName: 'Defaults Test Node',
        workbenchRoot: tmpDir,
        agentsRepository: repo,
        probeProviders: async () => probed,
      });

      const app = express();
      app.use(express.json());
      app.use('/api/agents', createAgentsRouter(service));
      const server = http.createServer(app);
      const port = await listenEphemeral(server);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/agents/available-providers`);
        assert.equal(res.status, 200);
        const body = (await res.json()) as {
          providers: Array<{
            id: string;
            defaultModel?: string | null;
            defaultReasoningEffort?: string | null;
          }>;
        };
        const apiById = new Map(body.providers.map((p) => [p.id, p]));
        assert.equal(apiById.get('codex')?.defaultModel, 'gpt-6.3-astra');
        assert.equal(apiById.get('codex')?.defaultReasoningEffort, 'xhigh');
        assert.equal(apiById.get('claude')?.defaultModel, 'deepseek-flash');
        assert.equal(apiById.get('claude')?.defaultReasoningEffort, 'max');
        assert.equal(apiById.get('agy')?.defaultModel, 'claude-opus-4-6-thinking');
        assert.equal(apiById.get('agy')?.defaultReasoningEffort, 'high');
        assert.equal(apiById.get('pi')?.defaultModel, 'anthropic/claude-sonnet-4-5');
        assert.equal(apiById.get('pi')?.defaultReasoningEffort, 'high');
        assert.equal(apiById.get('opencode')?.defaultModel, 'deepseek/deepseek-reasoner');
        assert.equal(apiById.get('opencode')?.defaultReasoningEffort, null);
        assert.equal(apiById.get('gemini')?.defaultModel, 'gemini-3-pro-preview');
        assert.equal(apiById.get('gemini')?.defaultReasoningEffort, null);
      } finally {
        await closeServer(server);
      }

      // Fallback checks:
      // 1) Codex missing config.toml falls back to models_cache.json first item + default_reasoning_level
      fs.unlinkSync(path.join(codexHome, 'config.toml'));
      const codexFallback = await getProviderAdapter('codex')!.probeDefaults!({
        env: testEnv,
        homeDir,
      });
      assert.deepEqual(codexFallback, {
        defaultModel: 'gpt-6.3-astra',
        defaultReasoningEffort: 'medium',
        defaultServiceTier: null,
      });

      // 2) AGY missing settings.json falls back to `agy models` first aggregated family + default tier
      fs.unlinkSync(path.join(agyDir, 'settings.json'));
      const agyFallback = await getProviderAdapter('agy')!.probeDefaults!({
        binaryPath: path.join(binDir, 'agy'),
        env: testEnv,
        homeDir,
        platform: 'linux',
      });
      assert.deepEqual(agyFallback, {
        defaultModel: 'gemini-4-neon',
        defaultReasoningEffort: 'high',
      });

      // 3) Empty home returns nulls across config-driven adapters (never fabricates defaults)
      const emptyHome = path.join(tmpDir, 'empty-home');
      fs.mkdirSync(emptyHome, { recursive: true });
      const emptyEnv: NodeJS.ProcessEnv = { HOME: emptyHome, XDG_CONFIG_HOME: path.join(emptyHome, '.config') };
      const codexEmpty = await getProviderAdapter('codex')!.probeDefaults!({ env: emptyEnv, homeDir: emptyHome });
      assert.deepEqual(codexEmpty, { defaultModel: null, defaultReasoningEffort: null, defaultServiceTier: null });
      for (const id of ['claude', 'pi', 'opencode', 'gemini'] as const) {
        const res = await getProviderAdapter(id)!.probeDefaults!({ env: emptyEnv, homeDir: emptyHome });
        assert.deepEqual(res, { defaultModel: null, defaultReasoningEffort: null }, `${id} empty defaults`);
      }
    } finally {
      clearAvailableProvidersCache();
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks busy PATCH runtime config changes with 409 AGENT_BUSY and recycles idle PTY while preserving sessionId', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-busy-guard-'));
    const dbPath = path.join(tmpDir, 'busy-guard.db');
    const db = new Database(dbPath);
    try {
      db.exec(WORKBENCH_TASKS_TABLES_SCHEMA_SQL);
      db.exec(WORKBENCH_AGENTS_TABLES_SCHEMA_SQL);
      const repo = createWorkbenchAgentsRepository(() => db);

      let liveSnapshots: ManagedPtyStatusSnapshot[] = [];
      const stopCalls: Array<{ agentId: string; sessionId?: string | null; provider?: string | null }> = [];
      const makeSnapshot = (overrides: Partial<ManagedPtyStatusSnapshot>): ManagedPtyStatusSnapshot => ({
        taskId: null,
        agentId: 'codex-guard-worker',
        provider: 'codex',
        sessionId: 'sess-guard-1',
        ptyKey: 'codex::sess-guard-1',
        cwd: tmpDir,
        alive: true,
        attachedClients: 0,
        busy: false,
        state: 'idle',
        turnCompleted: true,
        recentOutput: '',
        lastOutputAt: null,
        lastDispatchedAt: null,
        userTypingActive: false,
        externalLockDetected: false,
        agySummary: null,
        ...overrides,
      });

      const service = createAgentsService({
        nodeId: 'node-self',
        nodeName: 'Guard Test Node',
        workbenchRoot: tmpDir,
        agentsRepository: repo,
        isProviderInstalled: () => true,
        listAllPtySnapshots: () => liveSnapshots,
        stopManagedPtysForAgent: async (input) => {
          stopCalls.push(input);
          liveSnapshots = liveSnapshots.map((s) => ({ ...s, alive: false, busy: false, state: 'exited' }));
          return { stoppedCount: 1, ptyKeys: ['codex::sess-guard-1'] };
        },
        switchFlushDelayMs: 0,
      });

      await service.createAgent({
        id: 'codex-guard-worker',
        name: '守门专员',
        isCoordinator: false,
        provider: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'medium',
        sessionId: 'sess-guard-1',
        skipSessionBootstrap: true,
      });

      const app = express();
      app.use(express.json());
      app.use('/api/agents', createAgentsRouter(service));
      const server = http.createServer(app);
      const port = await listenEphemeral(server);

      const patchAgent = (body: Record<string, unknown>) =>
        fetch(`http://127.0.0.1:${port}/api/agents/codex-guard-worker`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });

      try {
        // 1. Busy state: changing model, reasoningEffort, or provider returns 409 AGENT_BUSY and never stops PTY
        liveSnapshots = [makeSnapshot({ alive: true, busy: true, state: 'running' })];
        for (const payload of [
          { model: 'gpt-6.2-sol' },
          { reasoningEffort: 'xhigh' },
          { provider: 'claude' },
        ]) {
          const res = await patchAgent(payload);
          assert.equal(res.status, 409);
          const body = (await res.json()) as { code: string; busy?: boolean; message?: string };
          assert.equal(body.code, 'AGENT_BUSY');
          assert.equal(body.busy, true);
          assert.equal(body.message, '该员工正在处理任务，完成后再切换模型或档位');
        }
        assert.equal(stopCalls.length, 0);
        assert.equal(repo.getAgent('codex-guard-worker')?.model, 'gpt-6.3-astra');
        assert.equal(repo.getAgent('codex-guard-worker')?.reasoningEffort, 'medium');
        assert.equal(repo.getAgent('codex-guard-worker')?.provider, 'codex');

        // 2. Busy state via sessionId match alone (even without agentId on PTY snapshot) is also blocked
        liveSnapshots = [makeSnapshot({ agentId: null, alive: true, busy: true, state: 'running' })];
        const sessionBusyRes = await patchAgent({ reasoningEffort: 'high' });
        assert.equal(sessionBusyRes.status, 409);
        assert.equal(((await sessionBusyRes.json()) as { code: string }).code, 'AGENT_BUSY');
        assert.equal(stopCalls.length, 0);

        // 3. Busy state still allows non-runtime updates (name, everstone) and no-op model/effort payloads
        liveSnapshots = [makeSnapshot({ alive: true, busy: true, state: 'running' })];
        const metaRes = await patchAgent({ name: '守门专员改名', everstone: true });
        assert.equal(metaRes.status, 200);
        assert.equal(((await metaRes.json()) as { agent: { name: string } }).agent.name, '守门专员改名');
        const noopRes = await patchAgent({ model: 'gpt-6.3-astra', reasoningEffort: 'medium' });
        assert.equal(noopRes.status, 200);
        assert.equal(stopCalls.length, 0);

        // 4. Idle alive PTY: same-provider effort change preserves sessionId and gracefully recycles idle PTY
        liveSnapshots = [makeSnapshot({ alive: true, busy: false, state: 'idle' })];
        const idleEffortRes = await patchAgent({ reasoningEffort: 'xhigh' });
        assert.equal(idleEffortRes.status, 200);
        const idleEffortBody = (await idleEffortRes.json()) as {
          agent: { model: string | null; reasoningEffort: string | null; sessionId: string | null };
        };
        assert.equal(idleEffortBody.agent.model, 'gpt-6.3-astra');
        assert.equal(idleEffortBody.agent.reasoningEffort, 'xhigh');
        assert.equal(idleEffortBody.agent.sessionId, 'sess-guard-1');
        assert.equal(stopCalls.length, 1);
        assert.deepEqual(stopCalls[0], {
          agentId: 'codex-guard-worker',
          sessionId: 'sess-guard-1',
          provider: 'codex',
          closeReason: 'runtime_config_updated',
        });

        // 5. Already-exited PTY: model change persists and preserves sessionId without redundant stop call
        const idleModelRes = await patchAgent({ model: 'gpt-6.2-sol' });
        assert.equal(idleModelRes.status, 200);
        const idleModelBody = (await idleModelRes.json()) as {
          agent: { model: string | null; sessionId: string | null };
        };
        assert.equal(idleModelBody.agent.model, 'gpt-6.2-sol');
        assert.equal(idleModelBody.agent.sessionId, 'sess-guard-1');
        assert.equal(stopCalls.length, 1);
      } finally {
        await closeServer(server);
      }
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('aggregates AGY suffixed variant families, splits defaults, and reconstructs warm/cold CLI launch flags accurately', async () => {
    if (process.platform === 'win32') return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v342-agy-family-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(tmpDir, 'bin');
      const agyDir = path.join(homeDir, '.gemini', 'antigravity-cli');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(agyDir, { recursive: true });

      const agyBin = makeFakeExecutable(
        binDir,
        'agy',
        `if [ "$1" = "models" ]; then
  printf "Fetching available models...\\n"
  printf "gemini-4-neon-high\\tGemini 4 Neon (High)\\n"
  printf "gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\n"
  printf "gemini-4-neon-medium\\tGemini 4 Neon (Medium)\\n"
  printf "gemini-4-neon-low\\tGemini 4 Neon (Low)\\n"
  printf "gemini-4-carbon-medium\\tGemini 4 Carbon (Medium)\\n"
  printf "gemini-4-carbon-high\\tGemini 4 Carbon (High)\\n"
  printf "gemini-4-carbon-low\\tGemini 4 Carbon (Low)\\n"
  printf "gemini-4-hydrogen-high\\tGemini 4 Hydrogen (High)\\n"
  printf "gemini-4-hydrogen-xhigh\\tGemini 4 Hydrogen (XHigh)\\n"
  printf "gemini-4-hydrogen-medium\\tGemini 4 Hydrogen (Medium)\\n"
  printf "gemini-4-hydrogen-low\\tGemini 4 Hydrogen (Low)\\n"
  printf "gemini-pro-orchestrator-neon\\tOrchestrator (Neon)\\n"
  printf "gemini-pro-orchestrator\\tOrchestrator (Carbon)\\n"
  printf "gemini-pro-orchestrator-argon\\tOrchestrator (Argon)\\n"
  printf "claude-opus-5-5-low\\tClaude Opus 5.5 (Low)\\n"
  printf "claude-opus-5-5-medium\\tClaude Opus 5.5 (Medium) (Default)\\n"
  printf "claude-opus-5-5-high\\tClaude Opus 5.5 (High)\\n"
  printf "claude-sonnet-5-5-low\\tClaude Sonnet 5.5 (Low)\\n"
  printf "claude-sonnet-5-5-medium\\tClaude Sonnet 5.5 (Medium)\\n"
  printf "claude-sonnet-5-5-high\\tClaude Sonnet 5.5 (High)\\n"
elif [ "$1" = "--help" ]; then
  echo "  --effort  Reasoning effort for the current CLI session (none|low|medium|high|xhigh|max)"
else
  echo "agy 1.5.30"
fi`,
      );

      const baseCtx = {
        agentId: 'agy-worker',
        isCoordinator: false,
        actorToken: 'fmat1.test.token',
        dispatchToken: 'dispatch-secret',
        serverPort: 3001,
        cwd: tmpDir,
        workspaceDir: tmpDir,
        platform: 'darwin' as const,
        dataDir: tmpDir,
        homeDir,
      };

      // 1. Cold start: brand new adapter instance BEFORE probeModels() has ever run
      clearAgyVariantCatalogCache();
      const coldAdapter = new AgyProviderAdapter();

      const coldNeonXhigh = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
      });
      assert.deepEqual(coldNeonXhigh.args.slice(-2), ['--model', 'gemini-4-neon-xhigh']);
      assert.equal(coldNeonXhigh.args.includes('--effort'), false);

      // Cold start without effort MUST still pass a valid suffixed variant (never bare `gemini-4-neon`)
      const coldNeonDefault = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-neon',
        reasoningEffort: null,
      });
      assert.deepEqual(coldNeonDefault.args.slice(-2), ['--model', 'gemini-4-neon-high']);
      assert.equal(coldNeonDefault.args.includes('--effort'), false);

      const coldCarbonDefault = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-carbon',
        reasoningEffort: null,
      });
      assert.deepEqual(coldCarbonDefault.args.slice(-2), ['--model', 'gemini-4-carbon-medium']);
      assert.equal(coldCarbonDefault.args.includes('--effort'), false);

      const coldOpusHigh = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'claude-opus-5-5',
        reasoningEffort: 'high',
      });
      assert.deepEqual(coldOpusHigh.args.slice(-2), ['--model', 'claude-opus-5-5-high']);
      assert.equal(coldOpusHigh.args.includes('--effort'), false);

      // Cold start legacy suffixed model + new effort replaces suffix without emitting --effort
      const coldLegacyOverride = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-neon-high',
        reasoningEffort: 'xhigh',
      });
      assert.deepEqual(coldLegacyOverride.args.slice(-2), ['--model', 'gemini-4-neon-xhigh']);
      assert.equal(coldLegacyOverride.args.includes('--effort'), false);

      // Cold start legacy suffixed model without effort passes through as-is
      const coldLegacyPassthrough = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-neon-high',
        reasoningEffort: null,
      });
      assert.deepEqual(coldLegacyPassthrough.args.slice(-2), ['--model', 'gemini-4-neon-high']);
      assert.equal(coldLegacyPassthrough.args.includes('--effort'), false);

      // Cold start non-suffixed orchestrator keeps --model <id> --effort <effort>
      const coldOrchestrator = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-pro-orchestrator-neon',
        reasoningEffort: 'high',
      });
      assert.deepEqual(coldOrchestrator.args.slice(-4), [
        '--model',
        'gemini-pro-orchestrator-neon',
        '--effort',
        'high',
      ]);

      // 2. Warm probeModels() aggregation across full 20-item catalog
      const probedModels = await coldAdapter.probeModels({
        binaryPath: agyBin,
        env: { PATH: binDir, HOME: homeDir, ANTIGRAVITY_CLI_DIR: agyDir },
        homeDir,
        platform: 'linux',
      });

      assert.deepEqual(probedModels, [
        {
          id: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'gemini-4-carbon',
          label: 'Gemini 4 Carbon',
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
        {
          id: 'gemini-4-hydrogen',
          label: 'Gemini 4 Hydrogen',
          defaultReasoningEffort: 'high',
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: 'gemini-pro-orchestrator-neon',
          label: 'Orchestrator (Neon)',
          supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          id: 'gemini-pro-orchestrator',
          label: 'Orchestrator (Carbon)',
          supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          id: 'gemini-pro-orchestrator-argon',
          label: 'Orchestrator (Argon)',
          supportedReasoningEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          id: 'claude-opus-5-5',
          label: 'Claude Opus 5.5',
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
        {
          id: 'claude-sonnet-5-5',
          label: 'Claude Sonnet 5.5',
          defaultReasoningEffort: 'low',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
      ]);

      // 3. Warm buildLaunchSpec() + shared buildProviderModelLaunchArgs('agy', ...)
      const warmNeonXhigh = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-neon',
        reasoningEffort: 'xhigh',
      });
      assert.deepEqual(warmNeonXhigh.args.slice(-2), ['--model', 'gemini-4-neon-xhigh']);
      assert.equal(warmNeonXhigh.args.includes('--effort'), false);

      // Warm start honors `(Default)` tier for claude-opus-5-5 (`medium`) when reasoningEffort is null
      const warmOpusDefault = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'claude-opus-5-5',
        reasoningEffort: null,
      });
      assert.deepEqual(warmOpusDefault.args.slice(-2), ['--model', 'claude-opus-5-5-medium']);
      assert.equal(warmOpusDefault.args.includes('--effort'), false);

      // Warm start clamps unsupported tier (`xhigh` on carbon which only has low/medium/high) to valid CLI model
      const warmCarbonClamped = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-carbon',
        reasoningEffort: 'xhigh',
      });
      assert.deepEqual(warmCarbonClamped.args.slice(-2), ['--model', 'gemini-4-carbon-high']);
      assert.equal(warmCarbonClamped.args.includes('--effort'), false);

      // Warm start legacy suffixed model + new effort
      const warmLegacyOverride = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-4-neon-low',
        reasoningEffort: 'xhigh',
      });
      assert.deepEqual(warmLegacyOverride.args.slice(-2), ['--model', 'gemini-4-neon-xhigh']);
      assert.equal(warmLegacyOverride.args.includes('--effort'), false);

      // Warm start non-suffixed orchestrator retains --effort
      const warmOrchestrator = coldAdapter.buildLaunchSpec({
        ...baseCtx,
        model: 'gemini-pro-orchestrator-neon',
        reasoningEffort: 'xhigh',
      });
      assert.deepEqual(warmOrchestrator.args.slice(-4), [
        '--model',
        'gemini-pro-orchestrator-neon',
        '--effort',
        'xhigh',
      ]);

      assert.deepEqual(
        buildProviderModelLaunchArgs('agy', { model: 'gemini-4-neon', reasoningEffort: 'xhigh' }),
        ['--model', 'gemini-4-neon-xhigh'],
      );
      assert.deepEqual(
        buildProviderModelLaunchArgs('agy', { model: 'gemini-pro-orchestrator-neon', reasoningEffort: 'high' }),
        ['--model', 'gemini-pro-orchestrator-neon', '--effort', 'high'],
      );

      // 4. probeDefaults() splits suffixed settings.json & falls back to `(Default)` family
      const env = { PATH: binDir, HOME: homeDir, ANTIGRAVITY_CLI_DIR: agyDir };

      // 4a. Missing settings.json -> picks `(Default)` family (`claude-opus-5-5` + `medium`)
      const defaultFromMarked = await coldAdapter.probeDefaults({
        binaryPath: agyBin,
        env,
        homeDir,
        platform: 'linux',
        discoveredModels: probedModels,
      });
      assert.deepEqual(defaultFromMarked, {
        defaultModel: 'claude-opus-5-5',
        defaultReasoningEffort: 'medium',
      });

      // 4b. Suffixed settings.json model splits cleanly into base model + effort
      fs.writeFileSync(
        path.join(agyDir, 'settings.json'),
        JSON.stringify({ model: 'gemini-4-neon-high' }),
        'utf8',
      );
      const splitFromSettings = await coldAdapter.probeDefaults({
        binaryPath: agyBin,
        env,
        homeDir,
        platform: 'linux',
        discoveredModels: probedModels,
      });
      assert.deepEqual(splitFromSettings, {
        defaultModel: 'gemini-4-neon',
        defaultReasoningEffort: 'high',
      });

      // 4c. Non-suffixed settings.json model preserves explicit effort
      fs.writeFileSync(
        path.join(agyDir, 'settings.json'),
        JSON.stringify({ model: 'gemini-pro-orchestrator-neon', effort: 'xhigh' }),
        'utf8',
      );
      const explicitNonSuffixed = await coldAdapter.probeDefaults({
        binaryPath: agyBin,
        env,
        homeDir,
        platform: 'linux',
        discoveredModels: probedModels,
      });
      assert.deepEqual(explicitNonSuffixed, {
        defaultModel: 'gemini-pro-orchestrator-neon',
        defaultReasoningEffort: 'xhigh',
      });
    } finally {
      clearAgyVariantCatalogCache();
      clearAvailableProvidersCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('v3.5.19: Codex probeModels & probeDefaults detect active quota API lock without leaking secrets or touching OS keychain', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3519-codex-api-lock-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const binDir = path.join(tmpDir, 'bin');
      const codexHome = path.join(homeDir, '.codex');
      fs.mkdirSync(binDir, { recursive: true });
      fs.mkdirSync(codexHome, { recursive: true });

      // Stale official models_cache.json remains on disk when Codex switches to an API account.
      fs.writeFileSync(
        path.join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3-Astra',
              visibility: 'list',
              default_reasoning_level: 'high',
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'medium' },
                { effort: 'high' },
                { effort: 'xhigh' },
              ],
            },
          ],
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        'model = "deepseek-chat"\nopenai_base_url = "https://api.deepseek.com/v1"\nmodel_reasoning_effort = "xhigh"\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexHome, 'auth.json'),
        JSON.stringify({ OPENAI_API_KEY: 'sk-codex-secret-must-never-leak', auth_mode: 'apikey' }),
        'utf8',
      );

      const codexAdapter = getProviderAdapter('codex')!;
      const env = { PATH: binDir, HOME: homeDir, CODEX_HOME: codexHome };

      // 1. Active API account via auth.json -> returns ONLY locked model (no official cache/efforts), no secret leak.
      const apiModels = await codexAdapter.probeModels!({ env, homeDir, platform: 'linux' });
      assert.deepEqual(apiModels, [{ id: 'deepseek-chat', label: 'deepseek-chat' }]);

      const apiDefaults = await codexAdapter.probeDefaults!({ env, homeDir, platform: 'linux', discoveredModels: apiModels });
      assert.deepEqual(apiDefaults, {
        defaultModel: 'deepseek-chat',
        defaultReasoningEffort: null,
        defaultServiceTier: null,
        quotaAccountKind: 'api',
        quotaLockedModel: 'deepseek-chat',
      });

      if (process.platform !== 'win32') {
        makeFakeExecutable(binDir, 'codex', 'echo "codex-cli 0.177.4"');
        const probed = await probeAvailableProviders({
          env,
          homeDir,
          platform: 'linux',
          adapters: [codexAdapter],
        });
        assert.equal(JSON.stringify(probed).includes('sk-codex-secret-must-never-leak'), false);
        assert.equal(probed.providers[0]?.quotaAccountKind, 'api');
        assert.equal(probed.providers[0]?.quotaLockedModel, 'deepseek-chat');
        assert.equal(probed.providers[0]?.defaultModel, 'deepseek-chat');
        assert.equal(probed.providers[0]?.defaultReasoningEffort, null);
        assert.deepEqual(probed.providers[0]?.models, [{ id: 'deepseek-chat', label: 'deepseek-chat' }]);
      }

      // 2. Switching back to official OAuth auth.json restores full official catalog & reasoning efforts.
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexHome, 'auth.json'),
        JSON.stringify({ tokens: { access_token: 'oauth-secret-never-leak' } }),
        'utf8',
      );
      const officialModels = await codexAdapter.probeModels!({ env, homeDir, platform: 'linux' });
      assert.equal(officialModels.length, 1);
      assert.equal(officialModels[0]?.id, 'gpt-6.3-astra');
      assert.deepEqual(officialModels[0]?.supportedReasoningEfforts, ['low', 'medium', 'high', 'xhigh']);

      const officialDefaults = await codexAdapter.probeDefaults!({ env, homeDir, platform: 'linux', discoveredModels: officialModels });
      assert.deepEqual(officialDefaults, {
        defaultModel: 'gpt-6.3-astra',
        defaultReasoningEffort: 'high',
        defaultServiceTier: null,
        quotaAccountKind: 'official',
        quotaLockedModel: null,
      });
      assert.equal(JSON.stringify(officialDefaults).includes('oauth-secret-never-leak'), false);

      // 3. Keyring-backed API account (no auth.json, openai_base_url + model in config.toml) still detects API lock.
      fs.rmSync(path.join(codexHome, 'auth.json'));
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        'cli_auth_credentials_store = "keyring"\nmodel = "gpt-6.1-sol"\nopenai_base_url = "https://relay.example.com/v1"\n',
        'utf8',
      );
      const keyringApiDefaults = await codexAdapter.probeDefaults!({ env, homeDir, platform: 'linux' });
      assert.deepEqual(keyringApiDefaults, {
        defaultModel: 'gpt-6.1-sol',
        defaultReasoningEffort: null,
        defaultServiceTier: null,
        quotaAccountKind: 'api',
        quotaLockedModel: 'gpt-6.1-sol',
      });
    } finally {
      clearAvailableProvidersCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('v3.5.22: parses Codex service_tiers & config.toml service_tier, omits tiers for API/non-Codex, and emits -c service_tier only for Codex', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v3522-codex-tiers-'));
    try {
      const homeDir = path.join(tmpDir, 'home');
      const codexHome = path.join(homeDir, '.codex');
      fs.mkdirSync(codexHome, { recursive: true });

      fs.writeFileSync(
        path.join(codexHome, 'models_cache.json'),
        JSON.stringify({
          models: [
            {
              slug: 'gpt-6.3-astra',
              display_name: 'GPT-6.3-Astra',
              visibility: 'list',
              default_reasoning_level: 'high',
              supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
              service_tiers: [
                { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
              ],
            },
            {
              slug: 'gpt-6-sol',
              display_name: 'GPT-6-Sol',
              visibility: 'list',
              default_reasoning_level: 'medium',
              default_service_tier: 'priority',
              service_tiers: [
                { id: 'priority', name: 'Fast', description: '1.5x speed' },
              ],
            },
          ],
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexHome, 'auth.json'),
        JSON.stringify({ tokens: { access_token: 'oauth-tok-1' } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\nservice_tier = "priority"\n',
        'utf8',
      );

      const env = { HOME: homeDir, CODEX_HOME: codexHome };
      const codexAdapter = getProviderAdapter('codex')!;

      // 1. Official models carry supportedServiceTiers + optional defaultServiceTier.
      const models = await codexAdapter.probeModels!({ env, homeDir, platform: 'linux' });
      assert.deepEqual(models[0]?.supportedServiceTiers, [
        { id: 'priority', label: 'Fast', description: '2x speed, increased usage' },
      ]);
      assert.equal(models[0]?.defaultServiceTier, undefined);
      assert.equal(models[1]?.defaultServiceTier, 'priority');

      // 2. config.toml top-level service_tier takes precedence in probeDefaults.
      const defaultsFromConfig = await codexAdapter.probeDefaults!({ env, homeDir, discoveredModels: models });
      assert.equal(defaultsFromConfig.defaultServiceTier, 'priority');

      // 3. Missing config.toml service_tier falls back to matched model's defaultServiceTier (`gpt-6-sol` -> `priority`).
      fs.writeFileSync(path.join(codexHome, 'config.toml'), 'model = "gpt-6-sol"\n', 'utf8');
      const defaultsFromModel = await codexAdapter.probeDefaults!({ env, homeDir, discoveredModels: models });
      assert.equal(defaultsFromModel.defaultServiceTier, 'priority');

      // 4. API key lock never exposes supportedServiceTiers and sets defaultServiceTier to null.
      fs.writeFileSync(
        path.join(codexHome, 'config.toml'),
        'model = "deepseek-chat"\nopenai_base_url = "https://api.deepseek.com/v1"\nservice_tier = "priority"\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexHome, 'auth.json'),
        JSON.stringify({ OPENAI_API_KEY: 'sk-test-only', auth_mode: 'apikey' }),
        'utf8',
      );
      const apiModels = await codexAdapter.probeModels!({ env, homeDir, platform: 'linux' });
      assert.equal(apiModels[0]?.supportedServiceTiers, undefined);
      assert.equal(apiModels[0]?.defaultServiceTier, undefined);
      const apiDefaults = await codexAdapter.probeDefaults!({ env, homeDir, discoveredModels: apiModels });
      assert.equal(apiDefaults.defaultServiceTier, null);

      // 5. Launch args: only Codex emits `-c service_tier=<tier>`, and null/invalid values emit nothing.
      assert.deepEqual(
        buildProviderModelLaunchArgs('codex', { model: 'gpt-6.3-astra', reasoningEffort: 'high', serviceTier: 'Priority' }),
        ['-m', 'gpt-6.3-astra', '-c', 'model_reasoning_effort=high', '-c', 'service_tier=priority'],
      );
      assert.deepEqual(
        buildProviderModelLaunchArgs('codex', { model: 'gpt-6.3-astra', reasoningEffort: null, serviceTier: null }),
        ['-m', 'gpt-6.3-astra'],
      );
      assert.deepEqual(
        buildProviderModelLaunchArgs('codex', { model: null, reasoningEffort: null, serviceTier: '--inject;rm' }),
        [],
      );
      for (const nonCodex of ['claude', 'agy', 'pi', 'opencode', 'gemini'] as const) {
        const flags = buildProviderModelLaunchArgs(nonCodex, { model: 'demo-model', reasoningEffort: null, serviceTier: 'priority' });
        assert.equal(flags.some((f) => f.includes('service_tier')), false, `${nonCodex} must never emit service_tier`);
      }
    } finally {
      clearAvailableProvidersCache();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
