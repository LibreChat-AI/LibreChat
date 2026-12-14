import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  cn,
  OGDialogTemplate,
  Label,
  Button,
  OGDialog,
  OGDialogTrigger,
  Spinner,
  InfoHoverCard,
  useToastContext,
} from '@librechat/client';
import { clearTTSCache, hasLegacyTTSCache, hasCachedTTSAudio } from '~/utils';
import { useLocalize } from '~/hooks';
import { ESide } from '~/common';

export const DeleteCache = ({ disabled = false }: { disabled?: boolean }) => {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [open, setOpen] = useState(false);
  const [isCacheEmpty, setIsCacheEmpty] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const pendingRef = useRef(false);
  const restoreFocusRef = useRef(false);

  const checkCache = useCallback(async () => {
    const empty = !hasCachedTTSAudio() && !(await hasLegacyTTSCache());
    if (mountedRef.current) {
      setIsCacheEmpty(empty);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    checkCache();
    return () => {
      mountedRef.current = false;
    };
  }, [checkCache]);

  useEffect(() => {
    if (!open) {
      restoreFocusRef.current = false;
      return;
    }
    if (!isLoading && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      confirmRef.current?.focus();
    }
  }, [isLoading, open]);

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && isLoading) {
      return;
    }
    setOpen(nextOpen);
  };

  const clearCache = useCallback(async () => {
    if (pendingRef.current) {
      return;
    }
    pendingRef.current = true;
    restoreFocusRef.current = false;
    setIsLoading(true);
    try {
      await clearTTSCache();
      /** A legacy delete that failed leaves the action available for another try. */
      await checkCache();
      if (mountedRef.current) {
        setOpen(false);
      }
    } catch {
      restoreFocusRef.current = true;
      showToast({
        message: localize('com_ui_clear_cache_error'),
        status: 'error',
      });
      if (mountedRef.current && confirmRef.current && !confirmRef.current.disabled) {
        restoreFocusRef.current = false;
        confirmRef.current.focus();
      }
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setIsLoading(false);
      }
    }
  }, [checkCache, localize, showToast]);

  const deleteLabel = localize('com_ui_delete');

  return (
    <div className="flex items-center justify-between">
      <div className="flex items-center gap-1.5">
        <Label variant="row" id="delete-cache-label">
          {localize('com_nav_delete_cache_storage')}
        </Label>
        <InfoHoverCard side={ESide.Top} text={localize('com_nav_delete_cache_storage_info')} />
      </div>
      <OGDialog open={open} onOpenChange={handleOpenChange}>
        <OGDialogTrigger asChild>
          <Button
            variant="destructive-soft"
            disabled={disabled || isCacheEmpty || isLoading}
            aria-labelledby="delete-cache-label"
          >
            {deleteLabel}
          </Button>
        </OGDialogTrigger>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_nav_confirm_clear')}
          className="max-w-[28.125rem] grid-cols-1"
          footerClassName="sm:flex-wrap"
          cancelDisabled={isLoading}
          onEscapeKeyDown={(event) => {
            if (isLoading) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (isLoading) {
              event.preventDefault();
            }
          }}
          main={
            <Label className="text-start text-sm font-medium">
              {localize('com_nav_clear_cache_confirm_message')}
            </Label>
          }
          selection={
            <Button
              ref={confirmRef}
              type="button"
              variant="destructive"
              onClick={clearCache}
              disabled={isLoading}
              aria-busy={isLoading || undefined}
              aria-label={deleteLabel}
            >
              <span className="inline-grid place-items-center">
                <span
                  aria-hidden={isLoading || undefined}
                  className={cn('col-start-1 row-start-1', isLoading && 'opacity-0')}
                >
                  {deleteLabel}
                </span>
                {isLoading && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
              </span>
            </Button>
          }
        />
      </OGDialog>
    </div>
  );
};
