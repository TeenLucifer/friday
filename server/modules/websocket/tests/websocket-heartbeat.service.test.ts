import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import test from 'node:test';

import { WebSocket } from 'ws';

import { shutdownManagedPtys } from '@/modules/websocket/index.js';
import {
  attachWebSocketHeartbeat,
  createWebSocketServer,
} from '@/modules/websocket/services/websocket-server.service.js';

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    pingCount: number;
    terminateCount: number;
    ping: () => void;
    terminate: () => void;
  };
  socket.readyState = WebSocket.OPEN;
  socket.pingCount = 0;
  socket.terminateCount = 0;
  socket.ping = () => {
    socket.pingCount += 1;
  };
  socket.terminate = () => {
    socket.terminateCount += 1;
  };
  return socket;
}

function createScheduler() {
  let callback: (() => void) | null = null;
  let wasCleared = false;

  return {
    setInterval(nextCallback: () => void) {
      callback = nextCallback;
      return 1 as unknown as NodeJS.Timeout;
    },
    clearInterval() {
      wasCleared = true;
    },
    tick() {
      callback?.();
    },
    cleared() {
      return wasCleared;
    },
  };
}

test('heartbeat terminates an open socket that does not answer its ping', () => {
  const socket = createFakeSocket();
  const scheduler = createScheduler();
  attachWebSocketHeartbeat(socket as never, 30_000, scheduler);

  scheduler.tick();
  assert.equal(socket.pingCount, 1);
  assert.equal(socket.terminateCount, 0);

  scheduler.tick();
  assert.equal(socket.terminateCount, 1);
  assert.equal(scheduler.cleared(), true);
});

test('heartbeat keeps responsive sockets open and stops after close', () => {
  const socket = createFakeSocket();
  const scheduler = createScheduler();
  attachWebSocketHeartbeat(socket as never, 30_000, scheduler);

  scheduler.tick();
  socket.emit('pong');
  scheduler.tick();

  assert.equal(socket.pingCount, 2);
  assert.equal(socket.terminateCount, 0);

  socket.emit('close');
  assert.equal(scheduler.cleared(), true);
});

test('createWebSocketServer closes /ws/nodes/:nodeId/shell cleanly with 1008 on malformed percent-encoding instead of throwing', async () => {
  const server = http.createServer();
  let proxyInvoked = false;
  const wss = createWebSocketServer(server, {
    verifyClient: {
      isPlatform: true,
      authenticateWebSocket: () => ({ id: 1, username: 'local-user' }),
    },
    shell: {} as never,
    nodeShellProxy: () => {
      proxyInvoked = true;
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    const closeInfo = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws/nodes/%E0%A4%A/shell`);
      const timer = setTimeout(() => reject(new Error('Timed out waiting for close')), 5000);
      ws.once('close', (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString('utf8') });
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    assert.equal(proxyInvoked, false);
    assert.equal(closeInfo.code, 1008);
    assert.equal(closeInfo.reason, 'Invalid nodeId');
    assert.equal(shutdownManagedPtys() >= 0, true);
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('createWebSocketServer skips generic 30s heartbeat on /ws/group-sync while keeping it on /ws/group', async () => {
  const server = http.createServer();
  let syncPongListeners = -1;
  let groupPongListeners = -1;

  const wss = createWebSocketServer(server, {
    verifyClient: {
      isPlatform: true,
      authenticateWebSocket: () => ({ id: 1, username: 'local-user' }),
    },
    shell: {} as never,
    groupChatSync: (ws) => {
      syncPongListeners = ws.listenerCount('pong');
      ws.close(1000, 'checked');
    },
    groupChat: (ws) => {
      groupPongListeners = ws.listenerCount('pong');
      ws.close(1000, 'checked');
    },
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const connectAndAwaitClose = (pathname: string) =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${addr.port}${pathname}`);
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${pathname}`)), 5000);
      ws.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

  try {
    await connectAndAwaitClose('/ws/group-sync');
    await connectAndAwaitClose('/ws/group');

    assert.equal(
      syncPongListeners,
      0,
      '/ws/group-sync must NOT receive generic 30s gateway heartbeat (avoids dual heartbeat stacking)',
    );
    assert.equal(
      groupPongListeners,
      1,
      'other WS routes like /ws/group must still receive the generic 30s gateway heartbeat',
    );
  } finally {
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
