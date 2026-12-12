import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { setCurrentSelfPeerId } from '@/shared/nodeRouting';

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    nodes: [{ id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    onlineNodes: [{ id: 'node-mac', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' }],
    activeNodeId: 'node-mac',
    selfPeerId: 'node-mac',
    isLoading: false,
    isNodeOffline: () => false,
  }),
}));

vi.mock('@/modules/tasks', () => ({
  useTasks: () => ({
    tasks: [],
    snapshotsByNode: {},
    getNodeSnapshot: () => ({ tasks: [] }),
  }),
}));

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const actualApi = actual.api as Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...actualApi,
      providers: {
        available: vi.fn(async () =>
          new Response(
            JSON.stringify({
              success: true,
              data: {
                providers: [
                  { provider: 'agy', installed: true, binaryPath: '/usr/local/bin/agy', version: '1.0.0', supportsManagedAgent: true },
                ],
                probedAt: '2026-12-12T12:00:00.000Z',
                cached: true,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      },
    },
  };
});

const { AgentCreateModal } = await import('@/modules/agents');

beforeEach(() => {
  setCurrentSelfPeerId('node-mac');
});

afterEach(() => {
  cleanup();
});

test('PokemonAvatarPickerModal opened from AgentCreateModal portals into document.body at z-[9950] above z-[9900]', async () => {
  render(<AgentCreateModal open onClose={vi.fn()} />);

  const createModal = await screen.findByTestId('agent-create-modal');
  expect(createModal.className).toContain('z-[9900]');

  fireEvent.click(screen.getByTestId('agent-create-pick-starter'));

  const pickerModal = await screen.findByTestId('pokemon-avatar-picker-modal');
  expect(pickerModal.parentElement).toBe(document.body);
  expect(pickerModal.className).toContain('z-[9950]');
  expect(pickerModal.className).not.toContain('z-50');
});
