import { useEffect, useMemo, useRef, useState } from 'react';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import lua from 'highlight.js/lib/languages/lua';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

import type { GitFileGutterData } from '@/modules/code-editor/types';
import { detectHljsLanguage } from '@/modules/code-editor/utils/fileReader';
import { readEffectiveReducedMotion } from '@/shared/reducedMotion';

let languagesRegistered = false;

export function ensureHljsLanguages(): void {
  if (languagesRegistered) return;
  languagesRegistered = true;
  hljs.registerLanguage('bash', bash);
  hljs.registerLanguage('sh', bash);
  hljs.registerLanguage('zsh', bash);
  hljs.registerLanguage('c', c);
  hljs.registerLanguage('cpp', cpp);
  hljs.registerLanguage('css', css);
  hljs.registerLanguage('diff', diff);
  hljs.registerLanguage('dockerfile', dockerfile);
  hljs.registerLanguage('go', go);
  hljs.registerLanguage('ini', ini);
  hljs.registerLanguage('toml', ini);
  hljs.registerLanguage('java', java);
  hljs.registerLanguage('javascript', javascript);
  hljs.registerLanguage('js', javascript);
  hljs.registerLanguage('jsx', javascript);
  hljs.registerLanguage('json', json);
  hljs.registerLanguage('lua', lua);
  hljs.registerLanguage('makefile', makefile);
  hljs.registerLanguage('markdown', markdown);
  hljs.registerLanguage('md', markdown);
  hljs.registerLanguage('python', python);
  hljs.registerLanguage('py', python);
  hljs.registerLanguage('rust', rust);
  hljs.registerLanguage('rs', rust);
  hljs.registerLanguage('scss', scss);
  hljs.registerLanguage('sql', sql);
  hljs.registerLanguage('typescript', typescript);
  hljs.registerLanguage('ts', typescript);
  hljs.registerLanguage('tsx', typescript);
  hljs.registerLanguage('xml', xml);
  hljs.registerLanguage('html', xml);
  hljs.registerLanguage('yaml', yaml);
  hljs.registerLanguage('yml', yaml);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Splits highlighted HTML into per-line fragments while balancing multi-line `<span>` tags. */
export function splitHighlightedHtmlByLines(html: string): string[] {
  const rawLines = html.split('\n');
  const openTagStack: string[] = [];
  const balanced: string[] = [];

  for (const rawLine of rawLines) {
    const prefix = openTagStack.join('');
    const tagPattern = /<\/?span(?:\s+[^>]*)?>/gi;
    let match: RegExpExecArray | null = tagPattern.exec(rawLine);
    while (match) {
      const token = match[0];
      if (token.startsWith('</')) {
        openTagStack.pop();
      } else {
        openTagStack.push(token);
      }
      match = tagPattern.exec(rawLine);
    }
    const suffix = '</span>'.repeat(openTagStack.length);
    balanced.push(`${prefix}${rawLine}${suffix}`);
  }
  return balanced;
}

export function highlightCodeToLines(content: string, language: string | null): string[] {
  ensureHljsLanguages();
  // Avoid expensive highlighting on huge single-line or >250KB files.
  if (content.length > 250_000) {
    return content.split(/\r?\n/).map(escapeHtml);
  }
  const normalized = content.replace(/\r\n/g, '\n');
  try {
    const html =
      language && hljs.getLanguage(language)
        ? hljs.highlight(normalized, { language, ignoreIllegals: true }).value
        : escapeHtml(normalized);
    return splitHighlightedHtmlByLines(html);
  } catch {
    return normalized.split('\n').map(escapeHtml);
  }
}

export function highlightCodeSnippet(code: string, language: string | null): string {
  ensureHljsLanguages();
  if (code.length > 100_000) return escapeHtml(code);
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    return escapeHtml(code);
  } catch {
    return escapeHtml(code);
  }
}

export type CodeLineSelectionQuote = {
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
  anchorElement: HTMLElement | null;
};

export type CodeReadOnlyBodyProps = {
  filePath: string;
  fileName: string;
  content: string;
  activeLine: number | null;
  followEnabled: boolean;
  modified: boolean;
  wrapLines?: boolean;
  gitGutter?: GitFileGutterData | null;
  clearLineSelectionNonce?: number;
  onLineSelectionQuote?: (payload: CodeLineSelectionQuote | null) => void;
  onOpenInTerminal?: (target: {
    filePath: string;
    line: number;
    source: 'button' | 'dblclick' | 'line-number';
  }) => void;
};

