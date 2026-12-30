import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { WebSocket, type RawData } from 'ws';

import {
  createWsBackpressureRelay,
  handleNodeWsProxyConnection,
} from '@/modules/nodes/nodes.proxy.js';

class FakeRelaySocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  paused = false;
  pauseCalls = 0;
  resumeCalls = 0;
  sent: Array<{ data: RawData; isBinary: boolean }> = [];
  closedWith: { code?: number; reason?: string } | null = null;
  terminated = false;
  autoInvokeSendCallback = true;

  pause() {
    this.paused = true;
    this.pauseCalls += 1;
  }

  resume() {
    this.paused = false;
    this.resumeCalls += 1;
  }

  send(data: RawData, options?: { binary?: boolean } | ((err?: Error) => void), cb?: (err?: Error) => void) {
    const isBinary = typeof options === 'object' && options !== null ? Boolean(options.binary) : false;
    const callback = typeof options === 'function' ? options : cb;
    this.sent.push({ data, isBinary });
    if (this.autoInvokeSendCallback) {
      callback?.();
    }
  }

  close(code?: number, reason?: string) {
    this.readyState = WebSocket.CLOSED;
    this.closedWith = { code, reason };
  }

  terminate() {
    this.readyState = WebSocket.CLOSED;
    this.terminated = true;
  }
}

test('createWsBackpressureRelay enforces high/low watermark hysteresis and resumes cleanly on drain', (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const source = new FakeRelaySocket();
  const target = new FakeRelaySocket();
  target.autoInvokeSendCallback = false;

  let drainCount = 0;
  const relay = createWsBackpressureRelay(source as never, target as never, {
    highWaterMarkBytes: 1024,
    lowWaterMarkBytes: 256,
    drainPollIntervalMs: 25,
    onDrain: () => {
      drainCount += 1;
    },
  });

  try {
    // Below high water mark -> forwards without pausing.
    target.bufferedAmount = 512;
    assert.equal(relay.forward(Buffer.from('chunk-1'), false), true);
    assert.equal(source.paused, false);
    assert.equal(relay.isPaused(), false);

    // Crossing high water mark -> pauses source immediately.
    target.bufferedAmount = 1024;
    assert.equal(relay.forward(Buffer.from('chunk-2'), false), true);
    assert.equal(source.paused, true);
    assert.equal(source.pauseCalls, 1);
    assert.equal(relay.isPaused(), true);

    // Partial drain above low water mark (500 > 256) -> hysteresis keeps source paused!
    target.bufferedAmount = 500;
    context.mock.timers.tick(50);
    assert.equal(source.paused, true);
    assert.equal(source.resumeCalls, 0);
    assert.equal(drainCount, 0);

    // Draining to <= low water mark (256) -> automatically resumes source and invokes onDrain.
    target.bufferedAmount = 256;
    context.mock.timers.tick(25);
    assert.equal(source.paused, false);
    assert.equal(source.resumeCalls, 1);
    assert.equal(relay.isPaused(), false);
    assert.equal(drainCount, 1);
  } finally {
    relay.dispose();
  }
});

