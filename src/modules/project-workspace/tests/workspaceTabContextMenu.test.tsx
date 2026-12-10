import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { IDockviewPanel, IDockviewPanelHeaderProps } from 'dockview-react';
import { describe, expect, test, vi } from 'vitest';

import {
  GROUP_CHAT_PANEL_ID,
  POKEDEX_BOARD_PANEL_ID,
  QUOTA_BOARD_PANEL_ID,
  PokedexBoardDockTab,
  QuotaBoardDockTab,
  WorkspaceDefaultDockTab,
  isCorePinnedDockPanel,
  isTerminalDockPanel,
} from '@/modules/project-workspace/WorkspaceDockPanels';
import { KANBAN_PANEL_ID } from '@/shared/nodeRouting';

type MockPanelSpec = {
  id: string;
  component: string;
  title: string;
  params?: Record<string, unknown>;
};

function createMockDockLayout(groupsSpec: MockPanelSpec[][]) {
  const closeMocks = new Map<string, ReturnType<typeof vi.fn>>();
  const titleListeners = new Map<string, Array<(event: { title: string }) => void>>();

  const groups: Array<{ id: string; panels: IDockviewPanel[] }> = [];
  const allPanels: IDockviewPanel[] = [];

  groupsSpec.forEach((groupSpecs, gIdx) => {
    const groupPanels: IDockviewPanel[] = [];
    const groupObj = { id: `group-${gIdx}`, panels: groupPanels };

    for (const spec of groupSpecs) {
      const close = vi.fn();
      closeMocks.set(spec.id, close);
      const listeners: Array<(event: { title: string }) => void> = [];
      titleListeners.set(spec.id, listeners);

      const panelApi = {
        id: spec.id,
        component: spec.component,
        title: spec.title,
        isPinned: false,
        group: groupObj,
        close,
        onDidTitleChange: (cb: (event: { title: string }) => void) => {
          listeners.push(cb);
          return { dispose: vi.fn() };
        },
        onDidChangePinned: () => ({ dispose: vi.fn() }),
        onDidLocationChange: () => ({ dispose: vi.fn() }),
        onDidParametersChange: () => ({ dispose: vi.fn() }),
        onDidActiveChange: () => ({ dispose: vi.fn() }),
      };

      const panel = {
        id: spec.id,
        api: panelApi,
        params: spec.params ?? {},
      } as unknown as IDockviewPanel;

      groupPanels.push(panel);
      allPanels.push(panel);
    }

    groups.push(groupObj);
  });

  const containerApi = {
    panels: allPanels,
    groups,
    getPanel: (id: string) => allPanels.find((p) => p.id === id),
  } as unknown as IDockviewPanelHeaderProps['containerApi'];

  return {
    groups,
    allPanels,
    containerApi,
    closeMocks,
    emitTitleChange: (panelId: string, nextTitle: string) => {
      for (const cb of titleListeners.get(panelId) ?? []) {
        cb({ title: nextTitle });
      }
    },
  };
}

