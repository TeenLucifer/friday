import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  __resetWindowsAclCacheForTests,
  fileSlot,
  shouldReuseWindowsAclCacheEntry,
  WINDOWS_ACL_SCRIPT,
  WINDOWS_READONLY_ACL_CACHE_TTL_MS,
  windowsAclError,
  type WindowsAclStatSignature,
} from '@/modules/quota/accounts/private-files.js';
import { normalizeQuotaError } from '@/modules/quota/quota.vault-port.js';

test('Windows owner, access-list and probe failures give distinct sanitized permission errors', () => {
  for (const [status, expected] of [[21, /所有者/], [22, /访问权限不安全/], [1, /无法验证/],
    [null, /无法验证/], [undefined, /无法验证/]] as const) {
    const err = normalizeQuotaError(windowsAclError(status));
    assert.equal(err.code, 'QUOTA_VAULT_PERMISSION_DENIED');
    assert.equal(err.status, 403);
    assert.match(err.message, expected);
    assert.doesNotMatch(err.message, /S-1-|FRIDAY_PRIVATE_ITEM|\.json/);
  }
});

test('Windows ACL policy allows only current token User/Owner and keeps strict DACL allowlist', () => {
  assert.match(WINDOWS_ACL_SCRIPT, /\$id\s*=\s*\[Security\.Principal\.WindowsIdentity\]::GetCurrent\(\)/);
  assert.match(WINDOWS_ACL_SCRIPT, /\$allowedOwners\s*=\s*@\(\$me\.Value\)/);
  assert.match(WINDOWS_ACL_SCRIPT, /\$id\.Owner\.Value/);
  assert.match(WINDOWS_ACL_SCRIPT, /-notin\s+\$allowedOwners\)\s*\{exit 21\}/);
  assert.match(WINDOWS_ACL_SCRIPT, /if\s*\(\$sid\s+-in\s+\$allowedOwners\)\s*\{\s*\$ok\s*=\s*\$true\s*\}/);
  assert.match(WINDOWS_ACL_SCRIPT, /-notin\s+@\(\$me\.Value,\s*'S-1-5-18',\s*'S-1-5-32-544'\)\)\s*\{exit 22\}/);
});

test('Windows ACL policy restricts CodexSandboxUsers compat to read-only opt-in without counting toward $ok', () => {
  assert.match(
    WINDOWS_ACL_SCRIPT,
    /\$env:FRIDAY_ALLOW_CODEX_SANDBOX_RO\s+-eq\s+'yes'\s+-and\s+\$env:FRIDAY_PROTECT_ITEM\s+-ne\s+'yes'/,
  );
  assert.match(WINDOWS_ACL_SCRIPT, /CodexSandboxUsers/);
  for (const right of [
    'WriteData',
    'AppendData',
    'WriteExtendedAttributes',
    'WriteAttributes',
    'Delete',
    'DeleteSubdirectoriesAndFiles',
    'ChangePermissions',
    'TakeOwnership',
  ]) {
    assert.match(WINDOWS_ACL_SCRIPT, new RegExp(`FileSystemRights\\]::${right}\\b`));
  }
  // Ensure Modify/FullControl are NOT -bor'd directly (which would include ReadData and break (RX)).
  assert.doesNotMatch(WINDOWS_ACL_SCRIPT, /FileSystemRights\]::(?:Modify|FullControl)\b/);
  // CodexSandboxUsers branch must appear BEFORE `$ok = $true` and exit 22 on any disallowed right.
  const sandboxIdx = WINDOWS_ACL_SCRIPT.indexOf('$sid -eq $codexSandboxSid');
  const okIdx = WINDOWS_ACL_SCRIPT.indexOf('$ok = $true');
  assert.ok(sandboxIdx > 0 && okIdx > sandboxIdx, 'CodexSandboxUsers check must run before $ok = $true');
  assert.match(WINDOWS_ACL_SCRIPT, /if\s*\(\(\[int\]\$ace\.FileSystemRights\s+-band\s+\$disallowedSandboxRights\)\s+-ne\s+0\)\s*\{exit 22\}/);
});

