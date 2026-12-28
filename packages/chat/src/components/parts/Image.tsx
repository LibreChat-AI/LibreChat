import React, { useState, useRef, useMemo, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { cn, Button, Skeleton, useLocalize } from '@librechat/client';
import { ArrowDownToLine, ImageOff, SlidersHorizontal } from 'lucide-react';
import { isImageWatermarkUserConfigurable, resolveSandboxFilename } from 'librechat-data-provider';
import type { TSavedImageWatermark } from 'librechat-data-provider';
import type { CSSProperties } from 'react';
import type { WatermarkState } from './watermark';
import {
  buildWatermarkState,
  isAiGeneratedImageAttachment,
  isLockedImageWatermark,
  isWatermarkEnabled,
  loadLabeledImageBlob,
  resolveWatermarkOptions,
  resolveWatermarkLabelText,
  useUpdateWatermark,
  useWatermark,
  watermarkAccessibleText,
} from './watermark';
import {
  isImagePainted,
  markImagePainted,
  resetImageCaches,
  cacheImageDimensions,
  parseImageDimensions,
  getCachedImageDimensions,
} from '../../core/dimensions';
import { useMediaBase, useProtectedImage } from '../../react/parts/media';
import { useMessagePartsHost } from '../../react/host';
import { toAbsoluteFilePath } from '../../core/media';
import WatermarkBadge from './WatermarkBadge';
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
  watermark?: TSavedImageWatermark | null;
  context?: string | null;
  fileType?: string;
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
  watermark,
  context,
  fileType,
}: ImageProps): React.JSX.Element => {
  const localize = useLocalize();
  const host = useMessagePartsHost();
  const { messageId, conversationId } = host.useMessage();
  const { isSharedConvo, shareId } = host.useShare();
  const generated = isAiGeneratedImageAttachment({ context, type: fileType });
  const watermarkConfig = useWatermark(generated);
  const { updateWatermark } = useUpdateWatermark(conversationId);
  const [localWatermark, setLocalWatermark] = useState<ImageProps['watermark']>(watermark);
  const { i18n } = useTranslation();
  const uiLanguage = i18n.resolvedLanguage || i18n.language || 'en';
  const [isOpen, setIsOpen] = useState(false);
  const [openDetails, setOpenDetails] = useState(false);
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

  useEffect(() => {
    setLocalWatermark(watermark);
  }, [watermark]);

  const labelVisible = generated && isWatermarkEnabled(localWatermark, watermarkConfig);
  const lockedLabeled = isLockedImageWatermark(generated, watermarkConfig);
  const discloseLabel = labelVisible || lockedLabeled;
  const resolvedLabel = useMemo(
    () => resolveWatermarkOptions(localWatermark, uiLanguage, watermarkConfig),
    [localWatermark, uiLanguage, watermarkConfig],
  );
  const labelText = resolveWatermarkLabelText(
    watermarkConfig,
    resolvedLabel.language,
    localize('com_ui_watermark'),
  );
  const accessibleLabel = watermarkAccessibleText(labelText, localize('com_ui_watermark'));
  const imageAlt = discloseLabel
    ? localize('com_ui_labeled_image_alt', { 0: altText, 1: accessibleLabel })
    : altText;
  const viewLabel = discloseLabel
    ? localize('com_ui_view_labeled_image_in_dialog', {
        0: altText || localize('com_ui_image_preview'),
        1: accessibleLabel,
      })
    : localize('com_ui_view_image_in_dialog', {
        0: altText || localize('com_ui_image_preview'),
      });
  const canEditWatermark = Boolean(
    generated &&
      watermarkConfig?.enabled === true &&
      isImageWatermarkUserConfigurable(watermarkConfig.userConfigurable) &&
      !isSharedConvo &&
      conversationId &&
      messageId &&
      fileId,
  );

  const downloadImage = useCallback(async () => {
    if (!absoluteImageUrl) {
      return;
    }
    try {
      if (discloseLabel && fileId) {
        const labeled = await loadLabeledImageBlob({
          fileId,
          shareId,
          color: resolvedLabel.color,
          size: resolvedLabel.size,
          position: resolvedLabel.position,
          language: resolvedLabel.language,
          download: true,
        });
        const url = window.URL.createObjectURL(labeled);
        const link = document.createElement('a');
        link.href = url;
        link.download = resolveSandboxFilename(altText || 'image.png', labeled.type);
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(url);
        return;
      }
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
      if (discloseLabel) {
        return;
      }
      const link = document.createElement('a');
      link.href = absoluteImageUrl;
      link.download = altText || 'image.png';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    }
  }, [
    absoluteImageUrl,
    altText,
    fileId,
    discloseLabel,
    resolvedLabel.color,
    resolvedLabel.language,
    resolvedLabel.position,
    resolvedLabel.size,
    shareId,
  ]);

  const handleWatermarkChange = useCallback(
    async (next: WatermarkState) => {
      if (!canEditWatermark || !fileId || !messageId) {
        return;
      }
      const previous = localWatermark;
      const saved = buildWatermarkState(next.enabled, next, uiLanguage, watermarkConfig);
      setLocalWatermark(saved);
      try {
        await updateWatermark({ messageId, fileId, watermark: saved });
      } catch {
        setLocalWatermark(previous);
      }
    },
    [
      canEditWatermark,
      fileId,
      localWatermark,
      messageId,
      uiLanguage,
      updateWatermark,
      watermarkConfig,
    ],
  );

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
        aria-label={viewLabel}
        aria-haspopup="dialog"
        onClick={() => {
          setOpenDetails(false);
          setIsOpen(true);
        }}
        className={cn(
          'border-border-light text-text-secondary-alt relative mt-1 max-w-lg cursor-pointer overflow-hidden rounded-lg border shadow-md transition-shadow',
          'focus-visible:ring-text-primary focus-visible:ring-offset-surface-primary focus:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-2',
          hasDimensions ? sized : 'w-fit',
          className,
        )}
        style={ratio}
      >
        {showSkeleton && <Skeleton className="absolute inset-0" aria-hidden="true" />}
        <img
          alt={imageAlt}
          src={image.url}
          onLoad={handleLoad}
          onError={handleError}
          className={cn(
            'relative block text-transparent',
            hasDimensions
              ? 'size-full object-contain'
              : cn('h-auto w-auto max-w-full', IMAGE_MAX_H),
          )}
        />
        {labelVisible && (
          <WatermarkBadge
            label={labelText}
            color={resolvedLabel.color}
            size={resolvedLabel.size}
            position={resolvedLabel.position}
          />
        )}
      </button>
      {canEditWatermark && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="mt-1 shrink-0"
          aria-label={localize('com_ui_watermark_settings')}
          onClick={() => {
            setOpenDetails(true);
            setIsOpen(true);
          }}
        >
          <SlidersHorizontal className="size-5" aria-hidden="true" />
        </Button>
      )}
      <DialogImage
        isOpen={isOpen}
        onOpenChange={(open) => {
          setIsOpen(open);
          if (!open) {
            setOpenDetails(false);
          }
        }}
        src={absoluteImageUrl}
        downloadImage={downloadImage}
        args={args}
        triggerRef={triggerRef}
        title={lockedLabeled ? imageAlt : altText || undefined}
        fileId={fileId}
        watermark={localWatermark}
        watermarkConfig={watermarkConfig}
        uiLanguage={uiLanguage}
        showWatermarkControls={
          generated &&
          watermarkConfig?.enabled === true &&
          isImageWatermarkUserConfigurable(watermarkConfig.userConfigurable)
        }
        canEditWatermark={canEditWatermark}
        onWatermarkChange={handleWatermarkChange}
        labelText={labelText}
        labelColor={resolvedLabel.color}
        labelSize={resolvedLabel.size}
        labelPosition={resolvedLabel.position}
        showOverlay={labelVisible}
        openDetails={openDetails}
      />
    </div>
  );
};

export default Image;
