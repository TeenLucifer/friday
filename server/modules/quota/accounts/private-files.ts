import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, chmodSync, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { QuotaControlError } from '@/modules/quota/quota.vault-port.js';

// No user path or secret is interpolated into a command. A new Windows file
// gets its protected DACL while still empty, before the first sensitive byte.
export const WINDOWS_ACL_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$p = $env:FRIDAY_PRIVATE_ITEM
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$me = $id.User
$allowedOwners = @($me.Value)
if ($id.Owner -and $id.Owner.Value -and $id.Owner.Value -ne $me.Value) {
  $allowedOwners += $id.Owner.Value
}
$acl = Get-Acl -LiteralPath $p
if ($env:FRIDAY_PROTECT_ITEM -eq 'yes') {
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($ace in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($ace) }
  $acl.SetOwner($me)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me,'FullControl','Allow'))
  Set-Acl -LiteralPath $p -AclObject $acl
  $acl = Get-Acl -LiteralPath $p
}
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $allowedOwners) {exit 21}
$codexSandboxSid = $null
$disallowedSandboxRights = (
  [int][Security.AccessControl.FileSystemRights]::WriteData -bor
  [int][Security.AccessControl.FileSystemRights]::AppendData -bor
  [int][Security.AccessControl.FileSystemRights]::WriteExtendedAttributes -bor
  [int][Security.AccessControl.FileSystemRights]::WriteAttributes -bor
  [int][Security.AccessControl.FileSystemRights]::Delete -bor
  [int][Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor
  [int][Security.AccessControl.FileSystemRights]::ChangePermissions -bor
  [int][Security.AccessControl.FileSystemRights]::TakeOwnership -bor
  0x10000000 -bor
  0x40000000
)
if ($env:FRIDAY_ALLOW_CODEX_SANDBOX_RO -eq 'yes' -and $env:FRIDAY_PROTECT_ITEM -ne 'yes') {
  $machine = if ($env:COMPUTERNAME) { $env:COMPUTERNAME } else { [Environment]::MachineName }
  $codexSandboxSid = try {
    (New-Object Security.Principal.NTAccount($machine, 'CodexSandboxUsers')).Translate([Security.Principal.SecurityIdentifier]).Value
  } catch { $null }
}
$ok = $false
foreach ($ace in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
  if ($ace.AccessControlType -ne 'Allow') { continue }
  $sid = $ace.IdentityReference.Value
  if ($codexSandboxSid -and $sid -eq $codexSandboxSid) {
    if (([int]$ace.FileSystemRights -band $disallowedSandboxRights) -ne 0) {exit 22}
    continue
  }
  if ($sid -in $allowedOwners) { $ok = $true }
  if ($sid -notin @($me.Value, 'S-1-5-18', 'S-1-5-32-544')) {exit 22}
}
if (!$ok) {exit 22}
`;

// Only map process status. Never forward command output, a SID or a login path.
export function windowsAclError(status: unknown) {
  const message = status === 21
    ? '账号文件或目录的所有者不是当前 Windows 用户。请确认归属后，将所有者设为当前用户本人，再重试。'
    : status === 22
      ? '账号文件或目录的 Windows 访问权限不安全。请确保当前用户可读，并移除其他普通用户或组的访问权限。'
      : '无法验证 Windows 账号文件或目录权限。请检查访问权限及 PowerShell 是否可用。';
  return new QuotaControlError('QUOTA_VAULT_PERMISSION_DENIED', message);
}

export type FileSlotOptions = {
  /**
   * Permits Windows local group `CodexSandboxUsers` read-only `(I)(RX)`/`(R)` ACEs ONLY on
   * native CLI credential reads (Codex `auth.json` and AGY file-backed `antigravity-oauth-token*`,
   * which inherit read-only sandbox ACLs under the user profile on Windows). Never allowed on
   * `.vault` files or `protect = true`.
   */
  allowCodexSandboxReadOnly?: boolean;
};

export const WINDOWS_READONLY_ACL_CACHE_TTL_MS = 10_000;
const WINDOWS_ACL_CACHE_MAX_ENTRIES = 128;

export type WindowsAclStatSignature = {
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
  mtimeNs: bigint;
  size: bigint;
  isDirectory: boolean;
};

type WindowsAclCacheEntry = {
  sig: WindowsAclStatSignature;
  verifiedAtMs: number;
};

const windowsReadOnlyAclCache = new Map<string, WindowsAclCacheEntry>();

function normalizeWindowsAclCachePath(file: string): string {
  return path.resolve(file).toLowerCase();
}

function readWindowsAclStatSignature(file: string): WindowsAclStatSignature | null {
  try {
    const stat = lstatSync(file, { bigint: true });
    if (stat.isSymbolicLink()) return null;
    return {
      dev: stat.dev,
      ino: stat.ino,
      ctimeNs: stat.ctimeNs,
      mtimeNs: stat.mtimeNs,
      size: stat.size,
      isDirectory: stat.isDirectory(),
    };
  } catch {
    return null;
  }
}

export function isWindowsAclStatSignatureEqual(
  left: WindowsAclStatSignature,
  right: WindowsAclStatSignature,
): boolean {
  return (
    left.dev === right.dev
    && left.ino === right.ino
    && left.ctimeNs === right.ctimeNs
    && left.mtimeNs === right.mtimeNs
    && left.size === right.size
    && left.isDirectory === right.isDirectory
  );
}

export function shouldReuseWindowsAclCacheEntry(
  entry: { sig: WindowsAclStatSignature; verifiedAtMs: number } | undefined,
  currentSig: WindowsAclStatSignature | null,
  nowMs: number,
  ttlMs = WINDOWS_READONLY_ACL_CACHE_TTL_MS,
): boolean {
  if (!entry || !currentSig) return false;
  if (nowMs < entry.verifiedAtMs || nowMs - entry.verifiedAtMs >= ttlMs) return false;
  return isWindowsAclStatSignatureEqual(entry.sig, currentSig);
}

function invalidateWindowsAclCache(file: string): void {
  const norm = normalizeWindowsAclCachePath(file);
  windowsReadOnlyAclCache.delete(`${norm}\x000`);
  windowsReadOnlyAclCache.delete(`${norm}\x001`);
}

export function __resetWindowsAclCacheForTests(): void {
  windowsReadOnlyAclCache.clear();
}

function privateAcl(file: string, protect = false, allowCodexSandboxReadOnly = false) {
  if (process.platform !== 'win32') return;
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) throw windowsAclError(null);

  const norm = normalizeWindowsAclCachePath(file);
  const cacheKey = `${norm}\x00${allowCodexSandboxReadOnly ? '1' : '0'}`;
  const nowMs = Date.now();
  const beforeSig = !protect ? readWindowsAclStatSignature(file) : null;
  if (!protect && shouldReuseWindowsAclCacheEntry(windowsReadOnlyAclCache.get(cacheKey), beforeSig, nowMs)) {
    return;
  }

  invalidateWindowsAclCache(file);
  try {
    execFileSync(path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_SCRIPT], {
        env: {
          SystemRoot: root,
          ...(process.env.COMPUTERNAME ? { COMPUTERNAME: process.env.COMPUTERNAME } : {}),
          FRIDAY_PRIVATE_ITEM: file,
          FRIDAY_PROTECT_ITEM: protect ? 'yes' : 'no',
          FRIDAY_ALLOW_CODEX_SANDBOX_RO: !protect && allowCodexSandboxReadOnly ? 'yes' : 'no',
        },
        timeout: 8000, stdio: 'ignore', windowsHide: true,
      });
  } catch (error) {
    invalidateWindowsAclCache(file);
    throw windowsAclError((error as { status?: number } | null)?.status);
  }

  if (!protect && beforeSig) {
    const afterSig = readWindowsAclStatSignature(file);
    if (afterSig && isWindowsAclStatSignatureEqual(beforeSig, afterSig)) {
      if (windowsReadOnlyAclCache.size >= WINDOWS_ACL_CACHE_MAX_ENTRIES) {
        const oldestKey = windowsReadOnlyAclCache.keys().next().value;
        if (oldestKey !== undefined) windowsReadOnlyAclCache.delete(oldestKey);
      }
      windowsReadOnlyAclCache.set(cacheKey, { sig: afterSig, verifiedAtMs: Date.now() });
    }
  }
}

function inspect(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error('ACCESS_DENIED');
  }
}

function checkDir(dir: string, create: boolean, privateDir: boolean): boolean {
  const parent = path.dirname(dir);
  if (dir === parent) return true;
  if (process.platform === 'darwin' && ['/tmp','/var','/etc'].includes(dir)) return true;
  if (!checkDir(parent, create, false)) return false;
  let info = inspect(dir);
  if (!info) {
    if (!create) return false;
    mkdirSync(dir, { mode: 0o700 });
    if (process.platform !== 'win32') {
      const createdInfo = lstatSync(dir);
      if (createdInfo.mode & 0o077) {
        chmodSync(dir, 0o700);
      }
    }
    if (privateDir) privateAcl(dir, true);
    info = lstatSync(dir);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('UNSAFE_PATH');
  if (process.platform !== 'win32') {
    if ((info.mode & 0o022) && !(info.mode & 0o1000)) throw new Error('ACCESS_DENIED');
    if (privateDir && ((info.mode & 0o077) || info.uid !== process.getuid!())) throw new Error('ACCESS_DENIED');
  } else if (privateDir) privateAcl(dir);
  return true;
}

/** Local vault only. Never change permissions on a pre-existing directory. */
export function hasLedger(dir: string, provider: string) {
  return inspect(path.join(dir, provider + '.vault')) !== null && checkDir(dir, false, true);
}

/**
 * Ensures `dir` exists as a strictly private non-symlink directory (`0o700` on POSIX,
 * owner-only ACL on Windows) while validating all ancestor directories against group/world write.
 */
export function ensurePrivateDir(dir: string): void {
  checkDir(dir, true, true);
}

/** Native adapter file slot, with bounded reads and a compare-before-replace guard. */
export function fileSlot(file: string, sensitive = false, options?: FileSlotOptions) {
  const dir = path.dirname(file);
  const allowCodexSandboxReadOnly = Boolean(options?.allowCodexSandboxReadOnly);
  const read = (): string | null => {
    if (!checkDir(dir, false, false)) return null;
    const info = inspect(file);
    if (!info) return null;
    if (!info.isFile() || info.nlink !== 1 || info.size > 8 * 1024 * 1024) throw new Error('UNSAFE_PATH');
    if (process.platform !== 'win32') {
      if (info.uid !== process.getuid!() || (info.mode & (sensitive ? 0o077 : 0o022))) throw new Error('ACCESS_DENIED');
    } else if (sensitive) privateAcl(file, false, allowCodexSandboxReadOnly);
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (stat.ino !== info.ino || stat.dev !== info.dev || stat.nlink !== 1) throw new Error('UNSAFE_PATH');
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(fd));
    } finally {
      closeSync(fd);
    }
  };
  const replace = (before: string | null, after: string | null) => {
    if (before === after) return;
    if (after === null) {
      if (read() !== before) throw new Error('ACCOUNT_CHANGED');
      unlinkSync(file);
      invalidateWindowsAclCache(file);
      return;
    }
    if (Buffer.byteLength(after) > 8 * 1024 * 1024) throw new Error('INVALID_CONFIG');
    checkDir(dir, true, false);
    const temp = path.join(dir, '.friday-' + randomUUID());
    const fd = openSync(temp, 'wx', 0o600);
    try {
      try {
        privateAcl(temp, true);
        writeFileSync(fd, after);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      if (read() !== before) throw new Error('ACCOUNT_CHANGED');
      renameSync(temp, file);
      invalidateWindowsAclCache(file);
    } finally {
      try { unlinkSync(temp); } catch { /* already promoted */ }
    }
  };
  return { read, replace };
}

/** Shared by local vault instances, including workers in separate Node processes. */
export function withVaultLock<T>(dir: string, fn: () => T): T {
  checkDir(dir, true, true);
  const lock = path.join(dir, 'transaction.lock');
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
  } catch {
    throw new Error('VAULT_BUSY');
  }
  try {
    return fn();
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
}
