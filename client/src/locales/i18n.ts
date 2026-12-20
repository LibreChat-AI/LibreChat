import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import type { SupportedLocale } from './resolve';
import { resolveLocale, supportedLocales } from './resolve';
import translationEn from './en/translation.json';

export { supportedLocales };
export type { SupportedLocale };

export const defaultNS = 'translation';

export type TranslationResource = Record<string, string>;

export const resources = {
  en: { translation: translationEn },
} as const;

const localeLoaders: Record<
  Exclude<SupportedLocale, 'en'>,
  () => Promise<{ default: TranslationResource }>
> = {
  ar: () => import('./ar/translation.json'),
  bo: () => import('./bo/translation.json'),
  bs: () => import('./bs/translation.json'),
  ca: () => import('./ca/translation.json'),
  cs: () => import('./cs/translation.json'),
  da: () => import('./da/translation.json'),
  de: () => import('./de/translation.json'),
  es: () => import('./es/translation.json'),
  et: () => import('./et/translation.json'),
  fa: () => import('./fa/translation.json'),
  fi: () => import('./fi/translation.json'),
  fr: () => import('./fr/translation.json'),
  he: () => import('./he/translation.json'),
  hi: () => import('./hi/translation.json'),
  hu: () => import('./hu/translation.json'),
  hy: () => import('./hy/translation.json'),
  id: () => import('./id/translation.json'),
  is: () => import('./is/translation.json'),
  it: () => import('./it/translation.json'),
  ja: () => import('./ja/translation.json'),
  ka: () => import('./ka/translation.json'),
  ko: () => import('./ko/translation.json'),
  lt: () => import('./lt/translation.json'),
  lv: () => import('./lv/translation.json'),
  mr: () => import('./mr/translation.json'),
  nb: () => import('./nb/translation.json'),
  nl: () => import('./nl/translation.json'),
  nn: () => import('./nn/translation.json'),
  pl: () => import('./pl/translation.json'),
  'pt-BR': () => import('./pt-BR/translation.json'),
  'pt-PT': () => import('./pt-PT/translation.json'),
  ru: () => import('./ru/translation.json'),
  sk: () => import('./sk/translation.json'),
  sl: () => import('./sl/translation.json'),
  sv: () => import('./sv/translation.json'),
  ta: () => import('./ta/translation.json'),
  th: () => import('./th/translation.json'),
  tr: () => import('./tr/translation.json'),
  ug: () => import('./ug/translation.json'),
  uk: () => import('./uk/translation.json'),
  vi: () => import('./vi/translation.json'),
  'zh-Hans': () => import('./zh-Hans/translation.json'),
  'zh-Hant': () => import('./zh-Hant/translation.json'),
};

const loadedLocales = new Set<SupportedLocale>(['en']);
const loadingLocales: Partial<Record<SupportedLocale, Promise<SupportedLocale>>> = {};
let languageRequestId = 0;
let latestRequestedLocale: SupportedLocale = 'en';

function readCookie(name: string) {
  if (typeof document === 'undefined') {
    return undefined;
  }

  const prefix = `${name}=`;
  return document.cookie
    .split(';')
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(prefix))
    ?.slice(prefix.length);
}

function readStoredLanguage() {
  if (typeof localStorage === 'undefined') {
    return undefined;
  }

  const raw = localStorage.getItem('lang');
  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : raw;
  } catch {
    return raw;
  }
}

function getNavigatorLanguage() {
  if (typeof navigator === 'undefined') {
    return 'en';
  }

  return navigator.language || navigator.languages?.[0] || 'en';
}

function toLocales(languages?: readonly string[] | null): SupportedLocale[] | null {
  if (!languages?.length) {
    return null;
  }
  return [...new Set(languages.map(resolveLocale))];
}

/** The deployment's `interface.languages`, or null when every bundled locale is allowed. */
let allowedLocales = toLocales(
  typeof window === 'undefined' ? null : window.__LIBRECHAT_CONFIG__?.languages,
);

/** Adopts the deployment's language list; an empty or missing list keeps the current one. */
export function setAllowedLocales(languages?: readonly string[] | null) {
  const next = toLocales(languages);
  if (next) {
    allowedLocales = next;
  }
}

