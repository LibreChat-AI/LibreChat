import { useLayoutEffect } from 'react';
import { atom, useSetAtom } from 'jotai';
import type { RefObject } from 'react';

export interface SidebarSlide {
  /** How many times as wide what stands beside the sidebar is at the end as at the start. */
  growth: number;
}

/** Set for as long as the sidebar's width is moving by itself. */
export const sidebarSlideAtom = atom<SidebarSlide | null>(null);

const isWidth = (animation: Animation): boolean =>
  animation instanceof CSSTransition && animation.transitionProperty === 'width';

const pixels = (frame: ComputedKeyframe | undefined): number => parseFloat(String(frame?.width));

/**
 * Tells of the sidebar's own width transition, before its first frame is drawn. Where there is
 * none (reduced motion, a drag, the keyboard shortcut) nothing is told, and a transition that is
 * cancelled ends it as well.
 */
export default function useSidebarSlide(ref: RefObject<HTMLElement>, width: string): void {
  const setSlide = useSetAtom(sidebarSlideAtom);
  useLayoutEffect(() => {
    const aside = ref.current;
    const room = aside?.parentElement;
    const transition = aside?.getAnimations?.().find(isWidth);
    if (!room || !transition || !(transition.effect instanceof KeyframeEffect)) {
      return;
    }
    const frames = transition.effect.getKeyframes();
    const from = pixels(frames[0]);
    const to = pixels(frames[frames.length - 1]);
    const total = room.clientWidth;
    if (!(total > from) || !(total > to)) {
      return;
    }
    const slide = { growth: (total - to) / (total - from) };
    /** Another slide may have begun since. */
    const end = () => setSlide((current) => (current === slide ? null : current));
    setSlide(slide);
    transition.finished.then(end, end);
    return end;
  }, [ref, width, setSlide]);
}
