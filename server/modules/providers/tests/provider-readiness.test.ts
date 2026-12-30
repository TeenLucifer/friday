import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import TOML from '@iarna/toml';
import express from 'express';

import type {
  ProviderReadinessRepairResponse,
  ProvidersReadinessResponse,
} from '@shared/runtime-ops-contract.js';
import { createProviderRouter } from '@/modules/providers/provider.routes.js';
import {
  createProviderReadinessService,
  LEGACY_MCP_REGISTRATION_ENV,
  LEGACY_WORKBENCH_SKILLS,
  REQUIRED_WORKBENCH_MCPS,
  REQUIRED_WORKBENCH_SKILLS,
  resolveManagedFridayCliBinPath,
  resolveProviderIntegrationMode,
} from '@/modules/providers/services/provider-readiness.service.js';
import { resolveManagedAccountDir } from '@/shared/cli-paths.js';
import { AppError } from '@/shared/index.js';

function makeIsolatedEnv(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-readiness-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(homeDir, '.friday');
  const workbenchRoot = path.join(root, 'workbench');
  const agentsDir = path.join(workbenchRoot, 'agents');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    FRIDAY_DATA_DIR: dataDir,
    WORKBENCH_ROOT: workbenchRoot,
    PATH: '',
  };
  return { root, homeDir, dataDir, workbenchRoot, agentsDir, env };
}

function writeAllV370Skills(
  _workbenchRoot: string,
  agent: { id: string; workspaceDir: string },
  provider: string,
): void {
  const skillRoot = provider.trim().toLowerCase() === 'claude' ? '.claude' : '.agents';
  for (const skillName of REQUIRED_WORKBENCH_SKILLS) {
    const dir = path.join(agent.workspaceDir, skillRoot, 'skills', skillName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `# ${skillName}\n`, 'utf8');
  }
}

