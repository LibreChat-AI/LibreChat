import type { AuthImageState } from '~/components/Auth/image';
import { useAuthImage } from '~/components/Auth/image';
import { useGetStartupConfig } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** Served with the app; shown when no logo is configured or the configured one fails to load. */
export const DEFAULT_LOGO = 'assets/logo.svg';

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
  const boot = typeof window === 'undefined' ? undefined : window.__LIBRECHAT_CONFIG__;
  /* Until `/api/config` answers, the shell's own answer keeps the bundled logo from flashing. */
  const logo =
    config != null ? config.interface?.logo : { url: boot?.logoUrl, darkUrl: boot?.logoDarkUrl };
  const light = useAuthImage(logo?.url);
  const dark = useAuthImage(logo?.darkUrl);
  const bundled = useAuthImage(DEFAULT_LOGO);

  const title = config?.appTitle?.trim() || 'LibreChat';
  const label = alt ?? localize('com_ui_logo', { 0: title });
  const base = light.showImage ? light : bundled;
  const images: { image: AuthImageState; mode?: string }[] = [];
  if (base.showImage) {
    images.push({ image: base, mode: dark.showImage ? 'dark:hidden' : undefined });
  }
  if (dark.showImage) {
    images.push({ image: dark, mode: base.showImage ? 'hidden dark:block' : undefined });
  }

  if (images.length === 0) {
    return titleFallback ? (
      <span
        role="img"
        aria-label={label}
        className="text-text-primary max-w-full truncate text-lg font-semibold tracking-tight select-none"
      >
        {title}
      </span>
    ) : null;
  }

  return (
    <>
      {images.map(({ image, mode }) => (
        <img
          key={image.src}
          src={image.src ?? undefined}
          alt={label}
          className={cn('object-contain', mode, className)}
          onError={image.onError}
        />
      ))}
    </>
  );
}
