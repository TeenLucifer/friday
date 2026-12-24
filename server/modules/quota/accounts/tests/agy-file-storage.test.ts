import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';

import { createQuotaAccountVault } from '@/modules/quota/accounts/index.js';
import type { RingFactory } from '@/modules/quota/accounts/keyring.js';
import { isAgyFileStorageForced, openNative } from '@/modules/quota/accounts/native.js';
import type { OfficialLoginProcessHandle } from '@/modules/quota/accounts/official-login.js';
import { createQuotaService } from '@/modules/quota/quota.service.js';

const GO_KEYRING_PREFIX = 'go-keyring-base64:';

function encodeGoKeyring(payload: Record<string, unknown>): string {
  return GO_KEYRING_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

function createMockRing(options?: { failGeminiReads?: boolean }): {
  ring: RingFactory;
  map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const ring: RingFactory = (service, account) => {
    const key = `${service}:${account}`;
    return {
      read: () => {
        if (options?.failGeminiReads && service === 'gemini') {
          throw new Error('keyring locked');
        }
        return map.get(key) ?? null;
      },
      replace: (before, after) => {
        if (options?.failGeminiReads && service === 'gemini') {
          throw new Error('keyring locked');
        }
        if ((map.get(key) ?? null) !== before) {
          throw new Error('ACCOUNT_CHANGED');
        }
        if (after === null) map.delete(key);
        else map.set(key, after);
      },
    };
  };
  return { ring, map };
}

function writePrivateFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o600 });
}

