import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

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
  throw new Error(`Timed out waiting for message. Received: ${JSON.stringify(ws.messages, (key, value) => key === 'content' ? undefined : value)}`);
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

async function withTestEditor(
  t: TestContext,
  run: (ctx: {
    ws: ReturnType<typeof createFakeWs>;
    bridge: EditorSyncBridge;
    syncSessionId: string;
    rpc: NvimRpcClient;
    a: string;
    b: string;
  }) => Promise<void>,
  initArgs: string[] = [],
) {
  if (!hasRealNvim()) return t.skip('nvim binary not available in test environment');

  // The workspace policy forbids os.tmpdir() on Windows and Linux.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.cwd(), '.friday-block-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = path.join(root, 'A.md');
  const b = path.join(root, '中文 B.md');
  fs.writeFileSync(a, 'one\ntwo\n');
  fs.writeFileSync(b, 'other\n');
  const syncSessionId = `block_${process.pid}_${Date.now()}`;
  const service = createEditorSyncService({ workbenchRoot: root });
  const { ipcAddress, supportsLivePreview } = await service.prepareSession({ syncSessionId, filePath: a });
  assert.equal(supportsLivePreview, true);
  assert.ok(ipcAddress);
  const proc = spawn('nvim', ['--headless', '-u', 'NONE', '-i', 'NONE', '-n', ...initArgs, '--listen', ipcAddress, a],
    { cwd: root, stdio: 'ignore' });
  const bridge = new EditorSyncBridge({ service });
  const ws = createFakeWs();
  let driver: NvimRpcClient | undefined;
  try {
    handleEditorSyncWebSocketConnection(ws as never, bridge);
    ws.emit('message', JSON.stringify({ type: 'attach', syncSessionId }));
    await waitForMessage(ws, (m) => m.type === 'status' && m.state === 'connected');
    const rpc = await NvimRpcClient.connect(ipcAddress, {
      onNotification: () => undefined, onClose: () => undefined,
    });
    driver = rpc;
    await run({ ws, bridge, syncSessionId, rpc, a, b });
  } finally {
    ws.emit('close');
    bridge.disposeAll();
    driver?.notify('nvim_command', ['qa!']);
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => proc.kill(), 1500);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    driver?.close();
  }
}

