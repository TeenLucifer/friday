import { memo, useEffect, useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import { AlertCircle, ChevronLeft, Loader2, RefreshCw, WrapText } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';

import {
  isImageArtifactPath,
  loadAuthenticatedChatImageUrl,
} from '@/modules/group-chat';
import { useNodes } from '@/modules/nodes';
import { api, readApiErrorMessage, readApiJson } from '@/shared/api';
import { getCurrentSelfPeerId, isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';

export type MobileFilePreviewViewProps = {
  filePath: string;
  nodeId: string;
  title: string;
  onBack: () => void;
};

type ProjectSummaryLite = {
  name?: string;
  projectId?: string;
  path?: string;
  fullPath?: string;
};

type FileLoadState =
  | { key: string; status: 'loading' }
  | { key: string; status: 'error'; message: string }
  | { key: string; status: 'binary' }
  | { key: string; status: 'image'; imageUrl: string }
  | { key: string; status: 'text'; content: string };

// Lightweight cache per nodeId so repeated file previews don't re-fetch `/api/projects`.
const nodeProjectsCache = new Map<string, ProjectSummaryLite[]>();

/** Clears the cached project root lookup map (used by unit tests between cases). */
export function clearMobileFilePreviewProjectCache(): void {
  nodeProjectsCache.clear();
}

function isMarkdownFile(filePath: string, title: string): boolean {
  const cleanPath = filePath.trim().split(/[?#]/)[0] ?? '';
  const cleanTitle = title.trim();
  return /\.(?:md|markdown|mdx)$/i.test(cleanPath) || /\.(?:md|markdown|mdx)$/i.test(cleanTitle);
}

function normalizePathForCompare(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isPathWithinRoot(targetNorm: string, rootNorm: string): boolean {
  if (!rootNorm) return false;
  return targetNorm === rootNorm || targetNorm.startsWith(`${rootNorm}/`);
}

async function resolveProjectIdForFile(
  filePath: string,
  normalizedNode: string,
  selfPeerId: string,
): Promise<string | null> {
  let projects = nodeProjectsCache.get(normalizedNode);
  if (!projects) {
    try {
      const response = isRemoteNode(normalizedNode, selfPeerId)
        ? await api.projects(normalizedNode)
        : await api.projects();
      if (!response.ok) {
        return null;
      }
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

  const targetNorm = normalizePathForCompare(filePath);
  let bestId: string | null = null;
  let bestLen = -1;

  for (const proj of projects) {
    const id = proj.projectId?.trim() || proj.name?.trim() || '';
    if (!id) continue;
    const root = normalizePathForCompare(proj.fullPath || proj.path || '');
    if (isPathWithinRoot(targetNorm, root) && root.length > bestLen) {
      bestId = id;
      bestLen = root.length;
    }
  }

  if (bestId) return bestId;
  const first = projects.find((p) => p.projectId?.trim() || p.name?.trim());
  return first?.projectId?.trim() || first?.name?.trim() || null;
}

function isExternalMarkdownHref(href?: string): boolean {
  const trimmed = href?.trim() ?? '';
  if (!trimmed || trimmed.startsWith('#')) return false;
  return /^(?:https?:\/\/|\/\/|mailto:|tel:)/i.test(trimmed) || !trimmed.startsWith('/');
}

const REMARK_PLUGINS: ComponentProps<typeof ReactMarkdown>['remarkPlugins'] = [
  remarkGfm,
  remarkMath,
];

const REHYPE_PLUGINS: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [
  [rehypeKatex, { throwOnError: false, strict: false }],
];

const FILE_MARKDOWN_COMPONENTS: ComponentProps<typeof ReactMarkdown>['components'] = {
  a: ({ href, children, ...rest }) => {
    const external = isExternalMarkdownHref(href);
    return (
      <a
        href={href}
        {...rest}
        {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
      >
        {children}
      </a>
    );
  },
  table: ({ children, ...rest }) => (
    <div
      data-testid="group-chat-markdown-table-wrap"
      className="my-3 max-w-full overflow-x-auto"
    >
      <table {...rest}>{children}</table>
    </div>
  ),
  pre: ({ children, ...rest }) => (
    <pre
      {...rest}
      className="my-3 max-w-full overflow-x-auto rounded-xl bg-black/[0.06] p-3 text-[13px] leading-relaxed dark:bg-black/35"
    >
      {children}
    </pre>
  ),
};

/**
 * Full-screen mobile read-only file preview page:
 * - Zero Monaco/CodeMirror imports (M-CR-2 lightweight code-split compliance)
 * - Supports Markdown (GFM + KaTeX + local horizontal table/formula scroll + safe external links),
 *   plain text/code (with wrap toggle), and images
 * - Reuses existing `/api/file-tree/projects/:projectId/file` API with canonical `selfPeerId` cross-node routing
 */
export const MobileFilePreviewView = memo(function MobileFilePreviewView({
  filePath,
  nodeId,
  title,
  onBack,
}: MobileFilePreviewViewProps) {
  const { selfPeerId: ctxSelfPeerId } = useNodes();
  const selfPeerId = ctxSelfPeerId || getCurrentSelfPeerId();
  const normalizedNodeId = normalizePeerId(nodeId, selfPeerId);

  // Toggles soft-wrap vs horizontal scroll for non-Markdown plain text/code files.
  const [wrapLines, setWrapLines] = useState(true);
  // Incremented when the user taps "重试" to re-trigger the file fetch.
  const [reloadNonce, setReloadNonce] = useState(0);

  const loadKey = `${normalizedNodeId}::${filePath}::${reloadNonce}`;
  // Async file load result keyed by `loadKey` so stale results immediately show loading state.
  const [loadState, setLoadState] = useState<FileLoadState>({ key: loadKey, status: 'loading' });

  const isImage = useMemo(() => isImageArtifactPath(filePath), [filePath]);
  const isMarkdown = useMemo(() => !isImage && isMarkdownFile(filePath, title), [filePath, isImage, title]);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        if (isImage) {
          const url = await loadAuthenticatedChatImageUrl(filePath, normalizedNodeId);
          if (cancelled) return;
          setLoadState(
            url
              ? { key: loadKey, status: 'image', imageUrl: url }
              : { key: loadKey, status: 'error', message: '无法加载图片文件' },
          );
          return;
        }

        const projectId = await resolveProjectIdForFile(filePath, normalizedNodeId, selfPeerId);
        if (cancelled) return;
        if (!projectId) {
          setLoadState({
            key: loadKey,
            status: 'error',
            message: '无法解析文件所属工作区，请稍后重试',
          });
          return;
        }

        const response = isRemoteNode(normalizedNodeId, selfPeerId)
          ? await api.readFile(projectId, filePath, normalizedNodeId)
          : await api.readFile(projectId, filePath);
        if (cancelled) return;

        if (!response.ok) {
          const payload = await response.json().catch(() => null);
          const message =
            response.status === 404
              ? '文件不存在或已被移除'
              : response.status === 403
                ? '无权访问该文件'
                : readApiErrorMessage(payload) || '读取文件失败';
          setLoadState({ key: loadKey, status: 'error', message });
          return;
        }

        const data = await readApiJson<{ content?: string }>(response);
        if (cancelled) return;
        const text = typeof data?.content === 'string' ? data.content : '';
        setLoadState(
          text.includes('\0')
            ? { key: loadKey, status: 'binary' }
            : { key: loadKey, status: 'text', content: text },
        );
      } catch (err) {
        if (cancelled) return;
        setLoadState({
          key: loadKey,
          status: 'error',
          message: err instanceof Error ? err.message : '读取文件失败',
        });
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [filePath, isImage, loadKey, normalizedNodeId, selfPeerId]);

  const activeState: FileLoadState =
    loadState.key === loadKey ? loadState : { key: loadKey, status: 'loading' };

  return (
    <div
      data-testid="mobile-file-preview-view"
      className="flex h-full w-full flex-col overflow-hidden bg-[#F4F5F7] text-[#111827] dark:bg-[#0D0F14] dark:text-[#F3F4F6]"
    >
      {/* Topbar */}
      <header
        data-testid="mobile-file-preview-topbar"
        className="shrink-0 bg-[#FFFFFF] dark:bg-[#171B24]"
        style={{ paddingTop: 'env(safe-area-inset-top)' }}
      >
        <div className="flex h-12 items-center justify-between px-1">
          <button
            type="button"
            data-testid="mobile-file-preview-back"
            aria-label="返回"
            onClick={onBack}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[#111827] active:bg-black/[0.06] dark:text-[#F3F4F6] dark:active:bg-white/[0.08]"
          >
            <ChevronLeft className="h-6 w-6" />
          </button>

          <div className="flex min-w-0 flex-1 flex-col items-center justify-center px-2">
            <h1
              data-testid="mobile-file-preview-title"
              className="max-w-full truncate text-[16px] font-semibold leading-tight tracking-tight"
            >
              {title}
            </h1>
            <div className="max-w-full truncate text-[11px] leading-tight text-[#7C8598]">
              {filePath}
            </div>
          </div>

          {!isImage && !isMarkdown ? (
            <button
              type="button"
              data-testid="mobile-file-preview-wrap-toggle"
              aria-label={wrapLines ? '切换横向滚动' : '切换自动换行'}
              onClick={() => setWrapLines((prev) => !prev)}
              className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full ${
                wrapLines ? 'text-[#2563EB] dark:text-[#60A5FA]' : 'text-[#7C8598]'
              }`}
            >
              <WrapText className="h-5 w-5" />
            </button>
          ) : (
            <span aria-hidden="true" className="h-11 w-11 shrink-0" />
          )}
        </div>
      </header>

      {/* Read-only file body */}
      <div
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3.5 py-4"
        style={{ paddingBottom: 'max(24px, env(safe-area-inset-bottom))' }}
      >
        {activeState.status === 'loading' ? (
          <div
            data-testid="mobile-file-preview-loading"
            className="flex h-full flex-col items-center justify-center gap-2 text-[13px] text-[#7C8598]"
          >
            <Loader2 className="h-5 w-5 animate-spin" />
            <span>正在加载文件…</span>
          </div>
        ) : activeState.status === 'error' ? (
          <div
            data-testid="mobile-file-preview-error"
            className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
          >
            <AlertCircle className="h-8 w-8 text-[#7C8598]" />
            <p className="text-[14px] text-[#7C8598]">{activeState.message}</p>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full bg-[#2563EB] px-4 py-1.5 text-[14px] font-medium text-white active:opacity-85"
            >
              <RefreshCw className="h-4 w-4" />
              <span>重试</span>
            </button>
          </div>
        ) : activeState.status === 'binary' ? (
          <div
            data-testid="mobile-file-preview-binary"
            className="rounded-2xl bg-[#FFFFFF] px-4 py-10 text-center text-[14px] text-[#7C8598] dark:bg-[#171B24]"
          >
            暂不支持在手机端预览该二进制文件
          </div>
        ) : activeState.status === 'image' ? (
          <div className="flex justify-center rounded-2xl bg-[#FFFFFF] p-3 dark:bg-[#171B24]">
            <img
              src={activeState.imageUrl}
              alt={title}
              data-testid="mobile-file-preview-image"
              className="max-h-[75dvh] max-w-full rounded-xl object-contain"
            />
          </div>
        ) : isMarkdown ? (
          <article
            data-testid="mobile-file-preview-markdown"
            className="rounded-2xl bg-[#FFFFFF] p-4 dark:bg-[#171B24]"
          >
            <div className="prose prose-sm max-w-none break-words text-[15px] leading-[1.6] text-[#111827] dark:prose-invert dark:text-[#E5E7EB] prose-code:rounded prose-code:bg-black/[0.06] prose-code:px-1 prose-code:py-0.5 prose-code:text-[13px] prose-code:before:content-none prose-code:after:content-none dark:prose-code:bg-white/[0.08] [&_.katex-display]:max-w-full [&_.katex-display]:overflow-x-auto">
              <ReactMarkdown
                remarkPlugins={REMARK_PLUGINS}
                rehypePlugins={REHYPE_PLUGINS}
                components={FILE_MARKDOWN_COMPONENTS}
              >
                {activeState.content}
              </ReactMarkdown>
            </div>
          </article>
        ) : (
          <div
            data-testid="mobile-file-preview-text"
            className="rounded-2xl bg-[#FFFFFF] p-3.5 dark:bg-[#171B24]"
          >
            <pre
              className={`max-w-full overflow-x-auto font-mono text-[13px] leading-relaxed text-[#111827] dark:text-[#E5E7EB] ${
                wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'
              }`}
            >
              {activeState.content}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
});
