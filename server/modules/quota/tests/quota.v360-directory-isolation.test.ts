import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, type TestContext } from 'node:test';

import express from 'express';

import {
  QUOTA_TARGET_NODE_HEADER,
  type ProviderQuotaSnapshot,
  type QuotaPoolProviderId,
} from '@shared/quota-contract.js';
import {
  createAgentTokenCollector,
  findRecentCodexSessionForCwd,
  getProviderAdapter,
  resolveClaudeProjectDirs,
} from '@/modules/providers/index.js';
import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';
import { openLedger } from '@/modules/quota/accounts/ledger.js';
import { copyTranscriptToManagedDirIfNeeded } from '@/modules/quota/accounts/managed-dirs.js';
import { createQuotaRouter } from '@/modules/quota/quota.routes.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';
import { inspectProviderSessions, reopenProviderSessions } from '@/modules/quota/quota.sessions.js';
import {
  ensureClaudeProjectTrusted,
  ensureCodexProjectTrusted,
  hasClaudeSessionTranscript,
  type PtySessionEntry,
} from '@/modules/websocket/index.js';
import { resolveManagedAccountDir } from '@/shared/cli-paths.js';

function createMemoryRing(): { map: Map<string, string>; ring: RingFactory } {
  const map = new Map<string, string>();
  const ring: RingFactory = (service, name) => {
    const id = `${service}:${name}`;
    return {
      read: () => map.get(id) ?? null,
      replace(before, next) {
        if ((map.get(id) ?? null) !== before) throw new Error('ACCOUNT_CHANGED');
        if (next === null) map.delete(id);
        else map.set(id, next);
      },
    };
  };
  return { map, ring };
}

function makeHttpServer(app: express.Express): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function makeFixture(t: TestContext) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-v360-iso-')));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const dataDir = path.join(homeDir, '.friday');
  const codexDir = path.join(homeDir, '.codex');
  const claudeDir = path.join(homeDir, '.claude');
  const geminiConfigDir = path.join(homeDir, '.gemini', 'config');
  fs.mkdirSync(codexDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(geminiConfigDir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    FRIDAY_DATA_DIR: dataDir,
    PATH: '/usr/bin:/bin',
  };
  const { map, ring } = createMemoryRing();
  return { homeDir, dataDir, codexDir, claudeDir, geminiConfigDir, env, map, ring };
}

