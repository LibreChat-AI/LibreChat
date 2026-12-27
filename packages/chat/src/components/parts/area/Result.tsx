import { useEffect, useRef, useState } from 'react';
import { cn, Radio, useLocalize } from '@librechat/client';
import { X, ArrowDownToLine, ImageOff } from 'lucide-react';
import type { ReactElement } from 'react';
import type { AreaResult } from '../../../core/area';
import { WINDOW, HEADER, STAGE, FOOTER, PICTURE, useStageFit } from './stage';
import { useMediaBase, useProtectedImage } from '../../../react/parts/media';
import { DetailsButton, DetailsPanel } from '../Details';
import { toAbsoluteFilePath } from '../../../core/media';
import { triggerDownload } from '../../../core/download';
import { Corner, EditButton } from './Corner';
import { useImageAreaOf } from './useArea';

/** A picture a new one was made from. */
export type AreaSource = { src?: string; name: string; args?: Record<string, unknown> };

/** The details panel of the image window, where it has one. */
export type AreaDetails = {
  open: boolean;
  beside: boolean;
  onOpenChange: (open: boolean) => void;
};

async function saveImage(url: string | undefined, name: string): Promise<void> {
  if (!url) {
    return;
  }
  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch image: ${response.status}`);
    }
    triggerDownload(URL.createObjectURL(await response.blob()), name);
  } catch (error) {
    console.error('Download failed:', error);
    triggerDownload(url, name);
  }
}

/** The new picture, with the one it was made from a switch away. */
export default function Result({
  source,
  result,
  details,
  onContinue,
  onClose,
  onResultError,
}: {
  source: AreaSource;
  result: AreaResult;
  details?: AreaDetails;
  /** Edits the picture currently shown (`'original'` or `'new'`). */
  onContinue: (version: 'original' | 'new') => void;
  onClose: () => void;
  /** Called if the newly created picture fails to load. */
  onResultError?: () => void;
}): ReactElement {
  const localize = useLocalize();
  const base = useMediaBase();
  const made = useProtectedImage(toAbsoluteFilePath(result.path, base));
  const supported = useImageAreaOf(result.fileId, null)?.supported === true;
  const [version, setVersion] = useState<'original' | 'new'>('new');
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const versionsRef = useRef<HTMLDivElement>(null);
  const isNew = version === 'new';
  const shown = isNew ? made.url : source.src;
  const name = isNew ? (result.filename ?? source.name) : source.name;
  const fit = useStageFit(shown);
  const beside = details?.beside === true;
  const newFailed = made.failed || (Boolean(made.url) && failedSrc === made.url);
  const originalFailed = Boolean(source.src) && failedSrc === source.src;
  const shownError = isNew ? newFailed : originalFailed;
  const unavailableText = localize('com_ui_image_unavailable');

  useEffect(() => {
    if (newFailed) {
      onResultError?.();
    }
  }, [newFailed, onResultError]);

  /* The control that had focus is gone with the state before. The version switch takes it, which
     opens no tooltip over itself. */
  useEffect(() => {
    versionsRef.current
      ?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
      ?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <div className={cn(WINDOW, 'text-text-primary')}>
        <div className={HEADER}>
          <Corner label={localize('com_ui_close')} onClick={onClose}>
            <X className="size-6" aria-hidden="true" />
          </Corner>
          <div
            className={cn(
              'flex items-center gap-2 transition-transform duration-300 motion-reduce:transition-none',
              beside && '-translate-x-80 rtl:translate-x-80',
            )}
          >
            {supported && !shownError && (
              <EditButton onClick={() => onContinue(isNew ? 'new' : 'original')} />
            )}
            <Corner label={localize('com_ui_download')} onClick={() => void saveImage(shown, name)}>
              <ArrowDownToLine className="size-5" aria-hidden="true" />
            </Corner>
            {details && <DetailsButton open={details.open} onOpenChange={details.onOpenChange} />}
          </div>
        </div>
        <span role="status" className="sr-only">
          {localize('com_ui_image_edited')}
        </span>
        <div
          className={cn(
            STAGE,
            'transition-transform duration-300 motion-reduce:transition-none',
            beside && 'max-w-[min(72rem,calc(100vw-22rem))] -translate-x-40 rtl:translate-x-40',
          )}
        >
          {shownError ? (
            <div
              role="img"
              aria-label={unavailableText}
              data-testid="result-image-error"
              className="border-border-light bg-surface-secondary text-text-secondary flex max-w-full flex-col items-center gap-2 rounded-xl border px-6 py-5 text-center text-sm shadow-lg sm:max-w-sm"
            >
              <ImageOff className="size-8" aria-hidden="true" />
              <span>{unavailableText}</span>
            </div>
          ) : (
            <img
              src={shown}
              alt={name}
              onLoad={fit.onLoad}
              onError={() => {
                if (shown) {
                  setFailedSrc(shown);
                }
              }}
              style={{ width: fit.width }}
              className={cn(
                'block max-h-[100cqh] min-h-px max-w-[100cqw] min-w-px object-contain',
                PICTURE,
              )}
            />
          )}
        </div>
        <div
          ref={versionsRef}
          className={cn(
            FOOTER,
            'items-center transition-transform duration-300 motion-reduce:transition-none',
            beside && '-translate-x-40 rtl:translate-x-40',
          )}
        >
          <Radio
            aria-label={localize('com_ui_area_versions')}
            value={version}
            onChange={(value) => setVersion(value === 'original' ? 'original' : 'new')}
            options={[
              { value: 'original', label: localize('com_ui_area_original') },
              { value: 'new', label: localize('com_ui_new') },
            ]}
          />
        </div>
      </div>
      {details && (
        <DetailsPanel
          src={shown}
          args={isNew ? result.args : source.args}
          open={details.open}
          beside={details.beside}
          onOpenChange={details.onOpenChange}
        />
      )}
    </>
  );
}
