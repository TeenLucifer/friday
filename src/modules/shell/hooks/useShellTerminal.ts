import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, RefObject } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { ImageAddon } from '@xterm/addon-image';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import type { ITerminalOptions } from '@xterm/xterm';

import { useNodes } from '@/modules/nodes';
import { useTheme } from '@/shared/context/ThemeContext';
import { isRemoteNode, normalizePeerId } from '@/shared/nodeRouting';
import type { MobileTerminalSelectionManager, Project } from '@/shared/types';
import { copyTextToClipboard } from '@/shared/utils';
import { TERMINAL_INIT_DELAY_MS } from '@/shared/constants';
import { installMobileTerminalSelection } from '@/modules/shell/utils/mobileTerminalSelection';
import { sendSocketMessage } from '@/modules/shell/utils/socket';
import {
  createTerminalLinkController,
  type TerminalFileLinkTarget,
} from '@/modules/shell/utils/terminalLinks';
import { ensureXtermFocusStyles } from '@/modules/shell/utils/terminalStyles';

const TERMINAL_FIT_DELAY_MS = 40;
const TERMINAL_PTY_RESIZE_DEBOUNCE_MS = 160;
const POST_RESIZE_FOLLOW_MS = 450;
const USER_SCROLL_INTERACTION_WINDOW_MS = 800;

function isWindowsProjectPath(projectPath: string): boolean {
  return /^[a-z]:[\\/]|^\\\\/i.test(projectPath);
}

export function shouldUseWindowsConpty(options: {
  targetPlatform?: string | null;
  projectPath: string;
  isRemote: boolean;
  browserIsWindows?: boolean;
}): boolean {
  const normalizedPlatform = typeof options.targetPlatform === 'string'
    ? options.targetPlatform.trim().toLowerCase()
    : '';
  if (normalizedPlatform) {
    return normalizedPlatform === 'win32' || normalizedPlatform === 'win' || normalizedPlatform === 'windows';
  }
  if (isWindowsProjectPath(options.projectPath)) {
    return true;
  }
  if (options.isRemote) {
    return false;
  }
  return options.browserIsWindows
    ?? (typeof navigator !== 'undefined' && /Win/i.test(navigator.platform));
}

export const TERMINAL_FONT_FAMILY =
  '"SFMono-Regular", "Cascadia Code", Consolas, "MesloLGS Nerd Font Mono", "MesloLGS Nerd Font", "MesloLGS NF", "JetBrainsMono Nerd Font Mono", "JetBrainsMono Nerd Font", "FiraCode Nerd Font Mono", "Hack Nerd Font Mono", "CaskaydiaCove Nerd Font Mono", "Symbols Nerd Font Mono", "Symbols Nerd Font", Menlo, Monaco, "PingFang SC", "Microsoft YaHei", monospace';

const TERMINAL_OPTIONS: ITerminalOptions = {
  cursorBlink: true,
  fontSize: 14,
  fontFamily: TERMINAL_FONT_FAMILY,
  allowProposedApi: true,
  allowTransparency: false,
  convertEol: false,
  scrollback: 10000,
  tabStopWidth: 4,
  macOptionIsMeta: true,
  macOptionClickForcesSelection: true,
};

// The options that follow the app's light/dark theme. They are applied when the
// terminal is created and re-applied to the open terminal on every toggle, so the
// pty behind it keeps running. xterm answers OSC 10/11 colour queries from
// `theme`, which is what TUIs that probe the terminal at startup (Codex, Claude
// Code's "auto" theme) read to choose a light or dark look.
type TerminalColorOptions = Pick<ITerminalOptions, 'theme' | 'minimumContrastRatio'>;

const DARK_TERMINAL_COLORS: TerminalColorOptions = {
  // xterm's default: leave the colours programs ask for untouched.
  minimumContrastRatio: 1,
  // Dracula's ANSI palette matches the surrounding dark workspace.
  theme: {
    background: '#282a36',
    foreground: '#f8f8f2',
    cursor: '#f8f8f2',
    cursorAccent: '#282a36',
    selectionBackground: '#44475a',
    selectionForeground: '#f8f8f2',
    black: '#21222c',
    red: '#ff5555',
    green: '#50fa7b',
    yellow: '#f1fa8c',
    blue: '#bd93f9',
    magenta: '#ff79c6',
    cyan: '#8be9fd',
    white: '#f8f8f2',
    brightBlack: '#6272a4',
    brightRed: '#ff6e6e',
    brightGreen: '#69ff94',
    brightYellow: '#ffffa5',
    brightBlue: '#d6acff',
    brightMagenta: '#ff92df',
    brightCyan: '#a4ffff',
    brightWhite: '#ffffff',
  },
};

const LIGHT_TERMINAL_COLORS: TerminalColorOptions = {
  // Many CLIs hard-code truecolor accents picked for a dark background (bright
  // yellow, white, cyan). WCAG AA contrast (VS Code's terminal default) makes
  // xterm darken just those cells on white instead of leaving them unreadable.
  minimumContrastRatio: 4.5,
  // Based on GitHub's Primer light palette. The bright variants are darker than
  // Primer's, because xterm draws bold text in them: every colour except the two
  // whites keeps at least 4.5:1 against the white background.
  theme: {
    background: '#ffffff',
    foreground: '#1f2328',
    cursor: '#1f2328',
    cursorAccent: '#ffffff',
    selectionBackground: '#add6ff',
    selectionForeground: '#1f2328',
    black: '#24292f',
    red: '#cf222e',
    green: '#116329',
    yellow: '#9a6700',
    blue: '#0969da',
    magenta: '#8250df',
    cyan: '#1b7c83',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#1a7f37',
    brightYellow: '#7d4e00',
    brightBlue: '#0550ae',
    brightMagenta: '#6639ba',
    brightCyan: '#0e6d73',
    brightWhite: '#8c959f',
  },
};

