import { useLayoutEffect, useRef } from 'react';
import { useDrag, useDrop } from 'react-dnd';
import { useToastContext } from '@librechat/client';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TConversationTag } from 'librechat-data-provider';
import type { MutableRefObject } from 'react';
import { NotificationSeverity } from '~/common';
import { useLiveAnnouncer } from '~/Providers';
import { useLocalize } from '~/hooks';

const BOOKMARK_DRAG = 'bookmark';

interface DragItem {
  id: string;
  /** Saves the dragged bookmark at the place of the one it is dropped on. */
  commit: (toIndex: number) => void;
}

/** The control to focus again once its bookmark has moved, and the place it moves to. */
export interface PendingFocus {
  id: string;
  index: number;
  action?: string;
}

/**
 * Reordering for one bookmark, by drag and drop or by its move buttons. `rows` is the whole
 * ordered list, whatever a search shows of it, and `moveRow` reorders it on screen at once.
 *
 * The list only changes when the bookmark is dropped, so the item being dragged never leaves
 * the row it started in, which a virtualized list needs to keep the drag alive. The order is
 * saved with the position the server holds for the place it moves to, and the list is read
 * again afterwards so what is shown is what was stored.
 *
 * A step made from a control says the new place aloud and keeps focus on that control. The grid
 * can mount the bookmark anew in the row it moves to, so `pending`, which the list holds, tells
 * the new one what to focus.
 */
export default function useBookmarkReorder(
  bookmark: TConversationTag,
  rows: TConversationTag[],
  moveRow: (dragIndex: number, hoverIndex: number) => void,
  pending: MutableRefObject<PendingFocus | null>,
) {
  const localize = useLocalize();
  const { announcePolite } = useLiveAnnouncer();
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  const ref = useRef<HTMLDivElement>(null);
  const index = rows.findIndex((row) => row._id === bookmark._id);

  const { mutate } = useMutation(
    (position: number) =>
      dataService.updateConversationTag(bookmark.tag, { ...bookmark, position }),
    {
      onSuccess: () => {
        showToast({
          message: localize('com_ui_bookmarks_update_success'),
          severity: NotificationSeverity.SUCCESS,
        });
      },
      onError: () => {
        showToast({
          message: localize('com_ui_bookmarks_update_error'),
          severity: NotificationSeverity.ERROR,
        });
      },
      onSettled: () => queryClient.invalidateQueries([QueryKeys.conversationTags]),
    },
  );

  const move = (toIndex: number) => {
    const target = rows[toIndex];
    if (target == null || toIndex === index) {
      return;
    }
    moveRow(index, toIndex);
    mutate(target.position);
  };

  const step = (toIndex: number) => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && ref.current?.contains(active)) {
      pending.current = { id: bookmark._id, index: toIndex, action: active.dataset.action };
    }
    move(toIndex);
    announcePolite({
      message: localize('com_ui_moved_to_position', { 0: `${toIndex + 1}`, 1: `${rows.length}` }),
      isStatus: true,
    });
  };

  useLayoutEffect(() => {
    const target = pending.current;
    if (target == null || target.id !== bookmark._id || target.index !== index) {
      return;
    }
    pending.current = null;
    /* At either end of the list the move button just pressed is gone; the next one stands in. */
    const button =
      ref.current?.querySelector<HTMLElement>(`[data-action="${target.action}"]`) ??
      ref.current?.querySelector<HTMLElement>('[data-action]');
    button?.focus();
  }, [bookmark._id, index, pending]);

  const [{ isOver }, drop] = useDrop<DragItem, void, { isOver: boolean }>({
    accept: BOOKMARK_DRAG,
    drop: (item) => item.commit(index),
    collect: (monitor) => ({ isOver: monitor.isOver() && monitor.canDrop() }),
    canDrop: (item) => item.id !== bookmark._id,
  });

  const [{ isDragging }, drag] = useDrag<DragItem, void, { isDragging: boolean }>({
    type: BOOKMARK_DRAG,
    item: { id: bookmark._id, commit: move },
    collect: (monitor) => ({ isDragging: monitor.isDragging() }),
  });

  drag(drop(ref));

  return {
    ref,
    isOver,
    isDragging,
    onMoveEarlier: index > 0 ? () => step(index - 1) : undefined,
    onMoveLater: index >= 0 && index < rows.length - 1 ? () => step(index + 1) : undefined,
  };
}
