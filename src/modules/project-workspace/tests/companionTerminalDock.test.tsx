import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import CompanionTerminalDockHost, {
  type CompanionDockMode,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
} from '@/modules/project-workspace/CompanionTerminalDockHost';

const harness = vi.hoisted(() => ({
  mountCount: 0,
  unmountCount: 0,
  killSpies: new Map<string, ReturnType<typeof vi.fn>>(),
  lastAutoFocus: new Map<string, boolean>(),
  nodes: [
    { id: 'local', displayName: 'MacBook Air', status: 'online' as const, isLocal: true },
    { id: 'node-linux', displayName: '小新 Linux', status: 'online' as const, isLocal: false },
  ],
}));

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    activeNodeId: 'local',
    nodes: harness.nodes,
    onlineNodes: harness.nodes,
  }),
}));

vi.mock('@/modules/project-workspace/WorkspaceTerminal', () => ({
  default: function MockCompanionTerminal({
    session,
    initialTerminalId,
    isActive,
    autoFocusOnActivate,
    onRegisterKill,
  }: {
    session?: { id: string } | null;
    initialTerminalId?: string;
    isActive: boolean;
    autoFocusOnActivate?: boolean;
    onRegisterKill?: (kill: () => void) => () => void;
  }) {
    const key = initialTerminalId ?? 'unknown';
    harness.lastAutoFocus.set(key, Boolean(autoFocusOnActivate));
    useEffect(() => {
      harness.mountCount += 1;
      const spy = vi.fn();
      harness.killSpies.set(key, spy);
      const unregister = onRegisterKill?.(spy);
      return () => {
        harness.unmountCount += 1;
        unregister?.();
      };
    }, [key, onRegisterKill]);
    return (
      <div
        data-testid={`mock-companion-term-${key}`}
        data-session={session?.id ?? ''}
        data-active={isActive ? 'true' : 'false'}
        data-autofocus={autoFocusOnActivate ? 'true' : 'false'}
      />
    );
  },
}));

function TestWrapper() {
  const [open, setOpen] = useState(false);
  const [dockMode, setDockMode] = useState<CompanionDockMode>('bottom');
  const [bottomHeightPct, setBottomHeightPct] = useState(42);
  const [rightWidthPx, setRightWidthPx] = useState(540);

  return (
    <div>
      <textarea data-testid="chat-draft" defaultValue="写到一半的草稿" />
      <CompanionTerminalDockHost
        projects={[]}
        selectedProject={null}
        open={open}
        dockMode={dockMode}
        bottomHeightPct={bottomHeightPct}
        rightWidthPx={rightWidthPx}
        onOpenChange={setOpen}
        onDockModeChange={setDockMode}
        onBottomHeightPctChange={setBottomHeightPct}
        onRightWidthPxChange={setRightWidthPx}
      />
    </div>
  );
}

afterEach(() => {
  cleanup();
  harness.mountCount = 0;
  harness.unmountCount = 0;
  harness.killSpies.clear();
  harness.lastAutoFocus.clear();
});

