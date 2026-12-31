import { useEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtom } from 'jotai';
import { createPortal } from 'react-dom';
import { Highlighter, Trash2, X } from 'lucide-react';
import {
  Button,
  OGDialog,
  ErrorCard,
  IconButton,
  useToastContext,
  OGDialogTemplate,
} from '@librechat/client';
import type { TArtifactMark, TArtifactNote } from 'librechat-data-provider';
import type { KeyboardEvent } from 'react';
import type { Mark, Point, Size } from './model';
import type { MarkLink } from '../bridge';
import type { Answer } from './page';
import { useArtifactNotesQuery, useDeleteArtifactNoteMutation } from './useNotes';
import { useSaveArtifactMarkupMutation } from '~/data-provider/Exhibits';
import { retryAction, useQueryFailure } from '~/hooks/useLoadFailure';
import { MAX_MARKS, aimOf, driftOf, toSent } from './model';
import useLocalize from '~/hooks/useLocalize';
import { useFit, useRoom } from './useFit';
import { lookAt } from './page';
import usePage from './usePage';
import Sketch from './Sketch';
import { cn } from '~/utils';

/** Outlives the list, which goes while another version loads. */
const chosenAtom = atom<string | null>(null);

const sizeOf = ({ size: [width, height] }: TArtifactNote): Size => ({ width, height });
const isAlike = (a: Size, b: Size): boolean => a.width === b.width && a.height === b.height;

function toMark(note: TArtifactNote): Mark {
  const { noteId, type, points, scroll, isInPart = false, isFixed = false } = note;
  return {
    id: noteId,
    type,
    points: points.map(([x, y]): Point => [x / 1_000, y / 1_000]),
    /** The part of the page is in it already, where the mark moves with both. */
    scroll: isFixed ? { page: 0, part: scroll } : { page: scroll, part: 0 },
    look: { isInPart, isFixed },
  };
}

/** Its number, which it has in the list too, however many are not on the page right now. */
type Numbered = { note: TArtifactNote; number: number; mark: Mark };

/** Who wrote it, as far as others may know. */
const authorOf = (
  { author, reader, isUnnamed }: TArtifactNote,
  localize: ReturnType<typeof useLocalize>,
): string => {
  if (isUnnamed) {
    return reader === undefined
      ? localize('com_ui_exhibit_reader_any')
      : localize('com_ui_exhibit_reader', { 0: String(reader) });
  }
  return author ?? localize('com_ui_unknown');
};

/** Line breaks, and what cannot be seen. People choose their names themselves. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu;

/** Without a name there is only the day, which is the same one everywhere. */
const timeOf = ({ createdAt, isUnnamed }: TArtifactNote): string =>
  new Date(createdAt).toLocaleString(
    undefined,
    isUnnamed
      ? { dateStyle: 'medium', timeZone: 'UTC' }
      : { dateStyle: 'medium', timeStyle: 'short' },
  );

function Row({
  note,
  number,
  isShown,
  isChosen,
  isElsewhere,
  canDelete,
  onChoose,
  onDelete,
}: Omit<Numbered, 'mark'> & {
  isShown: boolean;
  isChosen: boolean;
  isElsewhere: boolean;
  canDelete: boolean;
  onChoose: () => void;
  onDelete: () => void;
}) {
  const localize = useLocalize();
  const about = [
    note.isOwn ? localize('com_ui_you') : authorOf(note, localize),
    timeOf(note),
    isElsewhere && localize('com_ui_exhibit_version', { 0: note.version }),
  ];
  return (
    <li className="flex items-center gap-2">
      <button
        type="button"
        onClick={onChoose}
        aria-pressed={isChosen}
        className={cn(
          'flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1 text-start',
          isChosen ? 'bg-surface-active' : 'hover:bg-surface-hover',
        )}
      >
        <span
          className={cn(
            'w-6 shrink-0 text-center text-sm',
            isShown ? 'text-text-primary font-semibold' : 'text-text-secondary',
          )}
        >
          {number}
        </span>
        <span className="min-w-0 text-sm">
          <span className="text-text-secondary block text-xs">
            {about.filter(Boolean).join(' · ')}
          </span>
          <span className="text-text-primary block break-words">
            {note.note ?? localize('com_ui_exhibit_mark_no_note')}
          </span>
        </span>
      </button>
      {canDelete && (
        <IconButton
          size="touch"
          shape="square"
          onClick={onDelete}
          label={localize('com_ui_exhibit_notes_delete', { 0: String(number) })}
        >
          <Trash2 className="size-4" aria-hidden="true" />
        </IconButton>
      )}
    </li>
  );
}

export interface KeptProps {
  link: MarkLink;
  isAway?: boolean;
  artifactId: string;
  version: number;
  title: string;
  /** May delete the notes of others. */
  canEdit: boolean;
  /** May keep notes, and not only draw for an agent. */
  canKeep: boolean;
  /** See `Layer`. */
  onAsk?: (request: string) => void;
  /** Begins a drawing. */
  onMark?: () => void;
  /** Shows the version that a note is on. */
  onVersion: (version: number, select: () => void) => void;
  onClose: () => void;
}

