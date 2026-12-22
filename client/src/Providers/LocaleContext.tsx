import { createContext, useContext } from 'react';
import type { LocalizedLocaleInput } from 'librechat-data-provider';
import type { ReactNode } from 'react';

const LocaleContext = createContext<LocalizedLocaleInput | undefined>(undefined);

/** Supplies the active UI locale candidates across a host boundary so feature components
 *  resolve localized config values without reaching into `~/store`. */
export function LocaleProvider({
  locale,
  children,
}: {
  locale?: LocalizedLocaleInput;
  children: ReactNode;
}) {
  return <LocaleContext.Provider value={locale}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocalizedLocaleInput | undefined {
  return useContext(LocaleContext);
}
