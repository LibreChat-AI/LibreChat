import { useRef, useCallback, useEffect } from 'react';
import { useStore } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { Dispatch, MouseEvent, RefObject, SetStateAction } from 'react';
import type { TMessage } from 'librechat-data-provider';
import type { AnchorJumpDetail } from '../../core/markdown/anchor';
import type { ThrottledFunction } from './throttle';
import { reconcileMessageContentLayout } from './messageLayout';
import { ANCHOR_JUMP } from '../../core/markdown/anchor';
import { LANDED, chatHeight, isMoving } from '../travel';
import useScrollToRef from './useScrollToRef';
import { heldActionsAtom } from '../seats';
import { LATE } from './late';

/** What the list's scrolling follows: the rendered thread, its conversation, the pane's
 *  submission state and the viewer's auto-scroll preference. */
export type MessageScrollingInput = {
  messagesTree?: TMessage[] | null;
  conversationId?: string | null;
  isSubmitting: boolean;
  /** A reply that this page did not ask for is being written: a reader at the end stays there. */
  isAnswering?: boolean;
  /** Whether the reader vetoed riding the stream for the current turn. */
  abortScroll: boolean;
  setAbortScroll: Dispatch<SetStateAction<boolean>>;
  /** Whether opening a conversation lands the reader on its newest message. */
  autoScroll: boolean;
  /**
   * Keeps a reader who is on the end there while no reply is running too: rows that settle late,
   * or a pane whose height changes around them. Off by default, which follows a running reply only.
   */
  holdEnd?: boolean;
  /**
   * Whether the thread scrolls to new text while a response is written. Turned off, only the
   * reader moves it, apart from the one trip that brings a message they sent into view.
   */
  followResponse?: boolean;
  /** The message the reader last sent from this pane. */
  sentMessageId?: string | null;
};

/** The scroll machinery of the message list. */
export type MessageScrolling = {
  /** Wraps the rendered thread. */
  contentRef: RefObject<HTMLDivElement>;
  /** The scroll container. */
  scrollableRef: RefObject<HTMLDivElement>;
  /** The zero-height marker after the last row. */
  messagesEndRef: RefObject<HTMLDivElement>;
  /** Jumps to the end marker; absent until the target ref exists. */
  scrollToBottom?: ThrottledFunction;
  /** Scrolls smoothly to the end, from the scroll-to-bottom control. */
  handleSmoothToRef: (event: MouseEvent<HTMLButtonElement>) => void;
  /** Takes the reader to the end and keeps them there, moving the list's own container alone:
   *  `handleSmoothToRef` also scrolls the containers around it, which an embedded list must not. */
  followBottom: (behavior?: ScrollBehavior) => void;
  /** The container's scroll listener. */
  debouncedHandleScroll: () => void;
  /** Reports whether the end marker is in view. */
  handleNearBottomChange: (isNearBottom: boolean) => void;
  /** Ends a smooth trip to the end that is still under way, so it neither moves the reader nor puts
   *  them back on the end when its time is up. Does nothing otherwise. */
  cancelGlide: () => void;
  /** Whether a smooth trip to the end is under way. */
  isGliding: () => boolean;
  /** Puts the reader back where they were, and keeps them on the end only if that is the end. */
  returnTo: (top: number) => void;
  /** Reports content added above the reader, by its height. */
  handleInsertAbove: (height: number) => void;
};

const resizeFollowThreshold = 120;

/** How long a glide is given to land before per-frame following resumes. */
const glideTimeout = 700;

/** Arriving counts from further out than leaving does, because while an answer
 *  streams the end is a moving target: it recedes between the reader's last
 *  wheel tick and the frame that measures it, so someone scrolling all the way
 *  down still lands tens of pixels short. Judging arrival as tightly as
 *  departure means they can never quite catch it. */
const attachThreshold = 150;
const detachThreshold = 24;

/** A finger's arrival is judged against the end itself. It has no ticks to fall short with, and the
 *  last of a drag often settles back a little, which within the wider band read as an arrival. The
 *  slack is for scroll positions that are not whole pixels. */
const touchThreshold = 1;

/** A panel's `grid-template-rows` transition in milliseconds, and the frames that settle it. */
const foldDuration = 240;

/** The frames after a click in which a panel it opened or closed starts to move: the click is
 *  answered before the next frame, which starts the transition, and the one after reports it. */
const foldFrames = 3;

/** How long after submission ends to keep riding terminal layout growth (such as a stopped
 *  notice or action bar) that commits on a follow-up render or ResizeObserver pass. */
const settleWindow = 400;

const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Follows the stream, lands on a conversation's end once its rows mount, and keeps the
 *  reader's position when they scroll away. */
