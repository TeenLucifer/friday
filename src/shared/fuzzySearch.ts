import PinyinMatch from 'pinyin-match';

const HAS_CJK_RE = /[\u3400-\u9fff]/;
const HAS_WHITESPACE_RE = /\s/;
const HAS_ASCII_ALNUM_RE = /[a-z0-9]/i;
const PURE_ASCII_QUERY_RE = /^[a-z0-9._/#-]+$/i;
const ASCII_WORDS_RE = /[a-z0-9]+/g;
const PINYIN_SEGMENT_RE = /[\u3400-\u9fff]+|[a-z]+|[0-9]+/gi;

function isWordStart(rawText: string, index: number): boolean {
  if (index === 0) return true;
  const prev = rawText[index - 1] ?? '';
  const curr = rawText[index] ?? '';
  if (!/[a-zA-Z0-9]/.test(prev)) return true;
  if (/[a-z]/.test(prev) && /[A-Z]/.test(curr)) return true;
  return false;
}

/**
 * Matches mixed CJK / pinyin / digit tokens (e.g. `杰ng` -> `杰尼龟`, `km龟` -> `卡咪龟`,
 * `gongcheng1` -> `工程 1 号`, `gc1h` -> `工程 1 号`) by matching each contiguous segment in order.
 */
function matchSegmentedPinyin(text: string, token: string): boolean {
  const segments = token.match(PINYIN_SEGMENT_RE);
  if (!segments || segments.length < 2) return false;

  let cursor = 0;
  for (const segment of segments) {
    if (!segment) continue;
    const slice = text.slice(cursor);
    if (!slice) return false;

    if (HAS_CJK_RE.test(segment) || /^[0-9]+$/.test(segment)) {
      const idx = slice.toLowerCase().indexOf(segment);
      if (idx === -1) return false;
      cursor += idx + segment.length;
    } else {
      const match = PinyinMatch.match(slice, segment);
      if (!match) return false;
      cursor += match[1] + 1;
    }
  }
  return true;
}

/**
 * Checks ordered ASCII subsequence matching (e.g. `tmg` -> `task-management`, `gch` -> `group-chat`,
 * `pem` -> `PokemonEvolutionModal.tsx`) while filtering out noisy long-span false positives.
 */
function scoreAsciiSubsequence(rawText: string, lowerText: string, cleanToken: string): number {
  const tLen = cleanToken.length;
  if (tLen < 2 || lowerText.length < tLen) return 0;

  // Prefer word-boundary hits when scanning left-to-right.
  let ti = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  let boundaryHits = 0;

  for (let si = 0; si < lowerText.length && ti < tLen; si += 1) {
    if (lowerText[si] !== cleanToken[ti]) continue;
    if (firstIdx === -1) firstIdx = si;
    lastIdx = si;
    if (isWordStart(rawText, si)) {
      boundaryHits += 1;
    }
    ti += 1;
  }

  if (ti < tLen) return 0;

  const span = lastIdx - firstIdx + 1;
  const maxCompactSpan = Math.max(tLen * 3, tLen + 8);
  const strongAcronym = boundaryHits >= Math.min(tLen, 2) && span <= Math.max(tLen * 8, 32);

  if (!strongAcronym && span > maxCompactSpan) {
    return 0;
  }

  return isWordStart(rawText, firstIdx) ? 380 : 320;
}

/**
 * O(N) zero-allocation Damerau-Levenshtein distance <= 1 check
 * (1 insertion, 1 deletion, 1 substitution, or 1 adjacent transposition).
 */
function isWithinOneEdit(a: string, b: string): boolean {
  const lenA = a.length;
  const lenB = b.length;
  const diff = Math.abs(lenA - lenB);
  if (diff > 1) return false;
  if (a === b) return true;

  if (lenA === lenB) {
    let i = 0;
    while (i < lenA && a[i] === b[i]) i += 1;
    // Check adjacent transposition (e.g. `pikcahu` <-> `pikachu`)
    if (i + 1 < lenA && a[i] === b[i + 1] && a[i + 1] === b[i]) {
      let j = i + 2;
      while (j < lenA && a[j] === b[j]) j += 1;
      if (j === lenA) return true;
    }
    // Check single substitution
    let j = i + 1;
    while (j < lenA && a[j] === b[j]) j += 1;
    return j === lenA;
  }

  // Length differs by 1: ensure shorter is `s` and longer is `l`.
  const s = lenA < lenB ? a : b;
  const l = lenA < lenB ? b : a;
  let si = 0;
  let li = 0;
  let skipped = false;
  while (si < s.length && li < l.length) {
    if (s[si] === l[li]) {
      si += 1;
      li += 1;
    } else if (!skipped) {
      skipped = true;
      li += 1;
    } else {
      return false;
    }
  }
  return true;
}

/** 1-edit typo tolerance for ASCII tokens of length >= 4 (e.g. `pikchu` -> `pikachu`, `fridy` -> `friday`). */
function scoreOneEditTypo(lowerText: string, cleanToken: string): number {
  const tLen = cleanToken.length;
  if (tLen < 4) return 0;

  const words = lowerText.match(ASCII_WORDS_RE);
  if (!words || words.length === 0) return 0;

  for (const word of words) {
    if (Math.abs(word.length - tLen) <= 1 && isWithinOneEdit(cleanToken, word)) {
      return 240;
    }
    if (tLen >= 5 && word.length > tLen + 1) {
      if (
        isWithinOneEdit(cleanToken, word.slice(0, tLen))
        || isWithinOneEdit(cleanToken, word.slice(0, tLen + 1))
      ) {
        return 210;
      }
    }
  }

  // Also test joined alphanumeric text for short compound identifiers like `task-management`.
  if (words.length > 1) {
    const joined = words.join('');
    if (joined.length <= 32 && Math.abs(joined.length - tLen) <= 1 && isWithinOneEdit(cleanToken, joined)) {
      return 220;
    }
  }

  return 0;
}

/**
 * Scores a single lowercased non-empty search token against a candidate text string.
 * Returns `0` when unmatched, or a positive relevance score (`210..1000`).
 */
export function scoreFuzzyToken(text: string | null | undefined, rawToken: string): number {
  if (!text) return 0;
  const token = rawToken.trim().toLowerCase();
  if (!token) return 1;

  const lower = text.toLowerCase();

  // Tier 1: Direct exact / prefix / substring match (fastest path).
  if (lower === token) return 1000;
  if (lower.startsWith(token)) return 850;
  if (lower.includes(token)) return 700;

  const strippedHash = token.startsWith('#') && token.length > 1 ? token.slice(1) : null;
  if (strippedHash && lower.includes(strippedHash)) {
    return 680;
  }

  const hasWhitespace = HAS_WHITESPACE_RE.test(text);
  const compactLower = hasWhitespace ? lower.replace(/\s+/g, '') : lower;
  if (hasWhitespace && compactLower.includes(token)) {
    return 660;
  }

  // Tier 2: Pinyin matching (full pinyin, initials, polyphones, mixed CJK+pinyin+digits) — only for CJK text.
  if (HAS_CJK_RE.test(text)) {
    const directPinyin = PinyinMatch.match(text, token);
    if (directPinyin) {
      return directPinyin[0] === 0 ? 580 : 480;
    }
    const targetForSegments = hasWhitespace ? text.replace(/\s+/g, '') : text;
    if (hasWhitespace) {
      const compactPinyin = PinyinMatch.match(targetForSegments, token);
      if (compactPinyin) {
        return compactPinyin[0] === 0 ? 560 : 460;
      }
    }
    if (HAS_ASCII_ALNUM_RE.test(token) && matchSegmentedPinyin(targetForSegments, token)) {
      return 440;
    }
  }

  // Tier 3 & 4: ASCII subsequence fuzzy + 1-edit typo tolerance (require at least one letter so pure numeric IDs like `#0493` stay exact).
  if (PURE_ASCII_QUERY_RE.test(token)) {
    const cleanToken = token.replace(/[^a-z0-9]/g, '');
    if (cleanToken.length >= 2 && /[a-z]/.test(cleanToken)) {
      const subseqScore = scoreAsciiSubsequence(text, lower, cleanToken);
      if (subseqScore > 0) return subseqScore;

      const typoScore = scoreOneEditTypo(lower, cleanToken);
      if (typoScore > 0) return typoScore;
    }
  }

  return 0;
}

function splitQueryTokens(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [];
  return trimmed.split(/\s+/).filter(Boolean);
}

/**
 * Computes a combined relevance score for a multi-token query against a single text string.
 * Every whitespace-separated token must match (`AND` semantics); returns `0` if any token fails.
 */
export function scoreFuzzyMatch(text: string | null | undefined, query: string): number {
  const tokens = splitQueryTokens(query);
  if (tokens.length === 0) return 1;
  if (!text) return 0;

  let total = 0;
  for (const token of tokens) {
    const tokenScore = scoreFuzzyToken(text, token);
    if (tokenScore <= 0) return 0;
    total += tokenScore;
  }
  return Math.round(total / tokens.length);
}

/** Returns true when every whitespace-separated token in `query` matches `text` via substring, pinyin, or fuzzy matching. */
export function matchesFuzzyQuery(text: string | null | undefined, query: string): boolean {
  return scoreFuzzyMatch(text, query) > 0;
}

/**
 * Computes the combined relevance score across multiple candidate fields.
 * Every whitespace-separated token in `query` must match at least one field (`AND` across tokens, `OR` across fields).
 */
export function scoreAnyFuzzyField(
  fields: readonly (string | null | undefined)[],
  query: string,
): number {
  const tokens = splitQueryTokens(query);
  if (tokens.length === 0) return 1;

  const nonEmptyFields: string[] = [];
  for (const field of fields) {
    if (field && field.length > 0) {
      nonEmptyFields.push(field);
    }
  }
  if (nonEmptyFields.length === 0) return 0;

  let total = 0;
  for (const token of tokens) {
    let bestForToken = 0;
    for (const field of nonEmptyFields) {
      const score = scoreFuzzyToken(field, token);
      if (score > bestForToken) {
        bestForToken = score;
        if (bestForToken >= 1000) break;
      }
    }
    if (bestForToken <= 0) return 0;
    total += bestForToken;
  }
  return Math.round(total / tokens.length);
}

/**
 * Returns true when every whitespace-separated token in `query` matches at least one candidate field
 * via exact/substring, pinyin (full/initials/polyphone/mixed), ASCII subsequence, or 1-edit typo tolerance.
 */
export function matchesAnyFuzzyField(
  fields: readonly (string | null | undefined)[],
  query: string,
): boolean {
  const tokens = splitQueryTokens(query);
  if (tokens.length === 0) return true;

  const nonEmptyFields: string[] = [];
  for (const field of fields) {
    if (field && field.length > 0) {
      nonEmptyFields.push(field);
    }
  }
  if (nonEmptyFields.length === 0) return false;

  for (const token of tokens) {
    let matched = false;
    for (const field of nonEmptyFields) {
      if (scoreFuzzyToken(field, token) > 0) {
        matched = true;
        break;
      }
    }
    if (!matched) return false;
  }
  return true;
}
