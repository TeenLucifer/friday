import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import React from 'react';
import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { afterEach, beforeEach, test, vi } from 'vitest';

import { useShellConnection } from '@/modules/shell/hooks/useShellConnection';
import type { Project, ProjectSession } from '@/shared/types';

class FakeSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  static instances: FakeSocket[] = [];

  readyState = FakeSocket.OPEN;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    FakeSocket.instances.push(this);
  }

  send(payload: string) {
    this.sent.push(payload);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  localStorage.setItem('auth-token', 'test-jwt-token');
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

test('external_lock frame exposes transcript summary and retryExternalLock reconnects cleanly', () => {
  const project: Project = {
    projectId: 'workbench',
    path: 'D:/workbench',
    fullPath: 'D:/workbench',
    displayName: 'workbench',
  };
  const session: ProjectSession = {
    id: 'ae6060c0-35f0-49c0-9092-2864d24ff05f',
    __provider: 'agy',
  };

  const terminal = {
    cols: 120,
    rows: 36,
    element: null,
    options: { disableStdin: false },
    write: vi.fn(),
    reset: vi.fn(),
    resize: vi.fn(),
    refresh: vi.fn(),
    scrollToBottom: vi.fn(),
  } as unknown as Terminal;

  const fitAddon = { fit: vi.fn() } as unknown as FitAddon;

  const { result } = renderHook(() => {
    const wsRef = React.useRef<WebSocket | null>(null);
    const terminalRef = React.useRef<Terminal | null>(terminal);
    const fitAddonRef = React.useRef<FitAddon | null>(fitAddon);
    const selectedProjectRef = React.useRef<Project | null | undefined>(project);
    const selectedSessionRef = React.useRef<ProjectSession | null | undefined>(session);
    const initialCommandRef = React.useRef<string | null | undefined>(null);
    const isPlainShellRef = React.useRef(false);
    const bypassPermissionsRef = React.useRef(false);
    const isDarkModeRef = React.useRef(true);
    const onProcessCompleteRef = React.useRef<((code: number) => void) | null>(null);

    return useShellConnection({
      wsRef,
      terminalRef,
      fitAddonRef,
      selectedProjectRef,
      selectedSessionRef,
      initialCommandRef,
      isPlainShellRef,
      bypassPermissionsRef,
      isDarkModeRef,
      onProcessCompleteRef,
      isInitialized: true,
      autoConnect: true,
      isActive: true,
      closeSocket: () => {
        wsRef.current?.close();
        wsRef.current = null;
      },
      clearTerminalScreen: () => {
        terminal.reset();
      },
    });
  });

  assert.equal(FakeSocket.instances.length, 1);
  const firstSocket = FakeSocket.instances[0];

  act(() => {
    firstSocket.onopen?.();
    firstSocket.onmessage?.({
      data: JSON.stringify({
        type: 'external_lock',
        provider: 'agy',
        sessionId: session.id,
        message: '该 AGY 会话当前正在外部进程中运行，暂无法同时接管。',
        title: 'Workbench Session',
        summary: '正在执行外部巡检脚本...',
        lastModifiedAt: '2026-12-03T07:55:00.000Z',
      }),
    });
  });

  assert.deepEqual(result.current.externalLock, {
    provider: 'agy',
    sessionId: session.id,
    message: '该 AGY 会话当前正在外部进程中运行，暂无法同时接管。',
    title: 'Workbench Session',
    summary: '正在执行外部巡检脚本...',
    lastModifiedAt: '2026-12-03T07:55:00.000Z',
  });

  // Retrying clears the external lock overlay and opens a new socket with forceRestart propagated.
  act(() => {
    result.current.retryExternalLock({ forceRestart: true });
  });

  assert.equal(result.current.externalLock, null);
  assert.equal(firstSocket.closed, true);
  assert.equal(FakeSocket.instances.length, 2);

  const secondSocket = FakeSocket.instances[1];
  act(() => {
    secondSocket.onopen?.();
  });

  const initPayload = JSON.parse(secondSocket.sent[0]) as { type: string; forceRestart: boolean; sessionId: string };
  assert.equal(initPayload.type, 'init');
  assert.equal(initPayload.forceRestart, true);
  assert.equal(initPayload.sessionId, session.id);
});