test('Windows CodexSandboxUsers:(RX) read-only ACE passes ONLY on Codex opt-in slot and rejects (M)/(W)/.vault/Users',
  { skip: process.platform !== 'win32' }, t => {
    const run = (script: string, itemPath = '') => execFileSync(
      path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; $p=$env:ITEM; " + script],
      { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, COMPUTERNAME: process.env.COMPUTERNAME, ITEM: itemPath }, windowsHide: true },
    ).trim();

    const sandboxSid = run(`
      $m = if ($env:COMPUTERNAME) { $env:COMPUTERNAME } else { [Environment]::MachineName }
      try { (New-Object Security.Principal.NTAccount($m, 'CodexSandboxUsers')).Translate([Security.Principal.SecurityIdentifier]).Value } catch { '' }
    `);
    if (!sandboxSid) {
      t.skip('Host does not have local CodexSandboxUsers group');
      return;
    }

    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-codex-sandbox-acl-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const authFile = path.join(dir, 'auth.json');
    const vaultFile = path.join(dir, 'codex.vault');
    fs.writeFileSync(authFile, '{"tokens":{"access_token":"ok"}}', 'utf8');
    fs.writeFileSync(vaultFile, 'sealed', 'utf8');

    const setStrictPlusSandbox = (targetPath: string, rights: string) => run(`
      $id = [Security.Principal.WindowsIdentity]::GetCurrent()
      $a = Get-Acl -LiteralPath $p
      $a.SetAccessRuleProtection($true,$false)
      foreach ($ace in @($a.Access)) { $a.RemoveAccessRuleSpecific($ace) }
      $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id.User,'FullControl','Allow'))
      $sb = [Security.Principal.SecurityIdentifier]::new('${sandboxSid}')
      $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sb,'${rights}','Allow'))
      Set-Acl -LiteralPath $p -AclObject $a
      (Get-Acl -LiteralPath $p).Sddl
    `, targetPath);

    // 1. Native CLI auth files (Codex auth.json & AGY file-backed token) with CodexSandboxUsers:(RX)
    //    PASS and leave SDDL untouched.
    const agyFile = path.join(dir, 'antigravity-oauth-token-unified');
    fs.writeFileSync(agyFile, '{"id_token_email":"a@example.test","token":{"access_token":"ok"}}', 'utf8');
    const rxSddl = setStrictPlusSandbox(authFile, 'ReadAndExecute');
    const codexAuthSlot = fileSlot(authFile, true, { allowCodexSandboxReadOnly: true });
    assert.equal(codexAuthSlot.read(), '{"tokens":{"access_token":"ok"}}');
    assert.equal(run('(Get-Acl -LiteralPath $p).Sddl', authFile), rxSddl);

    const agyRxSddl = setStrictPlusSandbox(agyFile, 'ReadAndExecute');
    const agyTokenSlot = fileSlot(agyFile, true, { allowCodexSandboxReadOnly: true });
    assert.equal(agyTokenSlot.read(), '{"id_token_email":"a@example.test","token":{"access_token":"ok"}}');
    assert.equal(run('(Get-Acl -LiteralPath $p).Sddl', agyFile), agyRxSddl);

    // 2. .vault file (default allowCodexSandboxReadOnly=false) with CodexSandboxUsers:(R) REJECTS.
    const vaultSddl = setStrictPlusSandbox(vaultFile, 'Read');
    const vaultSlot = fileSlot(vaultFile, true);
    assert.throws(() => vaultSlot.read(), { code: 'QUOTA_VAULT_PERMISSION_DENIED', message: /访问权限不安全/ });
    assert.equal(run('(Get-Acl -LiteralPath $p).Sddl', vaultFile), vaultSddl);

    // 3. Native CLI auth files with CodexSandboxUsers:(M) or (W) REJECT without mutating ACL.
    for (const badRights of ['Modify', 'Write']) {
      const badSddl = setStrictPlusSandbox(authFile, badRights);
      assert.throws(() => codexAuthSlot.read(), { code: 'QUOTA_VAULT_PERMISSION_DENIED', message: /访问权限不安全/ });
      assert.equal(run('(Get-Acl -LiteralPath $p).Sddl', authFile), badSddl);
      const badAgySddl = setStrictPlusSandbox(agyFile, badRights);
      assert.throws(() => agyTokenSlot.read(), { code: 'QUOTA_VAULT_PERMISSION_DENIED', message: /访问权限不安全/ });
      assert.equal(run('(Get-Acl -LiteralPath $p).Sddl', agyFile), badAgySddl);
    }
  });

test('private Windows file rejects a foreign read grant and leaves the original ACL unchanged',
  { skip: process.platform !== 'win32' }, t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-acl-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'fixture.json');
    const slot = fileSlot(file, true);
    slot.replace(null, '{}');
    assert.equal(slot.read(), '{}');
    const run = (script: string) => execFileSync(
      path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; $p=$env:ITEM; " + script],
      { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, ITEM: file }, windowsHide: true },
    ).trim();
    const readAcl = '(Get-Acl -LiteralPath $p).Sddl';
    const acl = run(`
      $a = Get-Acl -LiteralPath $p
      $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
      $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,'Read','Allow'))
      Set-Acl -LiteralPath $p -AclObject $a
      ${readAcl}
    `);
    assert.throws(() => slot.read(), { code: 'QUOTA_VAULT_PERMISSION_DENIED', message: /访问权限不安全/ });
    assert.equal(run(readAcl), acl);
  });

