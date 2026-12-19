/**
 * Cross-module navigation buffer & return-to-origin coordinator for
 * `friday:open-workbench-detail` (Chat / Pokédex -> Workbench Project or Agent Summary).
 *
 * Because the Workbench Dockview panel (`KanbanDockPanel`) mounts lazily on first open,
 * dispatching `friday:open-workbench-detail` while the panel is unmounted would otherwise
 * fire before `KanbanBoard` / `TeamBoard` attach their window listeners.
 *
 * This module keeps the pending target and active `returnTo` in a stable host-owned slot so:
 * 1. `WorkspaceMain` buffers cold-start navigations and opens the Workbench panel;
 * 2. `KanbanDockPanel` consumes the pending target once right after its children mount and
 *    replays the event (`__replayed: true`) to `KanbanBoard` / `TeamBoard`;
 * 3. `friday:workbench-detail-return` (or `dispatchWorkbenchDetailReturn()`) returns the user
 *    to their originating panel (`chat` / `pokedex-board` / `quota-board`).
 */

export const FRIDAY_OPEN_WORKBENCH_DETAIL_EVENT = 'friday:open-workbench-detail';
export const FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT = 'friday:workbench-detail-return';
export const FRIDAY_CHAT_RESTORE_COMPOSER_FOCUS_EVENT = 'friday:chat-restore-composer-focus';

export type WorkbenchDetailComposerFocusRestore = {
  channelId: string;
  anchor: number;
  head: number;
};

export type WorkbenchDetailReturnTarget = {
  panel: 'chat' | 'pokedex-board' | 'quota-board' | (string & {});
  channelId?: string | null;
  msgUid?: string | null;
  restoreComposerFocus?: WorkbenchDetailComposerFocusRestore | null;
};

export type WorkbenchDetailNavTarget = {
  kind: 'project' | 'agent';
  id: string;
  nodeId?: string | null;
  returnTo?: WorkbenchDetailReturnTarget | null;
  /** Internal marker set when the Workbench host replays a buffered cold-start target. */
  __replayed?: boolean;
};

let pendingTarget: WorkbenchDetailNavTarget | null = null;
let activeReturnTo: WorkbenchDetailReturnTarget | null = null;
let mountedWorkbenchHostCount = 0;

/** Registers a mounted Workbench host (`KanbanDockPanel`) and returns its unmount cleanup. */
export function registerWorkbenchHostMount(): () => void {
  mountedWorkbenchHostCount += 1;
  return () => {
    mountedWorkbenchHostCount = Math.max(0, mountedWorkbenchHostCount - 1);
  };
}

/** Returns true when at least one `KanbanDockPanel` host is currently mounted. */
export function isWorkbenchHostMounted(): boolean {
  return mountedWorkbenchHostCount > 0;
}

function parseComposerFocusRestore(raw: unknown): WorkbenchDetailComposerFocusRestore | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const candidate = raw as Partial<WorkbenchDetailComposerFocusRestore>;
  const channelId = typeof candidate.channelId === 'string' ? candidate.channelId.trim() : '';
  const anchor = typeof candidate.anchor === 'number' && Number.isFinite(candidate.anchor) ? candidate.anchor : null;
  const head = typeof candidate.head === 'number' && Number.isFinite(candidate.head) ? candidate.head : null;
  if (!channelId || anchor === null || head === null || anchor < 0 || head < 0) {
    return undefined;
  }
  return {
    channelId,
    anchor,
    head,
  };
}

/** Parses and validates raw `CustomEvent.detail` for `friday:open-workbench-detail`. */
export function parseWorkbenchDetailNavEvent(raw: unknown): WorkbenchDetailNavTarget | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<WorkbenchDetailNavTarget>;
  if ((candidate.kind !== 'project' && candidate.kind !== 'agent') || typeof candidate.id !== 'string') {
    return null;
  }
  const trimmedId = candidate.id.trim();
  if (!trimmedId) return null;
  const parsedRestoreFocus = parseComposerFocusRestore(candidate.returnTo?.restoreComposerFocus);
  return {
    kind: candidate.kind,
    id: trimmedId,
    nodeId: typeof candidate.nodeId === 'string' && candidate.nodeId.trim() ? candidate.nodeId.trim() : null,
    returnTo:
      candidate.returnTo && typeof candidate.returnTo === 'object' && typeof candidate.returnTo.panel === 'string'
        ? {
            panel: candidate.returnTo.panel,
            channelId: candidate.returnTo.channelId ?? null,
            msgUid: candidate.returnTo.msgUid ?? null,
            ...(parsedRestoreFocus ? { restoreComposerFocus: parsedRestoreFocus } : {}),
          }
        : null,
    __replayed: Boolean(candidate.__replayed),
  };
}

/** Stores a cold-start navigation target so the Workbench host consumes it once after mounting. */
export function bufferPendingWorkbenchDetail(target: WorkbenchDetailNavTarget): void {
  pendingTarget = {
    kind: target.kind,
    id: target.id,
    nodeId: target.nodeId ?? null,
    returnTo: target.returnTo ?? null,
  };
}

/** Consumes and clears the buffered cold-start target (guaranteed at-most-once delivery). */
export function consumePendingWorkbenchDetail(): WorkbenchDetailNavTarget | null {
  const next = pendingTarget;
  pendingTarget = null;
  return next;
}

/** Records (or clears) the return-to-origin destination for the active cross-page detail visit. */
export function setActiveWorkbenchReturnTo(returnTo: WorkbenchDetailReturnTarget | null): void {
  activeReturnTo = returnTo;
}

/** Reads the active return-to-origin destination without clearing it. */
export function peekActiveWorkbenchReturnTo(): WorkbenchDetailReturnTarget | null {
  return activeReturnTo;
}

/** Consumes and clears the active return-to-origin destination. */
export function consumeActiveWorkbenchReturnTo(): WorkbenchDetailReturnTarget | null {
  const next = activeReturnTo;
  activeReturnTo = null;
  return next;
}

/**
 * Dispatches `friday:workbench-detail-return` so `WorkspaceMain` returns to the caller's
 * originating panel (`chat`, `pokedex-board`, `quota-board`). Returns `true` if a return
 * destination was present and dispatched.
 */
export function dispatchWorkbenchDetailReturn(override?: WorkbenchDetailReturnTarget | null): boolean {
  const target = override ?? peekActiveWorkbenchReturnTo();
  if (!target || typeof window === 'undefined') return false;
  window.dispatchEvent(
    new CustomEvent<{ returnTo: WorkbenchDetailReturnTarget }>(FRIDAY_WORKBENCH_DETAIL_RETURN_EVENT, {
      detail: { returnTo: target },
    }),
  );
  return true;
}

/** Resets module-level buffers between unit tests. */
export function resetWorkbenchDetailNavForTest(): void {
  pendingTarget = null;
  activeReturnTo = null;
  mountedWorkbenchHostCount = 0;
}
