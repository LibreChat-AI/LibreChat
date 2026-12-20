import { useState, useCallback, useRef } from 'react';
import { apiBaseUrl } from 'librechat-data-provider';
import { ImageOff, Maximize2, X } from 'lucide-react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import {
  cn,
  Button,
  Dialog,
  useLocalize,
  useDialogEscape,
  usePortalContainer,
} from '@librechat/client';
import type { FileSources } from 'librechat-data-provider';
import { toAbsoluteFilePath } from '../../../core/media';
import ProgressCircle from './ProgressCircle';
import SourceIcon from './SourceIcon';

const ImagePreview = ({
  imageBase64,
  url,
  progress = 1,
  className = '',
  source,
  alt = 'Preview image',
}: {
  imageBase64?: string;
  url?: string;
  progress?: number;
  className?: string;
  source?: FileSources;
  alt?: string;
}): React.JSX.Element | null => {
  const localize = useLocalize();
  const portals = usePortalContainer();
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [thumbFailedSrc, setThumbFailedSrc] = useState<string | null>(null);
  const [modalFailedSrc, setModalFailedSrc] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const openModal = useCallback(() => {
    setModalFailedSrc(null);
    setIsModalOpen(true);
  }, []);

  const handleOpenChange = useCallback((open: boolean) => {
    setIsModalOpen(open);
    if (!open && triggerRef.current) {
      requestAnimationFrame(() => {
        triggerRef.current?.focus({ preventScroll: true });
      });
    }
  }, []);

  const closeModal = useCallback(() => {
    handleOpenChange(false);
  }, [handleOpenChange]);

  const { composedRef: dialogContentRef, handleEscapeKeyDown } = useDialogEscape({
    onClose: closeModal,
  });

  // Handle click on background areas to close (only if clicking the overlay/content directly)
  const handleBackgroundClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.target === e.currentTarget) {
        handleOpenChange(false);
      }
    },
    [handleOpenChange],
  );

  const imageUrl = imageBase64 ?? toAbsoluteFilePath(url ?? '', apiBaseUrl());

  const handleThumbError = useCallback(() => {
    if (imageUrl) {
      setThumbFailedSrc(imageUrl);
    }
  }, [imageUrl]);

  const handleModalError = useCallback(() => {
    if (imageUrl) {
      setModalFailedSrc(imageUrl);
    }
  }, [imageUrl]);

  const handleModalLoad = useCallback(() => {
    setThumbFailedSrc(null);
    setModalFailedSrc(null);
  }, []);

  if (imageUrl.length === 0) {
    return null;
  }

  const hasThumbError = thumbFailedSrc === imageUrl;
  const hasModalError = modalFailedSrc === imageUrl;
  const radius = 55;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - progress * circumference;
  /** Keyboard users need the same expand affordance the pointer gets on hover. */
  const showExpandAffordance = isHovered || isFocused;
  const unavailableText = localize('com_ui_image_unavailable');

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={cn(
          'relative size-14 overflow-hidden rounded-xl transition-shadow',
          'focus-visible:ring-text-primary focus-visible:ring-offset-surface-primary focus:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-2',
          className,
        )}
        aria-label={`View ${alt} in full size`}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          openModal();
        }}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        onFocus={() => setIsFocused(true)}
        onBlur={() => setIsFocused(false)}
      >
        {hasThumbError ? (
          <span className="bg-surface-secondary text-text-secondary absolute inset-0 flex items-center justify-center">
            <ImageOff className="size-5" aria-hidden="true" />
          </span>
        ) : (
          <img
            src={imageUrl}
            alt=""
            draggable={false}
            onError={handleThumbError}
            className="absolute inset-0 size-full object-cover object-center"
          />
        )}
        {progress < 1 ? (
          <ProgressCircle
            circumference={circumference}
            offset={offset}
            aria-label={`Loading progress: ${Math.round(progress * 100)}%`}
          />
        ) : (
          <div
            className={cn(
              'absolute inset-0 flex transform-gpu cursor-pointer items-center justify-center rounded-xl transition-opacity duration-200 ease-in-out motion-reduce:transition-none',
              showExpandAffordance ? 'bg-surface-media-overlay/20 opacity-100' : 'opacity-0',
            )}
            aria-hidden="true"
          >
            <Maximize2
              className={cn(
                'text-text-on-media size-5 transform-gpu drop-shadow-lg transition-transform duration-200 motion-reduce:transition-none',
                showExpandAffordance ? 'scale-110' : '',
              )}
            />
          </div>
        )}
        <SourceIcon source={source} aria-label={source ? `Source: ${source}` : undefined} />
      </button>

      <Dialog open={isModalOpen} onOpenChange={handleOpenChange}>
        <DialogPrimitive.Portal container={portals}>
          <DialogPrimitive.Overlay
            className="bg-surface-media-overlay/90 motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out fixed inset-0 z-[250] data-[state=closed]:pointer-events-none! motion-safe:ease-(--resize-ease) motion-safe:data-[state=closed]:duration-150 motion-safe:data-[state=open]:duration-200 motion-reduce:animate-none"
            onClick={handleBackgroundClick}
          />
          <DialogPrimitive.Content
            ref={dialogContentRef}
            onEscapeKeyDown={handleEscapeKeyDown}
            aria-describedby={undefined}
            className="motion-safe:data-[state=closed]:fade-out-0 motion-safe:data-[state=open]:fade-in-0 motion-safe:data-[state=open]:animate-in motion-safe:data-[state=closed]:animate-out fixed inset-0 z-[250] flex items-center justify-center outline-hidden data-[state=closed]:pointer-events-none! motion-safe:ease-(--resize-ease) motion-safe:data-[state=closed]:duration-150 motion-safe:data-[state=open]:duration-200 motion-reduce:animate-none"
            onOpenAutoFocus={(e) => {
              e.preventDefault();
              closeButtonRef.current?.focus();
            }}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              triggerRef.current?.focus({ preventScroll: true });
            }}
            onPointerDownOutside={(e) => e.preventDefault()}
            onClick={handleBackgroundClick}
          >
            <DialogPrimitive.Title className="sr-only">{alt}</DialogPrimitive.Title>
            {/* Close button */}
            <Button
              ref={closeButtonRef}
              onClick={() => handleOpenChange(false)}
              variant="media"
              size="icon"
              className="absolute inset-e-4 top-4 z-20"
              aria-label={localize('com_ui_close')}
            >
              <X className="size-5" aria-hidden="true" />
            </Button>

            {/* Image container */}
            <div onClick={(e) => e.stopPropagation()}>
              {hasModalError ? (
                <div
                  role="img"
                  aria-label={`${alt} — ${unavailableText}`}
                  data-testid="image-preview-error"
                  className="border-border-light bg-surface-secondary text-text-secondary flex max-w-sm flex-col items-center gap-2 rounded-xl border px-6 py-5 text-center text-sm shadow-lg"
                >
                  <ImageOff className="size-8" aria-hidden="true" />
                  <span className="text-text-primary max-w-full truncate font-medium">{alt}</span>
                  <span>{unavailableText}</span>
                </div>
              ) : (
                <img
                  ref={imageRef}
                  src={imageUrl}
                  alt={alt}
                  onLoad={handleModalLoad}
                  onError={handleModalError}
                  className="max-h-[85vh] max-w-[90vw] object-contain"
                  draggable={false}
                />
              )}
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </Dialog>
    </>
  );
};

export default ImagePreview;
