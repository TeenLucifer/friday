import { CODE_EDITOR_DEFAULTS } from '@/shared/constants';
import type { CodeEditorSettingsState } from '@/shared/types';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

/**
 * Shared reader and writer for read-only code display settings (word wrap, minimap, line numbers,
 * and font size). Stored as one blob in `auth.db` so preferences follow the user across devices.
 */

type StoredCodeEditorSettings = Partial<Record<keyof CodeEditorSettingsState, unknown>>;

const readStoredBoolean = (stored: unknown, defaultValue: boolean): boolean => {
  if (typeof stored === 'boolean') {
    return stored;
  }
  // Values written before the move were the strings "true"/"false".
  if (typeof stored === 'string') {
    return stored !== 'false';
  }
  return defaultValue;
};

/**
 * Reading must never write: this runs when the settings dialog mounts, and a
 * write here would materialize defaults over settings the user never chose.
 *
 * `fontSize` stays a string. The settings dialog binds it to a select; the
 * editor turns it into a number.
 */
export const readCodeEditorSettings = (): CodeEditorSettingsState => {
  const stored = readUserPreference<StoredCodeEditorSettings>('codeEditorSettings', {});

  return {
    wordWrap: readStoredBoolean(stored.wordWrap, CODE_EDITOR_DEFAULTS.wordWrap),
    showMinimap: readStoredBoolean(stored.showMinimap, CODE_EDITOR_DEFAULTS.showMinimap),
    lineNumbers: readStoredBoolean(stored.lineNumbers, CODE_EDITOR_DEFAULTS.lineNumbers),
    fontSize: typeof stored.fontSize === 'string' ? stored.fontSize : CODE_EDITOR_DEFAULTS.fontSize,
  };
};

/**
 * Writes display settings. The preference store notifies its subscribers
 * synchronously so active viewers re-read without a separate same-tab event.
 * Called only from a user edit.
 */
export const writeCodeEditorSettings = (settings: CodeEditorSettingsState) => {
  writeUserPreference('codeEditorSettings', {
    wordWrap: settings.wordWrap,
    showMinimap: settings.showMinimap,
    lineNumbers: settings.lineNumbers,
    fontSize: settings.fontSize,
  });
};