test('Neovim waiting for a key preserves the dirty window, even if blocking starts after the mode probe', async (t) => {
  await withTestEditor(t, async ({ ws, bridge, syncSessionId, rpc, a, b }) => {
    const sendJump = (filePath: string, rev: string) =>
      ws.emit('message', JSON.stringify({ type: 'jump', filePath, rev, line: 0 }));
    const input = async (keys: string, blocking: boolean) => {
      await rpc.request('nvim_input', [keys]);
      for (let i = 0; i < 100; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const mode = await rpc.request('nvim_get_mode') as { mode: string; blocking: boolean };
        if (mode.blocking === blocking && mode.mode === (keys.startsWith('<Esc>') ? 'n' : 'v')) return;
      }
      assert.fail('test Neovim did not reach expected mode');
    };
    await rpc.request('nvim_exec_lua', [
      "vim.api.nvim_buf_set_lines(0,0,1,false,{'draft'}); vim.api.nvim_win_set_cursor(0,{2,0})", [],
    ]);
    await waitForMessage(ws, (m) => m.type === 'cursor' && m.modified && m.line === 2);
    await input('v', false);
    sendJump(a, 'visual');
    await waitForMessage(ws, (m) => m.type === 'jumped' && m.rev === 'visual');
    await input('g', true);

    let race = false;
    let luaSent = 0;
    const request = NvimRpcClient.prototype.request;
    t.mock.method(NvimRpcClient.prototype, 'request', async function (this: NvimRpcClient, method: string, params?: unknown[], timeout?: number) {
      if (this !== rpc && method === 'nvim_exec_lua') luaSent++;
      const result = await request.call(this, method, params, timeout);
      if (this !== rpc && method === 'nvim_get_mode' && race) {
        race = false;
        await input('vg', true);
      }
      return result;
    });
    for (const rev of ['already-blocked', 'race']) {
      race = rev === 'race';
      sendJump(b, rev);
      const error = await waitForMessage(ws, (m) => m.type === 'error' && m.rev === rev);
      assert.equal(error.type, 'error');
      assert.equal(error.code, 'JUMP_BLOCKED');
      assert.match(error.message, /Esc/);
      assert.equal(error.filePath, a);
      assert.equal(error.line, 2);
      assert.equal(error.modified, true);
      assert.equal(luaSent, rev === 'race' ? 1 : 0);
      assert.equal((await rpc.request('nvim_get_mode') as { blocking: boolean }).blocking, true);
      ws.messages.length = 0;
      await input('<Esc><Esc>', false);
      // An RPC on the original channel drains any previously queued Lua.
      await bridge.refresh(syncSessionId, a);
      if (rev === 'race') {
        await waitForMessage(ws, (m) => m.type === 'cursor' && m.filePath === a && m.modified);
      }
      assert.equal(await rpc.request('nvim_eval', ['expand("%:t")']), 'A.md');
      assert.equal(await rpc.request('nvim_eval', ['&modified']), 1);
      assert.equal(await rpc.request('nvim_eval', ['getline(1)']), 'draft');
      assert.equal(ws.messages.some((m) => m.type === 'cursor' && m.filePath === b), false);
      luaSent = 0;
    }
    // A request that expired in the WS queue must not execute even after Esc.
    const stale = await bridge.jump(syncSessionId, { filePath: b, line: 1, receivedAt: Date.now() - 10_000 });
    assert.ok(!stale.ok && stale.code === 'JUMP_BLOCKED');
    assert.equal(luaSent, 0);
    sendJump(b, 'retry');
    await waitForMessage(ws, (m) => m.type === 'jumped' && m.rev === 'retry');
    sendJump(a, 'return');
    await waitForMessage(ws, (m) => m.type === 'jumped' && m.rev === 'return');
    assert.equal(await rpc.request('nvim_eval', ['getline(1)']), 'draft');
    assert.equal(fs.readFileSync(a, 'utf8'), 'one\ntwo\n');
    assert.equal(fs.readFileSync(b, 'utf8'), 'other\n');
    assert.equal(ws.messages.some((m) => m.type === 'status' && m.state === 'disconnected'), false);
  });
});

// Hide the optional event even on older installations. All edits and events still
// run in the real headless editor, including undo and redo with no cursor movement.
test('Neovim without BufModifiedSet attaches and reports dirty transitions and saves', async (t) => {
  const mask = `
    local exists = vim.fn.exists
    vim.fn.exists = function(key)
      if key == '##BufModifiedSet' then return 0 end
      return exists(key)
    end
    local create = vim.api.nvim_create_autocmd
    vim.api.nvim_create_autocmd = function(events, opts)
      if events == 'BufModifiedSet' or (type(events) == 'table' and vim.tbl_contains(events, 'BufModifiedSet')) then
        error('Invalid event: BufModifiedSet')
      end
      return create(events, opts)
    end
  `;
  await withTestEditor(t, async ({ ws, rpc, a }) => {
    for (const [keys, modified] of [['rX', true], ['u', false], ['<C-r>', true]] as const) {
      ws.messages.length = 0;
      await rpc.request('nvim_input', [keys]);
      await waitForMessage(ws, (m) => m.type === 'modified' && m.filePath === a && m.modified === modified);
      assert.equal(ws.messages.some((m) => m.type === 'saved'), false);
    }
    ws.messages.length = 0;
    await rpc.request('nvim_command', ['write']);
    await waitForMessage(ws, (m) => m.type === 'saved' && m.filePath === a && !m.modified);
    assert.match(fs.readFileSync(a, 'utf8'), /^Xne/);
    ws.messages.length = 0;
    await rpc.request('nvim_input', ['it']);
    await waitForMessage(ws, (m) => m.type === 'modified' && m.filePath === a && m.modified);
    await rpc.request('nvim_input', ['ext<Esc>']);
    await waitForMessage(ws, (m) => m.type === 'cursor' && m.filePath === a && m.modified);
    await rpc.request('nvim_command', ['setlocal nomodified']);
    await waitForMessage(ws, (m) => m.type === 'modified' && m.filePath === a && !m.modified);
    assert.deepEqual(ws.messages.filter((m) => m.type === 'modified').map((m) => m.modified), [true, false]);
    assert.equal(ws.messages.some((m) => m.type === 'saved' || (m.type === 'status' && m.state === 'disconnected')), false);
  }, ['--cmd', 'lua ' + mask.replace(/\s+/g, ' ')]);
});

