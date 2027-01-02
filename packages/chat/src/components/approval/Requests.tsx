import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn, Button } from '@librechat/client';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import type { MouseEvent, ReactNode, RefObject, ReactElement, RefCallback } from 'react';
import type { PendingApproval, Review } from './reviews';
import type { ApprovalReviewCopy } from './Card';
import type { RequestPlace } from './Request';
import {
  seatKey,
  seatsAtom,
  seatedCallsAtom,
  foldedSeatsAtom,
  heldActionsAtom,
} from '../../react/seats';
import { ResumeSubmitContext, useApprovalContext, useResumeSubmit } from './context';
import { Traveller, isInChat, travel } from '../travel';
import { isAnswerable, isOffered } from './reviews';
import Request, { requestTitle } from './Request';
import { isAgain, isEcho, press } from './once';
import { joinedAtom } from '../../react/joint';
import { DECIDED, pressOnce } from './Actions';
import { useSubmitFailure } from './failure';
import More from '../composer/More';

const MAX_PROGRESS_DOTS = 10;

/** What a host adds whose message field can write the answer to a request. */
export type AnsweredInField = {
  /** An optional control for the whole card, shared by all its requests. */
  action?: ReactNode;
  /** The call that is answered there now. */
  answering?: string | null;
  onRespond?: (call: string) => void;
  /** Gives the message field back. */
  onBack?: () => void;
  /** The requests are over and the focus was in one of them, so it would be lost. */
  onLeft?: () => void;
};

type RequestsProps = AnsweredInField & {
  pendingAction: PendingApproval;
  reviews: Review[];
  localize: ApprovalReviewCopy;
};

/** How many are decided, and that they wait for the last. With one that cannot be answered here they
 *  would wait for nothing, which its row says. */
const countKey = (reviews: Review[]) =>
  reviews.every(({ config }) => isAnswerable(config))
    ? 'com_ui_requests_decided'
    : 'com_ui_decisions_selected';

/** Says what was decided to people who do not see the row change: the buttons that said what could
 *  be done are gone. */
function useSaid({
  pendingAction: { actionId },
  reviews,
  localize,
  arrival,
}: Pick<RequestsProps, 'pendingAction' | 'reviews' | 'localize'> & { arrival: string }): string {
  const { getDecision } = useApprovalContext();
  const [said, say] = useState('');
  useEffect(() => say(arrival), [arrival]);
  const now = reviews.map(({ request }) => getDecision(actionId, request.tool_call_id)?.decision);
  const before = useRef(now);
  useEffect(() => {
    const changed = now.findIndex((decision, index) => before.current[index] !== decision);
    before.current = now;
    if (changed < 0) return;
    const decision = now[changed];
    const what = localize(
      decision == null ? 'com_ui_requests_open_again' : DECIDED[decision].label,
    );
    const count = { 0: now.filter(Boolean).length, 1: reviews.length };
    const done = reviews.length > 1 ? ` ${localize(countKey(reviews), count)}` : '';
    say(`${requestTitle(reviews[changed], localize)}: ${what}.${done}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a decision says something
  }, [now.join()]);
  return said;
}

/** Takes back what was decided and is no longer offered, so its row is open again. */
function useOffered(actionId: string, reviews: Review[]): void {
  const { getDecision, setDecision } = useApprovalContext();
  useLayoutEffect(() => {
    for (const { request, config } of reviews) {
      const decided = getDecision(actionId, request.tool_call_id);
      if (decided != null && !isOffered(config, decided)) {
        setDecision(actionId, request.tool_call_id, null);
      }
    }
  }, [actionId, reviews, getDecision, setDecision]);
}

/** Tells the chat that these requests are drawn here, so it draws no second card for them. */
function useHeld(actionId: string): void {
  const setHeld = useSetAtom(heldActionsAtom);
  useLayoutEffect(() => {
    setHeld((ids) => [...ids, actionId]);
    return () => setHeld((ids) => ids.filter((id) => id !== actionId));
  }, [actionId, setHeld]);
}

/** Says when the requests go while the focus was in one of them, wherever that stands. A browser
 *  takes the focus from a button as soon as that is disabled, which is not the reader leaving. */
function useLeft(reviews: Review[], onLeft?: () => void): void {
  const latest = useRef({ reviews, onLeft });
  latest.current = { reviews, onLeft };
  useLayoutEffect(() => {
    const isIn = (node: EventTarget | null) => {
      const card = node instanceof Element ? node.closest('[data-request]') : null;
      return latest.current.reviews.some(
        ({ request }) =>
          card?.contains(document.getElementById(`approval-${request.tool_call_id}`)) === true,
      );
    };
    let isHere = isIn(document.activeElement);
    const enter = ({ target }: FocusEvent) => void (isHere = isIn(target));
    // Removing the final button can blur it before Chromium marks it disabled.
    // A real move to another control is observed by focusin, even across portals.
    document.addEventListener('focusin', enter);
    return () => {
      document.removeEventListener('focusin', enter);
      if (isHere) latest.current.onLeft?.();
    };
  }, []);
}

/** Measures how much of a low window the message field leaves for the requests above it, so that a tall
 *  one scrolls instead of reaching under the header of the chat (`--above` in `style.css`). */
function useRoom(panel: RefObject<HTMLElement>): void {
  useLayoutEffect(() => {
    const band = panel.current?.closest<HTMLElement>('[data-composer-band]');
    const pane = band?.closest<HTMLElement>('[data-chat-pane]');
    if (band == null || pane == null || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      if (panel.current == null) return;
      const field = band.offsetHeight - panel.current.offsetHeight;
      band.style.setProperty('--above', `${pane.clientHeight - field}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    observer.observe(band);
    return () => {
      observer.disconnect();
      band.style.removeProperty('--above');
    };
  }, [panel]);
}

/** The places above the message field, by call. They are state, since a card is put into its place
 *  as soon as that is drawn. */
function usePlaces() {
  const [places, setPlaces] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map());
  const refs = useRef(new Map<string, RefCallback<HTMLElement>>());
  const refFor = useCallback((id: string): RefCallback<HTMLElement> => {
    const known = refs.current.get(id);
    if (known != null) return known;
    const ref: RefCallback<HTMLElement> = (node) =>
      setPlaces((all) => {
        const next = new Map(all);
        if (node == null) next.delete(id);
        else next.set(id, node);
        return next;
      });
    refs.current.set(id, ref);
    return ref;
  }, []);
  return { places, refFor };
}

