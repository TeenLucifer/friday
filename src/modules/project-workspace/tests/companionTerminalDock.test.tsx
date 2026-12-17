import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import CompanionTerminalDockHost, {
  buildFallbackProject,
  type CompanionDockMode,
  FRIDAY_OPEN_COMPANION_TERMINAL_EVENT,
} from '@/modules/project-workspace/CompanionTerminalDockHost';
import { api, publishAgentsSnapshot } from '@/shared/api';
import type { Project } from '@/shared/types';

const harness = vi.hoisted(() => ({
  mountCount: 0,
  unmountCount: 0,
  killSpies: new Map<string, ReturnType<typeof vi.fn>>(),
  lastAutoFocus: new Map<string, boolean>(),
  lastProjectByAgent: new Map<string, Project>(),
  latestBindCallback: null as ((sessionId: string, provider: string) => void) | null,
  nodes: [
    { id: 'local', displayName: 'MacBook Air', status: 'online' as const, isLocal: true },
    { id: 'node-linux', displayName: '小新 Linux', status: 'online' as const, isLocal: false },
    { id: 'node-win', displayName: 'Win 主机', status: 'online' as const, isLocal: false, platform: 'win32' },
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
    project,
    session,
    initialTerminalId,
    agentId,
    initialProvider,
    isActive,
    autoFocusOnActivate,
    onSessionIdentified,
    onRegisterKill,
  }: {
    project?: Project;
    session?: { id: string } | null;
    initialTerminalId?: string;
    agentId?: string;
    initialProvider?: string;
    isActive: boolean;
    autoFocusOnActivate?: boolean;
    onSessionIdentified?: (sessionId: string, provider: string) => void;
    onRegisterKill?: (kill: () => void) => () => void;
  }) {
    const key = initialTerminalId ?? 'unknown';
    harness.lastAutoFocus.set(key, Boolean(autoFocusOnActivate));
    if (agentId && project) {
      harness.lastProjectByAgent.set(agentId, project);
    }
    harness.latestBindCallback = onSessionIdentified ?? null;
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
        data-agent-id={agentId ?? ''}
        data-session={session?.id ?? ''}
        data-provider={initialProvider ?? ''}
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

  test('v3.5.2: replaces or closes stale companion agent tab on friday:agents-changed and live agents snapshot updates (never resurrects archived CLI)', () => {
    publishAgentsSnapshot([]);
    render(<TestWrapper />);

    // 1. Open old Claude session tab for `utopia-miniprogram-pm`.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            taskId: 'utopia-miniprogram-pm',
            agentId: 'utopia-miniprogram-pm',
            sessionId: 'old-claude-1',
            provider: 'claude',
            label: '梦幻',
            focus: false,
          },
        }),
      );
    });
    expect(document.querySelector('[data-session="old-claude-1"]')?.getAttribute('data-provider')).toBe('claude');
    expect(document.querySelectorAll('[data-testid^="companion-tab-"]')).toHaveLength(1);

    // 2. Engine switch emits `friday:agents-changed` with new AGY provider & new session -> replaces tab in-place!
    act(() => {
      window.dispatchEvent(
        new CustomEvent('friday:agents-changed', {
          detail: {
            agentId: 'utopia-miniprogram-pm',
            nodeId: 'local',
            provider: 'agy',
            sessionId: 'new-agy-2',
            previousSessionId: 'old-claude-1',
          },
        }),
      );
    });
    expect(document.querySelector('[data-session="old-claude-1"]')).toBeNull();
    const replacedTerm = document.querySelector('[data-session="new-agy-2"]');
    expect(replacedTerm).toBeTruthy();
    expect(replacedTerm?.getAttribute('data-provider')).toBe('agy');
    expect(replacedTerm?.getAttribute('data-active')).toBe('true');
    expect(document.querySelectorAll('[data-testid^="companion-tab-"]')).toHaveLength(1);

    // 3. Subsequent snapshot update switches engine to codex with sessionId=null (not woken yet) -> auto-closes stale tab & collapses drawer!
    act(() => {
      publishAgentsSnapshot([
        {
          id: 'utopia-miniprogram-pm',
          nodeId: 'local',
          name: '梦幻',
          provider: 'codex',
          sessionId: null,
        } as never,
      ]);
    });
    expect(document.querySelector('[data-session="new-agy-2"]')).toBeNull();
    expect(document.querySelectorAll('[data-testid^="companion-tab-"]')).toHaveLength(0);
    expect(screen.getByTestId('companion-terminal-dock').getAttribute('data-open')).toBe('false');
    publishAgentsSnapshot([]);
  });

  test('v3.5.2: opening a switched engine/session for an agent evicts any leftover stale tab for the same agent', () => {
    render(<TestWrapper />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            agentId: 'agent-1',
            sessionId: 'old-claude',
            provider: 'claude',
            label: '梦幻',
          },
        }),
      );
    });
    expect(document.querySelectorAll('[data-testid^="companion-tab-"]')).toHaveLength(1);

    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            agentId: 'agent-1',
            sessionId: 'new-agy',
            provider: 'agy',
            label: '梦幻',
          },
        }),
      );
    });
    expect(document.querySelector('[data-session="old-claude"]')).toBeNull();
    expect(document.querySelector('[data-session="new-agy"]')?.getAttribute('data-provider')).toBe('agy');
    expect(document.querySelectorAll('[data-testid^="companion-tab-"]')).toHaveLength(1);
  });

  test('v3.5.2 QA race guard: late old snapshot, unrelated invalidation, and cold-start first bind never roll back Codex to stale AGY, while legitimate later switch back to AGY still succeeds', async () => {
    const oldAgent = {
      nodeId: 'local',
      id: 'qa-person',
      name: '同一个人',
      provider: 'agy',
      sessionId: 'old-agy',
    };
    const openQa = (agentId?: string, sessionId?: string, provider: 'agy' | 'codex' = 'agy', taskId = 'prj') => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: { nodeId: 'local', agentId, taskId, sessionId, provider, label: '同一个人' },
          }),
        );
      });
    };
    const changeQa = (
      sessionId: string | null,
      provider: 'agy' | 'codex' = 'codex',
      previousSessionId: string | null = oldAgent.sessionId,
    ) => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent('friday:agents-changed', {
            detail: { agentId: oldAgent.id, nodeId: oldAgent.nodeId, previousSessionId, sessionId, provider },
          }),
        );
      });
    };
    const summary = () =>
      Array.from(document.querySelectorAll('[data-testid^="mock-companion-term-"]')).map(
        (el) => `${el.getAttribute('data-provider')}/${el.getAttribute('data-session')}`,
      );

    // Case 1 + Case 2 + legitimate later switch back to AGY (both snapshot & explicit).
    publishAgentsSnapshot([oldAgent as never]);
    const r1 = render(<TestWrapper />);
    openQa(oldAgent.id, oldAgent.sessionId);
    changeQa('new-codex', 'codex', 'old-agy');
    expect(summary()).toEqual(['codex/new-codex']);

    // Late stale snapshot carrying `old-agy` MUST be ignored.
    act(() => publishAgentsSnapshot([oldAgent as never]));
    expect(summary()).toEqual(['codex/new-codex']);

    // Unrelated invalidation-only `friday:agents-changed` MUST NOT replay cached AGY.
    act(() => {
      window.dispatchEvent(new CustomEvent('friday:agents-changed', { detail: { agentId: 'other-person' } }));
    });
    expect(summary()).toEqual(['codex/new-codex']);

    // Once snapshot catches up to `codex/new-codex`, a subsequent legitimate switch back to AGY works via snapshot AND explicit event.
    act(() => publishAgentsSnapshot([{ ...oldAgent, provider: 'codex', sessionId: 'new-codex' } as never]));
    expect(summary()).toEqual(['codex/new-codex']);
    act(() => publishAgentsSnapshot([{ ...oldAgent, provider: 'agy', sessionId: 'fresh-agy-2' } as never]));
    expect(summary()).toEqual(['agy/fresh-agy-2']);
    changeQa('fresh-codex-3', 'codex', 'fresh-agy-2');
    expect(summary()).toEqual(['codex/fresh-codex-3']);
    r1.unmount();

    // Case 3: Cold-start first binding keeps live Codex mounted when snapshot cache still holds old AGY.
    const updateSpy = vi.spyOn(api.agents, 'update').mockResolvedValue({ ok: true } as Response);
    try {
      publishAgentsSnapshot([oldAgent as never]);
      const r2 = render(<TestWrapper />);
      openQa(oldAgent.id, oldAgent.sessionId);
      changeQa(null, 'codex', 'old-agy');
      expect(summary()).toEqual([]);

      openQa(oldAgent.id, undefined, 'codex');
      expect(summary()).toEqual(['codex/']);
      const mountBeforeBind = harness.mountCount;

      await act(async () => {
        harness.latestBindCallback?.('new-codex', 'codex');
        await Promise.resolve();
      });
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(summary()).toEqual(['codex/']);
      expect(harness.mountCount).toBe(mountBeforeBind);

      // Even a late stale snapshot after cold first bind MUST NOT clobber live Codex.
      act(() => publishAgentsSnapshot([oldAgent as never]));
      expect(summary()).toEqual(['codex/']);
      expect(harness.mountCount).toBe(mountBeforeBind);
      r2.unmount();
    } finally {
      updateSpy.mockRestore();
      publishAgentsSnapshot([]);
    }

    // Case 4: No agentId + projectId tab still follows explicit `previousSessionId` event AND ignores subsequent late snapshot.
    publishAgentsSnapshot([]);
    const r3 = render(<TestWrapper />);
    openQa(undefined, oldAgent.sessionId, 'agy', 'prj');
    changeQa('new-codex', 'codex', 'old-agy');
    expect(summary()).toEqual(['codex/new-codex']);
    act(() => publishAgentsSnapshot([oldAgent as never]));
    expect(summary()).toEqual(['codex/new-codex']);
    r3.unmount();
    publishAgentsSnapshot([]);
  });

  test('passes agentId only for member tabs, adopts first-bound session without remount, and isolates distinct agents sharing the same cwd', () => {
    publishAgentsSnapshot([]);
    const { unmount } = render(<TestWrapper />);
    const sharedCwd = '/tmp/shared-workspace';

    // 1. Open cold-start member tabs for two distinct agents in the SAME cwd + a plain Shell.
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            agentId: 'mew-qa-a',
            taskId: 'proj-shared',
            provider: 'codex',
            cwd: sharedCwd,
            label: 'Mew A',
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            agentId: 'mew-qa-b',
            taskId: 'proj-shared',
            provider: 'codex',
            cwd: sharedCwd,
            label: 'Mew B',
          },
        }),
      );
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            isPlainShell: true,
            cwd: sharedCwd,
            label: 'Shell 1',
          },
        }),
      );
    });

    const panes = () => Array.from(document.querySelectorAll('[data-testid^="mock-companion-term-"]'));
    expect(panes().map((el) => el.getAttribute('data-agent-id'))).toEqual(['mew-qa-a', 'mew-qa-b', '']);
    const mountsAfterInitialOpen = harness.mountCount;
    const unmountsAfterInitialOpen = harness.unmountCount;

    // 2. Roster snapshot delivers mew-qa-a's first bound sessionId BEFORE WS session frame ->
    //    backfills boundSessionId in place without remounting and without affecting mew-qa-b.
    act(() => {
      publishAgentsSnapshot([
        { nodeId: 'local', id: 'mew-qa-a', name: 'Mew A', provider: 'codex', sessionId: 'codex-sid-a' } as never,
        { nodeId: 'local', id: 'mew-qa-b', name: 'Mew B', provider: 'codex', sessionId: null } as never,
      ]);
    });
    expect(harness.mountCount).toBe(mountsAfterInitialOpen);
    expect(harness.unmountCount).toBe(unmountsAfterInitialOpen);

    // Clicking mew-qa-a again with the newly bound sessionId reuses the SAME mounted tab (no reopen).
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            agentId: 'mew-qa-a',
            taskId: 'proj-shared',
            provider: 'codex',
            sessionId: 'codex-sid-a',
            cwd: sharedCwd,
            label: 'Mew A',
          },
        }),
      );
    });
    expect(harness.mountCount).toBe(mountsAfterInitialOpen);
    expect(harness.unmountCount).toBe(unmountsAfterInitialOpen);
    expect(panes().find((el) => el.getAttribute('data-agent-id') === 'mew-qa-a')?.getAttribute('data-active')).toBe('true');

    // 3. Even before any snapshot or WS frame for mew-qa-b, clicking mew-qa-b with its newly bound
    //    sessionId adopts mew-qa-b's live cold tab in place (no remount, no duplicate).
    act(() => {
      window.dispatchEvent(
        new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
          detail: {
            nodeId: 'local',
            agentId: 'mew-qa-b',
            taskId: 'proj-shared',
            provider: 'codex',
            sessionId: 'codex-sid-b',
            cwd: sharedCwd,
            label: 'Mew B',
          },
        }),
      );
    });
    expect(harness.mountCount).toBe(mountsAfterInitialOpen);
    expect(harness.unmountCount).toBe(unmountsAfterInitialOpen);
    expect(panes().find((el) => el.getAttribute('data-agent-id') === 'mew-qa-b')?.getAttribute('data-active')).toBe('true');

    // 4. Cross-agent guard: a mismatched event for mew-qa-b carrying mew-qa-a's previousSessionId
    //    NEVER evicts or hijacks mew-qa-a's live tab!
    act(() => {
      window.dispatchEvent(
        new CustomEvent('friday:agents-changed', {
          detail: {
            agentId: 'mew-qa-b',
            nodeId: 'local',
            provider: 'claude',
            sessionId: null,
            previousSessionId: 'codex-sid-a',
          },
        }),
      );
    });
    expect(panes().map((el) => el.getAttribute('data-agent-id'))).toEqual(['mew-qa-a', '']);
    expect(harness.unmountCount).toBe(unmountsAfterInitialOpen + 1); // Only mew-qa-b closed; mew-qa-a untouched!

    unmount();
    publishAgentsSnapshot([]);
  });

  test('ignores late competing sessionId after first bind so a stray session frame never rebinds the agent', async () => {
    const updateSpy = vi.spyOn(api.agents, 'update').mockResolvedValue({ ok: true } as Response);
    try {
      publishAgentsSnapshot([
        { nodeId: 'local', id: 'mew-qa-a', name: 'Mew A', provider: 'codex', sessionId: null } as never,
      ]);
      const { unmount } = render(<TestWrapper />);

      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: 'local',
              agentId: 'mew-qa-a',
              taskId: 'proj-a',
              provider: 'codex',
              cwd: '/tmp/wb/agents/mew-qa-a',
              label: 'Mew A',
            },
          }),
        );
      });
      const mountBeforeBind = harness.mountCount;

      // First bind succeeds once -> binds `codex-handoff-1`.
      await act(async () => {
        harness.latestBindCallback?.('codex-handoff-1', 'codex');
        await Promise.resolve();
      });
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(updateSpy).toHaveBeenLastCalledWith(
        'mew-qa-a',
        { sessionId: 'codex-handoff-1', provider: 'codex' },
        undefined,
      );

      // Late competing session frame arrives on the same tab -> MUST NOT overwrite or call update again!
      await act(async () => {
        harness.latestBindCallback?.('codex-stray-2', 'codex');
        await Promise.resolve();
      });
      expect(updateSpy).toHaveBeenCalledTimes(1);
      expect(harness.mountCount).toBe(mountBeforeBind);

      // Re-opening with `codex-handoff-1` still focuses the original tab without remounting.
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: 'local',
              agentId: 'mew-qa-a',
              taskId: 'proj-a',
              provider: 'codex',
              sessionId: 'codex-handoff-1',
              cwd: '/tmp/wb/agents/mew-qa-a',
              label: 'Mew A',
            },
          }),
        );
      });
      expect(harness.mountCount).toBe(mountBeforeBind);
      unmount();

      // Case B: Authoritative live snapshot ALREADY holds `codex-handoff-1` when a cold tab emits a stray ID -> blocked!
      publishAgentsSnapshot([
        { nodeId: 'local', id: 'mew-qa-a', name: 'Mew A', provider: 'codex', sessionId: 'codex-handoff-1' } as never,
      ]);
      const r2 = render(<TestWrapper />);
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: 'local',
              agentId: 'mew-qa-a',
              taskId: 'proj-a',
              provider: 'codex',
              cwd: '/tmp/wb/agents/mew-qa-a',
              label: 'Mew A',
            },
          }),
        );
      });
      await act(async () => {
        harness.latestBindCallback?.('codex-stray-3', 'codex');
        await Promise.resolve();
      });
      expect(updateSpy).toHaveBeenCalledTimes(1);
      r2.unmount();
    } finally {
      updateSpy.mockRestore();
      publishAgentsSnapshot([]);
    }
  });

  test('marks synthesized fallback project for unbound remote agent without workspaceDir while preserving explicit cwd and local workspaceDir', () => {
    harness.lastProjectByAgent.clear();
    const winRootProject: Project = {
      projectId: 'win-wb',
      displayName: 'workbench',
      path: 'D:\\workbench',
      fullPath: 'D:\\workbench',
      nodeId: 'node-win',
    };
    const macRootProject: Project = {
      projectId: 'mac-wb',
      displayName: 'workbench',
      path: '/Users/dev/workbench',
      fullPath: '/Users/dev/workbench',
      nodeId: 'local',
    };

    // Direct buildFallbackProject unit assertions
    const fallbackWin = buildFallbackProject('node-win', '', '裂空座', macRootProject, [macRootProject], 'local', winRootProject);
    expect(fallbackWin.isFallbackProject).toBe(true);
    expect(fallbackWin.fullPath).toBe('D:\\workbench');

    const explicitWin = buildFallbackProject(
      'node-win',
      'D:\\workbench\\agents\\agent-e70247',
      '裂空座',
      macRootProject,
      [macRootProject],
      'local',
      winRootProject,
    );
    expect(explicitWin.isFallbackProject).toBeUndefined();
    expect(explicitWin.fullPath).toBe('D:\\workbench\\agents\\agent-e70247');

    // CompanionTerminalDockHost end-to-end tab resolution:
    // Remote replicated agent has `workspaceDir: ''`, local agent has real `workspaceDir`.
    publishAgentsSnapshot([
      {
        nodeId: 'node-win',
        id: 'agent-e70247',
        name: '裂空座',
        provider: 'codex',
        sessionId: null,
        workspaceDir: '',
      } as never,
      {
        nodeId: 'local',
        id: 'local-charizard',
        name: '喷火龙',
        provider: 'agy',
        sessionId: null,
        workspaceDir: '/Users/dev/workbench/agents/local-charizard',
      } as never,
    ]);

    function RemoteFallbackWrapper() {
      const [open, setOpen] = useState(false);
      const [dockMode, setDockMode] = useState<CompanionDockMode>('bottom');
      return (
        <CompanionTerminalDockHost
          projects={[macRootProject]}
          selectedProject={macRootProject}
          resolveNodeProject={(nodeId) => (nodeId === 'node-win' ? winRootProject : macRootProject)}
          open={open}
          dockMode={dockMode}
          bottomHeightPct={42}
          rightWidthPx={540}
          onOpenChange={setOpen}
          onDockModeChange={setDockMode}
          onBottomHeightPctChange={vi.fn()}
          onRightWidthPxChange={vi.fn()}
        />
      );
    }

    try {
      const view = render(<RemoteFallbackWrapper />);

      // 1. Remote unbound agent with empty cwd & empty replicated workspaceDir -> fallback-flagged project
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: 'node-win',
              agentId: 'agent-e70247',
              provider: 'codex',
              cwd: '',
              label: '裂空座',
            },
          }),
        );
      });
      const rayquazaProject = harness.lastProjectByAgent.get('agent-e70247');
      expect(rayquazaProject?.isFallbackProject).toBe(true);
      expect(rayquazaProject?.fullPath).toBe('D:\\workbench');

      // 2. Local unbound agent opened without detail.cwd picks up real live workspaceDir -> NOT fallback
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: 'local',
              agentId: 'local-charizard',
              provider: 'agy',
              label: '喷火龙',
            },
          }),
        );
      });
      const charizardProject = harness.lastProjectByAgent.get('local-charizard');
      expect(charizardProject?.isFallbackProject).toBeUndefined();
      expect(charizardProject?.fullPath).toBe('/Users/dev/workbench/agents/local-charizard');

      // 3. Remote agent with explicit real cwd -> NOT fallback
      act(() => {
        window.dispatchEvent(
          new CustomEvent(FRIDAY_OPEN_COMPANION_TERMINAL_EVENT, {
            detail: {
              nodeId: 'node-win',
              agentId: 'agent-explicit-win',
              provider: 'codex',
              cwd: 'D:\\workbench\\agents\\agent-explicit-win',
              label: '显式目录远端',
            },
          }),
        );
      });
      const explicitProject = harness.lastProjectByAgent.get('agent-explicit-win');
      expect(explicitProject?.isFallbackProject).toBeUndefined();
      expect(explicitProject?.fullPath).toBe('D:\\workbench\\agents\\agent-explicit-win');

      view.unmount();
    } finally {
      publishAgentsSnapshot([]);
    }
  });
});
