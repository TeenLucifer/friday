import fsSync from 'node:fs';
import path from 'node:path';

import {
  AgySessionSynchronizer,
  getAgyDataDir,
} from '@/modules/providers/list/agy/agy-session-synchronizer.provider.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import type {
  IProviderAuth,
  IProviderMcp,
  IProviderModels,
  IProviderRuntime,
  IProviderSessionSynchronizer,
  IProviderSessions,
  IProviderSkills,
} from '@/shared/interfaces.js';
import type {
  CliVersionProbe,
  FetchHistoryResult,
  McpScope,
  NormalizedMessage,
  ProviderAuthStatus,
  ProviderCurrentActiveModel,
  ProviderMcpServer,
  ProviderModelsDefinition,
  ProviderSkill,
} from '@/shared/types.js';
import { AppError, buildDefaultProviderCurrentActiveModel, probeCliVersion } from '@/shared/utils.js';

/** Predefined model catalog for Antigravity CLI (AGY). */
export const AGY_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    { value: 'default', label: 'Default (AGY)' },
  ],
  DEFAULT: 'default',
};

const agyRuntime: IProviderRuntime = {
  async run(): Promise<never> {
    throw new AppError('AGY runs directly in the native terminal pane.', {
      code: 'AGY_TERMINAL_ONLY',
      statusCode: 501,
    });
  },
  abort(): boolean {
    return false;
  },
};

class AgyProviderModels implements IProviderModels {
  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    return AGY_PREDEFINED_MODELS;
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    return buildDefaultProviderCurrentActiveModel(AGY_PREDEFINED_MODELS);
  }
}

class AgyProviderAuth implements IProviderAuth {
  checkInstalled(): CliVersionProbe {
    const probe = probeCliVersion('agy');
    return { ...probe, installed: probe.exitCode === 0 };
  }

  async getStatus(): Promise<ProviderAuthStatus> {
    const { installed, version: installedVersion } = this.checkInstalled();
    const tokenPath = path.join(getAgyDataDir(), 'antigravity-oauth-token');
    const authenticated = installed && fsSync.existsSync(tokenPath);
    return {
      installed,
      provider: 'agy',
      installedVersion,
      authenticated,
      email: null,
      method: authenticated ? 'oauth' : null,
      error: installed ? (authenticated ? undefined : 'Not authenticated') : 'AGY CLI not found on PATH',
    };
  }
}

class AgyProviderMcp implements IProviderMcp {
  async listServers(): Promise<Record<McpScope, ProviderMcpServer[]>> {
    return { user: [], project: [], local: [] };
  }

  async listServersForScope(): Promise<ProviderMcpServer[]> {
    return [];
  }

  async upsertServer(): Promise<never> {
    throw new AppError('Manage AGY MCP servers via `agy mcp`.', { code: 'UNSUPPORTED_OPERATION', statusCode: 501 });
  }

  async removeServer(): Promise<never> {
    throw new AppError('Manage AGY MCP servers via `agy mcp`.', { code: 'UNSUPPORTED_OPERATION', statusCode: 501 });
  }
}

class AgyProviderSkills implements IProviderSkills {
  async listSkills(): Promise<ProviderSkill[]> {
    return [];
  }

  async addSkills(): Promise<ProviderSkill[]> {
    return [];
  }

  async removeSkill() {
    return { removed: false, provider: 'agy' as const, directoryName: '' };
  }
}

class AgySessionsProvider implements IProviderSessions {
  normalizeMessage(): NormalizedMessage[] {
    return [];
  }

  async fetchHistory(): Promise<FetchHistoryResult> {
    return {
      messages: [],
      total: 0,
      hasMore: false,
      offset: 0,
      limit: null,
    };
  }
}

/** Provider adapter for Antigravity CLI (agy) sessions discovered from ~/.gemini/antigravity-cli. */
export class AgyProvider extends AbstractProvider {
  readonly runtime: IProviderRuntime = agyRuntime;
  readonly models: IProviderModels = new AgyProviderModels();
  readonly mcp: IProviderMcp = new AgyProviderMcp();
  readonly auth: IProviderAuth = new AgyProviderAuth();
  readonly skills: IProviderSkills = new AgyProviderSkills();
  readonly sessions: IProviderSessions = new AgySessionsProvider();
  readonly sessionSynchronizer: IProviderSessionSynchronizer = new AgySessionSynchronizer();

  constructor() {
    super('agy');
  }
}
