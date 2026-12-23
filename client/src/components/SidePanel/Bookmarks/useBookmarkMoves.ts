import { useEffect, useState } from 'react';
import { useToastContext } from '@librechat/client';
import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { TConversationTag } from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import type { MutableRefObject } from 'react';
import { orderConversationTags, updateConversationTag } from '~/utils/conversationTags';
import { NotificationSeverity } from '~/common';
import { useLocalize } from '~/hooks';

/** The control to focus again once its bookmark has moved, and the place it moves to. */
export interface PendingFocus {
  id: string;
  index: number;
  action?: string;
}

export interface BookmarkMoves {
  /** Every bookmark in the order on screen, whatever a search shows of it. */
  rows: TConversationTag[];
  /** Moves a bookmark to the place of the one at `toIndex`, on screen at once. */
  move: (id: string, toIndex: number) => void;
  /** A moved bookmark is mounted anew in its new row, so this tells that row what to focus. */
  pending: MutableRefObject<PendingFocus | null>;
}

interface MoveQueue {
  tail: Promise<void>;
  /** How many moves are not saved yet. */
  waiting: number;
  failed: boolean;
  /** The order without the moves that are not saved yet, and the one with them. */
  saved: TConversationTag[];
  shown: TConversationTag[];
  views: Set<(rows: TConversationTag[]) => void>;
  pending: BookmarkMoves['pending'];
}

/** Kept with the query client, so a panel reopened while moves are being saved joins them. */
const queues = new WeakMap<QueryClient, MoveQueue>();

function queueOf(client: QueryClient): MoveQueue {
  const existing = queues.get(client);
  if (existing) {
    return existing;
  }
  const queue: MoveQueue = {
    tail: Promise.resolve(),
    waiting: 0,
    failed: false,
    saved: [],
    shown: [],
    views: new Set(),
    pending: { current: null },
  };
  queues.set(client, queue);
  return queue;
}

function show(queue: MoveQueue, rows: TConversationTag[]) {
  queue.shown = rows;
  queue.views.forEach((view) => view(rows));
}

/** The bookmark whose control, or whose open menu, has focus. */
function focusedControl(): { id?: string; action?: string } {
  const active = document.activeElement;
  const opener = active?.closest('[role="menu"]')?.getAttribute('aria-labelledby');
  const control = opener ? document.getElementById(opener) : active;
  return {
    id: control?.closest<HTMLElement>('[data-bookmark]')?.dataset.bookmark,
    action: control?.closest<HTMLElement>('[data-action]')?.dataset.action,
  };
}

/**
 * The order of the bookmarks and the moves that change it.
 *
 * A move shows at once and is saved with the position stored for the place it goes to. The server
 * renumbers the bookmarks in between, so moves made in quick succession are saved one after the
 * other, and the list is read again after the last. When one fails, it and those made on top of
 * it are taken back.
 */
export default function useBookmarkMoves(bookmarks: TConversationTag[]): BookmarkMoves {
  const localize = useLocalize();
  const queryClient = useQueryClient();
  const { showToast } = useToastContext();
  const queue = queueOf(queryClient);
  const [rows, setRows] = useState(() => (queue.waiting > 0 ? queue.shown : []));

  useEffect(() => {
    queue.views.add(setRows);
    return () => {
      queue.views.delete(setRows);
    };
  }, [queue]);

  useEffect(() => {
    /* A read made between two moves would undo the ones still waiting. The last one reads again. */
    if (queue.waiting > 0) {
      return;
    }
    queue.saved = orderConversationTags(bookmarks);
    show(queue, queue.saved);
  }, [bookmarks, queue]);

  /* Only the position is sent, under the name the bookmark has by then: it can be edited while
     its move waits. */
  const { mutateAsync } = useMutation(({ _id, tag, position }: TConversationTag) => {
    const tags = queryClient.getQueryData<TConversationTag[]>([QueryKeys.conversationTags]);
    const current = tags?.find((item) => item._id === _id);
    return dataService.updateConversationTag(current?.tag ?? tag, { position });
  });

  const save = async (bookmark: TConversationTag, next: TConversationTag[]) => {
    if (!queue.failed) {
      try {
        await mutateAsync(bookmark);
        queue.saved = next;
      } catch {
        queue.failed = true;
        const { id, action } = focusedControl();
        const index = queue.saved.findIndex((row) => row._id === id);
        if (id != null && queue.shown[index]?._id !== id) {
          queue.pending.current = { id, index, action };
        }
        show(queue, queue.saved);
      }
    }
    queue.waiting -= 1;
    if (queue.waiting > 0) {
      return;
    }
    showToast(
      queue.failed
        ? {
            message: localize('com_ui_bookmarks_move_error'),
            severity: NotificationSeverity.ERROR,
          }
        : {
            message: localize('com_ui_bookmarks_update_success'),
            severity: NotificationSeverity.SUCCESS,
          },
    );
    queue.failed = false;
    /* The list takes the places that were saved, and the panel whatever else changed in the list
       while it waited: a rename, or a bookmark added or deleted. */
    const positions = new Map(queue.saved.map((row) => [row._id, row.position]));
    const tags = queryClient.setQueryData<TConversationTag[]>(
      [QueryKeys.conversationTags],
      (current) =>
        current?.map((tag) => ({ ...tag, position: positions.get(tag._id) ?? tag.position })),
    );
    if (tags) {
      queue.saved = orderConversationTags(tags);
      show(queue, queue.saved);
    }
    queryClient.invalidateQueries([QueryKeys.conversationTags]);
  };

  const move = (id: string, toIndex: number) => {
    const row = queue.shown.find((item) => item._id === id);
    const target = queue.shown[toIndex];
    if (row == null || target == null || target._id === id) {
      return;
    }
    const moved = { ...row, position: target.position };
    const next = updateConversationTag(queue.shown, moved, moved, row.tag);
    show(queue, next);
    queue.waiting += 1;
    queue.tail = queue.tail.then(() => save(moved, next));
  };

  return { rows, move, pending: queue.pending };
}
