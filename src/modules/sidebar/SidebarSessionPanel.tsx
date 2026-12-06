import { useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';

import SidebarSessionItem from '@/modules/sidebar/SidebarSessionItem';
import type { Project, SidebarProjectListProps } from '@/shared/types';
import SidebarProjectSessions from '@/modules/sidebar/SidebarProjectSessions';
import { useSettledRecentSessions } from '@/modules/sidebar/hooks/useSettledRecentSessions';
import { Button } from '@/shared/ui';

const RECENT_SESSION_PAGE_SIZE = 10;

/** Used by SidebarContent to keep conversations beside the directory tree on desktop, or embedded inside the mobile drawer. */
export default function SidebarSessionPanel({ project, actions, tab, onTabChange, width, onWidthChange, embedded = false }: {
  project: Project | null;
  actions: SidebarProjectListProps;
  tab: 'recent' | 'folder';
  onTabChange: (tab: 'recent' | 'folder') => void;
  width: number;
  onWidthChange?: (width: number, persist?: boolean) => void;
  embedded?: boolean;
}) {
  const drag = useRef<{ x: number; width: number } | null>(null);
  // Reveal older recent sessions in batches of ten without changing the folder list or active CLI.
  const [visibleRecentCount, setVisibleRecentCount] = useState(RECENT_SESSION_PAGE_SIZE);
  const rename = actions.activeRename?.target === 'session' && actions.activeRename.projectId === project?.projectId
    ? actions.activeRename : null;
  const sessions = project ? actions.getProjectSessions(project) : [];
  const recentSessions = useSettledRecentSessions(actions.projects.flatMap((owner) => actions.getProjectSessions(owner)
    .map((session) => ({ project: owner, session }))), actions.activeSessions);
  return (
    <aside
      data-session-panel
      aria-label={actions.t('sessions.title')}
      style={embedded ? undefined : { width }}
      className={embedded ? 'flex h-full w-full flex-col bg-background' : 'absolute inset-y-0 left-full z-20 flex flex-col border-l border-border bg-background'}
    >
      <div role="tablist" aria-label={actions.t('sessions.title')} className="flex h-9 shrink-0 border-b border-border text-xs">
        {(['recent', 'folder'] as const).map((value) => <button key={value} role="tab" aria-label={actions.t(value === 'recent' ? 'sessions.recentTab' : 'sessions.folderTab')} id={`sessions-tab-${value}`} aria-controls="sessions-tabpanel" aria-selected={tab === value} onClick={() => onTabChange(value)} className={`flex flex-1 items-center justify-center gap-1.5 border-b-2 px-2 ${tab === value ? 'border-primary text-primary' : 'border-transparent text-muted-foreground hover:text-foreground'}`}>{actions.t(value === 'recent' ? 'sessions.recentTab' : 'sessions.folderTab')}{value === 'recent' && actions.activeSessions.size > 0 && <Loader2 role="status" aria-label={actions.t('tooltips.processingSessionIndicator', 'Processing session')} className="h-3 w-3 shrink-0 animate-spin" />}</button>)}
      </div>
      <div id="sessions-tabpanel" role="tabpanel" aria-labelledby={`sessions-tab-${tab}`} className="min-h-0 flex-1 overflow-y-auto p-2">
        {tab === 'recent' ? <>
          {recentSessions.length === 0 && <p className="px-2 py-4 text-xs text-muted-foreground">{actions.t('sessions.noRecent')}</p>}
          {recentSessions.slice(0, visibleRecentCount).map(({ project: owner, session }) => <div key={session.id} data-session-id={session.id} title={owner.fullPath}>
            <SidebarSessionItem
              treeRow
              project={owner} session={session} selectedSession={actions.selectedSession}
              isProcessing={actions.activeSessions.has(session.id) && !actions.backgroundSessionIds.has(session.id)}
              hasBackgroundWork={actions.backgroundSessionIds.has(session.id)}
              needsAttention={actions.attentionSessionIds.has(session.id)} currentTime={actions.currentTime}
              isEditing={actions.activeRename?.target === 'session' && actions.activeRename.id === session.id}
              renameDraft={actions.activeRename?.target === 'session' && actions.activeRename.id === session.id ? actions.activeRename.draft : ''}
              onRenameDraftChange={actions.onRenameDraftChange} onStartEditingSession={actions.onStartEditingSession}
              onCancelEditingSession={actions.onCancelEditingSession} onSaveEditingSession={actions.onSaveEditingSession}
              onProjectSelect={actions.onProjectSelect} onSessionSelect={actions.onSessionSelect}
              onArchiveSession={actions.onArchiveSession} onDeleteSession={actions.onDeleteSession}
              onForkSession={actions.onForkSession} isSelecting={false} isChecked={false}
              onToggleSessionSelected={actions.onToggleSessionSelected} t={actions.t}
            />
          </div>)}
          {recentSessions.length > RECENT_SESSION_PAGE_SIZE && <div className="flex">
            {visibleRecentCount < recentSessions.length && <Button
              variant="ghost" size="sm"
              className="h-8 w-full justify-center text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setVisibleRecentCount((count) => count + RECENT_SESSION_PAGE_SIZE)}
            >{actions.t('sessions.loadMoreRecent')}</Button>}
            {visibleRecentCount > RECENT_SESSION_PAGE_SIZE && <Button
              variant="ghost" size="sm"
              className="h-8 w-full justify-center text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setVisibleRecentCount(RECENT_SESSION_PAGE_SIZE)}
            >{actions.t('sessions.showLessRecent')}</Button>}
          </div>}
        </> : project ? <SidebarProjectSessions
          standalone
          project={project}
          isExpanded
          sessions={sessions}
          selectedSession={actions.selectedSession}
          initialSessionsLoaded={actions.initialSessionsLoaded.has(project.projectId)}
          hasMoreSessions={Boolean(project.sessionMeta?.hasMore)}
          isLoadingMoreSessions={actions.loadingMoreProjects.has(project.projectId)}
          activeSessions={actions.activeSessions}
          backgroundSessionIds={actions.backgroundSessionIds}
          attentionSessionIds={actions.attentionSessionIds}
          currentTime={actions.currentTime}
          sessionRenameId={rename?.id ?? null}
          sessionRenameDraft={rename?.draft ?? ''}
          onRenameDraftChange={actions.onRenameDraftChange}
          onStartEditingSession={actions.onStartEditingSession}
          onCancelEditingSession={actions.onCancelEditingSession}
          onSaveEditingSession={actions.onSaveEditingSession}
          onProjectSelect={actions.onProjectSelect}
          onSessionSelect={actions.onSessionSelect}
          onArchiveSession={actions.onArchiveSession}
          onDeleteSession={actions.onDeleteSession}
          onForkSession={actions.onForkSession}
          onLoadMoreSessions={actions.onLoadMoreSessions}
          onNewSession={actions.onNewSession}
          selectedSessionIds={actions.sessionSelection?.projectId === project.projectId ? actions.sessionSelection.sessionIds : null}
          onSetSessionSelection={actions.onSetSessionSelection}
          onToggleSessionSelected={actions.onToggleSessionSelected}
          onCancelSessionSelection={actions.onCancelSessionSelection}
          onDeleteSelectedSessions={actions.onDeleteSelectedSessions}
          t={actions.t}
        /> : <p className="px-2 py-4 text-xs text-muted-foreground">{actions.t('sessions.chooseFolder')}</p>}
      </div>
      {!embedded && <div role="separator" aria-label={actions.t('sessions.resizePanel')} aria-orientation="vertical" tabIndex={0}
        aria-valuenow={width} aria-valuemin={220} aria-valuemax={640}
        className="absolute inset-y-0 -right-0.5 z-30 w-1 cursor-col-resize touch-none hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
        onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); drag.current = { x: event.clientX, width }; document.body.style.userSelect = 'none'; }}
        onPointerMove={(event) => { if (drag.current) onWidthChange?.(drag.current.width + event.clientX - drag.current.x, false); }}
        onPointerUp={(event) => { if (!drag.current) return; onWidthChange?.(drag.current.width + event.clientX - drag.current.x); drag.current = null; document.body.style.userSelect = ''; event.currentTarget.releasePointerCapture(event.pointerId); }}
        onPointerCancel={() => { drag.current = null; document.body.style.userSelect = ''; onWidthChange?.(width); }}
        onDoubleClick={() => onWidthChange?.(288)}
        onKeyDown={(event) => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') { event.preventDefault(); onWidthChange?.(width + (event.key === 'ArrowRight' ? 16 : -16)); } }}
      />}
    </aside>
  );
}