export default function useMessageScrolling({
  messagesTree,
  conversationId,
  isSubmitting,
  isAnswering = false,
  abortScroll,
  setAbortScroll,
  autoScroll,
  holdEnd = false,
  followResponse = true,
  sentMessageId = null,
}: MessageScrollingInput): MessageScrolling {
  const scrollableRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef(true);
  /** The single authority for whether the thread is riding the stream. Driven only
   *  by what the reader does, never by the observer, whose zero-height sentinel
   *  flickers as content grows and was the source of the attach/detach churn. */
  const isStuckRef = useRef(true);
  const isGlidingRef = useRef(false);
  /** Raised wherever a reader gesture lets go of the bottom, so a glide already in
   *  flight knows not to re-pin them when it lands. */
  const glideInterruptedRef = useRef(false);
  /** Stops waiting for the glide in flight to land, by its event and by its time. */
  const retireGlideRef = useRef<() => void>();
  /** Seeded below zero rather than at 0 so the first event after mount is read as
   *  "no previous sample" instead of as a jump down from the top. Every
   *  programmatic move writes the position it left the thread at, so this stands
   *  only until something has actually placed the thread. */
  const lastScrollTopRef = useRef(-1);
  const wasSubmittingRef = useRef(false);
  /** The thread as it was last drawn, to tell when a message arrives that no reply here wrote. */
  const drawnTreeRef = useRef(messagesTree);
  const followResponseRef = useRef(followResponse);
  followResponseRef.current = followResponse;
  /** Seeded with the send that was already there, which a list mounting late must not replay. */
  const sentMessageRef = useRef(sentMessageId);
  const shownConversationRef = useRef(conversationId);
  const suppressNextResizeFollowRef = useRef(false);
  /** Until when the thread's height belongs to a panel the reader has just opened or closed. */
  const foldingUntilRef = useRef(0);
  /** Until when post-submission terminal growth still belongs to the turn that just settled, or to
   *  something in the thread that comes late. */
  const settlingUntilRef = useRef(0);
  /** The finger that last scrolled the thread: where it is, and whether it has moved up through the
   *  thread (down the screen) since it came down. It outlives the touch, whose momentum still
   *  scrolls, and is dropped once a wheel, a key, a mouse or a trip to the end takes over. */
  const fingerRef = useRef<{ y: number; up: boolean } | null>(null);
  /** The width the thread was last laid out at; it outlives the observer, which is rebuilt
   *  whenever a run starts or ends. */
  const contentWidthRef = useRef<number | null>(null);
  const containerHeightRef = useRef<number | null>(null);
  const store = useStore();
  /**
   * Where the reader stood the last time the thread's layout was at rest: how far from the end,
   * and the content height that was measured against. A re-wrap moves the end before anything
   * here hears of it, and the scroll event the browser sends for it arrives ahead of the resize
   * observer, so by then "near the end" already describes the thread after the change. This is
   * the answer from before it.
   */
  const restingRef = useRef<{ distance: number; scrollHeight: number } | null>(null);
  /** The conversation whose newest message has already been landed on, so the
   *  stream deltas that follow cannot re-take a reader who scrolled away. */
  const landedConversationRef = useRef<string | null>(null);

  const getIsNearBottom = useCallback(() => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl) {
      return true;
    }
    const distance = chatHeight(scrollEl) - scrollEl.scrollTop - scrollEl.clientHeight;
    return distance <= resizeFollowThreshold;
  }, []);

  /** The scroll-to-bottom button owns the IntersectionObserver (so its visibility
   * state never re-renders the message tree host) and reports intersection back
   * through this callback.
   *
   * It reports only. The sentinel it watches has no height and is observed at a
   * 0.85 threshold, a ratio a zero-area box cannot reach, so it flickers while an
   * answer streams. Letting it decide whether to ride the stream is what made the
   * thread attach and detach on its own.
   */
  const handleNearBottomChange = useCallback((isNearBottom: boolean) => {
    isNearBottomRef.current = isNearBottom;
  }, []);

  const distanceFromEnd = useCallback(() => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl) {
      return 0;
    }
    return chatHeight(scrollEl) - scrollEl.scrollTop - scrollEl.clientHeight;
  }, []);

  const rememberResting = useCallback(() => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl) {
      return;
    }
    restingRef.current = {
      distance: chatHeight(scrollEl) - scrollEl.scrollTop - scrollEl.clientHeight,
      scrollHeight: chatHeight(scrollEl),
    };
  }, []);

  /** Direction is judged against the last sample, so anything that moves the thread
   *  on the reader's behalf has to leave one behind. A thread opening at its end, or
   *  ridden down by the stream, is placed without the reader touching it; with no
   *  record of where it was put, their first gesture is spent taking the baseline
   *  instead of being obeyed, and a keyboard scroll away from the end is lost. */
  const rememberScrollPosition = useCallback(() => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl) {
      return;
    }
    lastScrollTopRef.current = scrollEl.scrollTop;
  }, []);

  /**
   * Whether the reader is still riding the reply. A finger that has moved the thread up at all lets
   * go here, before anything is written: the scroll event for it may still be on its way when the
   * reply grows, and following first would take the drag back and leave no trace of it. Both the
   * finger and the thread have to have moved, so a tap, or a drag inside a block that scrolls on
   * its own, lets go of nothing.
   */
  const isRiding = useCallback(() => {
    const scrollEl = scrollableRef.current;
    if (
      scrollEl &&
      fingerRef.current?.up &&
      scrollEl.scrollTop < lastScrollTopRef.current &&
      distanceFromEnd() > touchThreshold
    ) {
      isStuckRef.current = false;
      glideInterruptedRef.current = true;
    }
    return isStuckRef.current;
  }, [distanceFromEnd]);

  /**
   * Rows mounting above the reader move the scroll position down by their height, held in
   * place by the browser or by the mount itself, while the reader has not moved at all. The
   * last sample moves with them, so the scroll that follows is judged by what the reader did.
   * Left as it was, a reader scrolling up while a long thread mounted beside a reply read as
   * heading down towards the end, each step adding more than their wheel had taken away, and
   * was handed straight back to the stream they had just left.
   */
  const handleInsertAbove = useCallback((height: number) => {
    if (lastScrollTopRef.current >= 0) {
      lastScrollTopRef.current += height;
    }
  }, []);

  const debouncedHandleScroll = useCallback(() => {
    const scrollEl = scrollableRef.current;
    isNearBottomRef.current = getIsNearBottom();
    if (!scrollEl) {
      return;
    }
    /** A scroll over content of the height last measured is the reader's, or a move made for
     *  them. One over content that has since changed height was sent for a layout change the
     *  resize observer has yet to report, and says nothing of where the reader chose to be. */
    if (restingRef.current == null || restingRef.current.scrollHeight === chatHeight(scrollEl)) {
      rememberResting();
    }

    /** Direction comes from where the thread actually moved, which covers the
     *  wheel, a trackpad and a dragged scrollbar alike. */
    const top = scrollEl.scrollTop;
    const previousTop = lastScrollTopRef.current;
    isRiding();
    lastScrollTopRef.current = top;

    /** A thread opens already scrolled to its end, so the first event carries a
     *  large positive `scrollTop` with nothing to compare it against. Measuring it
     *  from 0 calls it downward, and the gesture that produced it, a reader pushing
     *  up and away from the stream, is swallowed: a single PageUp reads as an
     *  arrival and leaves the thread riding the answer. Take this one as the
     *  baseline and judge direction from the next. */
    if (previousTop < 0) {
      return;
    }

    const movingDown = top >= previousTop;
    const distance = distanceFromEnd();

    /** Arriving is judged here rather than on the wheel tick that started it: the
     *  browser animates wheel scrolling, so at tick time the thread is still far
     *  short of where that tick is taking it, and reading the distance then calls
     *  a gesture that lands on the end a miss. */
    if (movingDown) {
      /** For a finger the end is where it was last drawn: text that has arrived since is not a
       *  distance the reader left. */
      const drawn = restingRef.current?.scrollHeight ?? chatHeight(scrollEl);
      const arrived =
        fingerRef.current == null
          ? distance <= attachThreshold
          : Math.min(distance, drawn - top - scrollEl.clientHeight) <= touchThreshold;
      if (arrived && (top > previousTop || isStuckRef.current)) {
        isStuckRef.current = true;
        if (fingerRef.current) {
          fingerRef.current.up = false;
        }
        /** Cleared unconditionally rather than on a read of the current value.
         *  `Message` raises this on every wheel tick, downward ones included, so
         *  it is set again on the way here; and the value this closure can see is
         *  a render behind, so a conditional clear loses the race and leaves the
         *  ride vetoed for the rest of the answer. The setter no-ops an unchanged
         *  write, so repeating it costs nothing. */
        setAbortScroll(false);
      }
      return;
    }

    if (distance > detachThreshold) {
      isStuckRef.current = false;
      glideInterruptedRef.current = true;
    }
  }, [distanceFromEnd, getIsNearBottom, isRiding, rememberResting, setAbortScroll]);

  const scrollCallback = () => {
    retireGlideRef.current?.();
    isGlidingRef.current = false;
    reconcileMessageContentLayout(scrollableRef.current);
    isNearBottomRef.current = true;
    isStuckRef.current = true;
    fingerRef.current = null;
    rememberScrollPosition();
  };

  const { scrollToRef: scrollToBottom, handleSmoothToRef } = useScrollToRef({
    targetRef: messagesEndRef,
    callback: scrollCallback,
    smoothCallback: () => {
      scrollCallback();
      setAbortScroll(false);
    },
  });

  const startGlide = useCallback((onLand: () => void) => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl) {
      return;
    }
    isGlidingRef.current = true;
    glideInterruptedRef.current = false;
    retireGlideRef.current?.();
    const start = scrollEl.scrollTop;
    /** Content that shrank just before left the thread higher than it was last seen. Judged against
     *  that, the scroll event the browser still owes for it reads as the reader letting go. */
    lastScrollTopRef.current = start;
    const land = () => {
      isGlidingRef.current = false;
      retireGlideRef.current?.();
      onLand();
    };
    /** A jump made just before reports its own end after the glide has set off, from where the
     *  glide started. Taken for the landing, it would call the trip over on its first frame. */
    const arrive = () => {
      if (scrollEl.scrollTop !== start || glideInterruptedRef.current) {
        land();
      }
    };
    scrollEl.addEventListener('scrollend', arrive);
    const timer = setTimeout(land, glideTimeout);
    retireGlideRef.current = () => {
      clearTimeout(timer);
      scrollEl.removeEventListener('scrollend', arrive);
      retireGlideRef.current = undefined;
    };
  }, []);

  /**
   * Ride the bottom of the thread.
   *
   * Written straight to `scrollTop` rather than routed through the throttled
   * `scrollIntoView` helper: an answer arrives a few pixels at a time, so
   * correcting on every frame reads as the text simply flowing upward, while
   * correcting every 145ms reads as a thread that lurches.
   *
   * The glide is for distance only, when a send has to travel from wherever the
   * reader was down to the newest word. Following while one is in flight would
   * cancel it on the first frame.
   */
  const followBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      const scrollEl = scrollableRef.current;
      if (!scrollEl) {
        return;
      }
      if (behavior === 'smooth') {
        fingerRef.current = null;
      }
      const target = Math.max(0, chatHeight(scrollEl) - scrollEl.clientHeight);
      if (Math.abs(scrollEl.scrollTop - target) < 1) {
        return;
      }

      if (behavior !== 'smooth' || prefersReducedMotion()) {
        retireGlideRef.current?.();
        isGlidingRef.current = false;
        scrollEl.scrollTop = target;
        /** Riding the bottom re-affirms that we are on it. The throttled helper this
         *  replaced did the same through its callback, and without it a single
         *  under-reported intersection ends the ride for the rest of the turn. */
        isNearBottomRef.current = true;
        isStuckRef.current = true;
        lastScrollTopRef.current = target;
        return;
      }

      startGlide(() => {
        /** Scrolling up during the glide is the reader taking over. Re-pinning them
         *  here would hand the thread straight back to the stream on the next resize,
         *  and the timeout fires for the whole glide window even once the animation
         *  has visibly settled, so the gesture has to win outright. */
        if (glideInterruptedRef.current) {
          return;
        }
        isNearBottomRef.current = true;
        isStuckRef.current = true;
        /** Following stands down for the whole trip, so anything that streamed in
         *  meanwhile moved the bottom past the target this glide aimed at. Close that
         *  gap on arrival, or a short answer settles a few lines short of its end. */
        const settled = Math.max(0, chatHeight(scrollEl) - scrollEl.clientHeight);
        if (followResponseRef.current && Math.abs(scrollEl.scrollTop - settled) >= 1) {
          scrollEl.scrollTop = settled;
        }
        lastScrollTopRef.current = scrollEl.scrollTop;
      });
      scrollEl.scrollTo({ top: target, behavior: 'smooth' });
    },
    [startGlide],
  );

  const cancelGlide = useCallback(() => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl || !isGlidingRef.current) {
      return;
    }
    glideInterruptedRef.current = true;
    isStuckRef.current = false;
    settlingUntilRef.current = 0;
    /** Writing the position it has reached stops the browser's own animation. */
    const reached = scrollEl.scrollTop;
    scrollEl.scrollTop = reached;
    lastScrollTopRef.current = reached;
  }, []);

  const isGliding = useCallback(() => isGlidingRef.current, []);

  const returnTo = useCallback(
    (top: number) => {
      const scrollEl = scrollableRef.current;
      if (!scrollEl) {
        return;
      }
      cancelGlide();
      scrollEl.scrollTop = top;
      isStuckRef.current = distanceFromEnd() <= detachThreshold;
      isNearBottomRef.current = getIsNearBottom();
      rememberScrollPosition();
      rememberResting();
    },
    [cancelGlide, distanceFromEnd, getIsNearBottom, rememberResting, rememberScrollPosition],
  );

  const clampScrollToContent = useCallback(() => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl) {
      return false;
    }

    const maxScrollTop = Math.max(0, chatHeight(scrollEl) - scrollEl.clientHeight);
    if (scrollEl.scrollTop <= maxScrollTop) {
      return false;
    }

    scrollEl.scrollTop = maxScrollTop;
    isNearBottomRef.current = getIsNearBottom();
    return true;
  }, [getIsNearBottom]);

  const reconcileContentResize = useCallback(
    (shouldFollowResize = true, widthChanged = false) => {
      const resting = restingRef.current;
      const wasOnEnd = resting != null && resting.distance <= detachThreshold;
      if (clampScrollToContent()) {
        return;
      }

      /** A panel opening beside the thread, or the window being dragged, changes the width
       *  the thread is laid out in: every row wraps again and the end moves, though the
       *  reader did nothing and no run is under way. One who was on the end is kept on it,
       *  where they would otherwise be left some way above the newest message with a button
       *  offering to take them back. Decided before the press that may have opened the panel
       *  is weighed: that press was not the reader leaving. Anyone further up is left to the
       *  browser's scroll anchoring, which holds what they are reading in place. "Was on the
       *  end" is read from before the change: by now the end has already moved away. */
      if (widthChanged && isRiding() && wasOnEnd && !isGlidingRef.current) {
        followBottom();
        return;
      }

      const folding = performance.now() < foldingUntilRef.current;
      if (suppressNextResizeFollowRef.current || folding) {
        suppressNextResizeFollowRef.current = false;
        isNearBottomRef.current = getIsNearBottom();
        /** An interaction rarely settles in one frame: a tool result expands, then its
         *  contents arrive and grow it again. Only the first resize is credited to the
         *  gesture, so letting go of the ride has to happen here. Leaving it to the
         *  resize that follows means reading a reader who has just been pushed far up
         *  their own thread as still riding the stream, and handing them back to the
         *  bottom they deliberately left. Where the interaction actually left them
         *  decides it, so one that kept them on the end keeps streaming. It can only let go:
         *  every touch starts with a press, and a reader who had scrolled up a little was
         *  handed back to the reply by the first line that arrived after it. */
        isStuckRef.current = isRiding() && isNearBottomRef.current;
        return;
      }

      /** A glide already on its way to the bottom is heading exactly where this
       *  would put us, and touching the position would cancel it. */
      if (isGlidingRef.current) {
        return;
      }

      /** Deliberately not gated on `abortScroll`. `useMessageProcess` raises that on
       *  any wheel at all, downward ones included, through a 500ms throttle whose
       *  trailing call lands after the gesture has ended: no clear timed to the
       *  gesture can outlive it, which is why scrolling down to the newest word
       *  could never resume the ride while the button, which touches no wheel,
       *  always could. Whether the reader is riding the stream is answered here by
       *  where they actually are and which way they were going. */
      /** With following off, `holdEnd` still covers late rows, though never a running reply.
       *  A short settle window after submission ends covers terminal notices mounted as a run stops. */
      const settling = followResponse && performance.now() < settlingUntilRef.current;
      const riding = holdEnd || settling || (isAnswering && followResponse);
      const following = isSubmitting ? followResponse : riding && wasOnEnd;
      if (shouldFollowResize && following && isRiding()) {
        followBottom();
      }
    },
    [
      clampScrollToContent,
      followBottom,
      followResponse,
      getIsNearBottom,
      holdEnd,
      isAnswering,
      isRiding,
      isSubmitting,
    ],
  );

  /** The container changing height moves the end as well, with no change to the content: a request
   *  that waits takes its room above the message field. Where the reader stood is read against the
   *  height it had, since the end has already moved. */
  const reconcileContainerResize = useCallback(() => {
    const scrollEl = scrollableRef.current;
    const height = containerHeightRef.current;
    if (!scrollEl || height === scrollEl.clientHeight) {
      return;
    }
    containerHeightRef.current = scrollEl.clientHeight;
    if (height == null || (!holdEnd && store.get(heldActionsAtom).length === 0)) {
      return;
    }
    const distance = chatHeight(scrollEl) - scrollEl.scrollTop - height;
    if (distance <= detachThreshold && isRiding() && !isGlidingRef.current) {
      followBottom();
    }
    rememberResting();
  }, [followBottom, holdEnd, isRiding, rememberResting, store]);

  useEffect(() => {
    const contentEl = contentRef.current;
    const scrollEl = scrollableRef.current;
    if (!contentEl || typeof ResizeObserver === 'undefined') {
      return;
    }

    /** Both in one, since both can change in the same frame, and then the content comes first. */
    const observer = new ResizeObserver((entries) => {
      const ofContent = entries.filter(({ target }) => target !== scrollEl);
      const width = ofContent[ofContent.length - 1]?.contentRect.width;
      const previous = contentWidthRef.current;
      if (width != null) {
        contentWidthRef.current = width;
      }
      /** A move places the thread itself. */
      if (isMoving()) {
        return;
      }
      if (entries.length === 0 || ofContent.length > 0) {
        reconcileContentResize(true, width != null && previous != null && width !== previous);
        rememberResting();
      }
      if (entries.length === 0 || entries.some(({ target }) => target === scrollEl)) {
        reconcileContainerResize();
      }
    });
    observer.observe(contentEl);
    if (scrollEl) {
      containerHeightRef.current ??= scrollEl.clientHeight;
      observer.observe(scrollEl);
    }
    return () => observer.disconnect();
  }, [reconcileContainerResize, reconcileContentResize, rememberResting]);

  /** A frame that shows a page has its height only once that has loaded, which no window after the
   *  reply is sure to cover. */
  useEffect(() => {
    const expect = () => {
      settlingUntilRef.current = performance.now() + settleWindow;
    };
    document.addEventListener(LATE, expect);
    return () => document.removeEventListener(LATE, expect);
  }, []);

  /** Where a move left the reader is where they chose to be, as after any press in the thread. */
  useEffect(() => {
    const land = () => {
      containerHeightRef.current = scrollableRef.current?.clientHeight ?? null;
      isNearBottomRef.current = getIsNearBottom();
      isStuckRef.current = isRiding() && isNearBottomRef.current;
      rememberResting();
    };
    document.addEventListener(LANDED, land);
    return () => document.removeEventListener(LANDED, land);
  }, [getIsNearBottom, isRiding, rememberResting]);

  useEffect(() => {
    const contentEl = contentRef.current;
    if (!contentEl) {
      return;
    }

    const suppressNextResizeFollow = () => {
      suppressNextResizeFollowRef.current = true;
      settlingUntilRef.current = 0;
    };

    /** A panel takes many frames to reach its height, and each of them is the reader's doing as
     *  much as the first: following any would carry off the header they have just pressed. It is
     *  told by when it starts, not by what was pressed, since a panel also closes from a floating
     *  button or a rail. One that starts later is the reply's own, and is followed like the rest. */
    let pressFrame = 0;
    const onClick = () => {
      cancelAnimationFrame(pressFrame);
      let left = foldFrames;
      const count = () => {
        left -= 1;
        pressFrame = left > 0 ? requestAnimationFrame(count) : 0;
      };
      pressFrame = requestAnimationFrame(count);
    };
    const onTransitionRun = (event: TransitionEvent) => {
      if (event.propertyName === 'grid-template-rows' && pressFrame !== 0) {
        foldingUntilRef.current = performance.now() + foldDuration;
      }
    };

    contentEl.addEventListener('pointerdown', suppressNextResizeFollow, true);
    contentEl.addEventListener('keydown', suppressNextResizeFollow, true);
    contentEl.addEventListener('click', onClick, true);
    contentEl.addEventListener('transitionrun', onTransitionRun);
    return () => {
      cancelAnimationFrame(pressFrame);
      contentEl.removeEventListener('pointerdown', suppressNextResizeFollow, true);
      contentEl.removeEventListener('keydown', suppressNextResizeFollow, true);
      contentEl.removeEventListener('click', onClick, true);
      contentEl.removeEventListener('transitionrun', onTransitionRun);
    };
  }, []);

  useEffect(() => {
    const scrollEl = scrollableRef.current;
    if (!scrollEl || typeof window === 'undefined') {
      return;
    }

    /** Direction decides, not position. Heading up lets go at once and stays let
     *  go, however close to the end the reader still is; anything position-based
     *  drags them back before they have cleared the band, which reads as the
     *  thread refusing to be scrolled.
     *
     *  Heading down only re-attaches on arrival at the end.
     *
     *  `Message` aborts auto-scroll on `wheel` alone, and a tick against the end
     *  moves nothing and so fires no `scroll`, leaving that flag set with nothing
     *  to clear it. Clearing it on arrival is what lets the ride resume; the
     *  button escaped the problem only by never touching the wheel. */
    /** An upward tick releases immediately, without waiting to see where it lands.
     *  Re-attaching is left entirely to arrival, handled on scroll.
     *
     *  A downward tick clears the abort flag outright. `Message` raises it on any
     *  wheel at all, and a tick against the end moves nothing, so it fires no
     *  `scroll` for the arrival handler to answer: the last tick of scrolling down
     *  to the newest word leaves the ride vetoed with nothing left to lift it.
     *  Scrolling down is never an intent to abandon the stream. */
    const onWheel = (event: WheelEvent) => {
      fingerRef.current = null;
      if (event.deltaY < 0) {
        isStuckRef.current = false;
        glideInterruptedRef.current = true;
        settlingUntilRef.current = 0;
        return;
      }
      /** Next frame, not now: React binds `Message`'s handler at the root, above
       *  this container, so it runs after this one and would put the flag straight
       *  back. Clearing once the event has finished dispatching is what makes it
       *  stick. */
      window.requestAnimationFrame(() => setAbortScroll(false));
    };

    const onTouchStart = (event: TouchEvent) => {
      fingerRef.current = { y: event.touches[0].clientY, up: false };
    };
    const onTouchMove = (event: TouchEvent) => {
      const y = event.touches[0].clientY;
      const finger = fingerRef.current;
      const up = finger != null && (finger.up || y > finger.y);
      if (up) {
        settlingUntilRef.current = 0;
      }
      fingerRef.current = { y, up };
    };
    /** A touch presses first, so its own `touchstart` follows this and has the last word. */
    const dropFinger = () => {
      fingerRef.current = null;
    };
    const onAnchorJump = (event: Event) => {
      const detail = (event as CustomEvent<AnchorJumpDetail>).detail;
      if (detail == null) {
        return;
      }
      const startHeight = chatHeight(scrollEl);
      const landAnchor = () => {
        const distance = distanceFromEnd();
        const drawnDistance = startHeight - scrollEl.scrollTop - scrollEl.clientHeight;
        const movingDown = detail.top >= detail.from;
        const effectiveDistance = movingDown ? Math.min(distance, drawnDistance) : distance;
        const threshold = movingDown ? attachThreshold : detachThreshold;
        const nearEnd = !glideInterruptedRef.current && effectiveDistance <= threshold;
        isStuckRef.current = nearEnd;
        isNearBottomRef.current = nearEnd || getIsNearBottom();
        if (nearEnd) {
          setAbortScroll(false);
          const settled = Math.max(0, chatHeight(scrollEl) - scrollEl.clientHeight);
          if (
            followResponseRef.current &&
            chatHeight(scrollEl) > startHeight &&
            Math.abs(scrollEl.scrollTop - settled) >= 1
          ) {
            scrollEl.scrollTop = settled;
          }
        }
        rememberScrollPosition();
        rememberResting();
      };

      settlingUntilRef.current = 0;
      fingerRef.current = null;
      suppressNextResizeFollowRef.current = false;

      if (!detail.smooth) {
        retireGlideRef.current?.();
        isGlidingRef.current = false;
        glideInterruptedRef.current = false;
        landAnchor();
        return;
      }

      startGlide(landAnchor);
    };

    scrollEl.addEventListener('wheel', onWheel, { passive: true });
    scrollEl.addEventListener('touchstart', onTouchStart, { passive: true });
    scrollEl.addEventListener('touchmove', onTouchMove, { passive: true });
    scrollEl.addEventListener('pointerdown', dropFinger);
    scrollEl.addEventListener('keydown', dropFinger);
    scrollEl.addEventListener(ANCHOR_JUMP, onAnchorJump);
    return () => {
      scrollEl.removeEventListener('wheel', onWheel);
      scrollEl.removeEventListener('touchstart', onTouchStart);
      scrollEl.removeEventListener('touchmove', onTouchMove);
      scrollEl.removeEventListener('pointerdown', dropFinger);
      scrollEl.removeEventListener('keydown', dropFinger);
      scrollEl.removeEventListener(ANCHOR_JUMP, onAnchorJump);
    };
  }, [
    distanceFromEnd,
    getIsNearBottom,
    rememberResting,
    rememberScrollPosition,
    setAbortScroll,
    startGlide,
  ]);

  useEffect(() => () => retireGlideRef.current?.(), []);

  useEffect(() => {
    const drawn = drawnTreeRef.current;
    drawnTreeRef.current = messagesTree;
    if (!messagesTree || messagesTree.length === 0) {
      return;
    }

    if (!messagesEndRef.current || !scrollableRef.current) {
      return;
    }

    const unseen = sentMessageId !== sentMessageRef.current;
    if (!followResponse) {
      /** The send comes before its rows do, so the trip waits for the message to be drawn. */
      const row = unseen && sentMessageId ? document.getElementById(sentMessageId) : null;
      if (row != null && contentRef.current?.contains(row)) {
        sentMessageRef.current = sentMessageId;
        followBottom('smooth');
      }
      return;
    }
    sentMessageRef.current = sentMessageId;

    const startedSubmitting = isSubmitting && !wasSubmittingRef.current;
    const endedSubmitting = !isSubmitting && wasSubmittingRef.current;

    if (!isSubmitting) {
      wasSubmittingRef.current = false;
      /** Keep a reader riding the bottom anchored when a terminal notice or footer mounts on or
       *  immediately after the settling commit, without jumping back a scrolled reader. */
      const canSettleFollow =
        abortScroll !== true &&
        isRiding() &&
        !isGlidingRef.current &&
        performance.now() >= foldingUntilRef.current;
      /** The thread was read again, with what a schedule or a run started elsewhere wrote into it.
       *  Where the reader stood is read from before that: the end has moved by now. */
      const arrived =
        drawn != null &&
        drawn !== messagesTree &&
        drawn[0]?.conversationId === messagesTree[0].conversationId &&
        (restingRef.current?.distance ?? Infinity) <= detachThreshold;
      if ((endedSubmitting || arrived) && canSettleFollow) {
        settlingUntilRef.current = performance.now() + settleWindow;
      }
      if (performance.now() < settlingUntilRef.current && canSettleFollow) {
        followBottom();
        rememberResting();
      }
    }

    /** The start of a turn is spent only once it can be acted on. A reader who
     *  scrolled away during the last answer leaves the abort flag raised, and
     *  nothing lowers it until the next connection opens, which is after this effect
     *  has already seen the send. Marking the turn as started on that first pass
     *  spent it against a closed gate: by the time the flag cleared there was no
     *  start left to honour and the reader was still detached, so the answer they
     *  had just asked for streamed on offscreen. */
    if (isSubmitting && abortScroll !== true) {
      wasSubmittingRef.current = true;
      /** Sending re-attaches: the reader asked for this answer, so take them to it.
       *  The one long trip of a turn, and the only one worth animating. */
      if (startedSubmitting) {
        isNearBottomRef.current = true;
        isStuckRef.current = true;
        followBottom('smooth');
      } else if (
        isRiding() &&
        !isGlidingRef.current &&
        performance.now() >= foldingUntilRef.current
      ) {
        /** Every delta of the answer reruns this effect, and a plain follow writes
         *  scrollTop outright, which cancels an animation on its first frame. The
         *  glide is left to finish the trip it started. */
        followBottom();
      }
    }

    return () => {
      if (abortScroll === true) {
        scrollToBottom?.cancel();
      }
    };
  }, [
    isSubmitting,
    messagesTree,
    scrollToBottom,
    abortScroll,
    followBottom,
    followResponse,
    isRiding,
    rememberResting,
    sentMessageId,
  ]);

  /**
   * Land on the newest message when a conversation is opened.
   *
   * Keyed on the conversation whose rows are actually MOUNTED, not on the id
   * alone. The id reaches this hook a commit or more before the tree does, and
   * firing on it scrolled the outgoing thread to its end and then never ran
   * again: the reader was left wherever that put them, which on a long thread
   * is the top. Waiting for the rendered tree to name the same conversation
   * costs nothing and is the only moment `messages-end` is where the reader
   * expects it.
   *
   * One landing per conversation: the tree's identity changes on every stream
   * delta and cache reconcile, and re-running on those would drag a reader who
   * has scrolled away back to the bottom.
   */
  useEffect(() => {
    const previousConversationId = shownConversationRef.current;
    shownConversationRef.current = conversationId;

    if (!autoScroll) {
      /** Switching the setting off releases the landing, so switching it back
       *  on while the same conversation is open honours it again. */
      landedConversationRef.current = null;
      return;
    }

    if (conversationId == null || conversationId === Constants.NEW_CONVO) {
      return;
    }

    if (!scrollToBottom || !messagesEndRef.current || !scrollableRef.current) {
      return;
    }

    /** Rows are gated by the progressive mount window during a first commit,
     *  but that window only ever grows UPWARD from the newest row, so the end
     *  of the mounted content is already the end of the thread. */
    if (!messagesTree?.length) {
      return;
    }

    /** Same fallback `MessagesView` uses to key the mount window: a tree whose
     *  rows carry no conversation id is taken to be this conversation's, so a
     *  locally-built thread still lands instead of waiting forever. */
    const renderedConversationId = messagesTree[0]?.conversationId ?? conversationId;
    if (renderedConversationId !== conversationId) {
      return;
    }

    if (landedConversationRef.current === conversationId) {
      return;
    }

    landedConversationRef.current = conversationId;
    /** A new chat is given its id while its first response is written: nothing was opened. */
    if (!followResponse && isSubmitting && previousConversationId === Constants.NEW_CONVO) {
      return;
    }
    scrollToBottom();
  }, [autoScroll, conversationId, followResponse, isSubmitting, messagesTree, scrollToBottom]);

  return {
    contentRef,
    scrollableRef,
    messagesEndRef,
    scrollToBottom,
    handleSmoothToRef,
    followBottom,
    cancelGlide,
    isGliding,
    returnTo,
    debouncedHandleScroll,
    handleNearBottomChange,
    handleInsertAbove,
  };
}
