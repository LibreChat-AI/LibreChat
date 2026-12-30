import { useEffect, useRef } from 'react';
import { useSetAtom } from 'jotai';
import { Button, TextareaAutosize, useLocalize } from '@librechat/client';
import type { QueuedMessage } from '../../../core/steer/types';
import { queuedMessagesByConvoId } from '../../../react/steer/queue';

export default function Editor({
  message,
  queueKey,
  running,
  onDone,
}: {
  message: QueuedMessage;
  queueKey: string;
  running: boolean;
  onDone: () => void;
}): React.ReactElement {
  const localize = useLocalize();
  const field = useRef<HTMLTextAreaElement>(null);
  const setQueue = useSetAtom(queuedMessagesByConvoId(queueKey));
  const update = (change: (row: QueuedMessage) => QueuedMessage) => {
    setQueue((rows) =>
      rows.map((row) =>
        row.id === message.id && row.draft != null && !row.server ? change(row) : row,
      ),
    );
  };
  useEffect(() => {
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  const finish = (save: boolean) => {
    if (save && !message.draft?.trim()) return;
    update((row) => {
      const { draft, ...rest } = row;
      if (draft == null || (save && !draft.trim())) return row;
      // Cancelling after the run ended must not send the old words on Escape.
      const hold = !navigator.onLine || (!save && !running);
      return {
        ...rest,
        ...(save && { text: draft.trim(), edited: true }),
        ...(hold && { needsExplicitSend: true, heldByUser: true }),
      };
    });
    onDone();
  };
  return (
    <div role="listitem" className="flex flex-wrap items-end justify-end gap-1 px-2.75 py-1.75">
      <TextareaAutosize
        ref={field}
        rows={1}
        maxRows={3}
        variant="note"
        className="min-w-[min(100%,7rem)] flex-1"
        aria-label={localize('com_ui_edit_message')}
        value={message.draft}
        onChange={(event) => {
          const draft = event.currentTarget.value;
          update((row) => ({ ...row, draft }));
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape' || (event.key === 'Enter' && !event.shiftKey)) {
            event.preventDefault();
            finish(event.key === 'Enter');
          }
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="compact"
        className="touch:min-h-11"
        onClick={() => finish(false)}
      >
        {localize('com_ui_cancel')}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="compact"
        className="touch:min-h-11"
        disabled={!message.draft?.trim()}
        onClick={() => finish(true)}
      >
        {localize('com_ui_save')}
      </Button>
    </div>
  );
}
