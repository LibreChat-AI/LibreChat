import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  cn,
  Chip,
  Button,
  Spinner,
  OGDialog,
  OGDialogClose,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { TChatProjectFile } from 'librechat-data-provider';
import type { RefObject } from 'react';
import FilePreviewDialog, {
  getDisplayType,
} from '~/components/Chat/Messages/Content/FilePreviewDialog';
import { formatProjectAddedDate } from './format';
import { restoreDialogFocus } from './focus';
import { formatFileSize } from '~/utils';
import { useLocalize } from '~/hooks';

type ProjectFileDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  file: TChatProjectFile | null;
  /** Left out for people who only view the project. */
  onRemove?: (fileId: string) => Promise<boolean>;
  isRemoving: boolean;
  triggerRef?: RefObject<HTMLElement | null>;
  fallbackTriggerRef?: RefObject<HTMLElement | null>;
};

/** File details dialog for an attached project file, with a nested remove confirmation. */
export default function ProjectFileDialog({
  open,
  onOpenChange,
  projectId,
  file,
  onRemove,
  isRemoving,
  triggerRef,
  fallbackTriggerRef,
}: ProjectFileDialogProps) {
  const localize = useLocalize();
  const { i18n } = useTranslation();
  const locale = i18n?.language || undefined;
  const [isConfirmOpen, setIsConfirmOpen] = useState(false);
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const removeButtonRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const removedRef = useRef(false);
  const goneRef = useRef(false);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      goneRef.current = false;
    } else {
      setIsConfirmOpen(false);
      setIsPreviewOpen(false);
      removedRef.current = false;
    }
  }, [open]);

  /** After a removal the file's row is about to leave the list, so focus goes to the fallback. */
  const focusRef = useMemo<RefObject<HTMLElement | null>>(
    () => ({
      get current() {
        return (goneRef.current ? fallbackTriggerRef : triggerRef)?.current ?? null;
      },
    }),
    [fallbackTriggerRef, triggerRef],
  );

  useEffect(() => {
    if (isConfirmOpen) {
      removedRef.current = false;
    } else {
      restoreFocusRef.current = false;
      return;
    }
    if (!isRemoving && restoreFocusRef.current) {
      restoreFocusRef.current = false;
      confirmRef.current?.focus();
    }
  }, [isConfirmOpen, isRemoving]);

  if (!file) {
    return null;
  }

  const displayName = file.filename ?? file.file_id;
  const typeLabel = getDisplayType(localize, file.type, file.filename);
  const sizeLabel = typeof file.bytes === 'number' ? formatFileSize(file.bytes) : null;
  const addedDate = formatProjectAddedDate(file.createdAt, locale);
  const isReady = file.availability === 'ready';
  const statusText = isReady
    ? localize('com_ui_project_file_ready')
    : localize('com_ui_project_file_unavailable');
  const removeLabel = localize('com_ui_remove');

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && (isRemoving || isConfirmOpen)) {
      return;
    }
    onOpenChange(nextOpen);
  };

  const handleConfirmRemove = async () => {
    if (isRemoving || !onRemove) {
      return;
    }
    restoreFocusRef.current = false;
    const removed = await onRemove(file.file_id);
    if (!mountedRef.current) {
      return;
    }
    if (removed) {
      removedRef.current = true;
      goneRef.current = true;
      setIsConfirmOpen(false);
      onOpenChange(false);
      return;
    }
    restoreFocusRef.current = true;
    if (confirmRef.current && !confirmRef.current.disabled) {
      restoreFocusRef.current = false;
      confirmRef.current.focus();
    }
  };

  return (
    <OGDialog open={open} onOpenChange={handleOpenChange} triggerRef={focusRef}>
      <OGDialogContent
        showCloseButton={true}
        className="w-11/12 max-w-md"
        onCloseAutoFocus={(event) =>
          restoreDialogFocus(event, { deleted: false, triggerRef: focusRef, fallbackTriggerRef })
        }
        onEscapeKeyDown={(event) => {
          if (isRemoving || isConfirmOpen) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isRemoving || isConfirmOpen) {
            event.preventDefault();
          }
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <OGDialogHeader>
          <OGDialogTitle dir="auto" className="me-6 truncate">
            {displayName}
          </OGDialogTitle>
        </OGDialogHeader>

        <dl className="flex flex-col gap-3 text-sm">
          <div className="flex items-center justify-between gap-4">
            <dt className="text-text-secondary">{localize('com_ui_project_file_type_label')}</dt>
            <dd className="text-text-primary text-end">{typeLabel}</dd>
          </div>
          {sizeLabel != null && (
            <div className="flex items-center justify-between gap-4">
              <dt className="text-text-secondary">{localize('com_ui_size')}</dt>
              <dd className="text-text-primary text-end tabular-nums">{sizeLabel}</dd>
            </div>
          )}
          {addedDate != null && (
            <div className="flex items-center justify-between gap-4">
              <dt className="text-text-secondary">{localize('com_ui_project_file_added_date')}</dt>
              <dd className="text-text-primary text-end tabular-nums">
                <time dateTime={addedDate.raw}>{addedDate.label}</time>
              </dd>
            </div>
          )}
          {file.addedBy && (
            <div className="flex items-center justify-between gap-4">
              <dt className="text-text-secondary">{localize('com_ui_project_file_adder')}</dt>
              <dd dir="auto" className="text-text-primary truncate text-end">
                {file.addedBy}
              </dd>
            </div>
          )}
          <div className="flex items-center justify-between gap-4">
            <dt className="text-text-secondary">{localize('com_ui_project_file_status_label')}</dt>
            <dd>
              <Chip tone={isReady ? 'success' : 'error'} size="sm" shape="round">
                {statusText}
              </Chip>
            </dd>
          </div>
        </dl>

        {isReady && (
          <>
            <Button
              ref={openButtonRef}
              type="button"
              variant="outline"
              onClick={() => setIsPreviewOpen(true)}
            >
              {localize('com_ui_project_file_open')}
            </Button>
            <FilePreviewDialog
              open={isPreviewOpen}
              onOpenChange={setIsPreviewOpen}
              fileName={displayName}
              fileId={file.file_id}
              fileType={file.type}
              fileSize={file.bytes}
              projectId={projectId}
              triggerRef={openButtonRef}
            />
          </>
        )}

        {onRemove && (
          <div className="flex items-center justify-between gap-4 pt-2">
            <span className="text-text-primary text-sm">
              {localize('com_ui_remove_from_project')}
            </span>
            <Button
              ref={removeButtonRef}
              type="button"
              variant="outline"
              disabled={isRemoving}
              onClick={() => setIsConfirmOpen(true)}
            >
              {removeLabel}
            </Button>
          </div>
        )}

        <OGDialog
          open={isConfirmOpen}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && isRemoving) {
              return;
            }
            setIsConfirmOpen(nextOpen);
          }}
          triggerRef={removeButtonRef}
        >
          <OGDialogContent
            role="alertdialog"
            showCloseButton={false}
            className="w-11/12 max-w-md"
            onEscapeKeyDown={(event) => {
              if (isRemoving) {
                event.preventDefault();
              }
            }}
            onInteractOutside={(event) => {
              if (isRemoving) {
                event.preventDefault();
              }
            }}
            onCloseAutoFocus={(event) => {
              if (removedRef.current || !removeButtonRef.current?.isConnected) {
                return;
              }
              event.preventDefault();
              removeButtonRef.current.focus();
            }}
            onClick={(event) => event.stopPropagation()}
          >
            <OGDialogHeader>
              <OGDialogTitle className="wrap-anywhere">
                {localize('com_ui_project_file_remove_title', { name: displayName })}
              </OGDialogTitle>
              <OGDialogDescription>
                {localize('com_ui_project_file_remove_body')}
              </OGDialogDescription>
            </OGDialogHeader>
            <OGDialogFooter>
              <OGDialogClose asChild>
                <Button
                  type="button"
                  variant="outline"
                  aria-label={localize('com_ui_cancel')}
                  disabled={isRemoving}
                >
                  {localize('com_ui_cancel')}
                </Button>
              </OGDialogClose>
              <Button
                ref={confirmRef}
                type="button"
                variant="destructive"
                disabled={isRemoving}
                aria-busy={isRemoving || undefined}
                aria-label={removeLabel}
                onClick={() => void handleConfirmRemove()}
              >
                <span className="inline-grid place-items-center">
                  <span
                    aria-hidden={isRemoving || undefined}
                    className={cn('col-start-1 row-start-1', isRemoving && 'opacity-0')}
                  >
                    {removeLabel}
                  </span>
                  {isRemoving && <Spinner size={16} className="col-start-1 row-start-1 size-4" />}
                </span>
              </Button>
            </OGDialogFooter>
          </OGDialogContent>
        </OGDialog>
      </OGDialogContent>
    </OGDialog>
  );
}
