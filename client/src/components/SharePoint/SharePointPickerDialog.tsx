import { useRef, useState, useEffect, useCallback } from 'react';
import { CircleAlert } from 'lucide-react';
import {
  Skeleton,
  OGDialog,
  OGDialogTitle,
  RetryableError,
  SharePointIcon,
  OGDialogContent,
} from '@librechat/client';
import type { ReactNode, RefObject } from 'react';
import type { SharePointFile } from '~/data-provider/Files/sharepoint';
import { useSharePointPicker, useLocalize } from '~/hooks';
import Retry from '~/components/Marketplace/Retry';
import { useLiveAnnouncer } from '~/Providers';
import { cn } from '~/utils';

interface SharePointPickerDialogProps {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onFilesSelected?: (files: SharePointFile[]) => void;
  disabled?: boolean;
  maxSelectionCount?: number;
  /** Takes focus when the dialog closes, where the control that opened it is gone by then. */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

/** One row of the file list in outline: checkbox, file icon, name, then the detail columns. */
function Row({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center gap-3 py-2.5">
      <Skeleton className="size-4 rounded" />
      <Skeleton className="size-7 rounded-lg" />
      {children}
      <div className="flex-1" />
      <Skeleton className="hidden h-3 w-16 sm:block" />
      <Skeleton className="hidden h-3 w-20 md:block" />
      <Skeleton className="hidden h-3 w-12 sm:block" />
    </div>
  );
}

/** The picker's own layout in outline, shown until SharePoint reports its page loaded. */
function Loading() {
  return (
    <div className="flex h-full min-h-0" aria-busy="true">
      <div className="hidden w-56 shrink-0 flex-col gap-3 px-5 pt-2 md:flex">
        <Skeleton className="mb-3 h-5 w-28" />
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-4 w-24" />
        <Skeleton className="mt-4 h-3 w-12" />
        <Skeleton className="h-4 w-28" />
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-4 w-24" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col px-5 pt-2">
        <div className="flex items-center justify-between gap-4 pb-4">
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-8 w-48 rounded-lg" />
        </div>
        <Row>
          <Skeleton className="h-4 w-40" />
        </Row>
        <Row>
          <Skeleton className="h-4 w-52" />
        </Row>
        <Row>
          <Skeleton className="h-4 w-36" />
        </Row>
        <Row>
          <Skeleton className="h-4 w-48" />
        </Row>
        <Row>
          <Skeleton className="h-4 w-32" />
        </Row>
        <Row>
          <Skeleton className="h-4 w-44" />
        </Row>
        <Row>
          <Skeleton className="h-4 w-28" />
        </Row>
      </div>
    </div>
  );
}

export default function SharePointPickerDialog({
  isOpen,
  onOpenChange,
  onFilesSelected,
  disabled = false,
  maxSelectionCount,
  returnFocusRef,
}: SharePointPickerDialogProps) {
  const localize = useLocalize();
  const { announcePolite } = useLiveAnnouncer();
  const contentRef = useRef<HTMLDivElement>(null);
  const [containerNode, setContainerNode] = useState<HTMLDivElement | null>(null);

  const { openSharePointPicker, closeSharePointPicker, cleanup, retry, status } =
    useSharePointPicker({
      containerNode,
      onFilesSelected: (files) => {
        handleOpenChange(false);
        announcePolite({
          message: localize('com_files_sharepoint_adding'),
          isStatus: true,
        });
        onFilesSelected?.(files);
      },
      disabled,
      onClose: () => handleOpenChange(false),
      maxSelectionCount,
    });
  const handleOpenChange = (open: boolean) => {
    if (!open) {
      closeSharePointPicker();
    }
    onOpenChange(open);
  };
  // Use callback ref to trigger SharePoint picker when container is attached
  const containerCallbackRef = useCallback((node: HTMLDivElement | null) => {
    setContainerNode(node);
  }, []);

  useEffect(() => {
    if (containerNode && isOpen) {
      openSharePointPicker();
    }
    return () => {
      if (!isOpen) {
        cleanup();
      }
    };
    // we need to run this effect only when the containerNode or isOpen changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerNode, isOpen]);

  const ready = status === 'ready';
  const forbidden = status === 'forbidden';
  const failed = status === 'error' || status === 'retrying' || forbidden;

  return (
    <OGDialog open={isOpen} onOpenChange={handleOpenChange}>
      <OGDialogContent
        ref={contentRef}
        focusOutline="hidden"
        className="flex h-[42.5rem] w-11/12 max-w-6xl flex-col gap-0 overflow-hidden"
        /* Nothing in the dialog takes focus until the picker has loaded and is handed it; the
           close button would otherwise open showing its focus ring. */
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (returnFocusRef?.current) {
            event.preventDefault();
            returnFocusRef.current.focus();
          }
        }}
      >
        <div className="flex shrink-0 items-center gap-2.5 pe-10 pb-4">
          <SharePointIcon className="size-5 shrink-0" aria-hidden="true" />
          <OGDialogTitle>{localize('com_files_sharepoint')}</OGDialogTitle>
        </div>
        <div className="relative min-h-0 flex-1">
          {/* The picker and its stand-in cross-fade. The layer coming in turns visible at once
              and fades its opacity, so the picker can take focus as soon as it is ready; the one
              going out keeps its visibility through the fade, then `invisible` keeps it out of
              the tab order and stops the skeleton's pulse. */}
          <div
            ref={containerCallbackRef}
            className={cn(
              'duration-theme-normal absolute inset-0 motion-reduce:transition-none',
              ready ? 'transition-opacity' : 'transition-overlay invisible opacity-0',
            )}
          />
          <div
            aria-hidden={ready || undefined}
            className={cn(
              'duration-theme-normal absolute inset-0 motion-reduce:transition-none',
              ready ? 'transition-overlay invisible opacity-0' : 'transition-opacity',
            )}
          >
            {failed ? (
              <div className="flex h-full flex-col items-center justify-center pb-24">
                <RetryableError
                  title={localize('com_files_sharepoint_error')}
                  detail={localize(
                    forbidden
                      ? 'com_files_sharepoint_error_permissions'
                      : 'com_files_sharepoint_error_detail',
                  )}
                  icon={CircleAlert}
                  autoRetry={false}
                  className="h-auto min-h-0"
                  labels={{
                    retry: localize('com_ui_retry'),
                    retrying: localize('com_ui_loading'),
                    countdown: () => '',
                  }}
                />
                {!forbidden && (
                  /* Up into the message's own bottom padding, a gap's width below the text. */
                  <div className="-mt-5">
                    <Retry onClick={retry} working={status === 'retrying'} />
                  </div>
                )}
              </div>
            ) : (
              <Loading />
            )}
          </div>
        </div>
      </OGDialogContent>
    </OGDialog>
  );
}
