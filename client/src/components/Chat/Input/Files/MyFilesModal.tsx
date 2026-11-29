import { useCallback, useContext, useRef, useState } from 'react';
import * as Toast from '@radix-ui/react-toast';
import { dataService, FileContext } from 'librechat-data-provider';
import {
  Alert,
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
  ToastViewport,
} from '@librechat/client';
import type { TFile } from 'librechat-data-provider';
import type { OnTrashed } from '~/hooks/Files/useDeleteFilesFromTable';
import type { RestoreAttachments } from '~/hooks/Files/useDraftUndo';
import { DraftUndoContext } from '~/hooks/Files/useDraftUndo';
import useFileTrash from '~/hooks/Files/useFileTrash';
import { useGetFiles } from '~/data-provider';
import { useLocalize } from '~/hooks';
import { displayName } from './name';
import { DataTable } from './Table';
import Trash from './Trash';

export function MyFilesModal({
  open,
  onOpenChange,
  triggerRef,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: React.RefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const [trash, setTrash] = useState(false);
  const [offer, setOffer] = useState<{
    ids: string[];
    restore?: RestoreAttachments;
    retry: boolean;
  }>();
  const undo = useFileTrash('restoreFile');
  const capture = useContext(DraftUndoContext);
  const onTrashed: OnTrashed = (ids, restore) => {
    undo.reset();
    setOffer({ ids, restore, retry: false });
  };
  async function restoreFiles() {
    if (!offer || undo.isLoading) return;
    let failed = offer.ids;
    try {
      const result = await undo.mutateAsync(offer.ids);
      failed = result.failed;
      offer.restore?.(result.changed);
      if (offer.retry && failed.length) {
        // A previous restore can have committed before its response was lost.
        const active = new Set((await dataService.getFiles()).map((file) => file.file_id));
        offer.restore?.(failed.filter((id) => active.has(id)));
        failed = failed.filter((id) => !active.has(id));
      }
    } catch {
      // Keep the original IDs when the restore request has no response.
    } finally {
      setOffer((current) => {
        if (current !== offer) return current;
        return failed.length ? { ...offer, ids: failed, retry: true } : undefined;
      });
    }
  }
  const returnFocusRef = useRef<HTMLElement | null>(null);

  const title = useRef<HTMLHeadingElement>(null);
  const captureReturnFocus = useCallback(
    (event: Event) => {
      const activeElement = document.activeElement;
      const canRestoreShortcutFocus =
        activeElement instanceof HTMLElement &&
        activeElement !== document.body &&
        activeElement.isConnected &&
        activeElement.closest('[inert]') == null &&
        activeElement.closest('[role="menu"]') == null;
      returnFocusRef.current = canRestoreShortcutFocus
        ? activeElement
        : (triggerRef?.current ?? null);
      const target = window.matchMedia('(max-width: 639px)').matches
        ? title.current
        : (title.current?.closest('[role="dialog"]')?.querySelector<HTMLElement>('#files-filter') ??
          title.current);
      if (target) {
        event.preventDefault();
        target.focus();
      }
    },
    [triggerRef],
  );

  const {
    data: files,
    isError,
    refetch,
  } = useGetFiles<TFile[]>({
    select: (files) =>
      files.map((file) => ({
        ...file,
        filename: displayName(file, localize('com_files_unnamed')),
        context: file.context ?? FileContext.unknown,
      })),
  });

  return (
    <OGDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setOffer(undefined);
          setTrash(false);
          undo.reset();
        }
        onOpenChange(next);
      }}
      triggerRef={returnFocusRef}
    >
      <OGDialogContent
        title={localize('com_nav_my_files')}
        onOpenAutoFocus={captureReturnFocus}
        className="text-text-primary flex h-[84dvh] max-h-[84dvh] w-11/12 max-w-4xl flex-col overflow-hidden shadow-2xl"
      >
        <OGDialogHeader>
          <OGDialogTitle tabIndex={-1} ref={title}>
            {localize('com_nav_my_files')}
          </OGDialogTitle>
          {!trash && files && (
            <p className="text-text-secondary text-sm">
              {localize('com_files_total', { count: files.length })}
            </p>
          )}
        </OGDialogHeader>
        <div role="group" aria-label={localize('com_nav_my_files')} className="flex gap-2">
          <Button
            variant={trash ? 'ghost' : 'outline'}
            aria-pressed={!trash}
            onClick={() => setTrash(false)}
          >
            {localize('com_nav_my_files')}
          </Button>
          <Button
            variant={trash ? 'outline' : 'ghost'}
            aria-pressed={trash}
            onClick={() => setTrash(true)}
          >
            {localize('com_files_trash')}
          </Button>
        </div>
        {trash && <Trash />}
        {!trash && files && <DataTable data={files} onTrashed={onTrashed} capture={capture} />}
        <Toast.Provider>
          {offer && !offer.retry && (
            <Toast.Root
              key={offer.ids.join(':')}
              defaultOpen
              duration={10000}
              onOpenChange={(next) => {
                if (!next && !undo.isLoading) setOffer(undefined);
              }}
              className="bg-surface-primary border-border-light pointer-events-auto flex items-center gap-2 rounded-lg border p-2 shadow-lg"
            >
              <Toast.Description>
                {localize('com_files_trashed', { count: offer.ids.length })}
              </Toast.Description>
              <Toast.Action altText={localize('com_files_undo')} asChild>
                <Button
                  variant="outline"
                  disabled={undo.isLoading}
                  onClick={(event) => {
                    event.preventDefault();
                    void restoreFiles();
                  }}
                >
                  {localize('com_files_undo')}
                </Button>
              </Toast.Action>
            </Toast.Root>
          )}
          <ToastViewport className="absolute inset-x-2 top-auto bottom-2" />
        </Toast.Provider>
        {offer?.retry && (
          <Alert variant="error">
            {localize('com_files_trash_change_error')}
            <Button variant="outline" disabled={undo.isLoading} onClick={() => void restoreFiles()}>
              {localize('com_ui_retry')}
            </Button>
          </Alert>
        )}
        {!trash && !files && isError && (
          <Alert variant="error">
            {localize('com_files_load_error')}
            <Button variant="outline" onClick={() => void refetch()}>
              {localize('com_ui_retry')}
            </Button>
          </Alert>
        )}
        {!trash && !files && !isError && <p role="status">{localize('com_ui_loading')}</p>}
      </OGDialogContent>
    </OGDialog>
  );
}
