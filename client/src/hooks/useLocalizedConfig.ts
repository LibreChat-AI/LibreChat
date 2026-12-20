import { useCallback, useMemo } from 'react';
import { useRecoilValue } from 'recoil';
import { resolveLocalizedString } from 'librechat-data-provider';
import type { LocalizedString } from 'librechat-data-provider';
import { resolveLocale } from '~/locales/resolve';
import { normalizeLocale } from '~/locales/i18n';
import store from '~/store';

type LocalizedValue = LocalizedString | null | undefined;

/**
 * Resolves the ordered locale candidates for a stored UI language setting: exact requested tag
 * (and hyphen-normalized form) first, followed by the normalized UI locale from `resolveLocale`
 * (e.g. `zh-TW` -> `['zh-TW', 'zh-Hant']`, `zh-CN` -> `['zh-CN', 'zh-Hans']`).
 */
export function resolveClientLocales(rawLang: string): string[] {
  const requested =
    rawLang === 'auto'
      ? (typeof navigator !== 'undefined' ? navigator.language || navigator.languages?.[0] : '') ||
        'en'
      : rawLang;
  const shown = normalizeLocale(requested);
  if (shown !== resolveLocale(requested)) {
    return [shown];
  }
  const hyphenated = requested.replace(/_/g, '-');
  const normalized = resolveLocale(requested);
  const candidates = [requested, hyphenated];
  if (normalized !== 'en' || hyphenated.toLowerCase().startsWith('en')) {
    candidates.push(normalized);
  }
  return Array.from(new Set(candidates.filter(Boolean)));
}

/**
 * Hook to resolve localized config values based on current user language.
 * Automatically retrieves the current language from Recoil state.
 *
 * @returns A memoized function to resolve localized values
 */
export default function useLocalizedConfig() {
  const rawLang = useRecoilValue(store.lang);
  const locales = useMemo(() => resolveClientLocales(rawLang), [rawLang]);

  /**
   * Resolves a localized config value.
   * @param value - Either a string or object with language codes as keys
   * @param fallback - Fallback value if config is undefined or language not found
   * @returns The resolved string value
   */
  return useCallback(
    (value: LocalizedValue, fallback = ''): string =>
      resolveLocalizedString(value, locales, fallback),
    [locales],
  );
}
