import { useLayoutEffect, useState } from 'react';
import type { MarkLink } from '../bridge';
import type { Size } from './model';

const measure = ({ clientWidth, clientHeight }: HTMLElement): Size => ({
  width: Math.max(1, clientWidth),
  height: Math.max(1, clientHeight),
});

/** The room that there is for the page. */
export function useRoom(stage: HTMLElement): Size {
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

/** Keeps the page at the size that the marks were drawn at, so that they stay in their places. */
export function useFit(
  { fit }: MarkLink,
  room: Size,
  { width, height }: Size,
  isInert: boolean,
): number {
  const scale = Math.min(1, room.width / width, room.height / height);
  useLayoutEffect(() => {
    fit({ width, height, scale, isInert });
  }, [fit, width, height, scale, isInert]);
  useLayoutEffect(() => () => fit(null), [fit]);
  return scale;
}