export function getAllowedLocales(): readonly SupportedLocale[] | null {
  return allowedLocales;
}

/** A requested language (or `auto`) to the locale the app shows, held to the allowed list. */
export function normalizeLocale(locale?: string | null): SupportedLocale {
  const resolved = resolveLocale(locale === 'auto' ? getNavigatorLanguage() : locale);
  if (!allowedLocales || allowedLocales.includes(resolved)) {
    return resolved;
  }
  return allowedLocales[0];
}

export function detectInitialLanguage() {
  const cookieLang = readCookie('lang');
  const storedLang = readStoredLanguage();
  return normalizeLocale(cookieLang || storedLang || getNavigatorLanguage());
}

export async function ensureLocale(locale?: string | null): Promise<SupportedLocale> {
  const normalized = normalizeLocale(locale);

  if (normalized === 'en') {
    return normalized;
  }

  if (loadedLocales.has(normalized)) {
    return normalized;
  }

  if (i18n.hasResourceBundle(normalized, defaultNS)) {
    loadedLocales.add(normalized);
    return normalized;
  }

  if (!loadingLocales[normalized]) {
    const loader = localeLoaders[normalized];
    loadingLocales[normalized] = loader()
      .then((module) => {
        i18n.addResourceBundle(normalized, defaultNS, module.default, true, true);
        loadedLocales.add(normalized);
        return normalized;
      })
      .catch((error): SupportedLocale => {
        console.error(`[i18n] Failed to load locale "${normalized}"`, error);
        return 'en';
      })
      .finally(() => {
        delete loadingLocales[normalized];
      });
  }

  return loadingLocales[normalized] ?? Promise.resolve('en');
}

export function __setLocaleLoaderForTests(
  locale: Exclude<SupportedLocale, 'en'>,
  loader: () => Promise<{ default: TranslationResource }>,
) {
  const previousLoader = localeLoaders[locale];
  localeLoaders[locale] = loader;
  return () => {
    localeLoaders[locale] = previousLoader;
  };
}

export function __resetLocaleForTests(locale: Exclude<SupportedLocale, 'en'>) {
  delete loadingLocales[locale];
  loadedLocales.delete(locale);
  if (i18n.hasResourceBundle(locale, defaultNS)) {
    i18n.removeResourceBundle(locale, defaultNS);
  }
}

export function syncDocumentLanguage(locale: SupportedLocale) {
  if (typeof document === 'undefined') {
    return;
  }

  document.documentElement.lang = locale;
  document.documentElement.dir = i18n.dir(locale);
}

export const i18nInitPromise = i18n.use(initReactI18next).init({
  lng: 'en',
  fallbackLng: {
    'zh-TW': ['zh-Hant', 'en'],
    'zh-HK': ['zh-Hant', 'en'],
    zh: ['zh-Hans', 'en'],
    default: ['en'],
  },
  fallbackNS: defaultNS,
  ns: [defaultNS],
  debug: false,
  defaultNS,
  resources,
  supportedLngs: [...supportedLocales],
  partialBundledLanguages: true,
  load: 'currentOnly',
  react: { useSuspense: false },
  interpolation: { escapeValue: false },
});

export async function changeLanguageSafely(locale?: string | null) {
  const requestId = ++languageRequestId;
  const requestedLocale = normalizeLocale(locale);
  latestRequestedLocale = requestedLocale;
  await i18nInitPromise;

  const loadedLocale = await ensureLocale(requestedLocale);
  if (requestId !== languageRequestId) {
    return i18n.language;
  }

  await i18n.changeLanguage(loadedLocale);
  if (requestId !== languageRequestId) {
    const latestLocale = await ensureLocale(latestRequestedLocale);
    await i18n.changeLanguage(latestLocale);
    syncDocumentLanguage(latestLocale);
    return i18n.language;
  }

  syncDocumentLanguage(loadedLocale);
  return loadedLocale;
}

export async function initializeI18n() {
  const initialLanguage = detectInitialLanguage();
  await changeLanguageSafely(initialLanguage);
  return initialLanguage;
}

export default i18n;
