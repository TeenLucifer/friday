import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import express from 'express';

import type { QuotaPoolProviderId } from '@shared/quota-contract.js';
import { registerWorkbenchMcpsForLocalClients } from '@/modules/group-chat/index.js';
import {
  closeSessionsWatcher,
  getProviderAdapter,
  initializeSessionsWatcher,
  probeCliProviderBinary,
} from '@/modules/providers/index.js';
import {
  AGY_DBUS_SOCKET_MAX_BYTES,
  AGY_KEYRING_CONTROL_MAX_BYTES,
  AGY_LINUX_DBUS_DAEMON,
  AGY_LINUX_KEYRING_DAEMONS,
  AGY_LINUX_SECRET_TOOL,
  createIsolatedAuthTempDir,
  getProviderAccountPoolCapabilities,
  isAgyLinuxIsolationAvailable,
  isSafeAgyDbusDir,
  resolveIsolatedAuthTempParent,
} from '@/modules/quota/accounts/agy-login-linux.js';
import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';
import {
  extractAllowlistedAuthUrl,
  validateOfficialAuthUrl,
  type OfficialLoginProcessHandle,
} from '@/modules/quota/accounts/official-login.js';
import { readProfile } from '@/modules/quota/accounts/profiles.js';
import { collectCodexQuota } from '@/modules/quota/quota.collectors.js';
import { createQuotaRouter } from '@/modules/quota/quota.routes.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';
import {
  ensureClaudeProjectTrusted,
  ensureCodexProjectTrusted,
  type PtySessionEntry,
  type ShellWebSocketDependencies,
} from '@/modules/websocket/index.js';

function createMemoryRing(): { ring: RingFactory; map: Map<string, string> } {
  const map = new Map<string, string>();
  const ring: RingFactory = (service, account) => {
    const key = `${service}:${account}`;
    return {
      read: () => map.get(key) ?? null,
      replace: (expected, next) => {
        if ((map.get(key) ?? null) !== expected) throw new Error('KEYRING_CONFLICT');
        if (next === null) map.delete(key);
        else map.set(key, next);
      },
    };
  };
  return { ring, map };
}

function makeFakePtyEntry(input: {
  ptyKey: string;
  provider: QuotaPoolProviderId;
  sessionId: string;
  cwd: string;
  quotaAccountId?: string | null;
  quotaIdentityKey?: string | null;
  quotaAccountRevision?: number | null;
  hasUnsubmittedUserInput?: boolean;
}): PtySessionEntry {
  return {
    pty: { kill: () => {}, write: () => {}, resize: () => {}, pid: 43210 } as unknown as PtySessionEntry['pty'],
    ws: null,
    ptyKey: input.ptyKey,
    provider: input.provider,
    projectPath: input.cwd,
    sessionId: input.sessionId,
    providerSessionId: input.sessionId,
    agentId: null,
    taskId: null,
    exited: false,
    hibernating: false,
    lastUserInputAt: 0,
    pendingInjection: false,
    busyStartedAt: null,
    hasUnsubmittedUserInput: Boolean(input.hasUnsubmittedUserInput),
    externalLockDetected: false,
    quotaAccountId: input.quotaAccountId ?? null,
    quotaIdentityKey: input.quotaIdentityKey ?? null,
    quotaAccountRevision: input.quotaAccountRevision ?? null,
  } as unknown as PtySessionEntry;
}

