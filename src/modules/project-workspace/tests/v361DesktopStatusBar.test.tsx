import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import DesktopStatusBar from '@/modules/project-workspace/DesktopStatusBar';
import {
  resolveRuntimeSessionCounts,
  type NodeRuntimeHealthSnapshot,
  type RuntimeHealthCleanupResponse,
} from '@/modules/project-workspace/ResourceHealthPopover';
import { resetQuotaStoreForTests } from '@/modules/sidebar';
import { setCurrentSelfPeerId } from '@/shared/nodeRouting';
import type { ProviderQuotaSnapshot, QuotaProviderId } from '@/shared/types';
import { __resetOverlayStackForTests } from '@/shared/ui/overlayStack';

const LOCAL_NODE_ID = 'node-local-mac';
const REMOTE_NODE_ID = 'node-remote-linux';
const QUOTA_PERCENT_KEY = 'friday:quota:percent-display-mode:v1';

let selectedNodeId = LOCAL_NODE_ID;
let remoteOnline = true;

vi.mock('@/modules/nodes', () => ({
  useNodes: () => ({
    activeNodeId: selectedNodeId,
    selfPeerId: LOCAL_NODE_ID,
    nodes: [
      { id: LOCAL_NODE_ID, isLocal: true, displayName: '工作 Mac', status: 'online' },
      {
        id: REMOTE_NODE_ID,
        isLocal: false,
        displayName: '小新 Linux',
        status: remoteOnline ? 'online' : 'offline',
      },
    ],
  }),
  isNodeOnline: (node?: { isLocal?: boolean; status?: string }) =>
    Boolean(node?.isLocal || node?.status === 'online'),
}));

function makeQuotaItem(
  provider: QuotaProviderId,
  nodeId: string,
  remainingPercent: number,
  resetAt: string | null = new Date(Date.now() + 90 * 60 * 1000).toISOString(),
): ProviderQuotaSnapshot {
  return {
    nodeId,
    nodeName: nodeId === LOCAL_NODE_ID ? '工作 Mac' : '小新 Linux',
    provider,
    displayName: provider === 'claude' ? 'Claude' : provider.toUpperCase(),
    installed: true,
    status: 'ok',
    source: 'live',
    planLabel: 'Pro',
    fetchedAt: new Date().toISOString(),
    lowestRemainingPercent: remainingPercent,
    groups: [
      {
        name: provider.toUpperCase(),
        windows: [
          {
            id: `${provider}-5h`,
            label: '5h 额度',
            windowSeconds: 5 * 3600,
            remainingPercent,
            usedPercent: 100 - remainingPercent,
            resetAt,
          },
        ],
      },
    ],
    balances: [],
  };
}

