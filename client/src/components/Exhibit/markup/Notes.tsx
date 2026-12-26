import { useEffect, useRef } from 'react';
import { Trash2 } from 'lucide-react';
import { Input, IconButton } from '@librechat/client';
import type { KeyboardEvent } from 'react';
import type { Mark, Point } from './model';
import useLocalize from '~/hooks/useLocalize';
import { MAX_NOTE } from './model';
import { NAMES } from './names';
import { cn } from '~/utils';

const STEP = 0.01;
const FAR = 0.05;
const WAYS: Readonly<Record<string, Point>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

function Row({
  mark,
  number,
  note,
  isChosen,
  isLocked,
  onNote,
  onChoose,
  onMove,
  onRemove,
}: {
  mark: Mark;
  number: number;
  note: string;
  isChosen: boolean;
  isLocked: boolean;
  onNote: (note: string) => void;
  onChoose: () => void;
  onMove: (dx: number, dy: number) => void;
  onRemove: () => void;
}) {
  const localize = useLocalize();
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (isChosen) {
      field.current?.focus();
    }
  }, [isChosen]);
  const { text, name } = mark.look?.element ?? {};
  const onKeyDown = (event: KeyboardEvent) => {
    const way = WAYS[event.key];
    if (way) {
      event.preventDefault();
      const step = event.shiftKey ? FAR : STEP;
      onMove(way[0] * step, way[1] * step);
    }
  };
  return (
    <li className="flex items-center gap-2">
      <button
        type="button"
        onClick={onChoose}
        onKeyDown={onKeyDown}
        aria-label={localize('com_ui_exhibit_mark_item', {
          0: String(number),
          1: localize(NAMES[mark.type]),
          2: text ?? name ?? '',
        })}
        className={cn(
          'text-text-primary flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-semibold',
          isChosen ? 'bg-surface-active' : 'hover:bg-surface-hover',
        )}
      >
        {number}
      </button>
      <Input
        ref={field}
        value={note}
        maxLength={MAX_NOTE}
        readOnly={isLocked}
        /** Not `onChoose`: the field has the focus already, and would take it again. */
        onChange={({ target }) => onNote(target.value)}
        placeholder={localize('com_ui_exhibit_mark_note')}
        aria-label={localize('com_ui_exhibit_mark_note_of', { 0: String(number) })}
        className="h-9 min-w-0 flex-1"
      />
      <IconButton
        size="touch"
        shape="square"
        onClick={onRemove}
        label={localize('com_ui_exhibit_mark_remove', { 0: String(number) })}
      >
        <Trash2 className="size-4" aria-hidden="true" />
      </IconButton>
    </li>
  );
}

/** All marks in words, with their notes. Whoever cannot draw or see the page works here alone. */
export default function Notes({
  marks,
  notes,
  chosen,
  isLocked,
  onNote,
  onChoose,
  onMove,
  onRemove,
}: {
  marks: readonly Mark[];
  notes: Readonly<Record<string, string>>;
  chosen: string | null;
  /** The marks are on their way, and cannot be changed. */
  isLocked: boolean;
  onNote: (id: string, note: string) => void;
  onChoose: (id: string) => void;
  onMove: (mark: Mark, dx: number, dy: number) => void;
  onRemove: (id: string) => void;
}) {
  const localize = useLocalize();
  if (marks.length === 0) {
    return (
      <p className="text-text-secondary m-auto px-4 text-center text-sm">
        {localize('com_ui_exhibit_mark_empty')}
      </p>
    );
  }
  return (
    <ol className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2 pt-1 pb-2">
      {marks.map((mark, i) => (
        <Row
          key={mark.id}
          mark={mark}
          number={i + 1}
          note={notes[mark.id] ?? ''}
          isChosen={mark.id === chosen}
          isLocked={isLocked}
          onNote={(note) => onNote(mark.id, note)}
          onChoose={() => onChoose(mark.id)}
          onMove={(dx, dy) => onMove(mark, dx, dy)}
          onRemove={() => onRemove(mark.id)}
        />
      ))}
    </ol>
  );
}
