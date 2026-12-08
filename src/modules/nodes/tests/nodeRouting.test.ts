import assert from 'node:assert/strict';

import { test } from 'vitest';

import {
  buildNodeShellWebSocketUrl,
  formatPlatformBadge,
  formatPlatformDisplayName,
  fromTargetNodePerspective,
  HUB_NODE_ID,
  isRemoteNodeId,
  LOCAL_NODE_ID,
  normalizeNodeId,
  toTargetNodePerspective,
  withNodeApiPrefix,
} from '@/shared/nodeRouting';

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
      location: { protocol: 'https:', host: '192.0.2.10:3443' },
      token: 'jwt-123',
      isPlatform: false,
    }),
    'wss://192.0.2.10:3443/shell?token=jwt-123',
  );
  assert.equal(
    buildNodeShellWebSocketUrl('node-win1', {
      location: { protocol: 'https:', host: '192.0.2.10:3443' },
      token: 'jwt-123',
      isPlatform: false,
    }),
    'wss://192.0.2.10:3443/ws/nodes/node-win1/shell?token=jwt-123',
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

test('toTargetNodePerspective and fromTargetNodePerspective translate node perspectives symmetrically', () => {
  // Sending from Hub to remote node-win1
  assert.equal(toTargetNodePerspective('node-win1', 'node-win1'), LOCAL_NODE_ID);
  assert.equal(toTargetNodePerspective(LOCAL_NODE_ID, 'node-win1'), HUB_NODE_ID);
  assert.equal(toTargetNodePerspective('', 'node-win1'), HUB_NODE_ID);
  assert.equal(toTargetNodePerspective('node-linux2', 'node-win1'), 'node-linux2');

  // Sending from Hub to Hub (local)
  assert.equal(toTargetNodePerspective('node-win1', LOCAL_NODE_ID), 'node-win1');
  assert.equal(toTargetNodePerspective(LOCAL_NODE_ID, LOCAL_NODE_ID), LOCAL_NODE_ID);
  assert.equal(toTargetNodePerspective(HUB_NODE_ID, LOCAL_NODE_ID), LOCAL_NODE_ID);

  // Receiving on Hub from remote node-win1
  assert.equal(fromTargetNodePerspective(LOCAL_NODE_ID, 'node-win1'), 'node-win1');
  assert.equal(fromTargetNodePerspective('', 'node-win1'), 'node-win1');
  assert.equal(fromTargetNodePerspective(undefined, 'node-win1'), 'node-win1');
  assert.equal(fromTargetNodePerspective(HUB_NODE_ID, 'node-win1'), LOCAL_NODE_ID);
  assert.equal(fromTargetNodePerspective('HUB', 'node-win1'), LOCAL_NODE_ID);
  assert.equal(fromTargetNodePerspective('node-linux2', 'node-win1'), 'node-linux2');

  // Receiving on Hub from local
  assert.equal(fromTargetNodePerspective(LOCAL_NODE_ID, LOCAL_NODE_ID), LOCAL_NODE_ID);
  assert.equal(fromTargetNodePerspective(HUB_NODE_ID, LOCAL_NODE_ID), LOCAL_NODE_ID);
  assert.equal(fromTargetNodePerspective('node-win1', LOCAL_NODE_ID), 'node-win1');

  // Round-trip bijections
  for (const entity of [LOCAL_NODE_ID, 'node-win1', 'node-linux2']) {
    for (const target of [LOCAL_NODE_ID, 'node-win1']) {
      assert.equal(
        fromTargetNodePerspective(toTargetNodePerspective(entity, target), target),
        entity,
      );
    }
  }
});

test('formatPlatformBadge and formatPlatformDisplayName prioritize real OS platform with graceful neutral fallback', () => {
  assert.equal(formatPlatformBadge('darwin', true), 'MAC');
  assert.equal(formatPlatformBadge('win32', false), 'WIN');
  assert.equal(formatPlatformBadge('linux', true), 'LINUX');
  assert.equal(formatPlatformBadge(undefined, false), 'LOCAL');
  assert.equal(formatPlatformBadge(undefined, true), 'NODE');

  assert.equal(formatPlatformDisplayName('darwin', true), 'Mac');
  assert.equal(formatPlatformDisplayName('win32', false), 'Win');
  assert.equal(formatPlatformDisplayName('linux', true), 'Linux');
  assert.equal(formatPlatformDisplayName(undefined, false), 'Local');
  assert.equal(formatPlatformDisplayName(undefined, true), 'Node');
});
