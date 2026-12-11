/**
 * i18n Configuration
 *
 * Configures i18next for internationalization support.
 */

import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

// Import translation resources
import enCommon from '@/modules/i18n/locales/en/common.json';
import enSettings from '@/modules/i18n/locales/en/settings.json';
import enAuth from '@/modules/i18n/locales/en/auth.json';
import enSidebar from '@/modules/i18n/locales/en/sidebar.json';
import enChat from '@/modules/i18n/locales/en/chat.json';
import enCodeEditor from '@/modules/i18n/locales/en/codeEditor.json';

import zhCommon from '@/modules/i18n/locales/zh-CN/common.json';
import zhSettings from '@/modules/i18n/locales/zh-CN/settings.json';
import zhAuth from '@/modules/i18n/locales/zh-CN/auth.json';
import zhSidebar from '@/modules/i18n/locales/zh-CN/sidebar.json';
import zhChat from '@/modules/i18n/locales/zh-CN/chat.json';
import zhCodeEditor from '@/modules/i18n/locales/zh-CN/codeEditor.json';

// Import supported languages configuration
import { languages } from '@/modules/i18n/languages';
import {
  readUserPreference,
  subscribeToUserPreferences,
  writeUserPreference,
} from '@/shared/userSettings';

const getSavedLanguage = (): string => {
  const saved = readUserPreference<string | null>('userLanguage', null);
  if (saved && languages.some(lang => lang.value === saved)) {
    return saved;
  }
  return 'zh-CN';
};

i18n
  .use(initReactI18next)
  .init({
    resources: {
      en: {
        common: enCommon,
        settings: enSettings,
        auth: enAuth,
        sidebar: enSidebar,
        chat: enChat,
        codeEditor: enCodeEditor,
      },
      'zh-CN': {
        common: zhCommon,
        settings: zhSettings,
        auth: zhAuth,
        sidebar: zhSidebar,
        chat: zhChat,
        codeEditor: zhCodeEditor,
      },
    },

    lng: getSavedLanguage(),
    fallbackLng: 'en',
    debug: false,

    ns: ['common', 'settings', 'auth', 'sidebar', 'chat', 'codeEditor'],
    defaultNS: 'common',
    keySeparator: '.',
    nsSeparator: ':',
    saveMissing: false,

    interpolation: {
      escapeValue: false,
    },

    react: {
      useSuspense: true,
      bindI18n: 'languageChanged',
      bindI18nStore: false,
    },
  });

i18n.on('languageChanged', (lng: string) => {
  writeUserPreference('userLanguage', lng);
});

subscribeToUserPreferences(() => {
  const saved = readUserPreference<string | null>('userLanguage', null);
  if (saved && saved !== i18n.language && languages.some(lang => lang.value === saved)) {
    void i18n.changeLanguage(saved);
  }
});

export default i18n;
