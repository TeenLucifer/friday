import type { JSONContent } from '@tiptap/core';

export type SavedComposerSelection = {
  /** Canonical serialized ProseMirror document JSON when this selection was recorded. */
  docFingerprint: string;
  /** ProseMirror selection anchor offset (supports collapsed caret as well as forward/backward ranges). */
  anchor: number;
  /** ProseMirror selection head offset. */
  head: number;
};

const MAX_TRACKED_CHANNELS = 100;
const selectionByChannel = new Map<string, SavedComposerSelection>();

function normalizeChannelKey(channelId: string): string {
  return channelId.trim();
}

/**
 * Computes a deterministic fingerprint for a canonical ProseMirror/Tiptap document JSON.
 * Used to ensure remembered caret/selection offsets are ONLY restored when returning to
 * the exact same draft document.
 */
export function computeComposerDocFingerprint(doc: JSONContent | null | undefined): string {
  if (!doc) return '';
  try {
    return JSON.stringify(doc);
  } catch {
    return '';
  }
}

export function saveComposerDraftSelection(channelId: string, entry: SavedComposerSelection): void {
  const key = normalizeChannelKey(channelId);
  if (!key || !entry.docFingerprint) return;
  if (!Number.isInteger(entry.anchor) || !Number.isInteger(entry.head) || entry.anchor < 0 || entry.head < 0) {
    return;
  }
  selectionByChannel.delete(key);
  selectionByChannel.set(key, {
    docFingerprint: entry.docFingerprint,
    anchor: entry.anchor,
    head: entry.head,
  });
  while (selectionByChannel.size > MAX_TRACKED_CHANNELS) {
    const oldestKey = selectionByChannel.keys().next().value;
    if (oldestKey === undefined) break;
    selectionByChannel.delete(oldestKey);
  }
}

/**
 * Returns the remembered selection `{ anchor, head }` for `channelId` ONLY when its stored
 * `docFingerprint` matches `expectedDocFingerprint`. If the stored entry is stale (draft changed
 * externally or was cleared), removes it and returns `null`.
 */
export function getComposerDraftSelection(
  channelId: string,
  expectedDocFingerprint: string,
): { anchor: number; head: number } | null {
  const key = normalizeChannelKey(channelId);
  if (!key || !expectedDocFingerprint) return null;
  const entry = selectionByChannel.get(key);
  if (!entry) return null;
  if (entry.docFingerprint !== expectedDocFingerprint) {
    selectionByChannel.delete(key);
    return null;
  }
  return { anchor: entry.anchor, head: entry.head };
}

export function clearComposerDraftSelection(channelId: string): void {
  const key = normalizeChannelKey(channelId);
  if (!key) return;
  selectionByChannel.delete(key);
}

/** Clears all remembered in-memory composer selections (used by test cleanup). */
export function clearAllComposerDraftSelections(): void {
  selectionByChannel.clear();
}
