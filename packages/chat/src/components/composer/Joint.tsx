import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { cn } from '@librechat/client';
import { useAtom, useSetAtom } from 'jotai';
import type { ReactElement, ReactNode, RefObject } from 'react';
import { dockAtom, joinedAtom } from '../../react/joint';
import { isStill, land } from '../travel';
import Leaving from './Leaving';

/** Room left between the box and the top of the chat. */
const HEAD_ROOM = 60;
/** The least room a request gets, however tall the field is. */
const LEAST_ROOM = 120;
/** Ends the move where the browser never says that it ended. */
const LATEST_MS = 420;
/** The way of a request that cannot be seen from where it stands. */
const UNSEEN_WAY = 24;

export interface JointRequest {
  /** The call whose answer the message field writes, or nothing while it writes messages. */
  call: string | null;
  /** The conversation. A request that belongs to another one leaves without moving. */
  scope: string;
  /** The call asks a question. That one comes down from the chat and stands on top of the field,
   *  inside its box, so nothing has to be drawn around both. */
  asks?: boolean;
}

type Shown = { call: string | null; drawn: string | null; scope?: string };

/** The card of a request, wherever it stands. */
const cardOf = (call: string) =>
  document.getElementById(`approval-${call}`)?.closest<HTMLElement>('[data-request]') ?? null;

/** Measures the way from a card to the field and hands it to the styles, which count with it. The
 *  card is still in its place here. */
function measure(host: HTMLElement, field: HTMLElement, card: HTMLElement): void {
  const { style } = host;
  style.transition = 'none';
  style.setProperty('--join', '0');
  const group = card.closest<HTMLElement>('[data-requests]');
  const [from, to] = [card.getBoundingClientRect(), field.getBoundingClientRect()];
  const slot = card.querySelector<HTMLElement>('[data-request-part="slot"]')?.offsetHeight ?? 0;
  const pad = group == null ? 0 : parseFloat(getComputedStyle(group).paddingTop) || 0;
  const bottom = from.bottom + pad;
  const isSeen = from.height > 0 && bottom > UNSEEN_WAY && from.top < to.top - UNSEEN_WAY;
  const sizes = {
    '--home': from.height,
    '--slot': slot,
    '--travel': isSeen ? bottom - to.top : UNSEEN_WAY,
    '--group': group?.getBoundingClientRect().height ?? 0,
    '--words': from.height - slot + pad,
  };
  Object.entries(sizes).forEach(([name, size]) => style.setProperty(name, `${size}px`));
  style.setProperty('--away', isSeen ? '0' : '1');
}

/** Lets the move begin from where `measure` left it. */
function release(host: HTMLElement): void {
  host.style.removeProperty('--join');
  void host.offsetHeight;
  host.style.removeProperty('transition');
  void host.offsetHeight;
}

/** How tall a request may get on the field: up to the top of the chat. The field grows as it is
 *  written in, and the keyboard of a phone changes the rest. */
function useRoom(surface: RefObject<HTMLElement>, isUsed: boolean): void {
  useLayoutEffect(() => {
    const host = surface.current;
    if (host == null || !isUsed) return undefined;
    const field = host.querySelector<HTMLElement>(':scope > [data-joint-part="field"]') ?? host;
    const limit = () => {
      const chat = document.querySelector('[data-chat-view]')?.parentElement ?? document.body;
      const { bottom, height } = field.getBoundingClientRect();
      const room = bottom - height - chat.getBoundingClientRect().top - HEAD_ROOM;
      host.style.setProperty('--field', `${height}px`);
      host.style.setProperty('--room', `${Math.max(LEAST_ROOM, room)}px`);
    };
    limit();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(limit);
    observer?.observe(field);
    window.addEventListener('resize', limit);
    window.visualViewport?.addEventListener('resize', limit);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', limit);
      window.visualViewport?.removeEventListener('resize', limit);
    };
  }, [surface, isUsed]);
}

