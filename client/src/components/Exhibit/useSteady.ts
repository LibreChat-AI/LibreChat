import { useContext, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { RoomGrowthContext } from './room';

/**
 * Gives the page of an artifact one width while its room moves, the larger of the two it goes
 * between, so that it lays itself out once and not on every frame. What is too wide meanwhile is
 * cut off at the end of the line; the side where reading begins moves with the room.
 */
export default function useSteady(box: RefObject<HTMLElement>, isFitted: boolean): void {
  const growth = useContext(RoomGrowthContext);
  const held = useRef(0);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) {
      return;
    }
    if (growth === null || isFitted) {
      held.current = 0;
      element.style.width = '';
      return;
    }
    const room = element.parentElement?.getBoundingClientRect().width ?? 0;
    /** A move that turns back begins in the middle, where the page is still at its larger width. */
    held.current = Math.max(held.current, room, room * growth);
    element.style.width = `${held.current}px`;
  }, [box, growth, isFitted]);
}
