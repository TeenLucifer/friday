import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// Auto-cleanup only self-registers when vitest globals are enabled, and they are
// not. Without this, a hook rendered in one test stays mounted — with its timers
// and effects live — for the rest of the file.
afterEach(cleanup);

// jsdom ships no `matchMedia`, and components that pick a layout from the
// viewport call it during render. Report the desktop breakpoint, which is the
// layout the sidebar row tests assert on.
if (typeof window.matchMedia !== 'function') {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

// ProseMirror / Tiptap calls DOM geometry APIs (`getClientRects`, `getBoundingClientRect`,
// `elementFromPoint`, `scrollIntoView`) during selection, cursor updates, and Suggestion tracking.
// jsdom does not implement `Range.prototype.getClientRects` or `document.elementFromPoint`.
const ZERO_DOM_RECT = {
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  width: 0,
  height: 0,
  toJSON: () => ({}),
} as DOMRect;

const EMPTY_DOM_RECT_LIST = Object.assign([], {
  item: () => null,
}) as unknown as DOMRectList;

if (typeof Range !== 'undefined') {
  if (typeof Range.prototype.getClientRects !== 'function') {
    Range.prototype.getClientRects = () => EMPTY_DOM_RECT_LIST;
  }
  if (typeof Range.prototype.getBoundingClientRect !== 'function') {
    Range.prototype.getBoundingClientRect = () => ZERO_DOM_RECT;
  }
}

if (typeof Element !== 'undefined') {
  if (typeof Element.prototype.getClientRects !== 'function') {
    Element.prototype.getClientRects = () => EMPTY_DOM_RECT_LIST;
  }
  if (typeof Element.prototype.scrollIntoView !== 'function') {
    Element.prototype.scrollIntoView = () => {};
  }
}

if (typeof document !== 'undefined' && typeof document.elementFromPoint !== 'function') {
  document.elementFromPoint = () => null;
}
