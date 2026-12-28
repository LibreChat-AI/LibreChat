import en from '@librechat/chat/locales/en.json' with { type: 'json' };
import fr from '@librechat/chat/locales/fr.json' with { type: 'json' };

const french: Partial<Record<string, string>> = fr;

/** What the page shows a French reader for a key, from the files the package ships: English where
 *  French has no text yet. A test that names the key goes on working when a translation changes. */
export const phrase = (
  key: keyof typeof en,
  values: Record<string, string | number> = {},
): string =>
  (french[key] ?? en[key]).replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
    String(values[name]),
  );
