/**
 * Safe LaTeX math preprocessor for group chat Markdown messages.
 *
 * Responsibilities:
 * 1. Strictly skip fenced code blocks (``` / ~~~) and inline code spans (`...`) verbatim.
 * 2. Normalize standard LaTeX delimiters: `\[...\]` -> display `$$...$$` and `\(...\)` -> `$...$`.
 * 3. Promote standalone/single-line `$$...$$` into fenced display math so `remark-math` renders
 *    `.katex-display` consistently.
 * 4. Validate single-dollar `$...$` spans and escape ordinary non-math `$` (currency like `$10`,
 *    shell variables like `$PATH` / `$(PODNAME)` / `${VAR}`, and spaced `$ a $`) to `\$` so
 *    `remark-math` never falsely pairs them into math formulas.
 */

const CJK_OR_FULLWIDTH_PUNCT_RE = /[\u3400-\u9fff\uf900-\ufaff，。；：！？、（）【】《》「」『』]/;
const LATEX_TEXT_CMD_RE = /\\(?:text|mathrm|mathbf|mathit|mathsf|mathtt|operatorname|mbox)\s*\{[^{}]*\}/g;
const SHELL_VAR_PREFIX_RE = /^[A-Z_][A-Z0-9_]*[\s/:=,-]*$/;
const SHELL_SUB_PREFIX_RE = /^(?:\([A-Za-z0-9_.:/\-\s]+\)|\{[A-Za-z0-9_.:/\-+]+\})[\s/:=,-]*$/;
const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && text[k] === '\\'; k -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isValidInlineMath(inner: string, charAfterClosing: string): boolean {
  if (!inner) return false;
  if (inner.includes('\n') || inner.includes('\r')) return false;
  // Pandoc/GitHub rule: opening `$` cannot be followed by whitespace, closing `$` cannot be preceded by whitespace.
  if (/^\s/.test(inner) || /\s$/.test(inner)) return false;
  // Closing `$` followed immediately by an ASCII digit strongly indicates currency (e.g. `$10-$20`, `从$10到$20`).
  if (charAfterClosing && /^[0-9]$/.test(charAfterClosing)) return false;

  // Reject bare CJK prose/punctuation outside explicit LaTeX text commands (`\text{...}`).
  const withoutTextCommands = inner.replace(LATEX_TEXT_CMD_RE, '');
  if (CJK_OR_FULLWIDTH_PUNCT_RE.test(withoutTextCommands)) return false;

  // Reject shell variables / command substitutions paired across adjacent `$` (e.g. `$PATH:$HOME`, `$(PODNAME)/$(HOST)`, `${FOO}/${BAR}`).
  if (
    charAfterClosing
    && /^[A-Za-z_({]$/.test(charAfterClosing)
    && (SHELL_VAR_PREFIX_RE.test(inner) || SHELL_SUB_PREFIX_RE.test(inner))
  ) {
    return false;
  }

  return true;
}

function formatDisplayBlock(rawInner: string, currentOutput: string, nextChar: string): string {
  const trimmed = rawInner.trim();
  const needsLeadingNewline = currentOutput.length > 0 && !currentOutput.endsWith('\n');
  const needsTrailingNewline = nextChar !== '' && nextChar !== '\n';
  return `${needsLeadingNewline ? '\n' : ''}$$\n${trimmed}\n$$${needsTrailingNewline ? '\n' : ''}`;
}

function findClosingInlineDollar(text: string, openIndex: number): number {
  for (let j = openIndex + 1; j < text.length; j += 1) {
    const ch = text[j];
    if (ch === '\n' || ch === '\r') {
      return -1;
    }
    if (ch === '$' && !isEscaped(text, j)) {
      // Do not pair a single `$` with a `$$` block delimiter.
      if (text[j + 1] === '$') {
        return -1;
      }
      return j;
    }
  }
  return -1;
}

function findUnescapedDelimiter(
  text: string,
  startIndex: number,
  delimiter: string,
  stopAtBlankLine: boolean,
): number {
  for (let j = startIndex; j <= text.length - delimiter.length; j += 1) {
    if (stopAtBlankLine && text[j] === '\n' && text[j + 1] === '\n') {
      return -1;
    }
    if (text.startsWith(delimiter, j) && !isEscaped(text, j)) {
      return j;
    }
  }
  return -1;
}

function transformMathInPlainSegment(text: string): string {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) {
    return text;
  }

  let out = '';
  let i = 0;

  while (i < text.length) {
    // 1. Preserve already escaped `\$` verbatim.
    if (text[i] === '\\' && text[i + 1] === '$' && !isEscaped(text, i)) {
      out += '\\$';
      i += 2;
      continue;
    }

    // 2. Display LaTeX delimiter `\[...\]` -> block `$$...$$`.
    if (text[i] === '\\' && text[i + 1] === '[' && !isEscaped(text, i)) {
      const closeIdx = findUnescapedDelimiter(text, i + 2, '\\]', false);
      if (closeIdx !== -1) {
        const inner = text.slice(i + 2, closeIdx);
        const afterClose = text[closeIdx + 2] ?? '';
        // Avoid rewriting markdown link escapes like `\[label\](url)` or empty brackets.
        if (inner.trim().length > 0 && afterClose !== '(') {
          out += formatDisplayBlock(inner, out, afterClose);
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 3. Inline LaTeX delimiter `\(...\)` -> `$...$`.
    if (text[i] === '\\' && text[i + 1] === '(' && !isEscaped(text, i)) {
      const closeIdx = findUnescapedDelimiter(text, i + 2, '\\)', true);
      if (closeIdx !== -1) {
        const inner = text.slice(i + 2, closeIdx).trim();
        if (inner.length > 0) {
          out += `$${inner}$`;
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 4. Block math delimiter `$$...$$`.
    if (text[i] === '$' && text[i + 1] === '$' && !isEscaped(text, i)) {
      const closeIdx = findUnescapedDelimiter(text, i + 2, '$$', false);
      if (closeIdx !== -1) {
        const inner = text.slice(i + 2, closeIdx);
        if (inner.trim().length > 0) {
          const afterClose = text[closeIdx + 2] ?? '';
          out += formatDisplayBlock(inner, out, afterClose);
          i = closeIdx + 2;
          continue;
        }
      }
      // Unclosed `$$` -> escape both dollars so remark-math does not misparse.
      out += '\\$\\$';
      i += 2;
      continue;
    }

    // 5. Single-dollar inline math `$...$` with strict anti-false-positive validation.
    if (text[i] === '$' && !isEscaped(text, i)) {
      const closeIdx = findClosingInlineDollar(text, i);
      if (closeIdx !== -1) {
        const inner = text.slice(i + 1, closeIdx);
        const charAfterClosing = text[closeIdx + 1] ?? '';
        if (isValidInlineMath(inner, charAfterClosing)) {
          out += `$${inner}$`;
          i = closeIdx + 1;
          continue;
        }
      }
      // Not a valid inline formula -> escape `$` so remark-math renders literal `$`.
      out += '\\$';
      i += 1;
      continue;
    }

    out += text[i];
    i += 1;
  }

  return out;
}

function transformInlineIgnoringCodeSpans(text: string): string {
  if (!text.includes('`')) {
    return transformMathInPlainSegment(text);
  }

  let out = '';
  let plainStart = 0;
  let i = 0;

  while (i < text.length) {
    if (text[i] === '`') {
      let tickCount = 1;
      while (text[i + tickCount] === '`') {
        tickCount += 1;
      }

      // Find matching closing run of exact `tickCount` backticks.
      let searchIdx = i + tickCount;
      let closeIdx = -1;
      while (searchIdx < text.length) {
        const nextTick = text.indexOf('`', searchIdx);
        if (nextTick === -1) break;
        let runLen = 1;
        while (text[nextTick + runLen] === '`') {
          runLen += 1;
        }
        if (runLen === tickCount) {
          closeIdx = nextTick;
          break;
        }
        searchIdx = nextTick + runLen;
      }

      if (closeIdx !== -1) {
        if (i > plainStart) {
          out += transformMathInPlainSegment(text.slice(plainStart, i));
        }
        out += text.slice(i, closeIdx + tickCount);
        i = closeIdx + tickCount;
        plainStart = i;
        continue;
      }

      i += tickCount;
      continue;
    }
    i += 1;
  }

  if (plainStart < text.length) {
    out += transformMathInPlainSegment(text.slice(plainStart));
  }
  return out;
}

/**
 * Preprocesses Markdown text for safe LaTeX math rendering while preserving code blocks,
 * inline code spans, prices (`$10`, `$50.00`), shell variables (`$PATH`, `$(PODNAME)`, `${VAR}`),
 * and spaced dollar expressions (`$ a $`) untouched.
 */
export function preprocessMathMarkdown(markdown: string): string {
  if (!markdown) return markdown;
  if (!markdown.includes('$') && !markdown.includes('\\(') && !markdown.includes('\\[')) {
    return markdown;
  }

  const lines = markdown.split('\n');
  const outputSegments: string[] = [];
  let plainLines: string[] = [];
  let activeFence: { char: string; length: number } | null = null;

  const flushPlainLines = () => {
    if (plainLines.length === 0) return;
    outputSegments.push(transformInlineIgnoringCodeSpans(plainLines.join('\n')));
    plainLines = [];
  };

  for (const line of lines) {
    if (activeFence) {
      outputSegments.push(line);
      const closeRe = new RegExp(`^[ \\t]{0,3}${activeFence.char}{${activeFence.length},}[ \\t]*$`);
      if (closeRe.test(line)) {
        activeFence = null;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch && fenceMatch[1]) {
      const fenceToken = fenceMatch[1];
      const fenceChar = fenceToken[0]!;
      // CommonMark: backtick code fence info string cannot contain backticks.
      const restOfLine = line.slice(fenceMatch[0].length);
      if (fenceChar === '~' || !restOfLine.includes('`')) {
        flushPlainLines();
        activeFence = { char: fenceChar, length: fenceToken.length };
        outputSegments.push(line);
        continue;
      }
    }

    plainLines.push(line);
  }

  flushPlainLines();
  return outputSegments.join('\n');
}
