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
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for message. Received: ${JSON.stringify(ws.messages)}`);
}

async function feedKeysAndSettle(rpc: NvimRpcClient, keys: string): Promise<void> {
  const escaped = await rpc.request('nvim_replace_termcodes', [keys, true, false, true]);
  await rpc.request('nvim_feedkeys', [escaped, 'nx', false]);
}

test('editor-sync WS read-selection: mousemodel=extend, v/V/^V + CJK + reversed + <0.10 fallback + out-of-root guard', async (t) => {
  if (!hasRealNvim()) {
    t.skip('nvim binary not available in test environment');
    return;
  }

  const tmpBase = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'friday-nvim-sel-')));
  const workbenchRoot = path.join(tmpBase, 'workbench');
  const outsideDir = path.join(tmpBase, 'outside');
  fs.mkdirSync(workbenchRoot, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const sampleFile = path.join(workbenchRoot, 'sample.txt');
  const outsideFile = path.join(outsideDir, 'secret.txt');
  fs.writeFileSync(
    sampleFile,
    [
      'export NIGHTLY_PYPI_SUFFIX=dev',
      'alpha beta gamma',
      '你好世界测试行',
      '1234567890',
      'abcdefghij',
    ].join('\n') + '\n',
    'utf8',
  );
  fs.writeFileSync(outsideFile, 'TOP_SECRET_CREDENTIAL_VALUE\n', 'utf8');

  const syncSessionId = `sel_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const ipcAddress =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\friday-nvim-${syncSessionId}`
      : `/tmp/friday-nvim-${syncSessionId}.sock`;

  const service = createEditorSyncService({
    workbenchRoot,
    homeDir: tmpBase,
    probeBinary: async (bin) =>
      bin === 'nvim' ? { installed: true, version: '0.12.7' } : { installed: false },
  });
  await service.prepareSession({ syncSessionId, filePath: sampleFile, line: 1 });

  // Launch headless Neovim explicitly starting with popup_setpos to verify attach overrides it to extend.
  const nvimProc: ChildProcess = spawn(
    'nvim',
    ['--headless', '-u', 'NONE', '--noplugin', '--cmd', 'set mousemodel=popup_setpos', '--listen', ipcAddress, sampleFile],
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

    // Unattached WS read-selection must degrade cleanly without crashing or hanging.
    ws.emit('message', JSON.stringify({ type: 'read-selection', requestId: 'pre-attach' }));
    const preAttach = await waitForMessage(
      ws,
      (m) => m.type === 'selection-result' && m.requestId === 'pre-attach',
    );
    assert.deepEqual(preAttach, {
      type: 'selection-result',
      requestId: 'pre-attach',
      active: false,
      mode: 'n',
      text: '',
    });

    // Invalid empty requestId returns clean INVALID_REQUEST_ID error.
    ws.emit('message', JSON.stringify({ type: 'read-selection', requestId: '   ' }));
    const invalidErr = await waitForMessage(ws, (m) => m.type === 'error' && m.code === 'INVALID_REQUEST_ID');
    assert.equal(invalidErr.type, 'error');

    // Attach to real Neovim instance.
    ws.emit('message', JSON.stringify({ type: 'attach', syncSessionId, filePath: sampleFile }));
    await waitForMessage(ws, (m) => m.type === 'status' && m.state === 'connected' && m.editor === 'nvim');

    helperRpc = await NvimRpcClient.connect(ipcAddress, {
      connectTimeoutMs: 3000,
      onNotification: () => undefined,
      onClose: () => undefined,
    });

    // 1. Attach hook MUST enforce mousemodel=extend so Neovim's built-in PopUp never overlaps FRIDAY's menu.
    const mouseModel = await helperRpc.request('nvim_get_option_value', ['mousemodel', {}]);
    assert.equal(mouseModel, 'extend');

    // Seed unnamed register to prove read-selection never mutates registers.
    await helperRpc.request('nvim_exec_lua', ['vim.fn.setreg(\'"\', "KEEP_REGISTER")', []]);

    // 2. Normal mode -> active: false.
    ws.emit('message', JSON.stringify({ type: 'read-selection', requestId: 'normal-1' }));
    const normalRes = await waitForMessage(
      ws,
      (m) => m.type === 'selection-result' && m.requestId === 'normal-1',
    );
    assert.deepEqual(normalRes, {
      type: 'selection-result',
      requestId: 'normal-1',
      active: false,
      mode: 'n',
      text: '',
    });

    // 3. Characterwise Visual (`v`) selecting "NIGHTLY_PYPI_SUFFIX" on line 1 (cols 8..26, 1-based).
    await helperRpc.request('nvim_win_set_cursor', [0, [1, 7]]);
    await feedKeysAndSettle(helperRpc, 'v18l');

    ws.emit('message', JSON.stringify({ type: 'read-selection', requestId: 'vis-char-1' }));
    const visCharWs = await waitForMessage(
      ws,
      (m) => m.type === 'selection-result' && m.requestId === 'vis-char-1',
    );
    assert.deepEqual(visCharWs, {
      type: 'selection-result',
      requestId: 'vis-char-1',
      active: true,
      mode: 'v',
      text: 'NIGHTLY_PYPI_SUFFIX',
    });

    // Same selection via <0.10 fallback path must match native getregion byte-for-byte.
    const visCharFallback = await bridge.readSelection(syncSessionId, { forceFallback: true });
    assert.deepEqual(visCharFallback, {
      active: true,
      mode: 'v',
      text: 'NIGHTLY_PYPI_SUFFIX',
    });

    // Reading selection MUST keep Neovim in Visual mode and keep registers untouched.
    const modeAfterRead = await helperRpc.request('nvim_get_mode', []) as { mode: string };
    assert.equal(modeAfterRead.mode, 'v');
    const regAfterRead = await helperRpc.request('nvim_exec_lua', ['return vim.fn.getreg(\'"\')', []]);
    assert.equal(regAfterRead, 'KEEP_REGISTER');

    // 4. Reversed multi-byte CJK characterwise selection on line 3 ("你好世界测试行" -> select "好世界").
    await feedKeysAndSettle(helperRpc, '<Esc>');
    // Start at '界' (byte offset 9, 0-based) and move left 2 chars to '好' (byte offset 3).
    await helperRpc.request('nvim_win_set_cursor', [0, [3, 9]]);
    await feedKeysAndSettle(helperRpc, 'v2h');
    const cjkNative = await bridge.readSelection(syncSessionId);
    const cjkFallback = await bridge.readSelection(syncSessionId, { forceFallback: true });
    assert.deepEqual(cjkNative, { active: true, mode: 'v', text: '好世界' });
    assert.deepEqual(cjkFallback, cjkNative);

    // 5. Multi-line characterwise selection across lines 2..3 ("beta gamma\n你好").
    await feedKeysAndSettle(helperRpc, '<Esc>');
    await helperRpc.request('nvim_win_set_cursor', [0, [2, 6]]);
    await feedKeysAndSettle(helperRpc, 'vj0l');
    const multiNative = await bridge.readSelection(syncSessionId);
    const multiFallback = await bridge.readSelection(syncSessionId, { forceFallback: true });
    assert.deepEqual(multiNative, { active: true, mode: 'v', text: 'beta gamma\n你好' });
    assert.deepEqual(multiFallback, multiNative);

    // 6. Linewise Visual (`V`) across lines 2..3.
    await feedKeysAndSettle(helperRpc, '<Esc>');
    await helperRpc.request('nvim_win_set_cursor', [0, [2, 0]]);
    await feedKeysAndSettle(helperRpc, 'Vj');
    const lineNative = await bridge.readSelection(syncSessionId);
    const lineFallback = await bridge.readSelection(syncSessionId, { forceFallback: true });
    assert.deepEqual(lineNative, { active: true, mode: 'V', text: 'alpha beta gamma\n你好世界测试行' });
    assert.deepEqual(lineFallback, lineNative);

    // 7. Blockwise Visual (`^V`) across lines 4..5 cols 2..4 ("234\nbcd").
    await feedKeysAndSettle(helperRpc, '<Esc>');
    await helperRpc.request('nvim_win_set_cursor', [0, [4, 1]]);
    await feedKeysAndSettle(helperRpc, '<C-v>j2l');
    const blockNative = await bridge.readSelection(syncSessionId);
    const blockFallback = await bridge.readSelection(syncSessionId, { forceFallback: true });
    assert.deepEqual(blockNative, { active: true, mode: '\x16', text: '234\nbcd' });
    assert.deepEqual(blockFallback, blockNative);

    // 8. Exclusive selection mode (`set selection=exclusive`) matches on both paths.
    await feedKeysAndSettle(helperRpc, '<Esc>');
    await helperRpc.request('nvim_set_option_value', ['selection', 'exclusive', {}]);
    await helperRpc.request('nvim_win_set_cursor', [0, [4, 1]]);
    await feedKeysAndSettle(helperRpc, 'v3l');
    const exclNative = await bridge.readSelection(syncSessionId);
    const exclFallback = await bridge.readSelection(syncSessionId, { forceFallback: true });
    assert.deepEqual(exclNative, { active: true, mode: 'v', text: '234' });
    assert.deepEqual(exclFallback, exclNative);
    await helperRpc.request('nvim_set_option_value', ['selection', 'inclusive', {}]);

    // 9. Security boundary: out-of-root buffer must NEVER expose selection text via read-selection.
    await feedKeysAndSettle(helperRpc, '<Esc>');
    await helperRpc.request('nvim_exec_lua', [
      'local p = ...; local b = vim.fn.bufadd(p); vim.fn.bufload(b); vim.api.nvim_set_current_buf(b)',
      [outsideFile],
    ]);
    await helperRpc.request('nvim_win_set_cursor', [0, [1, 0]]);
    await feedKeysAndSettle(helperRpc, 'V');
    const outsideSelection = await bridge.readSelection(syncSessionId);
    assert.deepEqual(outsideSelection, { active: false, mode: 'n', text: '' });
  } finally {
    helperRpc?.close();
    bridge.disposeAll();
    if (!nvimProc.killed) {
      nvimProc.kill('SIGKILL');
    }
    fs.rmSync(tmpBase, { recursive: true, force: true });
    if (process.platform !== 'win32') {
      fs.rmSync(ipcAddress, { force: true });
    }
  }
});
