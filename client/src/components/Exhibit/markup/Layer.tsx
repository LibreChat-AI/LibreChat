import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, IconButton, TooltipAnchor } from '@librechat/client';
import {
  X,
  Redo2,
  Undo2,
  MapPin,
  Pencil,
  Square,
  ArrowUpRight,
  MousePointerClick,
} from 'lucide-react';
import type { KeyboardEvent, RefObject } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { MarkType, Size } from './model';
import type { MarkLink } from '../bridge';
import {
  useUnloadGuard,
  LeaveHistoryGuard,
  useRegisterLeaveGuard,
} from '~/components/Workspace/Page/guard';
import { useSaveArtifactMarkupMutation } from '~/data-provider/Exhibits';
import Leave from '~/components/Workspace/Page/Leave';
import useLocalize from '~/hooks/useLocalize';
import { useAccount } from '../edit/drafts';
import { MAX_MARKS, toSent } from './model';
import { redo, undo } from './book';
import useBook from './useBook';
import { NAMES } from './names';
import Places from './Places';
import Sketch from './Sketch';
import { cn } from '~/utils';
import Notes from './Notes';

const TOOLS: readonly (readonly [MarkType, LucideIcon])[] = [
  ['pen', Pencil],
  ['box', Square],
  ['arrow', ArrowUpRight],
  ['pin', MapPin],
];

function ToolButton({
  name,
  icon: Icon,
  isOn,
  isOff,
  onClick,
}: {
  name: TranslationKeys;
  icon: LucideIcon;
  /** Left out for a button that does something at once. */
  isOn?: boolean;
  isOff?: boolean;
  onClick: () => void;
}) {
  const label = useLocalize()(name);
  return (
    <TooltipAnchor
      side="top"
      description={label}
      render={
        <IconButton
          size="touch"
          shape="square"
          label={label}
          variant={isOn ? 'default' : 'ghost'}
          aria-pressed={isOn}
          /** Not `disabled`, which would drop the focus of whoever has just pressed it. */
          aria-disabled={isOff}
          onClick={isOff ? undefined : onClick}
        >
          <Icon className={cn('size-4', isOff && 'opacity-50')} aria-hidden="true" />
        </IconButton>
      }
    />
  );
}

const measure = ({ clientWidth, clientHeight }: HTMLElement): Size => ({
  width: Math.max(1, clientWidth),
  height: Math.max(1, clientHeight),
});

function useRoom(stage: HTMLElement): Size {
  const [room, setRoom] = useState(() => measure(stage));
  useLayoutEffect(() => {
    const update = () =>
      setRoom((current) => {
        const next = measure(stage);
        return next.width === current.width && next.height === current.height ? current : next;
      });
    update();
    const observer = new ResizeObserver(update);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage]);
  return room;
}

/**
 * Whether the person works in the dock or on the stage, until they go elsewhere by themselves. `focus.ts`
 * takes the focus back from an artifact for a dialog, so this one is a dialog only that long:
 * otherwise nobody could mark a text in the chat beside it.
 */
function useStay(dock: RefObject<HTMLElement | null>, stage: HTMLElement): boolean {
  const [isStaying, setStaying] = useState(true);
  useEffect(() => {
    const note = ({ target }: Event) =>
      setStaying(
        target instanceof Node && (dock.current?.contains(target) || stage.contains(target)),
      );
    document.addEventListener('focusin', note);
    document.addEventListener('pointerdown', note);
    return () => {
      document.removeEventListener('focusin', note);
      document.removeEventListener('pointerdown', note);
    };
  }, [dock, stage]);
  return isStaying;
}

export interface LayerProps {
  link: MarkLink;
  /** The page is closed for now. The notes can still be written and sent. */
  isAway?: boolean;
  artifactId: string;
  version: number;
  title: string;
  /** Whether the person may ask for a change, and not only show something. */
  canEdit: boolean;
  /** Puts the notes into a message, which the person reads and sends, or not. */
  onAsk: (request: string) => void;
  onClose: () => void;
}

