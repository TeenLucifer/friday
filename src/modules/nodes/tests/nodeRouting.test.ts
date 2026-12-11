import assert from 'node:assert/strict';

import { afterEach, test } from 'vitest';

import {
  buildNodeShellWebSocketUrl,
  formatPlatformBadge,
  formatPlatformDisplayName,
  getCurrentSelfPeerId,
  isLocalNode,
  isRemoteNode,
  normalizePeerId,
  OWNER_NODE_OFFLINE_CODE,
  setCurrentSelfPeerId,
  USER_GLOBAL_ID,
  withNodeApiPrefix,
} from '@/shared/nodeRouting';

afterEach(() => {
  setCurrentSelfPeerId('');
});

test('v3 canonical peerId routing: isLocalNode, isRemoteNode, and normalizePeerId have zero "local" alias hardcoding', () => {
  setCurrentSelfPeerId('peer-mac-001');
  assert.equal(getCurrentSelfPeerId(), 'peer-mac-001');
  assert.equal(USER_GLOBAL_ID, 'user:global');
  assert.equal(OWNER_NODE_OFFLINE_CODE, 'OWNER_NODE_OFFLINE');

  assert.equal(normalizePeerId(undefined), 'peer-mac-001');
  assert.equal(normalizePeerId(null), 'peer-mac-001');
  assert.equal(normalizePeerId(''), 'peer-mac-001');
  assert.equal(normalizePeerId('peer-mac-001'), 'peer-mac-001');
  assert.equal(normalizePeerId('peer-win-002'), 'peer-win-002');
  assert.equal(normalizePeerId(undefined, 'peer-explicit'), 'peer-explicit');

  assert.equal(isLocalNode(undefined), true);
  assert.equal(isLocalNode(''), true);
  assert.equal(isLocalNode('peer-mac-001'), true);
  assert.equal(isLocalNode('peer-win-002'), false);
  assert.equal(isLocalNode('peer-explicit', 'peer-explicit'), true);

  assert.equal(isRemoteNode('peer-mac-001'), false);
  assert.equal(isRemoteNode(undefined), false);
  assert.equal(isRemoteNode('peer-win-002'), true);
  // Zero legacy `'local'` shim: literal string `'local'` is NOT treated as selfPeerId.
  assert.equal(isLocalNode('local', 'peer-mac-001'), false);
});

test('withNodeApiPrefix and buildNodeShellWebSocketUrl route local and remote peer requests accurately', () => {
  setCurrentSelfPeerId('peer-mac-001');

  assert.equal(withNodeApiPrefix('/api/tasks', 'peer-mac-001'), '/api/tasks');
  assert.equal(withNodeApiPrefix('/api/tasks', undefined), '/api/tasks');
  assert.equal(withNodeApiPrefix('/api/tasks', 'peer-win-002'), '/api/nodes/peer-win-002/proxy/api/tasks');
  assert.equal(
    withNodeApiPrefix('/api/git/status?project=p1', 'peer-win-002'),
    '/api/nodes/peer-win-002/proxy/api/git/status?project=p1',
  );
  assert.equal(
    withNodeApiPrefix('/api/tasks', 'peer-custom-self', 'peer-custom-self'),
    '/api/tasks',
  );

  assert.equal(
    buildNodeShellWebSocketUrl('peer-mac-001', {
      location: { protocol: 'https:', host: '192.0.2.10:3443' },
      token: 'jwt-123',
      isPlatform: false,
    }),
    'wss://192.0.2.10:3443/shell?token=jwt-123',
  );
  assert.equal(
    buildNodeShellWebSocketUrl('peer-win-002', {
      location: { protocol: 'https:', host: '192.0.2.10:3443' },
      token: 'jwt-123',
      isPlatform: false,
    }),
    'wss://192.0.2.10:3443/ws/nodes/peer-win-002/shell?token=jwt-123',
  );
  assert.equal(
    buildNodeShellWebSocketUrl('peer-win-002', {
      location: { protocol: 'http:', host: '127.0.0.1:3001' },
      token: null,
      isPlatform: true,
    }),
    'ws://127.0.0.1:3001/ws/nodes/peer-win-002/shell',
  );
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
