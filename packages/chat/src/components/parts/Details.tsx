import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { PanelLeftOpen, PanelLeftClose } from 'lucide';
import { cn, Button, MorphIcon, TooltipAnchor, useLocalize } from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';

/** The image window is z-250, so its tooltips have to sit above it. */
const TOOLTIP_Z_INDEX = 300;

const imageSizeCache = new Map<string, string>();

const formatFileSize = (bytes: number): string => {
  if (bytes === 0) return '0 Bytes';

  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
};

const getQualityStyles = (quality: string): string => {
  if (quality === 'high') {
    return 'bg-status-success-subtle text-status-success';
  }
  if (quality === 'low') {
    return 'bg-status-warning-subtle text-status-warning';
  }
  return 'bg-status-neutral-subtle text-status-neutral';
};

/** A file's size, asked without downloading it where the address allows. */
async function getImageSize(url: string): Promise<string | null> {
  const cached = imageSizeCache.get(url);
  if (cached) {
    return cached;
  }
  try {
    /* An address the page made itself holds the bytes already and answers no `HEAD`. */
    const local = url.startsWith('blob:') || url.startsWith('data:');
    const response = local ? null : await fetch(url, { method: 'HEAD' });
    const contentLength = response?.headers.get('Content-Length');
    const bytes = contentLength
      ? parseInt(contentLength, 10)
      : (await (await fetch(url)).blob()).size;
    const result = formatFileSize(bytes);
    imageSizeCache.set(url, result);
    return result;
  } catch (error) {
    console.error('Error getting image size:', error);
    return null;
  }
}

/** The corner button that shows and hides the panel. */
export function DetailsButton({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}): ReactElement {
  const localize = useLocalize();
  const label = open
    ? localize('com_ui_hide_image_details')
    : localize('com_ui_show_image_details');
  return (
    <TooltipAnchor
      zIndex={TOOLTIP_Z_INDEX}
      description={label}
      render={
        <Button
          type="button"
          onClick={() => onOpenChange(!open)}
          variant="floating"
          size="bare"
          className="h-10 w-10"
          aria-label={label}
        >
          <MorphIcon icon={open ? PanelLeftOpen : PanelLeftClose} className="size-5" />
        </Button>
      }
    />
  );
}

/** What made a picture: the prompt, the settings and the file's size. */
export function DetailsPanel({
  src,
  args,
  open,
  beside,
  onOpenChange,
  children,
}: {
  src?: string;
  args?: { prompt?: unknown; size?: unknown; quality?: unknown };
  open: boolean;
  /** Whether the panel takes its own room next to the picture instead of covering it. */
  beside: boolean;
  onOpenChange: (open: boolean) => void;
  children?: ReactNode;
}): ReactElement {
  const localize = useLocalize();
  const [read, setRead] = useState<{ src: string; size: string | null }>();
  const imageSize = read && read.src === src ? read.size : null;
  const [measured, setMeasured] = useState<{ src: string; size: string }>();
  const prompt = typeof args?.prompt === 'string' ? args.prompt : undefined;
  /* The picture's own size; what the tool was asked for only where that names one. */
  const asked =
    typeof args?.size === 'string' && /^\d+x\d+$/.test(args.size) ? args.size : undefined;
  const size = measured && measured.src === src ? measured.size : asked;
  const quality = typeof args?.quality === 'string' ? args.quality : undefined;

  useEffect(() => {
    if (!src) {
      return;
    }
    const picture = new Image();
    picture.onload = () => {
      if (picture.naturalWidth && picture.naturalHeight) {
        setMeasured({ src, size: `${picture.naturalWidth}x${picture.naturalHeight}` });
      }
    };
    picture.src = src;
    return () => {
      picture.onload = null;
    };
  }, [src]);

  useEffect(() => {
    if (!src) {
      return;
    }
    let cancelled = false;
    getImageSize(src).then((value) => {
      if (!cancelled) {
        setRead({ src, size: value });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [src]);

  return (
    <div
      data-side-panel
      className={cn(
        /* On a phone it takes the whole screen, so only its own close button shows. */
        'bg-surface-primary text-text-primary border-text-on-media/10 fixed inset-e-0 top-0 z-30 h-full w-80 max-w-full transform border-s transition-transform duration-300 motion-reduce:transition-none max-sm:w-full',
        open ? 'translate-x-0 shadow-2xl' : 'translate-x-full rtl:-translate-x-full',
      )}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="h-full overflow-y-auto p-6">
        <div className="mb-4 flex items-center justify-between">
          <h3 className="text-text-primary text-lg font-semibold">
            {localize('com_ui_image_details')}
          </h3>
          <Button
            onClick={() => onOpenChange(false)}
            variant="ghost"
            size="bare"
            className={beside ? 'hidden' : 'h-10 w-10'}
            aria-label={localize('com_ui_hide_image_details')}
          >
            <X className="size-5" aria-hidden="true" />
          </Button>
        </div>
        <div className="bg-border-medium mb-4 h-px"></div>

        <div className="space-y-6">
          {children}
          {/* Prompt Section */}
          <div>
            <h4 className="text-text-primary mb-2 text-sm font-medium">
              {localize('com_ui_prompt')}
            </h4>
            <div className="bg-surface-tertiary rounded-md p-3">
              <p className="text-text-primary text-sm leading-relaxed">
                {prompt || 'No prompt available'}
              </p>
            </div>
          </div>

          {/* Generation Settings */}
          <div>
            <h4 className="text-text-primary mb-3 text-sm font-medium">
              {localize('com_ui_generation_settings')}
            </h4>
            <div className="space-y-3">
              {size != null && (
                <div className="flex items-center justify-between">
                  <span className="text-text-primary text-sm">{localize('com_ui_size')}:</span>
                  <span className="text-text-primary text-sm font-medium">{size}</span>
                </div>
              )}
              <div className="flex items-center justify-between">
                <span className="text-text-primary text-sm">{localize('com_ui_quality')}:</span>
                <span
                  className={`rounded px-2 py-1 text-xs font-medium capitalize ${getQualityStyles(quality || '')}`}
                >
                  {quality || 'Standard'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-text-primary text-sm">{localize('com_ui_file_size')}:</span>
                <span className="text-text-primary text-sm font-medium">
                  {imageSize || 'Loading...'}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
