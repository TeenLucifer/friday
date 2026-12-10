// Load environment variables from .env before other imports execute.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  isRealUserDatabasePath,
  isTestEnvironment,
  resolveFridayDatabasePath,
  resolveIsolatedTestDatabasePath,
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
        // Never allow a local `.env` file to point test runs at a production database.
        if (RUNNING_IN_TEST && key.trim() === 'DATABASE_PATH') {
          return;
        }
        process.env[key] = valueParts.join('=').trim();
      }
    }
  });
} catch (e: any) {
  console.error('No .env file found or error reading it:', e.message);
}

// Keep the default database in a stable user-level location (~/.friday/auth.db with seamless
// fallback to ~/.cloudcli/auth.db on legacy hosts) so rebuilding dist-server never changes
// where the backend stores auth.db when DATABASE_PATH is not set explicitly.
// During test runs, strictly enforce an isolated temporary database path under os.tmpdir().
if (RUNNING_IN_TEST) {
  if (!process.env.DATABASE_PATH?.trim() || isRealUserDatabasePath(process.env.DATABASE_PATH)) {
    process.env.DATABASE_PATH = resolveIsolatedTestDatabasePath();
  }
} else if (!process.env.DATABASE_PATH) {
  process.env.DATABASE_PATH = resolveFridayDatabasePath();
}
