import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveFridayDatabasePath } from '@/shared/data-dir.js';
import type { CliApplication, CliPackageMetadata } from '@/shared/types.js';
import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

import { createCliService } from './cli.service.js';

/**
 * Creates the production CLI application for the executable entrypoint.
 */
export function createCliApplication(): CliApplication {
  const applicationRoot = findApplicationRoot(getModuleDirectory(import.meta.url));
  const packageMetadataJson = JSON.parse(
    fs.readFileSync(path.join(applicationRoot, 'package.json'), 'utf8'),
  ) as { version: string; homepage?: string; bugs?: { url?: string } };
  const packageMetadata: CliPackageMetadata = {
    version: packageMetadataJson.version,
    homepage: packageMetadataJson.homepage,
    bugsUrl: packageMetadataJson.bugs?.url,
  };
  const fileSystem = {
    pathExists: (filePath: string) => fs.existsSync(filePath),
    getFileStats: (filePath: string) => {
      const stats = fs.statSync(filePath);
      return { size: stats.size, modifiedAt: stats.mtime };
    },
  };
  const output = {
    log: (message?: string) => console.log(message),
    error: (message?: string) => console.error(message),
  };
  const homeDirectory = os.homedir();

  return createCliService({
    applicationRoot,
    defaultDatabasePath: resolveFridayDatabasePath({ homeDir: homeDirectory }),
    homeDirectory,
    packageMetadata,
    environment: process.env,
    fileSystem,
    output,
    getLatestPackageVersion: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      return execSync(
        'npm show @cloudcli-ai/cloudcli version',
        { encoding: 'utf8' },
      ).trim();
    },
    updateGlobalPackage: () => {
      execSync('npm update -g @cloudcli-ai/cloudcli', { stdio: 'inherit' });
    },
    startServer: async () => {
      // eslint-disable-next-line boundaries/no-unknown
      await import('../../index.js');
    },
  });
}
