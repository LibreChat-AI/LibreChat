import { useEffect, useMemo, useRef, useCallback } from 'react';
import type { MouseEventHandler, RefObject } from 'react';
import type { ThrottledFunction } from './throttle';
import { throttle } from './throttle';

type TUseScrollToRef = {
  targetRef: RefObject<HTMLDivElement>;
  callback: () => void;
  smoothCallback: () => void;
};

type ScrollToRefReturn = {
  scrollToRef?: ThrottledFunction;
  handleSmoothToRef: MouseEventHandler<HTMLButtonElement>;
};

export default function useScrollToRef({
  targetRef,
  callback,
  smoothCallback,
}: TUseScrollToRef): ScrollToRefReturn {
  const callbacksRef = useRef({ callback, smoothCallback });
  useEffect(() => {
    callbacksRef.current = { callback, smoothCallback };
  }, [callback, smoothCallback]);

  const scrollToRef = useMemo(
    () =>
      throttle(() => {
        targetRef.current?.scrollIntoView({ behavior: 'instant' });
        callbacksRef.current.callback();
      }, 145),
    [targetRef],
  );

  const scrollToRefSmooth = useMemo(
    () =>
      throttle(() => {
        targetRef.current?.scrollIntoView({ behavior: 'smooth' });
        callbacksRef.current.smoothCallback();
      }, 750),
    [targetRef],
  );

  useEffect(
    () => () => {
      scrollToRef.cancel();
      scrollToRefSmooth.cancel();
    },
    [scrollToRef, scrollToRefSmooth],
  );

  /** Stable, so the memoized scroll button it is handed to skips the frames of a streaming reply. */
  const handleSmoothToRef = useCallback<MouseEventHandler<HTMLButtonElement>>(
    (e) => {
      e.preventDefault();
      scrollToRefSmooth();
    },
    [scrollToRefSmooth],
  );

  return {
    scrollToRef,
    handleSmoothToRef,
  };
}