describe('AGY 1.6.x file-based token storage & dual-slot alignment', () => {
  it('matches agy 1.6.x isAgyFileStorageForced rules across env values, SSH vars, and win32 casing', () => {
    for (const val of ['1', 'true', 'TRUE', ' True ']) {
      assert.equal(isAgyFileStorageForced({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: val }, 'win32'), true);
      assert.equal(isAgyFileStorageForced({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: val }, 'darwin'), true);
    }
    assert.equal(isAgyFileStorageForced({ agy_cli_force_file_token_storage: '1' }, 'win32'), true);
    for (const val of ['0', 'false', 'yes', 't', 'on', '2', '', '   ']) {
      assert.equal(isAgyFileStorageForced({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: val }, 'win32'), false);
    }
    assert.equal(isAgyFileStorageForced({}, 'win32'), false);

    assert.equal(isAgyFileStorageForced({ SSH_CONNECTION: '10.0.0.1 1234 10.0.0.2 22' }, 'linux'), true);
    assert.equal(isAgyFileStorageForced({ SSH_CLIENT: '10.0.0.1 1234 22' }, 'darwin'), true);
    assert.equal(isAgyFileStorageForced({ SSH_TTY: '/dev/pts/0' }, 'linux'), true);
    assert.equal(isAgyFileStorageForced({ ssh_connection: '1 2 3 4' }, 'win32'), true);
    assert.equal(isAgyFileStorageForced({ SSH_CONNECTION: '', SSH_CLIENT: '', SSH_TTY: '' }, 'linux'), false);
  });

  it('Windows file-forced mode upgrades existing vault entry, preserves 1st account when 2nd logs in, switches cleanly, and cleans stale slots', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-win-file-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    const configFile = path.join(geminiDir, 'config', 'config.json');
    const fileUnified = path.join(cliDir, 'antigravity-oauth-token-unified');
    const fileLegacy = path.join(cliDir, 'antigravity-oauth-token');
    const fileUnifiedFlag = path.join(cliDir, 'antigravity-oauth-token-unified-session');
    const keyringFlag = path.join(geminiDir, 'antigravity-unified-session');

    writePrivateFile(configFile, JSON.stringify({ keep: 'yes', models: { defaultModelId: 'gemini-3-pro' } }, null, 2));
    const mem = createMockRing();

    const tokenAStale = `tok-a-stale-${randomUUID()}`;
    const tokenAFresh = `tok-a-fresh-${randomUUID()}`;
    const tokenB = `tok-b-${randomUUID()}`;
    const tokenLegacy = `tok-legacy-${randomUUID()}`;
    const apiKey = `sk-agy-${randomUUID()}`;

    // Pre-fix legacy state: Credential Manager held old `gemini:antigravity` for accA, captured into agy.vault.
    mem.map.set(
      'gemini:antigravity',
      JSON.stringify({
        id_token_email: 'wang@example.test',
        auth_method: 'oauth',
        token: { access_token: tokenAStale, refresh_token: `ref-a-stale-${randomUUID()}` },
      }),
    );
    const legacyVault = createQuotaAccountVault({ homeDir, dataDir, platform: 'win32', env: {} }, mem.ring);
    const initial = await legacyVault.prepareQuotaCollection!('agy');
    assert.equal(initial.pool.accounts.length, 1);
    const accAId = initial.pool.accounts[0]!.id;
    assert.equal(initial.pool.accounts[0]!.label, 'wang@example.test');

    // Now simulate real Windows host with AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1:
    // disk has unified token (accA fresh) + 0-byte unified session marker + stale legacy file,
    // while stale Credential Manager still holds `gemini:antigravity`!
    const accAUnifiedPayload = {
      id_token_email: 'wang@example.test',
      auth_method: 'oauth',
      unified: true,
      tier_display_name: 'Pro',
      token: { access_token: tokenAFresh, refresh_token: `ref-a-fresh-${randomUUID()}` },
    };
    writePrivateFile(fileUnified, JSON.stringify(accAUnifiedPayload));
    writePrivateFile(fileUnifiedFlag, '');
    writePrivateFile(
      fileLegacy,
      JSON.stringify({
        id_token_email: 'stale-legacy@example.test',
        auth_method: 'oauth',
        token: { access_token: `tok-stale-file-${randomUUID()}` },
      }),
    );

    const winEnv: NodeJS.ProcessEnv = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'win32', env: winEnv }, mem.ring);

    // 1. First prepareQuotaCollection upgrades accA in place to file-unified without duplicating!
    const syncedA = await vault.prepareQuotaCollection!('agy');
    assert.equal(syncedA.autoRecorded, false);
    assert.equal(syncedA.pool.accounts.length, 1);
    assert.equal(syncedA.pool.activeAccountId, accAId);
    assert.equal(syncedA.target.accessToken, tokenAFresh);
    assert.equal(syncedA.target.label, 'wang@example.test');

    // 2. Simulate `agy login` writing 2nd account (accB) to `antigravity-oauth-token-unified`.
    const accBPayload = {
      id_token_email: 'zhang@example.test',
      auth_method: 'oauth',
      unified: true,
      tier_display_name: 'Ultra',
      token: { access_token: tokenB, refresh_token: `ref-b-${randomUUID()}` },
    };
    writePrivateFile(fileUnified, JSON.stringify(accBPayload));
    writePrivateFile(fileUnifiedFlag, '');

    const afterLoginB = await vault.prepareQuotaCollection!('agy');
    assert.equal(afterLoginB.autoRecorded, true);
    assert.equal(afterLoginB.pool.accounts.length, 2, '2nd account must be added to pool without overwriting 1st');
    const accBId = afterLoginB.pool.activeAccountId!;
    assert.notEqual(accBId, accAId);
    assert.equal(afterLoginB.target.label, 'zhang@example.test');
    assert.equal(afterLoginB.target.accessToken, tokenB);

    // 3. Switch back to accA -> updates fileUnified with raw JSON (no go-keyring prefix!),
    //    keeps fileUnifiedFlag, and cleans stale fileLegacy + stale Credential Manager entry!
    writePrivateFile(keyringFlag, '1\n');
    await vault.activateAccount({ provider: 'agy', accountId: accAId });
    assert.equal(fs.existsSync(fileUnified), true);
    assert.equal(fs.existsSync(fileUnifiedFlag), true);
    assert.equal(fs.existsSync(fileLegacy), false, 'stale legacy token file must be cleaned');
    assert.equal(fs.existsSync(keyringFlag), false, 'stale keyring unified marker must be cleaned');
    assert.equal(mem.map.has('gemini:antigravity'), false, 'stale Credential Manager legacy entry must be cleaned');
    assert.equal(mem.map.has('gemini:antigravity-unified'), false);
    const onDiskA = fs.readFileSync(fileUnified, 'utf8');
    assert.equal(onDiskA.startsWith(GO_KEYRING_PREFIX), false, 'file token must be raw JSON without go-keyring-base64 prefix');
    assert.equal(JSON.parse(onDiskA).id_token_email, 'wang@example.test');
    const targetA = await vault.resolveActiveCollectorTarget('agy');
    assert.equal(targetA.accountId, accAId);
    assert.equal(targetA.label, 'wang@example.test');
    assert.equal(targetA.accessToken, tokenAFresh);

    // 4. Switch to accB -> updates fileUnified cleanly to zhang@example.test.
    await vault.activateAccount({ provider: 'agy', accountId: accBId });
    assert.equal(JSON.parse(fs.readFileSync(fileUnified, 'utf8')).id_token_email, 'zhang@example.test');
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accessToken, tokenB);

    // 5. Add and activate API account -> clears all 3 file token/marker slots and updates config.json.
    const apiAcc = await vault.createApiAccount({
      provider: 'agy',
      label: 'AGY Gateway',
      baseUrl: 'https://gateway.example.test/v1',
      apiKey,
      model: 'deepseek-r1',
      activate: true,
    });
    assert.equal(fs.existsSync(fileUnified), false);
    assert.equal(fs.existsSync(fileLegacy), false);
    assert.equal(fs.existsSync(fileUnifiedFlag), false);
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).apiKey, apiKey);

    // 6. Add a legacy file account (no unified marker) and verify bidirectional switching legacy <-> unified <-> API.
    await vault.activateAccount({ provider: 'agy', accountId: accAId });
    fs.unlinkSync(fileUnified);
    fs.unlinkSync(fileUnifiedFlag);
    writePrivateFile(
      fileLegacy,
      JSON.stringify({
        id_token_email: 'legacy-file@example.test',
        auth_method: 'oauth',
        token: { access_token: tokenLegacy },
      }),
    );
    const legacyCap = await vault.captureCurrentLogin({ provider: 'agy', label: 'Legacy File' });
    assert.equal((await vault.getProviderPoolState('agy')).accounts.length, 4);

    await vault.activateAccount({ provider: 'agy', accountId: accBId });
    assert.equal(fs.existsSync(fileUnified), true);
    assert.equal(fs.existsSync(fileUnifiedFlag), true);
    assert.equal(fs.existsSync(fileLegacy), false);

    await vault.activateAccount({ provider: 'agy', accountId: legacyCap.account.id });
    assert.equal(fs.existsSync(fileLegacy), true);
    assert.equal(fs.existsSync(fileUnified), false);
    assert.equal(fs.existsSync(fileUnifiedFlag), false);
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accessToken, tokenLegacy);

    await vault.activateAccount({ provider: 'agy', accountId: apiAcc.account.id });
    assert.equal(fs.existsSync(fileLegacy), false);
    assert.equal(JSON.parse(fs.readFileSync(configFile, 'utf8')).keep, 'yes');
  });

  it('enforces exact file-forced marker precedence and succeeds when OS keyring gemini slots are unavailable', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-file-rules-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    const fileUnified = path.join(cliDir, 'antigravity-oauth-token-unified');
    const fileLegacy = path.join(cliDir, 'antigravity-oauth-token');
    const fileUnifiedFlag = path.join(cliDir, 'antigravity-oauth-token-unified-session');
    const keyringFlag = path.join(geminiDir, 'antigravity-unified-session');

    const mem = createMockRing({ failGeminiReads: true });
    const env: NodeJS.ProcessEnv = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true' };

    // Probe P5 / Probe A: Without `cli/antigravity-oauth-token-unified-session` (even if `~/.gemini/antigravity-unified-session` exists),
    // file-forced mode MUST ignore `antigravity-oauth-token-unified` and read ONLY `antigravity-oauth-token`.
    writePrivateFile(keyringFlag, '1\n');
    writePrivateFile(
      fileUnified,
      JSON.stringify({ id_token_email: 'u@example.test', unified: true, token: { access_token: 'tok-u' } }),
    );
    assert.equal(openNative('agy', homeDir, env, mem.ring, 'win32').profile, null);

    writePrivateFile(
      fileLegacy,
      JSON.stringify({ id_token_email: 'l@example.test', token: { access_token: 'tok-l' } }),
    );
    const legacyRead = openNative('agy', homeDir, env, mem.ring, 'win32').profile;
    assert.equal(legacyRead?.kind, 'official');
    assert.equal(legacyRead?.agyStorage?.slot, 'antigravity');
    assert.equal(legacyRead?.agyStorage?.backend, 'file');
    assert.match(legacyRead?.identity ?? '', /l@example\.test/);

    // Probe D: With `cli/antigravity-oauth-token-unified-session` present, if `antigravity-oauth-token-unified` is missing,
    // file-forced mode MUST NOT fall back to `antigravity-oauth-token`.
    fs.unlinkSync(fileUnified);
    writePrivateFile(fileUnifiedFlag, '');
    assert.equal(openNative('agy', homeDir, env, mem.ring, 'win32').profile, null);

    // With both unified file + marker present, full vault capture & switch works even while `gemini:*` keyring throws,
    // and direct openNative read never even invokes the keyring factory!
    writePrivateFile(
      fileUnified,
      JSON.stringify({ id_token_email: 'a@example.test', unified: true, token: { access_token: `tok-a-${randomUUID()}` } }),
    );
    const throwingFactory: RingFactory = () => {
      throw new Error('Windows ERROR_NO_SUCH_LOGON_SESSION');
    };
    const directRead = openNative('agy', homeDir, env, throwingFactory, 'win32').profile;
    assert.equal(directRead?.kind, 'official');
    assert.match(directRead?.identity ?? '', /a@example\.test/);

    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'win32', env }, mem.ring);
    const capA = await vault.captureCurrentLogin({ provider: 'agy' });
    writePrivateFile(
      fileUnified,
      JSON.stringify({ id_token_email: 'b@example.test', unified: true, token: { access_token: `tok-b-${randomUUID()}` } }),
    );
    const capB = await vault.captureCurrentLogin({ provider: 'agy' });

    await vault.activateAccount({ provider: 'agy', accountId: capA.account.id });
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accountId, capA.account.id);
    await vault.activateAccount({ provider: 'agy', accountId: capB.account.id });
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accountId, capB.account.id);
  });

  it('composite mode prioritizes keyring over leftover disk files, supports file fallback via ~/.gemini/antigravity-unified-session, and preserves API mode', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-composite-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    const configFile = path.join(geminiDir, 'config', 'config.json');
    const fileUnified = path.join(cliDir, 'antigravity-oauth-token-unified');
    const fileLegacy = path.join(cliDir, 'antigravity-oauth-token');
    const fileUnifiedFlag = path.join(cliDir, 'antigravity-oauth-token-unified-session');
    const keyringFlag = path.join(geminiDir, 'antigravity-unified-session');

    // 1. Mac scenario: Keychain unified + ~/.gemini/antigravity-unified-session AND leftover `antigravity-cli/antigravity-oauth-token`.
    const mem = createMockRing();
    const keychainToken = `tok-kc-${randomUUID()}`;
    const secondKeychainToken = `tok-kc2-${randomUUID()}`;
    mem.map.set(
      'gemini:antigravity-unified',
      encodeGoKeyring({ id_token_email: 'mac-primary@example.test', token: { access_token: keychainToken } }),
    );
    writePrivateFile(keyringFlag, '1\n');
    writePrivateFile(
      fileLegacy,
      JSON.stringify({ id_token_email: 'mac-stale-file@example.test', token: { access_token: 'tok-stale' } }),
    );

    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'darwin', env: {} }, mem.ring);
    const macA = await vault.captureCurrentLogin({ provider: 'agy' });
    assert.equal((await vault.resolveActiveCollectorTarget('agy')).accessToken, keychainToken);

    // Switching in keyring mode cleans leftover `antigravity-oauth-token` so it cannot shadow or conflict later.
    mem.map.set(
      'gemini:antigravity-unified',
      encodeGoKeyring({ id_token_email: 'mac-second@example.test', token: { access_token: secondKeychainToken } }),
    );
    await vault.captureCurrentLogin({ provider: 'agy' });
    await vault.activateAccount({ provider: 'agy', accountId: macA.account.id });
    assert.equal(fs.existsSync(fileLegacy), false, 'keyring-mode switch must clear leftover file token');

    // Pre-existing API gateway config with leftover `antigravity-oauth-token` must NOT fail with EXTERNAL_CONFIG.
    mem.map.delete('gemini:antigravity-unified');
    fs.unlinkSync(keyringFlag);
    writePrivateFile(
      configFile,
      JSON.stringify({
        gateway: { enabled: true, url: 'https://gw.example.test/v1', apiKey: `sk-${randomUUID()}`, wireProtocol: 'openai' },
        models: { defaultModelId: 'gpt-5' },
      }),
    );
    writePrivateFile(
      fileLegacy,
      JSON.stringify({ id_token_email: 'leftover@example.test', token: { access_token: 'tok-leftover' } }),
    );
    const apiProfile = openNative('agy', homeDir, {}, mem.ring, 'darwin').profile;
    assert.equal(apiProfile?.kind, 'api');

    // 2. Composite file fallback (Probes P1, P2, P3): clear gateway config and keyring.
    fs.unlinkSync(configFile);
    fs.unlinkSync(fileLegacy);
    writePrivateFile(
      fileUnified,
      JSON.stringify({ id_token_email: 'fallback-u@example.test', unified: true, token: { access_token: 'tok-fb-u' } }),
    );
    writePrivateFile(fileUnifiedFlag, '');

    // Probe P1: without ~/.gemini/antigravity-unified-session, composite mode does NOT read fileUnified.
    assert.equal(openNative('agy', homeDir, {}, mem.ring, 'darwin').profile, null);

    // Probe P2: with ~/.gemini/antigravity-unified-session, composite mode falls back to fileUnified!
    writePrivateFile(keyringFlag, '1\n');
    const fbUnified = openNative('agy', homeDir, {}, mem.ring, 'darwin').profile;
    assert.equal(fbUnified?.kind, 'official');
    assert.equal(fbUnified?.agyStorage?.slot, 'antigravity-unified');
    assert.equal(fbUnified?.agyStorage?.backend, 'file');
    assert.match(fbUnified?.identity ?? '', /fallback-u@example\.test/);

    // Probe P3: without ~/.gemini/antigravity-unified-session, composite mode falls back to fileLegacy!
    fs.unlinkSync(keyringFlag);
    writePrivateFile(
      fileLegacy,
      JSON.stringify({ id_token_email: 'fallback-l@example.test', token: { access_token: 'tok-fb-l' } }),
    );
    const fbLegacy = openNative('agy', homeDir, {}, mem.ring, 'darwin').profile;
    assert.equal(fbLegacy?.kind, 'official');
    assert.equal(fbLegacy?.agyStorage?.slot, 'antigravity');
    assert.equal(fbLegacy?.agyStorage?.backend, 'file');
    assert.match(fbLegacy?.identity ?? '', /fallback-l@example\.test/);

    // Locked keyring with NO file fallback MUST still fail closed with STORE_UNAVAILABLE.
    fs.unlinkSync(fileLegacy);
    const locked = createMockRing({ failGeminiReads: true });
    assert.throws(
      () => openNative('agy', homeDir, {}, locked.ring, 'darwin'),
      { message: 'STORE_UNAVAILABLE' },
    );

    // Review P1 regression: composite unified file fallback with leftover `gemini:antigravity` in keyring
    // MUST NOT trip assertFresh() ACCOUNT_CHANGED (409); only concurrent `gemini:antigravity-unified` does.
    const p1Home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-p1-')));
    t.after(() => fs.rmSync(p1Home, { recursive: true, force: true }));
    const p1Data = path.join(p1Home, 'data');
    const p1Mem = createMockRing();
    p1Mem.map.set(
      'gemini:antigravity',
      encodeGoKeyring({ id_token_email: 'old-legacy@example.test', token: { access_token: 'tok-old-legacy' } }),
    );
    writePrivateFile(path.join(p1Home, '.gemini', 'antigravity-unified-session'), '1\n');
    writePrivateFile(
      path.join(p1Home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified'),
      JSON.stringify({ id_token_email: 'fb-unified@example.test', unified: true, token: { access_token: 'tok-fb-u1' } }),
    );
    const p1Vault = createQuotaAccountVault({ homeDir: p1Home, dataDir: p1Data, platform: 'darwin', env: {} }, p1Mem.ring);
    const p1Prep = await p1Vault.prepareQuotaCollection!('agy');
    assert.equal(p1Prep.autoRecorded, true);
    assert.equal(p1Prep.pool.accounts.length, 1);
    assert.equal(p1Prep.target.label, 'fb-unified@example.test');
    const p1Native = openNative('agy', p1Home, {}, p1Mem.ring, 'darwin');
    p1Native.assertFresh();
    p1Mem.map.set(
      'gemini:antigravity-unified',
      encodeGoKeyring({ id_token_email: 'raced@example.test', token: { access_token: 'tok-raced' } }),
    );
    assert.throws(() => p1Native.assertFresh(), { message: 'ACCOUNT_CHANGED' });

    // Review P2 regression: markerless composite read fails closed when `antigravity-unified` succeeds
    // but `antigravity` legacy read throws mid-flight.
    const p2Home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-p2-')));
    t.after(() => fs.rmSync(p2Home, { recursive: true, force: true }));
    const partialRing: RingFactory = (service, account) => ({
      read: () => {
        if (service === 'gemini' && account === 'antigravity-unified') {
          return encodeGoKeyring({ id_token_email: 'partial@example.test', token: { access_token: 'tok-partial' } });
        }
        throw new Error('transient keyring failure on legacy slot');
      },
      replace: () => {
        throw new Error('unexpected write');
      },
    });
    assert.throws(
      () => openNative('agy', p2Home, {}, partialRing, 'darwin'),
      { message: 'STORE_UNAVAILABLE' },
    );
  });

  it('rolls back file slots, markers, stale keyring, and config completely on mid-flight switch failure', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-file-rollback-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const geminiDir = path.join(homeDir, '.gemini');
    const cliDir = path.join(geminiDir, 'antigravity-cli');
    const configFile = path.join(geminiDir, 'config', 'config.json');
    const fileUnified = path.join(cliDir, 'antigravity-oauth-token-unified');
    const fileLegacy = path.join(cliDir, 'antigravity-oauth-token');
    const fileUnifiedFlag = path.join(cliDir, 'antigravity-oauth-token-unified-session');

    const originalConfig = JSON.stringify({ keep: 'before' });
    writePrivateFile(configFile, originalConfig);

    const mem = createMockRing();
    const env: NodeJS.ProcessEnv = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' };
    const rawA = JSON.stringify({ id_token_email: 'a@example.test', unified: true, token: { access_token: `tok-a-${randomUUID()}` } });
    const rawB = JSON.stringify({ id_token_email: 'b@example.test', unified: true, token: { access_token: `tok-b-${randomUUID()}` } });
    const rawStaleLegacy = JSON.stringify({ id_token_email: 'stale@example.test', token: { access_token: 'tok-stale' } });
    const rawStaleRing = JSON.stringify({ id_token_email: 'ring-stale@example.test', token: { access_token: 'tok-ring' } });

    writePrivateFile(fileUnified, rawA);
    writePrivateFile(fileUnifiedFlag, '');
    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'win32', env }, mem.ring);
    const accA = await vault.captureCurrentLogin({ provider: 'agy' });

    writePrivateFile(fileUnified, rawB);
    const accB = await vault.captureCurrentLogin({ provider: 'agy' });
    // Restore accA + stale legacy file + stale keyring entry, then fail commit() during activate() to force rollback!
    writePrivateFile(fileUnified, rawA);
    writePrivateFile(fileLegacy, rawStaleLegacy);
    mem.map.set('gemini:antigravity', rawStaleRing);

    const native = openNative('agy', homeDir, env, mem.ring, 'win32');
    const targetBProfile = {
      kind: 'official' as const,
      identity: JSON.stringify(['b@example.test', '']),
      auth: JSON.parse(rawB) as Record<string, unknown>,
      agyStorage: { slot: 'antigravity-unified', encoded: false, backend: 'file' as const },
      settings: { gateway: { enabled: false } },
    };
    assert.throws(
      () => native.activate(targetBProfile, () => {
        throw new Error('SYNTHETIC_COMMIT_FAIL');
      }),
      { message: 'SYNTHETIC_COMMIT_FAIL' },
    );

    assert.equal(fs.readFileSync(fileUnified, 'utf8'), rawA);
    assert.equal(fs.readFileSync(fileLegacy, 'utf8'), rawStaleLegacy);
    assert.equal(fs.existsSync(fileUnifiedFlag), true);
    assert.equal(mem.map.get('gemini:antigravity'), rawStaleRing);
    assert.equal(fs.readFileSync(configFile, 'utf8'), originalConfig);
    assert.equal(accA.account.id !== accB.account.id, true);
  });

  it('keeps AGY_CLI_FORCE_FILE_TOKEN_STORAGE aligned during both local browser and remote paste_code official login', async (t) => {
    const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-agy-win-login-')));
    t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
    const dataDir = path.join(homeDir, 'data');
    const cliDir = path.join(homeDir, '.gemini', 'antigravity-cli');
    const fileUnified = path.join(cliDir, 'antigravity-oauth-token-unified');
    const fileUnifiedFlag = path.join(cliDir, 'antigravity-oauth-token-unified-session');

    const mem = createMockRing();
    const env: NodeJS.ProcessEnv = {
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
      SSH_CONNECTION: '10.0.0.1 1111 10.0.0.2 22',
      PATH: '/usr/bin:/bin',
    };
    writePrivateFile(
      fileUnified,
      JSON.stringify({ id_token_email: 'first@example.test', unified: true, token: { access_token: `tok-1-${randomUUID()}` } }),
    );
    writePrivateFile(fileUnifiedFlag, '');

    const vault = createQuotaAccountVault({ homeDir, dataDir, platform: 'win32', env }, mem.ring);
    const seenEnvs: Array<{ mode: string; args: string[]; force: string | undefined; ssh: string | undefined }> = [];

    const svc = createQuotaService({
      homeDir,
      dataDir,
      env,
      accountVault: vault,
      getLocalPlatform: () => 'win32',
      isCommandInstalled: () => true,
      readSystemProxy: async () => null,
      execCommand: async () => ({
        stdout: JSON.stringify({ groups: [] }),
        stderr: '',
      }),
      officialLogin: {
        startupCaptureTimeoutMs: 1000,
        spawnLoginProcess: (req) => {
          seenEnvs.push({
            mode: req.mode,
            args: req.args,
            force: req.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE,
            ssh: req.env.SSH_CONNECTION,
          });
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const stdin = new PassThrough();
          const listeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];
          const handle: OfficialLoginProcessHandle = {
            pid: 99991,
            stdout,
            stderr,
            stdin,
            onExit: (l) => listeners.push(l),
            onError: () => {},
            killTree: () => {},
          };
          setTimeout(() => {
            stdout.write('https://accounts.google.com/o/oauth2/v2/auth?client_id=1&state=st-agy\n');
            const email = req.mode === 'browser' ? 'second-browser@example.test' : 'third-remote@example.test';
            writePrivateFile(
              fileUnified,
              JSON.stringify({ id_token_email: email, unified: true, token: { access_token: `tok-${randomUUID()}` } }),
            );
            writePrivateFile(fileUnifiedFlag, '');
            for (const l of listeners.splice(0)) l(0, null);
          }, 15);
          return handle;
        },
      },
    });
    t.after(() => svc.dispose());

    // 1. Local browser login on Windows: strips SSH_CONNECTION, keeps AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1',
    //    and adds 2nd account to pool without overwriting 1st!
    const browserFlow = await svc.startOfficialLogin({ provider: 'agy', mode: 'browser' });
    assert.equal(browserFlow.state, 'completed');
    assert.equal(browserFlow.account?.label, 'second-browser@example.test');
    assert.equal(seenEnvs[0]?.force, '1');
    assert.equal(seenEnvs[0]?.ssh, undefined);
    assert.equal((await vault.getProviderPoolState('agy')).accounts.length, 2);

    // 2. Remote paste_code login on Windows: keeps AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1' and adds 3rd account!
    const remoteFlow = await svc.startOfficialLogin({ provider: 'agy', isRemoteProxy: true });
    assert.equal(remoteFlow.state, 'completed');
    assert.equal(remoteFlow.account?.label, 'third-remote@example.test');
    assert.equal(seenEnvs[1]?.mode, 'paste_code');
    assert.equal(seenEnvs[1]?.force, '1');
    assert.deepEqual(seenEnvs[1]?.args, ['login', '--no-browser']);
    const pool = await vault.getProviderPoolState('agy');
    assert.equal(pool.accounts.length, 3);
    assert.deepEqual(
      pool.accounts.map((a) => a.label).sort(),
      ['first@example.test', 'second-browser@example.test', 'third-remote@example.test'],
    );
  });
});
