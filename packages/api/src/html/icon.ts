import { isSafeImageUrl } from 'librechat-data-provider';
import { escapeHtmlAttribute } from '~/security/html';

const ICON_LINK = /<link\s+rel="(?:icon|apple-touch-icon)"[^>]*>\s*/g;

/**
 * Points the browser tab and home screen icons at the deployment's own image. The shell ships
 * a PNG per size; one configured image replaces them all, so the browser scales it. An unsafe
 * or blank URL leaves the shell as built. The web app manifest is generated at build time and
 * keeps the default icons.
 */
export const injectBrandIcon = (html: string, iconUrl?: string | null): string => {
  const url = iconUrl?.trim();
  if (!url || !isSafeImageUrl(url)) {
    return html;
  }

  const href = escapeHtmlAttribute(url);
  let first = true;
  return html.replace(ICON_LINK, () => {
    if (!first) {
      return '';
    }
    first = false;
    return `<link rel="icon" href="${href}" />\n    <link rel="apple-touch-icon" href="${href}" />\n    `;
  });
};
