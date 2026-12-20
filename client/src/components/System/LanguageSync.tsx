import { useEffect, useMemo } from 'react';
import { useRecoilValue, useSetRecoilState } from 'recoil';
import type { ReactNode } from 'react';
import i18n, { changeLanguageSafely, normalizeLocale, setAllowedLocales } from '~/locales/i18n';
import { resolveClientLocales } from '~/hooks/useLocalizedConfig';
import { LocaleProvider } from '~/Providers/LocaleContext';
import { useGetStartupConfig } from '~/data-provider';
import store from '~/store';

export default function LanguageSync({ children }: { children?: ReactNode }) {
  const lang = useRecoilValue(store.lang);
  const setLanguageLoading = useSetRecoilState(store.languageLoading);
  const { data: startupConfig } = useGetStartupConfig();
  const locales = useMemo(() => resolveClientLocales(lang), [lang]);

  useEffect(() => {
    setAllowedLocales(startupConfig?.interface?.languages);
  }, [startupConfig?.interface?.languages]);

  useEffect(() => {
    if (i18n.language === normalizeLocale(lang)) {
      setLanguageLoading(false);
      return;
    }

    let isCurrentRequest = true;
    setLanguageLoading(true);

    changeLanguageSafely(lang)
      .catch((error) => {
        console.error('[i18n] Failed to change language', error);
      })
      .finally(() => {
        if (isCurrentRequest) {
          setLanguageLoading(false);
        }
      });

    return () => {
      isCurrentRequest = false;
    };
  }, [lang, setLanguageLoading]);

  if (children === undefined) {
    return null;
  }

  return <LocaleProvider locale={locales}>{children}</LocaleProvider>;
}
