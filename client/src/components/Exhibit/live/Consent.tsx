import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Spinner,
  OGDialog,
  OGDialogTitle,
  OGDialogFooter,
  OGDialogHeader,
  OGDialogContent,
  OGDialogDescription,
} from '@librechat/client';
import type { TLiveQuestion } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { LiveSession, LiveState } from './session';
import { useGetUserQuery } from '~/data-provider';
import useLocalize from '~/hooks/useLocalize';
import useOwnFocus from '../useOwnFocus';
import reveal from './reveal';
import Offer from './Offer';

/** So that a click meant for the page below does not allow anything. */
const ARM_MS = 1_000;

type Trouble = 'changed' | 'failed' | 'off' | 'kept';

const TROUBLES = {
  changed: 'com_ui_exhibit_live_changed',
  failed: 'com_ui_exhibit_live_save_error',
  off: 'com_ui_exhibit_live_unlisted',
  kept: 'com_ui_exhibit_live_withdraw_error',
} as const;

/**
 * Who is behind the page. Whoever published it last has written what it does. Title and names stand
 * by themselves, because inside a sentence they could pretend to be the rest of it.
 */
function Makers({
  question,
  title,
  outer,
}: {
  question: TLiveQuestion;
  title: string;
  outer?: string;
}) {
  const localize = useLocalize();
  const { data: user } = useGetUserQuery();
  const { maker, publisher, publishedAt, isCopy } = question;
  const day = new Date(publishedAt).toLocaleDateString(undefined, { dateStyle: 'long' });
  const isOwn = (person: TLiveQuestion['maker']) => person.id === user?.id;
  const madeOwn = isCopy ? 'com_ui_exhibit_live_made_copy' : 'com_ui_exhibit_live_made_own';
  const madeBy = isOwn(maker) ? madeOwn : 'com_ui_exhibit_live_made_someone';
  const nameOf = (person: TLiveQuestion['maker']) => {
    if (isOwn(person)) {
      return localize('com_user_message');
    }
    return person.name === undefined ? localize('com_ui_unknown') : reveal(person.name);
  };
  const inside: [TranslationKeys, ReactNode][] =
    outer === undefined ? [] : [['com_ui_exhibit_live_inside', reveal(outer)]];
  const rows: [TranslationKeys, ReactNode][] = [
    ['com_ui_exhibit_live_page', reveal(title)],
    ['com_ui_exhibit_live_maker', nameOf(maker)],
    ['com_ui_exhibit_live_published', day],
  ];
  if (publisher.id !== maker.id) {
    rows.splice(2, 0, ['com_ui_exhibit_live_publisher', nameOf(publisher)]);
  }
  rows.splice(1, 0, ...inside);
  return (
    <>
      <p>{localize(madeBy)}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5">
        {rows.map(([label, value]) => (
          <Fragment key={label}>
            <dt>{localize(label)}</dt>
            <dd className="text-text-primary line-clamp-3 font-medium wrap-anywhere">
              <bdi>{value}</bdi>
            </dd>
          </Fragment>
        ))}
      </dl>
    </>
  );
}

/** Ticks for a question: what was allowed, and when a page asks also what only reads. */
const suggest = ({ offers }: TLiveQuestion, isPage: boolean): Set<string> =>
  new Set(
    offers
      .filter(({ isAllowed, kind }) => isAllowed || (isPage && kind === 'reads'))
      .map(({ name }) => name),
  );

/**
 * Whether the button can be used: only after the question was in front for a moment. The page can
 * have a question about a link put over this one, and the click for that must not land here.
 */
function useArmed(stamp: string | undefined) {
  const box = useRef<HTMLDivElement>(null);
  const [isArmed, setArmed] = useState(false);
  useEffect(() => {
    if (stamp === undefined) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let isAway = false;
    const stop = () => {
      isAway = true;
      clearTimeout(timer);
      setArmed(false);
    };
    const start = () => {
      isAway = false;
      setArmed(false);
      clearTimeout(timer);
      timer = setTimeout(() => setArmed(true), ARM_MS);
    };
    const look = ({ target }: FocusEvent) => {
      if (!(target instanceof Node) || !box.current?.contains(target)) {
        stop();
      } else if (isAway) {
        start();
      }
    };
    start();
    window.addEventListener('blur', stop);
    document.addEventListener('focusin', look);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('blur', stop);
      document.removeEventListener('focusin', look);
    };
  }, [stamp]);
  return { box, isArmed };
}

/** Whether there is more below what can be seen of a box that scrolls. */
function useMore() {
  const [hasMore, setMore] = useState(false);
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const look = useCallback(() => {
    setMore(!!box && box.scrollHeight - box.scrollTop - box.clientHeight > 8);
  }, [box]);
  useEffect(() => {
    if (!box) {
      return;
    }
    const observer = new ResizeObserver(look);
    observer.observe(box);
    for (const child of box.children) {
      observer.observe(child);
    }
    return () => observer.disconnect();
  }, [box, look]);
  return { hasMore, look, setBox };
}

/**
 * Asks a person whether the page of an artifact may read data as them, or shows them what they have
 * allowed. It is LibreChat's own, above the frame, and has everything that the server will do.
 */
