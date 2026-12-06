import { useEffect, useImperativeHandle, useRef, useState } from 'react';
import type { CSSProperties, MutableRefObject } from 'react';
import Vditor from 'vditor';
import 'vditor/dist/index.css';

import { api } from '@/shared/api';

type VditorMarkdownProps = {
  value: string;
  path: string;
  projectId: string;
  dark: boolean;
  fontSize: number;
  onChange: (value: string) => void;
  readValueRef: MutableRefObject<(() => string) | null>;
};

/** Used by CodeEditor for Vditor's existing Typora-style instant rendering, with local assets. */
export default function VditorMarkdown({ value, path, projectId, dark, fontSize, onChange, readValueRef }: VditorMarkdownProps) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Vditor | null>(null);
  const latestValue = useRef(value);
  const canonicalValue = useRef('');
  const change = useRef(onChange);
  // Initialization waits for the locally served Lute engine; keep an honest loading indicator until then.
  const [ready, setReady] = useState(false);
  useEffect(() => { change.current = onChange; }, [onChange]);
  // Blob URLs are display-only; never write authenticated resource URLs into Markdown files.
  const resources = useRef(new Map<string, { url: string; source: string }>());
  const restorePaths = (markdown: string) => {
    for (const resource of resources.current.values()) markdown = markdown.split(resource.url).join(resource.source);
    return markdown;
  };
  // Read before save/close/mode-switch, even when Vditor's input notification is still debounced.
  useImperativeHandle(readValueRef, () => () => {
    const markdown = restorePaths(editor.current?.getValue() ?? latestValue.current);
    return markdown === canonicalValue.current ? latestValue.current : markdown;
  }, []);

  useEffect(() => {
    if (!host.current) return;
    let disposed = false;
    const assets = resources.current;
    const pending = new Set<string>();
    const resolveImages = () => {
      host.current?.querySelectorAll<HTMLImageElement>('img').forEach((image) => {
        const source = image.getAttribute('src') || '';
        if (!source || (/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(source) && !/^(?:[a-z]:[\\/]|file:)/i.test(source))) return;
        const resource = resources.current.get(source);
        if (resource) { image.src = resource.url; return; }
        if (pending.has(source)) return;
        pending.add(source);
        let resolvedPath: string;
        try { resolvedPath = decodeURIComponent(new URL(source.replace(/\\/g, '/'), `file:///${path.replace(/\\/g, '/')}`).pathname).replace(/^\/([a-z]:)/i, '$1'); }
        catch { return; }
        void api.readFileBlob(projectId, resolvedPath).then(async (response) => {
          if (!response.ok) return;
          const blob = await response.blob();
          if (disposed) return;
          resources.current.set(source, { url: URL.createObjectURL(blob), source });
          resolveImages();
        }).catch(() => { /* Keep the image's normal error display when a referenced file is missing. */ });
      });
    };
    const observer = new MutationObserver(resolveImages);
    observer.observe(host.current, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
    const instance = new Vditor(host.current, {
      value: latestValue.current, mode: 'ir', height: '100%', minHeight: 0,
      cdn: `${window.location.origin}/vditor`, lang: 'zh_CN',
      cache: { enable: false }, theme: dark ? 'dark' : 'classic',
      toolbar: ['undo', 'redo', '|', 'headings', 'bold', 'italic', 'strike', '|', 'list', 'ordered-list', 'check', 'quote', 'code', 'inline-code', 'link', 'table', '|', 'outline'],
      toolbarConfig: { pin: true }, outline: { enable: false, position: 'left' },
      preview: { math: { engine: 'KaTeX' }, hljs: { style: dark ? 'dracula' : 'github' }, theme: { current: dark ? 'dark' : 'light', path: `${window.location.origin}/vditor/dist/css/content-theme` } },
      input: (markdown) => {
        if (disposed) return;
        const source = restorePaths(markdown);
        latestValue.current = canonicalValue.current = source;
        change.current(source);
      },
      blur: (markdown) => {
        if (disposed) return;
        const source = restorePaths(markdown);
        if (source !== canonicalValue.current) { latestValue.current = canonicalValue.current = source; change.current(source); }
      },
      after: () => { if (!disposed) { canonicalValue.current = restorePaths(instance.getValue()); setReady(true); resolveImages(); } },
    });
    editor.current = instance;
    return () => {
      disposed = true;
      observer.disconnect();
      instance.destroy();
      editor.current = null;
      for (const resource of assets.values()) URL.revokeObjectURL(resource.url);
      assets.clear();
    };
    // The parent keys this adapter by file. Theme and content updates use Vditor's own APIs below.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [path, projectId]);
  useEffect(() => {
    if (!ready || !editor.current || latestValue.current === value) return;
    latestValue.current = value;
    editor.current.setValue(value, true);
    canonicalValue.current = restorePaths(editor.current.getValue());
  }, [value, ready]);
  useEffect(() => {
    if (ready) editor.current?.setTheme(dark ? 'dark' : 'classic', dark ? 'dark' : 'light', dark ? 'dracula' : 'github', `${window.location.origin}/vditor/dist/css/content-theme`);
  }, [dark, ready]);
  return <div className="relative h-full min-h-0" style={{ '--workspace-editor-font-size': `${fontSize}px` } as CSSProperties}>
    <div ref={host} className="workspace-markdown h-full" />
    {!ready && <div role="status" className="absolute inset-0 grid place-items-center bg-background text-sm text-muted-foreground">正在加载 Markdown…</div>}
  </div>;
}
