import assert from 'node:assert/strict';

import { test } from 'vitest';

import { buildNodeShellWebSocketUrl, isRemoteNodeId, LOCAL_NODE_ID, normalizeNodeId, withNodeApiPrefix } from '@/shared/nodeRouting';

test('normalizeNodeId and isRemoteNodeId treat empty and local values as local', () => {
  assert.equal(normalizeNodeId(undefined), LOCAL_NODE_ID);
  assert.equal(normalizeNodeId(null), LOCAL_NODE_ID);
  assert.equal(normalizeNodeId(''), LOCAL_NODE_ID);
  assert.equal(normalizeNodeId('local'), LOCAL_NODE_ID);
  assert.equal(normalizeNodeId('node-win1'), 'node-win1');
  assert.equal(isRemoteNodeId('local'), false);
  assert.equal(isRemoteNodeId(undefined), false);
  assert.equal(isRemoteNodeId('node-win1'), true);
});

test('withNodeApiPrefix and buildNodeShellWebSocketUrl route local and remote node requests accurately', () => {
  assert.equal(withNodeApiPrefix('/api/tasks', 'local'), '/api/tasks');
  assert.equal(withNodeApiPrefix('/api/tasks', undefined), '/api/tasks');
  assert.equal(withNodeApiPrefix('/api/tasks', 'node-win1'), '/api/nodes/node-win1/proxy/api/tasks');
  assert.equal(
    withNodeApiPrefix('/api/git/status?project=p1', 'node-win1'),
    '/api/nodes/node-win1/proxy/api/git/status?project=p1',
  );

  assert.equal(
    buildNodeShellWebSocketUrl('local', {
      location: { protocol: 'https:', host: '10.10.24.218:3443' },
      token: 'jwt-123',
      isPlatform: false,
    }),
    'wss://10.10.24.218:3443/shell?token=jwt-123',
  );
  assert.equal(
    buildNodeShellWebSocketUrl('node-win1', {
      location: { protocol: 'https:', host: '10.10.24.218:3443' },
      token: 'jwt-123',
      isPlatform: false,
    }),
    'wss://10.10.24.218:3443/ws/nodes/node-win1/shell?token=jwt-123',
  );
  assert.equal(
    buildNodeShellWebSocketUrl('node-win1', {
      location: { protocol: 'http:', host: '127.0.0.1:3001' },
      token: null,
      isPlatform: true,
    }),
    'ws://127.0.0.1:3001/ws/nodes/node-win1/shell',
  );
});
