import { resolveAppUrl } from 'librechat-data-provider';
import type { CSSProperties, ReactEventHandler } from 'react';
import type { JSX } from 'react/jsx-runtime';
import useAdaptiveIcon from '../hooks/useAdaptiveIcon';
import { cn } from '~/utils';

interface CustomIconProps {
  src: string;
  alt?: string;
  className?: string;
  monochrome?: boolean;
  onError?: ReactEventHandler<HTMLImageElement>;
}

/**
 * Renders a user-provided icon (MCP `iconPath`, group `groupIcon`). Monochrome
 * SVG glyphs are masked with `currentColor` so they follow the theme; set a
 * `text-*` class to pick the tint. `object-cover` carries over as `mask-size:
 * cover`; anything else letterboxes with `contain`. `custom-icon-tint` repaints
 * the glyph under forced-colors mode (see `theme/parts.css`).
 */
export default function CustomIcon({
  src: rawSrc,
  alt = '',
  className,
  monochrome,
  onError,
}: CustomIconProps): JSX.Element {
  const src = resolveAppUrl(rawSrc);
  const { shouldTint } = useAdaptiveIcon(src, monochrome);
  const decorative = alt === '';

  if (shouldTint) {
    const maskUrl = `url("${src.replace(/["\\\n\r\f]/g, encodeURIComponent)}")`;
    const maskSize = /\bobject-cover\b/.test(className ?? '') ? 'mask-cover' : 'mask-contain';
    return (
      <span
        role={decorative ? undefined : 'img'}
        aria-label={decorative ? undefined : alt}
        aria-hidden={decorative ? true : undefined}
        className={cn(
          'custom-icon-tint inline-block bg-current mask-(--custom-icon-mask) mask-center mask-no-repeat',
          maskSize,
          className,
        )}
        style={{ '--custom-icon-mask': maskUrl } as CSSProperties}
      >
        {onError != null && (
          <img src={src} alt="" aria-hidden="true" className="hidden" onError={onError} />
        )}
      </span>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      aria-hidden={decorative ? true : undefined}
      className={className}
      onError={onError}
    />
  );
}