describe('v3.5.21 cross-platform account pool capabilities & production hardening', () => {
  it('computes honest cross-platform capability matrix across macOS, Windows, Linux with keyring, and headless Linux', () => {
    const allLinuxTools = new Set<string>([
      AGY_LINUX_DBUS_DAEMON,
      AGY_LINUX_KEYRING_DAEMONS[1],
      AGY_LINUX_SECRET_TOOL,
    ]);
    const customFridayDaemon = new Set<string>([
      AGY_LINUX_DBUS_DAEMON,
      AGY_LINUX_KEYRING_DAEMONS[0],
      AGY_LINUX_SECRET_TOOL,
    ]);
    const missingKeyring = new Set<string>([AGY_LINUX_DBUS_DAEMON, AGY_LINUX_SECRET_TOOL]);

    assert.equal(isAgyLinuxIsolationAvailable('darwin', (p) => allLinuxTools.has(p)), false);
    assert.equal(isAgyLinuxIsolationAvailable('win32', (p) => allLinuxTools.has(p)), false);
    assert.equal(isAgyLinuxIsolationAvailable('linux', (p) => missingKeyring.has(p)), false);
    assert.equal(isAgyLinuxIsolationAvailable('linux', (p) => allLinuxTools.has(p)), true);
    assert.equal(isAgyLinuxIsolationAvailable('linux', (p) => customFridayDaemon.has(p)), true);

    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      assert.deepEqual(getProviderAccountPoolCapabilities('codex', platform, () => false), {
        isolatedOfficialLogin: true,
        supportsStandbyOfficialRefresh: true,
      });
      assert.deepEqual(getProviderAccountPoolCapabilities('claude', platform, () => false), {
        isolatedOfficialLogin: true,
        supportsStandbyOfficialRefresh: true,
      });
    }

    assert.deepEqual(getProviderAccountPoolCapabilities('agy', 'darwin', () => true), {
      isolatedOfficialLogin: false,
      supportsStandbyOfficialRefresh: false,
    });
    assert.deepEqual(getProviderAccountPoolCapabilities('agy', 'win32', () => true), {
      isolatedOfficialLogin: false,
      supportsStandbyOfficialRefresh: false,
    });
    assert.deepEqual(getProviderAccountPoolCapabilities('agy', 'linux', (p) => missingKeyring.has(p)), {
      isolatedOfficialLogin: false,
      supportsStandbyOfficialRefresh: false,
    });
    assert.deepEqual(getProviderAccountPoolCapabilities('agy', 'linux', (p) => allLinuxTools.has(p)), {
      isolatedOfficialLogin: true,
      supportsStandbyOfficialRefresh: true,
    });
  });

  it('exposes accurate capability flags on QuotaService snapshots and rejects AGY standby refresh when unsupported', async (t) => {
    const cases: Array<{
      platform: 'darwin' | 'win32' | 'linux';
      agyIsolated: boolean;
    }> = [
      { platform: 'darwin', agyIsolated: false },
      { platform: 'win32', agyIsolated: false },
      { platform: 'linux', agyIsolated: false },
      { platform: 'linux', agyIsolated: true },
    ];

    for (const item of cases) {
      const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `friday-caps-${item.platform}-`)));
      t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
      const dataDir = path.join(homeDir, 'data');
      const mem = createMemoryRing();
      const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' };
      const vault = createQuotaAccountVault({ homeDir, dataDir, platform: item.platform, env }, mem.ring);

      // Seed active AGY official + standby AGY official to test standby refresh guard.
      mem.map.set(
        'gemini:antigravity-unified',
        JSON.stringify({ email: 'active@example.test', token: { access_token: `tok-a-${randomUUID()}` } }),
      );
      await vault.captureCurrentLogin({ provider: 'agy', label: 'AGY Active' });
      mem.map.set(
        'gemini:antigravity-unified',
        JSON.stringify({ email: 'standby@example.test', token: { access_token: `tok-b-${randomUUID()}` } }),
      );
      const standby = await vault.captureCurrentLogin({ provider: 'agy', label: 'AGY Standby' });
      const poolNow = await vault.getProviderPoolState('agy');
      const activeId = poolNow.accounts.find((a) => a.id !== standby.account.id)!.id;
      await vault.activateAccount({ provider: 'agy', accountId: activeId });

      const svc = createQuotaService({
        homeDir,
        dataDir,
        env,
        accountVault: vault,
        getLocalPlatform: () => item.platform,
        isAgyLinuxIsolationAvailable: () => item.agyIsolated,
        isCommandInstalled: () => true,
        readSystemProxy: async () => null,
        fetchJson: async () => ({ statusCode: 404, body: {} }),
        execCommand: async () => ({ ok: false, stdout: '', stderr: '', exitCode: 1 }),
      });
      t.after(() => svc.dispose());

      const res = await svc.getQuota({ scope: 'local', refresh: true });
      const byProvider = new Map(res.items.map((snap) => [snap.provider, snap]));

      assert.equal(byProvider.get('codex')?.accountPool?.isolatedOfficialLogin, true);
      assert.equal(byProvider.get('codex')?.accountPool?.supportsStandbyOfficialRefresh, true);
      assert.equal(byProvider.get('claude')?.accountPool?.isolatedOfficialLogin, true);
      assert.equal(byProvider.get('claude')?.accountPool?.supportsStandbyOfficialRefresh, true);
      assert.equal(byProvider.get('agy')?.accountPool?.isolatedOfficialLogin, item.agyIsolated);
      assert.equal(byProvider.get('agy')?.accountPool?.supportsStandbyOfficialRefresh, item.agyIsolated);

      if (!item.agyIsolated) {
        await assert.rejects(
          svc.refreshAccount(standby.account.id, { provider: 'agy' }),
          { code: 'QUOTA_STANDBY_REFRESH_UNSUPPORTED' },
        );
      }
    }
  });

  it('auto-activates first default when unconfigured and only idle sessions exist (busyCount=0, draftCount=0), but stays standby when busy/draft exist', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-cansetdefault-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cwd = path.join(homeDir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir, PATH: '/usr/bin:/bin' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env }, mem.ring);

    // Pre-seed one standby API account while CLI still has NO live/active account.
    await vault.createApiAccount({
      provider: 'codex',
      label: 'Existing Standby',
      baseUrl: 'https://standby.example.test/v1',
      apiKey: `sk-${randomUUID()}`,
      model: 'gpt-5',
      activate: false,
    });

    const fakeCodexCli = path.join(homeDir, 'fake-codex.cjs');
    fs.writeFileSync(
      fakeCodexCli,
      [
        "if (process.argv.slice(2).join(' ') === 'debug models --bundled')",
        "  console.log(JSON.stringify({ models: [{ slug: 'gpt-5', visibility: 'list' }] }));",
        "else if (process.argv.slice(2).join(' ') === '--no-daemon resume --help')",
        "  console.log('--no-daemon -m, --model');",
        'else process.exit(0);',
      ].join('\n'),
    );
    const transcriptFile = path.join(homeDir, 'sess-idle.jsonl');
    fs.writeFileSync(
      transcriptFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'sess-idle', model_provider: 'openai' } }) + '\n',
    );

    const livePtys = new Map<string, PtySessionEntry>([
      ['pty-1', makeFakePtyEntry({
        ptyKey: 'pty-1',
        provider: 'codex',
        sessionId: 'sess-idle',
        cwd,
      })],
    ]);
    let isBusy = true;
    const reopened: string[] = [];

    const service = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'darwin',
      isCommandInstalled: () => true,
      readSystemProxy: async () => null,
      sessionsDeps: {
        listLivePtys: () => livePtys.entries(),
        isPtyBusy: () => isBusy,
        isPtyTyping: () => false,
        resolveTranscriptPath: () => transcriptFile,
        stopAndRespawnPty: async (_oldEntry, input) => {
          reopened.push(input.ptyKey);
          const launch = vault.getLaunchEnv('codex');
          livePtys.set(input.ptyKey, makeFakePtyEntry({
            ptyKey: input.ptyKey,
            provider: 'codex',
            sessionId: input.sessionId,
            cwd: input.cwd,
            quotaAccountId: launch.accountId,
            quotaIdentityKey: launch.identityKey,
            quotaAccountRevision: launch.revision,
          }));
          return { ok: true };
        },
        shellDependencies: {
          resolveProviderSessionId: (v: string) => v,
          resolveCodexCommandLine: () => [process.execPath, fakeCodexCli],
        } as unknown as ShellWebSocketDependencies,
      },
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        spawnLoginProcess: (req) => {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
          const handle: OfficialLoginProcessHandle = {
            pid: 55555,
            stdout,
            stderr,
            stdin,
            onExit: (l) => listeners.push(l),
            onError: () => {},
            killTree: () => {},
          };
          setTimeout(() => {
            stdout.write('Open https://auth.openai.com/oauth/authorize?state=s-default\n');
            fs.writeFileSync(
              path.join(req.env.CODEX_HOME!, 'config.toml'),
              'cli_auth_credentials_store = "file"\nmodel = "gpt-5"\n',
              { mode: 0o600 },
            );
            fs.writeFileSync(
              path.join(req.env.CODEX_HOME!, 'auth.json'),
              JSON.stringify({ tokens: { account_id: 'ws-first-official', access_token: `tok-${randomUUID()}` } }),
              { mode: 0o600 },
            );
            for (const l of listeners.splice(0)) l(0, null);
          }, 15);
          return handle;
        },
      },
    });
    t.after(() => service.dispose());

    // 1. While pty-1 is busy -> adding API account MUST NOT auto-activate.
    const pool0 = await vault.getProviderPoolState('codex');
    const blockedApi = await service.createApiAccount({
      provider: 'codex',
      label: 'Blocked Busy API',
      baseUrl: 'https://blocked.example.test/v1',
      apiKey: `sk-${randomUUID()}`,
      model: 'gpt-5',
      activate: true,
      expectedRevision: pool0.revision,
    });
    assert.equal(blockedApi.account.isActive, false);

    // 2. While pty-1 has draft input -> adding API account MUST NOT auto-activate.
    isBusy = false;
    livePtys.get('pty-1')!.hasUnsubmittedUserInput = true;
    const blockedDraft = await service.createApiAccount({
      provider: 'codex',
      label: 'Blocked Draft API',
      baseUrl: 'https://draft.example.test/v1',
      apiKey: `sk-${randomUUID()}`,
      model: 'gpt-5',
      activate: true,
      expectedRevision: blockedApi.revision,
    });
    assert.equal(blockedDraft.account.isActive, false);

    // 3. Clear draft so pty-1 is idle (busyCount=0, draftCount=0, idleReopenableCount=1):
    //    officialLogin on unconfigured provider (even with 3 existing standby entries!) MUST auto-activate and reopen idle PTY!
    livePtys.get('pty-1')!.hasUnsubmittedUserInput = false;
    const flow = await service.startOfficialLogin({ provider: 'codex' });
    assert.equal(flow.state, 'completed');
    assert.equal(flow.account?.isActive, true);
    assert.deepEqual(reopened, ['pty-1'], `autoReopen=${JSON.stringify(flow.autoReopen)}`);
    assert.equal(livePtys.get('pty-1')?.quotaAccountId, flow.account?.id);

    // 4. Deleting a standby account keeps selectionRevision so pty-1 stays non-stale (staleCount=0).
    const deleted = await service.deleteAccount({
      provider: 'codex',
      accountId: blockedDraft.account.id,
      expectedRevision: flow.revision,
    });
    assert.equal(deleted.snapshot.accountPool?.sessions.staleCount, 0);
  });

  it('validates claude.com/cai/oauth/authorize, prefers PKCE auth URLs, and enforces strict Claude callback params', async (t) => {
    const pkceUrl =
      'https://claude.com/cai/oauth/authorize?code=true&client_id=c1&redirect_uri=http%3A%2F%2Flocalhost%3A44112%2Fcallback&state=st-ok&code_challenge=chal123&code_challenge_method=S256';
    assert.equal(validateOfficialAuthUrl('claude', pkceUrl), pkceUrl);
    assert.equal(validateOfficialAuthUrl('claude', 'https://claude.com:8443/cai/oauth/authorize?state=s1'), null);
    assert.equal(validateOfficialAuthUrl('claude', 'https://claude.com/other/path?state=s1'), null);

    // Multi-URL output with short portal link first must pick the full PKCE authorize link.
    const mixedClaudeOutput = `Sign in at https://claude.ai\nOr open ${pkceUrl}\n`;
    assert.equal(extractAllowlistedAuthUrl('claude', mixedClaudeOutput), pkceUrl);

    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-cb-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const mem = createMemoryRing();
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env: { PATH: '/usr/bin:/bin' } }, mem.ring);
    const forwarded: string[] = [];

    const service = createQuotaService({
      homeDir,
      dataDir,
      env: { PATH: '/usr/bin:/bin' },
      accountVault: vault,
      getLocalPlatform: () => 'darwin',
      isCommandInstalled: () => true,
      readSystemProxy: async () => null,
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        forwardLoopbackCallback: async (url) => {
          forwarded.push(url);
          return { statusCode: 200 };
        },
        spawnLoginProcess: () => {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const handle: OfficialLoginProcessHandle = {
            pid: 66666,
            stdout,
            stderr,
            stdin,
            onExit: () => {},
            onError: () => {},
            killTree: () => {},
          };
          setTimeout(() => {
            stdout.write('Docs: https://claude.ai\n');
            stdout.write(`${pkceUrl}\n`);
          }, 10);
          return handle;
        },
      },
    });
    t.after(() => service.dispose());

    const flow = await service.startOfficialLogin({ provider: 'claude', mode: 'paste_code' });
    assert.equal(flow.authUrl, pkceUrl);

    for (const bad of [
      'http://localhost:44112/other?code=abc&state=st-ok',
      'http://localhost:44112/callback?code=a&code=b&state=st-ok',
      'http://localhost:44112/callback?code=a&state=st-ok&state=st-ok',
    ]) {
      await assert.rejects(
        service.submitOfficialLoginPaste(flow.flowId, { provider: 'claude', value: bad }),
        { code: 'QUOTA_LOGIN_INVALID_PASTE' },
      );
    }
    assert.equal(forwarded.length, 0);

    await service.submitOfficialLoginPaste(flow.flowId, {
      provider: 'claude',
      value: 'http://localhost:44112/callback?code=valid-code&state=st-ok',
    });
    assert.deepEqual(forwarded, ['http://localhost:44112/callback?code=valid-code&state=st-ok']);
    await service.cancelOfficialLogin(flow.flowId, 'claude');
  });

  it('distinguishes Codex 401 token_revoked vs 403 and parses AGY unified credentials without id_token', async () => {
    const revokedSnap = await collectCodexQuota({
      nodeId: 'node-mac',
      nodeName: 'Mac',
      platform: 'darwin',
      homeDir: '/mock-home',
      timeoutMs: 1000,
      now: () => new Date('2026-12-20T06:00:00.000Z'),
      readTextFile: async (filePath) => {
        if (filePath.endsWith('auth.json')) {
          return JSON.stringify({ tokens: { account_id: 'ws-rev', access_token: 'tok-revoked-secret' } });
        }
        throw new Error('ENOENT');
      },
      fetchJson: async () => ({
        statusCode: 401,
        body: { error: { code: 'token_revoked' } },
      }),
      findRecentCodexSessionFiles: async () => ['/mock-home/.codex/sessions/rollout-1.jsonl'],
    });
    assert.equal(revokedSnap.status, 'auth_expired');
    assert.match(revokedSnap.errorMessage ?? '', /授权已撤销/);
    assert.equal(JSON.stringify(revokedSnap).includes('tok-revoked-secret'), false);

    const forbiddenSnap = await collectCodexQuota({
      nodeId: 'node-mac',
      nodeName: 'Mac',
      platform: 'darwin',
      homeDir: '/mock-home',
      timeoutMs: 1000,
      now: () => new Date('2026-12-20T06:00:00.000Z'),
      activeTarget: {
        provider: 'codex',
        mode: 'official',
        accountId: 'acc-1',
        identityKey: 'ws-403',
        revision: 1,
        accessToken: 'tok-403-secret',
        workspaceId: 'ws-403',
      },
      fetchJson: async () => ({ statusCode: 403, body: { error: 'forbidden' } }),
    });
    assert.equal(forbiddenSnap.status, 'error');
    assert.match(forbiddenSnap.errorMessage ?? '', /无权查看额度/);

    // AGY unified session omitting id_token still parses cleanly using lowercased email.
    const parsedAgy = readProfile(
      'agy',
      '{}',
      JSON.stringify({ token: { access_token: 'agy-tok', email: 'Alice@Example.TEST' }, project_id: 'proj-1' }),
      null,
    );
    assert.equal(parsedAgy?.kind, 'official');
    assert.ok(parsedAgy?.identity.includes('alice@example.test'), `expected lowercased email in identity, got ${parsedAgy?.identity}`);
    assert.ok(parsedAgy?.identity.includes('proj-1'), `expected project_id in identity, got ${parsedAgy?.identity}`);
  });

  it('probes Codex bundled models via CLI on all platforms without FRIDAY_ISOLATED_ACCOUNTS when models_cache.json is missing', async (t) => {
    if (process.platform === 'win32') return;
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-bundled-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const codexHome = path.join(root, '.codex');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    fs.writeFileSync(
      path.join(codexHome, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-fresh', access_token: 'tok-fresh' } }),
      { mode: 0o600 },
    );
    const fakeCodex = path.join(binDir, 'codex');
    fs.writeFileSync(
      fakeCodex,
      [
        '#!/bin/sh',
        'if [ "$1" = "debug" ] && [ "$2" = "models" ] && [ "$3" = "--bundled" ]; then',
        '  printf \'{"models":[{"slug":"gpt-5.4","display_name":"GPT-5.4","visibility":"list","default_reasoning_level":"medium","supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"high"}]},{"slug":"hidden-model","visibility":"hide"}]}\'',
        '  exit 0',
        'fi',
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );

    const adapter = getProviderAdapter('codex')!;
    const models = await adapter.probeModels!({
      homeDir: root,
      platform: process.platform,
      env: { CODEX_HOME: codexHome, PATH: `${binDir}:/usr/bin:/bin` },
    });
    assert.deepEqual(models, [
      {
        id: 'gpt-5.4',
        label: 'GPT-5.4',
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
      },
    ]);
    assert.equal(fs.existsSync(path.join(codexHome, 'models_cache.json')), false, 'must not fabricate models_cache.json');
  });

  it('stores isolated auth temp dirs under <dataDir>/tmp-auth (0o700), checks 87B/88B keyring control & ASCII charset boundaries, and verifies pending-state dirs without touching $HOME', async (t) => {
    // 1. Exact 87B vs 88B Linux keyring control socket boundary (107B vs 108B sun_path) & strict ASCII charset.
    const make65BytePath = (segment: string) => {
      const base = `/tmp/${segment}/`;
      const pad = Math.max(0, 65 - Buffer.byteLength(base));
      return `${base}${'x'.repeat(pad)}`;
    };
    assert.equal(isSafeAgyDbusDir(make65BytePath('plain')), true);
    assert.equal(isSafeAgyDbusDir(make65BytePath('profile_01.X-y')), true);
    for (const unsafe of ['项目', 'c@d', 'a+b', 'a:b', 'with space', 'a,b', 'a;b', 'a%b']) {
      assert.equal(isSafeAgyDbusDir(make65BytePath(unsafe)), false, `expected unsafe D-Bus path for "${unsafe}"`);
    }

    const dir87 = `/tmp/${'a'.repeat(82)}`;
    const dir88 = `/tmp/${'a'.repeat(83)}`;
    assert.equal(Buffer.byteLength(dir87), 87);
    assert.equal(Buffer.byteLength(path.join(dir87, 'run', 'keyring', 'control')), AGY_KEYRING_CONTROL_MAX_BYTES);
    assert.equal(isSafeAgyDbusDir(dir87), true);
    assert.equal(Buffer.byteLength(dir88), 88);
    assert.equal(Buffer.byteLength(path.join(dir88, 'run', 'keyring', 'control')), AGY_KEYRING_CONTROL_MAX_BYTES + 1);
    assert.equal(Buffer.byteLength(path.join(dir88, 'run', 'bus')) <= AGY_DBUS_SOCKET_MAX_BYTES, true);
    assert.equal(isSafeAgyDbusDir(dir88), false, '88B dir (108B keyring control socket) MUST fail even when run/bus <= 102B');

    // 2. Real disk tests using a short /tmp root so exact 87B vs 88B dirs can be created on macOS & Linux.
    const tmpBase = fs.existsSync('/tmp') ? fs.realpathSync('/tmp') : fs.realpathSync(os.tmpdir());
    const shortRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, 'f-')));
    t.after(() => fs.rmSync(shortRoot, { recursive: true, force: true }));
    const fallbackRoot = fs.realpathSync(fs.mkdtempSync(path.join(tmpBase, 'fb-')));
    t.after(() => fs.rmSync(fallbackRoot, { recursive: true, force: true }));

    // Standard dataDir: codex & claude always live inside <dataDir>/tmp-auth (0o700).
    const normalDataDir = path.join(shortRoot, 'd');
    const codexDir = createIsolatedAuthTempDir({ dataDir: normalDataDir, prefix: 'codex-' });
    const claudeDir = createIsolatedAuthTempDir({ dataDir: normalDataDir, prefix: 'claude-' });
    const tmpAuthDir = fs.realpathSync(path.join(normalDataDir, 'tmp-auth'));
    assert.equal(path.dirname(codexDir), tmpAuthDir);
    assert.equal(path.dirname(claudeDir), tmpAuthDir);
    assert.match(path.basename(codexDir), /^codex-/);
    assert.match(path.basename(claudeDir), /^claude-/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(tmpAuthDir).mode & 0o077, 0);
      assert.equal(fs.statSync(codexDir).mode & 0o077, 0);
      assert.equal(fs.statSync(claudeDir).mode & 0o077, 0);
    }

    // Real 87B vs 88B created AGY directory boundary test:
    // Full created path = <dataDir>/tmp-auth/agy-XXXXXX -> byteLen(dataDir) + 9 ('/tmp-auth') + 11 ('/agy-XXXXXX') = byteLen(dataDir) + 20.
    const prefixOverhead = Buffer.byteLength('/tmp-auth/agy-XXXXXX');
    const padFor87 = 87 - Buffer.byteLength(shortRoot) - 1 - prefixOverhead;
    if (padFor87 >= 1) {
      const dataDir87 = path.join(shortRoot, 'x'.repeat(padFor87));
      const created87 = createIsolatedAuthTempDir({
        dataDir: dataDir87,
        prefix: 'agy-',
        requireShortDbusSocket: true,
        fallbackTmpDirs: [fallbackRoot],
      });
      assert.equal(Buffer.byteLength(created87), 87);
      assert.equal(path.dirname(created87), fs.realpathSync(path.join(dataDir87, 'tmp-auth')));
      assert.equal(isSafeAgyDbusDir(created87), true);

      const dataDir88 = path.join(shortRoot, 'y'.repeat(padFor87 + 1));
      const created88 = createIsolatedAuthTempDir({
        dataDir: dataDir88,
        prefix: 'agy-',
        requireShortDbusSocket: true,
        fallbackTmpDirs: [fallbackRoot],
      });
      assert.equal(path.dirname(created88), fallbackRoot, '88B dir must fall back to short safe tmpdir');
      assert.equal(isSafeAgyDbusDir(created88), true);
    }

    // 3. Chinese & special-char dataDir AND unsafe first fallbackTmpDir:
    //    - codex & claude stay inside <dataDir>/tmp-auth (Chinese path preserved!)
    //    - AGY skips both unsafe dataDir and unsafe first fallback, landing in safe second fallback.
    const chineseDataDir = path.join(shortRoot, '项目');
    const badFallback = path.join(shortRoot, '临时+目录');
    const chineseCodex = createIsolatedAuthTempDir({ dataDir: chineseDataDir, prefix: 'codex-' });
    const chineseClaude = createIsolatedAuthTempDir({ dataDir: chineseDataDir, prefix: 'claude-' });
    assert.equal(path.dirname(chineseCodex), fs.realpathSync(path.join(chineseDataDir, 'tmp-auth')));
    assert.equal(path.dirname(chineseClaude), fs.realpathSync(path.join(chineseDataDir, 'tmp-auth')));

    const safeAgyDir = createIsolatedAuthTempDir({
      dataDir: chineseDataDir,
      prefix: 'agy-',
      requireShortDbusSocket: true,
      fallbackTmpDirs: [badFallback, fallbackRoot],
    });
    assert.equal(path.dirname(safeAgyDir), fallbackRoot);
    assert.equal(isSafeAgyDbusDir(safeAgyDir), true);

    const safeAgyUsageDir = createIsolatedAuthTempDir({
      dataDir: chineseDataDir,
      prefix: 'agy-usage-',
      requireShortDbusSocket: true,
      fallbackTmpDirs: [badFallback, fallbackRoot],
    });
    assert.equal(path.dirname(safeAgyUsageDir), fallbackRoot);
    assert.equal(isSafeAgyDbusDir(safeAgyUsageDir), true);

    // Also verify resolveIsolatedAuthTempParent skips unsafe first fallback.
    assert.equal(
      resolveIsolatedAuthTempParent({
        dataDir: chineseDataDir,
        prefix: 'agy-',
        requireShortDbusSocket: true,
        fallbackTmpDirs: [badFallback, fallbackRoot],
      }),
      fallbackRoot,
    );

    // 4. Inspect live pending-state login directories for Codex & Claude:
    //    - while pending: actual temp dir exists under <customDataDir>/tmp-auth/, $HOME root untouched
    //    - after cancel: temp dir under <customDataDir>/tmp-auth/ is deleted.
    const isolatedHome = fs.realpathSync(fs.mkdtempSync(path.join(shortRoot, 'home-')));
    const customDataDir = path.join(shortRoot, 'custom-data');
    const mem = createMemoryRing();
    const vault = createQuotaAccountVault(
      { homeDir: isolatedHome, dataDir: customDataDir, platform: 'darwin', env: { PATH: '/usr/bin:/bin' } },
      mem.ring,
    );
    const liveTempDirs: Record<string, string> = {};
    const svc = createQuotaService({
      homeDir: isolatedHome,
      dataDir: customDataDir,
      env: { PATH: '/usr/bin:/bin' },
      accountVault: vault,
      getLocalPlatform: () => 'darwin',
      isCommandInstalled: () => true,
      readSystemProxy: async () => null,
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        spawnLoginProcess: (req) => {
          liveTempDirs[req.provider] = req.provider === 'codex' ? req.env.CODEX_HOME! : req.env.CLAUDE_CONFIG_DIR!;
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const handle: OfficialLoginProcessHandle = {
            pid: 77777,
            stdout,
            stderr,
            stdin,
            onExit: () => {},
            onError: () => {},
            killTree: () => {},
          };
          setTimeout(() => {
            stdout.write(
              req.provider === 'codex'
                ? 'https://auth.openai.com/oauth/authorize?state=s-pending-1\n'
                : 'https://claude.com/cai/oauth/authorize?state=s-pending-2&code_challenge=c1&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A45111%2Fcallback\n',
            );
          }, 10);
          return handle;
        },
      },
    });
    t.after(() => svc.dispose());

    const homeBefore = fs.readdirSync(isolatedHome).sort();
    for (const provider of ['codex', 'claude'] as const) {
      const flow = await svc.startOfficialLogin({ provider });
      assert.equal(flow.state, 'pending');
      const liveDir = liveTempDirs[provider]!;
      assert.ok(fs.existsSync(liveDir), `${provider} temp dir must exist while login is pending`);
      assert.equal(path.dirname(liveDir), fs.realpathSync(path.join(customDataDir, 'tmp-auth')));
      assert.deepEqual(fs.readdirSync(isolatedHome).sort(), homeBefore, `$HOME root must remain spotless during ${provider} login`);
      await svc.cancelOfficialLogin(flow.flowId, provider);
      assert.equal(fs.existsSync(liveDir), false, `${provider} temp dir must be cleaned up on cancel`);
    }
  });

  it('renews unmanaged or dismissed live logins in place without QUOTA_ACCOUNT_DUPLICATE, writes fresh tokens to disk, clears dismissal, and keeps sessions valid', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-unmanaged-renew-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const codexDir = path.join(homeDir, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const cwd = path.join(homeDir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });

    const mem = createMemoryRing();
    const env: NodeJS.ProcessEnv = { CODEX_HOME: codexDir, PATH: '/usr/bin:/bin' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env }, mem.ring);

    const expiredToken = `tok-expired-${randomUUID()}`;
    const freshToken = `tok-fresh-${randomUUID()}`;
    const originalConfig = 'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\n[mcp_servers.demo]\ncommand = "echo"\n';
    fs.writeFileSync(path.join(codexDir, 'config.toml'), originalConfig, { mode: 0o600 });
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-live-a', access_token: expiredToken } }),
      { mode: 0o600 },
    );

    // Capture A then remove A from pool ("移除账号") -> A remains live on disk as dismissed unmanaged login.
    const captured = await vault.captureCurrentLogin({ provider: 'codex', label: 'Live A' });
    const deleted = await vault.deleteAccount({ provider: 'codex', accountId: captured.account.id });
    const poolAfterDelete = await vault.getProviderPoolState('codex');
    assert.equal(poolAfterDelete.activeAccountId, null);
    assert.ok(poolAfterDelete.currentUnmanaged, 'removed active login must remain live unmanaged on disk');

    const livePtys = new Map<string, PtySessionEntry>([
      ['pty-live', makeFakePtyEntry({
        ptyKey: 'pty-live',
        provider: 'codex',
        sessionId: 'sess-live',
        cwd,
        quotaAccountId: captured.account.id,
        quotaIdentityKey: captured.account.identityKey,
        quotaAccountRevision: captured.revision,
      })],
    ]);
    let reopenTriggered = 0;

    const svc = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'darwin',
      isCommandInstalled: () => true,
      readSystemProxy: async () => null,
      sessionsDeps: {
        listLivePtys: () => livePtys.entries(),
        isPtyBusy: () => false,
        isPtyTyping: () => false,
        stopAndRespawnPty: async () => {
          reopenTriggered += 1;
          return { ok: true };
        },
      },
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        spawnLoginProcess: (req) => {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
          const handle: OfficialLoginProcessHandle = {
            pid: 88888,
            stdout,
            stderr,
            stdin,
            onExit: (l) => listeners.push(l),
            onError: () => {},
            killTree: () => {},
          };
          setTimeout(() => {
            stdout.write('https://auth.openai.com/oauth/authorize?state=renew-unmanaged\n');
            fs.writeFileSync(
              path.join(req.env.CODEX_HOME!, 'auth.json'),
              JSON.stringify({ tokens: { account_id: 'ws-live-a', access_token: freshToken } }),
              { mode: 0o600 },
            );
            for (const l of listeners.splice(0)) l(0, null);
          }, 15);
          return handle;
        },
      },
    });
    t.after(() => svc.dispose());

    // 1. Renewing dismissed live identity A via isolated official login MUST write fresh token to disk,
    //    clear dismissal, restore active pool membership, preserve config.toml & selectionRevision, and NOT reopen PTYs.
    const flow = await svc.startOfficialLogin({ provider: 'codex' });
    assert.equal(flow.state, 'completed');
    assert.equal(flow.account?.isActive, true);
    assert.equal(flow.autoReopen ?? null, null, 'in-place renewal of live identity must not trigger PTY reopen');
    assert.equal(reopenTriggered, 0);
    assert.equal((await vault.resolveActiveCollectorTarget('codex')).accessToken, freshToken);
    assert.equal(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8'), originalConfig);
    const poolAfterRenew = await vault.getProviderPoolState('codex');
    assert.equal(poolAfterRenew.activeAccountId, flow.account?.id);
    assert.equal(poolAfterRenew.currentUnmanaged, null);
    assert.equal(poolAfterRenew.selectionRevision, captured.revision);
    assert.equal(flow.snapshot?.accountPool?.sessions.staleCount, 0);
    assert.equal(deleted.revision < poolAfterRenew.revision, true);

    // 2. Non-isolated importOfficialProfile (addOnly: false) on a brand-new never-captured unmanaged login
    //    with the same identity MUST NOT throw QUOTA_ACCOUNT_DUPLICATE.
    const home2 = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-unmanaged-direct-')));
    t.after(() => fs.rmSync(home2, { recursive: true, force: true }));
    const codex2 = path.join(home2, '.codex');
    fs.mkdirSync(codex2, { recursive: true });
    fs.writeFileSync(
      path.join(codex2, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-never-captured', access_token: `old-${randomUUID()}` } }),
      { mode: 0o600 },
    );
    const vault2 = createQuotaAccountVault(
      { homeDir: home2, dataDir: path.join(home2, 'data'), platform: 'darwin', env: { CODEX_HOME: codex2 } },
      createMemoryRing().ring,
    );
    const isoDir = fs.mkdtempSync(path.join(home2, 'iso-'));
    const renewedDirectToken = `direct-${randomUUID()}`;
    fs.writeFileSync(
      path.join(isoDir, 'auth.json'),
      JSON.stringify({ tokens: { account_id: 'ws-never-captured', access_token: renewedDirectToken } }),
      { mode: 0o600 },
    );
    const directRes = await vault2.importOfficialProfile!({
      provider: 'codex',
      sourceEnv: { CODEX_HOME: isoDir },
      addOnly: false,
    });
    assert.equal(directRes.account.isActive, true);
    assert.equal(directRes.renewedInPlace, true);
    assert.equal((await vault2.resolveActiveCollectorTarget('codex')).accessToken, renewedDirectToken);
  });

  it('waits past short claude.ai stdout links until browser capture delivers complete claude.com PKCE URL in both browser and paste_code modes', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-claude-timing-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const mem = createMemoryRing();
    const vault = createQuotaAccountVault(
      { homeDir, dataDir, platform: process.platform, env: { PATH: '/usr/bin:/bin' } },
      mem.ring,
    );

    const completePkceUrl =
      'https://claude.com/cai/oauth/authorize?code=true&client_id=c1&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback&state=st-delayed-pkce&code_challenge=chal999&code_challenge_method=S256';

    // 1. Mock runner timing test (both browser and paste_code modes):
    //    t=10ms prints short claude.ai/oauth/authorize (no state/PKCE/redirect_uri),
    //    t=160ms browser capture shim receives complete claude.com PKCE URL.
    const mockSvc = createQuotaService({
      homeDir,
      dataDir,
      env: { PATH: '/usr/bin:/bin' },
      accountVault: vault,
      getLocalPlatform: () => process.platform,
      isCommandInstalled: () => true,
      readSystemProxy: async () => null,
      officialLogin: {
        startupCaptureTimeoutMs: 2500,
        spawnLoginProcess: (req) => {
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const handle: OfficialLoginProcessHandle = {
            pid: 91919,
            stdout,
            stderr,
            stdin,
            onExit: () => {},
            onError: () => {},
            killTree: () => {},
          };
          setTimeout(() => {
            stdout.write('Opening https://claude.ai\n');
            stdout.write('Or visit https://claude.ai/oauth/authorize\n');
          }, 10);
          setTimeout(() => {
            if (req.env.FRIDAY_LOGIN_CAPTURE_FILE) {
              fs.writeFileSync(req.env.FRIDAY_LOGIN_CAPTURE_FILE, `${completePkceUrl}\n`);
            }
          }, 160);
          return handle;
        },
      },
    });
    t.after(() => mockSvc.dispose());

    for (const mode of ['browser', 'paste_code'] as const) {
      const flow = await mockSvc.startOfficialLogin({ provider: 'claude', mode });
      assert.equal(flow.state, 'pending');
      assert.equal(flow.authUrl, completePkceUrl, `mode=${mode} must wait for complete claude.com PKCE URL`);
      await mockSvc.cancelOfficialLogin(flow.flowId, 'claude');
    }

    // 2. Real Unix child process (no injected runner -> enforces full PKCE S256 gate even against partial state links):
    //    stdout prints short claude.ai/oauth/authorize + partial non-PKCE link first; 200ms later `open` shim gets full PKCE URL.
    if (process.platform !== 'win32') {
      const binDir = fs.realpathSync(fs.mkdtempSync(path.join(homeDir, 'fake-bin-')));
      const fakeClaude = path.join(binDir, 'claude');
      fs.writeFileSync(
        fakeClaude,
        [
          '#!/bin/sh',
          'echo "Short link: https://claude.ai/oauth/authorize"',
          'echo "Partial link: https://claude.ai/oauth/authorize?state=no-pkce&redirect_uri=http%3A%2F%2Flocalhost%3A45678%2Fcallback"',
          'sleep 0.2',
          `open "${completePkceUrl}"`,
          'sleep 30',
          '',
        ].join('\n'),
        { mode: 0o700 },
      );
      const realSvc = createQuotaService({
        homeDir,
        dataDir: path.join(homeDir, 'data-real'),
        env: { PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}` },
        accountVault: createQuotaAccountVault(
          { homeDir, dataDir: path.join(homeDir, 'data-real'), platform: process.platform, env: { PATH: `${binDir}:/usr/bin:/bin` } },
          createMemoryRing().ring,
        ),
        getLocalPlatform: () => process.platform,
        isCommandInstalled: () => true,
        readSystemProxy: async () => null,
        officialLogin: { startupCaptureTimeoutMs: 3000 },
      });
      t.after(() => realSvc.dispose());

      const realFlow = await realSvc.startOfficialLogin({ provider: 'claude', mode: 'browser' });
      assert.equal(realFlow.state, 'pending');
      assert.equal(realFlow.authUrl, completePkceUrl, 'real Claude process must wait for complete PKCE S256 URL from browser capture');
      await realSvc.cancelOfficialLogin(realFlow.flowId, 'claude');
    }
  });

  it(
    'keeps full boot order (sessions watcher -> MCP register -> project trust) under POSIX umask 0002 compatible with createQuotaAccountVault and GET /api/quota',
    { skip: process.platform === 'win32' },
    async (t) => {
      const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-umask0002-home-')));
      const trustHomeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-umask0002-trust-')));
      const binDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-umask0002-bin-')));
      t.after(async () => {
        await closeSessionsWatcher();
        fs.rmSync(homeDir, { recursive: true, force: true });
        fs.rmSync(trustHomeDir, { recursive: true, force: true });
        fs.rmSync(binDir, { recursive: true, force: true });
      });

      // Typical Ubuntu user home directory permission (0750); must stay untouched.
      fs.chmodSync(homeDir, 0o750);
      fs.chmodSync(trustHomeDir, 0o750);
      for (const bin of ['agy', 'claude', 'gemini']) {
        fs.writeFileSync(path.join(binDir, bin), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      // Mimic codex-cli >=0.179 behavior: creates `${CODEX_HOME:-$HOME/.codex}/tmp` under process umask
      // even on read-only `--version` and `debug models --bundled` invocations.
      fs.writeFileSync(
        path.join(binDir, 'codex'),
        [
          '#!/bin/sh',
          'TARGET="${CODEX_HOME:-$HOME/.codex}"',
          '/bin/mkdir -p "$TARGET/tmp"',
          'if [ "$1" = "--version" ]; then',
          '  echo "codex-cli 0.179.0"',
          '  exit 0',
          'fi',
          'if [ "$1" = "debug" ] && [ "$2" = "models" ] && [ "$3" = "--bundled" ]; then',
          '  echo \'{"models":[{"slug":"gpt-5.4","display_name":"GPT-5.4","visibility":"list"}]}\'',
          '  exit 0',
          'fi',
          'exit 0',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const dataDir = path.join(homeDir, '.friday');
      const prevUmask = process.umask(0o002);
      try {
        const codexDir = path.join(homeDir, '.codex');
        const claudeDir = path.join(homeDir, '.claude');
        const geminiDir = path.join(homeDir, '.gemini');

        // 0. Exact server/index.ts startup order: coordinator bootstrap runs read-only Codex CLI probes
        //    (`codex --version` / `codex debug models --bundled`) BEFORE initializeSessionsWatcher().
        //    Both must use a temporary CODEX_HOME and NEVER create `$HOME/.codex` under umask 0002.
        const codexProbe = await probeCliProviderBinary({
          provider: 'codex',
          displayName: 'Codex',
          commands: ['codex'],
          env: { PATH: binDir, HOME: homeDir },
          platform: process.platform,
        });
        assert.equal(codexProbe.installed, true);
        assert.equal(codexProbe.version, '0.179.0');
        assert.equal(fs.existsSync(codexDir), false, 'read-only codex --version probe must not create $HOME/.codex');

        const codexAdapter = getProviderAdapter('codex');
        assert.ok(codexAdapter?.probeModels);
        const bundledProbeCodexHome = fs.realpathSync(
          fs.mkdtempSync(path.join(os.tmpdir(), 'friday-codex-official-catalog-')),
        );
        t.after(() => fs.rmSync(bundledProbeCodexHome, { recursive: true, force: true }));
        fs.writeFileSync(
          path.join(bundledProbeCodexHome, 'auth.json'),
          JSON.stringify({ tokens: { access_token: 'tok-probe' } }),
          { mode: 0o600 },
        );
        const bundledModels = await codexAdapter.probeModels({
          homeDir,
          env: { PATH: binDir, HOME: homeDir, CODEX_HOME: bundledProbeCodexHome },
          platform: process.platform,
        });
        assert.equal(bundledModels.some((m) => m.id === 'gpt-5.4'), true);
        assert.equal(
          fs.existsSync(codexDir),
          false,
          'read-only codex debug models --bundled probe must not create $HOME/.codex',
        );
        assert.equal(
          fs.existsSync(path.join(bundledProbeCodexHome, 'tmp')),
          false,
          'read-only codex debug models --bundled probe must run inside a temporary CODEX_HOME',
        );

        // 1. Next in server/index.ts startup order: initializeSessionsWatcher() runs BEFORE registerLocalMcpClients().
        await initializeSessionsWatcher({
          homeDir,
          env: { PATH: binDir },
          platform: process.platform,
          skipInitialSync: true,
        });

        assert.equal(fs.statSync(homeDir).mode & 0o777, 0o750);
        assert.equal(fs.statSync(codexDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(codexDir, 'sessions')).mode & 0o777, 0o700);
        assert.equal(fs.statSync(claudeDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(claudeDir, 'projects')).mode & 0o777, 0o700);
        assert.equal(fs.statSync(geminiDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(geminiDir, 'antigravity-cli')).mode & 0o777, 0o700);

        // 2. Next in boot sequence: MCP registration on the watcher-created directories under umask 0002.
        const outcomes = registerWorkbenchMcpsForLocalClients({
          homeDir,
          env: { PATH: binDir },
          platform: process.platform,
          serverPort: 3001,
          dispatchToken: 'umask-0002-integration-token',
        });
        assert.equal(outcomes.length, 12);
        assert.ok(outcomes.every((o) => o.status === 'updated'));

        const codexConfigPath = path.join(codexDir, 'config.toml');
        const claudeConfigPath = path.join(homeDir, '.claude.json');
        const agyConfigPath = path.join(geminiDir, 'config', 'mcp_config.json');
        const geminiSettingsPath = path.join(geminiDir, 'settings.json');

        assert.equal(fs.statSync(homeDir).mode & 0o777, 0o750);
        assert.equal(fs.statSync(codexDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(claudeDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(geminiDir, 'config')).mode & 0o777, 0o700);
        assert.equal(fs.statSync(codexConfigPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(claudeConfigPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(agyConfigPath).mode & 0o777, 0o600);
        assert.equal(fs.statSync(geminiSettingsPath).mode & 0o777, 0o600);

        // 3. Quota account vault reads (~/.codex/config.toml, ~/.claude.json, ~/.gemini/config) must succeed.
        const mem = createMemoryRing();
        const vault = createQuotaAccountVault(
          { homeDir, dataDir, platform: process.platform, env: { PATH: binDir } },
          mem.ring,
        );
        const codexPool = await vault.getProviderPoolState('codex');
        const claudePool = await vault.getProviderPoolState('claude');
        const agyPool = await vault.getProviderPoolState('agy');
        assert.deepEqual(codexPool.accounts, []);
        assert.deepEqual(claudePool.accounts, []);
        assert.deepEqual(agyPool.accounts, []);
        assert.ok(vault.prepareQuotaCollection);
        assert.doesNotThrow(() => vault.prepareQuotaCollection!('codex'));
        assert.doesNotThrow(() => vault.prepareQuotaCollection!('claude'));

        // 4. GET /api/quota?refresh=1 must return HTTP 200 with intact accountPool metadata and zero permission errors.
        const service = createQuotaService({
          homeDir,
          dataDir,
          env: { PATH: binDir },
          accountVault: vault,
          getLocalPlatform: () => process.platform,
          isCommandInstalled: (candidates) => candidates.some((cmd) => ['codex', 'claude', 'agy'].includes(cmd)),
          readSystemProxy: async () => null,
          execCommand: async () => ({ stdout: '', stderr: '', exitCode: 1, timedOut: false }),
          fetchJson: async () => ({ statusCode: 401, body: '' }),
        });
        t.after(() => service.dispose());

        const app = express();
        app.use(express.json());
        app.use('/api/quota', createQuotaRouter(service));
        const server = await new Promise<import('node:http').Server>((resolve) => {
          const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

        const port = (server.address() as AddressInfo).port;
        const response = await fetch(`http://127.0.0.1:${port}/api/quota?refresh=1`);
        assert.equal(response.status, 200);
        const payload = (await response.json()) as {
          items: Array<{
            provider: string;
            status: string;
            errorCode?: string | null;
            errorMessage?: string | null;
            accountPool?: { revision: number; accounts: unknown[] } | null;
          }>;
        };

        for (const provider of ['codex', 'claude', 'agy'] as const) {
          const item = payload.items.find((entry) => entry.provider === provider);
          assert.ok(item, `GET /api/quota must include ${provider}`);
          assert.notEqual(item.errorCode, 'QUOTA_VAULT_PERMISSION_DENIED');
          assert.doesNotMatch(item.errorMessage ?? '', /ACCESS_DENIED|UNSAFE_PATH|权限/);
          assert.ok(item.accountPool, `${provider} must include accountPool without private-files.ts failure`);
          assert.equal(typeof item.accountPool.revision, 'number');
          assert.deepEqual(item.accountPool.accounts, []);
        }

        // 5. PTY project-trust pre-writes on an untouched empty HOME under umask 0002 must also enforce 0700/0600.
        const customClaudeDir = path.join(trustHomeDir, '.claude-custom');
        assert.equal(
          ensureCodexProjectTrusted('/tmp/friday-trust-demo', {
            homeDir: trustHomeDir,
            env: {},
            platform: process.platform,
          }),
          true,
        );
        assert.equal(
          ensureClaudeProjectTrusted('/tmp/friday-trust-demo', {
            homeDir: trustHomeDir,
            claudeConfigDir: customClaudeDir,
            env: {},
            platform: process.platform,
          }),
          true,
        );
        assert.equal(fs.statSync(trustHomeDir).mode & 0o777, 0o750);
        assert.equal(fs.statSync(path.join(trustHomeDir, '.codex')).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(trustHomeDir, '.codex', 'config.toml')).mode & 0o777, 0o600);
        assert.equal(fs.statSync(customClaudeDir).mode & 0o777, 0o700);
        assert.equal(fs.statSync(path.join(customClaudeDir, '.claude.json')).mode & 0o777, 0o600);

        const trustVault = createQuotaAccountVault(
          {
            homeDir: trustHomeDir,
            dataDir: path.join(trustHomeDir, '.friday'),
            platform: process.platform,
            env: { PATH: binDir, CLAUDE_CONFIG_DIR: customClaudeDir },
          },
          createMemoryRing().ring,
        );
        assert.deepEqual((await trustVault.getProviderPoolState('codex')).accounts, []);
        assert.deepEqual((await trustVault.getProviderPoolState('claude')).accounts, []);
      } finally {
        process.umask(prevUmask);
      }
    },
  );
});