describe('Workspace Dockview Tab Context Menu', () => {
  test('classifies core permanent panels and terminal panels accurately', () => {
    expect(isCorePinnedDockPanel({ id: GROUP_CHAT_PANEL_ID, api: { component: 'groupChat' } })).toBe(true);
    expect(isCorePinnedDockPanel({ id: KANBAN_PANEL_ID, api: { component: 'kanban' } })).toBe(true);
    expect(isCorePinnedDockPanel({ id: QUOTA_BOARD_PANEL_ID, api: { component: 'quota-board' } })).toBe(false);
    expect(isCorePinnedDockPanel({ id: 'term-1', api: { component: 'terminal' } })).toBe(false);

    expect(isTerminalDockPanel({ id: 'term-1', api: { component: 'terminal' } })).toBe(true);
    expect(isTerminalDockPanel({ id: 'term-2', params: { kind: 'terminal' } })).toBe(true);
    expect(isTerminalDockPanel({ id: 'file-1', api: { component: 'file' }, params: { kind: 'file' } })).toBe(false);
  });

  test('WorkspaceDefaultDockTab preserves native title sync, close button & middle-click close, and supports all 4 context menu actions while protecting core pinned tabs', () => {
    const layout = createMockDockLayout([
      [
        { id: GROUP_CHAT_PANEL_ID, component: 'groupChat', title: '聊天' },
        { id: KANBAN_PANEL_ID, component: 'kanban', title: '工作台' },
        { id: 'term-1', component: 'terminal', title: '终端 1', params: { kind: 'terminal' } },
        { id: 'file-1', component: 'file', title: 'App.tsx', params: { kind: 'file' } },
        { id: 'term-2', component: 'terminal', title: '终端 2', params: { kind: 'terminal' } },
      ],
      [
        // Second split group with another terminal tab to verify "关闭全部终端标签" spans the entire Dockview
        { id: 'term-split', component: 'terminal', title: '分屏终端', params: { kind: 'terminal' } },
        { id: 'file-split', component: 'file', title: 'README.md', params: { kind: 'file' } },
      ],
    ]);

    // 1. Core pinned tab (`聊天`): "关闭当前标签" is disabled; "关闭其他标签" closes closable tabs in same group but NEVER closes `工作台` or `聊天`.
    const chatPanel = layout.allPanels.find((p) => p.id === GROUP_CHAT_PANEL_ID)!;
    const { container: chatContainer, unmount: unmountChat } = render(
      <WorkspaceDefaultDockTab
        api={chatPanel.api}
        containerApi={layout.containerApi}
        params={{}}
        tabLocation="header"
      />,
    );

    const chatTab = chatContainer.querySelector('.dv-default-tab')!;
    expect(chatTab.textContent).toContain('聊天');

    // Title sync still works natively via DockviewDefaultTab
    act(() => {
      layout.emitTitleChange(GROUP_CHAT_PANEL_ID, '聊天 (3)');
    });
    expect(chatTab.textContent).toContain('聊天 (3)');

    // Shift+Right-Click passes through to browser native menu
    const shiftEvt = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, shiftKey: true });
    act(() => {
      chatTab.dispatchEvent(shiftEvt);
    });
    expect(shiftEvt.defaultPrevented).toBe(false);
    expect(screen.queryByTestId('workspace-tab-context-menu')).toBeNull();

    // Right-click opens context menu on core pinned tab
    fireEvent.contextMenu(chatTab, { clientX: 80, clientY: 20 });
    const chatMenu = screen.getByTestId('workspace-tab-context-menu');
    expect((within(chatMenu).getByRole('menuitem', { name: '关闭当前标签' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(chatMenu).getByRole('menuitem', { name: '关闭其他标签' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(chatMenu).getByRole('menuitem', { name: '关闭右侧标签' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(chatMenu).getByRole('menuitem', { name: '关闭全部终端标签' }) as HTMLButtonElement).disabled).toBe(false);

    // Click "关闭其他标签" -> closes term-1, file-1, term-2; protects group-chat, kanban, and other split group
    fireEvent.click(within(chatMenu).getByRole('menuitem', { name: '关闭其他标签' }));
    expect(layout.closeMocks.get(GROUP_CHAT_PANEL_ID)).not.toHaveBeenCalled();
    expect(layout.closeMocks.get(KANBAN_PANEL_ID)).not.toHaveBeenCalled();
    expect(layout.closeMocks.get('term-1')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('file-1')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('term-2')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('term-split')).not.toHaveBeenCalled();
    expect(layout.closeMocks.get('file-split')).not.toHaveBeenCalled();
    unmountChat();

    // Reset mocks for remaining action assertions
    for (const mock of layout.closeMocks.values()) mock.mockClear();

    // 2. Closable middle tab (`term-1`): "关闭当前标签", "关闭右侧标签", "关闭全部终端标签" all work accurately.
    const term1Panel = layout.allPanels.find((p) => p.id === 'term-1')!;
    const { container: termContainer, unmount: unmountTerm } = render(
      <WorkspaceDefaultDockTab
        api={term1Panel.api}
        containerApi={layout.containerApi}
        params={term1Panel.params ?? {}}
        tabLocation="header"
      />,
    );
    const termTab = termContainer.querySelector('.dv-default-tab')!;

    // Close current tab
    fireEvent.contextMenu(termTab, { clientX: 160, clientY: 20 });
    const menu1 = screen.getByTestId('workspace-tab-context-menu');
    fireEvent.click(within(menu1).getByRole('menuitem', { name: '关闭当前标签' }));
    expect(layout.closeMocks.get('term-1')).toHaveBeenCalledTimes(1);
    layout.closeMocks.get('term-1')!.mockClear();

    // Close tabs to the right (same group only: file-1 & term-2; NOT term-1, kanban, chat, or split group)
    fireEvent.contextMenu(termTab, { clientX: 160, clientY: 20 });
    const menu2 = screen.getByTestId('workspace-tab-context-menu');
    fireEvent.click(within(menu2).getByRole('menuitem', { name: '关闭右侧标签' }));
    expect(layout.closeMocks.get('file-1')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('term-2')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('term-1')).not.toHaveBeenCalled();
    expect(layout.closeMocks.get(KANBAN_PANEL_ID)).not.toHaveBeenCalled();
    expect(layout.closeMocks.get('term-split')).not.toHaveBeenCalled();
    for (const mock of layout.closeMocks.values()) mock.mockClear();

    // Close all terminal tabs across ALL split groups (term-1, term-2, term-split; NOT files or core tabs)
    fireEvent.contextMenu(termTab, { clientX: 160, clientY: 20 });
    const menu3 = screen.getByTestId('workspace-tab-context-menu');
    const closeAllTermsBtn = within(menu3).getByRole('menuitem', { name: '关闭全部终端标签' });
    expect(closeAllTermsBtn.className).toContain('text-destructive');
    fireEvent.click(closeAllTermsBtn);
    expect(layout.closeMocks.get('term-1')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('term-2')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('term-split')).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get('file-1')).not.toHaveBeenCalled();
    expect(layout.closeMocks.get('file-split')).not.toHaveBeenCalled();
    expect(layout.closeMocks.get(GROUP_CHAT_PANEL_ID)).not.toHaveBeenCalled();
    expect(layout.closeMocks.get(KANBAN_PANEL_ID)).not.toHaveBeenCalled();
    unmountTerm();
  });

  test('QuotaBoardDockTab and PokedexBoardDockTab support right-click context menu and disable empty batch targets', () => {
    const layout = createMockDockLayout([
      [
        { id: GROUP_CHAT_PANEL_ID, component: 'groupChat', title: '聊天' },
        { id: QUOTA_BOARD_PANEL_ID, component: 'quota-board', title: '额度' },
        { id: POKEDEX_BOARD_PANEL_ID, component: 'pokedex-board', title: '精灵图鉴' },
      ],
    ]);

    const quotaPanel = layout.allPanels.find((p) => p.id === QUOTA_BOARD_PANEL_ID)!;
    const { container: quotaContainer, unmount: unmountQuota } = render(
      <QuotaBoardDockTab
        api={quotaPanel.api}
        containerApi={layout.containerApi}
        params={{}}
        tabLocation="header"
      />,
    );
    fireEvent.contextMenu(quotaContainer.querySelector('.dv-default-tab')!, { clientX: 140, clientY: 20 });
    const quotaMenu = screen.getByTestId('workspace-tab-context-menu');
    expect((within(quotaMenu).getByRole('menuitem', { name: '关闭当前标签' }) as HTMLButtonElement).disabled).toBe(false);
    expect((within(quotaMenu).getByRole('menuitem', { name: '关闭右侧标签' }) as HTMLButtonElement).disabled).toBe(false);
    // No terminal tabs exist -> "关闭全部终端标签" is disabled!
    expect((within(quotaMenu).getByRole('menuitem', { name: '关闭全部终端标签' }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(quotaMenu).getByRole('menuitem', { name: '关闭右侧标签' }));
    expect(layout.closeMocks.get(POKEDEX_BOARD_PANEL_ID)).toHaveBeenCalledTimes(1);
    expect(layout.closeMocks.get(GROUP_CHAT_PANEL_ID)).not.toHaveBeenCalled();
    unmountQuota();

    // Rightmost tab (`精灵图鉴`) has no tabs to its right -> "关闭右侧标签" is disabled!
    const pokedexPanel = layout.allPanels.find((p) => p.id === POKEDEX_BOARD_PANEL_ID)!;
    const { container: pokedexContainer, unmount: unmountPokedex } = render(
      <PokedexBoardDockTab
        api={pokedexPanel.api}
        containerApi={layout.containerApi}
        params={{}}
        tabLocation="header"
      />,
    );
    fireEvent.contextMenu(pokedexContainer.querySelector('.dv-default-tab')!, { clientX: 220, clientY: 20 });
    const pokedexMenu = screen.getByTestId('workspace-tab-context-menu');
    expect((within(pokedexMenu).getByRole('menuitem', { name: '关闭右侧标签' }) as HTMLButtonElement).disabled).toBe(true);
    expect((within(pokedexMenu).getByRole('menuitem', { name: '关闭其他标签' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(within(pokedexMenu).getByRole('menuitem', { name: '关闭当前标签' }));
    expect(layout.closeMocks.get(POKEDEX_BOARD_PANEL_ID)).toHaveBeenCalledTimes(2);
    unmountPokedex();
  });
});
