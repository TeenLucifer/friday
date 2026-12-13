import { describe, expect, test } from 'vitest';

import {
  createTruecolorSgrNormalizer,
  normalizeTruecolorSgr,
  normalizeTruecolorSgrParams,
} from '@/modules/shell/utils/truecolorSgrNormalizer';

describe('truecolorSgrNormalizer', () => {
  test('rewrites 5-segment colon foreground, background, and underline SGR sequences into 6-segment ISO form', () => {
    // Regression baseline: #C0CAF5 (192, 202, 245) was shifted to #CAF500 in xterm 5.5.0
    expect(normalizeTruecolorSgr('\u001b[38:2:192:202:245mhello\u001b[0m')).toBe(
      '\u001b[38:2::192:202:245mhello\u001b[0m',
    );
    expect(normalizeTruecolorSgr('\u001b[48:2:40:42:54mbg\u001b[0m')).toBe(
      '\u001b[48:2::40:42:54mbg\u001b[0m',
    );
    expect(normalizeTruecolorSgr('\u001b[58:2:255:121:198mul\u001b[0m')).toBe(
      '\u001b[58:2::255:121:198mul\u001b[0m',
    );
    // C1 8-bit CSI
    expect(normalizeTruecolorSgr('\u009b38:2:192:202:245mhi')).toBe(
      '\u009b38:2::192:202:245mhi',
    );
  });

  test('preserves double-colon, explicit colorspace, 256-color, semicolon truecolor, and non-SGR CSI untouched', () => {
    const untouchedCases = [
      '\u001b[38:2::192:202:245malready-valid\u001b[0m',
      '\u001b[48:2::40:42:54mbg-valid\u001b[0m',
      '\u001b[58:2::255:121:198mul-valid\u001b[0m',
      '\u001b[38:2:0:192:202:245mexplicit-cs\u001b[0m',
      '\u001b[48:2:1:40:42:54mexplicit-cs-bg\u001b[0m',
      '\u001b[38:5:196m256-colon\u001b[0m',
      '\u001b[48:5:236m256-bg\u001b[0m',
      '\u001b[38;2;192;202;245msemicolon-fg\u001b[0m',
      '\u001b[48;2;40;42;54msemicolon-bg\u001b[0m',
      '\u001b[4:3mundercurl\u001b[0m',
      '\u001b[?2026h\u001b[12;34H\u001b[>4;2m\u001b[?2026l',
      'plain utf-8 text 中文 🚀',
    ];

    for (const input of untouchedCases) {
      expect(normalizeTruecolorSgr(input)).toBe(input);
    }
  });

  test('handles combined bold + fg + bg + undercurl + underline-color in a single SGR sequence', () => {
    const input = '\u001b[1;4:3;38:2:192:202:245;48:2:40:42:54;58:2:255:121:198mDracula\u001b[0m';
    const expected = '\u001b[1;4:3;38:2::192:202:245;48:2::40:42:54;58:2::255:121:198mDracula\u001b[0m';
    expect(normalizeTruecolorSgr(input)).toBe(expected);
  });

  test('streams chunk-split combined bold + fg + bg + underline sequences cleanly across every byte boundary', () => {
    const input = 'pre-\u001b[1;38:2:192:202:245;48:2:40:42:54;58:2:255:121:198mCODE\u001b[0m-post';
    const expected = 'pre-\u001b[1;38:2::192:202:245;48:2::40:42:54;58:2::255:121:198mCODE\u001b[0m-post';

    // 1-byte-at-a-time streaming
    const byteNormalizer = createTruecolorSgrNormalizer();
    let byteOut = '';
    for (const ch of input) {
      byteOut += byteNormalizer.push(ch);
    }
    byteOut += byteNormalizer.flush();
    expect(byteOut).toBe(expected);

    // Every possible 2-chunk split point
    for (let split = 1; split < input.length; split += 1) {
      const n = createTruecolorSgrNormalizer();
      const out = n.push(input.slice(0, split)) + n.push(input.slice(split)) + n.flush();
      expect(out).toBe(expected);
    }
  });

  test('does not corrupt split non-CSI escapes, interrupted CSI sequences, or reconnect resets', () => {
    const normalizer = createTruecolorSgrNormalizer();

    // Split right after ESC before non-CSI `(B` and OSC title
    expect(normalizer.push('A\u001b')).toBe('A');
    expect(normalizer.push('(B\u001b]0;nvim\u0007')).toBe('\u001b(B\u001b]0;nvim\u0007');

    // Consecutive ESC followed by valid 5-segment CSI
    expect(normalizer.push('\u001b\u001b[38:2:192:202:245mX')).toBe('\u001b\u001b[38:2::192:202:245mX');

    // Interrupted CSI flushes verbatim without stalling
    expect(normalizer.push('\u001b[38:2:192\r\nOK')).toBe('\u001b[38:2:192\r\nOK');

    // Reset clears buffered partial CSI on reconnect
    expect(normalizer.push('\u001b[38:2:192')).toBe('');
    normalizer.reset();
    expect(normalizer.push('fresh')).toBe('fresh');
  });

  test('normalizeTruecolorSgrParams leaves private prefixes and malformed parts untouched', () => {
    expect(normalizeTruecolorSgrParams('?38:2:1:2:3')).toBe('?38:2:1:2:3');
    expect(normalizeTruecolorSgrParams('38:2:1:2')).toBe('38:2:1:2');
    expect(normalizeTruecolorSgrParams('38:2::1:2')).toBe('38:2::1:2');
    expect(normalizeTruecolorSgrParams('38:2:1:2:3:4')).toBe('38:2:1:2:3:4');
  });
});
