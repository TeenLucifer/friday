import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import { createRequire } from 'node:module';

/** In-process service slot. Tests inject isolated synthetic slots without consulting the host. */
export type RingFactory = (service: string, account: string) => {
  read(): string | null;
  replace(before: string | null, after: string | null): void;
};

export type SecurityCommandResult = Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>;

export type SecurityCommandRunner = (
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
) => SecurityCommandResult;

const SECURITY_BIN = '/usr/bin/security';
const SECURITY_STDIN_MAX_CHARS = 4000;
const SAFE_ASCII_PASSWORD_RE = /^[A-Za-z0-9+/=:_.-]+$/;
const INVALID_ACCOUNT_RE = /[\s"'\\\p{C}]/u;
const INVALID_SERVICE_RE = /["'\\\r\n\t\p{C}]/u;

function defaultSecurityRunner(
  command: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SecurityCommandResult {
  return spawnSync(command, [...args], options);
}

function checked(read: () => string | null, write: (value: string | null) => void) {
  return {
    read,
    replace(before: string | null, after: string | null) {
      if (before === after) return;
      if (read() !== before) throw new Error('ACCOUNT_CHANGED');
      write(after);
    },
  };
}

/**
 * Only macOS CLI-owned Keychain services (`gemini` for AGY, `Claude Code-credentials*` for Claude)
 * are routed through `/usr/bin/security` so macOS Keychain ACL trusts the same binary without prompts.
 * FRIDAY's own `.vault` master key (`FRIDAY Quota Vault`) and Codex MUST stay on `@napi-rs/keyring`.
 */
export function shouldUseDarwinSecurityCli(
  service: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'darwin' && (service === 'gemini' || service.startsWith('Claude Code-credentials'));
}

function decodeClaudeHexIfJsonObject(raw: string): string {
  if (raw.length < 4 || raw.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(raw)) {
    return raw;
  }
  try {
    const buf = Buffer.from(raw, 'hex');
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    const parsed = JSON.parse(decoded) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return decoded;
    }
  } catch {
    // Not a hex-encoded UTF-8 JSON object; return raw string unchanged.
  }
  return raw;
}

function validateDarwinKeychainIdentifier(service: string, account: string): void {
  const isClaude = service.startsWith('Claude Code-credentials');
  if (
    !service
    || !account
    || INVALID_SERVICE_RE.test(service)
    || (!isClaude && /\s/.test(service))
    || INVALID_ACCOUNT_RE.test(account)
  ) {
    throw new Error('INVALID_CONFIG');
  }
}

/**
 * macOS `/usr/bin/security`-backed keyring adapter for AGY (`gemini`) and Claude (`Claude Code-credentials*`).
 * Avoids macOS Keychain password prompts when `node` accesses items created by `/usr/bin/security`.
 */
export function darwinSecurityRing(
  service: string,
  account: string,
  runner: SecurityCommandRunner = defaultSecurityRunner,
) {
  const isClaude = service.startsWith('Claude Code-credentials');

  const read = (): string | null => {
    const result = runner(
      SECURITY_BIN,
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      { encoding: 'utf8', timeout: 4000, maxBuffer: 512 * 1024 },
    );
    if (result.status === 44) return null;
    if (result.error || result.status !== 0) throw new Error('STORE_UNAVAILABLE');
    const trimmed = (result.stdout ?? '').replace(/\r?\n$/, '');
    if (!trimmed) return null;
    return isClaude ? decodeClaudeHexIfJsonObject(trimmed) : trimmed;
  };

  const write = (value: string | null): void => {
    if (value === null) {
      const result = runner(
        SECURITY_BIN,
        ['delete-generic-password', '-s', service, '-a', account],
        { encoding: 'utf8', timeout: 4000, maxBuffer: 512 * 1024 },
      );
      if (result.status === 44) throw new Error('ACCOUNT_CHANGED');
      if (result.error || result.status !== 0) throw new Error('STORE_UNAVAILABLE');
      return;
    }

    validateDarwinKeychainIdentifier(service, account);
    const useHex = isClaude || !SAFE_ASCII_PASSWORD_RE.test(value);
    const payload = useHex ? Buffer.from(value, 'utf8').toString('hex') : value;
    const quotedService = /\s/.test(service) ? `"${service}"` : service;
    const line = useHex
      ? `add-generic-password -U -s ${quotedService} -a ${account} -X ${payload}\n`
      : `add-generic-password -U -s ${quotedService} -a ${account} -w "${payload}"\n`;

    const result = line.length <= SECURITY_STDIN_MAX_CHARS
      ? runner(SECURITY_BIN, ['-i'], {
          encoding: 'utf8',
          input: line,
          timeout: 4000,
          maxBuffer: 512 * 1024,
        })
      : runner(
          SECURITY_BIN,
          ['add-generic-password', '-U', '-s', service, '-a', account, useHex ? '-X' : '-w', payload],
          { encoding: 'utf8', timeout: 4000, maxBuffer: 512 * 1024 },
        );

    if (result.error || result.status !== 0 || (result.stderr ?? '').trim().length > 0) {
      throw new Error('STORE_UNAVAILABLE');
    }
  };

  return checked(read, write);
}

export function createDarwinSecurityRing(runner: SecurityCommandRunner = defaultSecurityRunner): RingFactory {
  return (service, account) => darwinSecurityRing(service, account, runner);
}

// go-keyring's Secret Service attribute pair differs from the Rust keyring
// default. These are the CLI's two well-known slots, never a collection scan.
export function linuxAgy(account: string, env?: NodeJS.ProcessEnv) {
  const run = (action: 'lookup' | 'store' | 'clear', input?: string) => {
    const args = action === 'store' ? [action, '--label=Antigravity CLI'] : [action];
    const result = spawnSync('/usr/bin/secret-tool', [...args, 'service', 'gemini', 'username', account], {
      encoding: 'utf8', env, input: input ?? '', timeout: 4000, maxBuffer: 512 * 1024, windowsHide: true,
    });
    if (action === 'lookup' && result.status === 1 && !result.stderr && !result.stdout) return null;
    if (result.status !== 0) throw new Error('STORE_UNAVAILABLE');
    return result.stdout.replace(/\r?\n$/, '');
  };
  return checked(() => run('lookup'), value => value === null ? run('clear') : run('store', value));
}

/** Lazy-load only for an explicit local vault operation or a native keyring-backed CLI. */
export const systemRing: RingFactory = (service, account) => {
  if (shouldUseDarwinSecurityCli(service)) return darwinSecurityRing(service, account);
  const agy = service === 'gemini';
  if (agy && process.platform === 'linux') return linuxAgy(account);
  const { Entry } = createRequire(import.meta.url)('@napi-rs/keyring') as typeof import('@napi-rs/keyring');
  const bytes = agy && process.platform === 'win32';
  const entry = bytes ? Entry.withTarget(service + ':' + account, service, account)
    : new Entry(service, account, { linux: { store: 'secret-service' } });
  return checked(() => {
    if (!bytes) return entry.getPassword();
    const data = entry.getSecret();
    return data === null ? null : Buffer.from(data).toString('utf8');
  }, value => {
    if (value === null) {
      if (!entry.deleteCredential()) throw new Error('ACCOUNT_CHANGED');
    } else if (bytes) {
      if (Buffer.byteLength(value) > 2560) throw new Error('INVALID_CONFIG');
      entry.setSecret(Buffer.from(value));
    } else entry.setPassword(value);
  });
};