describe('CompanionTerminalDockHost (v3.4.2 Scheme A)', () => {
  test('peeks agent without stealing draft focus, keeps PTY alive across collapse/dock-side/fullscreen, and confirms plain shell kill', () => {
    const counts: number[] = [];
    const onCount = (e: Event) => {
      const c = (e as CustomEvent<{ count?: number }>).detail?.count;
      if (typeof c === 'number') counts.push(c);
    };
    window.addEventListener('workbench:terminal-count', onCount);

    try {
      render(<TestWrapper />);
      const draft = screen.getByTestId('chat-draft');
      draft.focus();
      expect(document.activeElement).toBe(draft);

      // 1. Agent peek opens bottom dock with autoFocus=false so chat draft keeps focus.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              agentId: 'agent-deoxys',
              sessionId: 'sess-deoxys',
              label: '代欧奇希斯',
              avatarPokemonId: 386,
              focus: false,
            },
          }),
        );
      });

      const dock = screen.getByTestId('companion-terminal-dock');
      expect(dock.getAttribute('data-open')).toBe('true');
      expect(dock.getAttribute('data-dock-mode')).toBe('bottom');
      expect(document.activeElement).toBe(draft);
      expect(harness.mountCount).toBe(1);
      expect(harness.unmountCount).toBe(0);
      expect(counts.at(-1)).toBe(1);

      // 2. Toggle bottom -> right -> fullscreen -> collapse: ZERO terminal unmount/remount!
      fireEvent.click(screen.getByTestId('companion-dock-toggle'));
      expect(dock.getAttribute('data-dock-mode')).toBe('right');
      fireEvent.click(screen.getByTestId('companion-fullscreen-toggle'));
      expect(dock.getAttribute('data-dock-mode')).toBe('fullscreen');
      fireEvent.click(screen.getByTestId('companion-collapse-btn'));
      expect(dock.getAttribute('data-open')).toBe('false');
      expect(harness.mountCount).toBe(1);
      expect(harness.unmountCount).toBe(0);

      // 3. Re-open via Ctrl+` restores existing tab without spawning a duplicate.
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: '`', code: 'Backquote', ctrlKey: true, bubbles: true }));
      });
      expect(dock.getAttribute('data-open')).toBe('true');
      expect(harness.mountCount).toBe(1);

      // 4. Multi-node `+ Shell ▾` opens upward L2 node menu; picking a node opens a plain Shell tab.
      fireEvent.click(screen.getByTestId('companion-add-shell-btn'));
      const nodeMenu = screen.getByTestId('companion-shell-node-menu');
      expect(nodeMenu.className).toContain('friday-gba-menu');
      fireEvent.click(screen.getByRole('menuitem', { name: /小新 Linux/ }));
      expect(counts.at(-1)).toBe(2);

      // 5. Closing the agent preview tab detaches immediately WITHOUT killing backend PTY.
      const agentCloseBtn = screen.getByRole('button', { name: '断开预览 代欧奇希斯' });
      fireEvent.click(agentCloseBtn);
      expect(screen.queryByTestId('companion-shell-kill-confirm')).toBeNull();
      const firstKillSpy = Array.from(harness.killSpies.values())[0];
      expect(firstKillSpy).not.toHaveBeenCalled();

      // 6. Closing a plain Shell tab requires ConfirmDialog confirmation before calling kill().
      const shellCloseBtn = screen.getByRole('button', { name: /关闭 Shell/ });
      fireEvent.click(shellCloseBtn);
      expect(screen.getByTestId('companion-shell-kill-confirm')).toBeTruthy();
      fireEvent.click(screen.getByTestId('companion-shell-kill-confirm-confirm'));
      const shellKillSpy = Array.from(harness.killSpies.values())[1];
      expect(shellKillSpy).toHaveBeenCalledTimes(1);
      expect(counts.at(-1)).toBe(0);
    } finally {
      window.removeEventListener('workbench:terminal-count', onCount);
    }
  });

  test('peek after agent session reset switches to the new bound session instead of reusing stale session', () => {
    render(<TestWrapper />);
    const openSession = (sessionId: string) =>
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            taskId: 'agent-1',
            agentId: 'agent-1',
            sessionId,
            focus: false,
            provider: 'codex',
          },
        }),
      );

    act(() => {
      openSession('previous');
    });
    expect(document.querySelector('[data-session][data-active="true"]')?.getAttribute('data-session')).toBe('previous');

    act(() => {
      openSession('current');
    });
    expect(document.querySelector('[data-session][data-active="true"]')?.getAttribute('data-session')).toBe('current');
    expect(harness.mountCount).toBe(2);
  });

  test('opening identical session twice within one React batch deduplicates and mounts only one terminal', () => {
    render(<TestWrapper />);
    const openSame = () =>
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            taskId: 'agent-1',
            agentId: 'agent-1',
            sessionId: 'current',
            focus: false,
            provider: 'codex',
          },
        }),
      );

    act(() => {
      openSame();
      openSame();
    });
    expect(harness.mountCount).toBe(1);
    expect(document.querySelectorAll('[data-session="current"]')).toHaveLength(1);
  });
});