const MAX_OSC52_BASE64_LENGTH = 2 * 1024 * 1024;

/**
 * Parses a write-only OSC 52 payload (`<selection>;<base64>`), returning the decoded UTF-8
 * text for system clipboard targets (`""` or containing `'c'`).
 * Strictly rejects `?` read queries, unsupported selection targets, invalid base64, and
 * oversized payloads so untrusted PTY output can never read or DoS the browser clipboard.
 */
export function parseOsc52WritePayload(data: string): string | null {
  if (typeof data !== 'string') return null;
  const sepIndex = data.indexOf(';');
  if (sepIndex < 0) return null;

  const selection = data.slice(0, sepIndex);
  if (selection !== '' && !selection.includes('c')) {
    return null;
  }

  const rawPayload = data.slice(sepIndex + 1).trim();
  if (!rawPayload || rawPayload === '?' || rawPayload.length > MAX_OSC52_BASE64_LENGTH) {
    return null;
  }

  const normalized = rawPayload.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!normalized || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
    return null;
  }
  const padded = normalized.length % 4 === 0
    ? normalized
    : normalized + '='.repeat(4 - (normalized.length % 4));

  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

type UseShellTerminalOptions = {
  terminalContainerRef: RefObject<HTMLDivElement>;
  terminalRef: MutableRefObject<Terminal | null>;
  fitAddonRef: MutableRefObject<FitAddon | null>;
  wsRef: MutableRefObject<WebSocket | null>;
  selectedProject: Project | null | undefined;
  nodeId?: string;
  minimal: boolean;
  isRestarting: boolean;
  isActive?: boolean;
  onOpenFile?: (target: TerminalFileLinkTarget) => void;
  readFallbackSelection?: () => Promise<string | null>;
  closeSocket: () => void;
  isViewportHeldByOtherRef?: MutableRefObject<boolean>;
  onLocalViewportSizeChange?: (cols: number, rows: number) => void;
};

type TerminalWithInternalViewport = Terminal & {
  _core?: {
    viewport?: {
      _refresh?: (immediate?: boolean) => void;
      syncScrollArea?: (immediate?: boolean) => void;
    };
  };
};

type SyncTerminalLayoutOptions = {
  forceSendResize?: boolean;
  nudgePtyRedraw?: boolean;
  scrollToBottom?: boolean;
  claimViewport?: boolean;
};

type UseShellTerminalResult = {
  isInitialized: boolean;
  isScrolledUp: boolean;
  clearTerminalScreen: () => void;
  disposeTerminal: () => void;
  syncTerminalLayout: (options?: SyncTerminalLayoutOptions) => void;
  scrollToBottom: () => void;
};