test('handleNodeWsProxyConnection applies bidirectional backpressure and flushes pre-open frames safely', (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const clientWs = new FakeRelaySocket();
  clientWs.autoInvokeSendCallback = false;

  let upstreamWs: FakeRelaySocket | null = null;
  const service = {
    getStoredNodeById: (id: string) =>
      id === 'win-node'
        ? { id: 'win-node', name: 'Win', url: 'https://10.0.0.2:3443', token: 'tok', insecureTls: true }
        : null,
    markNodeStatus: () => undefined,
  };

  handleNodeWsProxyConnection(
    clientWs as never,
    'win-node',
    '/shell',
    '',
    service as never,
    {
      highWaterMarkBytes: 200,
      lowWaterMarkBytes: 50,
      drainPollIntervalMs: 20,
      createUpstreamSocket: () => {
        upstreamWs = new FakeRelaySocket();
        upstreamWs.readyState = WebSocket.CONNECTING;
        upstreamWs.autoInvokeSendCallback = false;
        return upstreamWs as never;
      },
    },
  );

  assert.ok(upstreamWs, 'upstream socket should be created');
  const upstream = upstreamWs as FakeRelaySocket;

  // Queue early client frames while upstream is still CONNECTING.
  clientWs.emit('message', Buffer.from('early-1'), false);
  clientWs.emit('message', Buffer.from('early-2'), false);
  assert.equal(upstream.sent.length, 0);

  // Upstream opens with high bufferedAmount after first frame -> pauses clientWs until drained!
  upstream.readyState = WebSocket.OPEN;
  const originalSend = upstream.send.bind(upstream);
  let sendCount = 0;
  upstream.send = (data, options, cb) => {
    sendCount += 1;
    // Spike buffer only on the 1st frame to verify pause -> drain -> resume -> flush 2nd frame.
    upstream.bufferedAmount += sendCount === 1 ? 250 : 20;
    originalSend(data, options, cb);
  };
  upstream.emit('open');

  assert.equal(upstream.sent.length, 1, 'must stop flushing pending frames once high water mark is hit');
  assert.equal(clientWs.paused, true, 'clientWs must be paused under upstream backpressure');

  // Drain upstream buffer -> resumes clientWs and flushes second pending frame cleanly!
  upstream.bufferedAmount = 0;
  context.mock.timers.tick(20);
  assert.equal(clientWs.paused, false);
  assert.equal(upstream.sent.length, 2);

  // Upstream output burst filling slow browser clientWs -> pauses upstreamWs until clientWs drains!
  clientWs.bufferedAmount = 300;
  upstream.emit('message', Buffer.from('fast-pty-output'), false);
  assert.equal(clientWs.sent.length, 1);
  assert.equal(upstream.paused, true, 'upstreamWs must be paused when browser clientWs bufferedAmount >= highWaterMark');

  clientWs.bufferedAmount = 40;
  context.mock.timers.tick(20);
  assert.equal(upstream.paused, false, 'upstreamWs must resume once browser clientWs drains <= lowWaterMark');

  // Closing client cleans up cleanly without throwing or leaking timers.
  clientWs.emit('close', 1000, Buffer.from('done'));
  assert.equal(upstream.closedWith?.code, 1000);
});

test('handleNodeWsProxyConnection keeps client paused while upstream is CONNECTING and resumes once open flushes', (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const clientWs = new FakeRelaySocket();
  let upstreamWs: FakeRelaySocket | null = null;
  const service = {
    getStoredNodeById: (id: string) =>
      id === 'win-node'
        ? { id: 'win-node', name: 'Win', url: 'https://10.0.0.2:3443', token: 'tok', insecureTls: true }
        : null,
    markNodeStatus: () => undefined,
  };

  handleNodeWsProxyConnection(
    clientWs as never,
    'win-node',
    '/shell',
    '',
    service as never,
    {
      highWaterMarkBytes: 200,
      lowWaterMarkBytes: 50,
      drainPollIntervalMs: 20,
      maxPendingFrames: 3,
      createUpstreamSocket: () => {
        upstreamWs = new FakeRelaySocket();
        upstreamWs.readyState = WebSocket.CONNECTING;
        return upstreamWs as never;
      },
    },
  );

  assert.ok(upstreamWs);
  const upstream = upstreamWs as FakeRelaySocket;

  // Fill pre-open queue to maxPendingFrames (3) while upstream is still CONNECTING.
  clientWs.emit('message', Buffer.from('frame-1'), false);
  clientWs.emit('message', Buffer.from('frame-2'), false);
  clientWs.emit('message', Buffer.from('frame-3'), false);
  assert.equal(clientWs.paused, true, 'clientWs must pause once pre-open queue reaches cap');

  // Multiple 20ms drain ticks during CONNECTING must NOT prematurely resume clientWs!
  context.mock.timers.tick(100);
  assert.equal(clientWs.paused, true, 'clientWs must stay paused throughout upstream CONNECTING');
  assert.equal(clientWs.resumeCalls, 0);
  assert.equal(upstream.sent.length, 0);

  // Once upstream opens, buffered frames flush in exact order and clientWs resumes immediately!
  upstream.readyState = WebSocket.OPEN;
  upstream.emit('open');
  assert.deepEqual(
    upstream.sent.map((f) => Buffer.from(f.data as Buffer).toString('utf8')),
    ['frame-1', 'frame-2', 'frame-3'],
  );
  assert.equal(clientWs.paused, false, 'clientWs must resume immediately after open flushes pre-open queue');
  assert.equal(clientWs.resumeCalls, 1);

  clientWs.emit('close', 1000, Buffer.from('done'));
});
