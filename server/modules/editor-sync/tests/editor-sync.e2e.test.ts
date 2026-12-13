import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { WebSocket } from 'ws';

import {
  EditorSyncBridge,
  NvimRpcClient,
  createEditorSyncService,
  handleEditorSyncWebSocketConnection,
  type EditorSyncServerMessage,
} from '@/modules/editor-sync/index.js';

function hasRealNvim(): boolean {
  try {
    execFileSync('nvim', ['--version'], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

function createFakeWs() {
  const ws = new EventEmitter() as EventEmitter & {
    readyState: number;
    messages: EditorSyncServerMessage[];
    send: (raw: string) => void;
  };
  ws.readyState = WebSocket.OPEN;
  ws.messages = [];
  ws.send = (raw: string) => {
    ws.messages.push(JSON.parse(raw) as EditorSyncServerMessage);
  };
  return ws;
}

async function waitForMessage(
  ws: ReturnType<typeof createFakeWs>,
  predicate: (msg: EditorSyncServerMessage) => boolean,
  timeoutMs = 5000,
): Promise<EditorSyncServerMessage> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const matched = ws.messages.find(predicate);
    if (matched) return matched;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for message. Received: ${JSON.stringify(ws.messages)}`);
}

test('real Neovim E2E: bidirectional jump, CursorMoved, edit->u->redo->:w BufModifiedSet, dirty buffer switch, CJK+space path, out-of-root drop, vim fallback, and exit', async (t) => {
  if (!hasRealNvim()) {
    t.skip('nvim binary not available in test environment');
    return;
  }

  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-nvim-e2e-')));
  const workbenchRoot = path.join(tmpBase, 'workbench');
  const outsideDir = path.join(tmpBase, 'outside');
  const cjkDir = path.join(workbenchRoot, '目录 B');
  fs.mkdirSync(cjkDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const fileA = path.join(workbenchRoot, 'AGENTS.md');
  const fileB = path.join(cjkDir, '同名 文件.md');
  const outsideFile = path.join(outsideDir, 'secret.md');

  const initialLines = Array.from({ length: 15 }, (_, idx) => `Line ${idx + 1}: hello friday`);
  fs.writeFileSync(fileA, `${initialLines.join('\n')}\n`, 'utf8');
  fs.writeFileSync(fileB, '第一行\n第二行\n第三行 目标\n第四行\n', 'utf8');
  fs.writeFileSync(outsideFile, 'outside secret content\n', 'utf8');

  const syncSessionId = `e2e_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const ipcAddress =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\friday-nvim-${syncSessionId}`
      : `/tmp/friday-nvim-${syncSessionId}.sock`;

  const service = createEditorSyncService({
    workbenchRoot,
    homeDir: tmpBase,
    probeBinary: async (bin) =>
      bin === 'nvim' ? { installed: true, version: '0.12.7' } : { installed: true, version: '9.1' },
  });
  const prepared = await service.prepareSession({
    syncSessionId,
    filePath: fileA,
    line: 1,
  });
  assert.equal(prepared.editor, 'nvim');
  assert.equal(prepared.ipcAddress, ipcAddress);

  // Spawn isolated headless real Neovim listening on the prepared IPC socket.
  const nvimProc: ChildProcess = spawn(
    'nvim',
    ['--headless', '-u', 'NONE', '--noplugin', '--listen', ipcAddress, fileA],
    { cwd: workbenchRoot, stdio: 'ignore' },
  );

  const bridge = new EditorSyncBridge({
    service,
    connectRetryIntervalMs: 50,
    connectMaxWaitMs: 6000,
  });

  const ws = createFakeWs();
  let helperRpc: NvimRpcClient | null = null;

  try {
    handleEditorSyncWebSocketConnection(ws as never, bridge);
    ws.emit('message', JSON.stringify({ type: 'attach', syncSessionId, filePath: fileA }));

    await waitForMessage(ws, (m) => m.type === 'status' && m.state === 'connected' && m.editor === 'nvim');
    await waitForMessage(ws, (m) => m.type === 'cursor' && m.filePath === fileA && m.line === 1);

    // Connect a separate test-driver RPC client to simulate user keystrokes inside Neovim.
    helperRpc = await NvimRpcClient.connect(ipcAddress, {
      onNotification: () => undefined,
      onClose: () => undefined,
    });

    // 1. Preview -> Neovim jump to line 5
    ws.messages.length = 0;
    ws.emit('message', JSON.stringify({ type: 'jump', filePath: fileA, line: 5, origin: 'preview', rev: 'r1' }));
    const jumped = await waitForMessage(ws, (m) => m.type === 'cursor' && m.filePath === fileA && m.line === 5);
    assert.equal(jumped.type, 'cursor');
    assert.equal(jumped.origin, 'preview');

    // 2. Neovim -> Preview CursorMoved to line 11
    ws.messages.length = 0;
    await helperRpc.request('nvim_input', ['11G']);
    const moved = await waitForMessage(
      ws,
      (m) => m.type === 'cursor' && m.filePath === fileA && m.line === 11 && m.origin === 'editor',
    );
    assert.equal(moved.type, 'cursor');
    assert.equal(moved.modified, false);

    // 3. Same-line edit -> undo -> redo -> :w BufModifiedSet 4-state contract (bypassing line dedup!)
    ws.messages.length = 0;
    await helperRpc.request('nvim_input', ['rX']);
    const dirtyEvt = await waitForMessage(
      ws,
      (m) => m.type === 'modified' && m.filePath === fileA && m.line === 11 && m.modified === true,
    );
    assert.equal(dirtyEvt.type, 'modified');
    const revBeforeSave = dirtyEvt.fileRev;
    assert.ok(revBeforeSave);

    ws.messages.length = 0;
    await helperRpc.request('nvim_input', ['u']);
    const undoCleanEvt = await waitForMessage(
      ws,
      (m) => m.type === 'modified' && m.filePath === fileA && m.line === 11 && m.modified === false,
    );
    assert.equal(undoCleanEvt.type, 'modified');
    assert.equal(undoCleanEvt.fileRev, revBeforeSave);
    assert.equal(ws.messages.some((m) => m.type === 'saved'), false, 'undo must not emit a fake saved event');

    ws.messages.length = 0;
    await helperRpc.request('nvim_input', ['<C-r>']);
    await waitForMessage(
      ws,
      (m) => m.type === 'modified' && m.filePath === fileA && m.line === 11 && m.modified === true,
    );

    ws.messages.length = 0;
    await helperRpc.request('nvim_command', ['write']);
    const savedEvt = await waitForMessage(
      ws,
      (m) => m.type === 'saved' && m.filePath === fileA && m.modified === false,
    );
    assert.equal(savedEvt.type, 'saved');
    assert.ok(savedEvt.fileRev);

    // Watch refresh: ordinary write, atomic replacement, wrong file, and no cursor movement.
    const external = (label: string) => initialLines.map((line) => label + line).join('\n') + '\n';
    fs.writeFileSync(fileA, external('external-'));
    assert.equal(await bridge.refresh(syncSessionId, fileB), false);
    assert.equal(await bridge.refresh(syncSessionId, outsideFile), false);
    assert.equal(await bridge.refresh(syncSessionId, fileA), true);
    assert.match(String(await helperRpc.request('nvim_get_current_line')), /^external-Line 11/);
    fs.writeFileSync(fileA + '.tmp', external('atomic-'));
    fs.renameSync(fileA + '.tmp', fileA);
    ws.emit('message', JSON.stringify({ type: 'refresh', filePath: fileA }));
    for (let attempt = 0; attempt < 60; attempt++) {
      if (String(await helperRpc.request('nvim_get_current_line')).startsWith('atomic-')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(String(await helperRpc.request('nvim_get_current_line')), /^atomic-Line 11/);

    // 4. Dirty buffer protection when switching to a Chinese + spaces path via jump
    await helperRpc.request('nvim_input', ['rZ']);
    await waitForMessage(ws, (m) => m.type === 'modified' && m.filePath === fileA && m.modified === true);

    fs.writeFileSync(fileA, external('newer-'));
    assert.equal(await bridge.refresh(syncSessionId, fileA), false);
    assert.match(String(await helperRpc.request('nvim_get_current_line')), /^Ztomic-Line 11/);
    assert.equal(fs.readFileSync(fileA, 'utf8'), external('newer-'));

    ws.messages.length = 0;
    ws.emit('message', JSON.stringify({ type: 'jump', filePath: fileB, line: 3, origin: 'preview', rev: 'r2' }));
    const switched = await waitForMessage(ws, (m) => m.type === 'cursor' && m.filePath === fileB && m.line === 3);
    assert.equal(switched.type, 'cursor');
    assert.equal(switched.modified, false);

    // Verify original AGENTS.md buffer is STILL dirty in memory (not lost or overwritten!).
    const fileABufModified = await helperRpc.request('nvim_exec_lua', [
      'local b = vim.fn.bufnr(...); return b ~= -1 and vim.bo[b].modified',
      [fileA],
    ]);
    assert.equal(fileABufModified, true, 'dirty buffer must be preserved via hidden=true when jumping to another file');

    // Tree navigation without an explicit line must restore both cursor and edits.
    ws.messages.length = 0;
    ws.emit('message', JSON.stringify({ type: 'jump', filePath: fileA, line: 0, rev: 3 }));
    const restored = await waitForMessage(ws, (m) => m.type === 'jumped' && m.rev === 3);
    assert.deepEqual(restored, { type: 'jumped', rev: 3, filePath: fileA, line: 11 });
    assert.equal(await helperRpc.request('nvim_eval', ['&modified']), 1);
    assert.match(String(await helperRpc.request('nvim_get_current_line')), /^Z/);

    ws.emit('message', JSON.stringify({ type: 'jump', filePath: fileB, line: 2, rev: 4 }));
    ws.emit('message', JSON.stringify({ type: 'jump', filePath: fileA, line: 99, rev: 5 }));
    await waitForMessage(ws, (m) => m.type === 'jumped' && m.rev === 5);
    assert.deepEqual(ws.messages.filter((m) => m.type === 'jumped').map((m) => m.line), [11, 2, 15]);
    assert.equal(await helperRpc.request('nvim_eval', ['&modified']), 1);

    // 5. Security: out-of-root file opened inside Neovim is silently ignored (never leaked to WS),
    //    and browser jump to out-of-root file returns PATH_OUTSIDE_ROOT error.
    ws.messages.length = 0;
    ws.emit('message', JSON.stringify({ type: 'jump', filePath: outsideFile, line: 1, origin: 'preview' }));
    const forbiddenErr = await waitForMessage(ws, (m) => m.type === 'error' && m.code === 'PATH_OUTSIDE_ROOT');
    assert.equal(forbiddenErr.type, 'error');

    ws.messages.length = 0;
    await helperRpc.request('nvim_exec_lua', [
      'local b = vim.fn.bufadd(...); vim.fn.bufload(b); vim.api.nvim_set_current_buf(b); vim.api.nvim_win_set_cursor(0, {1, 0})',
      [outsideFile],
    ]);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      ws.messages.some((m) => 'filePath' in m && m.filePath === outsideFile),
      false,
      'out-of-root file events must be silently dropped',
    );

    // 6. Clean exit (:qa!) reports status exited
    ws.messages.length = 0;
    helperRpc.notify('nvim_command', ['qa!']);
    await waitForMessage(ws, (m) => m.type === 'status' && m.state === 'exited' && m.editor === 'nvim');

    // 7. Vim graceful fallback attach on WS
    const vimSvc = createEditorSyncService({
      workbenchRoot,
      homeDir: tmpBase,
      probeBinary: async (bin) => (bin === 'vim' ? { installed: true, version: '9.1' } : { installed: false }),
    });
    await vimSvc.prepareSession({ syncSessionId: 'vim_fallback_1', filePath: fileA, line: 2 });
    const vimBridge = new EditorSyncBridge({ service: vimSvc });
    const vimWs = createFakeWs();
    handleEditorSyncWebSocketConnection(vimWs as never, vimBridge);
    vimWs.emit('message', JSON.stringify({ type: 'attach', syncSessionId: 'vim_fallback_1' }));
    assert.deepEqual(vimWs.messages[0], { type: 'status', state: 'connected', editor: 'vim' });
    vimWs.emit('message', JSON.stringify({ type: 'jump', filePath: fileA, line: 4, origin: 'preview' }));
    await waitForMessage(vimWs, (m) => m.type === 'error' && m.code === 'EDITOR_NOT_SUPPORTED');
    vimWs.emit('close');
    vimBridge.disposeAll();
  } finally {
    helperRpc?.close();
    ws.emit('close');
    bridge.disposeAll();
    if (!nvimProc.killed) {
      nvimProc.kill('SIGKILL');
    }
    try {
      fs.unlinkSync(ipcAddress);
    } catch {
      // Already cleaned up.
    }
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
