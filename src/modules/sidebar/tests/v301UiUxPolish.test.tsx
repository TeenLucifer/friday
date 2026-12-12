import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
if (typeof Element !== 'undefined' && typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = () => undefined;
}

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  '..',
);

const mockQuotaGet = vi.fn();
const mockSetActiveNodeId = vi.fn();
let mockActiveNodeId = 'local';
let mockNodes: Array<{
  id: string;
  displayName: string;
  isLocal: boolean;
  status: 'online' | 'offline';
  platform: string;
}> = [
  { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
  { id: 'win-offline', displayName: 'Win 工作机', isLocal: false, status: 'offline', platform: 'win32' },
];

vi.mock('@/shared/api', async (importOriginal) => {
  const actual = (await importOriginal()) as { api: Record<string, unknown> } & Record<string, unknown>;
  return {
    ...actual,
    api: {
      ...actual.api,
      quota: {
        get: (...args: unknown[]) => mockQuotaGet(...args),
      },
    },
  };
});

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    selfPeerId: 'local',
    nodes: mockNodes,
    onlineNodes: mockNodes.filter((n) => n.isLocal || n.status === 'online'),
    activeNodeId: mockActiveNodeId,
    setActiveNodeId: (nextId: string) => {
      mockActiveNodeId = nextId;
      mockSetActiveNodeId(nextId);
    },
    isNodeOffline: (nodeId?: string | null) => {
      const target = mockNodes.find((n) => n.id === (nodeId || 'local'));
      return Boolean(target && !target.isLocal && target.status !== 'online');
    },
  }),
  isNodeOnline: (node?: { isLocal?: boolean; status?: string } | null) =>
    Boolean(node && (node.isLocal || node.status === 'online')),
  NodeManagerModal: () => null,
  NodePillSwitcher: ({
    selectedNodeId,
    onSelectNode,
    onlineOnly = false,
    testIdPrefix = 'node-pill',
    containerTestId,
  }: {
    selectedNodeId?: string;
    onSelectNode: (nodeId: string) => void;
    onlineOnly?: boolean;
    testIdPrefix?: string;
    containerTestId?: string;
  }) => {
    const visible = onlineOnly
      ? mockNodes.filter((n) => n.isLocal || n.status === 'online')
      : mockNodes;
    return (
      <div role="tablist" data-testid={containerTestId ?? `${testIdPrefix}-switcher`}>
        {visible.map((node) => (
          <button
            key={node.id}
            type="button"
            role="tab"
            data-testid={`${testIdPrefix}-${node.id}`}
            data-node-offline={node.isLocal || node.status === 'online' ? 'false' : 'true'}
            aria-selected={selectedNodeId === node.id}
            onClick={() => onSelectNode(node.id)}
          >
            {node.displayName}
            {!node.isLocal && node.status !== 'online' ? ' 离线' : ''}
          </button>
        ))}
      </div>
    );
  },
}));

vi.mock('@/modules/command-palette/hooks/useFilesSource', () => ({
  useFilesSource: () => [],
}));

vi.mock('@/modules/command-palette/hooks/useBranchesSource', () => ({
  useBranchesSource: () => [],
}));

vi.mock('@/modules/command-palette/hooks/useGitActions', () => ({
  useGitActions: () => ({
    fetch: vi.fn(),
    pull: vi.fn(),
    push: vi.fn(),
    checkout: vi.fn(),
  }),
}));

vi.mock('@/modules/command-palette/context/PaletteOpsContext', () => ({
  usePaletteOps: () => ({
    openFile: vi.fn(),
  }),
}));

vi.mock('@/shared/context/ThemeContext', () => ({
  useTheme: () => ({
    isDarkMode: false,
    toggleDarkMode: vi.fn(),
  }),
}));

import SidebarActivityRail from '@/modules/sidebar/SidebarActivityRail';
import QuotaBoardPanel from '@/modules/sidebar/QuotaBoardPanel';
import { formatQuotaGroupDescription } from '@/modules/sidebar/utils/quotaFormat';
import { resetQuotaStoreForTests } from '@/modules/sidebar/hooks/useQuotaSnapshot';
import { CommandPalette } from '@/modules/command-palette';
import { i18n } from '@/modules/i18n';
import { PokedexPanel } from '@/modules/agents';

