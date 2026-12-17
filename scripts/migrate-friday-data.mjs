#!/usr/bin/env node
/**
 * Cross-platform CLI entrypoint for the one-shot FRIDAY data-home offline migration tool
 * (`.cloudcli` / legacy `DATABASE_PATH` -> `.friday`).
 *
 * Works seamlessly on macOS, Linux, and Windows both after `npm run build` (uses compiled
 * `dist-server/server/modules/database/migrate-data-home.js`) and in source checkouts (via `tsx`).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const compiledModule = path.join(
  repoRoot,
  'dist-server',
  'server',
  'modules',
  'database',
  'migrate-data-home.js',
);
const sourceModule = path.join(
  repoRoot,
  'server',
  'modules',
  'database',
  'migrate-data-home.ts',
);

const args = process.argv.slice(2);

if (fs.existsSync(compiledModule)) {
  const mod = await import(pathToFileURL(compiledModule).href);
  try {
    mod.runMigrateDataHomeCli(args);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? `(${error.code}) ` : '';
    console.error(`[ERROR] ${code}${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
} else {
  const tsxCliPath = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const result = spawnSync(
    process.execPath,
    [tsxCliPath, '--tsconfig', 'server/tsconfig.json', sourceModule, ...args],
    {
      cwd: repoRoot,
      env: process.env,
      stdio: 'inherit',
    },
  );
  if (result.error) {
    console.error('[ERROR] Failed to launch migrate-friday-data:', result.error.message);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
