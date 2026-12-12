import AgyLogo from '@/shared/ui/AgyLogo';
import ClaudeLogo from '@/shared/ui/ClaudeLogo';
import CodexLogo from '@/shared/ui/CodexLogo';
import CursorLogo from '@/shared/ui/CursorLogo';
import GeminiLogo from '@/shared/ui/GeminiLogo';
import OpenCodeLogo from '@/shared/ui/OpenCodeLogo';
import PiLogo from '@/shared/ui/PiLogo';
import type { LLMProvider, SupportedAgentProvider } from '@/shared/types';

export type LLMProviderDisplayMeta = {
  id: SupportedAgentProvider;
  label: string;
  compactLabel: string;
  badgeClass: string;
};

/** Canonical display ordering of the 6 managed Agent CLI engines in FRIDAY v3.3.0. */
export const MANAGED_AGENT_PROVIDER_ORDER: readonly SupportedAgentProvider[] = [
  'agy',
  'claude',
  'codex',
  'opencode',
  'pi',
  'gemini',
];

/** Display labels and theme-safe badge colors for all 6 managed Agent CLI engines. */
export const LLM_PROVIDER_DISPLAY_META: Record<SupportedAgentProvider, LLMProviderDisplayMeta> = {
  agy: {
    id: 'agy',
    label: 'AGY',
    compactLabel: 'AGY',
    badgeClass: 'border-indigo-500/35 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300',
  },
  claude: {
    id: 'claude',
    label: 'Claude Code',
    compactLabel: 'Claude',
    badgeClass: 'border-orange-500/35 bg-orange-500/10 text-orange-700 dark:text-orange-300',
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    compactLabel: 'Codex',
    badgeClass: 'border-slate-500/35 bg-slate-500/10 text-slate-700 dark:text-slate-200',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    compactLabel: 'OpenCode',
    badgeClass: 'border-zinc-500/35 bg-zinc-500/10 text-zinc-700 dark:text-zinc-200',
  },
  pi: {
    id: 'pi',
    label: 'Pi',
    compactLabel: 'Pi',
    badgeClass: 'border-teal-500/35 bg-teal-500/10 text-teal-700 dark:text-teal-300',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    compactLabel: 'Gemini',
    badgeClass: 'border-violet-500/35 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  },
};

/** Returns a human-readable display name for any supported CLI provider id. */
export function getProviderDisplayLabel(
  provider?: string | null,
  options?: { compact?: boolean },
): string {
  const normalized = (provider ?? '').trim().toLowerCase();
  if (normalized in LLM_PROVIDER_DISPLAY_META) {
    const meta = LLM_PROVIDER_DISPLAY_META[normalized as SupportedAgentProvider];
    return options?.compact ? meta.compactLabel : meta.label;
  }
  if (normalized === 'cursor') return 'Cursor';
  return normalized || 'AGY';
}

/** Returns subtle badge classes matching the given CLI provider's accent palette. */
export function getProviderBadgeClass(provider?: string | null): string {
  const normalized = (provider ?? '').trim().toLowerCase();
  if (normalized in LLM_PROVIDER_DISPLAY_META) {
    return LLM_PROVIDER_DISPLAY_META[normalized as SupportedAgentProvider].badgeClass;
  }
  return 'border-border/70 bg-muted/40 text-muted-foreground';
}

type LLMProviderLogoProps = {
  provider: LLMProvider | string;
  className?: string;
};

/** Renders the brand glyph for a given LLM provider (`agy`, `claude`, `codex`, `opencode`, `pi`, `gemini`, `cursor`). */
export const LLMProviderLogo = ({ provider, className = 'w-5 h-5' }: LLMProviderLogoProps) => {
  const normalized = (provider ?? '').trim().toLowerCase();
  if (normalized === 'cursor') {
    return <CursorLogo className={className} />;
  }
  if (normalized === 'codex') {
    return <CodexLogo className={className} />;
  }
  if (normalized === 'opencode') {
    return <OpenCodeLogo className={className} />;
  }
  if (normalized === 'agy') {
    return <AgyLogo className={className} />;
  }
  if (normalized === 'pi') {
    return <PiLogo className={className} />;
  }
  if (normalized === 'gemini') {
    return <GeminiLogo className={className} />;
  }
  return <ClaudeLogo className={className} />;
};