function makeHealthSnapshot(
  nodeId: string,
  overrides?: Partial<NodeRuntimeHealthSnapshot>,
): NodeRuntimeHealthSnapshot {
  return {
    ok: true,
    nodeId,
    nodeName: nodeId === LOCAL_NODE_ID ? '工作 Mac' : '小新 Linux',
    platform: nodeId === LOCAL_NODE_ID ? 'darwin' : 'linux',
    capturedAt: new Date().toISOString(),
    processMemory: {
      rssBytes: 240 * 1024 * 1024,
      heapUsedBytes: 96 * 1024 * 1024,
      heapTotalBytes: 128 * 1024 * 1024,
      externalBytes: 12 * 1024 * 1024,
    },
    summary: {
      totalPtys: 3,
      activeWsPtys: 1,
      busyPtys: 1,
      orphanPtys: 2,
      totalPtyRssBytes: 310 * 1024 * 1024,
    },
    ptys: [
      {
        ptyKey: 'pty-orphan-1',
        pid: 41001,
        rssBytes: 128 * 1024 * 1024,
        provider: 'codex',
        agentId: 'eng-1',
        agentName: '工程 1 号',
        taskId: 'task-1',
        sessionId: 'sess-1',
        cwd: '/tmp/proj',
        hasActiveWs: false,
        wsCount: 0,
        busy: false,
        hasDraft: false,
        isOrphan: true,
        idleMs: 25 * 60 * 1000,
        protected: false,
        protectedReason: null,
      },
      {
        ptyKey: 'pty-orphan-busy',
        pid: 41002,
        rssBytes: 100 * 1024 * 1024,
        provider: 'claude',
        agentId: 'eng-2',
        agentName: '工程 2 号',
        taskId: 'task-2',
        sessionId: 'sess-2',
        cwd: '/tmp/proj',
        hasActiveWs: false,
        wsCount: 0,
        busy: true,
        hasDraft: false,
        isOrphan: true,
        idleMs: 120_000,
        protected: false,
        protectedReason: null,
      },
      {
        ptyKey: 'pty-friday-coord',
        pid: 41003,
        rssBytes: 82 * 1024 * 1024,
        provider: 'agy',
        agentId: '_friday',
        agentName: '代欧奇希斯',
        taskId: '_friday',
        sessionId: 'sess-coord',
        cwd: '/tmp/proj',
        hasActiveWs: true,
        wsCount: 1,
        busy: false,
        hasDraft: false,
        isOrphan: false,
        idleMs: 10_000,
        protected: true,
        protectedReason: '主控协调会话受保护',
      },
    ],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('v3.6.1 Wave 2: DesktopStatusBar + QuotaStatusPopover + ResourceHealthPopover', () => {
  const fetchCalls: Array<{ url: string; method: string; headers?: Record<string, string>; body?: string }> = [];
  let quotaItems: ProviderQuotaSnapshot[];
  let healthSnap: NodeRuntimeHealthSnapshot;
  let cleanupResponder: (body: Record<string, unknown>) => RuntimeHealthCleanupResponse;

  beforeEach(() => {
    selectedNodeId = LOCAL_NODE_ID;
    remoteOnline = true;
    setCurrentSelfPeerId(LOCAL_NODE_ID);
    localStorage.removeItem(QUOTA_PERCENT_KEY);
    resetQuotaStoreForTests();
    __resetOverlayStackForTests();
    fetchCalls.length = 0;

    quotaItems = [
      makeQuotaItem('codex', LOCAL_NODE_ID, 8),
      makeQuotaItem('agy', LOCAL_NODE_ID, 64),
      makeQuotaItem('claude', LOCAL_NODE_ID, 15),
      makeQuotaItem('gemini', LOCAL_NODE_ID, 92),
    ];
    healthSnap = makeHealthSnapshot(LOCAL_NODE_ID);
    cleanupResponder = (reqBody) => {
      const cleanedKeys = reqBody.mode === 'selected' && Array.isArray(reqBody.ptyKeys)
        ? (reqBody.ptyKeys as string[])
        : ['pty-orphan-1'];
      const remainingPtys = healthSnap.ptys.filter((p) => !cleanedKeys.includes(p.ptyKey));
      healthSnap = makeHealthSnapshot(selectedNodeId, {
        summary: {
          totalPtys: remainingPtys.length,
          activeWsPtys: 1,
          busyPtys: 1,
          orphanPtys: remainingPtys.filter((p) => p.isOrphan).length,
          totalPtyRssBytes: 182 * 1024 * 1024,
        },
        ptys: remainingPtys,
      });
      return {
        ok: true,
        nodeId: selectedNodeId,
        terminated: cleanedKeys,
        skipped: reqBody.mode === 'orphans' ? [{ ptyKey: 'pty-orphan-busy', reason: 'busy' }] : [],
        snapshot: healthSnap,
      };
    };

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      fetchCalls.push({
        url,
        method,
        headers: init?.headers as Record<string, string> | undefined,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      if (url.includes('/api/quota')) {
        return jsonResponse({
          nodeId: selectedNodeId,
          scope: 'local',
          queriedAt: new Date().toISOString(),
          lowestRemainingPercent: 8,
          stale: false,
          items: quotaItems,
        });
      }
      if (url.includes('/api/nodes/local/runtime-health/cleanup-ptys') && method === 'POST') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return jsonResponse(cleanupResponder(parsed));
      }
      if (url.includes('/api/nodes/local/runtime-health')) {
        return jsonResponse(healthSnap);
      }
      return jsonResponse({ ok: false, error: 'Not found' }, 404);
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.removeItem(QUOTA_PERCENT_KEY);
    resetQuotaStoreForTests();
    __resetOverlayStackForTests();
    setCurrentSelfPeerId('');
  });

  test('renders compact quota pills with narrow +N collapse, honors used % preference with remaining tone, opens QuotaStatusPopover with Escape focus-return, and has zero node switcher', async () => {
    localStorage.setItem(QUOTA_PERCENT_KEY, 'used');
    const onOpenQuotaBoard = vi.fn();

    render(<DesktopStatusBar onOpenQuotaBoard={onOpenQuotaBoard} maxVisibleQuotaPills={2} />);

    // Narrow viewport budget=2 folds 4 providers into 2 pills + `+2` overflow badge.
    const codexPill = await screen.findByTestId('desktop-status-bar-quota-pill-codex');
    // Codex remaining=8% -> used=92%, severity tone still critical (<10% remaining)!
    expect(codexPill.textContent).toContain('Codex');
    expect(codexPill.textContent).toContain('92%');
    expect(codexPill.getAttribute('data-tone')).toBe('critical');
    expect(screen.getByTestId('desktop-status-bar-quota-pill-agy').textContent).toContain('36%');
    expect(screen.getByTestId('desktop-status-bar-quota-overflow').textContent).toBe('+2');

    // Redline: zero secondary machine switcher anywhere in status bar or popovers.
    expect(screen.queryByTestId('quota-board-node-switcher')).toBeNull();

    // Open QuotaStatusPopover -> shows progress bars, reset countdown, mode badge, and opens full QuotaBoard.
    const quotaTrigger = screen.getByTestId('desktop-status-bar-quota-trigger');
    const focusSpy = vi.spyOn(quotaTrigger, 'focus');
    fireEvent.click(quotaTrigger);

    const popover = screen.getByTestId('quota-status-popover');
    expect(popover.getAttribute('data-overlay-managed')).toBe('true');
    expect(within(popover).getByTestId('quota-status-popover-mode-badge').textContent).toBe('已用 %');
    expect(within(popover).getByTestId('quota-status-pct-codex-codex-5h').textContent).toBe('92%');
    expect(within(popover).getByTestId('quota-status-bar-codex-codex-5h').getAttribute('data-tone')).toBe('critical');
    expect(within(popover).getByTestId('quota-status-reset-codex-codex-5h').textContent).toMatch(/1h\d\dm/);

    // Escape closes popover via overlayStack and returns focus with preventScroll: true.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('quota-status-popover')).toBeNull();
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

    // Re-open and click "打开完整额度管理".
    fireEvent.click(quotaTrigger);
    fireEvent.click(screen.getByTestId('quota-status-popover-open-board'));
    expect(onOpenQuotaBoard).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('quota-status-popover')).toBeNull();
  });

  test('displays orphan PTY count & RSS memory, executes safe orphan cleanup with anti-kill skipped notice, and switches mutually exclusively with quota popover', async () => {
    render(<DesktopStatusBar />);

    const orphanBadge = await screen.findByTestId('desktop-status-bar-orphan-badge');
    expect(orphanBadge.textContent).toContain('孤儿 2');
    expect(screen.getByTestId('desktop-status-bar-health-trigger').textContent).toContain('PTY 3');
    expect(screen.getByTestId('desktop-status-bar-health-trigger').textContent).toContain('240 MB');

    // Open quota popover first, then open health popover -> quota popover closes automatically.
    fireEvent.click(screen.getByTestId('desktop-status-bar-quota-trigger'));
    expect(screen.getByTestId('quota-status-popover')).toBeTruthy();

    const healthTrigger = screen.getByTestId('desktop-status-bar-health-trigger');
    fireEvent.click(healthTrigger);
    expect(screen.queryByTestId('quota-status-popover')).toBeNull();

    const healthPopover = screen.getByTestId('resource-health-popover');
    expect(healthPopover.getAttribute('data-overlay-managed')).toBe('true');
    expect(within(healthPopover).getByTestId('resource-health-rss').textContent).toBe('240 MB');
    expect(within(healthPopover).getByTestId('resource-health-orphan-tag-pty-orphan-1')).toBeTruthy();
    // Protected coordinator PTY must NOT expose a clean button.
    expect(within(healthPopover).queryByTestId('resource-health-clean-pty-pty-friday-coord')).toBeNull();
    // Busy orphan PTY must NOT expose a single clean button.
    expect(within(healthPopover).queryByTestId('resource-health-clean-pty-pty-orphan-busy')).toBeNull();
    // Safe idle orphan PTY exposes a single clean button.
    expect(within(healthPopover).getByTestId('resource-health-clean-pty-pty-orphan-1')).toBeTruthy();

    // Trigger one-click safe orphan cleanup -> surfaces both terminated count and anti-kill skipped reason.
    fireEvent.click(within(healthPopover).getByTestId('resource-health-cleanup-orphans-btn'));
    const notice = await within(healthPopover).findByTestId('resource-health-cleanup-notice');
    expect(notice.textContent).toContain('已安全清理 1 个无主终端');
    expect(notice.textContent).toContain('运行忙中 1');
    expect(within(healthPopover).queryByTestId('resource-health-pty-pty-orphan-1')).toBeNull();

    const cleanupCall = fetchCalls.find((c) => c.url.includes('/cleanup-ptys'));
    expect(cleanupCall?.method).toBe('POST');
    expect(JSON.parse(cleanupCall?.body ?? '{}')).toEqual({ mode: 'orphans' });
    expect(cleanupCall?.headers?.['X-Friday-Target-Node']).toBe(LOCAL_NODE_ID);
  });

  test('routes runtime-health requests through remote proxy on node switch and resets cleanly when node is offline', async () => {
    const view = render(<DesktopStatusBar />);
    await screen.findByTestId('desktop-status-bar-orphan-badge');

    // Switch to online remote node -> uses /api/nodes/:peerId/proxy prefix & target header.
    selectedNodeId = REMOTE_NODE_ID;
    quotaItems = [makeQuotaItem('codex', REMOTE_NODE_ID, 77)];
    healthSnap = makeHealthSnapshot(REMOTE_NODE_ID, {
      summary: { totalPtys: 1, activeWsPtys: 1, busyPtys: 0, orphanPtys: 0, totalPtyRssBytes: 64 * 1024 * 1024 },
      ptys: [makeHealthSnapshot(REMOTE_NODE_ID).ptys[2]],
    });
    fetchCalls.length = 0;

    view.rerender(<DesktopStatusBar />);
    await waitFor(() =>
      expect(
        fetchCalls.some(
          (c) =>
            c.url === `/api/nodes/${REMOTE_NODE_ID}/proxy/api/nodes/local/runtime-health`
            && c.headers?.['X-Friday-Target-Node'] === REMOTE_NODE_ID,
        ),
      ).toBe(true),
    );
    expect(screen.queryByTestId('desktop-status-bar-orphan-badge')).toBeNull();

    // Mark remote node offline -> displays offline guard in bar and popover without firing extra polls.
    remoteOnline = false;
    fetchCalls.length = 0;
    view.rerender(<DesktopStatusBar />);
    expect(screen.getByTestId('desktop-status-bar-health-trigger').textContent).toContain('节点离线');
    fireEvent.click(screen.getByTestId('desktop-status-bar-health-trigger'));
    expect(screen.getByTestId('resource-health-offline')).toBeTruthy();
    expect(fetchCalls.length).toBe(0);
  });

  test('R2: aborting an in-flight cleanup on node switch A -> B -> A releases cleaning lock cleanly without getting stuck', async () => {
    let cleanupAborted = false;
    let blockFirstCleanup = true;
    const baseFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.includes('/cleanup-ptys') && method === 'POST' && blockFirstCleanup) {
        blockFirstCleanup = false;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            cleanupAborted = true;
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }
      return baseFetch(input, init);
    }));

    const view = render(<DesktopStatusBar />);
    await screen.findByTestId('desktop-status-bar-orphan-badge');

    // Open health popover on node A and start an in-flight orphan cleanup.
    fireEvent.click(screen.getByTestId('desktop-status-bar-health-trigger'));
    const cleanupBtn = screen.getByTestId('resource-health-cleanup-orphans-btn') as HTMLButtonElement;
    fireEvent.click(cleanupBtn);
    await waitFor(() => expect(cleanupBtn.disabled).toBe(true));

    // Switch A -> B mid-flight (aborts cleanup request) and then switch back B -> A.
    selectedNodeId = REMOTE_NODE_ID;
    view.rerender(<DesktopStatusBar />);
    await waitFor(() => expect(cleanupAborted).toBe(true));

    selectedNodeId = LOCAL_NODE_ID;
    view.rerender(<DesktopStatusBar />);
    await screen.findByTestId('desktop-status-bar-orphan-badge');

    // Re-open health popover on A -> cleanup button MUST NOT be permanently stuck disabled!
    fireEvent.click(screen.getByTestId('desktop-status-bar-health-trigger'));
    const cleanupBtnAfterReturn = screen.getByTestId('resource-health-cleanup-orphans-btn') as HTMLButtonElement;
    await waitFor(() => expect(cleanupBtnAfterReturn.disabled).toBe(false));
    fireEvent.click(cleanupBtnAfterReturn);
    const notice = await screen.findByTestId('resource-health-cleanup-notice');
    expect(notice.textContent).toContain('已安全清理 1 个无主终端');
  });

  test('v3.7.1: displays on-demand headless background runners cleanly alongside interactive PTYs without exposing manual PTY clean on headless rows', async () => {
    healthSnap = makeHealthSnapshot(LOCAL_NODE_ID, {
      summary: {
        totalPtys: 3,
        activeWsPtys: 1,
        busyPtys: 1,
        orphanPtys: 0,
        totalPtyRssBytes: 190 * 1024 * 1024,
        headlessRunners: 2,
      },
      ptys: [
        {
          ptyKey: 'headless:claude:eng-1',
          pid: 51001,
          rssBytes: 64 * 1024 * 1024,
          provider: 'claude',
          agentId: 'eng-1',
          agentName: '工程 1 号',
          taskId: 'eng-1',
          sessionId: 'sess-hl-1',
          cwd: '/tmp/friday',
          hasActiveWs: false,
          wsCount: 0,
          busy: true,
          hasDraft: false,
          isOrphan: false,
          idleMs: 0,
          protected: false,
          protectedReason: null,
          runtimeMode: 'headless',
        },
        {
          ptyKey: 'headless:codex:eng-2',
          pid: 51002,
          rssBytes: 56 * 1024 * 1024,
          provider: 'codex',
          agentId: 'eng-2',
          agentName: '工程 2 号',
          taskId: 'eng-2',
          sessionId: 'sess-hl-2',
          cwd: '/tmp/friday',
          hasActiveWs: false,
          wsCount: 0,
          busy: false,
          hasDraft: false,
          isOrphan: false,
          idleMs: 65_000,
          protected: false,
          protectedReason: null,
          runtimeMode: 'headless',
        },
        {
          ptyKey: 'pty:agy:mew',
          pid: 51003,
          rssBytes: 70 * 1024 * 1024,
          provider: 'agy',
          agentId: 'mew',
          agentName: '梦幻',
          taskId: 'mew',
          sessionId: 'sess-pty-1',
          cwd: '/tmp/friday',
          hasActiveWs: true,
          wsCount: 1,
          busy: false,
          hasDraft: false,
          isOrphan: false,
          idleMs: 5_000,
          protected: false,
          protectedReason: null,
          runtimeMode: 'pty',
        },
      ],
    });

    expect(resolveRuntimeSessionCounts(healthSnap)).toEqual({ ptyCount: 1, headlessCount: 2 });

    render(<DesktopStatusBar />);

    const headlessBadge = await screen.findByTestId('desktop-status-bar-headless-count');
    expect(headlessBadge.textContent).toContain('后台 2');
    expect(screen.getByTestId('desktop-status-bar-health-trigger').textContent).toContain('PTY 1');

    fireEvent.click(screen.getByTestId('desktop-status-bar-health-trigger'));
    const popover = screen.getByTestId('resource-health-popover');
    expect(within(popover).getByTestId('resource-health-headless-summary').textContent).toContain('2 后台');
    expect(within(popover).getByTestId('resource-health-mode-tag-headless:claude:eng-1').textContent).toBe('后台');
    expect(within(popover).getByTestId('resource-health-mode-tag-pty:agy:mew').textContent).toBe('终端');
    expect(within(popover).queryByTestId('resource-health-clean-pty-headless:codex:eng-2')).toBeNull();
  });
});
