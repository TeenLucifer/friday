import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { it, type TestContext } from 'node:test';

import Database from 'better-sqlite3';
import type { WebSocket } from 'ws';

import {
  APP_CONFIG_TABLE_SCHEMA_SQL, createGroupChatRepository, GROUP_CHANNELS_TABLE_SCHEMA_SQL,
  GROUP_CURSORS_TABLE_SCHEMA_SQL, GROUP_MESSAGES_TABLE_SCHEMA_SQL, SYNC_V3_TABLES_SCHEMA_SQL,
} from '@/modules/database/index.js';
import { createGroupChatService, createGroupChatSyncManager } from '@/modules/group-chat/index.js';
import type { ProjectOffboardingWakeupInput, ProjectOnboardingWakeupInput } from '@/modules/group-chat/wakeup-prompts.js';
import { createSyncRepository, createSyncService } from '@/modules/sync/index.js';

const departure = {
  projectNodeId: 'node-owner', projectId: 'shared-id', projectTitle: '项目', projectDir: '/owner/tasks/shared-id',
  agentNodeId: 'node-target', agentId: 'worker', provider: 'codex', sessionId: 'session-id', unbindEventId: 'unbind-1',
};

// A real sync manager and in-memory DB per peer. Intercept only the socket boundary.
function peer(t: TestContext, id: string) {
  const db = new Database(':memory:');
  for (const schema of [APP_CONFIG_TABLE_SCHEMA_SQL, GROUP_CHANNELS_TABLE_SCHEMA_SQL,
    GROUP_MESSAGES_TABLE_SCHEMA_SQL, GROUP_CURSORS_TABLE_SCHEMA_SQL, SYNC_V3_TABLES_SCHEMA_SQL]) db.exec(schema);
  const syncService = createSyncService({ repository: createSyncRepository(() => db), getSelfPeerId: () => id });
  const joined: ProjectOnboardingWakeupInput[] = [];
  const delivered: ProjectOffboardingWakeupInput[] = [];
  const manager = createGroupChatSyncManager({
    syncService,
    groupChatService: createGroupChatService({
      repository: createGroupChatRepository(() => db), syncService, getNodeId: () => id, getNodeName: () => id,
    }),
    onProjectOnboardingWakeup: (input) => { joined.push(input); },
    onProjectOffboardingWakeup: (input) => { delivered.push(input); },
  });
  t.after(() => { manager.stop(); db.close(); });
  function connect(sender?: string, neighbors: string[] = []) {
    const frames: Record<string, unknown>[] = [];
    const events = new EventEmitter();
    const socket = Object.assign(events, {
      readyState: 1,
      send(data: string) {
        const frame = JSON.parse(data);
        if (frame.type === 'project_offboarding_wakeup' || frame.type === 'project_onboarding_wakeup') frames.push(frame);
      },
      close() { events.emit('close'); },
    });
    manager.handleSyncConnection(socket as unknown as WebSocket);
    const receive = (frame: object) => socket.emit('message', JSON.stringify(frame));
    const hello = (peerId: string) => receive({ type: 'hello', peerId, onlineNeighborPeerIds: neighbors });
    if (sender) hello(sender);
    return { receive, hello, frames };
  }
  return { connect, delivered, joined, onboard: manager.dispatchRemoteProjectOnboarding, dispatch: manager.dispatchRemoteProjectOffboarding };
}

it('offboarding verifies both endpoints, rejects bad frames before dedupe and ignores caller routing flags', async (t) => {
  const owner = peer(t, departure.projectNodeId);
  const target = peer(t, departure.agentNodeId);
  const outbound = owner.connect(departure.agentNodeId);
  const inbound = target.connect();
  const stranger = target.connect('node-other');
  for (const change of [{ projectNodeId: 'node-other' }, { agentNodeId: 'node-other' },
    { sessionId: '' }, { provider: '' }, { agentNodeId: '' }]) {
    assert.equal(owner.dispatch(departure.agentNodeId, { ...departure, ...change }), false);
  }
  assert.equal(owner.dispatch(departure.agentNodeId, departure), true);
  assert.equal(outbound.frames.length, 1);
  const [frame] = outbound.frames;
  inbound.receive(frame);
  stranger.hello(departure.projectNodeId);
  stranger.receive(frame);
  inbound.hello(departure.projectNodeId);
  inbound.receive({ ...frame, payload: { ...departure, agentNodeId: 'node-other' } });
  inbound.receive({ ...frame, originPeerId: 'node-other' });
  inbound.receive({ ...frame, targetPeerId: 'node-other' });
  inbound.receive({ ...frame, payload: { ...departure, projectNodeId: 'node-other' } });
  await Promise.resolve();
  assert.equal(target.delivered.length, 0);
  inbound.receive({ ...frame, payload: { ...departure, isCrossNodeProject: false } });
  inbound.receive(frame);
  await Promise.resolve();
  assert.equal(target.delivered.length, 1);
  assert.equal(target.delivered[0]?.isCrossNodeProject, true);
  assert.equal(target.delivered[0]?.projectDir, departure.projectDir);
  assert.equal(target.delivered[0]?.sessionId, departure.sessionId);
  assert.equal(target.delivered[0]?.unbindEventId, 'unbind-1');
  assert.equal(owner.dispatch(departure.agentNodeId, { ...departure, unbindEventId: 'unbind-2' }), true);
  inbound.receive(outbound.frames[1]!);
  await Promise.resolve();
  assert.equal(target.delivered[1]?.unbindEventId, 'unbind-2');
});

