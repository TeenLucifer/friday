const ESC = '\u001b';
const CSI_C1 = '\u009b';
const MAX_PENDING_CSI_BYTES = 256;
const STANDARD_SGR_PARAMS_REGEX = /^[0-9:;]*$/;
const DIGITS_ONLY_REGEX = /^\d+$/;

function isCsiParamByte(code: number): boolean {
  return code >= 0x30 && code <= 0x3f;
}

function isCsiIntermediateByte(code: number): boolean {
  return code >= 0x20 && code <= 0x2f;
}

function isCsiFinalByte(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

/**
 * Rewrites ONLY 5-segment colon truecolor SGR sub-parameters (`38:2:R:G:B`, `48:2:R:G:B`,
 * `58:2:R:G:B`) into the ISO-8613-6 6-segment form (`38:2::R:G:B`, `48:2::R:G:B`, `58:2::R:G:B`)
 * so `@xterm/xterm@5.5.0` does not misinterpret `R` as the colorspace ID and shift RGB channels.
 *
 * Preserves:
 * - Already valid 6-segment empty-colorspace (`38:2::R:G:B`) and explicit-colorspace (`38:2:0:R:G:B`)
 * - 256-color colon (`38:5:N`) and semicolon (`38;5;N`) forms
 * - Semicolon truecolor (`38;2;R;G;B`) and all other SGR codes (bold, undercurl `4:3`, etc.)
 */
export function normalizeTruecolorSgrParams(rawParams: string): string {
  if (!rawParams.includes(':') || !STANDARD_SGR_PARAMS_REGEX.test(rawParams)) {
    return rawParams;
  }

  let changed = false;
  const parts = rawParams.split(';');
  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx];
    if (!part.includes(':')) continue;
    const sub = part.split(':');
    if (
      sub.length === 5
      && (sub[0] === '38' || sub[0] === '48' || sub[0] === '58')
      && sub[1] === '2'
      && DIGITS_ONLY_REGEX.test(sub[2])
      && DIGITS_ONLY_REGEX.test(sub[3])
      && DIGITS_ONLY_REGEX.test(sub[4])
    ) {
      parts[idx] = `${sub[0]}:2::${sub[2]}:${sub[3]}:${sub[4]}`;
      changed = true;
    }
  }

  return changed ? parts.join(';') : rawParams;
}

export type TruecolorSgrNormalizer = {
  /** Processes a streaming terminal output chunk, buffering any incomplete trailing CSI sequence. */
  push(chunk: string): string;
  /** Emits and clears any buffered trailing bytes (e.g. on stream end). */
  flush(): string;
  /** Discards buffered state on reconnect, replay reset, or unmount. */
  reset(): void;
};

/**
 * Creates a per-connection stateful streaming normalizer for 5-segment colon truecolor SGR sequences.
 * Safely handles CSI sequences split across arbitrary WebSocket / PTY frame boundaries.
 */
export function createTruecolorSgrNormalizer(): TruecolorSgrNormalizer {
  let pending = '';

  const push = (chunk: string): string => {
    if (!chunk) return '';
    const input = pending ? `${pending}${chunk}` : chunk;
    pending = '';

    if (!input.includes(ESC) && !input.includes(CSI_C1)) {
      return input;
    }

    let out = '';
    let i = 0;
    const len = input.length;

    while (i < len) {
      const escIdx = input.indexOf(ESC, i);
      const c1Idx = input.indexOf(CSI_C1, i);
      let startIdx = -1;
      if (escIdx !== -1 && c1Idx !== -1) {
        startIdx = Math.min(escIdx, c1Idx);
      } else if (escIdx !== -1) {
        startIdx = escIdx;
      } else {
        startIdx = c1Idx;
      }

      if (startIdx === -1) {
        out += input.slice(i);
        break;
      }

      if (startIdx > i) {
        out += input.slice(i, startIdx);
      }

      let paramStart: number;
      let prefix: string;

      if (input[startIdx] === ESC) {
        if (startIdx + 1 >= len) {
          pending = ESC;
          break;
        }
        if (input[startIdx + 1] !== '[') {
          out += ESC;
          i = startIdx + 1;
          continue;
        }
        prefix = '\u001b[';
        paramStart = startIdx + 2;
      } else {
        prefix = CSI_C1;
        paramStart = startIdx + 1;
      }

      let j = paramStart;
      while (j < len && isCsiParamByte(input.charCodeAt(j))) {
        j += 1;
      }
      const paramEnd = j;
      while (j < len && isCsiIntermediateByte(input.charCodeAt(j))) {
        j += 1;
      }
      const interEnd = j;

      if (j >= len) {
        const tail = input.slice(startIdx);
        if (tail.length <= MAX_PENDING_CSI_BYTES) {
          pending = tail;
        } else {
          out += tail;
        }
        break;
      }

      const finalCode = input.charCodeAt(j);
      if (isCsiFinalByte(finalCode)) {
        if (finalCode === 0x6d && paramEnd === interEnd) {
          const rawParams = input.slice(paramStart, paramEnd);
          const normalized = normalizeTruecolorSgrParams(rawParams);
          out += `${prefix}${normalized}m`;
        } else {
          out += input.slice(startIdx, j + 1);
        }
        i = j + 1;
      } else {
        // Interrupted/malformed CSI: emit prefix & bytes up to interrupting byte verbatim.
        out += input.slice(startIdx, j);
        i = j;
      }
    }

    return out;
  };

  const flush = (): string => {
    const tail = pending;
    pending = '';
    return tail;
  };

  const reset = (): void => {
    pending = '';
  };

  return { push, flush, reset };
}

/** Stateless convenience wrapper for normalizing a complete terminal output buffer. */
export function normalizeTruecolorSgr(text: string): string {
  if (!text) return '';
  const normalizer = createTruecolorSgrNormalizer();
  return normalizer.push(text) + normalizer.flush();
}