function subscribe(ws: ReturnType<typeof createFakeWs>, subscriptionId: string, filePath: string) {
  ws.emit('message', JSON.stringify({ type: 'preview-subscribe', subscriptionId, filePath }));
}

function unsubscribe(ws: ReturnType<typeof createFakeWs>, subscriptionId: string) {
  ws.emit('message', JSON.stringify({ type: 'preview-unsubscribe', subscriptionId }));
}

test('Markdown preview is targeted, debounced, read-only and follows dirty state and disk refresh', async (t) => {
  await withTestEditor(t, async ({ ws, rpc, a, b, syncSessionId, bridge }) => {
    const other = createFakeWs();
    handleEditorSyncWebSocketConnection(other as never, bridge);
    other.emit('message', JSON.stringify({ type: 'attach', syncSessionId }));
    await waitForMessage(other, (m) => m.type === 'status' && m.state === 'connected');
    const edit = (text: string) => rpc.request('nvim_buf_set_lines', [0, 0, -1, true, [text]]);
    await edit('草稿');
    subscribe(ws, 'first', a);
    const first = await waitForMessage(ws, (m) => m.type === 'preview');
    assert.equal(first.type, 'preview');
    assert.equal(first.filePath, a);
    assert.equal(first.subscriptionId, 'first');
    assert.equal(first.content, '草稿');
    assert.equal(first.modified, true);
    assert.ok(Number.isSafeInteger(first.changedtick));
    ws.messages.length = 0;
    for (const text of ['# 草稿1', '# 草稿2', '# 内容 😀']) {
      await edit(text);
      await new Promise((resolve) => setTimeout(resolve, 55));
    }
    assert.equal(ws.messages.some((m) => m.type === 'preview'), false);
    const final = await waitForMessage(ws, (m) => m.type === 'preview');
    assert.equal(final.type, 'preview');
    assert.equal(final.content, '# 内容 😀');
    assert.ok(final.changedtick > first.changedtick);
    assert.equal(ws.messages.filter((m) => m.type === 'preview').length, 1);
    assert.equal(other.messages.some((m) => m.type === 'preview'), false);
    assert.equal(fs.readFileSync(a, 'utf8'), 'one\ntwo\n');
    const position = await rpc.request('nvim_win_get_cursor', [0]);
    fs.writeFileSync(a + '.new', 'outside replacement\n');
    fs.renameSync(a + '.new', a);
    assert.equal(await bridge.refresh(syncSessionId, a), false);
    subscribe(other, 'first', a);
    await waitForMessage(other, (m) => m.type === 'preview' && m.content === '# 内容 😀' && m.modified);
    assert.deepEqual(await rpc.request('nvim_win_get_cursor', [0]), position);
    unsubscribe(ws, 'first');
    ws.messages.length = 0;
    await rpc.request('nvim_command', ['write!']);
    await waitForMessage(other, (m) => m.type === 'preview' && !m.modified && m.content === '# 内容 😀');
    fs.writeFileSync(a + '.new', 'reloaded\ntext\n');
    fs.renameSync(a + '.new', a);
    assert.equal(await bridge.refresh(syncSessionId, a), true);
    await waitForMessage(other, (m) => m.type === 'preview' && !m.modified && m.content === 'reloaded\ntext');
    assert.equal(ws.messages.some((m) => m.type === 'preview'), false);
    await edit('never send after switching buffers');
    ws.emit('message', JSON.stringify({ type: 'jump', rev: 42, filePath: b }));
    await waitForMessage(ws, (m) => m.type === 'jumped' && m.rev === 42);
    await waitForMessage(other, (m) => m.type === 'preview-error' && m.code === 'PREVIEW_NOT_CURRENT');
    await edit('other buffer');
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(other.messages.some((m) => m.type === 'preview' && m.content.includes('buffer')), false);
    other.emit('close');
  });
});

