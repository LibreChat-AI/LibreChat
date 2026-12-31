import React, { useState, useRef, useMemo, useEffect, useCallback } from 'react';
import { ArrowDownToLine, ImageOff } from 'lucide-react';
import { resolveSandboxFilename } from 'librechat-data-provider';
import { cn, Button, Skeleton, useLocalize } from '@librechat/client';
import type { CSSProperties } from 'react';
import {
  isImagePainted,
  markImagePainted,
  resetImageCaches,
  cacheImageDimensions,
  parseImageDimensions,
  getCachedImageDimensions,
} from '../../core/dimensions';
import { useMediaBase, useProtectedImage } from '../../react/parts/media';
import { toAbsoluteFilePath } from '../../core/media';
import DialogImage from './DialogImage';

/** Max display height for chat images (Tailwind JIT class) */
export const IMAGE_MAX_H = 'max-h-[45vh]' as const;

/** Test-only: resets module-level caches */
export function _resetImageCaches(): void {
  resetImageCaches();
}

export interface ImageProps {
  imagePath: string;
  /** Drawn instead when `imagePath` cannot be loaded. */
  fallbackPath?: string;
  altText: string;
  className?: string;
  alignRight?: boolean;
  args?: {
    prompt?: string;
    quality?: 'low' | 'medium' | 'high';
    size?: string;
    style?: string;
    [key: string]: unknown;
  };
  width?: number;
  height?: number;
  /** The stored file the picture is, which lets its window offer to edit an area of it. */
  fileId?: string;
  /** A small preview of a fixed height that shows the upper part of a tall picture. */
  thumbnail?: boolean;
}

