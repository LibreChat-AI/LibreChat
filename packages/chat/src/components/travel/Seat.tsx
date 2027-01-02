import { useCallback, useMemo, useRef } from 'react';
import { useAtom, useAtomValue, useSetAtom } from 'jotai';
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import type { Seat } from '../../react/seats';
import {
  seatKey,
  seatsAtom,
  SeatContext,
  foldedSeatsAtom,
  seatedCallsAtom,
} from '../../react/seats';
import useExpandCollapse from '../parts/useExpandCollapse';

/**
 * A waiting call and, under its row, the place its request can stand in. While it stands there, the
 * row opens and closes the request in place of the call's own details, which say the same.
 */
export default function Seated({
  call,
  actionId,
  children,
}: {
  call: string;
  actionId?: string;
  children: ReactNode;
}): ReactElement {
  const key = actionId == null ? null : seatKey(actionId, call);
  const moved = useAtomValue(seatedCallsAtom);
  const [folded, setFolded] = useAtom(foldedSeatsAtom);
  const setSeats = useSetAtom(seatsAtom);
  const open = key == null || !folded.includes(key);
  const { style, ref: panel } = useExpandCollapse(open);
  const seat = useMemo<Seat | null>(() => {
    if (key == null || !moved.includes(key)) return null;
    const toggle = () =>
      setFolded((calls) =>
        calls.includes(key) ? calls.filter((id) => id !== key) : [...calls, key],
      );
    return { open, toggle };
  }, [moved, open, key, setFolded]);

  const known = useRef<HTMLElement | null>(null);
  const setRoom = useCallback(
    (node: HTMLDivElement | null) => {
      /** The same call can be drawn again beside the chat, where no request goes. */
      if (node != null && node.closest('[data-chat-view]') == null) return;
      const before = known.current;
      known.current = node;
      setSeats((seats) =>
        node == null && seats.get(call) !== before ? seats : new Map(seats).set(call, node),
      );
    },
    [call, setSeats],
  );
  return (
    <>
      <SeatContext.Provider value={seat}>{children}</SeatContext.Provider>
      <div
        data-seat={call}
        className="tool-call-expand"
        style={
          {
            '--tool-expand-rows': style.gridTemplateRows,
            '--tool-expand-opacity': style.opacity,
            '--tool-expand-transition': style.transition,
          } as CSSProperties
        }
      >
        <div ref={panel} className="min-h-0 overflow-hidden">
          {/* The request is put in here as it is (`Traveller`), so React draws nothing in it. */}
          <div ref={setRoom} data-seat-room="" className="not-empty:pb-2" />
        </div>
      </div>
    </>
  );
}
