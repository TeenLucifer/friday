import assert from 'node:assert/strict';

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, test, vi } from 'vitest';

import AgentCreateModal from '@/modules/agents/AgentCreateModal';
import type { WorkbenchNodeInfo } from '@/shared/types';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'peer-mac-local',
    activeNodeId: 'peer-mac-local',
    nodes: [
      { id: 'peer-mac-local', name: 'MacBook', displayName: 'MacBook', status: 'online', isLocal: true, platform: 'darwin' },
    ] satisfies WorkbenchNodeInfo[],
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => undefined,
  }),
}));

vi.mock('@/modules/group-chat', () => ({
  PokemonAvatar: () => <span />,
  PokemonAvatarPickerModal: () => null,
  getPokemonAvatarById: () => null,
}));

vi.mock('@/modules/agents/AgentsContext', () => ({
  useAgentsOptional: () => ({
    roleTemplates: [],
    globalTemplate: null,
    createAgent: vi.fn(),
  }),
}));

afterEach(() => {
  cleanup();
});

describe('v3.1.0 Gate 1 Track B Agents UX Remediation', () => {
  test('UX-02: AgentCreateModal portals directly to document.body at z-[9900] and closes on Escape', () => {
    const onClose = vi.fn();
    const { container } = render(<AgentCreateModal open onClose={onClose} />);

    const dialog = screen.getByTestId('agent-create-modal');
    assert.equal(dialog.parentElement, document.body);
    assert.equal(container.contains(dialog), false);
    assert.ok(dialog.className.includes('z-[9900]'));
    assert.equal(dialog.hasAttribute('data-escape-layer'), true);

    fireEvent.keyDown(window, { key: 'Escape' });
    assert.equal(onClose.mock.calls.length, 1);
  });
});
