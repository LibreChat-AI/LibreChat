import { useCallback } from 'react';
import { useRecoilValue } from 'recoil';
import { resolveLocalizedString } from 'librechat-data-provider';
import type { LocalizedString } from 'librechat-data-provider';
import store from '~/store';

type LocalizedValue = LocalizedString | null | undefined;

export function resolveClientLang(rawLang: string): string {
  if (rawLang !== 'auto') {
    return rawLang;
  }
  return (
    (typeof navigator !== 'undefined' ? navigator.language || navigator.languages?.[0] : '') || 'en'
  );
}

/**
 * Hook to resolve localized config values based on current user language.
 * Automatically retrieves the current language from Recoil state.
 *
 * @returns A memoized function to resolve localized values
 */
export default function useLocalizedConfig() {
  const rawLang = useRecoilValue(store.lang);
  const lang = resolveClientLang(rawLang);

  /**
   * Resolves a localized config value.
   * @param value - Either a string or object with language codes as keys
   * @param fallback - Fallback value if config is undefined or language not found
   * @returns The resolved string value
   */
  return useCallback(
    (value: LocalizedValue, fallback = ''): string => resolveLocalizedString(value, lang, fallback),
    [lang],
  );
}
