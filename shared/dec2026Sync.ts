export const DEC_SYNC_START = '\x1b[?2026h';
export const DEC_SYNC_END = '\x1b[?2026l';
export const DEC_SYNC_QUERY = '\x1b[?2026$p';
export const DEC_SYNC_REPORT_SET = '\x1b[?2026;1$y';
export const DEC_SYNC_REPORT_RESET = '\x1b[?2026;2$y';

// Proper prefixes of `\x1b[?2026h`, `\x1b[?2026l`, and `\x1b[?2026$p` are all prefixes of `\x1b[?2026$`.
const DEC_SYNC_QUERY_PREFIX = '\x1b[?2026$';
const DEFAULT_SYNC_TIMEOUT_MS = 40;
const DEFAULT_PARTIAL_MARKER_TIMEOUT_MS = 8;
const DEFAULT_MAX_BUFFER_BYTES = 256 * 1024;

export type Dec2026TimerScheduler = {
  setTimeout: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
};

export type Dec2026SyncEmitMeta = {
  isSyncFrame: boolean;
};

export type Dec2026SyncCoalescerOptions = {
  onEmit: (data: string, meta?: Dec2026SyncEmitMeta) => void;
  /** Invoked synchronously whenever DECRQM `\x1b[?2026$p` is detected (including across chunk boundaries). */
  onModeQuery?: (reply: string) => void;
  /** Strips `\x1b[?2026h` / `\x1b[?2026l` delimiters after coalescing so xterm never parses unknown private modes. */
  stripSyncMarkers?: boolean;
  syncTimeoutMs?: number;
  partialMarkerTimeoutMs?: number;
  maxBufferBytes?: number;
  scheduler?: Dec2026TimerScheduler;
};

export type Dec2026SyncCoalescer = {
  push: (chunk: string) => void;
  flush: () => void;
  reset: () => void;
  isBuffering: () => boolean;
};

function createDefaultScheduler(): Dec2026TimerScheduler {
  return {
    setTimeout: (cb, ms) => {
      const timer = globalThis.setTimeout(cb, ms);
      if (
        timer &&
        typeof timer === 'object' &&
        'unref' in timer &&
        typeof (timer as { unref?: () => void }).unref === 'function'
      ) {
        (timer as { unref: () => void }).unref();
      }
      return timer;
    },
    clearTimeout: (timer) => globalThis.clearTimeout(timer),
  };
}

/**
 * Returns the length (1..8) of the longest trailing suffix of `text` that is a proper prefix
 * of `\x1b[?2026h`, `\x1b[?2026l`, or `\x1b[?2026$p` (i.e. a prefix of `\x1b[?2026$`), or 0 if none matches.
 */
