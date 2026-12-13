import { readUserPreference } from '@/shared/userSettings';

/** Whether the OS currently requests reduced motion; false when unsupported. */
export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/** Reads the user's explicit reduced-motion preference (`null` means follow the OS). */
export function readStoredReducedMotion(): boolean | null {
  const saved = readUserPreference<unknown>('reducedMotion', null);
  return typeof saved === 'boolean' ? saved : null;
}

/** Resolves whether reduced motion is currently active (user override or OS preference). */
export function readEffectiveReducedMotion(): boolean {
  const stored = readStoredReducedMotion();
  return stored === null ? prefersReducedMotion() : stored;
}

/** Applies the resolved reduced-motion state to `document.documentElement` without writing storage. */
export function applyReducedMotionToDocument(
  explicitPreference: boolean | null,
  effective: boolean,
): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('friday-reduced-motion', effective);
  document.documentElement.dataset.reducedMotion =
    explicitPreference === null ? 'system' : explicitPreference ? 'true' : 'false';
}
