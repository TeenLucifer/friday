import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { test } from 'node:test';

import { WebSocket } from 'ws';

import {
  handleShellConnection,
  listAllManagedPtySnapshots,
} from '@/modules/websocket/services/shell-websocket.service.js';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: string[];
    send: (data: string) => void;
    parsed: () => Array<Record<string, unknown>>;
    close: () => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.frames = [];
  socket.send = (data: string) => {
    socket.frames.push(data);
  };
  socket.parsed = () => socket.frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  socket.close = () => {
    socket.readyState = WebSocket.CLOSED;
  };
  return socket;
}

function createFakePty(cols = 120, rows = 36) {
  let dataListener: ((data: string) => void) | null = null;
  let exitListener: ((event: { exitCode: number; signal?: number }) => void) | null = null;

  return {
    pid: Math.floor(50_000 + Math.random() * 10_000),
    cols,
    rows,
    inputs: [] as string[],
    sizes: [] as Array<[number, number]>,
    killed: false,
    onData(listener: (data: string) => void) {
      dataListener = listener;
      return { dispose: () => undefined };
    },
    onExit(listener: (event: { exitCode: number; signal?: number }) => void) {
      exitListener = listener;
      return { dispose: () => undefined };
    },
    emitData(data: string) {
      dataListener?.(data);
    },
    emitExit() {
      exitListener?.({ exitCode: 0 });
    },
    write(data: string) {
      this.inputs.push(data);
    },
    resize(nextCols: number, nextRows: number) {
      this.cols = nextCols;
      this.rows = nextRows;
      this.sizes.push([nextCols, nextRows]);
    },
    kill() {
      this.killed = true;
    },
  };
}