/**
 * Joins a waiting request and the message field into one box, and parts them again. A sheet starts
 * where the card of the request stands, comes down to the field and goes around it. The card itself
 * stands on that sheet, so its words are the same ones all the way.
 *
 * Everything that moves follows from one number, `--join` in `style.css`, and only that number has a
 * transition. A press in the middle turns the move around from wherever it is, and nothing around
 * it is laid out again: the card keeps its room above the field, and the sheet floats.
 */
export default function Joint({
  request,
  line,
  tint,
  above,
  popovers,
  children,
}: {
  /** Absent while nothing waits: the field then draws its own line and shadow. */
  request?: JointRequest;
  /** The corners and the line of the field, drawn apart from it while a request waits. */
  line: string;
  /** What a temporary chat lays over the ground of the field. */
  tint?: string | false;
  above?: ReactNode;
  popovers?: ReactNode;
  children: ReactNode;
}): ReactElement {
  const root = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [joined, setJoined] = useAtom(joinedAtom);
  const [isIn, setIn] = useState(false);
  const shown = useRef<Shown>({ call: null, drawn: null });
  const { scope, asks = false } = request ?? {};
  const call = asks ? null : (request?.call ?? null);
  /** The question that is one box with the field. */
  const asked = asks ? (request?.call ?? null) : null;
  const setDock = useSetAtom(dockAtom);
  const isDrawn = joined != null && joined.call === shown.current.drawn;

  const finish = useCallback(() => {
    if (shown.current.call != null || shown.current.drawn == null) return;
    shown.current.drawn = null;
    setJoined(null);
  }, [setJoined]);

  const begin = useCallback(
    (next: string) => {
      const [host, field, into] = [root.current, surface.current, sheet.current];
      land();
      const card = cardOf(next);
      if (host == null || field == null || into == null || card == null) return;
      /** A press in the frame a card is on its way back finds it on the sheet still. */
      const isThere = into.contains(card);
      if (!isThere) measure(host, field, card);
      shown.current.drawn = next;
      setJoined({ call: next, sheet: into });
      if (!isThere) release(host);
    },
    [setJoined],
  );

  useLayoutEffect(() => {
    const now = shown.current;
    if (now.scope !== scope) {
      now.scope = scope;
      if (now.drawn != null) setJoined(null);
      now.drawn = null;
      now.call = null;
    }
    if (now.call === call) return;
    now.call = call;
    if (call != null && now.drawn !== call) begin(call);
    setIn(call != null);
    if (isStill()) finish();
  }, [call, scope, begin, finish, setJoined]);

  useEffect(() => {
    if (isIn || !isDrawn) return undefined;
    const timer = window.setTimeout(finish, LATEST_MS);
    return () => window.clearTimeout(timer);
  }, [isIn, isDrawn, finish]);

  useEffect(
    () => () => {
      if (shown.current.drawn != null) setJoined(null);
    },
    [setJoined],
  );
  useRoom(surface, request != null);

  return (
    <div
      ref={root}
      className="flex w-full min-w-0 flex-col"
      data-joint={isIn ? 'in' : 'out'}
      data-joint-drawn={isDrawn ? '' : undefined}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === '--join') finish();
      }}
    >
      {above}
      <div className="flex w-full items-center">
        {popovers}
        <div
          ref={surface}
          data-joint-part="surface"
          className="relative flex w-full min-w-0 grow flex-col"
        >
          <Leaving
            call={asked}
            scope={scope}
            box={cn('bg-surface-composer shadow-xs', line, tint)}
          />
          {request != null && (
            <>
              <span
                data-joint-part="line"
                className={cn(
                  'pointer-events-none shadow-xs',
                  line,
                  asks && ['bg-surface-composer', tint],
                )}
                aria-hidden="true"
              />
              {asks && <div ref={setDock} data-dock="" />}
              <div
                ref={sheet}
                data-joint-part="sheet"
                className={cn('bg-surface-composer shadow-xs', line, tint)}
              >
                <span
                  data-joint-part="ground"
                  className="border-border-light bg-surface-secondary border"
                  aria-hidden="true"
                />
              </div>
            </>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}
