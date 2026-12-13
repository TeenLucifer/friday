import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Terminal as TerminalIcon } from 'lucide-react';

import { StandaloneShell, type TerminalFileLinkTarget } from '@/modules/standalone-shell';
import { normalizePeerId } from '@/shared/nodeRouting';
import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import { readSelectedProvider, writeSelectedProvider } from '@/shared/selectedProvider';
import { resolveSessionProvider } from '@/shared/utils';

type WorkspaceTerminalProps = {
  project: Project;
  session: ProjectSession | null;
  isActive: boolean;
  autoFocusOnActivate?: boolean;
  newSessionTrigger: number;
  initialTerminalId?: string;
  nodeId?: string;
  agentId?: string;
  initialProvider?: LLMProvider;
  isPlainShell?: boolean;
  command?: string | null;
  onComplete?: ((exitCode: number) => void) | null;
  onSessionIdentified?: (sessionId: string, provider: string) => void;
  onRegisterKill?: (kill: () => void) => () => void;
  onOpenFile?: (target: TerminalFileLinkTarget) => void;
};

/** Used by the workspace dock to host a native CLI session or plain shell in a terminal pane. */
export default function WorkspaceTerminal({
  project,
  session,
  isActive,
  autoFocusOnActivate = false,
  newSessionTrigger,
  initialTerminalId,
  nodeId,
  agentId,
  initialProvider,
  isPlainShell = false,
  command = null,
  onComplete = null,
  onSessionIdentified,
  onRegisterKill,
  onOpenFile,
}: WorkspaceTerminalProps) {
  const { t } = useTranslation();
  // New terminals remember the last CLI choice; historical sessions own their provider.
  const [provider, setProvider] = useState<LLMProvider>(() => {
    if (initialProvider) return initialProvider;
    const saved = readSelectedProvider();
    return saved === 'claude' || saved === 'agy' ? saved : 'codex';
  });
  // Distinguishes a fresh terminal from other launches in the same project.
  const [terminalId] = useState(
    () => initialTerminalId || (session ? '' : `${Date.now()}-${Math.random().toString(36).slice(2)}`),
  );

  const resolvedSessionProvider = resolveSessionProvider(session);

  if (!isPlainShell && !session && newSessionTrigger === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-muted-foreground">
        <TerminalIcon className="h-8 w-8 text-primary/70" />
        <p className="text-sm">{t('terminal.selectSession', { defaultValue: 'Select a session, or click New Session in the sidebar.' })}</p>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      {!isPlainShell && !session && !initialProvider && (
        <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-3 py-1.5 text-xs">
          <span className="text-muted-foreground">{t('terminal.provider', { defaultValue: 'CLI' })}:</span>
          <select
            aria-label={t('terminal.provider', { defaultValue: 'CLI' })}
            className="rounded-md border border-input bg-background px-2 py-0.5 text-xs"
            value={provider}
            onChange={(event) => {
              const nextProvider = event.target.value as LLMProvider;
              writeSelectedProvider(nextProvider);
              setProvider(nextProvider);
            }}
          >
            <option value="codex">Codex</option>
            <option value="claude">Claude Code</option>
            <option value="agy">AGY</option>
          </select>
        </div>
      )}
      <div className="min-h-0 flex-1">
        <StandaloneShell
          key={`${normalizePeerId(nodeId) || 'self'}:${isPlainShell ? `plain:${terminalId}` : session ? `${resolvedSessionProvider ?? ''}:${session.id}` : `${provider}:${terminalId}`}`}
          project={project}
          session={isPlainShell ? null : session}
          terminalId={terminalId}
          nodeId={nodeId}
          agentId={isPlainShell ? undefined : agentId}
          provider={isPlainShell ? undefined : (resolvedSessionProvider ?? provider)}
          command={command}
          isPlainShell={isPlainShell}
          onComplete={onComplete}
          onSessionIdentified={onSessionIdentified}
          onRegisterKill={onRegisterKill}
          onOpenFile={onOpenFile}
          showHeader={false}
          isActive={isActive}
          autoFocusOnActivate={autoFocusOnActivate}
          autoConnect
        />
      </div>
    </div>
  );
}
