/**
 * Lightweight inversion-of-control bridge that lets `server/modules/providers`
 * query managed PTY busy state and publish `session_upserted` deltas without
 * creating a static import cycle back into `server/modules/websocket`.
 *
 * The websocket module registers its concrete implementations on module load.
 */

export type BusyShellSessionSummary = {
  sessionId: string;
  provider: 'claude' | 'codex';
  startedAt: number;
};

export type ShellBusySessionReaders = {
  listBusyClaudeShellSessions: () => BusyShellSessionSummary[];
  listBusyCodexShellSessions: () => BusyShellSessionSummary[];
};

export type SessionUpsertBatchBroadcaster = (
  sessionIds: Iterable<string>,
) => Promise<void> | void;

let registeredBusyReaders: ShellBusySessionReaders | null = null;
let registeredSessionUpsertBatchBroadcaster: SessionUpsertBatchBroadcaster | null = null;

export function registerShellBusySessionReaders(readers: ShellBusySessionReaders): () => void {
  registeredBusyReaders = readers;
  return () => {
    if (registeredBusyReaders === readers) {
      registeredBusyReaders = null;
    }
  };
}

export function listRegisteredBusyClaudeShellSessions(): BusyShellSessionSummary[] {
  return registeredBusyReaders ? registeredBusyReaders.listBusyClaudeShellSessions() : [];
}

export function listRegisteredBusyCodexShellSessions(): BusyShellSessionSummary[] {
  return registeredBusyReaders ? registeredBusyReaders.listBusyCodexShellSessions() : [];
}

export function registerSessionUpsertBatchBroadcaster(
  broadcaster: SessionUpsertBatchBroadcaster,
): () => void {
  registeredSessionUpsertBatchBroadcaster = broadcaster;
  return () => {
    if (registeredSessionUpsertBatchBroadcaster === broadcaster) {
      registeredSessionUpsertBatchBroadcaster = null;
    }
  };
}

export async function broadcastRegisteredSessionUpsertedBatch(
  sessionIds: Iterable<string>,
): Promise<void> {
  if (!registeredSessionUpsertBatchBroadcaster) {
    return;
  }
  await registeredSessionUpsertBatchBroadcaster(sessionIds);
}