export default function Consent({
  session,
  state,
  title,
  outer,
  onClosed,
}: {
  session: LiveSession;
  state: LiveState;
  title: string;
  /** The title of the page that shows this one inside itself. */
  outer?: string;
  /** The dialog is gone and focus has to go somewhere. */
  onClosed: () => void;
}) {
  const localize = useLocalize();
  const { question, dialog } = state;
  /** Kept while the dialog closes. */
  const [isPage] = useState(dialog === 'page');
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [trouble, setTrouble] = useState<Trouble | null>(null);
  const [isBusy, setBusy] = useState(false);
  const { hasMore, look, setBox } = useMore();
  const heading = useOwnFocus<HTMLSpanElement>(dialog !== undefined);
  const stamp = question?.stamp;
  const { box, isArmed } = useArmed(stamp);

  /** Each question is looked at anew, also one that takes the place of another. */
  const [shown, setShown] = useState<string>();
  if (question && stamp !== shown) {
    setShown(stamp);
    setChosen(suggest(question, isPage));
  }

  const load = useCallback(async () => {
    setTrouble(null);
    const outcome = await session.ask();
    setTrouble(outcome === 'asked' ? null : outcome);
  }, [session]);
  useEffect(() => {
    if (!isPage) {
      void load();
    }
  }, [isPage, load]);

  const act = async (work: () => Promise<Trouble | null>) => {
    setBusy(true);
    setTrouble(null);
    const next = await work();
    setBusy(false);
    setTrouble(next);
  };
  const allow = () =>
    act(async () => {
      const outcome = await session.allow([...chosen]);
      return outcome === 'saved' ? null : outcome;
    });
  const withdraw = () => act(async () => ((await session.withdraw()) ? null : 'kept'));

  const offers = question?.offers ?? [];
  const missing = question?.missing ?? [];
  const wasAsked = offers.some(({ isAllowed }) => isAllowed);
  const choose = (name: string, isChosen: boolean) => {
    const next = new Set(chosen);
    if (isChosen) {
      next.add(name);
    } else {
      next.delete(name);
    }
    setChosen(next);
  };
  return (
    <OGDialog open onOpenChange={(isOpen) => !isOpen && !isBusy && session.dismiss()}>
      <OGDialogContent
        ref={box}
        showCloseButton={false}
        className="flex max-h-[90dvh] w-11/12 max-w-xl flex-col gap-4 p-5"
        /** The page decides when this appears, so no button may take a key already on its way. */
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          heading.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
      >
        <OGDialogHeader className="text-start">
          <OGDialogTitle>
            <span ref={heading} tabIndex={-1} className="focus-visible:outline-hidden">
              {localize(isPage ? 'com_ui_exhibit_live_ask' : 'com_ui_exhibit_live_review_title')}
            </span>
          </OGDialogTitle>
          <OGDialogDescription asChild>
            <div className="text-text-secondary flex flex-col gap-1 text-sm">
              {question && <Makers question={question} title={title} outer={outer} />}
            </div>
          </OGDialogDescription>
        </OGDialogHeader>
        {trouble && (
          <Alert variant={trouble === 'changed' ? 'warning' : 'error'} role="alert">
            {localize(TROUBLES[trouble])}
          </Alert>
        )}
        {!question && !trouble && (
          <div className="flex justify-center py-6">
            <Spinner className="size-5" aria-label={localize('com_ui_loading')} />
          </div>
        )}
        {question && (
          <div
            ref={setBox}
            onScroll={look}
            role="region"
            tabIndex={0}
            aria-label={localize('com_ui_exhibit_live_list')}
            className="-mx-1 min-h-0 overflow-y-auto px-1"
          >
            <div className="flex flex-col gap-3">
              {offers.length > 0 && (
                <ul className="flex flex-col gap-2">
                  {offers.map((offer) => (
                    <Offer
                      key={offer.name}
                      offer={offer}
                      isNew={isPage && wasAsked && !offer.isAllowed}
                      isChosen={chosen.has(offer.name)}
                      onChoose={(next) => choose(offer.name, next)}
                    />
                  ))}
                </ul>
              )}
              {missing.length > 0 && (
                <div className="text-text-secondary text-sm">
                  <p>{localize('com_ui_exhibit_live_not_offered')}</p>
                  <ul className="list-disc ps-5">
                    {missing.map(({ name, server, code }) => (
                      <li key={name} className="wrap-anywhere">
                        <code dir="ltr">{reveal(server)}</code>
                        {(code === 'needs_connection' || code === 'sign_in') &&
                          ` (${localize('com_ui_exhibit_live_sign_in_first')})`}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {offers.length > 0 && (
                <p className="text-text-secondary text-sm">
                  {offers.some(({ isShared }) => !isShared) &&
                    `${localize('com_ui_exhibit_live_reads_as')} `}
                  {localize('com_ui_exhibit_live_sees')}
                </p>
              )}
            </div>
          </div>
        )}
        <OGDialogFooter className="flex-row flex-wrap items-center justify-end gap-2">
          {hasMore && (
            <span className="text-text-secondary me-auto text-xs">
              {localize('com_ui_exhibit_live_more')}
            </span>
          )}
          {!isPage && (
            <Button
              type="button"
              variant="destructive-soft"
              disabled={isBusy}
              onClick={() => void withdraw()}
              className="me-auto"
            >
              {localize('com_ui_exhibit_live_withdraw')}
            </Button>
          )}
          <Button type="button" variant="outline" disabled={isBusy} onClick={session.dismiss}>
            {localize(isPage ? 'com_ui_exhibit_live_not_now' : 'com_ui_close')}
          </Button>
          {offers.length > 0 && (
            <Button
              type="button"
              disabled={!isArmed || isBusy || (isPage && chosen.size === 0)}
              onClick={() => void allow()}
            >
              {isBusy && <Spinner className="size-4" aria-hidden="true" />}
              {localize(isPage ? 'com_ui_exhibit_live_allow' : 'com_ui_save')}
            </Button>
          )}
        </OGDialogFooter>
      </OGDialogContent>
    </OGDialog>
  );
}
