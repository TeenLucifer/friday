import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createDec2026SyncCoalescer,
  DEC_SYNC_END,
  DEC_SYNC_QUERY,
  DEC_SYNC_REPORT_RESET,
  DEC_SYNC_REPORT_SET,
  DEC_SYNC_START,
  getTrailingDec2026PrefixLength,
} from '@/modules/websocket/index.js';

function createFakeScheduler() {
  let nextId = 1;
  const tasks = new Map<number, { cb: () => void; ms: number }>();
  return {
    scheduler: {
      setTimeout: (cb: () => void, ms: number) => {
        const id = nextId++;
        tasks.set(id, { cb, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (timer: ReturnType<typeof setTimeout>) => {
        tasks.delete(timer as unknown as number);
      },
    },
    pendingCount: () => tasks.size,
    runAll: () => {
      const entries = [...tasks.entries()];
      tasks.clear();
      for (const [, task] of entries) {
        task.cb();
      }
    },
  };
}

test('getTrailingDec2026PrefixLength detects partial prefixes of DEC 2026 markers', () => {
  assert.equal(getTrailingDec2026PrefixLength('hello'), 0);
  assert.equal(getTrailingDec2026PrefixLength('hello\x1b[A'), 0);
  assert.equal(getTrailingDec2026PrefixLength('hello\x1b'), 1);
  assert.equal(getTrailingDec2026PrefixLength('hello\x1b['), 2);
  assert.equal(getTrailingDec2026PrefixLength('hello\x1b[?20'), 5);
  assert.equal(getTrailingDec2026PrefixLength('hello\x1b[?2026'), 7);
  assert.equal(getTrailingDec2026PrefixLength('hello\x1b[?2026$'), 8);
  assert.equal(getTrailingDec2026PrefixLength(`hello${DEC_SYNC_QUERY}`), 0);
});

test('passes ordinary non-2026 output and keystroke echoes through with zero latency and zero timers', () => {
  const emitted: string[] = [];
  const fake = createFakeScheduler();
  const coalescer = createDec2026SyncCoalescer({
    onEmit: (data) => emitted.push(data),
    scheduler: fake.scheduler,
  });

  coalescer.push('a');
  coalescer.push('hello world\r\n');
  coalescer.push('\x1b[32mgreen\x1b[0m');

  assert.deepEqual(emitted, ['a', 'hello world\r\n', '\x1b[32mgreen\x1b[0m']);
  assert.equal(fake.pendingCount(), 0);
  assert.equal(coalescer.isBuffering(), false);
});

test('coalesces a multi-chunk DEC 2026 synchronized frame into one atomic emission', () => {
  const emitted: string[] = [];
  const fake = createFakeScheduler();
  const coalescer = createDec2026SyncCoalescer({
    onEmit: (data) => emitted.push(data),
    scheduler: fake.scheduler,
  });

  coalescer.push(`${DEC_SYNC_START}\x1b[2K\r`);
  assert.deepEqual(emitted, []);
  assert.equal(coalescer.isBuffering(), true);
  assert.equal(fake.pendingCount(), 1);

  coalescer.push('Streaming token 1');
  coalescer.push(` Streaming token 2${DEC_SYNC_END}`);

  assert.deepEqual(emitted, [`${DEC_SYNC_START}\x1b[2K\rStreaming token 1 Streaming token 2${DEC_SYNC_END}`]);
  assert.equal(coalescer.isBuffering(), false);
  assert.equal(fake.pendingCount(), 0);
});

test('handles DEC 2026 start and end markers split across chunk boundaries', () => {
  const emitted: string[] = [];
  const fake = createFakeScheduler();
  const coalescer = createDec2026SyncCoalescer({
    onEmit: (data) => emitted.push(data),
    scheduler: fake.scheduler,
  });

  // Split \x1b[?2026h across two chunks with plain text before it
  coalescer.push('prefix\x1b[?20');
  assert.deepEqual(emitted, ['prefix']);
  assert.equal(coalescer.isBuffering(), true);

  coalescer.push('26hCLEAR_LINE');
  assert.deepEqual(emitted, ['prefix']);

  // Split \x1b[?2026l across two chunks
  coalescer.push('REDRAW\x1b[?202');
  assert.deepEqual(emitted, ['prefix']);

  coalescer.push('6l');
  assert.deepEqual(emitted, ['prefix', `${DEC_SYNC_START}CLEAR_LINEREDRAW${DEC_SYNC_END}`]);
  assert.equal(coalescer.isBuffering(), false);
});

test('handles nested and consecutive frames as well as mixed plain + sync output in a single chunk', () => {
  const emitted: string[] = [];
  const fake = createFakeScheduler();
  const coalescer = createDec2026SyncCoalescer({
    onEmit: (data) => emitted.push(data),
    scheduler: fake.scheduler,
  });

  // Single chunk with plain output + complete sync frame + second incomplete sync frame
  coalescer.push(`plain1${DEC_SYNC_START}f1${DEC_SYNC_END}${DEC_SYNC_START}f2-part1`);
  assert.deepEqual(emitted, [`plain1${DEC_SYNC_START}f1${DEC_SYNC_END}`]);
  assert.equal(coalescer.isBuffering(), true);

  // Nested 2026h inside f2 stays buffered until outer 2026l closes
  coalescer.push(`${DEC_SYNC_START}inner${DEC_SYNC_END}f2-part2`);
  assert.deepEqual(emitted, [`plain1${DEC_SYNC_START}f1${DEC_SYNC_END}`]);

  coalescer.push(`${DEC_SYNC_END}tail`);
  assert.deepEqual(emitted, [
    `plain1${DEC_SYNC_START}f1${DEC_SYNC_END}`,
    `${DEC_SYNC_START}f2-part1${DEC_SYNC_START}inner${DEC_SYNC_END}f2-part2${DEC_SYNC_END}tail`,
  ]);
  assert.equal(coalescer.isBuffering(), false);
});

test('flushes unclosed sync frames on timeout fallback and enforces maxBufferBytes cap', () => {
  const emitted: string[] = [];
  const fake = createFakeScheduler();
  const coalescer = createDec2026SyncCoalescer({
    onEmit: (data) => emitted.push(data),
    syncTimeoutMs: 40,
    maxBufferBytes: 32,
    scheduler: fake.scheduler,
  });

  // Unclosed sync frame flushes when timeout fires
  coalescer.push(`${DEC_SYNC_START}stuck-frame`);
  assert.deepEqual(emitted, []);
  assert.equal(fake.pendingCount(), 1);
  fake.runAll();
  assert.deepEqual(emitted, [`${DEC_SYNC_START}stuck-frame`]);
  assert.equal(coalescer.isBuffering(), false);

  // Oversized unclosed sync frame flushes immediately upon exceeding maxBufferBytes
  coalescer.push(`${DEC_SYNC_START}${'x'.repeat(40)}`);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1], `${DEC_SYNC_START}${'x'.repeat(40)}`);
  assert.equal(coalescer.isBuffering(), false);

  // Lone ESC key outside sync mode flushes via short partial-marker timeout
  coalescer.push('\x1b');
  assert.equal(emitted.length, 2);
  assert.equal(fake.pendingCount(), 1);
  fake.runAll();
  assert.equal(emitted.length, 3);
  assert.equal(emitted[2], '\x1b');
});

test('intercepts DECRQM 2026 queries across chunk boundaries, replies with DECRPM, and strips query from output', () => {
  const emitted: string[] = [];
  const replies: string[] = [];
  const fake = createFakeScheduler();
  const coalescer = createDec2026SyncCoalescer({
    onEmit: (data) => emitted.push(data),
    onModeQuery: (reply) => replies.push(reply),
    scheduler: fake.scheduler,
  });

  // Single-chunk query surrounded by text
  coalescer.push(`before${DEC_SYNC_QUERY}after`);
  assert.deepEqual(replies, [DEC_SYNC_REPORT_RESET]);
  assert.deepEqual(emitted, ['beforeafter']);

  // Query split across chunk boundary at `\x1b[?2026` + `$p`
  coalescer.push('one\x1b[?2026');
  assert.deepEqual(emitted, ['beforeafter', 'one']);
  assert.equal(replies.length, 1);
  coalescer.push('$ptwo');
  assert.deepEqual(replies, [DEC_SYNC_REPORT_RESET, DEC_SYNC_REPORT_RESET]);
  assert.deepEqual(emitted, ['beforeafter', 'one', 'two']);

  // Query split at `\x1b[?2026$` + `p` with no surrounding text emits nothing downstream
  coalescer.push('\x1b[?2026$');
  assert.equal(replies.length, 2);
  coalescer.push('p');
  assert.deepEqual(replies, [DEC_SYNC_REPORT_RESET, DEC_SYNC_REPORT_RESET, DEC_SYNC_REPORT_RESET]);
  assert.deepEqual(emitted, ['beforeafter', 'one', 'two']);

  // Query inside an active sync block replies with SET (`;1$y`) and is stripped from the frame
  coalescer.push(`${DEC_SYNC_START}frame-a${DEC_SYNC_QUERY}frame-b${DEC_SYNC_END}`);
  assert.deepEqual(replies.at(-1), DEC_SYNC_REPORT_SET);
  assert.equal(emitted.at(-1), `${DEC_SYNC_START}frame-aframe-b${DEC_SYNC_END}`);
});

test('stripSyncMarkers omits 2026h/2026l markers after coalescing and flags meta.isSyncFrame', () => {
  const emitted: Array<{ data: string; isSyncFrame?: boolean }> = [];
  const fake = createFakeScheduler();
  const coalescer = createDec2026SyncCoalescer({
    stripSyncMarkers: true,
    onEmit: (data, meta) => emitted.push({ data, isSyncFrame: meta?.isSyncFrame }),
    scheduler: fake.scheduler,
  });

  coalescer.push('plain');
  coalescer.push(`${DEC_SYNC_START}\x1b[2K\rline 1`);
  assert.equal(emitted.length, 1);
  coalescer.push(`\r\nline 2${DEC_SYNC_END}`);

  assert.deepEqual(emitted, [
    { data: 'plain', isSyncFrame: false },
    { data: '\x1b[2K\rline 1\r\nline 2', isSyncFrame: true },
  ]);
});
