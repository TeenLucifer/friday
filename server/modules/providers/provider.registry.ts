import { AgySessionSynchronizer } from '@/modules/providers/list/agy/agy-session-synchronizer.provider.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { LLMProvider } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export type RegisteredProvider = {
  readonly id: LLMProvider;
  readonly sessionSynchronizer: IProviderSessionSynchronizer;
};

const providers: Partial<Record<LLMProvider, RegisteredProvider>> = {
  claude: {
    id: 'claude',
    sessionSynchronizer: new ClaudeSessionSynchronizer(),
  },
  codex: {
    id: 'codex',
    sessionSynchronizer: new CodexSessionSynchronizer(),
  },
  agy: {
    id: 'agy',
    sessionSynchronizer: new AgySessionSynchronizer(),
  },
};

/**
 * Central registry for resolving supported CLI session synchronizers (`claude`, `codex`, `agy`).
 */
export const providerRegistry = {
  listProviders(): RegisteredProvider[] {
    return Object.values(providers).filter((p): p is RegisteredProvider => Boolean(p));
  },

  resolveProvider(provider: string): RegisteredProvider {
    const key = provider as LLMProvider;
    const resolvedProvider = providers[key];
    if (!resolvedProvider) {
      throw new AppError(`Unsupported provider "${provider}".`, {
        code: 'UNSUPPORTED_PROVIDER',
        statusCode: 400,
      });
    }

    return resolvedProvider;
  },
};