export function getTrailingDec2026PrefixLength(text: string): number {
  const maxLen = Math.min(DEC_SYNC_QUERY_PREFIX.length, text.length);
  for (let len = maxLen; len >= 1; len -= 1) {
    if (text.endsWith(DEC_SYNC_QUERY_PREFIX.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Pure state machine shared by server and client that coalesces DEC Mode 2026 Synchronized
 * Output frames (`\x1b[?2026h` ... `\x1b[?2026l`) into atomic emissions and intercepts DECRQM
 * Mode 2026 capability queries (`\x1b[?2026$p`) so terminal renderers (such as xterm.js 5.x
 * without native Mode 2026) never reply `\x1b[?2026;0$y` or paint half-cleared intermediate
 * frames, while passing normal non-2026 output through with 0ms latency.
 */
export function createDec2026SyncCoalescer(options: Dec2026SyncCoalescerOptions): Dec2026SyncCoalescer {
  const {
    onEmit,
    onModeQuery,
    stripSyncMarkers = false,
    syncTimeoutMs = DEFAULT_SYNC_TIMEOUT_MS,
    partialMarkerTimeoutMs = DEFAULT_PARTIAL_MARKER_TIMEOUT_MS,
    maxBufferBytes = DEFAULT_MAX_BUFFER_BYTES,
    scheduler = createDefaultScheduler(),
  } = options;

  let syncDepth = 0;
  let syncBuffer = '';
  let tailCarry = '';
  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let partialTimer: ReturnType<typeof setTimeout> | null = null;

  const clearSyncTimer = () => {
    if (syncTimer !== null) {
      scheduler.clearTimeout(syncTimer);
      syncTimer = null;
    }
  };

  const clearPartialTimer = () => {
    if (partialTimer !== null) {
      scheduler.clearTimeout(partialTimer);
      partialTimer = null;
    }
  };

  const armSyncTimer = () => {
    if (syncTimer !== null) return;
    syncTimer = scheduler.setTimeout(() => {
      syncTimer = null;
      flush();
    }, syncTimeoutMs);
  };

  const armPartialTimer = () => {
    clearPartialTimer();
    const delay = Math.min(partialMarkerTimeoutMs, syncTimeoutMs);
    partialTimer = scheduler.setTimeout(() => {
      partialTimer = null;
      if (syncDepth === 0 && tailCarry) {
        const payload = tailCarry;
        tailCarry = '';
        onEmit(payload, { isSyncFrame: false });
      }
    }, delay);
  };

  function flush(): void {
    clearSyncTimer();
    clearPartialTimer();
    const wasSyncFrame = syncDepth > 0;
    const payload = syncBuffer + tailCarry;
    syncBuffer = '';
    tailCarry = '';
    syncDepth = 0;
    if (payload) {
      onEmit(payload, { isSyncFrame: wasSyncFrame });
    }
  }

  function reset(): void {
    clearSyncTimer();
    clearPartialTimer();
    syncBuffer = '';
    tailCarry = '';
    syncDepth = 0;
  }

  function push(chunk: string): void {
    if (!chunk) return;

    const input = tailCarry ? `${tailCarry}${chunk}` : chunk;
    tailCarry = '';

    const tailLen = getTrailingDec2026PrefixLength(input);
    const body = tailLen > 0 ? input.slice(0, input.length - tailLen) : input;
    if (tailLen > 0) {
      tailCarry = input.slice(input.length - tailLen);
    }

    let readyToEmit = '';
    let emittedSyncFrame = false;
    let cursor = 0;

    while (cursor < body.length) {
      const nextStart = body.indexOf(DEC_SYNC_START, cursor);
      const nextEnd = body.indexOf(DEC_SYNC_END, cursor);
      const nextQuery = body.indexOf(DEC_SYNC_QUERY, cursor);

      if (nextStart === -1 && nextEnd === -1 && nextQuery === -1) {
        const rest = body.slice(cursor);
        if (syncDepth > 0) {
          syncBuffer += rest;
        } else {
          readyToEmit += rest;
        }
        break;
      }

      let nextKind: 'start' | 'end' | 'query' = 'start';
      let nextIdx = Number.POSITIVE_INFINITY;
      if (nextStart !== -1 && nextStart < nextIdx) {
        nextIdx = nextStart;
        nextKind = 'start';
      }
      if (nextEnd !== -1 && nextEnd < nextIdx) {
        nextIdx = nextEnd;
        nextKind = 'end';
      }
      if (nextQuery !== -1 && nextQuery < nextIdx) {
        nextIdx = nextQuery;
        nextKind = 'query';
      }

      const before = body.slice(cursor, nextIdx);
      if (nextKind === 'query') {
        if (syncDepth > 0) {
          syncBuffer += before;
        } else {
          readyToEmit += before;
        }
        onModeQuery?.(syncDepth > 0 ? DEC_SYNC_REPORT_SET : DEC_SYNC_REPORT_RESET);
        cursor = nextIdx + DEC_SYNC_QUERY.length;
      } else if (nextKind === 'start') {
        if (syncDepth > 0) {
          syncBuffer += before;
        } else {
          readyToEmit += before;
        }
        syncDepth += 1;
        if (!stripSyncMarkers) {
          syncBuffer += DEC_SYNC_START;
        }
        cursor = nextIdx + DEC_SYNC_START.length;
      } else {
        if (syncDepth > 0) {
          syncBuffer += stripSyncMarkers ? before : `${before}${DEC_SYNC_END}`;
          syncDepth -= 1;
          if (syncDepth === 0) {
            readyToEmit += syncBuffer;
            syncBuffer = '';
            emittedSyncFrame = true;
          }
        } else {
          readyToEmit += stripSyncMarkers ? before : `${before}${DEC_SYNC_END}`;
        }
        cursor = nextIdx + DEC_SYNC_END.length;
      }
    }

    if (syncDepth > 0 && syncBuffer.length >= maxBufferBytes) {
      readyToEmit += syncBuffer;
      syncBuffer = '';
      syncDepth = 0;
      emittedSyncFrame = true;
    }

    if (syncDepth > 0) {
      clearPartialTimer();
      armSyncTimer();
    } else {
      clearSyncTimer();
      if (tailCarry) {
        armPartialTimer();
      } else {
        clearPartialTimer();
      }
    }

    if (readyToEmit) {
      onEmit(readyToEmit, { isSyncFrame: emittedSyncFrame });
    }
  }

  return {
    push,
    flush,
    reset,
    isBuffering: () => syncDepth > 0 || tailCarry.length > 0,
  };
}
