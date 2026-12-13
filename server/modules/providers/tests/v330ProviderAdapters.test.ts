import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import Database from 'better-sqlite3';
import express from 'express';

import {
  FRIDAY_ACTOR_TOKEN_ENV,
  mintMcpActorToken,
} from '@/modules/auth/index.js';
import {
  AGENTS_MCP_SERVER_NAME,
  GROUP_MCP_SERVER_NAME,
  registerGeminiWorkbenchMcps,
  TASKS_MCP_SERVER_NAME,
} from '@/modules/group-chat/index.js';
import {
  callFridayMcpToolHttp,
  clearAvailableProvidersCache,
  createAgentTokenCollector,
  ensureFridayPiBridgeExtension,
  ensurePerAgentOpenCodeConfigFile,
  ensurePiSessionFileInitialized,
  findRecentCodexSessionForCwd,
  findRecentGeminiSessionForCwd,
  findRecentOpenCodeSessionForCwd,
  getProviderAdapter,
  listProviderAdapters,
  MANAGED_RULES_MIRROR_HEADER,
  OPENCODE_CONFIG_ENV,
  parseGeminiTranscriptNonCachedTokens,
  parseOpenCodeTranscriptNonCachedTokens,
  parsePiTranscriptNonCachedTokens,
  probeAvailableProviders,
  removePerAgentOpenCodeConfigFile,
  resolvePiRuntimeStatusFilePath,
  SAFE_ADAPTER_SESSION_ID_PATTERN,
  stripJsoncComments,
  SUPPORTED_AGENT_PROVIDERS,
  validateSafeSessionId,
} from '@/modules/providers/index.js';
import providerRoutes from '@/modules/providers/provider.routes.js';
import { buildAugmentedCliEnv } from '@/shared/cli-paths.js';

