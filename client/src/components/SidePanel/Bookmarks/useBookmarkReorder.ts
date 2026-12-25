import { useLayoutEffect, useRef } from 'react';
import { useDrag, useDrop } from 'react-dnd';
import type { TConversationTag } from 'librechat-data-provider';
import type { BookmarkMoves } from './useBookmarkMoves';
import { useLiveAnnouncer } from '~/Providers';
import { useLocalize } from '~/hooks';

const BOOKMARK_DRAG = 'bookmark';

interface DragItem {
  id: string;
  /** Moves the dragged bookmark to the place of the one it is dropped on. */
  drop: (toIndex: number) => void;
}

export interface BookmarkOrder extends BookmarkMoves {
  /** The bookmarks a search leaves in the list, or all of them. */
  shown: TConversationTag[];
}

/**
 * Reordering for one bookmark, by drag and drop, its menu, its move buttons or the keyboard.
 *
 * The list only changes when the bookmark is dropped, so the item being dragged never leaves
 * the row it started in, which a virtualized list needs to keep the drag alive.
 *
 * A step made from a control says the new place aloud and keeps focus on that control.
 */
export default function useBookmarkReorder(
  bookmark: TConversationTag,
  { rows, shown, move, pending }: BookmarkOrder,
) {
  const localize = useLocalize();
  const { announcePolite } = useLiveAnnouncer();
  const ref = useRef<HTMLDivElement>(null);
  const index = rows.findIndex((row) => row._id === bookmark._id);

  /** Moves the bookmark to `toIndex` and focuses its control named `action` there. */
  const step = (toIndex: number, action?: string) => {
    pending.current = { id: bookmark._id, index: toIndex, action };
    move(bookmark._id, toIndex);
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
    drop: (item) => item.drop(index),
    collect: (monitor) => ({ isOver: monitor.isOver() && monitor.canDrop() }),
    canDrop: (item) => item.id !== bookmark._id,
  });

  const [{ isDragging }, drag] = useDrag<DragItem, void, { isDragging: boolean }>({
    type: BOOKMARK_DRAG,
    item: {
      id: bookmark._id,
      drop: (toIndex) => {
        /* Pressing the grip to drag it gave it focus, which the row it moves to would lose. */
        const active = document.activeElement;
        if (active instanceof HTMLElement && ref.current?.contains(active)) {
          pending.current = { id: bookmark._id, index: toIndex, action: active.dataset.action };
        }
        move(bookmark._id, toIndex);
      },
    },
    collect: (monitor) => ({ isDragging: monitor.isDragging() }),
  });

  drag(drop(ref));

  /* One step passes the neighbour on screen, which a search can put several places away. */
  const at = shown.findIndex((row) => row._id === bookmark._id);
  const placeOf = (neighbour?: TConversationTag) =>
    neighbour && rows.findIndex((row) => row._id === neighbour._id);

  return {
    ref,
    step,
    isOver,
    isDragging,
    /** The places the bookmark can go to, each left out where there is no such move. */
    places: {
      earlier: placeOf(shown[at - 1]),
      later: placeOf(shown[at + 1]),
      first: index > 0 ? 0 : undefined,
      last: index < rows.length - 1 ? rows.length - 1 : undefined,
    },
  };
}