test('Markdown preview enforces identity, UTF-8 byte cap and subscription lifetime', async (t) => {
  await withTestEditor(t, async ({ ws, rpc, a, b }) => {
    const error = (id: string, code: string) => waitForMessage(ws,
      (m) => m.type === 'preview-error' && m.subscriptionId === id && m.code === code);
    subscribe(ws, 'non-md', a + 'x');
    await error('non-md', 'PREVIEW_INVALID_PATH');
    subscribe(ws, 'outside', path.join(path.dirname(a), '..', 'other.md'));
    await error('outside', 'PREVIEW_INVALID_PATH');
    subscribe(ws, 'other', b);
    await error('other', 'PREVIEW_NOT_CURRENT');
    assert.equal(ws.messages.some((m) => m.type === 'preview'), false);
    const write = (bytes: number) => rpc.request('nvim_exec_lua', [
      "vim.api.nvim_buf_set_lines(0,0,-1,true,{string.rep('a',...) .. '中'})", [bytes - 3],
    ]);
    await write(1024 * 1024 + 1);
    subscribe(ws, 'old', a);
    subscribe(ws, 'new', a);
    unsubscribe(ws, 'old');
    const large = await error('new', 'PREVIEW_TOO_LARGE');
    assert.ok(large.type === 'preview-error' && Number.isSafeInteger(large.changedtick));
    assert.equal(ws.messages.some((m) => 'subscriptionId' in m && m.subscriptionId === 'old'), false);
    assert.equal(ws.messages.some((m) => m.type === 'preview'), false);
    await write(1024 * 1024);
    const exact = await waitForMessage(ws, (m) => m.type === 'preview');
    assert.equal(exact.type, 'preview');
    assert.equal(exact.subscriptionId, 'new');
    assert.equal(Buffer.byteLength(exact.content), 1024 * 1024);
    ws.messages.length = 0;
    await rpc.request('nvim_buf_set_lines', [0, 0, -1, true, ['']]);
    await waitForMessage(ws, (m) => m.type === 'preview' && m.content === '');
    ws.messages.length = 0;
    await write(8);
    ws.emit('message', JSON.stringify({ type: 'detach' }));
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.equal(ws.messages.some((m) => m.type === 'preview' || m.type === 'preview-error'), false);
  });
});

test('Markdown preview tracks insert mode, undo and redo, and rejects redirected symlinks', async (t) => {
  await withTestEditor(t, async ({ ws, rpc, a, b }) => {
    const alias = path.join(path.dirname(a), 'draft.MD');
    if (process.platform !== 'win32') fs.symlinkSync(a, alias);
    subscribe(ws, 'typing', process.platform === 'win32' ? a : alias);
    const expectText = async (text: string, modified: boolean) => {
      await waitForMessage(ws, (m) => m.type === 'preview' && m.content === text && m.modified === modified);
      ws.messages.length = 0;
    };
    await expectText('one\ntwo', false);
    await rpc.request('nvim_input', ['iabc']);
    await expectText('abcone\ntwo', true);
    await rpc.request('nvim_input', ['<Esc>u']);
    await expectText('one\ntwo', false);
    await rpc.request('nvim_input', ['<C-r>']);
    await expectText('abcone\ntwo', true);
    if (process.platform !== 'win32') {
      fs.unlinkSync(alias);
      fs.symlinkSync(b, alias);
      await rpc.request('nvim_input', ['u']);
      await waitForMessage(ws, (m) => m.type === 'preview-error' && m.code === 'PREVIEW_INVALID_PATH');
      assert.equal(ws.messages.some((m) => m.type === 'preview'), false);
    }
  });
});