export function useShellTerminal({
  terminalContainerRef,
  terminalRef,
  fitAddonRef,
  wsRef,
  selectedProject,
  nodeId,
  minimal,
  isRestarting,
  isActive = true,
  onOpenFile,
  readFallbackSelection,
  closeSocket,
  isViewportHeldByOtherRef,
  onLocalViewportSizeChange,
}: UseShellTerminalOptions): UseShellTerminalResult {
  const { isDarkMode } = useTheme();
  const { getNodePlatform, nodes, selfPeerId } = useNodes();
  const normalizedNodeId = normalizePeerId(nodeId, selfPeerId);
  const onLocalViewportSizeChangeRef = useRef(onLocalViewportSizeChange);
  useEffect(() => {
    onLocalViewportSizeChangeRef.current = onLocalViewportSizeChange;
  }, [onLocalViewportSizeChange]);
  const targetNodePlatform = useMemo(() => {
    const fromGetter = getNodePlatform?.(normalizedNodeId);
    if (fromGetter) return fromGetter;
    return nodes.find((node) => normalizePeerId(node.id, selfPeerId) === normalizedNodeId)?.platform;
  }, [getNodePlatform, nodes, normalizedNodeId, selfPeerId]);
  const targetNodePlatformRef = useRef(targetNodePlatform);
  const [isInitialized, setIsInitialized] = useState(false);
  // Shows a compact scroll-to-bottom helper only when the viewport is scrolled above live output.
  const [isScrolledUp, setIsScrolledUp] = useState(false);
  // Read through a ref when the terminal is created: with the theme in that
  // effect's dependencies, a toggle would dispose the terminal and close the
  // socket instead of repainting the session that is running.
  const isDarkModeRef = useRef(isDarkMode);
  const onOpenFileRef = useRef(onOpenFile);
  const readFallbackSelectionRef = useRef(readFallbackSelection);
  useEffect(() => {
    onOpenFileRef.current = onOpenFile;
    readFallbackSelectionRef.current = readFallbackSelection;
  }, [onOpenFile, readFallbackSelection]);
  const fitTimeoutRef = useRef<number | null>(null);
  const ptyResizeTimeoutRef = useRef<number | null>(null);
  const nudgeTimeoutRef = useRef<number | null>(null);
  const syncLayoutFnRef = useRef<((options?: SyncTerminalLayoutOptions) => void) | null>(null);
  const scrollToBottomFnRef = useRef<(() => void) | null>(null);
  const mobileSelectionRef = useRef<MobileTerminalSelectionManager | null>(null);
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const webglUnavailableRef = useRef(false);
  const selectedProjectKey = selectedProject?.fullPath || selectedProject?.path || '';
  const hasSelectedProject = Boolean(selectedProject);
  useEffect(() => {
    targetNodePlatformRef.current = targetNodePlatform;
    const currentTerminal = terminalRef.current;
    if (!currentTerminal || currentTerminal.options.windowsPty) {
      return;
    }
    const shouldEnableConpty = shouldUseWindowsConpty({
      targetPlatform: targetNodePlatform,
      projectPath: selectedProjectKey,
      isRemote: isRemoteNode(normalizedNodeId, selfPeerId),
    });
    if (shouldEnableConpty) {
      currentTerminal.options.windowsPty = { backend: 'conpty' as const, buildNumber: 22621 };
    }
  }, [normalizedNodeId, selectedProjectKey, selfPeerId, targetNodePlatform, terminalRef]);

  const syncTerminalLayout = useCallback((options?: SyncTerminalLayoutOptions) => {
    syncLayoutFnRef.current?.(options);
  }, []);

  const scrollToBottom = useCallback(() => {
    scrollToBottomFnRef.current?.();
  }, []);

  useEffect(() => {
    ensureXtermFocusStyles();
  }, []);

  const clearTerminalScreen = useCallback(() => {
    if (!terminalRef.current) {
      return;
    }

    terminalRef.current.reset();
  }, [terminalRef]);

  const disposeTerminal = useCallback(() => {
    if (webglAddonRef.current) {
      webglAddonRef.current.dispose?.();
      webglAddonRef.current = null;
    }

    if (mobileSelectionRef.current) {
      mobileSelectionRef.current.dispose();
      mobileSelectionRef.current = null;
    }

    if (terminalRef.current) {
      terminalRef.current.dispose();
      terminalRef.current = null;
    }

    fitAddonRef.current = null;
    setIsInitialized(false);
  }, [fitAddonRef, terminalRef]);

  useEffect(() => {
    const terminalContainer = terminalContainerRef.current;
    if (!terminalContainer || !hasSelectedProject || isRestarting || terminalRef.current) {
      return;
    }

    const useWindowsConpty = shouldUseWindowsConpty({
      targetPlatform: targetNodePlatformRef.current,
      projectPath: selectedProjectKey,
      isRemote: isRemoteNode(normalizedNodeId, selfPeerId),
    });
    const linkController = createTerminalLinkController({
      onOpenFile: (target) => {
        onOpenFileRef.current?.(target);
      },
    });
    const nextTerminal = new Terminal({
      ...TERMINAL_OPTIONS,
      // Match our bundled conpty.dll (Windows Terminal 1.25+, build >= 21376) so xterm uses modern ConPTY mode.
      ...(useWindowsConpty ? { windowsPty: { backend: 'conpty' as const, buildNumber: 22621 } } : {}),
      ...(isDarkModeRef.current ? DARK_TERMINAL_COLORS : LIGHT_TERMINAL_COLORS),
      linkHandler: linkController.linkHandler,
    });
    terminalRef.current = nextTerminal;

    // Fallback guard: swallow DECRQM Mode 2026 queries (`\x1b[?2026$p`) before xterm 5.x's built-in
    // handler can reply `\x1b[?2026;0$y` (not recognized) and override the server's positive handshake.
    const dec2026QueryHandler = nextTerminal.parser?.registerCsiHandler?.(
      { prefix: '?', intermediates: '$', final: 'p' },
      (params) => params.length === 1 && params[0] === 2026,
    );

    // Write-only OSC 52 clipboard support (e.g. Neovim yanking or `claude auth login` copy prompt).
    // Strictly ignores `?` read queries so untrusted PTY output can never read the user's clipboard.
    const osc52WriteOnlyHandler = nextTerminal.parser?.registerOscHandler?.(52, (data) => {
      const text = parseOsc52WritePayload(data);
      if (text) {
        void copyTextToClipboard(text);
      }
      return true;
    });

    const nextFitAddon = new FitAddon();
    fitAddonRef.current = nextFitAddon;
    nextTerminal.loadAddon(nextFitAddon);

    if (!minimal) {
      nextTerminal.loadAddon(new ImageAddon({ storageLimit: 32 }));
    }

    nextTerminal.open(terminalContainer);
    // Attach after terminal.open() so our `.xterm-screen` mouse handlers run right after xterm's Linkifier
    // and can intercept Cmd/Ctrl+Click before `.xterm` mouse reporting forwards clicks into a TUI PTY.
    const disposeLinks = linkController.attach(nextTerminal, {
      enableTextLinkProvider: !minimal,
    });
    mobileSelectionRef.current = installMobileTerminalSelection(
      nextTerminal,
      terminalContainer,
      {
        onFontSizeChange: (fontSize) => {
          nextTerminal.options.fontSize = fontSize;

          const currentFitAddon = fitAddonRef.current;
          if (currentFitAddon) {
            currentFitAddon.fit();
            sendSocketMessage(wsRef.current, {
              type: 'resize',
              cols: nextTerminal.cols,
              rows: nextTerminal.rows,
            });
          } else {
            nextTerminal.refresh(0, nextTerminal.rows - 1);
          }
        },
      },
    );

    const copyTerminalSelection = async () => {
      const selection = nextTerminal.getSelection();
      if (!selection) {
        return false;
      }

      return copyTextToClipboard(selection);
    };

    const handleTerminalCopy = (event: ClipboardEvent) => {
      if (!nextTerminal.hasSelection()) {
        return;
      }

      const selection = nextTerminal.getSelection();
      if (!selection) {
        return;
      }

      event.preventDefault();

      if (event.clipboardData) {
        event.clipboardData.setData('text/plain', selection);
        return;
      }

      void copyTextToClipboard(selection);
    };

    terminalContainer.addEventListener('copy', handleTerminalCopy);

    const isMac = /Mac/.test(navigator.platform);
    const isPunctuation = (text: string) => /^[\p{P}\p{S}]+$/u.test(text);
    // A composition commit is already forwarded by xterm. Keep its final event
    // cycle out of the direct-punctuation path so a candidate is never sent twice.
    let composing = false;
    let compositionEndTimer: ReturnType<typeof setTimeout> | undefined;
    const handleCompositionStart = () => {
      clearTimeout(compositionEndTimer);
      composing = true;
    };
    const handleCompositionEnd = () => {
      compositionEndTimer = setTimeout(() => { composing = false; }, 0);
    };
    const handlePunctuationInput = (event: InputEvent) => {
      if (event.target !== nextTerminal.textarea || event.inputType !== 'insertText'
        || !event.cancelable || event.isComposing || composing || nextTerminal.options.disableStdin
        || !event.data || !isPunctuation(event.data)) return;
      // Read the IME's committed text, rather than encoding the physical comma
      // key before macOS has had a chance to produce a Chinese comma.
      event.preventDefault();
      event.stopImmediatePropagation();
      nextTerminal.input(event.data, true);
    };
    if (isMac) {
      terminalContainer.addEventListener('compositionstart', handleCompositionStart, true);
      terminalContainer.addEventListener('compositionend', handleCompositionEnd, true);
      terminalContainer.addEventListener('beforeinput', handlePunctuationInput, true);
    }

    nextTerminal.attachCustomKeyEventHandler((event) => {
      if (isMac && (event.type === 'keydown' || event.type === 'keypress')
        && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && !composing
        && !nextTerminal.options.disableStdin && event.key?.length === 1 && isPunctuation(event.key)) {
        // Leave the browser's default text insertion enabled. The beforeinput
        // handler above forwards the actual punctuation for either input mode.
        return false;
      }
      const key = event.key?.toLowerCase();
      const hasPrimaryMod = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const isMacFallbackCopy =
        isMac && event.metaKey && !event.ctrlKey && !event.shiftKey && Boolean(readFallbackSelectionRef.current);

      if (
        event.type === 'keydown' &&
        !event.altKey &&
        key === 'c' &&
        ((hasPrimaryMod && nextTerminal.hasSelection()) || isMacFallbackCopy || (!isMac && event.ctrlKey && event.shiftKey))
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (nextTerminal.hasSelection()) {
          void copyTerminalSelection();
          nextTerminal.clearSelection();
        } else if (readFallbackSelectionRef.current) {
          void readFallbackSelectionRef.current()
            .then((text) => {
              if (text) {
                void copyTextToClipboard(text);
              }
            })
            .catch(() => undefined);
        }
        return false;
      }

      if (
        event.type === 'keydown' &&
        !event.altKey &&
        key === 'v' &&
        (isMac ? event.metaKey && !event.ctrlKey : (event.ctrlKey || event.metaKey))
      ) {
        // Let the browser dispatch a native paste event, including clipboard
        // images on HTTP pages. Do not also send Ctrl+V into the remote CLI.
        return false;
      }

      return true;
    });

    let lastSentCols = 0;
    let lastSentRows = 0;
    let lastSentSocket: WebSocket | null = null;
    let lastObservedBaseY = 0;
    let lastScrolledUp = false;
    let wasVisible = terminalContainer.clientWidth > 0 && terminalContainer.clientHeight > 0;
    let suppressScrollTracking = false;
    let lastUserScrollInteractionAt = 0;
    let lastWheelEventAt = 0;
    let postResizeFollowUntil = 0;
    let restoreScrollRafId: number | null = null;
    const scrollAnchor = { pinnedToBottom: true, linesFromBottom: 0 };

    const isContainerVisible = () =>
      terminalContainer.clientWidth > 0 && terminalContainer.clientHeight > 0;

    const setScrolledUpState = (next: boolean) => {
      if (next !== lastScrolledUp) {
        lastScrolledUp = next;
        setIsScrolledUp(next);
      }
    };

    const updateScrolledUpIndicator = (terminal: Terminal) => {
      const buffer = terminal.buffer?.active;
      if (!buffer) return;
      const linesFromBottom = Math.max(0, buffer.baseY - buffer.viewportY);
      setScrolledUpState(linesFromBottom > 3);
    };

    // Reconciles .xterm-viewport.scrollTop and .xterm-scroll-area height with xterm's buffer.viewportY.
    // Dockview detaches/reattaches inactive tab DOM nodes, causing browsers to silently reset
    // .xterm-viewport.scrollTop to 0 while xterm's buffer.ydisp and Viewport._lastScrollTop stay
    // at the bottom. Calling _refresh(true) also recalculates scroll-area height against the real offsetHeight.
    const syncViewportScrollTop = (
      terminal: Terminal,
      options?: { onlyIfResetToZero?: boolean },
    ) => {
      if (!isContainerVisible()) return;
      if (!options?.onlyIfResetToZero) {
        const internalViewport = (terminal as TerminalWithInternalViewport)._core?.viewport;
        if (typeof internalViewport?._refresh === 'function') {
          internalViewport._refresh(true);
        } else {
          internalViewport?.syncScrollArea?.(true);
        }
      }
      const viewport = terminal.element?.querySelector<HTMLElement>('.xterm-viewport');
      const buffer = terminal.buffer?.active;
      if (!viewport || !buffer) return;
      const maxScrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
      if (buffer.baseY <= 0 || maxScrollTop <= 0) return;

      const expectedScrollTop = buffer.viewportY >= buffer.baseY
        ? maxScrollTop
        : Math.round((buffer.viewportY / buffer.baseY) * maxScrollTop);
      const rowHeight = maxScrollTop / buffer.baseY;

      if (options?.onlyIfResetToZero) {
        if (
          viewport.scrollTop !== 0 ||
          buffer.viewportY <= 0 ||
          expectedScrollTop < Math.max(rowHeight, 12) ||
          Date.now() - lastWheelEventAt <= 120
        ) {
          return;
        }
        viewport.scrollTop = expectedScrollTop;
        return;
      }

      if (Math.abs(viewport.scrollTop - expectedScrollTop) > 1) {
        viewport.scrollTop = expectedScrollTop;
      }
    };

    const getTerminalRowHeight = (terminal: Terminal): number => {
      const screenEl = terminal.element?.querySelector<HTMLElement>('.xterm-screen');
      const screenHeight = screenEl?.getBoundingClientRect?.().height ?? 0;
      if (screenHeight > 0 && terminal.rows > 0) {
        return screenHeight / terminal.rows;
      }
      const viewport = terminal.element?.querySelector<HTMLElement>('.xterm-viewport');
      const buffer = terminal.buffer?.active;
      if (viewport && buffer && buffer.baseY > 0) {
        const maxScrollTop = viewport.scrollHeight - viewport.clientHeight;
        if (maxScrollTop > 0) return maxScrollTop / buffer.baseY;
      }
      return 18;
    };

    const markUserScrollInteraction = () => {
      suppressScrollTracking = false;
      lastUserScrollInteractionAt = Date.now();
      postResizeFollowUntil = 0;
    };

    // Take ownership of normal-buffer wheel scrolling with a fractional-line accumulator so
    // macOS trackpad micro-deltas never fight xterm 5.5's Viewport._innerRefresh snap-back
    // and downward scrolling always reaches buffer.baseY regardless of DOM scrollHeight drift.
    let wheelLineRemainder = 0;
    let lastWheelDirection = 0;
    let lastCustomWheelAt = 0;
    nextTerminal.attachCustomWheelEventHandler?.((event: WheelEvent) => {
      const buffer = nextTerminal.buffer?.active;
      if (event.ctrlKey || event.shiftKey || event.deltaY === 0 || !buffer || buffer.type === 'alternate') {
        return true;
      }
      if (buffer.baseY <= 0) {
        return true;
      }

      event.preventDefault();
      event.stopPropagation();

      const now = Date.now();
      const direction = Math.sign(event.deltaY);
      if (direction !== lastWheelDirection || now - lastCustomWheelAt > 200) {
        wheelLineRemainder = 0;
      }
      lastWheelDirection = direction;
      lastCustomWheelAt = now;
      lastWheelEventAt = now;
      markUserScrollInteraction();

      const rowHeight = Math.max(8, getTerminalRowHeight(nextTerminal));
      const deltaLines = event.deltaMode === WheelEvent.DOM_DELTA_LINE
        ? event.deltaY
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? event.deltaY * Math.max(1, nextTerminal.rows - 1)
          : event.deltaY / rowHeight;

      wheelLineRemainder += deltaLines;
      const wholeLines = Math.trunc(wheelLineRemainder);
      if (wholeLines !== 0) {
        wheelLineRemainder -= wholeLines;
        nextTerminal.scrollLines?.(wholeLines);
      }
      return false;
    });

    const handleWheel = () => {
      syncViewportScrollTop(nextTerminal, { onlyIfResetToZero: true });
      lastWheelEventAt = Date.now();
      markUserScrollInteraction();
    };
    const handleTouchStart = () => {
      syncViewportScrollTop(nextTerminal, { onlyIfResetToZero: true });
      markUserScrollInteraction();
    };
    const handleTouchMove = () => {
      markUserScrollInteraction();
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.classList?.contains('xterm-viewport')) {
        syncViewportScrollTop(nextTerminal, { onlyIfResetToZero: true });
        markUserScrollInteraction();
      }
    };
    const handlePointerMove = (event: PointerEvent) => {
      if (event.buttons !== 0 && (event.target as HTMLElement | null)?.classList?.contains('xterm-viewport')) {
        markUserScrollInteraction();
      }
    };
    const handleScrollKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'PageUp' || event.key === 'PageDown' || event.key === 'Home' || event.key === 'End') {
        markUserScrollInteraction();
      }
    };

    terminalContainer.addEventListener('wheel', handleWheel, { capture: true, passive: true });
    terminalContainer.addEventListener('touchstart', handleTouchStart, { capture: true, passive: true });
    terminalContainer.addEventListener('touchmove', handleTouchMove, { passive: true });
    terminalContainer.addEventListener('pointerdown', handlePointerDown, { capture: true, passive: true });
    terminalContainer.addEventListener('pointermove', handlePointerMove, { passive: true });
    terminalContainer.addEventListener('keydown', handleScrollKeyDown, true);

    const restoreScrollPosition = (terminal: Terminal) => {
      const buffer = terminal.buffer?.active;
      if (!buffer) return;
      if (buffer.type === 'alternate') {
        scrollAnchor.pinnedToBottom = true;
        scrollAnchor.linesFromBottom = 0;
        setScrolledUpState(false);
        return;
      }
      suppressScrollTracking = true;
      try {
        if (scrollAnchor.pinnedToBottom) {
          terminal.scrollToBottom?.();
        } else {
          terminal.scrollToLine?.(Math.max(0, buffer.baseY - scrollAnchor.linesFromBottom));
        }
        syncViewportScrollTop(terminal);
        updateScrolledUpIndicator(terminal);
      } finally {
        if (restoreScrollRafId !== null) {
          window.cancelAnimationFrame(restoreScrollRafId);
        }
        restoreScrollRafId = window.requestAnimationFrame(() => {
          restoreScrollRafId = null;
          if (Date.now() - lastWheelEventAt > 120) {
            syncViewportScrollTop(terminal);
          }
          suppressScrollTracking = false;
        });
      }
    };

    scrollToBottomFnRef.current = () => {
      const currentTerminal = terminalRef.current;
      if (!currentTerminal) return;
      scrollAnchor.pinnedToBottom = true;
      scrollAnchor.linesFromBottom = 0;
      restoreScrollPosition(currentTerminal);
    };

    const syncScrollAnchorFromTerminal = (terminal: Terminal) => {
      if (suppressScrollTracking || !isContainerVisible()) return;
      const buffer = terminal.buffer?.active;
      if (!buffer) return;
      if (buffer.type === 'alternate') {
        lastObservedBaseY = 0;
        setScrolledUpState(false);
        return;
      }
      const linesFromBottom = Math.max(0, buffer.baseY - buffer.viewportY);
      // Detect full-screen clear/redraw (e.g. CSI 3J) dropping baseY back to 0 so viewport never locks at top row 0.
      if (lastObservedBaseY > 5 && buffer.baseY === 0) {
        lastObservedBaseY = 0;
        scrollAnchor.pinnedToBottom = true;
        scrollAnchor.linesFromBottom = 0;
        setScrolledUpState(false);
        return;
      }
      lastObservedBaseY = buffer.baseY;
      if (linesFromBottom <= 1) {
        scrollAnchor.pinnedToBottom = true;
        scrollAnchor.linesFromBottom = 0;
        setScrolledUpState(false);
        return;
      }
      // Browser reparenting or display:none resets .xterm-viewport.scrollTop to 0 without user input,
      // which tricks xterm's Viewport._handleScroll into setting ydisp=0 and isUserScrolling=true.
      // Snap back to bottom immediately when the user was pinned to bottom and did not initiate a scroll.
      const isUserInitiated = Date.now() - lastUserScrollInteractionAt <= USER_SCROLL_INTERACTION_WINDOW_MS;
      if (scrollAnchor.pinnedToBottom && !isUserInitiated) {
        restoreScrollPosition(terminal);
        return;
      }
      scrollAnchor.pinnedToBottom = false;
      scrollAnchor.linesFromBottom = linesFromBottom;
      setScrolledUpState(linesFromBottom > 3);
    };

    // xterm's Viewport._handleScroll passes suppressScrollEvent=true on mouse wheel and scrollbar
    // scrolls, so terminal.onScroll alone misses user wheel scrolling. Observing the viewport's DOM
    // scroll event (registered after terminal.open so xterm updates buffer.viewportY first) keeps
    // scrollAnchor and the "回到底部" indicator accurate on every wheel tick.
    const viewportElement = nextTerminal.element?.querySelector<HTMLElement>('.xterm-viewport') ?? null;
    const handleViewportScroll = () => {
      syncScrollAnchorFromTerminal(nextTerminal);
    };
    viewportElement?.addEventListener('scroll', handleViewportScroll, { passive: true });

    const scrollSubscription = nextTerminal.onScroll?.(() => {
      syncScrollAnchorFromTerminal(nextTerminal);
    });

    const writeParsedSubscription = nextTerminal.onWriteParsed?.(() => {
      const buffer = nextTerminal.buffer?.active;
      if (!buffer || !isContainerVisible()) return;
      if (buffer.type === 'alternate') {
        lastObservedBaseY = 0;
        setScrolledUpState(false);
        return;
      }
      // If a full TUI redraw cleared scrollback and rebuilt lines, snap to bottom instead of trapping at row 0,
      // while avoiding redundant DOM viewport refreshes when baseY is already 0 (already at bottom).
      if (lastObservedBaseY > 5 && buffer.baseY < lastObservedBaseY / 2 && buffer.viewportY === 0) {
        scrollAnchor.pinnedToBottom = true;
        scrollAnchor.linesFromBottom = 0;
        if (buffer.baseY > 0) {
          restoreScrollPosition(nextTerminal);
        } else {
          setScrolledUpState(false);
        }
      }
      lastObservedBaseY = buffer.baseY;
      if (scrollAnchor.pinnedToBottom && Date.now() <= postResizeFollowUntil && buffer.baseY - buffer.viewportY > 1) {
        restoreScrollPosition(nextTerminal);
      } else {
        updateScrolledUpIndicator(nextTerminal);
      }
    });

    const fitStrictlyInsideContainer = (terminal: Terminal, fitAddon: FitAddon) => {
      fitAddon.fit();
      // Guard against fractional cell-height rounding making .xterm taller than its clipped container.
      const xtermEl = terminal.element;
      const maxHeight = terminalContainer.clientHeight;
      if (xtermEl && maxHeight > 0 && typeof terminal.resize === 'function') {
        const renderedHeight = xtermEl.getBoundingClientRect?.().height ?? 0;
        if (renderedHeight > maxHeight + 1 && terminal.rows > 4) {
          const avgRowHeight = renderedHeight / terminal.rows;
          const safeRows = Math.max(4, Math.floor(maxHeight / Math.max(1, avgRowHeight)));
          if (safeRows < terminal.rows) {
            terminal.resize(terminal.cols, safeRows);
          }
        }
      }
    };

    const sendPtyResize = (options?: { force?: boolean; nudge?: boolean; claimViewport?: boolean }) => {
      const currentTerminal = terminalRef.current;
      const socket = wsRef.current;
      // Never cache dimensions unless the WebSocket is actually OPEN and receives the resize frame.
      if (!currentTerminal || !isContainerVisible() || !socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      // Do not passively steal PTY dimensions when another window holds the shared viewport.
      if (isViewportHeldByOtherRef?.current && !options?.claimViewport) {
        return;
      }
      if (socket !== lastSentSocket) {
        lastSentSocket = socket;
        lastSentCols = 0;
        lastSentRows = 0;
      }
      const sameSize = currentTerminal.cols === lastSentCols && currentTerminal.rows === lastSentRows;
      if (sameSize && !options?.force && !options?.nudge && !options?.claimViewport) {
        return;
      }
      lastSentCols = currentTerminal.cols;
      lastSentRows = currentTerminal.rows;
      if (scrollAnchor.pinnedToBottom) {
        postResizeFollowUntil = Date.now() + POST_RESIZE_FOLLOW_MS;
      }
      if (options?.nudge && currentTerminal.cols > 12) {
        const nudgedCols = currentTerminal.cols - 1;
        sendSocketMessage(socket, {
          type: 'resize',
          cols: nudgedCols,
          rows: currentTerminal.rows,
          ...(options.claimViewport ? { claimViewport: true } : {}),
        });
        if (nudgeTimeoutRef.current !== null) {
          window.clearTimeout(nudgeTimeoutRef.current);
        }
        nudgeTimeoutRef.current = window.setTimeout(() => {
          nudgeTimeoutRef.current = null;
          if (wsRef.current !== socket || terminalRef.current !== currentTerminal) return;
          if (options.claimViewport) {
            sendSocketMessage(socket, {
              type: 'claim_viewport',
              cols: currentTerminal.cols,
              rows: currentTerminal.rows,
            });
          } else {
            sendSocketMessage(socket, {
              type: 'resize',
              cols: currentTerminal.cols,
              rows: currentTerminal.rows,
            });
          }
        }, 60);
        return;
      }
      if (options?.claimViewport) {
        sendSocketMessage(socket, {
          type: 'claim_viewport',
          cols: currentTerminal.cols,
          rows: currentTerminal.rows,
        });
        return;
      }
      sendSocketMessage(socket, {
        type: 'resize',
        cols: currentTerminal.cols,
        rows: currentTerminal.rows,
      });
    };

    const syncTerminalSize = (options?: SyncTerminalLayoutOptions & { immediatePtyResize?: boolean }) => {
      const currentFitAddon = fitAddonRef.current;
      const currentTerminal = terminalRef.current;
      if (!currentFitAddon || !currentTerminal) {
        return;
      }

      // Hidden/collapsed containers report 0px; wait until visible before fitting.
      if (!isContainerVisible()) {
        wasVisible = false;
        return;
      }

      const revealedFromHidden = !wasVisible;
      wasVisible = true;

      if (options?.scrollToBottom) {
        scrollAnchor.pinnedToBottom = true;
        scrollAnchor.linesFromBottom = 0;
      } else if (!revealedFromHidden && !suppressScrollTracking) {
        const buffer = currentTerminal.buffer?.active;
        if (buffer) {
          const linesFromBottom = Math.max(0, buffer.baseY - buffer.viewportY);
          const isUserInitiated = Date.now() - lastUserScrollInteractionAt <= USER_SCROLL_INTERACTION_WINDOW_MS;
          if (linesFromBottom <= 1) {
            scrollAnchor.pinnedToBottom = true;
            scrollAnchor.linesFromBottom = 0;
          } else if (!scrollAnchor.pinnedToBottom || isUserInitiated) {
            scrollAnchor.pinnedToBottom = false;
            scrollAnchor.linesFromBottom = linesFromBottom;
          }
        }
      }

      const prevCols = currentTerminal.cols;
      const prevRows = currentTerminal.rows;
      suppressScrollTracking = true;
      try {
        fitStrictlyInsideContainer(currentTerminal, currentFitAddon);
      } finally {
        suppressScrollTracking = false;
      }

      onLocalViewportSizeChangeRef.current?.(currentTerminal.cols, currentTerminal.rows);

      const resized = currentTerminal.cols !== prevCols || currentTerminal.rows !== prevRows;
      if ((resized || options?.forceSendResize || options?.nudgePtyRedraw || options?.claimViewport) && scrollAnchor.pinnedToBottom) {
        postResizeFollowUntil = Date.now() + POST_RESIZE_FOLLOW_MS;
      }
      restoreScrollPosition(currentTerminal);

      if (options?.immediatePtyResize || options?.forceSendResize || options?.nudgePtyRedraw || options?.claimViewport) {
        if (ptyResizeTimeoutRef.current !== null) {
          window.clearTimeout(ptyResizeTimeoutRef.current);
          ptyResizeTimeoutRef.current = null;
        }
        sendPtyResize({
          force: options?.forceSendResize,
          nudge: options?.nudgePtyRedraw,
          claimViewport: options?.claimViewport,
        });
        return;
      }

      if (ptyResizeTimeoutRef.current !== null) {
        window.clearTimeout(ptyResizeTimeoutRef.current);
      }
      ptyResizeTimeoutRef.current = window.setTimeout(() => {
        ptyResizeTimeoutRef.current = null;
        sendPtyResize();
      }, TERMINAL_PTY_RESIZE_DEBOUNCE_MS);
    };

    syncLayoutFnRef.current = (options?: SyncTerminalLayoutOptions) =>
      syncTerminalSize({ ...options, immediatePtyResize: true });

    const initFitTimeout = window.setTimeout(() => syncTerminalSize({ immediatePtyResize: true }), TERMINAL_INIT_DELAY_MS);
    const handleWindowResize = () => {
      if (!isContainerVisible()) return;
      if (fitTimeoutRef.current !== null) {
        window.clearTimeout(fitTimeoutRef.current);
      }
      fitTimeoutRef.current = window.setTimeout(() => {
        fitTimeoutRef.current = null;
        syncTerminalSize();
      }, TERMINAL_FIT_DELAY_MS);
    };
    window.addEventListener('resize', handleWindowResize);
    let fontsDisposed = false;
    void document.fonts?.ready?.then(() => {
      if (!fontsDisposed) {
        nextTerminal.clearTextureAtlas?.();
        syncTerminalSize({ immediatePtyResize: true });
      }
    });

    setIsInitialized(true);

    const dataSubscription = nextTerminal.onData((data) => {
      sendSocketMessage(wsRef.current, {
        type: 'input',
        data,
      });
    });

    const resizeObserver = new ResizeObserver(() => {
      if (!isContainerVisible()) {
        wasVisible = false;
        return;
      }
      // A split handle moves faster than the trailing debounce. Sample its latest
      // geometry on a bounded timer and send each changed size to the same PTY.
      const continuous = Boolean(terminalContainer.closest('[data-shell-resize="continuous"]'));
      if (fitTimeoutRef.current !== null) {
        if (continuous) return;
        window.clearTimeout(fitTimeoutRef.current);
      }

      fitTimeoutRef.current = window.setTimeout(() => {
        fitTimeoutRef.current = null;
        syncTerminalSize({ immediatePtyResize: continuous });
      }, TERMINAL_FIT_DELAY_MS);
    });

    resizeObserver.observe(terminalContainer);

    return () => {
      fontsDisposed = true;
      syncLayoutFnRef.current = null;
      scrollToBottomFnRef.current = null;
      window.clearTimeout(initFitTimeout);
      window.removeEventListener('resize', handleWindowResize);
      terminalContainer.removeEventListener('copy', handleTerminalCopy);
      terminalContainer.removeEventListener('wheel', handleWheel, true);
      terminalContainer.removeEventListener('touchstart', handleTouchStart, true);
      terminalContainer.removeEventListener('touchmove', handleTouchMove);
      terminalContainer.removeEventListener('pointerdown', handlePointerDown, true);
      terminalContainer.removeEventListener('pointermove', handlePointerMove);
      terminalContainer.removeEventListener('keydown', handleScrollKeyDown, true);
      viewportElement?.removeEventListener('scroll', handleViewportScroll);
      terminalContainer.removeEventListener('compositionstart', handleCompositionStart, true);
      terminalContainer.removeEventListener('compositionend', handleCompositionEnd, true);
      terminalContainer.removeEventListener('beforeinput', handlePunctuationInput, true);
      clearTimeout(compositionEndTimer);
      resizeObserver.disconnect();
      if (fitTimeoutRef.current !== null) {
        window.clearTimeout(fitTimeoutRef.current);
        fitTimeoutRef.current = null;
      }
      if (ptyResizeTimeoutRef.current !== null) {
        window.clearTimeout(ptyResizeTimeoutRef.current);
        ptyResizeTimeoutRef.current = null;
      }
      if (nudgeTimeoutRef.current !== null) {
        window.clearTimeout(nudgeTimeoutRef.current);
        nudgeTimeoutRef.current = null;
      }
      if (restoreScrollRafId !== null) {
        window.cancelAnimationFrame(restoreScrollRafId);
        restoreScrollRafId = null;
      }
      disposeLinks();
      dec2026QueryHandler?.dispose?.();
      osc52WriteOnlyHandler?.dispose?.();
      scrollSubscription?.dispose?.();
      writeParsedSubscription?.dispose?.();
      dataSubscription.dispose();
      closeSocket();
      disposeTerminal();
    };
  }, [
    closeSocket,
    disposeTerminal,
    fitAddonRef,
    isRestarting,
    isViewportHeldByOtherRef,
    hasSelectedProject,
    minimal,
    normalizedNodeId,
    selectedProjectKey,
    terminalContainerRef,
    terminalRef,
    wsRef,
  ]);

  useEffect(() => {
    isDarkModeRef.current = isDarkMode;

    const currentTerminal = terminalRef.current;
    if (!currentTerminal) {
      return;
    }

    const colors = isDarkMode ? DARK_TERMINAL_COLORS : LIGHT_TERMINAL_COLORS;
    currentTerminal.options.theme = colors.theme;
    currentTerminal.options.minimumContrastRatio = colors.minimumContrastRatio;
  }, [isDarkMode, terminalRef]);

  // Attach WebGL only while this terminal tab is visible so background Dockview tabs release
  // WebGL2 contexts instead of hitting Chrome's per-page context cap and degrading to DOM rendering.
  useEffect(() => {
    const currentTerminal = terminalRef.current;
    if (!isInitialized || !currentTerminal) {
      if (webglAddonRef.current) {
        webglAddonRef.current.dispose?.();
        webglAddonRef.current = null;
      }
      return;
    }

    if (!isActive) {
      if (webglAddonRef.current) {
        webglAddonRef.current.dispose?.();
        webglAddonRef.current = null;
      }
      return;
    }

    if (webglAddonRef.current || webglUnavailableRef.current) {
      return;
    }

    try {
      const addon = new WebglAddon();
      addon.onContextLoss?.(() => {
        if (webglAddonRef.current === addon) {
          webglAddonRef.current = null;
        }
        addon.dispose?.();
      });
      currentTerminal.loadAddon(addon);
      webglAddonRef.current = addon;
      currentTerminal.refresh?.(0, Math.max(0, currentTerminal.rows - 1));
    } catch {
      webglUnavailableRef.current = true;
      console.warn('[Shell] WebGL renderer unavailable, using DOM fallback');
    }
  }, [isActive, isInitialized, terminalRef]);

  return {
    isInitialized,
    isScrolledUp,
    clearTerminalScreen,
    disposeTerminal,
    syncTerminalLayout,
    scrollToBottom,
  };
}
