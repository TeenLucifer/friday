import { api } from '@/shared/api';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type {
  FileReadOnlyDiffInfo,
  LegacyEditorDraft,
  MarkdownHeadingItem,
  ReadOnlyFileKind,
  UnifiedDiffLine,
} from '@/modules/code-editor/types';

type ProjectSummaryLite = {
  name?: string;
  projectId?: string;
  path?: string;
  fullPath?: string;
};

const nodeProjectsCache = new Map<string, ProjectSummaryLite[]>();

/** Clears the cached node-to-project lookup table (used by unit tests). */
export function clearReadOnlyViewerProjectCache(): void {
  nodeProjectsCache.clear();
}

function normalizePathForMatch(raw?: string | null): string {
  if (!raw) return '';
  const slashed = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[a-z]:/i.test(slashed) || slashed.startsWith('//')) {
    return slashed.toLowerCase();
  }
  return slashed;
}

export function pathsMatch(a?: string | null, b?: string | null): boolean {
  const normA = normalizePathForMatch(a);
  const normB = normalizePathForMatch(b);
  return Boolean(normA && normB && normA === normB);
}

export function countTextLines(text: string): number {
  if (!text) return 1;
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function hasDiffPayload(diffInfo?: FileReadOnlyDiffInfo | null): boolean {
  if (!diffInfo) return false;
  return (
    diffInfo.oldContent !== undefined
    || diffInfo.newContent !== undefined
    || diffInfo.old_string !== undefined
    || diffInfo.new_string !== undefined
  );
}

export function detectReadOnlyFileKind(
  name: string,
  filePath: string,
  diffInfo?: FileReadOnlyDiffInfo | null,
): ReadOnlyFileKind {
  if (hasDiffPayload(diffInfo)) return 'diff';
  const target = (name || filePath || '').trim().split(/[?#]/)[0] ?? '';
  if (/\.(?:md|markdown|mdx)$/i.test(target)) return 'markdown';
  if (/\.(?:png|jpe?g|gif|webp|svg|bmp|avif|ico)$/i.test(target)) return 'image';
  if (/\.pdf$/i.test(target)) return 'pdf';
  if (/\.(?:mp4|webm|mov|ogv)$/i.test(target)) return 'video';
  if (/\.(?:mp3|wav|ogg|m4a|flac)$/i.test(target)) return 'audio';
  if (
    /\.(?:zip|gz|7z|rar|tar|exe|dll|so|dylib|woff2?|ttf|otf|bin|pt|pth|safetensors|db|sqlite3?|docx?|xlsx?|pptx?)$/i.test(
      target,
    )
  ) {
    return 'binary';
  }
  return 'code';
}

export function isEditableInTerminalKind(kind: ReadOnlyFileKind): boolean {
  return kind === 'markdown' || kind === 'code' || kind === 'diff';
}

export function isHtmlFileName(name: string, filePath?: string): boolean {
  const target = (name || filePath || '').trim().split(/[?#]/)[0] ?? '';
  return /\.html?$/i.test(target);
}

const EXT_TO_HLJS_LANG: Readonly<Record<string, string>> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  json: 'json',
  jsonc: 'json',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  lua: 'lua',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  ps1: 'powershell',
  sql: 'sql',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  svg: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  conf: 'ini',
  env: 'bash',
  md: 'markdown',
  markdown: 'markdown',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  mk: 'makefile',
  diff: 'diff',
  patch: 'diff',
};

export function detectHljsLanguage(name: string, filePath?: string): string | null {
  const base = (name || filePath || '').replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? '';
  if (!base) return null;
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot + 1);
  return EXT_TO_HLJS_LANG[ext] ?? null;
}

export function buildBreadcrumbSegments(filePath: string, fallbackName: string): string[] {
  const clean = (filePath || fallbackName).trim().replace(/\\/g, '/');
  if (!clean) return fallbackName ? [fallbackName] : [];
  const rawSegments = clean.split('/').filter(Boolean);
  if (rawSegments.length <= 5) return rawSegments;
  // Compact leading home prefix (e.g. Users/<name>/workbench/... -> workbench/...)
  const workbenchIdx = rawSegments.findIndex((seg) => seg.toLowerCase() === 'workbench');
  if (workbenchIdx > 0 && rawSegments.length - workbenchIdx <= 6) {
    return rawSegments.slice(workbenchIdx);
  }
  return ['…', ...rawSegments.slice(-4)];
}

export function resolveRelativeAssetPath(baseFilePath: string, rawSrc: string): string | null {
  const trimmed = rawSrc.trim();
  if (!trimmed) return null;
  // External URLs, data URIs, and anchor links do not need local file resolution.
  if (
    /^(?:https?:|data:|blob:|mailto:|tel:|\/\/|#)/i.test(trimmed)
    && !/^(?:[a-z]:[\\/]|file:)/i.test(trimmed)
  ) {
    return null;
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return decodeURIComponent(new URL(trimmed).pathname).replace(/^\/([a-z]:)/i, '$1');
    } catch {
      return null;
    }
  }
  if (/^[a-z]:[\\/]/i.test(trimmed) || trimmed.startsWith('/')) {
    return trimmed;
  }
  const normalizedBase = baseFilePath.replace(/\\/g, '/');
  const slashIdx = normalizedBase.lastIndexOf('/');
  const dirPart = slashIdx >= 0 ? normalizedBase.slice(0, slashIdx + 1) : '/';
  const basePrefix = /^[a-z]:\//i.test(dirPart) ? `file:///${dirPart}` : `file://${dirPart.startsWith('/') ? '' : '/'}${dirPart}`;
  try {
    const resolved = new URL(trimmed.replace(/\\/g, '/'), basePrefix);
    return decodeURIComponent(resolved.pathname).replace(/^\/([a-z]:)/i, '$1');
  } catch {
    return null;
  }
}

export async function resolveProjectIdForNodeFile(
  filePath: string,
  explicitProjectName: string | undefined,
  nodeId: string | undefined,
  selfPeerId: string,
): Promise<string | null> {
  const explicit = explicitProjectName?.trim();
  if (explicit) return explicit;

  const normalizedNode = normalizePeerId(nodeId, selfPeerId);
  let projects = nodeProjectsCache.get(normalizedNode);
  if (!projects) {
    try {
      const response = isRemoteNode(normalizedNode, selfPeerId)
        ? await api.projects(normalizedNode)
        : await api.projects();
      if (!response.ok) return null;
      const data = await response.json().catch(() => null);
      const list = Array.isArray(data)
        ? data
        : data && typeof data === 'object' && Array.isArray((data as { projects?: unknown }).projects)
          ? (data as { projects: ProjectSummaryLite[] }).projects
          : [];
      projects = list as ProjectSummaryLite[];
      if (projects.length > 0) {
        nodeProjectsCache.set(normalizedNode, projects);
      }
    } catch {
      return null;
    }
  }

  const targetNorm = normalizePathForMatch(filePath).toLowerCase();
  let bestId: string | null = null;
  let bestLen = -1;
  for (const proj of projects) {
    const id = proj.projectId?.trim() || proj.name?.trim() || '';
    if (!id) continue;
    const root = normalizePathForMatch(proj.fullPath || proj.path || '').toLowerCase();
    if (root && (targetNorm === root || targetNorm.startsWith(`${root}/`)) && root.length > bestLen) {
      bestId = id;
      bestLen = root.length;
    }
  }
  if (bestId) return bestId;
  const first = projects.find((p) => p.projectId?.trim() || p.name?.trim());
  return first?.projectId?.trim() || first?.name?.trim() || null;
}

/** Extracts ATX headings (h1..h4) with 1-based source line numbers, ignoring fenced code blocks. */
export function extractMarkdownOutline(markdown: string): MarkdownHeadingItem[] {
  const lines = markdown.split(/\r?\n/);
  const items: MarkdownHeadingItem[] = [];
  let activeFence: string | null = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? '';
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!activeFence) {
        activeFence = marker;
      } else if (activeFence === marker) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;

    const headingMatch = line.match(/^\s*(#{1,4})\s+(.+?)\s*#*\s*$/);
    if (!headingMatch) continue;
    const level = headingMatch[1]!.length;
    const text = headingMatch[2]!
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
    if (!text) continue;
    items.push({
      id: `md-heading-${idx + 1}`,
      level,
      text,
      line: idx + 1,
    });
  }
  return items;
}

/**
 * Finds the rendered block covering `targetLine`, or the nearest block when `targetLine`
 * falls on a blank separator line between Markdown blocks.
 */
export function findNearestSourceBlock(
  container: HTMLElement | null,
  targetLine: number | null,
): HTMLElement | null {
  if (!container || targetLine === null || targetLine < 1) return null;
  const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-source-line]'));
  if (nodes.length === 0) return null;

  let exactBest: { el: HTMLElement; span: number } | null = null;
  let nearestBest: { el: HTMLElement; distance: number; start: number } | null = null;

  for (const el of nodes) {
    const start = Number.parseInt(el.dataset.sourceLine ?? '', 10);
    if (!Number.isFinite(start) || start < 1) continue;
    const parsedEnd = Number.parseInt(el.dataset.sourceEndLine ?? '', 10);
    const end = Number.isFinite(parsedEnd) && parsedEnd >= start ? parsedEnd : start;

    if (targetLine >= start && targetLine <= end) {
      const span = end - start;
      // Prefer the tightest (most specific) block when nested (e.g. <li> inside <ul>).
      if (!exactBest || span <= exactBest.span) {
        exactBest = { el, span };
      }
      continue;
    }

    const distance = targetLine < start ? start - targetLine : targetLine - end;
    if (
      !nearestBest
      || distance < nearestBest.distance
      || (distance === nearestBest.distance && start < nearestBest.start)
    ) {
      nearestBest = { el, distance, start };
    }
  }

  return exactBest?.el ?? nearestBest?.el ?? null;
}

export type LineDiffResult = {
  lines: UnifiedDiffLine[];
  truncated: boolean;
};

const MAX_MYERS_EDIT_DISTANCE = 1_000;

function splitTextForDiff(text: string): { lines: string[]; hasTrailingNewline: boolean } {
  if (text.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  const normalized = text.replace(/\r\n/g, '\n');
  const hasTrailingNewline = normalized.endsWith('\n');
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: body.split('\n'),
    hasTrailingNewline,
  };
}

function runBoundedMyersDiff(
  midM: number,
  midN: number,
  equal: (a: number, b: number) => boolean,
  maxD: number,
): Array<{ kind: 'context' | 'add' | 'remove'; a: number | null; b: number | null }> | null {
  if (midM === 0 && midN === 0) return [];
  if (midM === 0) {
    if (midN > maxD) return null;
    return Array.from({ length: midN }, (_, b) => ({ kind: 'add' as const, a: null, b }));
  }
  if (midN === 0) {
    if (midM > maxD) return null;
    return Array.from({ length: midM }, (_, a) => ({ kind: 'remove' as const, a, b: null }));
  }

  const limit = Math.min(midM + midN, maxD);
  const offset = limit + 1;
  const v = new Int32Array(2 * offset + 1);
  v.fill(-1);
  v[offset + 1] = 0;

  // Store only the active slice `[-d..d]` before each step `d` so backtracking stays compact.
  const snapshots: Int32Array[] = [];

  for (let d = 0; d <= limit; d += 1) {
    const snapWidth = 2 * d + 1;
    const snap = new Int32Array(snapWidth);
    for (let k = -d; k <= d; k += 1) {
      snap[k + d] = v[offset + k]!;
    }
    snapshots.push(snap);

    for (let k = -d; k <= d; k += 2) {
      const goDown = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
      let x = goDown ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < midM && y < midN && equal(x, y)) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;

      if (x === midM && y === midN) {
        const reversed: Array<{ kind: 'context' | 'add' | 'remove'; a: number | null; b: number | null }> = [];
        let curX = midM;
        let curY = midN;

        for (let step = d; step > 0; step -= 1) {
          const prevSnap = snapshots[step]!;
          const curK = curX - curY;
          const prevDown =
            curK === -step
            || (curK !== step && prevSnap[curK - 1 + step]! < prevSnap[curK + 1 + step]!);
          const prevK = prevDown ? curK + 1 : curK - 1;
          const prevX = prevSnap[prevK + step]!;
          const prevY = prevX - prevK;

          while (curX > prevX && curY > prevY) {
            curX -= 1;
            curY -= 1;
            reversed.push({ kind: 'context', a: curX, b: curY });
          }
          if (curX === prevX) {
            curY -= 1;
            reversed.push({ kind: 'add', a: null, b: curY });
          } else {
            curX -= 1;
            reversed.push({ kind: 'remove', a: curX, b: null });
          }
        }

        while (curX > 0 && curY > 0) {
          curX -= 1;
          curY -= 1;
          reversed.push({ kind: 'context', a: curX, b: curY });
        }

        reversed.reverse();
        return reversed;
      }
    }
  }

  return null;
}

/**
 * Computes a lightweight read-only unified line diff between old and new text.
 * - Drops only the final line terminator (so `'a\nb\n'` has 2 lines, not 3, while real blank lines
 *   like `'\n'` or `'a\nb\n\n'` are preserved) and preserves trailing-newline-only Git diffs.
 * - Strips identical prefix & suffix first, then runs bounded Myers O((M+N)*D) diff so even
 *   multi-thousand-line files with localized edits stay exact and sub-millisecond.
 * - When the edit distance genuinely exceeds the safe client budget, returns `truncated: true`
 *   with empty `lines` rather than falsely marking unchanged lines as deleted + re-added.
 */
export function computeLineDiffResult(
  oldText: string,
  newText: string,
  maxEditDistance = MAX_MYERS_EDIT_DISTANCE,
): LineDiffResult {
  const oldParsed = splitTextForDiff(oldText);
  const newParsed = splitTextForDiff(newText);
  const oldLines = oldParsed.lines;
  const newLines = newParsed.lines;
  const m = oldLines.length;
  const n = newLines.length;

  const linesEqual = (i: number, j: number): boolean => {
    if (oldLines[i] !== newLines[j]) return false;
    const oldHasNl = i < m - 1 || oldParsed.hasTrailingNewline;
    const newHasNl = j < n - 1 || newParsed.hasTrailingNewline;
    return oldHasNl === newHasNl;
  };

  // 1. Strip identical prefix
  let prefix = 0;
  while (prefix < m && prefix < n && linesEqual(prefix, prefix)) {
    prefix += 1;
  }

  // 2. Strip identical suffix (without overlapping prefix)
  let suffix = 0;
  while (
    suffix < m - prefix
    && suffix < n - prefix
    && linesEqual(m - 1 - suffix, n - 1 - suffix)
  ) {
    suffix += 1;
  }

  const midM = m - prefix - suffix;
  const midN = n - prefix - suffix;

  const midOps = runBoundedMyersDiff(
    midM,
    midN,
    (a, b) => linesEqual(prefix + a, prefix + b),
    maxEditDistance,
  );
  if (midOps === null) {
    return { lines: [], truncated: true };
  }

  const out: UnifiedDiffLine[] = [];
  for (let idx = 0; idx < prefix; idx += 1) {
    out.push({ kind: 'context', oldLine: idx + 1, newLine: idx + 1, text: oldLines[idx]! });
  }
  for (const op of midOps) {
    if (op.kind === 'context') {
      const oi = prefix + op.a!;
      const ni = prefix + op.b!;
      out.push({ kind: 'context', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi]! });
    } else if (op.kind === 'remove') {
      const oi = prefix + op.a!;
      out.push({ kind: 'remove', oldLine: oi + 1, newLine: null, text: oldLines[oi]! });
    } else {
      const ni = prefix + op.b!;
      out.push({ kind: 'add', oldLine: null, newLine: ni + 1, text: newLines[ni]! });
    }
  }
  for (let idx = 0; idx < suffix; idx += 1) {
    const oi = m - suffix + idx;
    const ni = n - suffix + idx;
    out.push({ kind: 'context', oldLine: oi + 1, newLine: ni + 1, text: oldLines[oi]! });
  }

  return { lines: out, truncated: false };
}