const Image = ({
  imagePath,
  fallbackPath,
  altText,
  className,
  alignRight = false,
  args,
  width,
  height,
  fileId,
  thumbnail = false,
}: ImageProps): React.JSX.Element => {
  const localize = useLocalize();
  const [isOpen, setIsOpen] = useState(false);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const [lostPath, setLostPath] = useState<string | null>(null);
  const path = fallbackPath && lostPath === imagePath ? fallbackPath : imagePath;
  const triggerRef = useRef<HTMLButtonElement>(null);

  /** Root-relative server paths (`/images/...` static, `/api/...` downloads and
   *  share routes) are resolved against the API base so they load under a
   *  subpath deployment. */
  const base = useMediaBase();
  const resolved = useMemo(() => toAbsoluteFilePath(path, base), [path, base]);
  const image = useProtectedImage(resolved);
  const absoluteImageUrl = image.url ?? '';

  const downloadImage = useCallback(async () => {
    if (!absoluteImageUrl) {
      return;
    }
    try {
      const response = await fetch(absoluteImageUrl);
      if (!response.ok) {
        throw new Error(`Failed to fetch image: ${response.status}`);
      }

      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);

      const link = document.createElement('a');
      link.href = url;
      link.download = resolveSandboxFilename(altText || 'image.png', blob.type);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      window.URL.revokeObjectURL(url);
    } catch (error) {
      console.error('Download failed:', error);
      const link = document.createElement('a');
      link.href = absoluteImageUrl;
      link.download = altText || 'image.png';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  }, [absoluteImageUrl, altText]);

  const validPropsDims = useMemo(() => parseImageDimensions(width, height), [width, height]);

  useEffect(() => {
    if (validPropsDims && absoluteImageUrl) {
      cacheImageDimensions(absoluteImageUrl, validPropsDims.width, validPropsDims.height);
    }
  }, [absoluteImageUrl, validPropsDims]);

  const dims = validPropsDims ?? getCachedImageDimensions(absoluteImageUrl);
  const hasDimensions = dims != null;
  /** Height over width: `.chat-image-sized` reserves the box the image will fill from it. */
  const ratio = hasDimensions
    ? ({ '--chat-image-ratio': dims.height / dims.width } as CSSProperties)
    : undefined;
  const isPainted = loadedSrc === absoluteImageUrl || isImagePainted(absoluteImageUrl);
  const hasError = image.failed || (absoluteImageUrl.length > 0 && failedSrc === absoluteImageUrl);
  const showSkeleton = hasDimensions && !isPainted && !hasError;

  const handleLoad = useCallback(
    (event: React.SyntheticEvent<HTMLImageElement>) => {
      markImagePainted(absoluteImageUrl);
      cacheImageDimensions(
        absoluteImageUrl,
        event.currentTarget.naturalWidth,
        event.currentTarget.naturalHeight,
      );
      if (showSkeleton) {
        setLoadedSrc(absoluteImageUrl);
      }
    },
    [absoluteImageUrl, showSkeleton],
  );

  const handleError = useCallback(() => {
    if (fallbackPath && path !== fallbackPath) {
      setLostPath(path);
      return;
    }
    if (absoluteImageUrl) {
      setFailedSrc(absoluteImageUrl);
    }
  }, [absoluteImageUrl, fallbackPath, path]);

  if (hasError) {
    const label = altText?.trim();
    const unavailableText = localize('com_ui_image_unavailable');
    const downloadLabel = label
      ? `${localize('com_ui_download')} ${label}`
      : localize('com_ui_download');
    if (thumbnail) {
      const text = label ? `${label} — ${unavailableText}` : unavailableText;
      return (
        <div
          role="img"
          aria-label={text}
          title={text}
          data-testid="image-error-fallback"
          className="border-border-light bg-surface-secondary text-text-secondary flex h-18 w-24 items-center justify-center rounded-lg border"
        >
          <ImageOff className="size-5" aria-hidden="true" />
        </div>
      );
    }
    return (
      <div className={alignRight ? 'ms-auto' : undefined}>
        <div
          data-testid="image-error-fallback"
          className={cn(
            'border-border-light bg-surface-secondary text-text-secondary relative mt-1 flex w-full max-w-lg items-center justify-between gap-3 rounded-lg border px-4 py-3 text-sm',
            className,
          )}
        >
          <div
            role="img"
            aria-label={label ? `${label} — ${unavailableText}` : unavailableText}
            className="flex min-w-0 items-center gap-3"
          >
            <ImageOff className="size-5 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              {label && <div className="text-text-primary truncate font-medium">{label}</div>}
              <div className="text-text-secondary text-xs">{unavailableText}</div>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => void downloadImage()}
            aria-label={downloadLabel}
            className="shrink-0"
          >
            <ArrowDownToLine className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    );
  }

  /** A right-aligned image sits in a column that shrinks to its content, where a full-width frame
   *  is as wide as the picture inside: nothing until it loads, and in Safari nothing after that
   *  either, until something else lays the row out again. Its width comes from its size instead. */
  const sized = alignRight
    ? 'chat-image-sized chat-image-fit max-w-full'
    : 'chat-image-sized w-full';

  return (
    <div className={alignRight ? 'ms-auto max-w-full' : undefined}>
      <button
        ref={triggerRef}
        type="button"
        aria-label={localize('com_ui_view_image_in_dialog', {
          0: altText || localize('com_ui_image_preview'),
        })}
        aria-haspopup="dialog"
        onClick={() => setIsOpen(true)}
        className={cn(
          'border-border-light text-text-secondary-alt relative cursor-pointer overflow-hidden rounded-lg border',
          thumbnail
            ? 'hover:border-border-heavy block h-18 max-w-40 min-w-12 transition-colors'
            : 'mt-1 max-w-lg shadow-md transition-shadow',
          'focus-visible:ring-text-primary focus-visible:ring-offset-surface-primary focus:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-2',
          thumbnail && hasDimensions && 'aspect-[1/var(--chat-image-ratio)]',
          !thumbnail && (hasDimensions ? sized : 'w-fit'),
          className,
        )}
        style={ratio}
      >
        {showSkeleton && <Skeleton className="absolute inset-0" aria-hidden="true" />}
        <img
          alt={altText}
          src={image.url}
          onLoad={handleLoad}
          onError={handleError}
          className={cn(
            'relative block text-transparent',
            thumbnail && 'size-full object-cover object-top',
            !thumbnail &&
              (hasDimensions
                ? 'size-full object-contain'
                : cn('h-auto w-auto max-w-full', IMAGE_MAX_H)),
          )}
        />
      </button>
      <DialogImage
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        src={absoluteImageUrl}
        downloadImage={downloadImage}
        args={args}
        triggerRef={triggerRef}
        title={altText || undefined}
        fileId={fileId}
      />
    </div>
  );
};

export default Image;
