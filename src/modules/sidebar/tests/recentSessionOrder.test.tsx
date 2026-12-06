import { renderHook } from '@testing-library/react';
import { expect, test } from 'vitest';

import { useSettledRecentSessions } from '@/modules/sidebar/hooks/useSettledRecentSessions';

const entry = (id: string, day: number) => ({ session: { id, lastActivity: `2026-11-${day}T10:00:00Z` } });
const busy = new Set(['a']);
const idle = new Set<string>();
const ids = (rows: ReturnType<typeof entry>[]) => rows.map(({ session }) => session.id);

test('streaming replies keep the order; completion promotes the newly finished session', () => {
  const { result, rerender } = renderHook(({ entries, running }) => useSettledRecentSessions(entries, running), {
    initialProps: { entries: [entry('a', 10), entry('b', 20)], running: busy },
  });
  expect(ids(result.current)).toEqual(['b', 'a']);
  rerender({ entries: [entry('a', 25), entry('b', 20)], running: busy });
  expect(ids(result.current)).toEqual(['b', 'a']);
  expect(result.current[1].session.lastActivity).toContain('25');
  rerender({ entries: [entry('a', 25), entry('b', 20)], running: idle });
  expect(ids(result.current)).toEqual(['a', 'b']);
});

test('a final transcript arriving after the idle notification updates the completed rank', () => {
  const { result, rerender } = renderHook(({ entries, running }) => useSettledRecentSessions(entries, running), {
    initialProps: { entries: [entry('a', 10), entry('b', 20)], running: busy },
  });
  rerender({ entries: [entry('a', 10), entry('b', 20)], running: idle });
  expect(ids(result.current)).toEqual(['b', 'a']);
  rerender({ entries: [entry('a', 25), entry('b', 20)], running: idle });
  expect(ids(result.current)).toEqual(['a', 'b']);
});
