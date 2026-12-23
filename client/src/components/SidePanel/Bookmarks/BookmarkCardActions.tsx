import { useState, useRef, useCallback } from 'react';
import { ArrowDown, ArrowUp, Pencil, Trash2 } from 'lucide-react';
import {
  Button,
  OGDialog,
  OGDialogTrigger,
  OGDialogTemplate,
  TooltipAnchor,
  useToastContext,
} from '@librechat/client';
import type { TConversationTag } from 'librechat-data-provider';
import { useDeleteConversationTagMutation } from '~/data-provider';
import { BookmarkEditDialog } from '~/components/Bookmarks';
import { NotificationSeverity } from '~/common';
import { rowActionSlotClasses } from '~/utils';
import { useLocalize } from '~/hooks';

interface BookmarkCardActionsProps {
  bookmark: TConversationTag;
  /** The keyboard route to what dragging does; absent where the bookmark cannot go further. */
  onMoveEarlier?: () => void;
  onMoveLater?: () => void;
  /** Hold the actions' width while hidden, as on a page tile, so revealing them on hover
   *  fades them in instead of pushing the text beside them. */
  pinned?: boolean;
  /** Describes the first action with how to move the bookmark, where no button does it. */
  hintId?: string;
}

export default function BookmarkCardActions({
  bookmark,
  onMoveEarlier,
  onMoveLater,
  pinned = false,
  hintId,
}: BookmarkCardActionsProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();

  const [editOpen, setEditOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const editTriggerRef = useRef<HTMLButtonElement>(null);
  const deleteTriggerRef = useRef<HTMLButtonElement>(null);

  const deleteBookmarkMutation = useDeleteConversationTagMutation({
    onSuccess: () => {
      showToast({
        message: localize('com_ui_bookmarks_delete_success'),
      });
      setDeleteOpen(false);
    },
    onError: () => {
      showToast({
        message: localize('com_ui_bookmarks_delete_error'),
        severity: NotificationSeverity.ERROR,
      });
    },
  });

  const confirmDelete = useCallback(async () => {
    await deleteBookmarkMutation.mutateAsync(bookmark.tag);
  }, [bookmark.tag, deleteBookmarkMutation]);

  return (
    <div className={rowActionSlotClasses({ open: pinned || editOpen || deleteOpen })}>
      {/* Move buttons: only where the bookmark can go that way, never greyed out. */}
      {onMoveEarlier != null && (
        <TooltipAnchor
          description={localize('com_ui_bookmarks_move_earlier')}
          side="top"
          render={
            <Button
              type="button"
              variant="row-action-reveal"
              size="icon-xs"
              data-action="earlier"
              aria-label={localize('com_ui_bookmarks_move_earlier')}
              onClick={onMoveEarlier}
            >
              <ArrowUp className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
      {onMoveLater != null && (
        <TooltipAnchor
          description={localize('com_ui_bookmarks_move_later')}
          side="top"
          render={
            <Button
              type="button"
              variant="row-action-reveal"
              size="icon-xs"
              data-action="later"
              aria-label={localize('com_ui_bookmarks_move_later')}
              onClick={onMoveLater}
            >
              <ArrowDown className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}

      {/* Edit button */}
      <BookmarkEditDialog
        context="BookmarkCardActions"
        bookmark={bookmark}
        open={editOpen}
        setOpen={setEditOpen}
        triggerRef={editTriggerRef}
      >
        <OGDialogTrigger asChild>
          <TooltipAnchor
            description={localize('com_ui_edit')}
            side="top"
            render={
              <Button
                ref={editTriggerRef}
                type="button"
                variant="row-action-reveal"
                size="icon-xs"
                data-open={editOpen || undefined}
                data-action="edit"
                aria-label={localize('com_ui_bookmarks_edit')}
                aria-describedby={hintId}
                onClick={() => setEditOpen(true)}
              >
                <Pencil className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        </OGDialogTrigger>
      </BookmarkEditDialog>

      {/* Delete button */}
      <OGDialog open={deleteOpen} onOpenChange={setDeleteOpen} triggerRef={deleteTriggerRef}>
        <OGDialogTrigger asChild>
          <TooltipAnchor
            description={localize('com_ui_delete')}
            side="top"
            render={
              <Button
                ref={deleteTriggerRef}
                type="button"
                variant="row-action-reveal"
                size="icon-xs"
                data-open={deleteOpen || undefined}
                data-action="delete"
                aria-label={localize('com_ui_bookmarks_delete')}
                onClick={() => setDeleteOpen(true)}
              >
                <Trash2 className="size-4" aria-hidden="true" />
              </Button>
            }
          />
        </OGDialogTrigger>
        <OGDialogTemplate
          showCloseButton={false}
          title={localize('com_ui_bookmarks_delete')}
          className="max-w-[28.125rem]"
          main={
            <p className="text-text-secondary text-start text-sm">
              {localize('com_ui_bookmark_delete_confirm')}{' '}
              {/* The name is the user's and can be one unbroken run of characters. It
                  wraps on its own spaces first and breaks inside a word only when a
                  run cannot fit, which also stops it setting the dialog's width. */}
              <strong className="wrap-anywhere">{bookmark.tag}</strong>
            </p>
          }
          selection={{
            selectHandler: confirmDelete,
            selectClasses:
              'bg-surface-destructive text-text-on-status duration-theme-fast transition-colors ease-out hover:bg-surface-destructive-hover motion-reduce:transition-none',
            selectText: localize('com_ui_delete'),
          }}
        />
      </OGDialog>
    </div>
  );
}
