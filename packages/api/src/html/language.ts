import { injectBootstrapConfig } from './bootstrap';

const LANGUAGE_BOOTSTRAP_SENTINEL = 'data-librechat-language-config="true"';

/**
 * Emits the deployment's `interface.languages` with the HTML shell.
 *
 * The client picks its UI language before `/api/config` answers, from the stored choice or the
 * browser, so a language outside the deployment's list would paint first and switch afterwards.
 * Only a configured list is emitted; leaving it unset keeps every bundled language available.
 */
export const injectLanguageBootstrap = (html: string, languages?: string[] | null): string => {
  const allowed = languages?.filter((language) => typeof language === 'string' && language !== '');
  if (!allowed?.length) {
    return html;
  }

  return injectBootstrapConfig(html, {
    sentinel: LANGUAGE_BOOTSTRAP_SENTINEL,
    values: { languages: allowed },
  });
};