test('multi-client shared PTY broadcasts viewport_state, ignores non-owner passive resize, transfers on claim_viewport, and promotes on disconnect', () => {
  const proc = createFakePty(120, 36);
  let spawnCount = 0;
  const deps = {
    resolveProviderSessionId: () => null,
    spawnPty: (_shell: string, _args: string | string[], opts?: { cols?: number; rows?: number }) => {
      spawnCount += 1;
      if (opts?.cols) proc.cols = opts.cols;
      if (opts?.rows) proc.rows = opts.rows;
      return proc as never;
    },
  };

  const terminalId = `shared-viewport-${Date.now()}`;
  const wsA = createFakeSocket();
  const wsB = createFakeSocket();

  try {
    // 1. Client A attaches with sharedViewport=true at 120x36 and becomes owner.
    handleShellConnection(wsA as never, deps);
    wsA.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: os.tmpdir(),
        provider: 'plain-shell',
        isPlainShell: true,
        terminalId,
        clientId: 'win-A',
        sharedViewport: true,
        cols: 120,
        rows: 36,
      }),
    );

    assert.equal(spawnCount, 1);
    const initialViewportA = wsA.parsed().find((f) => f.type === 'viewport_state');
    assert.deepEqual(initialViewportA, {
      type: 'viewport_state',
      ownerClientId: 'win-A',
      isOwner: true,
      cols: 120,
      rows: 36,
      clientCount: 1,
    });

    wsA.frames.length = 0;

    // 2. Client B attaches concurrently with smaller viewport 80x24:
    //    Client A is NOT superseded, PTY is NOT resized, and Client B gets viewport_state BEFORE replay.
    handleShellConnection(wsB as never, deps);
    wsB.emit(
      'message',
      JSON.stringify({
        type: 'init',
        projectPath: os.tmpdir(),
        provider: 'plain-shell',
        isPlainShell: true,
        terminalId,
        clientId: 'win-B',
        sharedViewport: true,
        cols: 80,
        rows: 24,
      }),
    );

    assert.equal(spawnCount, 1, 'shared attach must reuse existing PTY');
    assert.equal(
      wsA.parsed().some((f) => f.type === 'superseded'),
      false,
      'shared multi-client attach must NOT supersede existing shared viewer',
    );
    assert.deepEqual(proc.sizes, [], 'attaching smaller client B must NOT steal PTY resize');

    const framesB = wsB.parsed();
    const vpIndexB = framesB.findIndex((f) => f.type === 'viewport_state');
    const replayIndexB = framesB.findIndex((f) => f.type === 'replay');
    assert.ok(vpIndexB >= 0 && replayIndexB > vpIndexB, 'viewport_state must arrive before replay');
    assert.deepEqual(framesB[vpIndexB], {
      type: 'viewport_state',
      ownerClientId: 'win-A',
      isOwner: false,
      cols: 120,
      rows: 36,
      clientCount: 2,
    });

    assert.deepEqual(wsA.parsed().find((f) => f.type === 'viewport_state'), {
      type: 'viewport_state',
      ownerClientId: 'win-A',
      isOwner: true,
      cols: 120,
      rows: 36,
      clientCount: 2,
    });

    const snap = listAllManagedPtySnapshots().find((entry) => entry.ptyKey?.includes(terminalId));
    assert.equal(snap?.attachedClients, 2);

    // 3. Output fans out to both clients, and both clients can type input.
    wsA.frames.length = 0;
    wsB.frames.length = 0;
    proc.emitData('hello shared world');
    assert.ok(wsA.parsed().some((f) => f.type === 'output' && f.data === 'hello shared world'));
    assert.ok(wsB.parsed().some((f) => f.type === 'output' && f.data === 'hello shared world'));

    wsB.emit('message', JSON.stringify({ type: 'input', data: 'ls\r' }));
    assert.deepEqual(proc.inputs, ['ls\r']);

    // 4. Passive resize from non-owner Client B is ignored and returns current owner viewport_state.
    wsB.frames.length = 0;
    wsB.emit('message', JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
    assert.deepEqual(proc.sizes, [], 'passive non-owner resize must NOT resize PTY');
    assert.deepEqual(wsB.parsed()[0], {
      type: 'viewport_state',
      ownerClientId: 'win-A',
      isOwner: false,
      cols: 120,
      rows: 36,
      clientCount: 2,
    });

    // 5. Explicit `claim_viewport` from Client B takes ownership, resizes PTY, and broadcasts to both.
    wsA.frames.length = 0;
    wsB.frames.length = 0;
    wsB.emit('message', JSON.stringify({ type: 'claim_viewport', cols: 80, rows: 24 }));
    assert.deepEqual(proc.sizes, [[80, 24]]);
    assert.deepEqual(wsB.parsed().find((f) => f.type === 'viewport_state'), {
      type: 'viewport_state',
      ownerClientId: 'win-B',
      isOwner: true,
      cols: 80,
      rows: 24,
      clientCount: 2,
    });
    assert.deepEqual(wsA.parsed().find((f) => f.type === 'viewport_state'), {
      type: 'viewport_state',
      ownerClientId: 'win-B',
      isOwner: false,
      cols: 80,
      rows: 24,
      clientCount: 2,
    });

    // 6. Owner Client B disconnects -> Client A is automatically promoted to owner and PTY stays live.
    wsA.frames.length = 0;
    wsB.readyState = WebSocket.CLOSED;
    wsB.emit('close');

    assert.equal(proc.killed, false);
    assert.deepEqual(wsA.parsed().find((f) => f.type === 'viewport_state'), {
      type: 'viewport_state',
      ownerClientId: 'win-A',
      isOwner: true,
      cols: 80,
      rows: 24,
      clientCount: 1,
    });

    // Promoted Client A can now resize PTY passively again.
    wsA.emit('message', JSON.stringify({ type: 'resize', cols: 132, rows: 42 }));
    assert.deepEqual(proc.sizes, [
      [80, 24],
      [132, 42],
    ]);
  } finally {
    proc.emitExit();
  }
});

test('shell websocket replies immediately to application-level ping with matching pong timestamp', () => {
  const socket = createFakeSocket();
  handleShellConnection(socket as never, {
    resolveProviderSessionId: () => null,
    spawnPty: () => createFakePty() as never,
  });

  socket.emit('message', JSON.stringify({ type: 'ping', ts: 1700000123456 }));
  assert.deepEqual(socket.parsed(), [{ type: 'pong', ts: 1700000123456 }]);
});