async function startProviderTestServer(
  t: TestContext,
  router: express.Router,
): Promise<{ baseUrl: string }> {
  const app = express();
  app.use(express.json());
  app.use('/api/providers', router);
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ error: err.message, code: err.code });
      return;
    }
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral HTTP port');
  }
  return { baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('v3.7.0 default cli_skill mode: provider-readiness service & /api/providers/readiness* routes', () => {
  it('defaults to cli_skill mode, ignores missing legacy MCPs, and repairs only managed bin + friday-cli skills without touching host MCP configs', async (t) => {
    assert.equal(resolveProviderIntegrationMode({}), 'cli_skill');
    assert.equal(resolveProviderIntegrationMode({ [LEGACY_MCP_REGISTRATION_ENV]: '0' }), 'cli_skill');
    assert.equal(resolveProviderIntegrationMode({ [LEGACY_MCP_REGISTRATION_ENV]: '1' }), 'legacy_mcp');

    const f = makeIsolatedEnv(t);

    // Seed pre-existing user host configs with ZERO FRIDAY MCPs -> must neither trigger warnings nor be modified!
    const claudeConfigPath = path.join(f.homeDir, '.claude.json');
    const claudeBeforeRaw = JSON.stringify({ theme: 'dark', mcpServers: {} }, null, 2);
    fs.writeFileSync(claudeConfigPath, claudeBeforeRaw, 'utf8');

    const codexDir = path.join(f.homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexConfigPath = path.join(codexDir, 'config.toml');
    const codexBeforeRaw = 'model = "gpt-5.4"\n';
    fs.writeFileSync(codexConfigPath, codexBeforeRaw, 'utf8');

    const managedCodexDir = resolveManagedAccountDir('codex', 'acct-codex-clean', { dataDir: f.dataDir });
    fs.mkdirSync(managedCodexDir, { recursive: true, mode: 0o700 });
    const managedCodexToml = path.join(managedCodexDir, 'config.toml');
    const managedCodexBeforeRaw = 'cli_auth_credentials_store = "file"\n';
    fs.writeFileSync(managedCodexToml, managedCodexBeforeRaw, { mode: 0o600 });

    // Host AGY configs do NOT exist and must stay absent even after AGY becomes installed & repaired.
    const agyMcpPath = path.join(f.homeDir, '.gemini', 'config', 'mcp_config.json');
    const agySettingsPath = path.join(f.homeDir, '.gemini', 'settings.json');

    // Claude agent already has legacy 3 skills but lacks v3.7.0 `friday-cli`; Codex agent has zero skills.
    const claudeAgentDir = path.join(f.agentsDir, 'eng-claude');
    const codexAgentDir = path.join(f.agentsDir, 'eng-codex');
    for (const skill of LEGACY_WORKBENCH_SKILLS) {
      fs.mkdirSync(path.join(claudeAgentDir, '.claude', 'skills', skill), { recursive: true });
      fs.writeFileSync(path.join(claudeAgentDir, '.claude', 'skills', skill, 'SKILL.md'), `# ${skill}\n`);
    }
    fs.mkdirSync(codexAgentDir, { recursive: true });

    const syncedCalls: Array<{ agentId: string; provider: string }> = [];
    const installedSet = new Set(['claude', 'codex']);
    const readinessService = createProviderReadinessService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      workbenchRoot: f.workbenchRoot,
      env: f.env,
      platform: 'darwin',
      nodeId: 'node-v370-1',
      nodeName: 'Mac v370',
      isProviderInstalled: (provider) => installedSet.has(provider),
      listLocalAgents: () => [
        { id: 'eng-claude', provider: 'claude', workspaceDir: claudeAgentDir, nodeId: 'node-v370-1', status: 'active' },
        { id: 'eng-codex', provider: 'codex', workspaceDir: codexAgentDir, nodeId: 'node-v370-1', status: 'active' },
      ],
      syncSkills: (workbenchRoot, agent, provider) => {
        syncedCalls.push({ agentId: agent.id, provider });
        writeAllV370Skills(workbenchRoot, agent, provider);
      },
    });

    const router = createProviderRouter({ readinessService });
    const { baseUrl } = await startProviderTestServer(t, router);

    // 1. Initial GET reports `cli_skill` mode, missing managed bin & `friday-cli` skill, and ZERO MCP warnings.
    const getRes = await fetch(`${baseUrl}/api/providers/readiness`);
    assert.equal(getRes.status, 200);
    const initial = (await getRes.json()) as ProvidersReadinessResponse;
    assert.equal(initial.ok, true);
    assert.equal(initial.integrationMode, 'cli_skill');
    assert.deepEqual(initial.providers.map((p) => p.provider), ['claude', 'codex', 'agy']);

    const claudeInit = initial.providers[0]!;
    assert.equal(claudeInit.installed, true);
    assert.equal(claudeInit.mode, 'cli_skill');
    assert.equal(claudeInit.cliStatus, 'missing');
    assert.equal(claudeInit.mcpStatus, 'ready');
    assert.deepEqual(claudeInit.missingMcps, []);
    assert.equal(claudeInit.skillStatus, 'partial');
    assert.deepEqual(claudeInit.missingSkills, ['friday-cli']);
    assert.equal(claudeInit.repairable, true);

    const codexInit = initial.providers[1]!;
    assert.equal(codexInit.installed, true);
    assert.equal(codexInit.mode, 'cli_skill');
    assert.equal(codexInit.cliStatus, 'missing');
    assert.equal(codexInit.mcpStatus, 'ready');
    assert.deepEqual(codexInit.missingMcps, []);
    assert.equal(codexInit.skillStatus, 'missing');
    assert.deepEqual(codexInit.missingSkills, [...REQUIRED_WORKBENCH_SKILLS]);
    assert.equal(codexInit.repairable, true);

    const agyInit = initial.providers[2]!;
    assert.equal(agyInit.installed, false);
    assert.equal(agyInit.mode, 'cli_skill');
    assert.equal(agyInit.cliStatus, 'not_installed');
    assert.equal(agyInit.mcpStatus, 'not_installed');
    assert.equal(agyInit.skillStatus, 'not_installed');
    assert.equal(agyInit.repairable, false);

    // 2. Single-provider repair (`codex`) installs `<dataDir>/bin/friday` (0700) & Codex skills only.
    const repairCodexRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'codex' }),
    });
    assert.equal(repairCodexRes.status, 200);
    const repairCodex = (await repairCodexRes.json()) as ProviderReadinessRepairResponse;
    assert.equal(repairCodex.ok, true);
    assert.deepEqual(repairCodex.repairedProviders, ['codex']);
    assert.deepEqual(repairCodex.errors, []);

    const managedBinPath = resolveManagedFridayCliBinPath(f.dataDir, 'darwin');
    const binStat = fs.lstatSync(managedBinPath);
    assert.equal(binStat.isFile(), true);
    assert.equal(binStat.isSymbolicLink(), false);
    assert.equal(binStat.mode & 0o777, 0o700);
    const binContent = fs.readFileSync(managedBinPath, 'utf8');
    assert.ok(binContent.startsWith('#!/bin/sh\n'));
    assert.ok(binContent.includes('exec '));

    const codexAfter = repairCodex.readiness.providers.find((p) => p.provider === 'codex')!;
    assert.equal(codexAfter.cliStatus, 'ready');
    assert.equal(codexAfter.mcpStatus, 'ready');
    assert.deepEqual(codexAfter.missingMcps, []);
    assert.equal(codexAfter.skillStatus, 'ready');
    assert.deepEqual(codexAfter.missingSkills, []);
    assert.equal(codexAfter.repairable, false);

    // Claude now sees shared CLI bin ready, but its `friday-cli` skill is still missing until repaired.
    const claudeStillPartial = repairCodex.readiness.providers.find((p) => p.provider === 'claude')!;
    assert.equal(claudeStillPartial.cliStatus, 'ready');
    assert.equal(claudeStillPartial.skillStatus, 'partial');
    assert.deepEqual(claudeStillPartial.missingSkills, ['friday-cli']);
    assert.equal(claudeStillPartial.repairable, true);
    assert.deepEqual(syncedCalls, [{ agentId: 'eng-codex', provider: 'codex' }]);

    // 3. Full repair (`{}`) repairs remaining Claude `friday-cli` skill and skips uninstalled AGY cleanly.
    const repairAllRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(repairAllRes.status, 200);
    const repairAll = (await repairAllRes.json()) as ProviderReadinessRepairResponse;
    assert.deepEqual(repairAll.repairedProviders, ['claude']);
    assert.deepEqual(repairAll.errors, []);
    const claudeReady = repairAll.readiness.providers.find((p) => p.provider === 'claude')!;
    assert.equal(claudeReady.cliStatus, 'ready');
    assert.equal(claudeReady.skillStatus, 'ready');
    assert.equal(claudeReady.repairable, false);

    // 4. Explicit repair of uninstalled AGY returns clean error.
    const repairUninstalledRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'agy' }),
    });
    assert.equal(repairUninstalledRes.status, 200);
    const repairUninstalled = (await repairUninstalledRes.json()) as ProviderReadinessRepairResponse;
    assert.deepEqual(repairUninstalled.repairedProviders, []);
    assert.equal(repairUninstalled.errors.length, 1);
    assert.equal(repairUninstalled.errors[0]?.provider, 'agy');

    // 5. Once AGY is installed, explicit repair succeeds without creating any `~/.gemini` MCP files.
    installedSet.add('agy');
    const repairAgyRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'agy' }),
    });
    assert.equal(repairAgyRes.status, 200);
    const repairAgy = (await repairAgyRes.json()) as ProviderReadinessRepairResponse;
    assert.deepEqual(repairAgy.repairedProviders, ['agy']);
    assert.deepEqual(repairAgy.errors, []);
    assert.equal(repairAgy.readiness.providers.find((p) => p.provider === 'agy')?.cliStatus, 'ready');

    // 6. CRITICAL REDLINE: Host MCP files and managed account MCP configs MUST be 100% untouched!
    assert.equal(fs.readFileSync(claudeConfigPath, 'utf8'), claudeBeforeRaw);
    assert.equal(fs.readFileSync(codexConfigPath, 'utf8'), codexBeforeRaw);
    assert.equal(fs.readFileSync(managedCodexToml, 'utf8'), managedCodexBeforeRaw);
    assert.equal(fs.existsSync(agyMcpPath), false);
    assert.equal(fs.existsSync(agySettingsPath), false);

    // 7. Invalid provider rejected with 400.
    const badProviderRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'unknown-engine' }),
    });
    assert.equal(badProviderRes.status, 400);
  });

  it('checks and repairs Windows `<dataDir>/bin/friday.cmd` wrapper with DisableDelayedExpansion', async (t) => {
    const f = makeIsolatedEnv(t);
    const service = createProviderReadinessService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      workbenchRoot: f.workbenchRoot,
      env: f.env,
      platform: 'win32',
      nodeId: 'node-win-1',
      nodeName: 'Win11 Box',
      isProviderInstalled: (provider) => provider === 'codex',
      listLocalAgents: () => [],
      syncSkills: writeAllV370Skills,
    });

    const before = await service.getReadiness();
    assert.equal(before.integrationMode, 'cli_skill');
    const codexBefore = before.providers.find((p) => p.provider === 'codex')!;
    assert.equal(codexBefore.cliStatus, 'missing');
    assert.equal(codexBefore.mcpStatus, 'ready');
    assert.equal(codexBefore.repairable, true);

    const repaired = await service.repair({});
    assert.deepEqual(repaired.errors, []);
    assert.deepEqual(repaired.repairedProviders, ['codex']);
    const codexAfter = repaired.readiness.providers.find((p) => p.provider === 'codex')!;
    assert.equal(codexAfter.cliStatus, 'ready');
    assert.equal(codexAfter.repairable, false);

    const cmdPath = resolveManagedFridayCliBinPath(f.dataDir, 'win32');
    assert.equal(path.basename(cmdPath), 'friday.cmd');
    const cmdContent = fs.readFileSync(cmdPath, 'utf8');
    assert.ok(cmdContent.includes('@echo off'));
    assert.ok(cmdContent.includes('setlocal DisableDelayedExpansion'));
    assert.ok(cmdContent.includes('%*'));
    assert.equal(fs.existsSync(path.join(f.homeDir, '.codex', 'config.toml')), false);
  });

  it('detects non-executable CLI wrapper, refuses symlink overwrite, and reports post-repair skill failure', async (t) => {
    const f = makeIsolatedEnv(t);
    const binDir = path.join(f.dataDir, 'bin');
    const binPath = resolveManagedFridayCliBinPath(f.dataDir, 'darwin');
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });

    // 1. Non-executable wrapper (`0o644`) is detected as missing and fixed to `0o700`.
    fs.writeFileSync(binPath, '#!/bin/sh\necho old\n', { mode: 0o644 });
    fs.chmodSync(binPath, 0o644);

    const service = createProviderReadinessService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      workbenchRoot: f.workbenchRoot,
      env: f.env,
      platform: 'darwin',
      nodeId: 'node-sec-1',
      nodeName: 'Mac Sec',
      isProviderInstalled: (provider) => provider === 'claude',
      listLocalAgents: () => [],
      syncSkills: writeAllV370Skills,
    });

    const nonExecReadiness = await service.getReadiness();
    assert.equal(nonExecReadiness.providers[0]?.cliStatus, 'missing');
    const fixed = await service.repair({ provider: 'claude' });
    assert.deepEqual(fixed.errors, []);
    assert.equal(fixed.readiness.providers[0]?.cliStatus, 'ready');
    assert.equal(fs.lstatSync(binPath).mode & 0o777, 0o700);

    // 2. Symlink at `<dataDir>/bin/friday` is rejected and never overwritten.
    const decoyTarget = path.join(f.root, 'decoy.txt');
    fs.writeFileSync(decoyTarget, 'DO-NOT-TOUCH', 'utf8');
    fs.unlinkSync(binPath);
    fs.symlinkSync(decoyTarget, binPath);

    const symlinkReadiness = await service.getReadiness();
    assert.equal(symlinkReadiness.providers[0]?.cliStatus, 'missing');
    const symlinkRepair = await service.repair({ provider: 'claude' });
    assert.deepEqual(symlinkRepair.repairedProviders, []);
    assert.equal(symlinkRepair.errors.length, 1);
    assert.equal(fs.lstatSync(binPath).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(decoyTarget, 'utf8'), 'DO-NOT-TOUCH');

    // 3. Non-throwing `syncSkills` that leaves `friday-cli` missing surfaces a clean error.
    fs.unlinkSync(binPath);
    const agentDir = path.join(f.agentsDir, 'eng-stuck');
    fs.mkdirSync(agentDir, { recursive: true });
    const stuckService = createProviderReadinessService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      workbenchRoot: f.workbenchRoot,
      env: f.env,
      platform: 'darwin',
      nodeId: 'node-sec-1',
      nodeName: 'Mac Sec',
      isProviderInstalled: (provider) => provider === 'codex',
      listLocalAgents: () => [
        { id: 'eng-stuck', provider: 'codex', workspaceDir: agentDir, nodeId: 'node-sec-1', status: 'active' },
      ],
      syncSkills: () => {
        // Deliberate no-op simulating a skipped/read-only skill write.
      },
    });
    const stuckRepair = await stuckService.repair({ provider: 'codex' });
    assert.deepEqual(stuckRepair.repairedProviders, []);
    assert.equal(stuckRepair.errors.length, 1);
    assert.ok(stuckRepair.errors[0]?.message.includes('friday-cli'));
  });
});

