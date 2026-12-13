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

export function normalizePathForMatch(raw?: string | null): string {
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

export function hasDiffPayload(diffInfo?: FileReadOnlyDiffInfo | null): boolean {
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

/** Computes a lightweight read-only unified line diff between old and new text. */
export function computeSimpleLineDiff(oldText: string, newText: string): UnifiedDiffLine[] {
  const oldLines = oldText.length > 0 ? oldText.split(/\r?\n/) : [];
  const newLines = newText.length > 0 ? newText.split(/\r?\n/) : [];
  const m = oldLines.length;
  const n = newLines.length;

  // Guard very large files against O(m*n) memory; fall back to block replace display.
  if (m * n > 250_000) {
    const result: UnifiedDiffLine[] = [];
    oldLines.forEach((text, i) => result.push({ kind: 'remove', oldLine: i + 1, newLine: null, text }));
    newLines.forEach((text, i) => result.push({ kind: 'add', oldLine: null, newLine: i + 1, text }));
    return result;
  }

  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (oldLines[i] === newLines[j]) {
        dp[i]![j] = dp[i + 1]![j + 1]! + 1;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const out: UnifiedDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      out.push({ kind: 'context', oldLine: i + 1, newLine: j + 1, text: oldLines[i]! });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: 'remove', oldLine: i + 1, newLine: null, text: oldLines[i]! });
      i += 1;
    } else {
      out.push({ kind: 'add', oldLine: null, newLine: j + 1, text: newLines[j]! });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: 'remove', oldLine: i + 1, newLine: null, text: oldLines[i]! });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: 'add', oldLine: null, newLine: j + 1, text: newLines[j]! });
    j += 1;
  }
  return out;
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
