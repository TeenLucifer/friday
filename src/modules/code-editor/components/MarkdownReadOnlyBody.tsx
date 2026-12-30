import {
  AlertOctagon,
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Flame,
  Info,
  Lightbulb,
  Maximize2,
  Minus,
  Plus,
  RotateCcw,
  X,
} from 'lucide-react';
import {
  Children,
  cloneElement,
  isValidElement,
  memo,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';

import { highlightCodeSnippet } from '@/modules/code-editor/components/CodeReadOnlyBody';
import type { MarkdownHeadingItem } from '@/modules/code-editor/types';
import {
  extractMarkdownOutline,
  findNearestSourceBlock,
  resolveRelativeAssetPath,
} from '@/modules/code-editor/utils/fileReader';
import {
  parseCalloutLeadText,
  parseMarkdownFrontmatter,
} from '@/modules/code-editor/utils/markdownEnhancements';
import type {
  CalloutKind,
  CalloutMeta,
  FrontmatterEntry,
} from '@/modules/code-editor/utils/markdownEnhancements';
import { api } from '@/shared/api';
import { isRemoteNode } from '@/shared/nodeRouting';
import { readEffectiveReducedMotion } from '@/shared/reducedMotion';
import { ImageLightboxModal, useOverlayLayer } from '@/shared/ui';

type HastPosition = {
  start?: { line?: number };
  end?: { line?: number };
};

type MarkdownNodeProp = {
  position?: HastPosition;
};

function sourceLineAttrs(node?: MarkdownNodeProp, lineOffset = 0): Record<string, number> {
  const start = node?.position?.start?.line;
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 1) {
    return {};
  }
  const end = node?.position?.end?.line;
  const adjustedStart = start + lineOffset;
  const adjustedEnd = typeof end === 'number' && end >= start ? end + lineOffset : adjustedStart;
  return {
    'data-source-line': adjustedStart,
    'data-source-end-line': adjustedEnd,
  };
}

type MermaidModule = {
  default: {
    initialize: (config: {
      startOnLoad: boolean;
      securityLevel: 'strict';
      theme: 'dark' | 'default';
    }) => void;
    render: (id: string, text: string) => Promise<{ svg: string }>;
  };
};

let mermaidModulePromise: Promise<MermaidModule> | null = null;
let mermaidLastTheme: 'dark' | 'default' | null = null;

function loadMermaid(): Promise<MermaidModule> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid') as Promise<MermaidModule>;
  }
  return mermaidModulePromise;
}

const MERMAID_ZOOM_MIN = 0.5;
const MERMAID_ZOOM_MAX = 3;
const MERMAID_ZOOM_STEP = 0.25;

const MermaidZoomModal = memo(function MermaidZoomModal({
  svg,
  onClose,
}: {
  svg: string;
  onClose: () => void;
}) {
  const [zoom, setZoom] = useState(1);

  useOverlayLayer({
    open: true,
    kind: 'lightbox',
    closeOnEscape: true,
    onClose: () => onClose(),
  });

  const zoomPercent = Math.round(zoom * 100);

  const modalNode = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Mermaid 图全屏预览"
      data-testid="mermaid-zoom-modal"
      data-overlay-managed="true"
      className="fixed inset-0 z-[10000] flex flex-col bg-[var(--surface-scrim-media)] p-4 sm:p-6"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="mx-auto mb-3 flex w-full max-w-[1200px] items-center justify-between gap-2 rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-3 py-2 text-xs text-foreground shadow-sm">
        <span className="font-medium">Mermaid 流程图预览</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-label="缩小 Mermaid 图"
            onClick={() => setZoom((prev) => Math.max(MERMAID_ZOOM_MIN, Number((prev - MERMAID_ZOOM_STEP).toFixed(2))))}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] text-foreground hover:bg-[var(--surface-hover)]"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>
          <span className="min-w-[44px] text-center font-mono tabular-nums text-muted-foreground">
            {zoomPercent}%
          </span>
          <button
            type="button"
            aria-label="放大 Mermaid 图"
            onClick={() => setZoom((prev) => Math.min(MERMAID_ZOOM_MAX, Number((prev + MERMAID_ZOOM_STEP).toFixed(2))))}
            className="inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] text-foreground hover:bg-[var(--surface-hover)]"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            aria-label="重置缩放"
            onClick={() => setZoom(1)}
            className="inline-flex h-7 items-center gap-1 rounded border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-2 text-foreground hover:bg-[var(--surface-hover)]"
          >
            <RotateCcw className="h-3 w-3" />
            <span>重置</span>
          </button>
          <button
            type="button"
            aria-label="关闭 Mermaid 预览"
            data-testid="mermaid-zoom-close-btn"
            onClick={onClose}
            className="ml-1 inline-flex h-7 w-7 items-center justify-center rounded border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] text-foreground hover:bg-[var(--surface-hover)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div
        className="mx-auto flex min-h-0 w-full max-w-[1200px] flex-1 items-center justify-center overflow-auto rounded-lg border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-6"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          className="origin-center transition-transform duration-150 [&_svg]:max-w-none"
          style={{ transform: `scale(${zoom})` }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
});

