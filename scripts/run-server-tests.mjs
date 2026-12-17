#!/usr/bin/env node
/**
 * Cross-platform server test runner (macOS / Linux / Windows).
 *
 * Guarantees `NODE_ENV=test` and isolated per-run temporary `FRIDAY_DATA_DIR` and `DATABASE_PATH`
 * under `os.tmpdir()` so server tests can never read or mutate the user's real `~/.friday` or `~/.cloudcli`.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const normalize = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

const isSameOrInsideDir = (candidate, rootDir) => {
  const rel = path.relative(normalize(path.resolve(rootDir)), normalize(path.resolve(candidate)));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

const isRealUserDataDir = (candidate) => {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  if (!trimmed) return false;
  const home = os.homedir();
  return [
    path.join(home, '.friday'),
    path.join(home, '.cloudcli'),
  ].some((prodDir) => isSameOrInsideDir(trimmed, prodDir));
};

const isRealUserDbPath = (candidate) => {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  if (!trimmed || trimmed === ':memory:') return false;
  const resolvedCandidate = normalize(path.resolve(trimmed));
  const home = os.homedir();
  const prodPaths = [
    normalize(path.resolve(path.join(home, '.friday', 'auth.db'))),
    normalize(path.resolve(path.join(home, '.cloudcli', 'auth.db'))),
  ];
  return prodPaths.includes(resolvedCandidate);
};

const extraArgs = process.argv.slice(2);
const testTargets = extraArgs.length > 0
  ? extraArgs
  : ['server/**/*.test.ts', 'server/**/*.test.js'];

const env = { ...process.env, NODE_ENV: 'test' };
delete env.FRIDAY_CONFIG_DIR;
delete env.CLOUDCLI_DATA_DIR;
delete env.CLOUDCLI_CONFIG_DIR;
delete env.CLOUDCLI_NODES_PATH;
delete env.CLOUDCLI_NODE_TOKEN_PATH;
delete env.CLOUDCLI_DISPATCH_TOKEN_PATH;

let ownedTempDir = null;
const ensureOwnedTempDir = () => {
  if (!ownedTempDir) {
    ownedTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-server-test-'));
  }
  return ownedTempDir;
};

if (!env.FRIDAY_DATA_DIR?.trim() || isRealUserDataDir(env.FRIDAY_DATA_DIR)) {
  env.FRIDAY_DATA_DIR = ensureOwnedTempDir();
}
if (!env.DATABASE_PATH?.trim() || isRealUserDbPath(env.DATABASE_PATH)) {
  env.DATABASE_PATH = path.join(ensureOwnedTempDir(), 'auth.db');
}

const tsxCliPath = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const child = spawn(
  process.execPath,
  [tsxCliPath, '--tsconfig', 'server/tsconfig.json', '--test', ...testTargets],
  {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  },
);

const cleanup = () => {
  if (ownedTempDir) {
    try {
      fs.rmSync(ownedTempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows where WAL handles may release slightly later.
    }
    ownedTempDir = null;
  }
};

child.on('error', (error) => {
  cleanup();
  console.error('Failed to launch server tests:', error);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  cleanup();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