/** Marks and notes of one person on one version, which end up in a message or nowhere. */
export default function Layer({
  link,
  isAway = false,
  artifactId,
  version,
  title,
  canEdit,
  onAsk,
  onClose,
}: LayerProps) {
  const localize = useLocalize();
  const { stage, fit } = link;
  const room = useRoom(stage);
  const save = useSaveArtifactMarkupMutation(artifactId);
  const account = useAccount();
  /** What is on its way is what the message will say, so nothing changes until the answer. */
  const isLocked = save.isLoading;
  const drawing = useBook(link, `${account}/${artifactId}:${version}`, room, isLocked);
  const { book, edit, isFull, isPlain, drop } = drawing;
  const { marks, notes } = book;
  const { width, height } = book.size;
  const scale = Math.min(1, room.width / width, room.height / height);
  const [picked, setTool] = useState<MarkType | null>('pen');
  const tool = isFull || isLocked || !drawing.isReady ? null : picked;
  const isTouchable = picked === null;
  useLayoutEffect(() => {
    fit({ width, height, scale, isInert: !isTouchable });
  }, [fit, width, height, scale, isTouchable]);
  useLayoutEffect(() => () => fit(null), [fit]);

  const dock = useRef<HTMLDivElement>(null);
  const isFirst = !drawing.isBack;
  const isStaying = useStay(dock, stage);
  /**
   * The button that opened this is gone. Not again when this was away with the page: the person may
   * be writing somewhere else by now.
   */
  useEffect(() => {
    if (isFirst) {
      dock.current?.focus();
    }
  }, [isFirst]);

  const [target, setTarget] = useState<{ go: () => void; cancel?: () => void } | null>(null);
  const isUnsent = marks.length > 0;
  const ask = useCallback((go: () => void, cancel?: () => void) => setTarget({ go, cancel }), []);
  useUnloadGuard(isUnsent);
  const guardId = useRegisterLeaveGuard(isUnsent, ask);
  const end = () => {
    drop();
    onClose();
  };
  const close = () => (isUnsent ? ask(onClose) : end());

  const send = () => {
    const size: [number, number] = [Math.round(width), Math.round(height)];
    save.mutate(
      { version, markup: { size, marks: marks.map(toSent) } },
      {
        onSuccess: ({ markupId }) => {
          const lines = marks.map(({ id }, i) => {
            const note = notes[id]?.trim() || localize('com_ui_exhibit_mark_no_note');
            return `${i + 1}. ${note}`;
          });
          const intro = localize(
            canEdit ? 'com_ui_exhibit_mark_request' : 'com_ui_exhibit_mark_request_view',
            { 0: title, 1: String(version) },
          );
          end();
          /** After an empty line, as it would be shown as a part of the last note otherwise. */
          onAsk([intro, ...lines, '', `(markup ${markupId})`].join('\n'));
        },
      },
    );
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const isTyping = event.target instanceof HTMLInputElement;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !isTyping) {
      event.preventDefault();
      edit(event.shiftKey ? redo : undo);
    }
    if (event.key === 'Escape' && !event.defaultPrevented && target === null) {
      /** Otherwise the panel would close as well. */
      event.preventDefault();
      close();
    }
  };

  const status = save.isError
    ? localize('com_ui_exhibit_mark_failed')
    : isFull && localize('com_ui_exhibit_mark_full', { 0: String(MAX_MARKS) });
  return (
    <>
      <LeaveHistoryGuard guardId={guardId} />
      <Leave
        open={target !== null}
        canSave={false}
        description={localize('com_ui_exhibit_mark_leave')}
        onSave={send}
        onOpenChange={(open) => {
          if (!open) {
            target?.cancel?.();
            setTarget(null);
          }
        }}
        onDiscard={() => {
          setTarget(null);
          drop();
          target?.go();
        }}
      />
      {createPortal(
        <div className={cn('absolute inset-0', isTouchable && 'pointer-events-none')}>
          <div className={cn((isAway || !drawing.isStill) && 'invisible')}>
            <Sketch
              tool={tool}
              marks={marks}
              size={book.size}
              scale={scale}
              driftOf={drawing.drift}
              chosen={drawing.chosen}
              noteOf={({ id }) => notes[id]}
              onDraw={drawing.add}
              onMove={drawing.place}
              onChoose={drawing.choose}
              onScroll={drawing.scrollBy}
            />
          </div>
        </div>,
        stage,
      )}
      <div
        ref={dock}
        role={isStaying ? 'dialog' : 'group'}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        aria-label={localize('com_ui_exhibit_mark')}
        className="border-border-light bg-surface-primary flex h-48 shrink-0 flex-col border-t focus-visible:outline-hidden"
      >
        <div className="flex shrink-0 items-center gap-1 px-2 pt-1">
          <div
            role="toolbar"
            aria-label={localize('com_ui_tools')}
            className="flex min-w-0 items-center gap-1 overflow-x-auto"
          >
            <ToolButton
              /** Not a plain pointer, which looks like the arrow next to it. */
              icon={MousePointerClick}
              isOn={picked === null}
              name="com_ui_exhibit_mark_use"
              /** A page that cannot say how far it is scrolled would leave its marks behind. */
              isOff={isPlain && drawing.isBegun}
              onClick={() => setTool(null)}
            />
            {TOOLS.map(([type, icon]) => (
              <ToolButton
                key={type}
                icon={icon}
                name={NAMES[type]}
                isOn={picked === type}
                onClick={() => setTool(type)}
              />
            ))}
            <ToolButton
              icon={Undo2}
              name="com_ui_undo"
              isOff={isLocked || book.past.length === 0}
              onClick={() => edit(undo)}
            />
            <ToolButton
              icon={Redo2}
              name="com_ui_exhibit_mark_redo"
              isOff={isLocked || book.next.length === 0}
              onClick={() => edit(redo)}
            />
          </div>
          <IconButton
            size="touch"
            shape="square"
            onClick={close}
            className="ms-auto"
            label={localize('com_ui_close')}
          >
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
        <Notes
          marks={marks}
          notes={notes}
          chosen={drawing.chosen}
          isLocked={isLocked}
          onChoose={drawing.choose}
          onMove={drawing.nudge}
          onRemove={(id) => {
            drawing.remove(id);
            dock.current?.focus();
          }}
          onNote={(id, note) =>
            edit((current) => ({ ...current, notes: { ...current.notes, [id]: note } }))
          }
        />
        <div className="flex shrink-0 items-center gap-2 px-2 pb-2">
          <Places
            find={drawing.findPlaces}
            onAll={drawing.addAll}
            onPlace={(index) => void drawing.addAt(index)}
          />
          <p role="status" className="text-text-secondary min-w-0 flex-1 text-xs">
            {status}
          </p>
          <Button
            size="sm"
            type="button"
            variant="submit"
            onClick={send}
            disabled={!isUnsent || isLocked}
          >
            {localize('com_ui_exhibit_mark_send')}
          </Button>
        </div>
      </div>
    </>
  );
}
