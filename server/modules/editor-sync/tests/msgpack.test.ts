import assert from 'node:assert/strict';
import test from 'node:test';

import {
  encodeMsgpack,
  isMsgpackExt,
  MsgpackDecoder,
  type MsgpackExt,
} from '@/modules/editor-sync/msgpack.js';

test('msgpack encodes and decodes primitives, UTF-8, nested structures, and Neovim ext handles', () => {
  const extHandle: MsgpackExt = {
    __msgpackExt: true,
    type: 0,
    data: Buffer.from([0x01]),
  };
  const longText = '中文路径与表情🚀'.repeat(40);
  const sample = [
    0,
    42,
    'nvim_exec_lua',
    [
      null,
      true,
      false,
      -1,
      -32,
      -128,
      -32768,
      -100000,
      127,
      255,
      65535,
      100000,
      3.14159,
      'hello',
      longText,
      Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      extHandle,
      { file: '/tmp/目录 B/说明.md', line: 12, modified: true },
    ],
  ];

  const wire = encodeMsgpack(sample);
  const decoder = new MsgpackDecoder();
  const decoded = decoder.push(wire);
  assert.equal(decoded.length, 1);

  const root = decoded[0] as unknown[];
  assert.equal(root[0], 0);
  assert.equal(root[1], 42);
  assert.equal(root[2], 'nvim_exec_lua');
  const args = root[3] as unknown[];
  assert.equal(args[0], null);
  assert.equal(args[1], true);
  assert.equal(args[2], false);
  assert.equal(args[3], -1);
  assert.equal(args[4], -32);
  assert.equal(args[5], -128);
  assert.equal(args[6], -32768);
  assert.equal(args[7], -100000);
  assert.equal(args[8], 127);
  assert.equal(args[9], 255);
  assert.equal(args[10], 65535);
  assert.equal(args[11], 100000);
  assert.ok(Math.abs((args[12] as number) - 3.14159) < 1e-6);
  assert.equal(args[13], 'hello');
  assert.equal(args[14], longText);
  assert.deepEqual(args[15], Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  assert.equal(isMsgpackExt(args[16]), true);
  assert.deepEqual(args[17], { file: '/tmp/目录 B/说明.md', line: 12, modified: true });
});

test('MsgpackDecoder handles 1-byte streaming chunks and multiple concatenated frames', () => {
  const frame1 = [2, 'friday_editor_event', ['CursorMoved', '/tmp/a.md', 5, false]];
  const frame2 = [2, 'friday_editor_event', ['BufModifiedSet', '/tmp/a.md', 5, true]];
  const combined = Buffer.concat([encodeMsgpack(frame1), encodeMsgpack(frame2)]);

  const decoder = new MsgpackDecoder();
  const received: unknown[] = [];
  for (let i = 0; i < combined.length; i += 1) {
    received.push(...decoder.push(combined.subarray(i, i + 1)));
  }

  assert.deepEqual(received, [frame1, frame2]);
});
