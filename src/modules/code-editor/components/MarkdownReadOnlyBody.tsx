import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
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
import { api } from '@/shared/api';
import { isRemoteNode } from '@/shared/nodeRouting';
import { readEffectiveReducedMotion } from '@/shared/reducedMotion';
import { ImageLightboxModal } from '@/shared/ui';

type HastPosition = {
  start?: { line?: number };
  end?: { line?: number };
};

type MarkdownNodeProp = {
  position?: HastPosition;
};

function sourceLineAttrs(node?: MarkdownNodeProp): Record<string, number> {
  const start = node?.position?.start?.line;
  if (typeof start !== 'number' || !Number.isFinite(start) || start < 1) {
    return {};
  }
  const end = node?.position?.end?.line;
  return {
    'data-source-line': start,
    'data-source-end-line': typeof end === 'number' && end >= start ? end : start,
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
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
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
          setSvg(rendered.svg);
        }
      } catch {
        if (!cancelled) {
          setFailed(true);
          setSvg(null);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [code, dark, safeId]);

  const attrs: Record<string, number> = {};
  if (sourceStart && sourceStart >= 1) {
    attrs['data-source-line'] = sourceStart;
    attrs['data-source-end-line'] = sourceEnd && sourceEnd >= sourceStart ? sourceEnd : sourceStart;
  }

  return (
    <div
      {...attrs}
      data-mermaid-block="true"
      className="my-4 overflow-x-auto border border-[var(--surface-hairline)] bg-[var(--surface-card)] p-4"
    >
      {svg ? (
        <div
          className="flex justify-center [&_svg]:max-w-full"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre className="m-0 overflow-x-auto font-mono text-xs leading-relaxed text-muted-foreground">
          <code>{failed ? code : code}</code>
        </pre>
      )}
    </div>
  );
});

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
  const [blobUrl, setBlobUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!resolvedLocalPath || !projectId) {
      setBlobUrl(null);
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
        setBlobUrl(createdUrl);
      } catch {
        // Keep broken image fallback if local asset cannot be read.
      }
    })();
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [projectId, remoteNodeId, resolvedLocalPath]);

  const effectiveSrc = resolvedLocalPath ? (blobUrl ?? undefined) : src;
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
      className="my-3 max-h-[520px] max-w-full cursor-zoom-in border border-[var(--surface-hairline)] bg-[var(--surface-card)] object-contain"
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

/**
 * Pure read-only Markdown reader matching DESIGN.md (`r2-read.png` / `r2-nvim.png`):
 * - Injects `data-source-line` / `data-source-end-line` on all rendered blocks;
 * - Single-click strictly preserves text selection, copy, links, and scrolling;
 * - Double-click on any content block invokes `onOpenInTerminal` at its source line;
 * - Active sync line smoothly highlights & scrolls nearest block without stealing terminal focus;
 * - Collapsible right-hand outline (`本页目录`), auto-hidden on narrow viewports (`< xl`).
 */
