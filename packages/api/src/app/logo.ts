import { logger } from '@librechat/data-schemas';
import { isSafeImageUrl } from 'librechat-data-provider';
import type { TCustomConfig, TLogoConfig } from 'librechat-data-provider';

const LOGO_ENV = {
  url: 'APP_LOGO_URL',
  darkUrl: 'APP_LOGO_DARK_URL',
  iconUrl: 'APP_ICON_URL',
} as const satisfies Record<keyof TLogoConfig, string>;

/**
 * Fills `interface.logo` from `APP_LOGO_URL`, `APP_LOGO_DARK_URL` and `APP_ICON_URL` for each
 * field librechat.yaml leaves unset. A value that is not an http(s) URL or an app-relative path
 * is ignored with a warning, so a typo leaves the bundled logo in place instead of an image the
 * browser cannot load. Returns `config` itself when nothing applies.
 */
export function applyLogoEnvironment(
  config: Partial<TCustomConfig>,
  env: Partial<Record<(typeof LOGO_ENV)[keyof TLogoConfig], string>>,
): Partial<TCustomConfig> {
  const logo: TLogoConfig = { ...config.interface?.logo };
  let changed = false;
  for (const [field, name] of Object.entries(LOGO_ENV) as [keyof TLogoConfig, string][]) {
    const value = env[name as keyof typeof env]?.trim();
    if (logo[field] != null || !value) {
      continue;
    }
    if (!isSafeImageUrl(value)) {
      logger.warn(`[interface] Ignoring ${name}: expected an http(s) URL or a relative path`);
      continue;
    }
    logo[field] = value;
    changed = true;
  }
  if (!changed) {
    return config;
  }
  return { ...config, interface: { ...config.interface, logo } as TCustomConfig['interface'] };
}
