import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

import type { Project, ProjectSession } from '@/shared/types';

//----------------- SESSION ACTIVITY ------------

/** Latest activity time for project and recent-session ordering; unknown dates sort last. */
export function getSessionActivityTime(session: ProjectSession): number {
  return new Date(session.lastActivity || session.createdAt || session.created_at || 0).getTime() || 0;
}

//----------------- DEPLOYMENT MODE ------------

/**
 * Indicates whether the app runs in Platform mode (hosted) or OSS mode (self-hosted).
 * Read it to hide or gate features that only exist in one of the two deployments.
 */
export const IS_PLATFORM = import.meta.env?.VITE_IS_PLATFORM === 'true';

// ---------------------------

//----------------- TAILWIND CLASS COMPOSITION ------------

/**
 * Merges conditional class names and resolves conflicting Tailwind utilities so the
 * last-specified utility wins. Use it for every className built from props or state.
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// ---------------------------

//----------------- CLIPBOARD ------------

/**
 * Copies text with `document.execCommand`, the only path that works in browsers or
 * contexts where the async Clipboard API is unavailable. Private to `copyTextToClipboard`.
 */
function fallbackCopyToClipboard(text: string): boolean {
  if (!text || typeof document === 'undefined' || !document.body) {
    return false;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';

  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
  } catch {
    copied = false;
  } finally {
    document.body.removeChild(textarea);
  }

  return copied;
}

/**
 * Copies text to the clipboard, falling back to a hidden textarea when the Clipboard API
 * is blocked. Resolves to whether the copy succeeded so callers can show copied feedback.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }

  let copied = false;

  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyToClipboard(text);
  }

  return copied;
}

/**
 * Saves a blob through the browser's download flow under `fileName`. The name
 * goes to the anchor's `download` attribute as-is, so non-ASCII names survive.
 */
export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');

  anchor.href = url;
  anchor.download = fileName;

  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);

  // Revoking in the same task can cancel the download in Firefox and Safari,
  // which read the object URL after click() returns.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// ---------------------------

//----------------- DOCUMENT TITLE ------------

/** Browser tab title shown when no project or session is selected. Private to the title helpers. */
const DEFAULT_PAGE_TITLE = 'FRIDAY';

/**
 * Resolves the human-readable label for a session: the persisted `summary` (the custom
 * name the sessions API returns for every provider, Cursor included), else the `name` a
 * Cursor session object may carry locally, else the provider's placeholder. Reads the
 * same fields in the same order as the sidebar row, so the header, document title and
 * sidebar never disagree about a session's name.
 */
/** Resolves a session's LLM provider from `__provider` or `provider`, falling back to an explicit override. */
export const resolveSessionProvider = (
  session?: Pick<ProjectSession, 'provider' | '__provider'> | null,
  fallback?: ProjectSession['provider'],
): ProjectSession['provider'] => session?.__provider || session?.provider || fallback;

export const getSessionTitle = (session: ProjectSession): string => {
  const title = (session.summary as string) || (session.name as string);
  if (resolveSessionProvider(session) === 'cursor') {
    return title || 'Untitled Session';
  }

  return title || 'New Session';
};

/**
 * Builds the browser tab title for the current selection: the session title when one is
 * open, otherwise the project name, otherwise the app name.
 */
export const getPageTitle = (
  selectedProject: Project | null,
  selectedSession: ProjectSession | null,
): string => {
  if (selectedSession) {
    return getSessionTitle(selectedSession);
  }

  const displayName = selectedProject?.displayName?.trim();
  return displayName ? `${displayName} - ${DEFAULT_PAGE_TITLE}` : DEFAULT_PAGE_TITLE;
};

// ---------------------------

//----------------- WORKSPACE & PERSISTED UI PREFERENCES ------------

/** Infers a matching repository name from the trailing directory segment of a working directory path. */
export function inferRepoNameFromCwd(
  cwd: string | undefined,
  availableRepos: ReadonlySet<string> | readonly { name: string }[],
): string | undefined {
  if (!cwd) return undefined;
  const normalized = cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return undefined;
  const leaf = normalized.split('/').pop() || '';
  if (!leaf) return undefined;
  if (availableRepos instanceof Set) {
    return availableRepos.has(leaf) ? leaf : undefined;
  }
  return (availableRepos as readonly { name: string }[]).some((repo) => repo.name === leaf)
    ? leaf
    : undefined;
}

/** Reads a JSON-persisted `Record<string, boolean>` map from `localStorage`, returning `{}` on error. */
export function readPersistedBooleanMap(storageKey: string): Record<string, boolean> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return {};
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'boolean') {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

/** Writes a `Record<string, boolean>` map to `localStorage`, ignoring quota/sandbox errors. */
export function writePersistedBooleanMap(
  storageKey: string,
  next: Record<string, boolean>,
): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(storageKey, JSON.stringify(next));
  } catch {
    // Ignore storage quota, private-mode, or test environment errors.
  }
}