/**
 * The calls of a run that waits, in their room above the message field. Each request can be moved
 * into the call it asks for and back, on its own: a single one is a card, several share one card
 * and leave it row by row. A press on Approve or Reject decides. The server takes the answers to
 * one stop only all together, so of several the last press sends them.
 */
export default function Requests({
  pendingAction,
  reviews,
  localize,
  action,
  answering = null,
  onRespond,
  onBack,
  onLeft,
}: RequestsProps): ReactElement {
  const { actionId } = pendingAction;
  const { getDecision, getDecisions, getStatus, getRequestDraft, isReady } = useApprovalContext();
  const { submitToolApproval } = useResumeSubmit();
  const [seated, setSeated] = useAtom(seatedCallsAtom);
  const setFolded = useSetAtom(foldedSeatsAtom);
  const seats = useAtomValue(seatsAtom);
  const joined = useAtomValue(joinedAtom);
  const { places, refFor } = usePlaces();
  const panel = useRef<HTMLDivElement>(null);
  useRoom(panel);
  useHeld(actionId);
  useLeft(reviews, onLeft);
  useOffered(actionId, reviews);
  const several = reviews.length > 1;
  const status = getStatus(actionId);
  const reported = useContext(ResumeSubmitContext)?.reportsFailure;
  const rejected = useSubmitFailure(
    actionId,
    status,
    'com_ui_approval_error',
    'com_ui_approval_refused',
  );
  const failure = reported && rejected?.kind !== 'refused' ? undefined : rejected;
  const heading = localize(several ? 'com_ui_review_actions' : 'com_ui_review_action', {
    0: reviews.length,
  });
  const arrival = several ? heading : `${heading}: ${requestTitle(reviews[0], localize)}`;
  const said = useSaid({ pendingAction, reviews, localize, arrival });
  const count = localize(countKey(reviews), {
    0: getDecisions(actionId).length,
    1: reviews.length,
  });

  const seatFor = (id: string) =>
    seated.includes(seatKey(actionId, id)) ? (seats.get(id) ?? null) : null;
  const isListed = ({ request }: Review) => seatFor(request.tool_call_id) == null;
  const listed = reviews.filter(isListed);
  const isJoined = listed.some(({ request }) => request.tool_call_id === joined?.call);
  let list = isJoined ? 'answering' : '';
  if (listed.length === 0) list = 'empty';
  /** With no card left above the message field, the last request says what that card said. */
  const speaker = several && listed.length === 0 ? reviews[reviews.length - 1] : null;

  const target =
    failure?.call ?? (several ? speaker?.request.tool_call_id : reviews[0].request.tool_call_id);
  const groupFailure = target == null ? failure?.text : undefined;
  const blocked = failure?.kind === 'refused' ? target : undefined;
  useLayoutEffect(() => {
    if (blocked == null) return;
    const key = seatKey(actionId, blocked);
    setFolded((calls) => (calls.includes(key) ? calls.filter((call) => call !== key) : calls));
  }, [actionId, blocked, setFolded]);

  const reply =
    !several &&
    !answering &&
    !reported &&
    rejected &&
    rejected.kind !== 'expired' &&
    getDecision(actionId, reviews[0].request.tool_call_id)?.decision === 'respond'
      ? getRequestDraft(actionId, reviews[0].request.tool_call_id)
      : undefined;
  const retry = failure?.kind === 'retry' && (
    <Button
      size="compact-touch"
      variant="submit"
      className="shrink-0"
      disabled={!isReady(actionId)}
      onKeyDown={pressOnce}
      onClick={() => {
        if (isAgain(actionId)) return;
        press(actionId);
        submitToolApproval(actionId);
      }}
    >
      {localize('com_ui_retry')}
    </Button>
  );

  const failedReply = reply?.field ? undefined : reply?.responseText;

  const move = (id: string) => {
    const key = seatKey(actionId, id);
    const inside = seatFor(id) == null;
    if (inside && !isInChat(id)) return;
    const card = document.getElementById(`approval-${id}`)?.closest('[data-traveller]');
    travel({
      call: id,
      inside,
      change: () => {
        setFolded((calls) => calls.filter((call) => call !== key));
        setSeated((calls) => [...calls.filter((call) => call !== key), ...(inside ? [key] : [])]);
      },
    });
    card?.querySelector<HTMLElement>('[data-request-arrow]')?.focus({ preventScroll: true });
  };

  const onClickCapture = (event: MouseEvent) => {
    if (isEcho(event, actionId)) event.stopPropagation();
  };

  return (
    <div
      ref={panel}
      id="pending-tool-approval-panel"
      role={listed.length > 0 ? 'region' : undefined}
      aria-label={listed.length > 0 ? heading : undefined}
      onClickCapture={onClickCapture}
      className="relative z-10 w-full"
    >
      <p className="sr-only" role="status">
        {said}
      </p>
      {several ? (
        <div data-requests={list}>
          <span
            data-shift="edge"
            data-requests-part="edge"
            className="border-border-light bg-surface-secondary rounded-theme-composer border shadow-xs"
            aria-hidden="true"
          />
          <div data-shift="" data-requests-part="head">
            <h2 className="text-text-primary min-w-0 flex-1 text-sm font-medium wrap-anywhere">
              {heading}
            </h2>
            {action}
          </div>
          <More cut="h3" part="list" className="relative min-h-0 flex-1">
            {listed.map(({ request: { tool_call_id: id } }) => (
              <div key={id} ref={refFor(id)} data-shift="" />
            ))}
          </More>
          <div data-shift="" data-requests-part="foot">
            {reviews.length <= MAX_PROGRESS_DOTS && (
              <span className="flex shrink-0 items-center gap-1" aria-hidden="true">
                {reviews.map(({ request }) => (
                  <span
                    key={request.tool_call_id}
                    className={cn(
                      'duration-theme-fast size-1.5 rounded-full transition-colors motion-reduce:transition-none',
                      getDecision(actionId, request.tool_call_id) != null
                        ? 'bg-text-primary'
                        : 'bg-border-heavy',
                    )}
                  />
                ))}
              </span>
            )}
            <p
              className={cn(
                'min-w-0 flex-1 text-xs',
                groupFailure == null ? 'text-text-secondary' : 'text-text-warning',
              )}
              role={groupFailure == null ? undefined : 'alert'}
            >
              {groupFailure ?? count}
            </p>
            {speaker == null && retry}
          </div>
        </div>
      ) : (
        listed.map(({ request: { tool_call_id: id } }) => (
          <div key={id} ref={refFor(id)} data-requests-part="single" />
        ))
      )}
      {reviews.map((review, index) => {
        const id = review.request.tool_call_id;
        const seat = seatFor(id);
        const isAnswered = seat == null && id === answering;
        const sheet = seat == null && id === joined?.call ? joined.sheet : null;
        let place: RequestPlace = seat == null ? 'field' : 'chat';
        if (isAnswered) place = 'joined';
        return (
          <Traveller key={id} home={seat ?? sheet ?? places.get(id) ?? null}>
            <Request
              action={several ? undefined : action}
              actionId={actionId}
              review={review}
              index={several ? index : undefined}
              place={place}
              onMove={seats.has(id) ? () => move(id) : undefined}
              onBack={onBack}
              onRespond={seat == null && onRespond != null ? () => onRespond(id) : undefined}
              failure={id === target ? failure?.text : undefined}
              failedReply={failedReply}
              retry={review === speaker || failedReply ? retry : undefined}
              note={review === speaker && failure == null ? count : undefined}
              localize={localize}
            />
          </Traveller>
        );
      })}
    </div>
  );
}
