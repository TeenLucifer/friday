import { useEffect, useState } from 'react';

import { normalizeNodeId } from '@/shared/nodeRouting';

export const ACTIVE_DOCK_PANEL_EVENT = 'workbench:active-dock-panel';

export type ActiveDockPanelState = {
  component: string;
  panelId?: string | null;
  sessionId?: string | null;
  nodeId?: string | null;
};

let lastKnownActiveDockPanel: ActiveDockPanelState | null = null;

function normalizeActiveDockPanelDetail(
  detail: Partial<ActiveDockPanelState> | undefined,
): ActiveDockPanelState | null {
  const component = typeof detail?.component === 'string' ? detail.component.trim() : '';
  if (!component) return null;
  const panelId = typeof detail?.panelId === 'string' && detail.panelId.trim() ? detail.panelId.trim() : null;
  const sessionId = typeof detail?.sessionId === 'string' && detail.sessionId.trim() ? detail.sessionId.trim() : null;
  const nodeId = typeof detail?.nodeId === 'string' && detail.nodeId.trim() ? normalizeNodeId(detail.nodeId) : null;
  return {
    component,
    panelId,
    sessionId,
    nodeId,
  };
}

/** Returns the most recently dispatched active Dockview panel snapshot (for late-mounting subscribers). */
export function getLastKnownActiveDockPanel(): ActiveDockPanelState | null {
  return lastKnownActiveDockPanel;
}

/** Resets the cached active Dockview panel snapshot between isolated unit tests. */
export function resetActiveDockPanelForTests(): void {
  lastKnownActiveDockPanel = null;
}

/** Broadcasts the currently focused Dockview panel and optional terminal session/node metadata. */
export function dispatchActiveDockPanel(detail: ActiveDockPanelState): void {
  const normalized = normalizeActiveDockPanelDetail(detail);
  if (!normalized || typeof window === 'undefined') return;
  lastKnownActiveDockPanel = normalized;
  window.dispatchEvent(new CustomEvent<ActiveDockPanelState>(ACTIVE_DOCK_PANEL_EVENT, { detail: normalized }));
}

/** Parses a `workbench:active-dock-panel` window event into normalized active panel metadata. */
export function parseActiveDockPanelEvent(event: Event): ActiveDockPanelState | null {
  const detail = (event as CustomEvent<Partial<ActiveDockPanelState> | undefined>).detail;
  return normalizeActiveDockPanelDetail(detail);
}

/** Tracks `workbench:active-dock-panel` events when no parent-controlled active panel state is provided. */
export function useActiveDockPanel(
  controlled?: ActiveDockPanelState | null,
): ActiveDockPanelState | null {
  const [internalActiveDockPanel, setInternalActiveDockPanel] = useState<ActiveDockPanelState | null>(
    () => (controlled !== undefined ? null : lastKnownActiveDockPanel),
  );

  useEffect(() => {
    if (controlled !== undefined) return undefined;
    const handleActiveDockPanel = (event: Event) => {
      const parsed = parseActiveDockPanelEvent(event);
      if (parsed) setInternalActiveDockPanel(parsed);
    };
    window.addEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
    return () => window.removeEventListener(ACTIVE_DOCK_PANEL_EVENT, handleActiveDockPanel);
  }, [controlled]);

  return controlled !== undefined ? controlled : internalActiveDockPanel;
}