describe('v3.0.1 Track 3 UI/UX polish', () => {
  beforeEach(() => {
    resetQuotaStoreForTests();
    mockQuotaGet.mockReset();
    mockSetActiveNodeId.mockReset();
    mockActiveNodeId = 'local';
    mockNodes = [
      { id: 'local', displayName: 'MacBook', isLocal: true, status: 'online', platform: 'darwin' },
      { id: 'win-offline', displayName: 'Win 工作机', isLocal: false, status: 'offline', platform: 'win32' },
    ];
  });

  afterEach(() => {
    cleanup();
  });

  test('index.html and src/index.css meet v3.0.1 metadata, contrast, and transition hygiene', () => {
    const html = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    expect(html).toContain('FRIDAY 3.0 Multi-Agent Workbench');
    expect(html).not.toContain('FRIDAY 2.0');

    const css = fs.readFileSync(path.join(REPO_ROOT, 'src/index.css'), 'utf8');
    expect(css).not.toMatch(/\bbutton,\s*a,\s*input/);
    expect(css).not.toMatch(/\bbody,\s*div,\s*section/);
    expect(css).not.toContain('background-color: rgb(20 20 20) !important');
    expect(css).not.toContain('color: rgb(75 85 99) !important');
    expect(css).toContain('--primary: 221 83% 53%');
    expect(css).toContain('--surface-rail: #0F1013');
    expect(css).toContain('--surface-sidebar: #15171B');
    expect(css).toContain('--surface-chat: #111215');
    expect(css).toContain('--surface-bubble: #1E2026');
    expect(css).toContain('--surface-rail: #ECEEF2');
    expect(css).toContain('--surface-sidebar: #F5F6F9');
    expect(css).toContain('--surface-chat: #FFFFFF');
    expect(css).toContain('--surface-bubble: #F2F4F7');

    const dockCss = fs.readFileSync(
      path.join(REPO_ROOT, 'src/modules/project-workspace/workspaceDock.css'),
      'utf8',
    );
    expect(dockCss).not.toContain('.workspace-dockview-mobile');
    expect(dockCss).toContain('min-width: 104px');
    expect(dockCss).toContain('--dv-tabs-and-actions-container-background-color: var(--surface-chat');
  });

  test('SidebarActivityRail renders permanent bottom theme toggle and settings buttons', () => {
    const onToggleTheme = vi.fn();
    const onOpenSettings = vi.fn();
    const noop = () => undefined;

    const { rerender } = render(
      <SidebarActivityRail
        activeMode="chat"
        sidebarVisible
        activeDockPanel="groupChat"
        isDarkMode={false}
        onSelectMode={noop}
        onNewTerminal={noop}
        onToggleSidebar={noop}
        onToggleTheme={onToggleTheme}
        onOpenSettings={onOpenSettings}
      />,
    );

    const themeBtn = screen.getByTestId('rail-toggle-theme');
    const settingsBtn = screen.getByTestId('rail-open-settings');
    expect(themeBtn.getAttribute('title')).toBe('切换深色模式');
    expect(settingsBtn.getAttribute('title')).toBe('设置');

    fireEvent.click(themeBtn);
    fireEvent.click(settingsBtn);
    expect(onToggleTheme).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    rerender(
      <SidebarActivityRail
        activeMode="chat"
        sidebarVisible
        activeDockPanel="groupChat"
        isDarkMode
        onSelectMode={noop}
        onNewTerminal={noop}
        onToggleSidebar={noop}
        onToggleTheme={onToggleTheme}
        onOpenSettings={onOpenSettings}
      />,
    );
    expect(screen.getByTestId('rail-toggle-theme').getAttribute('title')).toBe('切换浅色模式');
  });

  test('CommandPalette defaults to Chinese and localizes actions and settings tabs cleanly', async () => {
    await i18n.changeLanguage('zh-CN');

    const enCommon = i18n.getResourceBundle('en', 'common') as { commandPalette: Record<string, unknown> };
    const zhCommon = i18n.getResourceBundle('zh-CN', 'common') as { commandPalette?: Record<string, unknown> };
    expect(zhCommon.commandPalette).toBeDefined();
    for (const key of Object.keys(enCommon.commandPalette)) {
      expect(zhCommon.commandPalette?.[key], `zh-CN missing commandPalette.${key}`).toBeDefined();
    }

    render(
      <CommandPalette
        selectedProject={null}
        onStartNewChat={vi.fn()}
        onOpenSettings={vi.fn()}
      />,
    );

    fireEvent.keyDown(document, { key: 'k', metaKey: true });

    await waitFor(() => {
      expect(screen.getByPlaceholderText('输入关键词搜索命令、文件或分支…')).toBeTruthy();
    });
    expect(screen.getByText('新建对话')).toBeTruthy();
    expect(screen.getByText('请先选择一个项目')).toBeTruthy();
    expect(screen.getByText('打开设置')).toBeTruthy();
    expect(screen.getByText('切换深色 / 浅色主题')).toBeTruthy();
    expect(screen.getByText('设置：外观')).toBeTruthy();
    expect(screen.getByText('设置：飞书 IM')).toBeTruthy();
    expect(screen.getByText('设置：关于')).toBeTruthy();
  });

  test('QuotaBoardPanel localizes group descriptions, keeps offline paired nodes visible, stretches cards, and omits duplicate node badges', async () => {
    expect(formatQuotaGroupDescription('Models within this group: Gemini 3 Pro')).toBe(
      '该分组包含模型：Gemini 3 Pro',
    );
    expect(formatQuotaGroupDescription('  ')).toBeNull();

    const nowIso = new Date().toISOString();
    mockQuotaGet.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          queriedAt: nowIso,
          cached: false,
          lowestRemainingPercent: 80,
          items: [
            {
              provider: 'agy',
              displayName: 'AGY',
              nodeId: 'local',
              nodeName: 'MacBook',
              platform: 'darwin',
              status: 'ok',
              groups: [
                {
                  name: 'Gemini Models',
                  description: 'Models within this group: Gemini 4 Neon',
                  windows: [
                    {
                      id: 'agy-5h',
                      label: '5h 额度',
                      remainingPercent: 80,
                      usedPercent: 20,
                      resetAt: null,
                    },
                  ],
                },
              ],
              balances: [],
              lowestRemainingPercent: 80,
              fetchedAt: nowIso,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const { rerender } = render(<QuotaBoardPanel />);

    await waitFor(() => {
      expect(screen.getByTestId('quota-provider-section-agy-local')).toBeTruthy();
    });

    const grid = screen.getByTestId('quota-board-grid');
    expect(grid.className).toContain('items-stretch');
    expect(screen.getByTestId('quota-provider-section-agy-local').className).toContain('h-full');
    expect(screen.queryByTestId('quota-platform-badge-agy-local')).toBeNull();
    expect(screen.getByText('该分组包含模型：Gemini 4 Neon')).toBeTruthy();

    // Offline paired node remains visible in node switcher and renders offline hint when selected.
    const offlineTab = screen.getByTestId('quota-node-filter-win-offline');
    expect(offlineTab.getAttribute('data-node-offline')).toBe('true');
    fireEvent.click(offlineTab);
    rerender(<QuotaBoardPanel />);

    const emptyState = screen.getByTestId('quota-empty-state');
    expect(emptyState.getAttribute('data-node-offline')).toBe('true');
    expect(emptyState.textContent).toContain('已离线');
  });

  test('PokedexPanel uses concise non-truncated search placeholder', () => {
    render(<PokedexPanel />);
    const input = screen.getByTestId('pokedex-search') as HTMLInputElement;
    expect(input.placeholder).toBe('搜索名称 / 属性 / 编号');
    expect(input.placeholder.length).toBeLessThanOrEqual(14);
  });
});
