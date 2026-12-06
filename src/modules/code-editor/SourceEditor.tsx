import { useEffect, useMemo, useRef } from 'react';
import CodeMirror, { EditorView, keymap } from '@uiw/react-codemirror';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { oneDark } from '@codemirror/theme-one-dark';
import { unifiedMergeView } from '@codemirror/merge';
import { Prec } from '@codemirror/state';
import { vim, Vim } from '@replit/codemirror-vim';

import { useCodeEditorSettings } from '@/modules/code-editor/hooks/useCodeEditorSettings';
import { useTheme } from '@/shared/context/ThemeContext';
import type { CodeEditorFile } from '@/shared/types';

type SourceEditorActions = { onSave: () => void; onClose: () => void };

// Map each CodeMirror EditorView to its own save/close handlers so multi-pane Vim :w / :q never hit another split.
const editorViewActions = new WeakMap<EditorView, SourceEditorActions>();
let vimExRegistered = false;

function ensureVimExCommands() {
  if (vimExRegistered) return;
  vimExRegistered = true;
  Vim.defineEx('write', 'w', (cm: { cm6?: EditorView }) => {
    if (cm?.cm6) editorViewActions.get(cm.cm6)?.onSave();
  });
  Vim.defineEx('quit', 'q', (cm: { cm6?: EditorView }) => {
    if (cm?.cm6) editorViewActions.get(cm.cm6)?.onClose();
  });
  Vim.defineEx('wq', 'wq', (cm: { cm6?: EditorView }) => {
    if (!cm?.cm6) return;
    const handlers = editorViewActions.get(cm.cm6);
    handlers?.onSave();
    handlers?.onClose();
  });
}

type SourceEditorProps = {
  file: CodeEditorFile;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onClose: () => void;
};

/** Used by CodeEditor for source files and Markdown source, with per-pane Vim :w/:q commands. */
export default function SourceEditor({ file, value, onChange, onSave, onClose }: SourceEditorProps) {
  const { isDarkMode } = useTheme();
  const { wordWrap, showLineNumbers, fontSize, vimMode } = useCodeEditorSettings();
  const view = useRef<EditorView | null>(null);
  const actions = useRef<SourceEditorActions>({ onSave, onClose });
  const basicSetup = useMemo(() => ({ lineNumbers: showLineNumbers, foldGutter: showLineNumbers }), [showLineNumbers]);

  useEffect(() => {
    actions.current = { onSave, onClose };
    if (view.current) {
      editorViewActions.set(view.current, actions.current);
    }
  }, [onSave, onClose]);

  useEffect(() => {
    ensureVimExCommands();
  }, []);

  const extensions = useMemo(() => {
    const ext = file.name.split('.').pop()?.toLowerCase();
    const language = /^(js|jsx|ts|tsx|mjs|cjs)$/.test(ext || '') ? javascript({ jsx: /x$/.test(ext!), typescript: /^ts/.test(ext!) })
      : ext === 'json' ? json()
        : /^(md|markdown)$/.test(ext || '') ? markdown()
          : ext === 'py' ? python()
            : /^(html|htm)$/.test(ext || '') ? html()
              : /^(css|scss|less)$/.test(ext || '') ? css() : [];
    return [
      ...(vimMode ? [Prec.highest(vim({ status: true }))] : []),
      language,
      ...(wordWrap ? [EditorView.lineWrapping] : []),
      // oxlint-disable-next-line react/refs -- CodeMirror invokes run only for a key event, never during render.
      keymap.of([{ key: 'Mod-s', run: () => { actions.current.onSave(); return true; } }]),
      ...(file.diffInfo?.old_string !== undefined ? [unifiedMergeView({ original: file.diffInfo.old_string, mergeControls: false })] : []),
      EditorView.theme({
        '&': { height: '100%', fontSize: `${fontSize}px` },
        '.cm-scroller': { overflow: 'auto', fontFamily: '"Source Code Pro", "PingFang SC", "Microsoft YaHei", Menlo, Consolas, monospace' },
        '.cm-content': { paddingBottom: '40px' },
      }),
    ];
  }, [file.name, file.diffInfo, wordWrap, fontSize, vimMode]);

  useEffect(() => {
    if (!view.current || !file.line) return;
    const line = view.current.state.doc.line(Math.max(1, Math.min(file.line, view.current.state.doc.lines)));
    view.current.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
  }, [file.line]);

  return (
    <CodeMirror
      value={value}
      onChange={onChange}
      height="100%"
      className="h-full overflow-hidden"
      theme={isDarkMode ? oneDark : 'light'}
      basicSetup={basicSetup}
      extensions={extensions}
      onCreateEditor={(editor) => {
        view.current = editor;
        editorViewActions.set(editor, actions.current);
        if (file.line) {
          const line = editor.state.doc.line(Math.max(1, Math.min(file.line, editor.state.doc.lines)));
          editor.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
        }
      }}
    />
  );
}