function listenEphemeral(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind ephemeral port'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

describe('FRIDAY v3.3.0 Track A — 6-Provider Unified Adapters, Strong-Identity MCP Injection & /api/providers/available', () => {
  it('registers all 6 adapters in canonical order, caches /api/providers/available for 30s, and supports ?refresh=1', async () => {
    assert.deepEqual(
      listProviderAdapters().map((a) => a.id),
      [...SUPPORTED_AGENT_PROVIDERS],
    );
    assert.equal(getProviderAdapter('antigravity')?.id, 'agy');
    assert.equal(getProviderAdapter('claude-code')?.id, 'claude');
    assert.equal(getProviderAdapter('pi-coding-agent')?.id, 'pi');
    assert.equal(getProviderAdapter('gemini-cli')?.id, 'gemini');
    assert.equal(getProviderAdapter('unknown-engine'), null);

    // Custom isolated PATH with fake `pi` and `opencode` binaries
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-probe-'));
    try {
      const binDir = path.join(tmpDir, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      if (process.platform !== 'win32') {
        fs.writeFileSync(path.join(binDir, 'pi'), '#!/bin/sh\necho "pi-coding-agent 0.55.1"\n', { mode: 0o755 });
        fs.writeFileSync(path.join(binDir, 'opencode'), '#!/bin/sh\necho "opencode 1.2.3"\n', { mode: 0o755 });
      }

      const customProbe = await probeAvailableProviders({
        env: { PATH: binDir },
        platform: process.platform === 'win32' ? 'win32' : 'linux',
      });
      assert.equal(customProbe.providers.length, 6);
      assert.equal(customProbe.cached, false);
      if (process.platform !== 'win32') {
        const piProbe = customProbe.providers.find((p) => p.provider === 'pi');
        const ocProbe = customProbe.providers.find((p) => p.provider === 'opencode');
        assert.equal(piProbe?.installed, true);
        assert.equal(piProbe?.version, '0.55.1');
        assert.equal(piProbe?.supportsManagedAgent, true);
        assert.equal(ocProbe?.installed, true);
        assert.equal(ocProbe?.version, '1.2.3');
      }

      // Express route GET /api/providers/available (cache hit + refresh=1 bypass)
      clearAvailableProvidersCache();
      const app = express();
      app.use('/api/providers', providerRoutes);
      const server = http.createServer(app);
      const port = await listenEphemeral(server);
      try {
        const res1 = await fetch(`http://127.0.0.1:${port}/api/providers/available`);
        assert.equal(res1.status, 200);
        const body1 = (await res1.json()) as {
          success: boolean;
          data: { providers: Array<{ provider: string }>; cached: boolean; probedAt: string };
        };
        assert.equal(body1.success, true);
        assert.equal(body1.data.cached, false);
        assert.deepEqual(
          body1.data.providers.map((p) => p.provider),
          ['agy', 'claude', 'codex', 'opencode', 'pi', 'gemini'],
        );

        const res2 = await fetch(`http://127.0.0.1:${port}/api/providers/available`);
        const body2 = (await res2.json()) as { data: { cached: boolean } };
        assert.equal(body2.data.cached, true);

        const res3 = await fetch(`http://127.0.0.1:${port}/api/providers/available?refresh=1`);
        const body3 = (await res3.json()) as { data: { cached: boolean } };
        assert.equal(body3.data.cached, false);
      } finally {
        await closeServer(server);
        clearAvailableProvidersCache();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('OpenCode adapter writes private 0600 OPENCODE_CONFIG with env interpolation (zero raw fmat1 on disk), supports local fallback, and cleans up', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-opencode-'));
    try {
      const fakeHome = path.join(tmpDir, 'home');
      const dataDir = path.join(tmpDir, 'data');
      const userConfigDir = path.join(fakeHome, '.config', 'opencode');
      fs.mkdirSync(userConfigDir, { recursive: true });
      const userConfigPath = path.join(userConfigDir, 'opencode.json');
      fs.writeFileSync(
        userConfigPath,
        JSON.stringify({ model: 'deepseek/deepseek-reasoner', provider: { deepseek: { options: { baseURL: 'https://api.deepseek.com/v1' } } } }),
        'utf8',
      );

      const secretDispatch = 'dispatch-secret-oc';
      const actorToken = mintMcpActorToken({ peerId: 'node-oc', agentId: 'oc-worker', isCoordinator: false }, secretDispatch);
      const adapter = getProviderAdapter('opencode')!;

      const plan = adapter.prepareMcpInjection({
        agentId: 'oc-worker',
        isCoordinator: false,
        actorToken,
        dispatchToken: secretDispatch,
        serverPort: 3456,
        cwd: tmpDir,
        workspaceDir: tmpDir,
        bypassPermissions: true,
        platform: process.platform,
        dataDir,
        homeDir: fakeHome,
        env: {},
      });

      const cfgPath = plan.privateConfigFiles?.[0];
      assert.ok(cfgPath);
      assert.equal(plan.env[OPENCODE_CONFIG_ENV], cfgPath);
      assert.equal(plan.env[FRIDAY_ACTOR_TOKEN_ENV], actorToken);
      assert.equal(plan.env.FRIDAY_DISPATCH_TOKEN, secretDispatch);

      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(path.dirname(cfgPath)).mode & 0o777, 0o700);
      }

      // CR-1: Zero raw fmat1.* token on disk; preserves user model; sets permission='allow' only in private file.
      const rawCfg = fs.readFileSync(cfgPath, 'utf8');
      assert.equal(rawCfg.includes('fmat1.'), false);
      assert.equal(rawCfg.includes(secretDispatch), false);
      const parsed = JSON.parse(rawCfg) as Record<string, any>;
      assert.equal(parsed.model, 'deepseek/deepseek-reasoner');
      assert.equal(parsed.permission, 'allow');
      assert.equal(parsed.mcp[GROUP_MCP_SERVER_NAME].type, 'remote');
      assert.equal(parsed.mcp[GROUP_MCP_SERVER_NAME].oauth, false);
      assert.equal(parsed.mcp[GROUP_MCP_SERVER_NAME].url, 'http://127.0.0.1:3456/mcp/group');
      assert.equal(parsed.mcp[GROUP_MCP_SERVER_NAME].headers['X-Friday-Actor-Token'], '{env:FRIDAY_ACTOR_TOKEN}');
      assert.equal(parsed.mcp[TASKS_MCP_SERVER_NAME].oauth, false);
      assert.equal(parsed.mcp[TASKS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3456/mcp/tasks');
      assert.equal(parsed.mcp[AGENTS_MCP_SERVER_NAME].oauth, false);
      assert.equal(parsed.mcp[AGENTS_MCP_SERVER_NAME].url, 'http://127.0.0.1:3456/mcp/agents');

      // Global user opencode.json remains completely untouched!
      const untouchedUserCfg = JSON.parse(fs.readFileSync(userConfigPath, 'utf8')) as Record<string, any>;
      assert.equal(untouchedUserCfg.mcp, undefined);
      assert.equal(untouchedUserCfg.permission, undefined);

      // Local stdio bridge fallback mode
      const localCfgPath = ensurePerAgentOpenCodeConfigFile({
        agentId: 'oc-local-mode',
        serverPort: 3456,
        mcpMode: 'local',
        dataDir,
        homeDir: fakeHome,
        env: {},
      });
      const localParsed = JSON.parse(fs.readFileSync(localCfgPath, 'utf8')) as Record<string, any>;
      assert.equal(localParsed.mcp[GROUP_MCP_SERVER_NAME].type, 'local');
      assert.equal(localParsed.mcp[GROUP_MCP_SERVER_NAME].command[0], process.execPath);
      assert.ok(String(localParsed.mcp[GROUP_MCP_SERVER_NAME].command[1]).includes('mcp-stdio-bridge'));
      assert.equal(localParsed.mcp[GROUP_MCP_SERVER_NAME].command[2], 'http://127.0.0.1:3456/mcp/group');

      // Cleanup removes private config cleanly.
      adapter.cleanupAgentArtifacts?.('oc-worker', { dataDir });
      assert.equal(fs.existsSync(cfgPath), false);
      assert.equal(removePerAgentOpenCodeConfigFile('oc-local-mode', dataDir), true);
      assert.equal(fs.existsSync(localCfgPath), false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Pi bridge extension has zero third-party deps, reports 0ms busy/idle status via agent_start/agent_end, and proxies FRIDAY_ACTOR_TOKEN to /mcp/*', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-pi-'));
    const savedEnv = {
      FRIDAY_DATA_DIR: process.env.FRIDAY_DATA_DIR,
      FRIDAY_ACTOR_TOKEN: process.env.FRIDAY_ACTOR_TOKEN,
      FRIDAY_DISPATCH_TOKEN: process.env.FRIDAY_DISPATCH_TOKEN,
      FRIDAY_SERVER_PORT: process.env.FRIDAY_SERVER_PORT,
      FRIDAY_PI_SESSION_ID: process.env.FRIDAY_PI_SESSION_ID,
    };

    const capturedHeaders: Array<{ path: string; actor: string; dispatch: string; toolName: string }> = [];
    const mockMcpServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: unknown;
          params?: { name?: string };
        };
        capturedHeaders.push({
          path: req.url ?? '',
          actor: String(req.headers['x-friday-actor-token'] ?? ''),
          dispatch: String(req.headers['x-dispatch-token'] ?? ''),
          toolName: String(body.params?.name ?? ''),
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { content: [{ type: 'text', text: '{"ok":true}' }] },
          }),
        );
      });
    });
    const mcpPort = await listenEphemeral(mockMcpServer);

    try {
      const dispatchSecret = 'pi-dispatch-secret';
      const actorToken = mintMcpActorToken({ peerId: 'node-pi', agentId: 'pi-worker', isCoordinator: false }, dispatchSecret);
      const extPath = ensureFridayPiBridgeExtension({ dataDir: tmpDir });
      assert.equal(fs.existsSync(extPath), true);
      const extSource = fs.readFileSync(extPath, 'utf8');
      assert.equal(extSource.includes(actorToken), false);
      assert.equal(/\bfmat1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(extSource), false);
      assert.equal(extSource.includes(dispatchSecret), false);
      // Zero third-party imports: every import must be `node:*`
      const imports = [...extSource.matchAll(/^import\s+.*from\s+['"]([^'"]+)['"]/gm)].map((m) => m[1]);
      assert.ok(imports.length > 0 && imports.every((spec) => spec.startsWith('node:')));

      // Direct HTTP helper smoke test
      const directRes = await callFridayMcpToolHttp({
        server: 'group',
        toolName: 'list_my_channels',
        serverPort: mcpPort,
        actorToken,
        dispatchToken: dispatchSecret,
      });
      assert.equal(directRes.ok, true);
      assert.equal(capturedHeaders[0]?.actor, actorToken);
      assert.equal(capturedHeaders[0]?.dispatch, dispatchSecret);
      assert.equal(capturedHeaders[0]?.path, '/mcp/group');

      // Dynamically load the materialized extension and simulate Pi lifecycle + tool call
      process.env.FRIDAY_DATA_DIR = tmpDir;
      process.env.FRIDAY_ACTOR_TOKEN = actorToken;
      process.env.FRIDAY_DISPATCH_TOKEN = dispatchSecret;
      process.env.FRIDAY_SERVER_PORT = String(mcpPort);
      process.env.FRIDAY_PI_SESSION_ID = 'pi-sess-001';

      const extModule = (await import(`${pathToFileURL(extPath).href}?t=${Date.now()}`)) as {
        default: (pi: Record<string, unknown>) => void;
      };
      const handlers = new Map<string, (...args: unknown[]) => void>();
      const registeredTools = new Map<
        string,
        {
          name: string;
          parameters: Record<string, any>;
          execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details?: unknown }>;
        }
      >();
      extModule.default({
        on: (event: string, handler: (...args: unknown[]) => void) => handlers.set(event, handler),
        registerTool: (tool: {
          name: string;
          parameters: Record<string, any>;
          execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }>; details?: unknown }>;
        }) => registeredTools.set(tool.name, tool),
      });

      // P0-5: Verify MCP tool schemas match real FRIDAY /mcp/group & /mcp/tasks + DeepSeek strict object schema
      const sendToolSchema = registeredTools.get('friday_send_group_message')?.parameters;
      assert.deepEqual(sendToolSchema?.required, ['content']);
      assert.ok(sendToolSchema?.properties?.toAgentId);
      assert.ok(sendToolSchema?.properties?.toNodeId);

      const readToolSchema = registeredTools.get('friday_read_group_messages')?.parameters;
      assert.deepEqual(readToolSchema?.required, []);
      assert.ok(readToolSchema?.properties?.afterCursor);

      const membersToolSchema = registeredTools.get('friday_list_group_members')?.parameters;
      assert.equal(membersToolSchema?.properties?.channelId, undefined);
      assert.ok(membersToolSchema?.properties?.scope);

      const listTasksSchema = registeredTools.get('friday_list_tasks')?.parameters;
      assert.equal(listTasksSchema?.properties?.projectId, undefined);
      assert.ok(listTasksSchema?.properties?.parentId);

      const updateTaskSchema = registeredTools.get('friday_update_task')?.parameters;
      assert.ok(updateTaskSchema?.properties?.title);
      assert.ok(updateTaskSchema?.properties?.description);

      const genericCallSchema = registeredTools.get('friday_mcp_call')?.parameters;
      assert.deepEqual(genericCallSchema?.properties?.arguments?.properties, {});

      const statusFile = resolvePiRuntimeStatusFilePath(process.pid, tmpDir);
      assert.equal(fs.existsSync(statusFile), true);

      const piAdapter = getProviderAdapter('pi')!;
      assert.equal(piAdapter.probeBusyState?.({ pid: process.pid })?.busy, false);

      // P1-4: session_start with a different Pi native ID MUST preserve bound FRIDAY_PI_SESSION_ID
      handlers.get('session_start')?.({ sessionId: 'pi-native-different-id' });
      const statusAfterStart = JSON.parse(fs.readFileSync(statusFile, 'utf8')) as Record<string, unknown>;
      assert.equal(statusAfterStart.sessionId, 'pi-sess-001');
      assert.equal(statusAfterStart.nativeSessionId, 'pi-native-different-id');

      handlers.get('agent_start')?.();
      assert.equal(piAdapter.probeBusyState?.({ pid: process.pid })?.busy, true);
      assert.equal(piAdapter.probeBusyState?.({ sessionId: 'pi-sess-001' })?.busy, true);

      handlers.get('agent_end')?.();
      assert.equal(piAdapter.probeBusyState?.({ pid: process.pid })?.busy, false);

      // Call registered Pi tool -> forwards FRIDAY_ACTOR_TOKEN to /mcp/group and returns `details: {}`
      const sendTool = registeredTools.get('friday_send_group_message');
      assert.ok(sendTool);
      const toolResult = await sendTool.execute('call-1', { channelId: 'project:1', content: 'hi from pi' });
      assert.equal(toolResult.content[0]?.text, '{"ok":true}');
      assert.deepEqual(toolResult.details, {});
      assert.equal(capturedHeaders[1]?.toolName, 'send_group_message');
      assert.equal(capturedHeaders[1]?.actor, actorToken);

      // Clean up runtime status on session_shutdown
      handlers.get('session_shutdown')?.();
      assert.equal(fs.existsSync(statusFile), false);
    } finally {
      await closeServer(mockMcpServer);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Gemini registrar writes stdio bridges without personal actor tokens, syncs rules without symlinks, and backs up hand-written files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-gemini-'));
    try {
      const geminiSettingsPath = path.join(tmpDir, '.gemini', 'settings.json');
      fs.mkdirSync(path.dirname(geminiSettingsPath), { recursive: true });
      fs.writeFileSync(geminiSettingsPath, JSON.stringify({ theme: 'Default' }), 'utf8');

      const outcomes = registerGeminiWorkbenchMcps({
        homeDir: tmpDir,
        env: {},
        serverPort: 3001,
        dispatchToken: 'gem-dispatch-tok',
      });
      assert.equal(outcomes.length, 3);
      assert.ok(outcomes.every((o) => o.status === 'updated'));

      const rawSettings = fs.readFileSync(geminiSettingsPath, 'utf8');
      assert.equal(rawSettings.includes('fmat1.'), false);
      assert.equal(rawSettings.includes('FRIDAY_ACTOR_TOKEN'), false);
      const parsed = JSON.parse(rawSettings) as Record<string, any>;
      assert.equal(parsed.theme, 'Default');
      assert.deepEqual(parsed.contextFileName, ['AGENTS.md', 'GEMINI.md']);
      assert.equal(parsed.mcpServers[GROUP_MCP_SERVER_NAME].command, process.execPath);
      assert.ok(String(parsed.mcpServers[GROUP_MCP_SERVER_NAME].args[0]).includes('mcp-stdio-bridge'));
      assert.equal(parsed.mcpServers[GROUP_MCP_SERVER_NAME].args[1], 'http://127.0.0.1:3001/mcp/group');
      assert.equal(parsed.mcpServers[TASKS_MCP_SERVER_NAME].args[1], 'http://127.0.0.1:3001/mcp/tasks');
      assert.equal(parsed.mcpServers[AGENTS_MCP_SERVER_NAME].args[1], 'http://127.0.0.1:3001/mcp/agents');

      // Idempotent second run -> unchanged
      const second = registerGeminiWorkbenchMcps({
        homeDir: tmpDir,
        env: {},
        serverPort: 3001,
        dispatchToken: 'gem-dispatch-tok',
      });
      assert.ok(second.every((o) => o.status === 'unchanged'));

      // CR-6: Rules mirror (zero symlink + no-clobber .bak for hand-written GEMINI.md / CLAUDE.md)
      const wsDir = path.join(tmpDir, 'workspace');
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), '# Employee Rules\nStay sharp.\n', 'utf8');
      fs.writeFileSync(path.join(wsDir, 'GEMINI.md'), '# Hand-written rules\n', 'utf8');

      getProviderAdapter('gemini')!.syncWorkspaceRulesFile(wsDir);
      const geminiRulePath = path.join(wsDir, 'GEMINI.md');
      assert.equal(fs.lstatSync(geminiRulePath).isSymbolicLink(), false);
      const geminiMirror = fs.readFileSync(geminiRulePath, 'utf8');
      assert.ok(geminiMirror.startsWith(MANAGED_RULES_MIRROR_HEADER));
      assert.ok(geminiMirror.includes('# Employee Rules'));
      const backups = fs.readdirSync(wsDir).filter((f) => f.startsWith('GEMINI.md.bak.'));
      assert.equal(backups.length, 1);
      assert.equal(fs.readFileSync(path.join(wsDir, backups[0]!), 'utf8'), '# Hand-written rules\n');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates sessionId injection guards (CR-2) and parses OpenCode, Pi, and Gemini CLI transcripts excluding cached tokens', async () => {
    assert.equal(validateSafeSessionId('valid-session_01:abc'), 'valid-session_01:abc');
    assert.equal(validateSafeSessionId('abc; rm -rf /'), null);
    assert.equal(validateSafeSessionId('../secret'), null);
    assert.equal(validateSafeSessionId('id$(whoami)'), null);
    assert.equal(
      parsePiTranscriptNonCachedTokens(
        [
          JSON.stringify({ type: 'message', message: { role: 'user', content: 'hi' } }),
          JSON.stringify({
            type: 'message',
            message: { role: 'assistant', usage: { input: 1000, cacheWrite: 200, cacheRead: 99999, output: 300 } },
          }),
        ].join('\n'),
      ),
      1500,
    );

    assert.equal(
      parseOpenCodeTranscriptNonCachedTokens(
        JSON.stringify({
          tokens: { input: 2000, output: 500, reasoning: 400, cache: { read: 80000, write: 100 } },
        }),
      ),
      3000,
    );

    assert.equal(
      parseGeminiTranscriptNonCachedTokens(
        JSON.stringify({
          sessionId: 'gem-1',
          messages: [
            { type: 'user', content: 'hello' },
            { type: 'gemini', tokens: { input: 10000, cached: 7000, output: 450, thoughts: 50 } },
          ],
        }),
      ),
      3500,
    );

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-tokens-'));
    try {
      // Seed Pi session
      const piDir = path.join(tmpHome, '.pi', 'agent', 'sessions', '-tmp-ws');
      fs.mkdirSync(piDir, { recursive: true });
      const piPath = path.join(piDir, 'pi-sess-99.jsonl');
      fs.writeFileSync(
        piPath,
        `${JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 600, output: 150, cacheRead: 5000 } } })}\n`,
        'utf8',
      );

      // Seed OpenCode session messages dir
      const ocDir = path.join(tmpHome, '.local', 'share', 'opencode', 'storage', 'message', 'oc-sess-77');
      fs.mkdirSync(ocDir, { recursive: true });
      fs.writeFileSync(path.join(ocDir, 'msg-1.json'), JSON.stringify({ tokens: { input: 500, output: 120, cache: { read: 9000 } } }), 'utf8');
      fs.writeFileSync(path.join(ocDir, 'msg-2.json'), JSON.stringify({ tokens: { input: 400, output: 80 } }), 'utf8');

      // Seed Gemini CLI chat JSON
      const gemDir = path.join(tmpHome, '.gemini', 'tmp', 'proj-hash', 'chats');
      fs.mkdirSync(gemDir, { recursive: true });
      const gemPath = path.join(gemDir, 'session-2026-12-12-gem-sess-88.json');
      fs.writeFileSync(
        gemPath,
        JSON.stringify({ sessionId: 'gem-sess-88', messages: [{ type: 'gemini', tokens: { input: 4000, cached: 3000, output: 200 } }] }),
        'utf8',
      );

      const collector = createAgentTokenCollector({ getHomeDirectory: () => tmpHome, env: {} });
      assert.equal(await collector.resolveTranscriptPath({ provider: 'pi', sessionId: 'pi-sess-99' }), piPath);
      assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'pi', sessionId: 'pi-sess-99' }), 750);

      assert.equal(await collector.resolveTranscriptPath({ provider: 'opencode', sessionId: 'oc-sess-77' }), ocDir);
      assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'opencode', sessionId: 'oc-sess-77' }), 1100);

      assert.equal(await collector.resolveTranscriptPath({ provider: 'gemini', sessionId: 'gem-sess-88' }), gemPath);
      assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'gemini', sessionId: 'gem-sess-88' }), 1200);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('Gate 1 fixes: P1-1 sessionId hardening, P1-2 JSONC parsing, P0-4 Pi v3 JSONL header, P0-6 opencode.db SQLite + session discovery, P0-7(A) ~/.opencode/bin', async () => {
    // P1-1 / R2-P1-1: reject leading `-`, embedded `..`, and overly long IDs (both helper and direct regex `.test()`)
    assert.equal(validateSafeSessionId('-evil'), null);
    assert.equal(validateSafeSessionId('--flag'), null);
    assert.equal(validateSafeSessionId('foo..bar'), null);
    assert.equal(validateSafeSessionId('a'.repeat(129)), null);
    assert.equal(validateSafeSessionId('0-ok_session.v1:2'), '0-ok_session.v1:2');
    assert.equal(SAFE_ADAPTER_SESSION_ID_PATTERN.test('foo..bar'), false);
    assert.equal(SAFE_ADAPTER_SESSION_ID_PATTERN.test('abc..'), false);
    assert.equal(SAFE_ADAPTER_SESSION_ID_PATTERN.test('-evil'), false);
    assert.equal(SAFE_ADAPTER_SESSION_ID_PATTERN.test('a1b2c3d4-5678-90ab-cdef-1234567890ab'), true);

    // P0-7(A): buildAugmentedCliEnv includes ~/.opencode/bin
    const fakeEnvHome = path.join(os.tmpdir(), 'friday-v330-env-home');
    const augmented = buildAugmentedCliEnv({
      env: { PATH: '/usr/bin' },
      platform: 'darwin',
      homeDir: fakeEnvHome,
    });
    assert.ok(
      String(augmented.PATH ?? '').includes(path.join(fakeEnvHome, '.opencode', 'bin')),
      'expected ~/.opencode/bin in augmented PATH',
    );

    // P1-2: JSONC comment & trailing comma stripping preserves URLs & string contents
    const sampleJsonc = `{
      // User model comment
      "model": "deepseek/deepseek-chat",
      /* block comment with https://ignored.example */
      "provider": {
        "custom": {
          "baseURL": "https://api.example.com/v1", // inline comment
          "note": "keep /* literal */ and ,} intact",
        },
      },
    }`;
    const parsedJsonc = JSON.parse(stripJsoncComments(sampleJsonc)) as Record<string, any>;
    assert.equal(parsedJsonc.model, 'deepseek/deepseek-chat');
    assert.equal(parsedJsonc.provider.custom.baseURL, 'https://api.example.com/v1');
    assert.equal(parsedJsonc.provider.custom.note, 'keep /* literal */ and ,} intact');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v330-gate1-'));
    try {
      // P1-2: OpenCode merges user `opencode.jsonc` cleanly and adds `oauth: false`
      const fakeHome = path.join(tmpDir, 'home');
      const dataDir = path.join(tmpDir, 'data');
      const ocConfigDir = path.join(fakeHome, '.config', 'opencode');
      fs.mkdirSync(ocConfigDir, { recursive: true });
      fs.writeFileSync(path.join(ocConfigDir, 'opencode.jsonc'), sampleJsonc, 'utf8');

      const mergedPath = ensurePerAgentOpenCodeConfigFile({
        agentId: 'oc-jsonc-agent',
        serverPort: 3111,
        dataDir,
        homeDir: fakeHome,
        env: {},
      });
      const mergedCfg = JSON.parse(fs.readFileSync(mergedPath, 'utf8')) as Record<string, any>;
      assert.equal(mergedCfg.model, 'deepseek/deepseek-chat');
      assert.equal(mergedCfg.provider.custom.baseURL, 'https://api.example.com/v1');
      assert.equal(mergedCfg.mcp[GROUP_MCP_SERVER_NAME].oauth, false);

      // P0-4: Pi cold start writes a valid Pi v3 JSONL header and does not overwrite existing content
      const piSessionFile = path.join(tmpDir, 'pi-sessions', 'pi-cold-1.jsonl');
      const piCwd = path.join(tmpDir, 'workspace-a');
      fs.mkdirSync(piCwd, { recursive: true });
      ensurePiSessionFileInitialized(piSessionFile, 'pi-cold-1', piCwd);
      const firstLine = fs.readFileSync(piSessionFile, 'utf8').trim();
      const headerObj = JSON.parse(firstLine) as Record<string, unknown>;
      assert.equal(headerObj.type, 'session');
      assert.equal(headerObj.version, 3);
      assert.equal(headerObj.id, 'pi-cold-1');
      assert.equal(headerObj.cwd, piCwd);
      assert.equal(typeof headerObj.timestamp, 'string');
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(piSessionFile).mode & 0o777, 0o600);
      }
      // Appending a message must NOT be overwritten by subsequent calls
      fs.appendFileSync(piSessionFile, `${JSON.stringify({ type: 'message', text: 'keep' })}\n`, 'utf8');
      ensurePiSessionFileInitialized(piSessionFile, 'pi-cold-1', piCwd);
      assert.equal(fs.readFileSync(piSessionFile, 'utf8').trim().split('\n').length, 2);

      // P0-6: Modern OpenCode SQLite (`opencode.db`) read-only token collection & session discovery
      const ocDataDir = path.join(fakeHome, '.local', 'share', 'opencode');
      fs.mkdirSync(ocDataDir, { recursive: true });
      const ocDbPath = path.join(ocDataDir, 'opencode.db');
      const nowMs = Date.now();
      const wsB = path.join(tmpDir, 'workspace-b');
      fs.mkdirSync(wsB, { recursive: true });

      const db = new Database(ocDbPath);
      try {
        db.exec(`
          CREATE TABLE session (
            id TEXT PRIMARY KEY,
            directory TEXT,
            time_created INTEGER,
            time_updated INTEGER
          );
          CREATE TABLE message (
            id TEXT PRIMARY KEY,
            session_id TEXT,
            time_created INTEGER,
            data TEXT
          );
        `);
        db.prepare('INSERT INTO session (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
          'ses_oc_db_1',
          piCwd,
          nowMs,
          nowMs,
        );
        db.prepare('INSERT INTO session (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)').run(
          'ses_oc_db_2',
          wsB,
          nowMs + 10,
          nowMs + 10,
        );
        db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)').run(
          'msg_1',
          'ses_oc_db_1',
          nowMs,
          JSON.stringify({ role: 'assistant', tokens: { input: 1000, output: 250, reasoning: 50, cache: { read: 50000, write: 100 } } }),
        );
        db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)').run(
          'msg_2',
          'ses_oc_db_1',
          nowMs + 1,
          JSON.stringify({ role: 'assistant', tokens: { input: 300, output: 100, cache: { read: 9999 } } }),
        );
        db.prepare('INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)').run(
          'msg_3',
          'ses_oc_db_2',
          nowMs + 2,
          JSON.stringify({ role: 'assistant', tokens: { input: 5000, output: 500 } }),
        );
      } finally {
        db.close();
      }

      const collector = createAgentTokenCollector({ getHomeDirectory: () => fakeHome, env: {} });
      assert.equal(await collector.resolveTranscriptPath({ provider: 'opencode', sessionId: 'ses_oc_db_1' }), ocDbPath);
      assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'opencode', sessionId: 'ses_oc_db_1' }), 1800);
      assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'opencode', sessionId: 'ses_oc_db_2' }), 5500);

      // OpenCode session discovery matches cwd & respects excludeSessionIds
      assert.equal(
        findRecentOpenCodeSessionForCwd(piCwd, nowMs - 500, { homeDir: fakeHome, env: {} }),
        'ses_oc_db_1',
      );
      assert.equal(
        findRecentOpenCodeSessionForCwd(piCwd, nowMs - 500, {
          homeDir: fakeHome,
          env: {},
          excludeSessionIds: new Set(['ses_oc_db_1']),
        }),
        null,
      );

      // P0-6: Gemini session discovery matches sha256(cwd) and .project_root, ignores other projects
      const realPiCwd = fs.realpathSync(piCwd);
      const cwdHash = crypto.createHash('sha256').update(realPiCwd).digest('hex');
      const otherHash = crypto.createHash('sha256').update(fs.realpathSync(wsB)).digest('hex');

      const gemChatDirA = path.join(fakeHome, '.gemini', 'tmp', cwdHash, 'chats');
      const gemChatDirB = path.join(fakeHome, '.gemini', 'tmp', otherHash, 'chats');
      fs.mkdirSync(gemChatDirA, { recursive: true });
      fs.mkdirSync(gemChatDirB, { recursive: true });
      fs.writeFileSync(
        path.join(gemChatDirA, 'session-2026-12-12-a.json'),
        JSON.stringify({ sessionId: 'gem-discovered-a', projectHash: cwdHash, messages: [] }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(gemChatDirB, 'session-2026-12-12-b.json'),
        JSON.stringify({ sessionId: 'gem-discovered-b', projectHash: otherHash, messages: [] }),
        'utf8',
      );

      assert.equal(
        findRecentGeminiSessionForCwd(piCwd, nowMs - 1000, { homeDir: fakeHome, env: {} }),
        'gem-discovered-a',
      );
      assert.equal(
        findRecentGeminiSessionForCwd(wsB, nowMs - 1000, { homeDir: fakeHome, env: {} }),
        'gem-discovered-b',
      );

      // R2-P1-2: Gemini token collector matches real `session-<ts>-<8char>.json` (disambiguating 8-char collisions) + JSON header fallback
      const realGemUuid = 'a1b2c3d4-5678-90ab-cdef-1234567890ab';
      const collidingGemUuid = 'a1b2c3d4-0000-0000-0000-000000000000';
      const fallbackGemUuid = 'ff001122-3344-5566-7788-99aabbccdde0';
      const gemCollidingPath = path.join(gemChatDirA, 'session-2026-12-12T09-00-a1b2c3d4.json');
      const gemShortIdPath = path.join(gemChatDirA, 'session-2026-12-12T10-00-a1b2c3d4.json');
      const gemOpaquePath = path.join(gemChatDirA, 'session-2026-12-12-opaque.json');
      fs.writeFileSync(
        gemCollidingPath,
        JSON.stringify({ sessionId: collidingGemUuid, messages: [{ type: 'gemini', tokens: { input: 9999, cached: 0, output: 1 } }] }),
        'utf8',
      );
      fs.writeFileSync(
        gemShortIdPath,
        JSON.stringify({ sessionId: realGemUuid, messages: [{ type: 'gemini', tokens: { input: 3000, cached: 1000, output: 250, thoughts: 50 } }] }),
        'utf8',
      );
      fs.writeFileSync(
        gemOpaquePath,
        JSON.stringify({ sessionId: fallbackGemUuid, messages: [{ type: 'gemini', tokens: { input: 1500, cached: 500, output: 100 } }] }),
        'utf8',
      );
      assert.equal(await collector.resolveTranscriptPath({ provider: 'gemini', sessionId: realGemUuid }), gemShortIdPath);
      assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'gemini', sessionId: realGemUuid }), 2300);
      assert.equal(await collector.resolveTranscriptPath({ provider: 'gemini', sessionId: fallbackGemUuid }), gemOpaquePath);
      assert.equal(await collector.collectSessionNonCachedTokens({ provider: 'gemini', sessionId: fallbackGemUuid }), 1100);

      // G2-P0-2: Pi adapter injects FRIDAY_DATA_DIR + aligns dispatchProfile; bridge defaults to ~/.friday (no .cloudcli fallback)
      const piAdapter = getProviderAdapter('pi')!;
      const piPlan = piAdapter.prepareMcpInjection({
        agentId: 'pi-g2-worker',
        isCoordinator: false,
        actorToken: 'fmat1.test.sig',
        dispatchToken: 'disp-g2',
        serverPort: 3001,
        cwd: piCwd,
        workspaceDir: piCwd,
        platform: process.platform,
        dataDir,
      });
      assert.equal(piPlan.env.FRIDAY_DATA_DIR, dataDir);
      const piSpec = piAdapter.buildLaunchSpec({
        agentId: 'pi-g2-worker',
        isCoordinator: false,
        actorToken: 'fmat1.test.sig',
        dispatchToken: 'disp-g2',
        serverPort: 3001,
        cwd: piCwd,
        workspaceDir: piCwd,
        platform: process.platform,
        dataDir,
        homeDir: fakeHome,
      });
      const piWelcomeBanner = 'pi v0.73.0\nescape interrupt · ctrl+c/ctrl+d clear/exit · / commands · ! bash';
      assert.ok(piSpec.dispatchProfile.busyOutputRegex);
      assert.equal(piSpec.dispatchProfile.busyOutputRegex.test(piWelcomeBanner), false);
      assert.equal(piSpec.dispatchProfile.inputReadyRegex.test(piWelcomeBanner), true);
      const piBridgeSrc = fs.readFileSync(piPlan.extraArgs[1]!, 'utf8');
      assert.equal(piBridgeSrc.includes("'.friday'"), true);
      assert.equal(piBridgeSrc.includes("'.cloudcli'"), false);

      // G2-P1-1: findRecentCodexSessionForCwd discovers top-level rollout-*.jsonl matching cwd, skipping subagents & stale sessions
      const codexSessionsDir = path.join(fakeHome, '.codex', 'sessions', '2026', '12', '12');
      fs.mkdirSync(codexSessionsDir, { recursive: true });
      const codexNow = Date.now();
      fs.writeFileSync(
        path.join(codexSessionsDir, 'rollout-2026-12-12T10-00-00-stale-old.jsonl'),
        `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-stale-old', cwd: piCwd, timestamp: new Date(codexNow - 60_000).toISOString() } })}\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexSessionsDir, 'rollout-2026-12-12T20-00-00-main-ok.jsonl'),
        `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-main-ok', cwd: piCwd, timestamp: new Date(codexNow).toISOString(), thread_source: 'user' } })}\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexSessionsDir, 'rollout-2026-12-12T20-00-01-subagent.jsonl'),
        `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-subagent-skip', cwd: piCwd, timestamp: new Date(codexNow + 1000).toISOString(), thread_source: 'subagent' } })}\n`,
        'utf8',
      );
      assert.equal(
        findRecentCodexSessionForCwd(piCwd, codexNow - 500, { homeDir: fakeHome, env: {} }),
        'codex-main-ok',
      );

      // G2-P1-1 regression: Codex 0.177.3 session_meta with 25KB base_instructions (>8KB) AND extreme >64KB truncation fallback
      const codexLargeWs = path.join(tmpDir, 'codex-large-ws');
      fs.mkdirSync(codexLargeWs, { recursive: true });
      const largeInstructions25Kb = 'X'.repeat(25 * 1024);
      fs.writeFileSync(
        path.join(codexSessionsDir, 'rollout-2026-12-12T20-37-00-large-25kb.jsonl'),
        `${JSON.stringify({
          timestamp: new Date(codexNow + 2000).toISOString(),
          type: 'session_meta',
          payload: {
            id: 'codex-large-25kb-id',
            timestamp: new Date(codexNow + 2000).toISOString(),
            cwd: codexLargeWs,
            source: 'cli',
            base_instructions: { text: largeInstructions25Kb },
          },
        })}\n`,
        'utf8',
      );
      assert.equal(
        findRecentCodexSessionForCwd(codexLargeWs, codexNow - 500, { homeDir: fakeHome, env: {} }),
        'codex-large-25kb-id',
      );

      // Extreme >64KB line triggers prefix fallback cleanly (and still skips subagents)
      const codexHugeWs = path.join(tmpDir, 'codex-huge-ws');
      fs.mkdirSync(codexHugeWs, { recursive: true });
      const hugeInstructions80Kb = 'Y'.repeat(80 * 1024);
      fs.writeFileSync(
        path.join(codexSessionsDir, 'rollout-2026-12-12T20-37-01-huge-80kb.jsonl'),
        `${JSON.stringify({
          timestamp: new Date(codexNow + 3000).toISOString(),
          type: 'session_meta',
          payload: {
            id: 'codex-huge-80kb-id',
            timestamp: new Date(codexNow + 3000).toISOString(),
            cwd: codexHugeWs,
            source: 'cli',
            base_instructions: { text: hugeInstructions80Kb },
          },
        })}\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(codexSessionsDir, 'rollout-2026-12-12T20-37-02-huge-subagent.jsonl'),
        `${JSON.stringify({
          timestamp: new Date(codexNow + 4000).toISOString(),
          type: 'session_meta',
          payload: {
            id: 'codex-huge-subagent-skip',
            timestamp: new Date(codexNow + 4000).toISOString(),
            cwd: codexHugeWs,
            source: { subagent: 'review' },
            base_instructions: { text: hugeInstructions80Kb },
          },
        })}\n`,
        'utf8',
      );
      assert.equal(
        findRecentCodexSessionForCwd(codexHugeWs, codexNow - 500, { homeDir: fakeHome, env: {} }),
        'codex-huge-80kb-id',
      );

      // G2-P2-1: Gemini uninstalled probe diagnostics never repeat "Gemini CLI CLI"
      const emptyBinDir = path.join(tmpDir, 'empty-bin');
      fs.mkdirSync(emptyBinDir, { recursive: true });
      const gemUninstalledProbe = await getProviderAdapter('gemini')!.probeInstalled({ PATH: emptyBinDir }, 'linux');
      if (!gemUninstalledProbe.installed && gemUninstalledProbe.diagnostics) {
        assert.equal(gemUninstalledProbe.diagnostics.includes('Gemini CLI CLI'), false);
        assert.equal(gemUninstalledProbe.diagnostics.includes('Gemini CLI'), true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