describe('v3.6.1 opt-in legacy_mcp mode (`FRIDAY_ENABLE_LEGACY_MCP_REGISTRATION=1`): provider-readiness service', () => {
  it('inspects MCP and Skills readiness across Claude/Codex/AGY and repairs idempotently without clobbering user config', async (t) => {
    const f = makeIsolatedEnv(t);
    const legacyEnv: NodeJS.ProcessEnv = {
      ...f.env,
      [LEGACY_MCP_REGISTRATION_ENV]: '1',
    };

    // Seed pre-existing user config in Claude (.claude.json) & Codex (config.toml + managed dir) that MUST be preserved.
    const claudeConfigPath = path.join(f.homeDir, '.claude.json');
    fs.writeFileSync(
      claudeConfigPath,
      JSON.stringify(
        {
          theme: 'dark',
          customSetting: true,
          mcpServers: {
            'user-custom-mcp': { type: 'http', url: 'https://example.invalid/mcp' },
            'friday-group': { type: 'http', url: 'http://127.0.0.1:3001/mcp/group' },
          },
        },
        null,
        2,
      ),
    );

    const codexDir = path.join(f.homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const codexConfigPath = path.join(codexDir, 'config.toml');
    fs.writeFileSync(
      codexConfigPath,
      [
        '# User custom Codex settings',
        'model = "gpt-5.4"',
        '',
        '[mcp_servers.user_tool]',
        'url = "https://tool.example.invalid/mcp"',
        '',
      ].join('\n'),
    );

    // Also create a Wave 1 managed Codex account dir missing FRIDAY MCPs.
    const managedCodexDir = resolveManagedAccountDir('codex', 'acct-codex-1', { dataDir: f.dataDir });
    fs.mkdirSync(managedCodexDir, { recursive: true, mode: 0o700 });
    const managedCodexToml = path.join(managedCodexDir, 'config.toml');
    fs.writeFileSync(managedCodexToml, 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });

    // Create two active local agent workspaces (one Claude, one Codex) with missing/partial skills.
    const claudeAgentDir = path.join(f.agentsDir, 'eng-claude');
    const codexAgentDir = path.join(f.agentsDir, 'eng-codex');
    fs.mkdirSync(path.join(claudeAgentDir, '.claude', 'skills', 'friday-pm'), { recursive: true });
    fs.writeFileSync(path.join(claudeAgentDir, '.claude', 'skills', 'friday-pm', 'SKILL.md'), '# pm');
    fs.mkdirSync(codexAgentDir, { recursive: true });

    const installedSet = new Set(['claude', 'codex']);
    const readinessService = createProviderReadinessService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      workbenchRoot: f.workbenchRoot,
      env: legacyEnv,
      platform: 'darwin',
      serverPort: 3019,
      dispatchToken: 'test-dispatch-token-0123456789abcdef',
      nodeId: 'node-readiness-1',
      nodeName: 'Mac Readiness',
      isProviderInstalled: (provider) => installedSet.has(provider),
      listLocalAgents: () => [
        { id: 'eng-claude', provider: 'claude', workspaceDir: claudeAgentDir, nodeId: 'node-readiness-1', status: 'active' },
        { id: 'eng-codex', provider: 'codex', workspaceDir: codexAgentDir, nodeId: 'node-readiness-1', status: 'active' },
      ],
    });

    const router = createProviderRouter({ readinessService });
    const { baseUrl } = await startProviderTestServer(t, router);

    // 1. GET /api/providers/readiness reports exact partial/missing/not_installed states.
    const getRes = await fetch(`${baseUrl}/api/providers/readiness`);
    assert.equal(getRes.status, 200);
    const initial = (await getRes.json()) as ProvidersReadinessResponse;
    assert.equal(initial.ok, true);
    assert.equal(initial.integrationMode, 'legacy_mcp');
    assert.equal(initial.nodeId, 'node-readiness-1');
    assert.equal(initial.nodeName, 'Mac Readiness');
    assert.equal(initial.platform, 'darwin');
    assert.deepEqual(initial.providers.map((p) => p.provider), ['claude', 'codex', 'agy']);

    const claudeInit = initial.providers[0]!;
    assert.equal(claudeInit.installed, true);
    assert.equal(claudeInit.mode, 'legacy_mcp');
    assert.equal(claudeInit.mcpStatus, 'partial');
    assert.deepEqual(claudeInit.missingMcps, ['friday-tasks', 'friday-agents']);
    assert.equal(claudeInit.skillStatus, 'partial');
    assert.deepEqual(claudeInit.missingSkills, ['friday-dev', 'friday-qa']);
    assert.equal(claudeInit.repairable, true);

    const codexInit = initial.providers[1]!;
    assert.equal(codexInit.installed, true);
    assert.equal(codexInit.mode, 'legacy_mcp');
    assert.equal(codexInit.mcpStatus, 'missing');
    assert.deepEqual(codexInit.missingMcps, REQUIRED_WORKBENCH_MCPS.map((m) => m.serverName));
    assert.equal(codexInit.skillStatus, 'missing');
    assert.deepEqual(codexInit.missingSkills, [...LEGACY_WORKBENCH_SKILLS]);
    assert.equal(codexInit.repairable, true);

    const agyInit = initial.providers[2]!;
    assert.equal(agyInit.installed, false);
    assert.equal(agyInit.mode, 'legacy_mcp');
    assert.equal(agyInit.mcpStatus, 'not_installed');
    assert.equal(agyInit.skillStatus, 'not_installed');
    assert.equal(agyInit.repairable, false);

    // 2. Single-provider repair (`codex` only) fixes Codex (+ managed dir) & leaves Claude untouched!
    const repairCodexRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'codex' }),
    });
    assert.equal(repairCodexRes.status, 200);
    const repairCodex = (await repairCodexRes.json()) as ProviderReadinessRepairResponse;
    assert.equal(repairCodex.ok, true);
    assert.deepEqual(repairCodex.repairedProviders, ['codex']);
    assert.deepEqual(repairCodex.errors, []);

    const codexAfter = repairCodex.readiness.providers.find((p) => p.provider === 'codex')!;
    assert.equal(codexAfter.mcpStatus, 'ready');
    assert.deepEqual(codexAfter.missingMcps, []);
    assert.equal(codexAfter.skillStatus, 'ready');
    assert.deepEqual(codexAfter.missingSkills, []);
    assert.equal(codexAfter.repairable, false);

    // User Codex config & comments preserved; managed Codex dir also repaired!
    const codexTomlAfter = fs.readFileSync(codexConfigPath, 'utf8');
    assert.ok(codexTomlAfter.includes('# User custom Codex settings'));
    const parsedCodex = TOML.parse(codexTomlAfter) as Record<string, unknown>;
    assert.equal(parsedCodex.model, 'gpt-5.4');
    const codexServers = parsedCodex.mcp_servers as Record<string, Record<string, unknown>>;
    assert.equal(codexServers.user_tool?.url, 'https://tool.example.invalid/mcp');
    assert.equal(codexServers['friday-group']?.url, 'http://127.0.0.1:3019/mcp/group');
    assert.equal(codexServers['friday-tasks']?.url, 'http://127.0.0.1:3019/mcp/tasks');
    assert.equal(codexServers['friday-agents']?.url, 'http://127.0.0.1:3019/mcp/agents');

    const parsedManagedCodex = TOML.parse(fs.readFileSync(managedCodexToml, 'utf8')) as Record<string, unknown>;
    assert.ok((parsedManagedCodex.mcp_servers as Record<string, unknown>)['friday-group']);

    // Claude was NOT touched by single-provider Codex repair!
    const claudeStillPartial = repairCodex.readiness.providers.find((p) => p.provider === 'claude')!;
    assert.equal(claudeStillPartial.mcpStatus, 'partial');

    // 3. Full repair (`{}`) repairs remaining installed provider (Claude) and skips uninstalled AGY cleanly.
    const repairAllRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(repairAllRes.status, 200);
    const repairAll = (await repairAllRes.json()) as ProviderReadinessRepairResponse;
    assert.deepEqual(repairAll.repairedProviders, ['claude']);
    assert.deepEqual(repairAll.errors, []);

    const claudeReady = repairAll.readiness.providers.find((p) => p.provider === 'claude')!;
    assert.equal(claudeReady.mcpStatus, 'ready');
    assert.equal(claudeReady.skillStatus, 'ready');
    assert.equal(claudeReady.repairable, false);

    // Claude user keys & custom MCP server preserved!
    const claudeJsonAfter = JSON.parse(fs.readFileSync(claudeConfigPath, 'utf8')) as Record<string, unknown>;
    assert.equal(claudeJsonAfter.theme, 'dark');
    assert.equal(claudeJsonAfter.customSetting, true);
    const claudeMcps = claudeJsonAfter.mcpServers as Record<string, Record<string, unknown>>;
    assert.equal(claudeMcps['user-custom-mcp']?.url, 'https://example.invalid/mcp');
    assert.equal(claudeMcps['friday-tasks']?.url, 'http://127.0.0.1:3019/mcp/tasks');
    assert.equal(claudeMcps['friday-agents']?.url, 'http://127.0.0.1:3019/mcp/agents');

    // Uninstalled AGY config file MUST NOT be created.
    const agyConfigPath = path.join(f.homeDir, '.gemini', 'config', 'mcp_config.json');
    assert.equal(fs.existsSync(agyConfigPath), false);

    // 4. Explicit repair of uninstalled AGY reports clean error and still does not write files.
    const repairUninstalledRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'agy' }),
    });
    assert.equal(repairUninstalledRes.status, 200);
    const repairUninstalled = (await repairUninstalledRes.json()) as ProviderReadinessRepairResponse;
    assert.deepEqual(repairUninstalled.repairedProviders, []);
    assert.equal(repairUninstalled.errors.length, 1);
    assert.equal(repairUninstalled.errors[0]?.provider, 'agy');
    assert.equal(fs.existsSync(agyConfigPath), false);

    // 5. Once AGY becomes installed, repair provisions stdio bridge MCP entries cleanly.
    installedSet.add('agy');
    const repairAgyRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'agy' }),
    });
    assert.equal(repairAgyRes.status, 200);
    const repairAgy = (await repairAgyRes.json()) as ProviderReadinessRepairResponse;
    assert.deepEqual(repairAgy.repairedProviders, ['agy']);
    assert.deepEqual(repairAgy.errors, []);
    assert.equal(repairAgy.readiness.providers.find((p) => p.provider === 'agy')?.mcpStatus, 'ready');
    assert.equal(fs.existsSync(agyConfigPath), true);

    // 6. Invalid provider rejected with 400.
    const badProviderRes = await fetch(`${baseUrl}/api/providers/readiness/repair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'unknown-engine' }),
    });
    assert.equal(badProviderRes.status, 400);
  });

  it('respects CLAUDE_CONFIG_DIR and inspects/repairs Wave 1 managed Claude & Codex account dirs even when config files do not exist yet', async (t) => {
    const f = makeIsolatedEnv(t);
    const customClaudeDir = path.join(f.homeDir, 'custom-claude-cfg');
    fs.mkdirSync(customClaudeDir, { recursive: true, mode: 0o700 });

    // Create empty existing Wave 1 managed dirs (no .claude.json / config.toml yet!).
    const managedClaudeDir = resolveManagedAccountDir('claude', 'acct-claude-empty', { dataDir: f.dataDir });
    const managedCodexDir = resolveManagedAccountDir('codex', 'acct-codex-empty', { dataDir: f.dataDir });
    fs.mkdirSync(managedClaudeDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(managedCodexDir, { recursive: true, mode: 0o700 });

    // Primary custom Claude config is already complete, while managedClaudeDir lacks .claude.json!
    const customClaudeJson = path.join(customClaudeDir, '.claude.json');
    fs.writeFileSync(
      customClaudeJson,
      JSON.stringify({
        mcpServers: {
          'friday-group': { type: 'http', url: 'http://127.0.0.1:3019/mcp/group' },
          'friday-tasks': { type: 'http', url: 'http://127.0.0.1:3019/mcp/tasks' },
          'friday-agents': { type: 'http', url: 'http://127.0.0.1:3019/mcp/agents' },
        },
      }),
    );

    const readinessService = createProviderReadinessService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      workbenchRoot: f.workbenchRoot,
      env: {
        ...f.env,
        CLAUDE_CONFIG_DIR: customClaudeDir,
        [LEGACY_MCP_REGISTRATION_ENV]: '1',
      },
      platform: 'darwin',
      serverPort: 3019,
      dispatchToken: 'test-dispatch-token-0123456789abcdef',
      nodeId: 'node-managed-dirs',
      nodeName: 'Mac Managed',
      isProviderInstalled: (provider) => provider === 'claude' || provider === 'codex',
      listLocalAgents: () => [],
    });

    // Initial check MUST catch missing .claude.json in managedClaudeDir and missing config.toml in managedCodexDir!
    const before = await readinessService.getReadiness();
    assert.equal(before.integrationMode, 'legacy_mcp');
    const claudeBefore = before.providers.find((p) => p.provider === 'claude')!;
    assert.equal(claudeBefore.mcpStatus, 'partial');
    assert.deepEqual(claudeBefore.missingMcps, REQUIRED_WORKBENCH_MCPS.map((m) => m.serverName));
    assert.equal(claudeBefore.repairable, true);

    const codexBefore = before.providers.find((p) => p.provider === 'codex')!;
    assert.equal(codexBefore.mcpStatus, 'missing');
    assert.equal(codexBefore.repairable, true);

    // Repair MUST create/populate both managed dirs AND keep host ~/.claude.json untouched (used CLAUDE_CONFIG_DIR).
    const repaired = await readinessService.repair({});
    assert.deepEqual(repaired.errors, []);
    assert.deepEqual(repaired.repairedProviders, ['claude', 'codex']);
    assert.equal(repaired.readiness.providers.find((p) => p.provider === 'claude')?.mcpStatus, 'ready');
    assert.equal(repaired.readiness.providers.find((p) => p.provider === 'codex')?.mcpStatus, 'ready');

    const managedClaudeJson = path.join(managedClaudeDir, '.claude.json');
    assert.equal(fs.existsSync(managedClaudeJson), true);
    const parsedManagedClaude = JSON.parse(fs.readFileSync(managedClaudeJson, 'utf8')) as Record<string, Record<string, unknown>>;
    assert.ok(parsedManagedClaude.mcpServers?.['friday-group']);
    assert.ok(parsedManagedClaude.mcpServers?.['friday-tasks']);
    assert.ok(parsedManagedClaude.mcpServers?.['friday-agents']);

    const managedCodexToml = path.join(managedCodexDir, 'config.toml');
    assert.equal(fs.existsSync(managedCodexToml), true);
    const parsedManagedCodex = TOML.parse(fs.readFileSync(managedCodexToml, 'utf8')) as Record<string, Record<string, unknown>>;
    assert.ok(parsedManagedCodex.mcp_servers?.['friday-group']);

    // Host default `~/.claude.json` must remain untouched because CLAUDE_CONFIG_DIR was customized.
    assert.equal(fs.existsSync(path.join(f.homeDir, '.claude.json')), false);
  });
});