it('only the selected relay forwards an owner notification once to its announced target', async (t) => {
  const owner = peer(t, departure.projectNodeId);
  const relay = peer(t, 'node-relay');
  const target = peer(t, departure.agentNodeId);
  const toRelay = owner.connect('node-relay', [departure.agentNodeId]);
  const fromOwner = relay.connect(departure.projectNodeId);
  const toTarget = relay.connect(departure.agentNodeId);
  const fromRelay = target.connect('node-relay', [departure.projectNodeId]);
  const unrelated = relay.connect('node-other');
  assert.equal(owner.dispatch(departure.agentNodeId, departure), true);
  const [first] = toRelay.frames;
  unrelated.receive(first);
  fromOwner.receive({ ...first, relayPeerId: 'node-other' });
  fromOwner.receive({ ...first, payload: { ...departure, agentNodeId: 'node-other' } });
  fromOwner.receive({ ...first, ttl: 1 });
  assert.equal(toTarget.frames.length, 0);
  fromOwner.receive(first);
  fromOwner.receive(first);
  assert.equal(toTarget.frames.length, 1);
  const [second] = toTarget.frames;
  assert.equal(second.ttl, 1);
  assert.equal(second.deliveryId, first.deliveryId);
  fromRelay.receive(first);
  target.connect('node-other').receive({ ...second, relayPeerId: 'node-other' });
  fromRelay.receive({ ...second, relayPeerId: 'node-other' });
  await Promise.resolve();
  assert.equal(target.delivered.length, 0);
  fromRelay.receive(second);
  fromRelay.receive(second);
  await Promise.resolve();
  assert.equal(target.delivered.length, 1);
  assert.equal(target.delivered[0]?.projectNodeId, departure.projectNodeId);
  assert.equal(target.delivered[0]?.unbindEventId, departure.unbindEventId);
  assert.equal(relay.delivered.length, 0);
  assert.equal(unrelated.frames.length, 0);
});

it('onboards remote PMs without a session or a coordinator in the group and never routes through chat', async (t) => {
  const input = {
    projectNodeId: 'node-owner', projectId: 'same-id', projectTitle: '项目', projectDir: '/owner/tasks/same-id',
    agentId: 'worker', agentNodeId: 'node-target', memberRole: 'pm', projectChannelId: 'project:alpha',
  };
  const owner = peer(t, input.projectNodeId);
  const target = peer(t, input.agentNodeId);
  const additional = peer(t, 'node-other');
  const fromOther = target.connect('node-other');
  const out = owner.connect(input.agentNodeId);
  const inbound = target.connect(input.projectNodeId);
  assert.equal(owner.onboard(input.agentNodeId, { ...input, projectChannelId: '' }), false);
  assert.equal(owner.onboard('node-other', input), false);
  assert.equal(additional.onboard(input.agentNodeId, input), false);
  assert.equal(owner.onboard(input.agentNodeId, input), true);
  const [frame] = out.frames;
  assert.equal(frame.type, 'project_onboarding_wakeup');
  fromOther.receive(frame);
  inbound.receive({ ...frame, payload: { ...input, agentNodeId: 'node-other' } });
  inbound.receive({ ...frame, payload: { ...input, projectNodeId: 'node-other' } });
  await Promise.resolve();
  assert.equal(target.joined.length, 0);
  inbound.receive(frame);
  inbound.receive(frame);
  await Promise.resolve();
  assert.deepEqual(target.joined, [{ ...input, projectNodeName: null, repos: [], isCrossNodeProject: true }]);
  assert.equal(target.delivered.length, 0);
  assert.equal(inbound.frames.length, 0);

  // Same project and employee IDs on another peer must not share role, path or delivery identity.
  const otherOut = additional.connect(input.agentNodeId);
  assert.equal(additional.onboard(input.agentNodeId, {
    ...input, projectNodeId: 'node-other', projectDir: '/other/tasks/same-id', memberRole: 'member',
  }), true);
  fromOther.receive({ ...otherOut.frames[0], deliveryId: frame.deliveryId });
  await Promise.resolve();
  assert.equal(target.joined[1]?.memberRole, 'member');
  assert.equal(target.joined[1]?.projectDir, '/other/tasks/same-id');
});
