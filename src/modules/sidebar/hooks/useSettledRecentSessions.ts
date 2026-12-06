import { useState } from 'react';

import type { ProjectSession } from '@/shared/types';
import { getSessionActivityTime } from '@/shared/utils';

/** Used by SidebarSessionPanel to update recent ranks after a run ends, rather than on streaming output. */
export function useSettledRecentSessions<T extends { session: ProjectSession }>(entries: T[], busy: ReadonlySet<string>): T[] {
  // Keep ordering timestamps separately from live row data, including a final transcript that arrives after idle.
  const [snapshot, setSnapshot] = useState(() => ({
    busy, times: new Map(entries.map(({ session }) => [session.id, getSessionActivityTime(session)])),
    awaitingFinalActivity: new Set<string>(),
  }));
  const ids = new Set(entries.map(({ session }) => session.id));
  const times = new Map(snapshot.times);
  const awaiting = new Set(snapshot.awaitingFinalActivity);
  let changed = snapshot.busy !== busy;
  for (const { session } of entries) {
    const timestamp = getSessionActivityTime(session);
    const completed = snapshot.busy.has(session.id) && !busy.has(session.id);
    if (!times.has(session.id) || completed || (awaiting.has(session.id) && !busy.has(session.id) && times.get(session.id) !== timestamp)) {
      if (completed && times.get(session.id) === timestamp) awaiting.add(session.id);
      else awaiting.delete(session.id);
      times.set(session.id, timestamp);
      changed = true;
    }
    if (busy.has(session.id)) awaiting.delete(session.id);
  }
  for (const id of times.keys()) {
    if (!ids.has(id)) { times.delete(id); awaiting.delete(id); changed = true; }
  }
  if (changed) setSnapshot({ busy, times, awaitingFinalActivity: awaiting });
  const ranks = new Map([...snapshot.times.keys()].map((id, index) => [id, index]));
  return [...entries].sort((a, b) => (snapshot.times.get(b.session.id) || 0) - (snapshot.times.get(a.session.id) || 0)
    || (ranks.get(a.session.id) || 0) - (ranks.get(b.session.id) || 0));
}
