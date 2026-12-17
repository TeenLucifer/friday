// Load environment variables from .env before other imports execute.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  assertNoUnmigratedLegacyDataDir,
  isRealUserDatabasePath,
  isRealUserDataDir,
  isTestEnvironment,
  resolveFridayDatabasePath,
  resolveIsolatedTestDatabasePath,
  resolveIsolatedTestDataDir,
} from './shared/data-dir.js';

// This bootstrap cannot import shared/utils.ts: that module reads environment
// defaults during evaluation, before this file has loaded `.env`.
function getBootstrapApplicationRoot(importMetaUrl: string) {
  const moduleDirectory = path.dirname(fileURLToPath(importMetaUrl));
  let serverRoot = moduleDirectory;
  while (path.basename(serverRoot) !== 'server') {
    const parent = path.dirname(serverRoot);
    if (parent === serverRoot) throw new Error('Could not resolve server root');
    serverRoot = parent;
  }
  const parent = path.dirname(serverRoot);
  return path.basename(parent) === 'dist-server' ? path.dirname(parent) : parent;
}

// Resolve the repo/app root via the nearest /server folder so this file keeps finding the
// same top-level .env file from both /server/load-env.ts and /dist-server/server/load-env.js.
const APP_ROOT = getBootstrapApplicationRoot(import.meta.url);
const RUNNING_IN_TEST = isTestEnvironment();

try {
  const envPath = path.join(APP_ROOT, '.env');
  const envFile = fs.readFileSync(envPath, 'utf8');
  envFile.split('\n').forEach(line => {
    const trimmedLine = line.trim();
    if (trimmedLine && !trimmedLine.startsWith('#')) {
      const [key, ...valueParts] = trimmedLine.split('=');
      if (key && valueParts.length > 0 && !process.env[key]) {
        const cleanKey = key.trim();
        // Never allow a local `.env` file to point test runs at a production data directory or database.
        if (RUNNING_IN_TEST && (cleanKey === 'DATABASE_PATH' || cleanKey === 'FRIDAY_DATA_DIR')) {
          return;
        }
        process.env[cleanKey] = valueParts.join('=').trim();
      }
    }
  });
} catch (e: any) {
  console.error('No .env file found or error reading it:', e.message);
}

// Runtime data home is strictly `~/.friday` (or an explicit FRIDAY_DATA_DIR / DATABASE_PATH override).
// During test runs, strictly enforce isolated temporary paths under os.tmpdir().
if (RUNNING_IN_TEST) {
  if (!process.env.FRIDAY_DATA_DIR?.trim() || isRealUserDataDir(process.env.FRIDAY_DATA_DIR)) {
    process.env.FRIDAY_DATA_DIR = resolveIsolatedTestDataDir();
  }
  if (!process.env.DATABASE_PATH?.trim() || isRealUserDatabasePath(process.env.DATABASE_PATH)) {
    process.env.DATABASE_PATH = resolveIsolatedTestDatabasePath();
  }
} else {
  assertNoUnmigratedLegacyDataDir();
  if (!process.env.DATABASE_PATH?.trim()) {
    process.env.DATABASE_PATH = resolveFridayDatabasePath();
  }
}