const MermaidDiagramBlock = memo(function MermaidDiagramBlock({
  code,
  dark,
  sourceStart,
  sourceEnd,
}: {
  code: string;
  dark: boolean;
  sourceStart?: number;
  sourceEnd?: number;
}) {
  const rawId = useId();
  const safeId = `friday-mermaid-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const renderKey = `${dark ? 'dark' : 'light'}:${code}`;
  const [renderedState, setRenderedState] = useState<{ key: string; svg: string | null } | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const mod = await loadMermaid();
        const mermaid = mod.default;
        const theme = dark ? 'dark' : 'default';
        if (mermaidLastTheme !== theme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme,
          });
          mermaidLastTheme = theme;
        }
        const rendered = await mermaid.render(safeId, code);
        if (!cancelled) {
          setRenderedState({ key: renderKey, svg: rendered.svg });
        }
      } catch {
        if (!cancelled) {
          setRenderedState({ key: renderKey, svg: null });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, dark, renderKey, safeId]);

  const svg = renderedState?.key === renderKey ? renderedState.svg : null;

  const attrs: Record<string, number> = {};
  if (sourceStart && sourceStart >= 1) {
    attrs['data-source-line'] = sourceStart;
    attrs['data-source-end-line'] = sourceEnd && sourceEnd >= sourceStart ? sourceEnd : sourceStart;
  }

  return (
    <div
      {...attrs}
      data-mermaid-block="true"
      className="group relative my-4 overflow-x-auto rounded-[8px] border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-4"
    >
      {svg && (
        <button
          type="button"
          data-testid="mermaid-zoom-btn"
          aria-label="放大查看 Mermaid 图"
          title="全屏放大"
          onClick={() => setZoomOpen(true)}
          className="absolute right-2.5 top-2.5 inline-flex items-center gap-1 rounded border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)] px-2 py-1 text-[11px] font-medium text-muted-foreground opacity-85 transition-opacity hover:bg-[var(--surface-hover)] hover:text-foreground group-hover:opacity-100"
        >
          <Maximize2 className="h-3 w-3" />
          <span>放大</span>
        </button>
      )}
      {svg ? (
        <div
          className="flex justify-center [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre className="m-0 overflow-x-auto font-mono text-xs leading-relaxed text-muted-foreground">
          <code>{code}</code>
        </pre>
      )}
      {zoomOpen && svg && (
        <MermaidZoomModal svg={svg} onClose={() => setZoomOpen(false)} />
      )}
    </div>
  );
});

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

const MarkdownCodeBlock = memo(function MarkdownCodeBlock({
  rawCode,
  lang,
  sourceAttrs,
  fallbackChildren,
}: {
  rawCode: string;
  lang: string | null;
  sourceAttrs: Record<string, number>;
  fallbackChildren?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const highlighted = useMemo(
    () => (rawCode ? highlightCodeSnippet(rawCode, lang) : null),
    [lang, rawCode],
  );

  const handleCopy = () => {
    if (!rawCode) return;
    void copyTextToClipboard(rawCode).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1800);
    });
  };

  return (
    <div
      {...sourceAttrs}
      data-testid="markdown-code-block"
      className="group relative my-4 overflow-hidden rounded-[8px] border border-[var(--surface-hairline)] bg-[var(--surface-card)]"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--surface-divider)] bg-[var(--surface-sidebar)] px-3.5 py-1.5 text-[11px] text-muted-foreground">
        <span className="font-mono font-medium uppercase tracking-wide">
          {lang || 'text'}
        </span>
        {rawCode && (
          <button
            type="button"
            data-testid="markdown-code-copy-btn"
            aria-label={copied ? '已复制代码' : '复制代码'}
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium text-muted-foreground opacity-80 transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground group-hover:opacity-100"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-[var(--gba-green)]" />
                <span className="text-[var(--gba-green)]">已复制</span>
              </>
            ) : (
              <>
                <Copy className="h-3 w-3" />
                <span>复制</span>
              </>
            )}
          </button>
        )}
      </div>
      <pre className="m-0 overflow-x-auto px-4 py-3 font-mono text-[13px] leading-[1.6] text-foreground">
        {highlighted !== null ? (
          <code
            className={lang ? `language-${lang}` : undefined}
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        ) : (
          fallbackChildren
        )}
      </pre>
    </div>
  );
});

const FrontmatterCard = memo(function FrontmatterCard({
  entries,
  lineCount,
}: {
  entries: readonly FrontmatterEntry[];
  lineCount: number;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <section
      data-testid="markdown-frontmatter-card"
      data-source-line={1}
      data-source-end-line={Math.max(1, lineCount)}
      className="mb-5 overflow-hidden rounded-[8px] border border-[var(--surface-hairline)] bg-[var(--surface-sidebar)]"
    >
      <button
        type="button"
        data-testid="markdown-frontmatter-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2 text-left text-xs font-medium text-muted-foreground transition-colors hover:bg-[var(--surface-hover)] hover:text-foreground"
      >
        <span className="inline-flex items-center gap-1.5">
          {expanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          <span>Frontmatter · {entries.length} 项</span>
        </span>
        <span className="text-[11px] opacity-75">{expanded ? '收起' : '展开'}</span>
      </button>
      {expanded && (
        <div
          data-testid="markdown-frontmatter-body"
          className="border-t border-[var(--surface-divider)] bg-[var(--surface-card)] px-3.5 py-2.5"
        >
          <dl className="grid grid-cols-[minmax(88px,auto)_1fr] gap-x-4 gap-y-1.5 text-xs">
            {entries.map((entry) => (
              <div key={entry.key} className="contents">
                <dt className="truncate font-mono font-medium text-muted-foreground">{entry.key}</dt>
                <dd className="min-w-0 break-words text-foreground">
                  {entry.isList && entry.items && entry.items.length > 0 ? (
                    <div className="flex flex-wrap gap-1">
                      {entry.items.map((item, idx) => (
                        <span
                          key={`${entry.key}-${idx}`}
                          className="inline-block rounded bg-[var(--surface-sidebar)] px-1.5 py-0.5 font-mono text-[11px] text-foreground ring-1 ring-inset ring-[var(--surface-hairline)]"
                        >
                          {item}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <span>{entry.value || '—'}</span>
                  )}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </section>
  );
});

const CALLOUT_TITLE_COLOR_BY_KIND: Readonly<Record<CalloutKind, string>> = {
  note: 'text-[var(--gba-brand)]',
  tip: 'text-[var(--gba-green)]',
  important: 'text-[#7c3aed] dark:text-[#a78bfa]',
  warning: 'text-[var(--gba-gold)]',
  caution: 'text-[var(--gba-red)]',
};

function renderCalloutIcon(kind: CalloutKind): ReactNode {
  const iconClass = 'h-4 w-4 shrink-0';
  switch (kind) {
    case 'note':
      return <Info className={iconClass} />;
    case 'tip':
      return <Lightbulb className={iconClass} />;
    case 'important':
      return <AlertOctagon className={iconClass} />;
    case 'warning':
      return <AlertTriangle className={iconClass} />;
    case 'caution':
      return <Flame className={iconClass} />;
  }
}

function extractCalloutFromBlockquoteChildren(children: ReactNode): {
  meta: CalloutMeta;
  bodyChildren: ReactNode[];
} | null {
  const childArray = Children.toArray(children);
  const firstElIdx = childArray.findIndex(
    (item) => isValidElement(item) || (typeof item === 'string' && item.trim().length > 0),
  );
  if (firstElIdx < 0) return null;

  const firstEl = childArray[firstElIdx];
  if (!isValidElement<{ children?: ReactNode }>(firstEl)) {
    return null;
  }

  const pChildren = Children.toArray(firstEl.props.children);
  if (pChildren.length === 0 || typeof pChildren[0] !== 'string') {
    return null;
  }

  const parsed = parseCalloutLeadText(pChildren[0]);
  if (!parsed) return null;

  const restPChildren = pChildren.slice(1);
  // If hard-break (`<br />`) directly follows `[!KIND]` on the first line, strip it cleanly.
  let cleanedRestPChildren = restPChildren;
  if (
    parsed.remainderText === null
    && cleanedRestPChildren.length > 0
    && isValidElement(cleanedRestPChildren[0])
    && cleanedRestPChildren[0].type === 'br'
  ) {
    cleanedRestPChildren = cleanedRestPChildren.slice(1);
  }

  const nextPChildren: ReactNode[] = [];
  if (parsed.remainderText !== null && parsed.remainderText.length > 0) {
    nextPChildren.push(parsed.remainderText);
  }
  nextPChildren.push(...cleanedRestPChildren);

  const hasFirstParagraphBody = nextPChildren.some(
    (item) => typeof item !== 'string' || item.trim().length > 0,
  );

  const bodyChildren: ReactNode[] = [...childArray.slice(0, firstElIdx)];
  if (hasFirstParagraphBody) {
    bodyChildren.push(
      cloneElement(firstEl as ReactElement<{ children?: ReactNode }>, undefined, ...nextPChildren),
    );
  }
  bodyChildren.push(...childArray.slice(firstElIdx + 1));

  return {
    meta: parsed.meta,
    bodyChildren,
  };
}

const AuthMarkdownImage = memo(function AuthMarkdownImage({
  src,
  alt,
  baseFilePath,
  projectId,
  remoteNodeId,
  onZoom,
}: {
  src?: string;
  alt?: string;
  baseFilePath: string;
  projectId: string | null;
  remoteNodeId?: string;
  onZoom: (url: string, label: string) => void;
}) {
  const resolvedLocalPath = useMemo(
    () => (src ? resolveRelativeAssetPath(baseFilePath, src) : null),
    [baseFilePath, src],
  );
  const [blobState, setBlobState] = useState<{ path: string; url: string } | null>(null);

  useEffect(() => {
    if (!resolvedLocalPath || !projectId) {
      return undefined;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    void (async () => {
      try {
        const response = isRemoteNode(remoteNodeId)
          ? await api.readFileBlob(projectId, resolvedLocalPath, {}, remoteNodeId)
          : await api.readFileBlob(projectId, resolvedLocalPath);
        if (!response.ok || cancelled) return;
        const blob = await response.blob();
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setBlobState({ path: resolvedLocalPath, url: createdUrl });
      } catch {
        // Keep broken image fallback if local asset cannot be read.
      }
    })();
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [projectId, remoteNodeId, resolvedLocalPath]);

  const effectiveSrc = resolvedLocalPath
    ? (blobState?.path === resolvedLocalPath ? blobState.url : undefined)
    : src;
  if (!effectiveSrc) {
    return (
      <span className="inline-block border border-[var(--surface-hairline)] bg-[var(--surface-bubble)] px-2 py-1 text-xs text-muted-foreground">
        {alt || src || '图片加载中…'}
      </span>
    );
  }

  return (
    <img
      src={effectiveSrc}
      alt={alt || ''}
      loading="lazy"
      onClick={() => onZoom(effectiveSrc, alt || '图片预览')}
      className="my-3 max-h-[520px] max-w-full cursor-zoom-in rounded-[6px] border border-[var(--surface-hairline)] bg-[var(--surface-card)] object-contain"
    />
  );
});

export type MarkdownReadOnlyBodyProps = {
  filePath: string;
  projectId: string | null;
  remoteNodeId?: string;
  content: string;
  showOutline: boolean;
  activeLine: number | null;
  followEnabled: boolean;
  modified: boolean;
  onOpenInTerminal?: (target: {
    filePath: string;
    line: number;
    source: 'button' | 'dblclick' | 'line-number';
  }) => void;
};

type HeadingDepthFilter = 1 | 2 | 3;

function useDocumentDarkMode(): boolean {
  const [isDark, setIsDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  );
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
      return undefined;
    }
    const root = document.documentElement;
    const observer = new MutationObserver(() => {
      setIsDark(root.classList.contains('dark'));
    });
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return isDark;
}

/**
 * Orca-grade read-only Markdown reader:
 * - Centered golden reading measure (`max-w-[60em]`), refined heading scale, zebra tables & task checkboxes;
 * - Collapsible left-side TOC panel with `H1` / `H2` / `H3` depth filter and `IntersectionObserver` scroll tracking;
 * - YAML frontmatter collapsible attribute card preserving exact `data-source-line` offsets;
 * - GitHub/Obsidian callouts (`NOTE`, `TIP`, `IMPORTANT`, `WARNING`, `CAUTION`);
 * - Rounded syntax-highlighted code blocks with language badge and one-click copy button;
 * - Mermaid diagram blocks with fullscreen zoom modal (`Esc` to close);
 * - Preserves `data-source-line`, single-click text selection, double-click terminal jump & Neovim sync.
 */
export function MarkdownReadOnlyBody({
  filePath,
  projectId,
  remoteNodeId,
  content,
  showOutline,
  activeLine,
  followEnabled,
  modified,
  onOpenInTerminal,
}: MarkdownReadOnlyBodyProps) {
  const isDarkMode = useDocumentDarkMode();
  const articleRef = useRef<HTMLElement | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; label: string } | null>(null);
  const [tocMaxDepth, setTocMaxDepth] = useState<HeadingDepthFilter>(3);
  const [scrollActiveOutline, setScrollActiveOutline] = useState<{
    filePath: string;
    line: number;
  } | null>(null);

  const parsedFrontmatter = useMemo(
    () => parseMarkdownFrontmatter(content),
    [content],
  );
  const { bodyContent, bodyLineOffset, entries: frontmatterEntries } = parsedFrontmatter;

  const outlineItems = useMemo<MarkdownHeadingItem[]>(() => {
    const rawItems = extractMarkdownOutline(bodyContent);
    if (bodyLineOffset === 0) return rawItems;
    return rawItems.map((item) => {
      const shiftedLine = item.line + bodyLineOffset;
      return {
        ...item,
        id: `md-heading-${shiftedLine}`,
        line: shiftedLine,
      };
    });
  }, [bodyContent, bodyLineOffset]);

  const visibleOutlineItems = useMemo(
    () => outlineItems.filter((item) => item.level <= tocMaxDepth),
    [outlineItems, tocMaxDepth],
  );

  // Derive nearest outline heading from Neovim cursor line when actively synced.
  const syncHeadingLine = useMemo<number | null>(() => {
    if (modified || activeLine === null || activeLine < 1) return null;
    let currentHeadingLine: number | null = null;
    for (const heading of outlineItems) {
      if (heading.line <= activeLine) currentHeadingLine = heading.line;
      else break;
    }
    return currentHeadingLine;
  }, [activeLine, modified, outlineItems]);

  // Sync highlight & non-focus-stealing scroll when Neovim cursor moves (paused when buffer is modified).
  useEffect(() => {
    const container = articleRef.current;
    if (!container) return;

    const prevHighlighted = container.querySelectorAll<HTMLElement>('[data-sync-active="true"]');
    prevHighlighted.forEach((el) => el.removeAttribute('data-sync-active'));

    if (modified || activeLine === null || activeLine < 1) return;

    const matched = findNearestSourceBlock(container, activeLine);
    if (!matched) return;
    matched.setAttribute('data-sync-active', 'true');

    if (followEnabled && typeof matched.scrollIntoView === 'function') {
      matched.scrollIntoView({
        behavior: readEffectiveReducedMotion() ? 'auto' : 'smooth',
        block: 'center',
      });
    }
  }, [activeLine, content, filePath, followEnabled, modified]);

  // Scroll-based TOC heading tracking via IntersectionObserver (graceful no-op in jsdom).
  useEffect(() => {
    const container = articleRef.current;
    if (
      !container
      || !showOutline
      || outlineItems.length === 0
      || typeof IntersectionObserver !== 'function'
    ) {
      return undefined;
    }
    const headingEls = Array.from(
      container.querySelectorAll<HTMLElement>('h1[data-source-line], h2[data-source-line], h3[data-source-line], h4[data-source-line]'),
    );
    if (headingEls.length === 0) return undefined;

    const scrollRoot = container.closest<HTMLElement>('.friday-file-reader') ?? null;
    const visibleLines = new Set<number>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const line = Number.parseInt((entry.target as HTMLElement).dataset.sourceLine ?? '', 10);
          if (!Number.isFinite(line) || line < 1) continue;
          if (entry.isIntersecting) visibleLines.add(line);
          else visibleLines.delete(line);
        }
        if (visibleLines.size > 0) {
          const topLine = Math.min(...visibleLines);
          setScrollActiveOutline({ filePath, line: topLine });
        }
      },
      { root: scrollRoot, rootMargin: '-8% 0px -70% 0px', threshold: 0 },
    );

    for (const el of headingEls) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [bodyContent, bodyLineOffset, filePath, outlineItems.length, showOutline]);

  const scopedScrollOutlineLine =
    scrollActiveOutline?.filePath === filePath ? scrollActiveOutline.line : null;
  const effectiveActiveOutlineLine =
    syncHeadingLine
    ?? scopedScrollOutlineLine
    ?? visibleOutlineItems[0]?.line
    ?? null;

  const handleArticleDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (!onOpenInTerminal) return;
    const target = event.target as HTMLElement | null;
    if (!target || target.closest('a, button')) return;
    const block = target.closest<HTMLElement>('[data-source-line]');
    if (!block) return;
    const line = Number.parseInt(block.dataset.sourceLine ?? '', 10);
    if (!Number.isFinite(line) || line < 1) return;
    onOpenInTerminal({
      filePath,
      line,
      source: 'dblclick',
    });
  };

  const handleOutlineClick = (heading: MarkdownHeadingItem) => {
    setScrollActiveOutline({ filePath, line: heading.line });
    const el = findNearestSourceBlock(articleRef.current, heading.line);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({
        behavior: readEffectiveReducedMotion() ? 'auto' : 'smooth',
        block: 'start',
      });
    }
  };

  const markdownComponents = useMemo<Components>(
    () => ({
      h1: ({ node, children, ...props }) => (
        <h1
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className="mb-4 mt-1 text-[1.85em] font-bold leading-tight tracking-[-0.02em] text-foreground"
        >
          {children}
        </h1>
      ),
      h2: ({ node, children, ...props }) => (
        <h2
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className="mb-3 mt-7 text-[1.4em] font-semibold leading-snug tracking-[-0.015em] text-foreground"
        >
          {children}
        </h2>
      ),
      h3: ({ node, children, ...props }) => (
        <h3
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className="mb-2 mt-5 text-[1.15em] font-semibold leading-snug text-foreground"
        >
          {children}
        </h3>
      ),
      h4: ({ node, children, ...props }) => (
        <h4
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className="mb-1.5 mt-4 text-[1.02em] font-semibold text-foreground"
        >
          {children}
        </h4>
      ),
      p: ({ node, children, ...props }) => (
        <p
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className="my-3 text-[15px] leading-[1.72] text-foreground/90"
        >
          {children}
        </p>
      ),
      ul: ({ node, children, className, ...props }) => {
        const isTaskList = typeof className === 'string' && className.includes('contains-task-list');
        return (
          <ul
            {...props}
            {...sourceLineAttrs(node, bodyLineOffset)}
            className={`my-3 space-y-1.5 text-[15px] leading-[1.72] text-foreground/90 ${
              isTaskList ? 'list-none pl-1' : 'list-disc pl-6'
            } ${className ?? ''}`.trim()}
          >
            {children}
          </ul>
        );
      },
      ol: ({ node, children, className, ...props }) => (
        <ol
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className={`my-3 list-decimal space-y-1.5 pl-6 text-[15px] leading-[1.72] text-foreground/90 ${className ?? ''}`.trim()}
        >
          {children}
        </ol>
      ),
      li: ({ node, children, className, ...props }) => (
        <li
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className={`leading-[1.72] ${className ?? ''}`.trim()}
        >
          {children}
        </li>
      ),
      blockquote: ({ node, children, ...props }) => {
        const callout = extractCalloutFromBlockquoteChildren(children);
        const lineAttrs = sourceLineAttrs(node, bodyLineOffset);
        if (callout) {
          const title = callout.meta.customTitle || callout.meta.label;
          return (
            <div
              {...lineAttrs}
              data-callout={callout.meta.kind}
              data-testid={`markdown-callout-${callout.meta.kind}`}
              className="friday-md-callout"
            >
              <div
                className={`mb-1.5 flex items-center gap-1.5 text-[13px] font-semibold ${CALLOUT_TITLE_COLOR_BY_KIND[callout.meta.kind]}`}
              >
                {renderCalloutIcon(callout.meta.kind)}
                <span>{title}</span>
              </div>
              {callout.bodyChildren.length > 0 && (
                <div className="text-[14.5px] leading-[1.68] text-foreground/90 [&>p:first-child]:mt-0 [&>p:last-child]:mb-0">
                  {callout.bodyChildren}
                </div>
              )}
            </div>
          );
        }
        return (
          <blockquote
            {...props}
            {...lineAttrs}
            className="my-4 rounded-r-[6px] border-l-[3px] border-[var(--gba-border-idle)] bg-[var(--surface-sidebar)] px-4 py-2 text-muted-foreground"
          >
            {children}
          </blockquote>
        );
      },
      hr: ({ node, ...props }) => (
        <hr
          {...props}
          {...sourceLineAttrs(node, bodyLineOffset)}
          className="my-6 border-t border-[var(--surface-divider)]"
        />
      ),
      table: ({ node, children, ...props }) => (
        <div
          {...sourceLineAttrs(node, bodyLineOffset)}
          data-testid="group-chat-markdown-table-wrap"
          className="my-4 max-w-full overflow-x-auto rounded-[8px] border border-[var(--surface-hairline)]"
        >
          <table {...props} className="w-full border-collapse text-left text-[13.5px]">
            {children}
          </table>
        </div>
      ),
      thead: ({ children, ...props }) => (
        <thead {...props} className="bg-[var(--surface-sidebar)] text-xs font-semibold text-muted-foreground">
          {children}
        </thead>
      ),
      th: ({ children, ...props }) => (
        <th {...props} className="border-b border-[var(--surface-hairline)] px-[14px] py-[8px]">
          {children}
        </th>
      ),
      td: ({ children, ...props }) => (
        <td {...props} className="border-b border-[var(--surface-divider)] px-[14px] py-[8px] align-top">
          {children}
        </td>
      ),
      a: ({ href, children, ...props }) => {
        const external = Boolean(href && /^(?:https?:\/\/|\/\/|mailto:|tel:)/i.test(href));
        return (
          <a
            {...props}
            href={href}
            target={external ? '_blank' : undefined}
            rel={external ? 'noopener noreferrer' : undefined}
            className="text-primary underline decoration-primary/40 underline-offset-2 hover:decoration-primary"
          >
            {children}
          </a>
        );
      },
      div: ({ node, children, ...props }) => (
        <div {...props} {...sourceLineAttrs(node, bodyLineOffset)}>
          {children}
        </div>
      ),
      pre: ({ node, children }) => {
        const firstChild = node?.children?.[0] as
          | {
              properties?: { className?: unknown };
              children?: Array<{ value?: unknown }>;
            }
          | undefined;
        const classes = firstChild?.properties?.className;
        const langClass = Array.isArray(classes)
          ? classes.find((cls): cls is string => typeof cls === 'string' && cls.startsWith('language-'))
          : undefined;
        const lang = langClass ? langClass.replace(/^language-/, '').toLowerCase() : null;
        const rawCode =
          firstChild?.children?.map((item) => (typeof item.value === 'string' ? item.value : '')).join('') ?? '';
        const cleanCode = rawCode.replace(/\n$/, '');

        if (lang === 'mermaid') {
          const start = node?.position?.start?.line;
          const end = node?.position?.end?.line;
          return (
            <MermaidDiagramBlock
              code={cleanCode}
              dark={isDarkMode}
              sourceStart={typeof start === 'number' ? start + bodyLineOffset : undefined}
              sourceEnd={typeof end === 'number' ? end + bodyLineOffset : undefined}
            />
          );
        }

        return (
          <MarkdownCodeBlock
            rawCode={cleanCode}
            lang={lang}
            sourceAttrs={sourceLineAttrs(node, bodyLineOffset)}
            fallbackChildren={children}
          />
        );
      },
      code: ({ className, children, ...props }) => {
        const isBlock = Boolean(className && /language-/.test(className));
        if (isBlock) {
          return (
            <code {...props} className={className}>
              {children}
            </code>
          );
        }
        return (
          <code
            {...props}
            className="rounded-sm bg-[var(--surface-bubble)] px-1.5 py-0.5 font-mono text-[13px] text-[var(--gba-blue)]"
          >
            {children}
          </code>
        );
      },
      img: ({ src, alt }) => (
        <AuthMarkdownImage
          src={src}
          alt={alt}
          baseFilePath={filePath}
          projectId={projectId}
          remoteNodeId={remoteNodeId}
          onZoom={(url, label) => setLightbox({ url, label })}
        />
      ),
    }),
    [bodyLineOffset, filePath, isDarkMode, projectId, remoteNodeId],
  );

  // Cursor and focus updates need no Markdown parse while the subscribed text is unchanged.
  const rendered = useMemo(
    () => (
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[rehypeKatex]}
        components={markdownComponents}
      >
        {bodyContent}
      </ReactMarkdown>
    ),
    [bodyContent, markdownComponents],
  );

  const showTocPanel = showOutline && outlineItems.length > 0;

  return (
    <div
      data-testid="file-viewer-markdown-layout"
      className="friday-md-layout flex min-h-full w-full items-start"
    >
      {showTocPanel && (
        <aside
          data-testid="file-viewer-outline"
          aria-label="本页目录"
          className="markdown-toc-panel w-[224px] shrink-0 self-stretch border-r border-[var(--surface-divider)] bg-[var(--surface-sidebar)]"
        >
          <div data-testid="markdown-toc-sticky-inner" className="sticky top-0 px-3 py-4">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <span className="text-[11.5px] font-semibold tracking-wide text-muted-foreground">
                本页目录
              </span>
              <div
                role="group"
                aria-label="目录层级过滤"
                className="inline-flex items-center rounded border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-0.5"
              >
                {([1, 2, 3] as const).map((depth) => {
                  const active = tocMaxDepth === depth;
                  return (
                    <button
                      key={depth}
                      type="button"
                      data-testid={`markdown-toc-depth-${depth}`}
                      aria-pressed={active}
                      onClick={() => setTocMaxDepth(depth)}
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold transition-colors ${
                        active
                          ? 'bg-[var(--gba-brand)] text-white'
                          : 'text-muted-foreground hover:bg-[var(--surface-hover)] hover:text-foreground'
                      }`}
                    >
                      H{depth}
                    </button>
                  );
                })}
              </div>
            </div>

            <nav className="max-h-[calc(100vh-180px)] space-y-0.5 overflow-y-auto border-l border-[var(--surface-divider)]">
              {visibleOutlineItems.length > 0 ? (
                visibleOutlineItems.map((heading) => {
                  const isActive = effectiveActiveOutlineLine === heading.line;
                  const indentClass =
                    heading.level <= 1
                      ? 'pl-2.5'
                      : heading.level === 2
                        ? 'pl-3.5'
                        : 'pl-5';
                  return (
                    <button
                      key={heading.id}
                      type="button"
                      data-testid={`file-viewer-outline-item-${heading.line}`}
                      data-active={isActive ? 'true' : 'false'}
                      onClick={() => handleOutlineClick(heading)}
                      className={`-ml-px block w-full truncate border-l-2 py-1 pr-2 text-left text-[12.5px] leading-snug transition-colors ${indentClass} ${
                        isActive
                          ? 'border-[var(--gba-brand)] bg-[var(--surface-active)] font-medium text-[var(--gba-blue)]'
                          : 'border-transparent text-muted-foreground hover:border-[var(--surface-hairline)] hover:text-foreground'
                      }`}
                      title={heading.text}
                    >
                      {heading.text}
                    </button>
                  );
                })
              ) : (
                <div className="px-2.5 py-2 text-[11.5px] text-muted-foreground">
                  当前层级下无标题
                </div>
              )}
            </nav>
          </div>
        </aside>
      )}

      <div className="min-w-0 flex-1 px-6 py-7 sm:px-9">
        <article
          ref={articleRef}
          data-testid="file-viewer-markdown-body"
          onDoubleClick={handleArticleDoubleClick}
          className="friday-md-prose mx-auto w-full min-w-0 max-w-[60em] select-text"
        >
          {frontmatterEntries.length > 0 && (
            <FrontmatterCard key={filePath} entries={frontmatterEntries} lineCount={bodyLineOffset} />
          )}
          {rendered}
        </article>
      </div>

      {lightbox && (
        <ImageLightboxModal
          src={lightbox.url}
          filename={lightbox.label}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  );
}