/** What people have kept on the artifact, with the marks of this version on the page. */
export default function Kept({
  link,
  isAway = false,
  artifactId,
  version,
  title,
  canEdit,
  canKeep,
  onAsk,
  onMark,
  onVersion,
  onClose,
}: KeptProps) {
  const localize = useLocalize();
  const notesQuery = useArtifactNotesQuery(artifactId);
  const { data } = notesQuery;
  const loadFailure = useQueryFailure(notesQuery, artifactId);
  const deletion = useDeleteArtifactNoteMutation(artifactId);
  const save = useSaveArtifactMarkupMutation(artifactId);
  const [chosen, setChosen] = useAtom(chosenAtom);
  const [asked, setAsked] = useState<Numbered | null>(null);
  const isRemoving = useRef(false);
  const { showToast } = useToastContext();
  const [isLooking, setLooking] = useState(false);
  const { page, last, now, moved, isStill, isReady } = usePage(link);
  const room = useRoom(link.stage);

  const all = useMemo<Numbered[]>(
    () => (data?.notes ?? []).map((note, i) => ({ note, number: i + 1, mark: toMark(note) })),
    [data],
  );
  const here = all.filter(({ note }) => note.version === version);
  /** The page has one size at a time, so the marks that were drawn at another one wait. */
  const lead = here.find(({ note }) => note.noteId === chosen) ?? here[here.length - 1];
  const size = lead ? sizeOf(lead.note) : room;
  const shown = here.filter(({ note }) => isAlike(sizeOf(note), size));
  const marks = shown.map(({ mark }) => mark);
  const notes = new Map(shown.map(({ note }) => [note.noteId, note]));
  const otherOf = ({ id }: Mark): string | undefined => {
    const note = notes.get(id);
    return !note || note.isOwn ? undefined : authorOf(note, localize);
  };
  const scale = useFit(link, room, size, false);

  const dock = useRef<HTMLDivElement>(null);
  useEffect(() => dock.current?.focus(), []);

  const reveal = (mark: Mark) => {
    const [x, y] = mark.points[0];
    const away = driftOf(mark, last.current);
    if (away !== 0) {
      page.current?.scroll(x, y, away);
    }
  };
  const lost = marks.find(({ id }) => id === chosen);
  const isFound = useRef<string | null>(null);
  useEffect(() => {
    if (isReady && lost && isFound.current !== lost.id) {
      isFound.current = lost.id;
      reveal(lost);
    }
  });
  const choose = ({ note, mark }: Numbered) => {
    if (isReady && lost && note.noteId === chosen) {
      /** Chosen before, but the page may have been scrolled since. */
      reveal(mark);
      return;
    }
    const select = () => {
      isFound.current = null;
      setChosen(note.noteId);
    };
    if (note.version !== version) {
      onVersion(note.version, select);
    } else {
      select();
    }
  };

  const added = here.slice(-MAX_MARKS);
  /** The person's own page says what is there: nothing of it was kept with the notes. */
  const lookAgain = async (mark: Mark): Promise<Answer | null> => {
    reveal(mark);
    const answer = (await page.current?.ask(lookAt(aimOf(mark)))) ?? null;
    if (answer && !answer.isPlain) {
      moved(answer.scroll);
    }
    return answer;
  };
  const send = async (ask: (request: string) => void) => {
    setLooking(true);
    const sent: TArtifactMark[] = [];
    let isTalking = true;
    /** One after the other: each has to be in view for its question. */
    for (const { mark } of added) {
      const isDrawn = marks.some(({ id }) => id === mark.id);
      const answer = isTalking && isDrawn ? await lookAgain(mark) : null;
      /** A page that is silent once is not waited for again. */
      isTalking = isTalking && (!isDrawn || (answer !== null && !answer.isPlain));
      sent.push(toSent({ ...mark, look: isTalking && answer ? answer : mark.look }));
    }
    setLooking(false);
    save.mutate(
      { version, markup: { size: [size.width, size.height], marks: sent } },
      {
        onSuccess: ({ markupId }) => {
          const lines = added.map(({ note }, i) => {
            const said = note.note
              ? JSON.stringify(note.note)
              : localize('com_ui_exhibit_mark_no_note');
            const author = note.author?.replace(UNSEEN, ' ').trim() || undefined;
            return `${i + 1}. ${authorOf({ ...note, author }, localize)}: ${said}`;
          });
          const intro = localize('com_ui_exhibit_notes_request', { 0: title, 1: String(version) });
          onClose();
          ask([intro, ...lines, '', `(markup ${markupId})`].join('\n'));
        },
      },
    );
  };

  const removeNote = ({ note, number }: Numbered) => {
    isRemoving.current = true;
    deletion.mutate(note.noteId, {
      onSuccess: () =>
        showToast({
          status: 'success',
          message: localize('com_ui_exhibit_notes_deleted', { 0: String(number) }),
        }),
    });
  };
  const statusOf = () => {
    if (deletion.isError) {
      return localize('com_ui_exhibit_notes_delete_failed');
    }
    if (save.isError) {
      return localize('com_ui_exhibit_mark_failed');
    }
    return (
      onAsk &&
      here.length > MAX_MARKS &&
      localize('com_ui_exhibit_notes_newest', { 0: String(MAX_MARKS) })
    );
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !event.defaultPrevented && asked === null) {
      /** Otherwise the panel would close as well. */
      event.preventDefault();
      onClose();
    }
  };
  return (
    <>
      {createPortal(
        <div
          className={cn(
            'pointer-events-none absolute inset-0',
            (isAway || !isStill) && 'invisible',
          )}
        >
          <Sketch
            tool={null}
            size={size}
            marks={marks}
            scale={scale}
            chosen={chosen}
            driftOf={(mark) => driftOf(mark, now)}
            numberOf={(i) => shown[i].number}
            noteOf={({ id }) => notes.get(id)?.note}
            authorOf={otherOf}
          />
        </div>,
        link.stage,
      )}
      <OGDialog open={asked !== null} onOpenChange={(open) => !open && setAsked(null)}>
        <OGDialogTemplate
          title={localize('com_ui_exhibit_notes_delete', { 0: String(asked?.number) })}
          className="max-w-[450px]"
          onCloseAutoFocus={(event) => {
            /** The button that asked goes away with its note. */
            if (isRemoving.current) {
              isRemoving.current = false;
              event.preventDefault();
              dock.current?.focus();
            }
          }}
          main={
            <p className="text-text-primary text-sm break-words">
              {asked?.note.note ?? localize('com_ui_exhibit_mark_no_note')}
            </p>
          }
          selection={
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                if (asked) {
                  removeNote(asked);
                }
                setAsked(null);
              }}
            >
              {localize('com_ui_delete')}
            </Button>
          }
        />
      </OGDialog>
      <section
        ref={dock}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        aria-label={localize('com_ui_exhibit_notes')}
        className="border-border-light bg-surface-primary flex h-48 shrink-0 flex-col border-t focus-visible:outline-hidden"
      >
        <div className="flex shrink-0 items-center px-3 pt-1">
          <h3 className="text-text-primary text-sm font-semibold">
            {localize('com_ui_exhibit_notes')}
          </h3>
          <IconButton
            size="touch"
            shape="square"
            onClick={onClose}
            className="ms-auto"
            label={localize('com_ui_close')}
          >
            <X className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
        {loadFailure && !data ? (
          <div className="m-auto px-3">
            <ErrorCard
              inline
              message={localize('com_ui_exhibit_notes_error')}
              manualRetryFailed={loadFailure.manualRetryFailed}
              action={retryAction(loadFailure, localize('com_ui_retry'))}
            />
          </div>
        ) : (
          <>
            {loadFailure && (
              <div className="shrink-0 px-3 py-1">
                <ErrorCard
                  inline
                  message={localize('com_ui_exhibit_notes_error')}
                  manualRetryFailed={loadFailure.manualRetryFailed}
                  action={retryAction(loadFailure, localize('com_ui_retry'))}
                />
              </div>
            )}
            <ol className="min-h-0 flex-1 overflow-y-auto px-2" aria-busy={!data}>
              {data && all.length === 0 && onMark && (
                <li className="text-text-secondary px-4 py-6 text-center text-sm">
                  {localize('com_ui_exhibit_mark_empty')}
                </li>
              )}
              {all.map((entry) => (
                <Row
                  key={entry.note.noteId}
                  note={entry.note}
                  number={entry.number}
                  isShown={shown.includes(entry)}
                  isChosen={entry.note.noteId === chosen}
                  isElsewhere={entry.note.version !== version}
                  canDelete={canEdit || entry.note.isOwn}
                  onChoose={() => choose(entry)}
                  onDelete={() => setAsked(entry)}
                />
              ))}
            </ol>
          </>
        )}
        <div className="flex shrink-0 items-center justify-end gap-2 px-2 pt-1 pb-2">
          <p role="status" className="text-text-secondary min-w-0 flex-1 text-xs">
            {statusOf()}
          </p>
          {onAsk && (
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={() => void send(onAsk)}
              disabled={here.length === 0 || !isReady || isLooking || save.isLoading}
            >
              {localize('com_ui_exhibit_mark_send')}
            </Button>
          )}
          {onMark && (
            <Button size="sm" type="button" variant="submit" onClick={onMark}>
              <Highlighter className="size-4" aria-hidden="true" />
              {localize(canKeep ? 'com_ui_exhibit_mark_note' : 'com_ui_exhibit_mark')}
            </Button>
          )}
        </div>
      </section>
    </>
  );
}
