import { useLayoutEffect } from 'react';
import { atom, useAtom } from 'jotai';
import type { AuthImageState } from '~/components/Auth/image';
import { useAuthImage } from '~/components/Auth/image';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Served with the app; shown when no logo is configured or the configured one fails to load. */
export const DEFAULT_LOGO = 'assets/logo.svg';

type Branding = { title?: string; url?: string; darkUrl?: string };

/** What the last config said. Signing in or out clears the query cache, but not this. */
const lastBranding = atom<Branding | null>(null);

type LogoProps = {
  className?: string;
  /** Overrides the localized alt text; pass `""` where a title beside the logo names it. */
  alt?: string;
  /** Shows the app title as text when no image can be shown. */
  titleFallback?: boolean;
};

/**
 * The LibreChat logo, as the deployment configured it (`interface.logo`, or `APP_LOGO_URL` and
 * `APP_LOGO_DARK_URL`). Every place the logo sits renders this, so a new one honors the setting
 * without reading the config itself.
 */
export default function Logo({ className, alt, titleFallback = false }: LogoProps) {
  const localize = useLocalize();
  const { data: config } = useGetStartupConfig();
  const [last, setLast] = useAtom(lastBranding);
  const loaded = config != null;
  const { url, darkUrl } = config?.interface?.logo ?? {};
  const appTitle = config?.appTitle;
  /* Remembered in the commit that shows it: signing in or out can clear the config again before a
     passive effect's update renders, which left the logo on the shell's or the previous one. */
  useLayoutEffect(() => {
    if (loaded) {
      setLast({ title: appTitle, url, darkUrl });
    }
  }, [loaded, appTitle, url, darkUrl, setLast]);
  const boot = typeof window === 'undefined' ? undefined : window.__LIBRECHAT_CONFIG__;
  /* Until `/api/config` answers, the shell's own answer keeps the bundled logo from flashing.
     While it loads again, the logo stays the one it was: a tenant may have set it over the
     one the shell carries. */
  const pending: Branding = last ?? { url: boot?.logoUrl, darkUrl: boot?.logoDarkUrl };
  const brand = loaded ? { title: appTitle, url, darkUrl } : pending;
  const light = useAuthImage(brand.url);
  const dark = useAuthImage(brand.darkUrl);
  const bundled = useAuthImage(DEFAULT_LOGO);

  const title = brand.title?.trim() || 'LibreChat';
  const label = alt ?? localize('com_ui_logo', { 0: title });
  const [baseId, base] = light.showImage
    ? (['light', light] as const)
    : (['bundled', bundled] as const);
  const showDark = dark.showImage;
  const image = (id: string, state: AuthImageState, mode?: string) => (
    <img
      key={id}
      src={state.src ?? undefined}
      alt={label}
      className={cn('object-contain scheme-light dark:scheme-dark', mode, className)}
      onError={state.onError}
    />
  );

  /* Each attempt's id is its key: a failed configured image hands over to the bundled one as a
     new element, so an error on it is reported even when both name the same source. The dark
     image stays in dark mode whatever happens to the light one. */
  return (
    <>
      {base.showImage && image(baseId, base, showDark ? 'dark:hidden' : undefined)}
      {!base.showImage && titleFallback && (
        <span
          role="img"
          aria-label={label}
          className={cn(
            'text-text-primary max-w-full truncate text-lg font-semibold tracking-tight select-none',
            showDark && 'dark:hidden',
          )}
        >
          {title}
        </span>
      )}
      {showDark && image('dark', dark, 'hidden dark:block')}
    </>
  );
}
