import type { Terminal } from '@xterm/xterm';

const MULTILINE_RE = /\r|\n/;
const BRACKETED_PASTE_MARKERS = ['\x1b[200~', '\x1b[201~', '\x9b200~', '\x9b201~'] as const;

/** Subset of xterm `Terminal` inspected when deciding whether a paste needs user confirmation. */
export type PasteGuardTerminal = Pick<Terminal, 'modes' | 'options'>;

/** Returns true when clipboard text contains CR or LF line breaks. */
export function isMultilinePasteText(text: string): boolean {
  return MULTILINE_RE.test(text);
}

/**
 * Returns true when text contains C0/DEL/C1 control characters outside normal whitespace
 * (`\t`, `\n`, `\r`). In particular, ESC (`\x1b`) and 8-bit CSI (`\x9b`) could terminate
 * xterm's bracketed paste wrapper (`\x1b[200~...\x1b[201~`) prematurely or inject control keys.
 */
export function hasUnsafePasteControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * Strips bracketed-paste boundary sequences (`\x1b[200~`, `\x1b[201~`, `\x9b200~`, `\x9b201~`,
 * iterated to fixpoint for nested payloads) and any remaining unsafe C0/DEL/C1 control characters
 * outside `\t`, `\n`, `\r` so confirmed pastes can never close xterm's bracket early.
 * Normal text without unsafe control characters is returned unchanged.
 */
export function sanitizeTerminalPasteText(text: string): string {
  if (!hasUnsafePasteControlChars(text)) return text;
  let cleaned = text;
  let previous = '';
  while (cleaned !== previous) {
    previous = cleaned;
    for (const marker of BRACKETED_PASTE_MARKERS) {
      if (cleaned.includes(marker)) {
        cleaned = cleaned.split(marker).join('');
      }
    }
  }
  let result = '';
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code < 0x7f) || code > 0x9f) {
      result += cleaned[i];
    }
  }
  return result;
}

/**
 * Returns true only when xterm currently has bracketed paste mode enabled (`CSI ? 2004 h`)
 * and has not been configured to ignore bracketed paste wrapping.
 */
export function isTerminalBracketedPasteActive(
  terminal: PasteGuardTerminal | null | undefined,
): boolean {
  if (!terminal) return false;
  if (terminal.options?.ignoreBracketedPasteMode === true) return false;
  return terminal.modes?.bracketedPasteMode === true;
}

/**
 * Determines whether pasting `text` into `terminal` requires explicit user confirmation.
 * - Any text containing unsafe control characters (ESC, C1 CSI, C0/DEL controls outside `\t`/`\r`/`\n`)
 *   always requires confirmation so clipboard content cannot prematurely close bracketed paste.
 * - Single-line text without unsafe control characters never requires confirmation.
 * - Safe multiline text bypasses confirmation only when xterm's `bracketedPasteMode` is actively enabled.
 */
export function shouldConfirmTerminalPaste(
  terminal: PasteGuardTerminal | null | undefined,
  text: string,
): boolean {
  if (!text) return false;
  if (hasUnsafePasteControlChars(text)) return true;
  if (!isMultilinePasteText(text)) return false;
  return !isTerminalBracketedPasteActive(terminal);
}