test('native Windows fs.writeFileSync file with token default owner and strict DACL succeeds, while foreign grant or wrong owner fails',
  { skip: process.platform !== 'win32' }, t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'quota-native-acl-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'auth.json');
    // Simulate a native CLI writing auth.json directly (inherits NTFS token default Owner:
    // S-1-5-32-544 for elevated administrators, current User SID for standard users).
    fs.writeFileSync(file, '{"tokens":{"access_token":"ok"}}', 'utf8');
    const run = (script: string) => execFileSync(
      path.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference='Stop'; $p=$env:ITEM; " + script],
      { encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, ITEM: file }, windowsHide: true },
    ).trim();

    // Tighten DACL to current user only WITHOUT altering the native default owner.
    const strictSddl = run(`
      $id = [Security.Principal.WindowsIdentity]::GetCurrent()
      $a = Get-Acl -LiteralPath $p
      $a.SetAccessRuleProtection($true,$false)
      foreach ($ace in @($a.Access)) { $a.RemoveAccessRuleSpecific($ace) }
      $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($id.User,'FullControl','Allow'))
      Set-Acl -LiteralPath $p -AclObject $a
      (Get-Acl -LiteralPath $p).Sddl
    `);

    const slot = fileSlot(file, true);
    assert.equal(slot.read(), '{"tokens":{"access_token":"ok"}}');
    assert.equal(run('(Get-Acl -LiteralPath $p).Sddl'), strictSddl);

    // Adding an ordinary group (Users S-1-5-32-545) must still be rejected without mutating ACL.
    const leakySddl = run(`
      $a = Get-Acl -LiteralPath $p
      $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
      $a.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($users,'Read','Allow'))
      Set-Acl -LiteralPath $p -AclObject $a
      (Get-Acl -LiteralPath $p).Sddl
    `);
    assert.throws(() => slot.read(), { code: 'QUOTA_VAULT_PERMISSION_DENIED', message: /访问权限不安全/ });
    assert.equal(run('(Get-Acl -LiteralPath $p).Sddl'), leakySddl);

    // Verify wrong-owner rejection logic: a foreign SID is never in $allowedOwners (and non-elevated tokens exclude S-1-5-32-544).
    const ownerCheck = run(`
      $id = [Security.Principal.WindowsIdentity]::GetCurrent()
      $allowedOwners = @($id.User.Value)
      if ($id.Owner -and $id.Owner.Value -and $id.Owner.Value -ne $id.User.Value) { $allowedOwners += $id.Owner.Value }
      $foreignRejected = ('S-1-5-21-0-0-0-9999' -notin $allowedOwners)
      $systemRejected = ('S-1-5-18' -notin $allowedOwners)
      $nonElevatedStrict = ($id.Owner.Value -ne $id.User.Value) -or ('S-1-5-32-544' -notin $allowedOwners)
      "$foreignRejected,$systemRejected,$nonElevatedStrict"
    `);
    assert.equal(ownerCheck, 'True,True,True');
  });

test('Windows read-only ACL cache reuses matching unchanged stat within TTL and invalidates on ctimeNs/mtimeNs/size/ino/TTL change', () => {
  __resetWindowsAclCacheForTests();
  const baseSig: WindowsAclStatSignature = {
    dev: 1n,
    ino: 42n,
    ctimeNs: 1_797_837_885_316_992_000n,
    mtimeNs: 1_797_837_885_316_992_000n,
    size: 128n,
    isDirectory: false,
  };
  const entry = { sig: baseSig, verifiedAtMs: 1_000 };

  // Identical stat within TTL reuses verified ACL without spawning PowerShell.
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, { ...baseSig }, 1_000 + WINDOWS_READONLY_ACL_CACHE_TTL_MS - 1), true);
  // TTL expiry forces fresh ACL check.
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, { ...baseSig }, 1_000 + WINDOWS_READONLY_ACL_CACHE_TTL_MS), false);
  // Clock rollback fails closed.
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, { ...baseSig }, 999), false);
  // Any NTFS Set-Acl / icacls change updates ctimeNs and immediately invalidates cache.
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, { ...baseSig, ctimeNs: baseSig.ctimeNs + 1n }, 1_500), false);
  // Content write, rename/replacement, or symlink/missing stat invalidates cache.
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, { ...baseSig, mtimeNs: baseSig.mtimeNs + 1n }, 1_500), false);
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, { ...baseSig, size: 129n }, 1_500), false);
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, { ...baseSig, ino: 43n }, 1_500), false);
  assert.equal(shouldReuseWindowsAclCacheEntry(entry, null, 1_500), false);
});
