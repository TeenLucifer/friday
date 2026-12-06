import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { i18n } from '@/modules/i18n';
import { languages } from '@/modules/i18n/languages';

const LOCALES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'locales',
);

const CHINESE_LOCALES = ['zh-CN'] as const;
const STRICT_PARITY_NAMESPACES = ['chat', 'settings'] as const;

/** Flattens a bundle into `a.b.c` -> leaf value, the form i18next resolves. */
const flatten = (
  value: unknown,
  prefix = '',
  into = new Map<string, string>(),
): Map<string, string> => {
  if (value === null || typeof value !== 'object') {
    into.set(prefix, String(value));
    return into;
  }

  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    flatten(child, prefix ? `${prefix}.${key}` : key, into);
  }

  return into;
};

/** `{{ name }}` interpolations a translation must keep verbatim. */
const placeholdersOf = (text: string): string[] =>
  (text.match(/\{\{\s*[\w.]+\s*\}\}/g) ?? []).map(token => token.replace(/\s+/g, ''));

describe('Chinese locales stay in parity for trimmed namespaces', () => {
  test.each(STRICT_PARITY_NAMESPACES)('zh-CN translates every English %s key with intact placeholders', namespace => {
    const en = flatten(i18n.getResourceBundle('en', namespace));
    const zh = flatten(i18n.getResourceBundle('zh-CN', namespace));

    expect(en.size).toBeGreaterThan(0);

    const missing = [...en.keys()].filter(key => !zh.has(key));
    expect(missing, `missing zh-CN ${namespace} keys: ${missing.join(', ')}`).toEqual([]);

    const blank = [...zh]
      .filter(([, text]) => text.trim() === '')
      .map(([key]) => key);
    expect(blank, `blank zh-CN ${namespace} keys: ${blank.join(', ')}`).toEqual([]);

    const drifted: string[] = [];
    for (const [key, english] of en) {
      const translation = zh.get(key);
      if (translation === undefined) continue;
      const expected = placeholdersOf(english).sort().join('|');
      const actual = placeholdersOf(translation).sort().join('|');
      if (expected !== actual) drifted.push(key);
    }
    expect(drifted, `placeholder drift in zh-CN ${namespace}: ${drifted.join(', ')}`).toEqual([]);
  });
});

describe('locale bundles on disk match what i18n registers', () => {
  test.each(['en', ...CHINESE_LOCALES])('%s has a bundle for every namespace file', locale => {
    const onDisk = fs
      .readdirSync(path.join(LOCALES_DIR, locale))
      .filter(entry => entry.endsWith('.json'))
      .map(entry => entry.slice(0, -'.json'.length))
      .sort();

    const declaredNs = i18n.options.ns;
    const namespaces = (Array.isArray(declaredNs) ? declaredNs : [declaredNs])
      .filter((namespace): namespace is string => typeof namespace === 'string')
      .filter(namespace => i18n.hasResourceBundle(locale, namespace))
      .sort();

    expect(namespaces).toEqual(onDisk);
  });

  test('only en and zh-CN locales are shipped and configured', () => {
    const dirsOnDisk = fs
      .readdirSync(LOCALES_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
    expect(dirsOnDisk).toEqual(['en', 'zh-CN']);
    expect(languages.map(lang => lang.value).sort()).toEqual(['en', 'zh-CN']);
  });
});
