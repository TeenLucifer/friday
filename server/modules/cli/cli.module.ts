import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveFridayDatabasePath } from '@/shared/data-dir.js';
import type { CliApplication, CliPackageMetadata } from '@/shared/types.js';
import { findApplicationRoot, getModuleDirectory } from '@/shared/utils.js';

import { runAgentCliCommand } from './agent-cli.js';
import { createCliService } from './cli.service.js';

function extractRepositoryUrl(repository: unknown): string | undefined {
  const raw = typeof repository === 'string'
    ? repository
    : (repository && typeof repository === 'object' && typeof (repository as { url?: unknown }).url === 'string'
      ? (repository as { url: string }).url
      : '');
  const trimmed = raw.trim().replace(/^git\+/, '').replace(/\.git$/, '');
  return trimmed || undefined;
}

/**
 * Creates the production CLI application for the executable entrypoint.
 */
export function createCliApplication(): CliApplication {
  const applicationRoot = findApplicationRoot(getModuleDirectory(import.meta.url));
  const packageMetadataJson = JSON.parse(
    fs.readFileSync(path.join(applicationRoot, 'package.json'), 'utf8'),
  ) as {
    name?: string;
    version: string;
    homepage?: string;
    bugs?: { url?: string };
    repository?: string | { url?: string };
  };
  const packageName = packageMetadataJson.name?.trim() || 'friday-workbench';
  const repositoryUrl = extractRepositoryUrl(packageMetadataJson.repository);
  const packageMetadata: CliPackageMetadata = {
    name: packageName,
    version: packageMetadataJson.version,
    homepage: packageMetadataJson.homepage || repositoryUrl,
    bugsUrl: packageMetadataJson.bugs?.url || (repositoryUrl ? `${repositoryUrl}/issues` : undefined),
    repositoryUrl,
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
        `npm show ${packageName} version`,
        { encoding: 'utf8' },
      ).trim();
    },
    updateGlobalPackage: () => {
      execSync(`npm update -g ${packageName}`, { stdio: 'inherit' });
    },
    startServer: async () => {
      // eslint-disable-next-line boundaries/no-unknown
      await import('../../index.js');
    },
    runAgentCli: runAgentCliCommand,
  });
}