describe('v3.6.0 Wave 1: Claude/Codex directory isolation, Contract A, autoSwitch, shared_session & AGY self-healing', () => {
  it('isolates Claude & Codex managed accounts under <dataDir>/accounts/ with 0700/0600 perms, syncs MCP/trust/skills, and never mutates host defaults or keychain', async (t) => {
    const f = makeFixture(t);
    const prevUmask = process.platform !== 'win32' ? process.umask(0o002) : null;
    if (prevUmask !== null) t.after(() => process.umask(prevUmask));

    // Seed host defaults + skills + local-dispatch-token for FRIDAY MCP auto-sync.
    fs.mkdirSync(path.join(f.codexDir, 'skills', 'demo-skill'), { recursive: true });
    fs.mkdirSync(path.join(f.claudeDir, 'skills', 'demo-skill'), { recursive: true });
    fs.mkdirSync(f.dataDir, { recursive: true, mode: 0o700 });
    const dispatchToken = 'd'.repeat(64);
    fs.writeFileSync(path.join(f.dataDir, 'local-dispatch-token'), `${dispatchToken}\n`, { mode: 0o600 });

    const hostCodexConfig = [
      'model = "gpt-5.4"',
      'web_search = "live"',
      '[mcp_servers.custom]',
      'command = "my-mcp"',
      '[projects."/workspace/alpha"]',
      'trust_level = "trusted"',
      '',
    ].join('\n');
    const hostCodexAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { account_id: 'ws-default', access_token: 'tok-default-' + randomUUID() },
    });
    fs.writeFileSync(path.join(f.codexDir, 'config.toml'), hostCodexConfig, { mode: 0o600 });
    fs.writeFileSync(path.join(f.codexDir, 'auth.json'), hostCodexAuth, { mode: 0o600 });

    const hostClaudeSettings = JSON.stringify({ env: { CUSTOM_FLAG: '1' }, hooks: ['h1'] });
    const hostClaudeCreds = JSON.stringify({ claudeAiOauth: { accessToken: 'claude-default-' + randomUUID() } });
    const hostClaudeJson = JSON.stringify({
      oauthAccount: { accountUuid: 'u-default', organizationUuid: 'org-default', emailAddress: 'default@example.test' },
      projects: { '/workspace/alpha': { hasTrustDialogAccepted: true } },
      mcpServers: { userMcp: { type: 'http', url: 'http://127.0.0.1:9999/mcp' } },
    });
    fs.writeFileSync(path.join(f.claudeDir, 'settings.json'), hostClaudeSettings, { mode: 0o600 });
    fs.writeFileSync(path.join(f.claudeDir, '.credentials.json'), hostClaudeCreds, { mode: 0o600 });
    fs.writeFileSync(path.join(f.homeDir, '.claude.json'), hostClaudeJson, { mode: 0o600 });

    const vault = createQuotaAccountVault({ homeDir: f.homeDir, dataDir: f.dataDir, env: f.env, platform: 'linux' }, f.ring);

    // Capture host defaults -> system_default
    const codexDefault = await vault.captureCurrentLogin({ provider: 'codex', label: 'Host Codex' });
    assert.equal(codexDefault.account.storageKind, 'system_default');
    assert.equal(vault.getLaunchEnv('codex').set.CODEX_HOME, undefined);

    const claudeDefault = await vault.captureCurrentLogin({ provider: 'claude', label: 'Host Claude' });
    assert.equal(claudeDefault.account.storageKind, 'system_default');
    assert.equal(vault.getLaunchEnv('claude').set.CLAUDE_CONFIG_DIR, undefined);

    // Import isolated official accounts -> managed_dir under <dataDir>/accounts/{codex,claude}/<id>
    const isoCodexSrc = fs.mkdtempSync(path.join(f.homeDir, 'iso-codex-'));
    const codexManagedTok = 'tok-managed-' + randomUUID();
    fs.writeFileSync(
      path.join(isoCodexSrc, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'ws-managed', access_token: codexManagedTok } }),
      { mode: 0o600 },
    );
    const codexManaged = await vault.importOfficialProfile!({
      provider: 'codex',
      sourceEnv: { ...f.env, CODEX_HOME: isoCodexSrc },
      addOnly: true,
    });
    assert.equal(codexManaged.account.storageKind, 'managed_dir');
    const codexManagedDir = resolveManagedAccountDir('codex', codexManaged.account.id, { dataDir: f.dataDir });
    assert.ok(fs.existsSync(codexManagedDir));

    const isoClaudeSrc = fs.mkdtempSync(path.join(f.homeDir, 'iso-claude-'));
    const claudeManagedTok = 'claude-managed-' + randomUUID();
    fs.writeFileSync(
      path.join(isoClaudeSrc, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: claudeManagedTok } }),
      { mode: 0o600 },
    );
    fs.writeFileSync(
      path.join(isoClaudeSrc, '.claude.json'),
      JSON.stringify({ oauthAccount: { accountUuid: 'u-managed', organizationUuid: 'org-managed', emailAddress: 'managed@example.test' } }),
      { mode: 0o600 },
    );
    const claudeManaged = await vault.importOfficialProfile!({
      provider: 'claude',
      sourceEnv: { ...f.env, CLAUDE_CONFIG_DIR: isoClaudeSrc },
      addOnly: true,
    });
    assert.equal(claudeManaged.account.storageKind, 'managed_dir');
    const claudeManagedDir = resolveManagedAccountDir('claude', claudeManaged.account.id, { dataDir: f.dataDir });
    assert.ok(fs.existsSync(claudeManagedDir));

    // Verify umask 0002 safety on POSIX (0700 dirs, 0600 files).
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(codexManagedDir).mode & 0o077, 0);
      assert.equal(fs.statSync(path.join(codexManagedDir, 'auth.json')).mode & 0o077, 0);
      assert.equal(fs.statSync(claudeManagedDir).mode & 0o077, 0);
      assert.equal(fs.statSync(path.join(claudeManagedDir, '.credentials.json')).mode & 0o077, 0);
    }

    // Verify MCP, project trust, and skills sync into managed dirs.
    const managedCodexToml = fs.readFileSync(path.join(codexManagedDir, 'config.toml'), 'utf8');
    assert.ok(managedCodexToml.includes('cli_auth_credentials_store = "file"'));
    assert.ok(managedCodexToml.includes('[mcp_servers.custom]'));
    assert.ok(managedCodexToml.includes('[mcp_servers.friday-group]'));
    assert.ok(managedCodexToml.includes('[projects."/workspace/alpha"]'));
    assert.ok(fs.existsSync(path.join(codexManagedDir, 'skills', 'demo-skill')));

    const managedClaudeJson = JSON.parse(fs.readFileSync(path.join(claudeManagedDir, '.claude.json'), 'utf8'));
    assert.equal(managedClaudeJson.projects['/workspace/alpha']?.hasTrustDialogAccepted, true);
    assert.equal(managedClaudeJson.mcpServers?.userMcp?.url, 'http://127.0.0.1:9999/mcp');
    assert.equal(managedClaudeJson.mcpServers?.['friday-group']?.headers?.['X-Dispatch-Token'], dispatchToken);
    assert.equal(managedClaudeJson.oauthAccount?.emailAddress, 'managed@example.test');
    assert.ok(fs.existsSync(path.join(claudeManagedDir, 'skills', 'demo-skill')));

    // Activate managed accounts -> launch env points at managed dirs while host files stay 100% untouched.
    await vault.activateAccount({ provider: 'codex', accountId: codexManaged.account.id });
    assert.equal(vault.getLaunchEnv('codex').set.CODEX_HOME, codexManagedDir);
    assert.equal(fs.readFileSync(path.join(f.codexDir, 'config.toml'), 'utf8'), hostCodexConfig);
    assert.equal(fs.readFileSync(path.join(f.codexDir, 'auth.json'), 'utf8'), hostCodexAuth);

    await vault.activateAccount({ provider: 'claude', accountId: claudeManaged.account.id });
    assert.equal(vault.getLaunchEnv('claude').set.CLAUDE_CONFIG_DIR, claudeManagedDir);
    assert.equal(fs.readFileSync(path.join(f.claudeDir, 'settings.json'), 'utf8'), hostClaudeSettings);
    assert.equal(fs.readFileSync(path.join(f.claudeDir, '.credentials.json'), 'utf8'), hostClaudeCreds);
    assert.equal(fs.readFileSync(path.join(f.homeDir, '.claude.json'), 'utf8'), hostClaudeJson);

    // Zero non-FRIDAY keychain entries touched!
    for (const key of f.map.keys()) {
      assert.ok(key.startsWith('FRIDAY Quota Vault:'), `unexpected OS keychain write: ${key}`);
    }

    // Dynamic trust propagation writes new workspaces to both default and managed dirs.
    const newWorkspace = path.join(f.homeDir, 'proj-beta');
    fs.mkdirSync(newWorkspace, { recursive: true });
    assert.equal(ensureCodexProjectTrusted(newWorkspace, { homeDir: f.homeDir, env: f.env, platform: 'linux' }), true);
    assert.ok(fs.readFileSync(path.join(codexManagedDir, 'config.toml'), 'utf8').includes(newWorkspace));
    assert.equal(ensureClaudeProjectTrusted(newWorkspace, { homeDir: f.homeDir, env: f.env, platform: 'linux' }), true);
    const updatedManagedClaude = JSON.parse(fs.readFileSync(path.join(claudeManagedDir, '.claude.json'), 'utf8'));
    assert.equal(updatedManagedClaude.projects?.[newWorkspace]?.hasTrustDialogAccepted, true);
  });

  it('migrates legacy v1 .vault ledger smoothly to directory isolation and preserves history transcripts on account deletion', async (t) => {
    const f = makeFixture(t);
    const tokA = 'tok-legacy-a-' + randomUUID();
    const tokB = 'tok-legacy-b-' + randomUUID();
    fs.writeFileSync(
      path.join(f.codexDir, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'ws-a', access_token: tokA } }),
      { mode: 0o600 },
    );

    // Seed a real legacy v1 encrypted ledger (no schemaVersion, no storageKind, no activeAccountId).
    const vaultRoot = path.join(f.dataDir, 'quota-accounts');
    const idA = randomUUID();
    const idB = randomUUID();
    const ledger = openLedger<Record<string, unknown>>(vaultRoot, 'codex', f.ring, {
      revision: 3,
      accounts: [],
      recent: [],
    });
    ledger.data.revision = 3;
    ledger.data.accounts = [
      {
        id: idA,
        label: 'Legacy A',
        profile: {
          kind: 'official',
          identity: JSON.stringify(['ws-a', 'ws-a']),
          auth: { auth_mode: 'chatgpt', tokens: { account_id: 'ws-a', access_token: tokA } },
          settings: {},
        },
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: idB,
        label: 'Legacy B',
        profile: {
          kind: 'official',
          identity: JSON.stringify(['ws-b', 'ws-b']),
          auth: { auth_mode: 'chatgpt', tokens: { account_id: 'ws-b', access_token: tokB } },
          settings: {},
        },
        createdAt: '2026-12-02T00:00:00.000Z',
        updatedAt: '2026-12-02T00:00:00.000Z',
      },
    ];
    ledger.prepare()();

    const vault = createQuotaAccountVault({ homeDir: f.homeDir, dataDir: f.dataDir, env: f.env, platform: 'linux' }, f.ring);
    const prepared = await vault.prepareQuotaCollection!('codex');
    assert.equal(prepared.pool.isolationMode, 'directory');
    assert.equal(prepared.pool.activeAccountId, idA);
    assert.equal(prepared.pool.accounts.find((a) => a.id === idA)?.storageKind, 'system_default');
    assert.equal(prepared.pool.accounts.find((a) => a.id === idB)?.storageKind, 'managed_dir');

    const dirB = resolveManagedAccountDir('codex', idB, { dataDir: f.dataDir });
    assert.ok(fs.existsSync(path.join(dirB, 'auth.json')));

    // Add a real session transcript inside dirB, then delete account B -> credentials wiped, transcript preserved!
    const sessDir = path.join(dirB, 'sessions', '2026', '12', '29');
    fs.mkdirSync(sessDir, { recursive: true });
    const rolloutPath = path.join(sessDir, 'rollout-2026-12-29-sid-b1.jsonl');
    fs.writeFileSync(rolloutPath, JSON.stringify({ type: 'session_meta', payload: { id: 'sid-b1', cwd: f.homeDir } }) + '\n');

    await vault.deleteAccount({ provider: 'codex', accountId: idB });
    assert.equal(fs.existsSync(path.join(dirB, 'auth.json')), false, 'credentials must be stripped on delete');
    assert.equal(fs.existsSync(path.join(dirB, 'config.toml')), false);
    assert.equal(fs.existsSync(rolloutPath), true, 'historical session transcript must be preserved');
  });

  it('discovers transcripts, busy status, and copies transcripts read-only across default and managed account dirs', async (t) => {
    const f = makeFixture(t);
    const cwd = path.join(f.homeDir, 'repo');
    fs.mkdirSync(cwd, { recursive: true });

    const claudeAcctDir = resolveManagedAccountDir('claude', 'acct-c1', { dataDir: f.dataDir });
    const codexAcctDir = resolveManagedAccountDir('codex', 'acct-x1', { dataDir: f.dataDir });
    const claudeSid = randomUUID();
    const codexSid = `019d-${randomUUID()}`;

    const encodedDirs = resolveClaudeProjectDirs(cwd, { claudeConfigDir: claudeAcctDir });
    fs.mkdirSync(encodedDirs[0]!, { recursive: true });
    const claudeTranscript = path.join(encodedDirs[0]!, `${claudeSid}.jsonl`);
    fs.writeFileSync(claudeTranscript, JSON.stringify({ sessionId: claudeSid, cwd }) + '\n');

    const codexSessDir = path.join(codexAcctDir, 'sessions', '2026', '12', '29');
    fs.mkdirSync(codexSessDir, { recursive: true });
    const codexTranscript = path.join(codexSessDir, `rollout-2026-12-29T10-00-00-${codexSid}.jsonl`);
    fs.writeFileSync(
      codexTranscript,
      JSON.stringify({ type: 'session_meta', payload: { id: codexSid, cwd, timestamp: new Date().toISOString() } }) + '\n',
    );

    // Claude project dirs + transcript check finds transcript in managed dir without explicit override.
    assert.equal(hasClaudeSessionTranscript(cwd, claudeSid, { homeDir: f.homeDir, env: f.env }), true);

    // Codex recent session discovery + token collector resolveTranscriptPath find managed dir transcripts.
    const foundCodex = findRecentCodexSessionForCwd(cwd, Date.now() - 10_000, { homeDir: f.homeDir, env: f.env });
    assert.equal(foundCodex, codexSid);

    const collector = createAgentTokenCollector({ getHomeDirectory: () => f.homeDir, env: f.env });
    assert.equal(await collector.resolveTranscriptPath({ provider: 'claude', sessionId: claudeSid }), claudeTranscript);
    assert.equal(await collector.resolveTranscriptPath({ provider: 'codex', sessionId: codexSid }), codexTranscript);

    // Copy transcript read-only into a second managed dir for cross-account resume.
    const claudeAcctDir2 = resolveManagedAccountDir('claude', 'acct-c2', { dataDir: f.dataDir });
    fs.mkdirSync(claudeAcctDir2, { recursive: true, mode: 0o700 });
    const copied = copyTranscriptToManagedDirIfNeeded({
      provider: 'claude',
      targetConfigDir: claudeAcctDir2,
      transcriptPath: claudeTranscript,
      sessionId: claudeSid,
      cwd,
    });
    assert.ok(copied && copied.startsWith(claudeAcctDir2));
    assert.equal(fs.readFileSync(copied!, 'utf8'), fs.readFileSync(claudeTranscript, 'utf8'));
    assert.equal(fs.existsSync(claudeTranscript), true, 'original transcript must remain untouched');

    // Claude busy state probe scans managed dirs too (using env HOME/FRIDAY_DATA_DIR via ClaudeProviderAdapter).
    const prevHome = process.env.HOME;
    const prevDataDir = process.env.FRIDAY_DATA_DIR;
    process.env.HOME = f.homeDir;
    process.env.FRIDAY_DATA_DIR = f.dataDir;
    try {
      const sessionsStatusDir = path.join(claudeAcctDir, 'sessions');
      fs.mkdirSync(sessionsStatusDir, { recursive: true });
      fs.writeFileSync(
        path.join(sessionsStatusDir, `${process.pid}.json`),
        JSON.stringify({ pid: process.pid, sessionId: claudeSid, status: 'busy', statusUpdatedAt: Date.now() }),
      );
      const adapter = getProviderAdapter('claude')!;
      const busy = adapter.probeBusyState!({ pid: process.pid, sessionId: claudeSid });
      assert.equal(busy?.busy, true);
    } finally {
      process.env.HOME = prevHome;
      process.env.FRIDAY_DATA_DIR = prevDataDir;
    }
  });

  it('supports PATCH /api/quota/settings persistence, real standby managed-dir refresh, and autoSwitchOnLimit when exhausted', async (t) => {
    const f = makeFixture(t);
    const vault = createQuotaAccountVault({ homeDir: f.homeDir, dataDir: f.dataDir, env: f.env, platform: 'linux' }, f.ring);

    const tokA = 'tok-a-' + randomUUID();
    const tokB = 'tok-b-' + randomUUID();
    const isoA = fs.mkdtempSync(path.join(f.homeDir, 'iso-a-'));
    const isoB = fs.mkdtempSync(path.join(f.homeDir, 'iso-b-'));
    fs.writeFileSync(path.join(isoA, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-a', access_token: tokA } }), { mode: 0o600 });
    fs.writeFileSync(path.join(isoB, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-b', access_token: tokB } }), { mode: 0o600 });

    const accA = await vault.importOfficialProfile!({ provider: 'codex', sourceEnv: { ...f.env, CODEX_HOME: isoA }, addOnly: true, activateIfUnconfigured: true });
    const accB = await vault.importOfficialProfile!({ provider: 'codex', sourceEnv: { ...f.env, CODEX_HOME: isoB }, addOnly: true });
    assert.equal(accA.account.isActive, true);
    assert.equal(accB.account.isActive, false);

    // Simulate CLI rotating standby account B's token inside its own managed dir.
    const dirB = resolveManagedAccountDir('codex', accB.account.id, { dataDir: f.dataDir });
    const rotatedTokB = 'tok-b-rotated-' + randomUUID();
    fs.writeFileSync(
      path.join(dirB, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'acct-b', access_token: rotatedTokB } }),
      { mode: 0o600 },
    );

    const seenAuthHeaders: string[] = [];
    let aUsedPercent = 20;
    const fetchJson = async (_url: string, opts?: { headers?: Record<string, string> }) => {
      const auth = opts?.headers?.Authorization ?? '';
      seenAuthHeaders.push(auth);
      const isB = auth === `Bearer ${rotatedTokB}`;
      const used = isB ? 15 : aUsedPercent;
      return {
        statusCode: 200,
        body: {
          plan_type: 'pro',
          rate_limit: {
            primary_window: { used_percent: used, reset_at: Math.floor(Date.now() / 1000) + 3600 },
          },
        },
        headers: {},
      };
    };

    const service = createQuotaService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      env: f.env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      isCommandInstalled: (cmds) => cmds.includes('codex'),
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-local-1' },
      fetchJson,
      autoSwitchCooldownMs: 60_000,
    });
    t.after(() => service.dispose());

    // 1. Standby real refresh reads rotatedTokB directly from managed dir without touching A.
    const standbyRefreshed = await service.refreshAccount(accB.account.id, { provider: 'codex' });
    assert.equal(standbyRefreshed.account.cachedQuota?.lowestRemainingPercent, 85);
    assert.ok(seenAuthHeaders.includes(`Bearer ${rotatedTokB}`));

    // 2. PATCH /api/quota/settings via HTTP router (validates body, node target, persists across restarts).
    const app = express();
    app.use(express.json());
    app.use('/api/quota', createQuotaRouter(service));
    const srv = await makeHttpServer(app);
    t.after(() => srv.close());

    const badRes = await fetch(`${srv.baseUrl}/api/quota/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'codex', autoSwitchOnLimit: 'yes' }),
    });
    assert.equal(badRes.status, 400);

    const mismatchRes = await fetch(`${srv.baseUrl}/api/quota/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', [QUOTA_TARGET_NODE_HEADER]: 'node-other' },
      body: JSON.stringify({ provider: 'codex', autoSwitchOnLimit: true }),
    });
    assert.equal(mismatchRes.status, 409);

    const okRes = await fetch(`${srv.baseUrl}/api/quota/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', [QUOTA_TARGET_NODE_HEADER]: 'node-local-1' },
      body: JSON.stringify({ provider: 'codex', autoSwitchOnLimit: true }),
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as {
      ok: boolean;
      provider: string;
      autoSwitchOnLimit: boolean;
      snapshot?: ProviderQuotaSnapshot;
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.provider, 'codex');
    assert.equal(okJson.autoSwitchOnLimit, true);
    assert.equal(okJson.snapshot?.isolationMode, 'directory');
    assert.equal(okJson.snapshot?.autoSwitchOnLimit, true);

    // Persisted setting survives new vault instance.
    const vault2 = createQuotaAccountVault({ homeDir: f.homeDir, dataDir: f.dataDir, env: f.env, platform: 'linux' }, f.ring);
    assert.equal((await vault2.getProviderPoolState('codex')).autoSwitchOnLimit, true);

    // 3. Account A hits 100% used (0% remaining) -> autoSwitchOnLimit automatically switches to healthy standby B!
    aUsedPercent = 100;
    const quotaAfterLimit = await service.getQuota({ scope: 'local', refresh: true, provider: 'codex' });
    const codexItem = quotaAfterLimit.items.find((i) => i.provider === 'codex')!;
    assert.equal(codexItem.isolationMode, 'directory');
    assert.equal(codexItem.autoSwitchOnLimit, true);
    assert.equal(codexItem.activeAccountId, accB.account.id, 'exhausted A must auto-switch to healthy standby B');
    assert.equal(vault.getLaunchEnv('codex').set.CODEX_HOME, dirB);
  });

  it('blocks concurrent reopen on shared_session PTYs and returns Contract A skippedSessions', async () => {
    const sharedSid = 'sess-shared-1';
    const busySid = 'sess-busy-2';
    const draftSid = 'sess-draft-3';
    const makeEntry = (overrides: Partial<PtySessionEntry> & { ptyKey: string }): PtySessionEntry => ({
      provider: 'claude',
      projectPath: '/tmp/proj',
      sessionId: null,
      providerSessionId: null,
      pendingClaudeSessionId: null,
      agentId: null,
      taskId: null,
      exited: false,
      hibernating: false,
      pendingInjection: false,
      hasUnsubmittedUserInput: false,
      lastUserInputAt: null,
      externalLockDetected: false,
      quotaAccountId: 'acc-old',
      quotaIdentityKey: 'id-old',
      quotaAccountRevision: 1,
      pty: { pid: 100 } as PtySessionEntry['pty'],
      ...overrides,
    } as PtySessionEntry);

    const live = new Map<string, PtySessionEntry>([
      ['pty-shared-a', makeEntry({ ptyKey: 'pty-shared-a', providerSessionId: sharedSid, agentId: 'a1' })],
      ['pty-shared-b', makeEntry({ ptyKey: 'pty-shared-b', providerSessionId: sharedSid, agentId: 'a2' })],
      ['pty-busy', makeEntry({ ptyKey: 'pty-busy', providerSessionId: busySid, agentId: 'a3' })],
      ['pty-draft', makeEntry({ ptyKey: 'pty-draft', providerSessionId: draftSid, hasUnsubmittedUserInput: true, agentId: 'a4' })],
    ]);

    const active = { activeAccountId: 'acc-new', activeIdentityKey: 'id-new', activeAccountLabel: 'New', revision: 2 };
    const lastSwitch = {
      provider: 'claude' as const,
      previousAccountId: 'acc-old',
      previousAccountLabel: 'Old',
      targetAccountId: 'acc-new',
      targetAccountLabel: 'New',
      revision: 2,
      switchedAt: new Date().toISOString(),
    };

    const deps = {
      listLivePtys: () => live.entries(),
      isPtyBusy: (entry: PtySessionEntry) => entry.ptyKey === 'pty-busy',
      isPtyTyping: () => false,
      getAgentDisplayName: (id: string) => `Agent-${id}`,
    };

    const summary = inspectProviderSessions('claude', active, lastSwitch, deps);
    assert.equal(summary.idleReopenableCount, 0);
    assert.equal(summary.busyCount, 1);
    assert.equal(summary.draftCount, 1);
    assert.equal(summary.nonResumableCount, 2);
    assert.equal(summary.sessions.find((s) => s.ptyKey === 'pty-shared-a')?.blockedReason, 'shared_session');
    assert.equal(summary.sessions.find((s) => s.ptyKey === 'pty-shared-b')?.blockedReason, 'shared_session');

    const skipped = summary.skippedSessions ?? [];
    assert.equal(skipped.length, 4);
    assert.deepEqual(
      skipped.find((s) => s.ptyKey === 'pty-shared-a'),
      { ptyKey: 'pty-shared-a', sessionId: sharedSid, agentId: 'a1', agentName: 'Agent-a1', reason: 'shared_session', canReopenWhenIdle: false },
    );
    assert.equal(skipped.find((s) => s.ptyKey === 'pty-busy')?.canReopenWhenIdle, true);
    assert.equal(skipped.find((s) => s.ptyKey === 'pty-draft')?.reason, 'draft');

    let stopped = 0;
    const reopened = await reopenProviderSessions({
      nodeId: 'node-1',
      provider: 'claude',
      active,
      lastSwitch,
      deps: {
        ...deps,
        stopAndRespawnPty: async () => {
          stopped += 1;
          return { ok: true };
        },
      },
    });
    assert.equal(stopped, 0, 'shared_session, busy, and draft PTYs must never be stopped');
    assert.equal(reopened.results.filter((r) => r.outcome === 'skipped_shared_session').length, 2);
    assert.equal(reopened.skippedSessions?.length, 4);
  });

  it('self-heals AGY same-identity OAuth token rotation without spurious 409 while still discarding cross-account changes, and relaxes agy model probe timeout to 20s', async (t) => {
    const f = makeFixture(t);
    const agyEnv: NodeJS.ProcessEnv = { ...f.env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
    const cliDir = path.join(f.homeDir, '.gemini', 'antigravity-cli');
    fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    const unifiedTokenPath = path.join(cliDir, 'antigravity-oauth-token-unified');
    const unifiedFlagPath = path.join(cliDir, 'antigravity-oauth-token-unified-session');
    const writeAgyToken = (email: string, token: string) => {
      fs.writeFileSync(unifiedFlagPath, '', { mode: 0o600 });
      fs.writeFileSync(
        unifiedTokenPath,
        JSON.stringify({ id_token_email: email, unified: true, token: { access_token: token, refresh_token: 'ref-1' } }),
        { mode: 0o600 },
      );
    };

    const tok1 = 'agy-tok-1-' + randomUUID();
    const tok1Rotated = 'agy-tok-1-rotated-' + randomUUID();
    writeAgyToken('user1@example.test', tok1);

    const vault = createQuotaAccountVault({ homeDir: f.homeDir, dataDir: f.dataDir, env: agyEnv, platform: 'linux' }, f.ring);
    const prep = await vault.prepareQuotaCollection!('agy');
    assert.equal(prep.pool.isolationMode, 'native_slot');
    assert.equal(prep.pool.accounts[0]?.storageKind, 'native_slot');
    const acc1Id = prep.pool.activeAccountId!;
    const acc1Key = prep.pool.activeIdentityKey!;

    // Same-identity token rotation occurs in-place mid-collection -> completeQuotaCollection heals & saves snapshot!
    writeAgyToken('user1@example.test', tok1Rotated);
    const healed = await vault.completeQuotaCollection!({
      provider: 'agy',
      expectedRevision: prep.pool.revision,
      expectedAccountId: acc1Id,
      expectedIdentityKey: acc1Key,
      snapshot: {
        status: 'ok',
        groups: [{ name: 'Pro', windows: [{ id: 'w1', label: 'Daily', remainingPercent: 77, usedPercent: 23, resetAt: null }] }],
        balances: [],
        lowestRemainingPercent: 77,
        capturedAt: new Date().toISOString(),
      },
    });
    assert.equal(healed.unchanged, true);
    assert.equal(healed.savedSnapshot, true);
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accessToken, tok1Rotated);

    // Different AGY identity taking over -> MUST fail-closed (unchanged: false, discard stale quota!).
    writeAgyToken('user2@example.test', 'agy-tok-2-' + randomUUID());
    const rejected = await vault.completeQuotaCollection!({
      provider: 'agy',
      expectedRevision: prep.pool.revision,
      expectedAccountId: acc1Id,
      expectedIdentityKey: acc1Key,
      snapshot: {
        status: 'ok',
        groups: [],
        balances: [],
        lowestRemainingPercent: 99,
        capturedAt: new Date(Date.now() + 1000).toISOString(),
      },
    });
    assert.equal(rejected.unchanged, false);
    assert.equal(rejected.savedSnapshot, false);

    // Verify agy.adapter.ts uses 20_000ms model probe timeout (and successfully probes a mock binary).
    const agyAdapterSource = fs.readFileSync(
      path.resolve('server/modules/providers/adapters/agy.adapter.ts'),
      'utf8',
    );
    assert.ok(agyAdapterSource.includes('timeoutMs: 20_000'), 'agy.adapter.ts must relax models probe timeout to 20_000ms');

    const binDir = fs.mkdtempSync(path.join(f.homeDir, 'fake-agy-'));
    const fakeAgy = path.join(binDir, 'agy');
    fs.writeFileSync(fakeAgy, '#!/bin/sh\nif [ "$1" = "models" ]; then echo "gemini-4-carbon  Gemini 4 Carbon (default)"; fi\n', { mode: 0o755 });
    const agyAdapter = getProviderAdapter('agy')!;
    const models = await agyAdapter.probeModels!({ binaryPath: fakeAgy, platform: 'linux', env: { PATH: '/usr/bin:/bin' } });
    assert.equal(models[0]?.id, 'gemini-4-carbon');
  });

  it('prevents captureAccount deadlock when autoSwitchOnLimit is enabled and preserves single system_default + selectionRevision semantics', async (t) => {
    const f = makeFixture(t);
    const vault = createQuotaAccountVault({ homeDir: f.homeDir, dataDir: f.dataDir, env: f.env, platform: 'linux' }, f.ring);

    const tokA = 'tok-capture-a-' + randomUUID();
    const tokB = 'tok-capture-b-' + randomUUID();
    const tokC = 'tok-capture-c-' + randomUUID();

    // Host starts on account A (`system_default`).
    const hostCodexDir = path.join(f.homeDir, '.codex');
    fs.mkdirSync(hostCodexDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(hostCodexDir, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'cap-acct-a', access_token: tokA } }),
      { mode: 0o600 },
    );

    // Import standby account B (`managed_dir`) with healthy quota.
    const isoB = fs.mkdtempSync(path.join(f.homeDir, 'iso-cap-b-'));
    fs.writeFileSync(
      path.join(isoB, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'cap-acct-b', access_token: tokB } }),
      { mode: 0o600 },
    );
    const accB = await vault.importOfficialProfile!({ provider: 'codex', sourceEnv: { ...f.env, CODEX_HOME: isoB }, addOnly: true });

    const service = createQuotaService({
      homeDir: f.homeDir,
      dataDir: f.dataDir,
      env: f.env,
      accountVault: vault,
      getLocalPlatform: () => 'linux',
      isCommandInstalled: (cmds) => cmds.includes('codex'),
      nodesService: { listStoredRemoteNodes: () => [], getSelfId: () => 'node-local-1' },
      fetchJson: async (_url, opts) => {
        const auth = opts?.headers?.Authorization ?? '';
        const used = auth === `Bearer ${tokB}` ? 10 : 100; // Host A & C are exhausted, B is healthy
        return {
          statusCode: 200,
          body: {
            plan_type: 'pro',
            rate_limit: {
              primary_window: { used_percent: used, reset_at: Math.floor(Date.now() / 1000) + 3600 },
            },
          },
          headers: {},
        };
      },
    });
    t.after(() => service.dispose());

    // Enable autoSwitchOnLimit BEFORE capturing an exhausted host login!
    await service.updateSettings({ provider: 'codex', autoSwitchOnLimit: true });

    // Capture exhausted host login A: MUST finish promptly without deadlocking on withProviderLock
    // and must NOT mid-capture switch away to B.
    const captured = await Promise.race([
      service.captureAccount({ provider: 'codex', label: 'Exhausted Host A' }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('captureAccount deadlocked')), 3000)),
    ]);
    assert.equal(captured.ok, true);
    assert.equal(captured.account.storageKind, 'system_default');
    assert.equal(captured.snapshot?.activeAccountId, captured.account.id);

    // Externally switch host `~/.codex/auth.json` to brand-new account C while A is `system_default`:
    // prepareQuotaCollection must demote A to `managed_dir` so there is NEVER more than one `system_default`.
    fs.writeFileSync(
      path.join(hostCodexDir, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'cap-acct-c', access_token: tokC } }),
      { mode: 0o600 },
    );
    const prepAfterHostSwitch = await vault.prepareQuotaCollection!('codex');
    const systemDefaults = prepAfterHostSwitch.pool.accounts.filter((a) => a.storageKind === 'system_default');
    assert.equal(systemDefaults.length, 1, 'must never keep two system_default entries simultaneously');
    const demotedA = prepAfterHostSwitch.pool.accounts.find((a) => a.id === captured.account.id);
    assert.equal(demotedA?.storageKind, 'managed_dir');

    // Activate managed_dir account B, then delete active account B -> selectionRevision must be cleared.
    const activatedB = await vault.activateAccount({ provider: 'codex', accountId: accB.account.id });
    assert.equal(activatedB.activeAccount.id, accB.account.id);
    // Perform a standby-only update first so selectionRevision is populated before deletion.
    await vault.updateAccount({ provider: 'codex', accountId: captured.account.id, label: 'Demoted A' });
    const poolBeforeDelete = await vault.getProviderPoolState('codex');
    assert.notEqual(poolBeforeDelete.selectionRevision, undefined);

    const deleted = await vault.deleteAccount({ provider: 'codex', accountId: accB.account.id });
    assert.equal(deleted.wasActive, true);
    const poolAfterDelete = await vault.getProviderPoolState('codex');
    assert.notEqual(poolAfterDelete.activeAccountId, accB.account.id);
    assert.equal(poolAfterDelete.activeAccountId, systemDefaults[0]!.id);
    assert.equal(poolAfterDelete.selectionRevision, undefined, 'deleting active managed_dir account must clear selectionRevision');
  });

  it('resolves freshest transcript across A -> B -> A / A -> B -> C and syncs managed_dir -> system_default on reopen', async (t) => {
    const f = makeFixture(t);
    const cwd = path.join(f.homeDir, 'workspace-roundtrip');
    fs.mkdirSync(cwd, { recursive: true });

    const dirA = resolveManagedAccountDir('claude', 'acct-rt-a', { dataDir: f.dataDir });
    const dirB = resolveManagedAccountDir('claude', 'acct-rt-b', { dataDir: f.dataDir });
    const dirC = resolveManagedAccountDir('claude', 'acct-rt-c', { dataDir: f.dataDir });
    const defaultClaudeDir = path.join(f.homeDir, '.claude');
    for (const d of [dirA, dirB, dirC, defaultClaudeDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }

    const sid = randomUUID();
    const projA = resolveClaudeProjectDirs(cwd, { claudeConfigDir: dirA })[0]!;
    fs.mkdirSync(projA, { recursive: true });
    const fileA = path.join(projA, `${sid}.jsonl`);
    const turn1 = JSON.stringify({ sessionId: sid, turn: 1 }) + '\n';
    fs.writeFileSync(fileA, turn1);
    const t1 = new Date(Date.now() - 20_000);
    fs.utimesSync(fileA, t1, t1);

    // Warm collector cache on A first.
    const collector = createAgentTokenCollector({ getHomeDirectory: () => f.homeDir, env: f.env });
    const claudeAdapter = getProviderAdapter('claude')!;
    assert.equal(await collector.resolveTranscriptPath({ provider: 'claude', sessionId: sid }), fileA);
    assert.equal(await claudeAdapter.resolveTranscriptPath!(sid, cwd, { homeDir: f.homeDir, env: f.env }), fileA);

    // Switch A -> B: copy transcript into B and append new turns in B (newer mtime + larger size).
    const fileB = copyTranscriptToManagedDirIfNeeded({
      provider: 'claude',
      targetConfigDir: dirB,
      transcriptPath: fileA,
      sessionId: sid,
      cwd,
    })!;
    assert.ok(fileB && fileB.startsWith(dirB));
    const turn2 = turn1 + JSON.stringify({ sessionId: sid, turn: 2, text: 'continued on B' }) + '\n';
    fs.writeFileSync(fileB, turn2);
    const t2 = new Date(Date.now() - 5_000);
    fs.utimesSync(fileB, t2, t2);

    // Both adapter and cached collector MUST now resolve B (freshest), NOT stale A!
    assert.equal(await claudeAdapter.resolveTranscriptPath!(sid, cwd, { homeDir: f.homeDir, env: f.env }), fileB);
    assert.equal(await collector.resolveTranscriptPath({ provider: 'claude', sessionId: sid }), fileB);

    // Switch B -> A: copyTranscriptToManagedDirIfNeeded MUST overwrite older fileA with newer fileB!
    const refreshedA = copyTranscriptToManagedDirIfNeeded({
      provider: 'claude',
      targetConfigDir: dirA,
      transcriptPath: fileB,
      sessionId: sid,
      cwd,
    });
    assert.equal(refreshedA, fileA);
    assert.equal(fs.readFileSync(fileA, 'utf8'), turn2);

    // Switch A -> C also gets the updated turn2 content, not turn1.
    const fileC = copyTranscriptToManagedDirIfNeeded({
      provider: 'claude',
      targetConfigDir: dirC,
      transcriptPath: (await claudeAdapter.resolveTranscriptPath!(sid, cwd, { homeDir: f.homeDir, env: f.env }))!,
      sessionId: sid,
      cwd,
    })!;
    assert.equal(fs.readFileSync(fileC, 'utf8'), turn2);

    // Reopening a managed_dir session onto `system_default` (where CLAUDE_CONFIG_DIR is unset)
    // MUST sync the transcript into default `~/.claude/projects/...` without touching host creds.
    const sid2 = randomUUID();
    const fileB2 = path.join(resolveClaudeProjectDirs(cwd, { claudeConfigDir: dirB })[0]!, `${sid2}.jsonl`);
    const managedTurn = JSON.stringify({ sessionId: sid2, text: 'born in managed_dir' }) + '\n';
    fs.writeFileSync(fileB2, managedTurn);
    const hostSettingsSentinel = JSON.stringify({ sentinel: 'do-not-touch' });
    fs.writeFileSync(path.join(defaultClaudeDir, 'settings.json'), hostSettingsSentinel);

    const mockPty = {
      ptyKey: 'pty-managed-to-default',
      provider: 'claude',
      projectPath: cwd,
      sessionId: sid2,
      providerSessionId: sid2,
      agentId: 'agent-rt-1',
      quotaAccountId: 'acct-rt-b',
      quotaIdentityKey: 'id-b',
      quotaAccountRevision: 1,
      pty: { pid: 99999 },
      ws: null,
      exited: false,
      hibernating: false,
    } as unknown as PtySessionEntry;
    let liveEntry: PtySessionEntry = mockPty;
    const replacementPty = {
      ...mockPty,
      pty: { pid: 100000 },
      quotaAccountId: 'acct-sys-default',
      quotaIdentityKey: 'id-default',
      quotaAccountRevision: 2,
    } as unknown as PtySessionEntry;

    const fakeVault = {
      getProviderPoolState: async () => ({
        revision: 2,
        activeAccountId: 'acct-sys-default',
        activeIdentityKey: 'id-default',
        activeKind: 'official' as const,
        currentUnmanaged: null,
        accounts: [],
      }),
      getLaunchEnv: () => ({
        set: {},
        unset: [],
        kind: 'official' as const,
        identityKey: 'id-default',
        accountId: 'acct-sys-default',
        revision: 2,
        model: null,
      }),
      checkSessionResumeCompatibility: async () => ({ compatible: true }),
    };

    const reopenRes = await reopenProviderSessions({
      nodeId: 'node-1',
      provider: 'claude',
      active: {
        activeAccountId: 'acct-sys-default',
        activeIdentityKey: 'id-default',
        activeAccountLabel: 'System Default',
        revision: 2,
      },
      lastSwitch: null,
      vault: fakeVault as never,
      deps: {
        homeDir: f.homeDir,
        env: f.env,
        listLivePtys: () => [[liveEntry.ptyKey, liveEntry]],
        isPtyBusy: () => false,
        isPtyTyping: () => false,
        getAgentRecord: () => ({
          id: 'agent-rt-1',
          name: 'Agent RT',
          nodeId: 'node-1',
          status: 'active',
          provider: 'claude',
          sessionId: sid2,
          model: null,
          workspaceDir: cwd,
        }),
        getBoundResumeRecord: () => ({ sessionId: sid2, transcriptPath: fileB2 }),
        stopAndRespawnPty: async () => {
          liveEntry = replacementPty;
          return { ok: true };
        },
      },
    });
    assert.equal(reopenRes.summary.reopened, 1);
    const defaultTranscript = path.join(resolveClaudeProjectDirs(cwd, { claudeConfigDir: defaultClaudeDir })[0]!, `${sid2}.jsonl`);
    assert.equal(fs.existsSync(defaultTranscript), true, 'transcript must be synced into default ~/.claude when switching to system_default');
    assert.equal(fs.readFileSync(defaultTranscript, 'utf8'), managedTurn);
    assert.equal(fs.readFileSync(path.join(defaultClaudeDir, 'settings.json'), 'utf8'), hostSettingsSentinel, 'host config must remain untouched');
  });
});