/** Convenience wrapper returning the computed unified diff lines (empty when over client budget). */
export function computeSimpleLineDiff(oldText: string, newText: string): UnifiedDiffLine[] {
  return computeLineDiffResult(oldText, newText).lines;
}

const LEGACY_DRAFT_KEY_PATTERNS = [
  /^vditor/i,
  /^friday[-_:]?editor[-_:]?draft/i,
  /^code[-_:]?editor[-_:]?draft/i,
];

/** Scans localStorage for leftover drafts written by removed pre-v3.5.0 web editors. */
export function scanLegacyEditorDrafts(): LegacyEditorDraft[] {
  if (typeof window === 'undefined' || !window.localStorage) return [];
  const drafts: LegacyEditorDraft[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const key = window.localStorage.key(i);
      if (!key || !LEGACY_DRAFT_KEY_PATTERNS.some((pattern) => pattern.test(key))) continue;
      const raw = window.localStorage.getItem(key);
      if (!raw || !raw.trim()) continue;
      drafts.push({
        storageKey: key,
        preview: raw.trim().slice(0, 120),
        content: raw,
      });
    }
  } catch {
    return [];
  }
  return drafts;
}

/** Clears legacy pre-v3.5.0 editor draft keys from localStorage after user confirmation/export. */
export function clearLegacyEditorDrafts(keys: readonly string[]): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  for (const key of keys) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Ignore storage quota/security errors on cleanup.
    }
  }
}
