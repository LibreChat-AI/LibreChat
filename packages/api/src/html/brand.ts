import { isSafeImageUrl } from 'librechat-data-provider';
import type { TLogoConfig } from 'librechat-data-provider';
import { escapeHtmlAttribute } from '~/security/html';
import { injectBootstrapConfig } from './bootstrap';

const BRAND_BOOTSTRAP_SENTINEL = 'data-librechat-brand="true"';
const ICON_LINK = /<link\s+rel="(?:icon|apple-touch-icon)"[^>]*>\s*/g;

const safe = (url?: string | null): string | undefined => {
  const trimmed = url?.trim();
  return trimmed && isSafeImageUrl(trimmed) ? trimmed : undefined;
};

/**
 * Applies the deployment's logo settings to the HTML shell.
 *
 * `iconUrl` points the browser tab and home screen icons at one image in place of the PNG per
 * size the shell ships. The web app manifest is generated at build time and keeps the default
 * icons.
 *
 * `url` and `darkUrl` are handed to the first render, so a sign-in page cold-loaded on a branded
 * deployment paints its own logo instead of the bundled one until `/api/config` answers. Both
 * answer from the deployment's base configuration, as the footer and sidebar bootstrap do; the
 * client prefers `/api/config`'s resolved answer once it has it.
 *
 * An unsafe or blank URL is left out and the shell keeps what it was built with.
 */
export const injectBrand = (html: string, logo?: TLogoConfig | null): string => {
  const icon = safe(logo?.iconUrl);
  let result = html;
  if (icon) {
    const href = escapeHtmlAttribute(icon);
    let first = true;
    result = result.replace(ICON_LINK, () => {
      if (!first) {
        return '';
      }
      first = false;
      return `<link rel="icon" href="${href}" />\n    <link rel="apple-touch-icon" href="${href}" />\n    `;
    });
  }

  const logoUrl = safe(logo?.url);
  const logoDarkUrl = safe(logo?.darkUrl);
  if (!logoUrl && !logoDarkUrl) {
    return result;
  }
  return injectBootstrapConfig(result, {
    sentinel: BRAND_BOOTSTRAP_SENTINEL,
    values: { ...(logoUrl && { logoUrl }), ...(logoDarkUrl && { logoDarkUrl }) },
  });
};
