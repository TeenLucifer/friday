import { useCallback, useState } from 'react';

import type { LLMProvider, Project, ProjectSession } from '@/shared/types';
import { Shell, type TerminalFileLinkTarget } from '@/modules/shell';
import StandaloneShellEmptyState from '@/modules/standalone-shell/StandaloneShellEmptyState';
import StandaloneShellHeader from '@/modules/standalone-shell/StandaloneShellHeader';

type StandaloneShellProps = {
  project?: Project | null;
  session?: ProjectSession | null;
  terminalId?: string;
  nodeId?: string;
  agentId?: string;
  provider?: LLMProvider;
  onSessionIdentified?: (sessionId: string, provider: string) => void;
  onRegisterKill?: (kill: () => void) => () => void;
  onOpenFile?: (target: TerminalFileLinkTarget) => void;
  command?: string | null;
  isPlainShell?: boolean | null;
  isActive?: boolean;
  autoConnect?: boolean;
  autoFocusOnActivate?: boolean;
  /** Optional async fallback selection reader when a mouse-mode TUI (e.g. Neovim Visual) owns selection. */
  readFallbackSelection?: () => Promise<string | null>;
  onComplete?: ((exitCode: number) => void) | null;
  onClose?: (() => void) | null;
  title?: string | null;
  className?: string;
  showHeader?: boolean;
  compact?: boolean;
  minimal?: boolean;
};

/** This module's only public export: used by the project-workspace module for its shell tab and by provider-auth to run an interactive login command. */
export default function StandaloneShell({
  project = null,
  session = null,
  terminalId,
  nodeId,
  agentId,
  provider,
  onSessionIdentified,
  onRegisterKill,
  onOpenFile,
  command = null,
  isPlainShell = null,
  isActive = true,
  autoConnect = true,
  autoFocusOnActivate = false,
  readFallbackSelection,
  onComplete = null,
  onClose = null,
  title = null,
  className = '',
  showHeader = true,
  compact = false,
  minimal = false,
}: StandaloneShellProps) {
  const [isCompleted, setIsCompleted] = useState(false);

  // Keep `compact` in the public API for compatibility with existing callers.
  void compact;

  const shouldUsePlainShell = isPlainShell !== null ? isPlainShell : command !== null;

  const handleProcessComplete = useCallback(
    (exitCode: number) => {
      setIsCompleted(true);
      onComplete?.(exitCode);
    },
    [onComplete],
  );

  if (!project) {
    return <StandaloneShellEmptyState className={className} />;
  }

  return (
    <div className={`flex h-full w-full flex-col ${className}`}>
      {!minimal && showHeader && title && (
        <StandaloneShellHeader title={title} isCompleted={isCompleted} onClose={onClose} />
      )}

      <div className="min-h-0 w-full flex-1">
        <Shell
          selectedProject={project}
          selectedSession={session}
          terminalId={terminalId}
          nodeId={nodeId}
          agentId={shouldUsePlainShell ? undefined : agentId}
          provider={provider}
          onSessionIdentified={onSessionIdentified}
          onRegisterKill={onRegisterKill}
          onOpenFile={onOpenFile}
          initialCommand={command}
          isPlainShell={shouldUsePlainShell}
          isActive={isActive}
          autoFocusOnActivate={autoFocusOnActivate}
          readFallbackSelection={readFallbackSelection}
          onProcessComplete={handleProcessComplete}
          minimal={minimal}
          autoConnect={minimal ? true : autoConnect}
        />
      </div>
    </div>
  );
}
