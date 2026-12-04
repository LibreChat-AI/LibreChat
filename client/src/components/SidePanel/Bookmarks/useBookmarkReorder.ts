import { useRef } from 'react';
import { useDrag, useDrop } from 'react-dnd';
import { useToastContext } from '@librechat/client';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TConversationTag } from 'librechat-data-provider';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

const BOOKMARK_DRAG = 'bookmark';

interface DragItem {
  id: string;
  /** Saves the dragged bookmark at the place of the one it is dropped on. */
  commit: (toIndex: number) => void;
}

/**
 * Reordering for one bookmark, by drag and drop or by its move buttons. `rows` is the whole
 * ordered list, whatever a search shows of it, and `moveRow` reorders it on screen at once.
 *
 * The list only changes when the bookmark is dropped, so the item being dragged never leaves
 * the row it started in, which a virtualized list needs to keep the drag alive. The order is
 * saved with the position the server holds for the place it moves to, and the list is read
 * again afterwards so what is shown is what was stored.
 */
export default function useBookmarkReorder(
  bookmark: TConversationTag,
  rows: TConversationTag[],
  moveRow: (dragIndex: number, hoverIndex: number) => void,
) {
  const localize = useLocalize();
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
    onMoveEarlier: index > 0 ? () => move(index - 1) : undefined,
    onMoveLater: index >= 0 && index < rows.length - 1 ? () => move(index + 1) : undefined,
  };
}