/** Pure read-only syntax-highlighted source code viewer with clickable line numbers, VS Code Git gutter bars, line quote selection, and cursor sync highlight. */
export function CodeReadOnlyBody({
  filePath,
  fileName,
  content,
  activeLine,
  followEnabled,
  modified,
  wrapLines = false,
  gitGutter = null,
  clearLineSelectionNonce = 0,
  onLineSelectionQuote,
  onOpenInTerminal,
}: CodeReadOnlyBodyProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [selectedRangeState, setSelectedRangeState] = useState<{
    nonce: number;
    anchor: number;
    start: number;
    end: number;
  } | null>(null);
  const selectedRange =
    selectedRangeState && selectedRangeState.nonce === clearLineSelectionNonce
      ? selectedRangeState
      : null;
  const language = useMemo(() => detectHljsLanguage(fileName, filePath), [fileName, filePath]);
  const rawLines = useMemo(() => content.replace(/\r\n/g, '\n').split('\n'), [content]);
  const linesHtml = useMemo(() => highlightCodeToLines(content, language), [content, language]);

  const handleToggleLineQuote = (
    lineNumber: number,
    shiftKey: boolean,
    anchorElement: HTMLElement | null,
  ) => {
    if (!onLineSelectionQuote) return;
    if (!shiftKey && selectedRange && selectedRange.start === lineNumber && selectedRange.end === lineNumber) {
      setSelectedRangeState(null);
      onLineSelectionQuote(null);
      return;
    }
    const nextRange =
      shiftKey && selectedRange
        ? {
            nonce: clearLineSelectionNonce,
            anchor: selectedRange.anchor,
            start: Math.min(selectedRange.anchor, lineNumber),
            end: Math.max(selectedRange.anchor, lineNumber),
          }
        : {
            nonce: clearLineSelectionNonce,
            anchor: lineNumber,
            start: lineNumber,
            end: lineNumber,
          };
    setSelectedRangeState(nextRange);
    const snippet = rawLines.slice(nextRange.start - 1, nextRange.end).join('\n');
    const resolvedAnchor =
      containerRef.current?.querySelector<HTMLElement>(`[data-source-line="${nextRange.start}"]`)
      ?? anchorElement;
    onLineSelectionQuote({
      filePath,
      startLine: nextRange.start,
      endLine: nextRange.end,
      text: snippet,
      anchorElement: resolvedAnchor,
    });
  };
  const { addedLineSet, modifiedLineSet, deletedAfterLineSet } = useMemo(() => {
    if (!gitGutter || !gitGutter.isGitRepo) {
      return {
        addedLineSet: new Set<number>(),
        modifiedLineSet: new Set<number>(),
        deletedAfterLineSet: new Set<number>(),
      };
    }
    return {
      addedLineSet: new Set(gitGutter.addedLines),
      modifiedLineSet: new Set(gitGutter.modifiedLines),
      deletedAfterLineSet: new Set(gitGutter.deletedAfterLines),
    };
  }, [gitGutter]);

  const effectiveActiveLine =
    !modified && activeLine !== null && activeLine >= 1
      ? Math.min(activeLine, Math.max(1, linesHtml.length))
      : null;

  useEffect(() => {
    if (!followEnabled || effectiveActiveLine === null || !containerRef.current) return;
    const row = containerRef.current.querySelector<HTMLElement>(
      `[data-source-line="${effectiveActiveLine}"]`,
    );
    if (!row || typeof row.scrollIntoView !== 'function') return;
    row.scrollIntoView({
      behavior: readEffectiveReducedMotion() ? 'auto' : 'smooth',
      block: 'center',
    });
  }, [effectiveActiveLine, followEnabled, filePath]);

  return (
    <div
      ref={containerRef}
      data-testid="file-viewer-code-body"
      data-code-language={language ?? 'plaintext'}
      data-wrap-lines={wrapLines ? 'true' : 'false'}
      className="friday-readonly-code min-h-full w-full overflow-x-auto bg-[var(--surface-chat)] py-4 font-mono text-[13px] leading-[1.65] text-foreground"
    >
      <table className="w-full border-collapse">
        <tbody>
          {linesHtml.map((lineHtml, idx) => {
            const lineNumber = idx + 1;
            const isActive = effectiveActiveLine === lineNumber;
            const isGitAdded = addedLineSet.has(lineNumber);
            const isGitModified = !isGitAdded && modifiedLineSet.has(lineNumber);
            const hasTopDeletion = lineNumber === 1 && deletedAfterLineSet.has(0);
            const hasDeletionAfter = deletedAfterLineSet.has(lineNumber);
            const gitLineStatus = isGitAdded ? 'added' : isGitModified ? 'modified' : undefined;
            const isQuoteSelected = Boolean(
              selectedRange && lineNumber >= selectedRange.start && lineNumber <= selectedRange.end,
            );
            return (
              <tr
                key={lineNumber}
                data-source-line={lineNumber}
                data-source-end-line={lineNumber}
                data-sync-active={isActive ? 'true' : 'false'}
                data-quote-selected={isQuoteSelected ? 'true' : undefined}
                {...(gitLineStatus ? { 'data-git-line-status': gitLineStatus } : {})}
                className={
                  isQuoteSelected
                    ? 'group/line bg-[color-mix(in_srgb,var(--gba-blue)_14%,transparent)] shadow-[inset_3px_0_0_var(--gba-blue)]'
                    : isActive
                      ? 'group/line bg-primary/[0.10] shadow-[inset_3px_0_0_var(--gba-brand)] dark:bg-primary/[0.18]'
                      : 'group/line hover:bg-muted/40'
                }
              >
                <td className="relative w-[58px] shrink-0 select-none border-r border-[var(--surface-hairline)] pl-2.5 pr-3 text-right align-top">
                  {onLineSelectionQuote && (
                    <button
                      type="button"
                      data-testid={`code-line-select-${lineNumber}`}
                      data-quote-ignore="true"
                      aria-label={`选择第 ${lineNumber} 行用于引用（按住 Shift 多选）`}
                      aria-pressed={isQuoteSelected}
                      title="选行引用（Shift+点击可扩展多行）"
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        handleToggleLineQuote(
                          lineNumber,
                          event.shiftKey,
                          event.currentTarget.closest('tr'),
                        );
                      }}
                      className={`absolute left-1 top-0.5 inline-flex h-4 w-4 items-center justify-center font-mono text-[11px] leading-none transition-opacity ${
                        isQuoteSelected
                          ? 'bg-[color-mix(in_srgb,var(--gba-blue)_20%,transparent)] font-bold text-primary opacity-100'
                          : 'text-muted-foreground opacity-0 hover:bg-[var(--surface-hover)] hover:text-primary focus:opacity-100 group-hover/line:opacity-100'
                      }`}
                    >
                      +
                    </button>
                  )}
                  {isGitAdded && (
                    <span
                      data-testid={`git-gutter-added-${lineNumber}`}
                      data-git-gutter="added"
                      title="Git: 新增行"
                      aria-label={`第 ${lineNumber} 行：Git 新增`}
                      className="pointer-events-auto absolute inset-y-0 left-0 w-[3px] bg-emerald-500 dark:bg-emerald-400"
                    />
                  )}
                  {isGitModified && (
                    <span
                      data-testid={`git-gutter-modified-${lineNumber}`}
                      data-git-gutter="modified"
                      title="Git: 修改行"
                      aria-label={`第 ${lineNumber} 行：Git 修改`}
                      className="pointer-events-auto absolute inset-y-0 left-0 w-[3px] bg-blue-500 dark:bg-blue-400"
                    />
                  )}
                  {hasTopDeletion && (
                    <span
                      data-testid="git-gutter-deleted-0"
                      data-git-gutter="deleted"
                      title="Git: 文件顶部有删除行"
                      aria-label="文件顶部存在 Git 删除行"
                      className="pointer-events-auto absolute -top-[3px] left-0 z-10 h-0 w-0 border-y-[4px] border-l-[6px] border-y-transparent border-l-rose-500 dark:border-l-rose-400"
                    />
                  )}
                  {hasDeletionAfter && (
                    <span
                      data-testid={`git-gutter-deleted-${lineNumber}`}
                      data-git-gutter="deleted"
                      title={`Git: 第 ${lineNumber} 行下方有删除行`}
                      aria-label={`第 ${lineNumber} 行下方存在 Git 删除行`}
                      className="pointer-events-auto absolute -bottom-[4px] left-0 z-10 h-0 w-0 border-y-[4px] border-l-[6px] border-y-transparent border-l-rose-500 dark:border-l-rose-400"
                    />
                  )}
                  {onOpenInTerminal ? (
                    <button
                      type="button"
                      data-testid={`code-line-number-${lineNumber}`}
                      title={`在终端中跳转到第 ${lineNumber} 行（Shift+点击选行引用）`}
                      onClick={(event) => {
                        if (event.shiftKey && onLineSelectionQuote) {
                          event.preventDefault();
                          handleToggleLineQuote(
                            lineNumber,
                            true,
                            event.currentTarget.closest('tr'),
                          );
                          return;
                        }
                        onOpenInTerminal({
                          filePath,
                          line: lineNumber,
                          source: 'line-number',
                        });
                      }}
                      className={`inline-block w-full cursor-pointer py-0 text-right tabular-nums transition-colors ${
                        isActive
                          ? 'font-semibold text-primary'
                          : 'text-muted-foreground/65 hover:text-primary'
                      }`}
                    >
                      {lineNumber}
                    </button>
                  ) : (
                    <span
                      data-testid={`code-line-number-${lineNumber}`}
                      className={`inline-block w-full tabular-nums ${
                        isActive ? 'font-semibold text-primary' : 'text-muted-foreground/65'
                      }`}
                    >
                      {lineNumber}
                    </span>
                  )}
                </td>
                <td
                  onDoubleClick={() => {
                    if (!onOpenInTerminal) return;
                    onOpenInTerminal({
                      filePath,
                      line: lineNumber,
                      source: 'dblclick',
                    });
                  }}
                  className={
                    wrapLines
                      ? 'whitespace-pre-wrap break-words pl-3 pr-4 align-top'
                      : 'whitespace-pre pl-4 pr-6 align-top'
                  }
                  // Safe: highlight.js escapes all raw HTML entities and only emits span.hljs-* tags.
                  dangerouslySetInnerHTML={{ __html: lineHtml || '&nbsp;' }}
                />
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