function useDocumentDarkMode(): boolean {
  const [isDark, setIsDark] = useState(
    () => typeof document !== 'undefined' && document.documentElement.classList.contains('dark'),
  );
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
      return undefined;
    }
    const root = document.documentElement;
    const sync = () => setIsDark(root.classList.contains('dark'));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return isDark;
}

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
  const [activeOutlineLine, setActiveOutlineLine] = useState<number | null>(null);

  const outlineItems = useMemo<MarkdownHeadingItem[]>(
    () => extractMarkdownOutline(content),
    [content],
  );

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

    // Update active outline heading to the nearest heading at or above activeLine.
    let currentHeadingLine: number | null = null;
    for (const heading of outlineItems) {
      if (heading.line <= activeLine) currentHeadingLine = heading.line;
      else break;
    }
    if (currentHeadingLine !== null) {
      setActiveOutlineLine(currentHeadingLine);
    }

    if (followEnabled && typeof matched.scrollIntoView === 'function') {
      matched.scrollIntoView({
        behavior: readEffectiveReducedMotion() ? 'auto' : 'smooth',
        block: 'center',
      });
    }
  }, [activeLine, content, filePath, followEnabled, modified, outlineItems]);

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
    setActiveOutlineLine(heading.line);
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
          {...sourceLineAttrs(node)}
          className="mb-4 mt-1 text-[28px] font-bold leading-tight tracking-tight text-foreground"
        >
          {children}
        </h1>
      ),
      h2: ({ node, children, ...props }) => (
        <h2
          {...props}
          {...sourceLineAttrs(node)}
          className="mb-3 mt-7 border-b border-[var(--surface-divider)] pb-1.5 text-[20px] font-semibold leading-snug text-foreground"
        >
          {children}
        </h2>
      ),
      h3: ({ node, children, ...props }) => (
        <h3
          {...props}
          {...sourceLineAttrs(node)}
          className="mb-2 mt-5 text-[16px] font-semibold leading-snug text-foreground"
        >
          {children}
        </h3>
      ),
      h4: ({ node, children, ...props }) => (
        <h4
          {...props}
          {...sourceLineAttrs(node)}
          className="mb-1.5 mt-4 text-[14.5px] font-semibold text-foreground"
        >
          {children}
        </h4>
      ),
      p: ({ node, children, ...props }) => (
        <p
          {...props}
          {...sourceLineAttrs(node)}
          className="my-3 text-[15px] leading-[1.78] text-foreground/90"
        >
          {children}
        </p>
      ),
      ul: ({ node, children, ...props }) => (
        <ul
          {...props}
          {...sourceLineAttrs(node)}
          className="my-3 list-disc space-y-1.5 pl-6 text-[15px] leading-[1.72] text-foreground/90"
        >
          {children}
        </ul>
      ),
      ol: ({ node, children, ...props }) => (
        <ol
          {...props}
          {...sourceLineAttrs(node)}
          className="my-3 list-decimal space-y-1.5 pl-6 text-[15px] leading-[1.72] text-foreground/90"
        >
          {children}
        </ol>
      ),
      li: ({ node, children, ...props }) => (
        <li {...props} {...sourceLineAttrs(node)} className="leading-[1.72]">
          {children}
        </li>
      ),
      blockquote: ({ node, children, ...props }) => (
        <blockquote
          {...props}
          {...sourceLineAttrs(node)}
          className="my-4 border-l-[3px] border-[var(--gba-border-idle)] bg-[var(--surface-sidebar)] px-4 py-2 text-muted-foreground"
        >
          {children}
        </blockquote>
      ),
      hr: ({ node, ...props }) => (
        <hr
          {...props}
          {...sourceLineAttrs(node)}
          className="my-6 border-t border-[var(--surface-divider)]"
        />
      ),
      table: ({ node, children, ...props }) => (
        <div
          {...sourceLineAttrs(node)}
          data-testid="group-chat-markdown-table-wrap"
          className="my-4 max-w-full overflow-x-auto border border-[var(--surface-hairline)]"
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
        <th {...props} className="border-b border-[var(--surface-hairline)] px-3 py-2">
          {children}
        </th>
      ),
      td: ({ children, ...props }) => (
        <td {...props} className="border-b border-[var(--surface-divider)] px-3 py-2 align-top">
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
        <div {...props} {...sourceLineAttrs(node)}>
          {children}
        </div>
      ),
      pre: ({ node, children, ...props }) => {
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

        if (lang === 'mermaid') {
          return (
            <MermaidDiagramBlock
              code={rawCode.replace(/\n$/, '')}
              dark={isDarkMode}
              sourceStart={node?.position?.start?.line}
              sourceEnd={node?.position?.end?.line}
            />
          );
        }

        if (rawCode) {
          const highlighted = highlightCodeSnippet(rawCode.replace(/\n$/, ''), lang);
          return (
            <pre
              {...props}
              {...sourceLineAttrs(node)}
              className="my-4 overflow-x-auto border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-4 py-3 font-mono text-[13px] leading-[1.6] text-foreground"
            >
              <code
                className={lang ? `language-${lang}` : undefined}
                dangerouslySetInnerHTML={{ __html: highlighted }}
              />
            </pre>
          );
        }

        return (
          <pre
            {...props}
            {...sourceLineAttrs(node)}
            className="my-4 overflow-x-auto border border-[var(--surface-hairline)] bg-[var(--surface-card)] px-4 py-3 font-mono text-[13px] leading-[1.6] text-foreground"
          >
            {children}
          </pre>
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
    [filePath, isDarkMode, projectId, remoteNodeId],
  );

  // Cursor and focus updates need no Markdown parse while the subscribed text is unchanged.
  const rendered = useMemo(() => (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[rehypeKatex]}
      components={markdownComponents}
    >
      {content}
    </ReactMarkdown>
  ), [content, markdownComponents]);

  return (
    <div
      data-testid="file-viewer-markdown-layout"
      className="friday-md-layout mx-auto flex min-h-full w-full max-w-[1160px] items-start gap-10 px-4 py-4 sm:px-8 sm:py-8 lg:px-12"
    >
      <article
        ref={articleRef}
        data-testid="file-viewer-markdown-body"
        onDoubleClick={handleArticleDoubleClick}
        className="friday-md-prose min-w-0 max-w-[780px] flex-1 select-text"
      >
        {rendered}
      </article>

      {showOutline && outlineItems.length > 0 && (
        <aside
          data-testid="file-viewer-outline"
          aria-label="本页目录"
          className="sticky top-6 hidden w-[210px] shrink-0 xl:block"
        >
          <div className="mb-2.5 text-[12px] font-semibold tracking-wide text-muted-foreground">
            本页目录
          </div>
          <nav className="max-h-[calc(100vh-180px)] space-y-1 overflow-y-auto border-l border-[var(--surface-divider)]">
            {outlineItems.map((heading) => {
              const isActive =
                activeOutlineLine === heading.line
                || (activeOutlineLine === null && outlineItems[0]?.line === heading.line);
              const indentClass =
                heading.level <= 1
                  ? 'pl-3'
                  : heading.level === 2
                    ? 'pl-3'
                    : heading.level === 3
                      ? 'pl-5'
                      : 'pl-7';
              return (
                <button
                  key={heading.id}
                  type="button"
                  data-testid={`file-viewer-outline-item-${heading.line}`}
                  onClick={() => handleOutlineClick(heading)}
                  className={`-ml-px block w-full truncate border-l-2 py-1 pr-2 text-left text-[12.5px] leading-snug transition-colors ${indentClass} ${
                    isActive
                      ? 'border-primary font-medium text-primary'
                      : 'border-transparent text-muted-foreground hover:border-[var(--surface-hairline)] hover:text-foreground'
                  }`}
                  title={heading.text}
                >
                  {heading.text}
                </button>
              );
            })}
          </nav>
        </aside>
      )}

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
