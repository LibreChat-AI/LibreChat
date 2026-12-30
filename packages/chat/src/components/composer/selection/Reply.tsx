import { useRef, useMemo, useState, useEffect, useCallback, useLayoutEffect } from 'react';
import { useStore } from 'jotai';
import { Mic, Square, ArrowUp } from 'lucide-react';
import {
  cn,
  IconButton,
  ToastContext,
  useLocalize,
  TooltipAnchor,
  useToastContext,
  TextareaAutosize,
  composerSurfaceOutline,
} from '@librechat/client';
import type { ReactElement, ReactNode } from 'react';
import type { ReplyTarget } from '../../../react/replies';
import type { Spot } from './position';
import { keepReply, readReply, stagePassage, countPassages } from '../../../react/replies';
import { MAX_QUOTE_COUNT } from '../../../core/steer/steer';
import { inView, spotAt } from './position';

/** The field as a dictation writes into it. */
export type ReplyField = {
  read: () => string;
  write: (text: string) => void;
  /** Adds the reply to the message. False when it could not, and the field keeps it. */
  submit: (text: string) => boolean;
};

export type ReplyDictation = {
  active: boolean;
  transcribing: boolean;
  startDisabled: boolean;
  /** Why it cannot record here, in words for the person. */
  unavailable?: string | null;
  start: () => void;
  stopToComposer: () => void;
  stopAndSend: () => void;
};

/** A hook, called by the open field alone, so that a recording draws nothing else. What it reports
 *  through the toast context is shown at the field. */
export type UseReplyDictation = (field: ReplyField) => ReplyDictation;

/** The name the passage is marked under while the field has the focus, see the theme's `parts.css`. */
const HIGHLIGHT = 'lc-quoted-passage';

const mark = (ranges: Range[]): void => {
  if (typeof Highlight !== 'undefined') {
    CSS.highlights?.set(HIGHLIGHT, new Highlight(...ranges));
  }
};

const unmark = (): void => {
  if (typeof Highlight !== 'undefined') {
    CSS.highlights?.delete(HIGHLIGHT);
  }
};

type BubbleProps = {
  text: string;
  notice: string;
  field: ReplyField;
  target: ReplyTarget;
  dictation?: ReplyDictation;
  onNotice: (text: string) => void;
  /** `escaped` when the keyboard closed it. */
  onDismiss: (escaped: boolean) => void;
};

function Bubble({ text, notice, field, target, dictation, onNotice, onDismiss }: BubbleProps) {
  const localize = useLocalize();
  const bubbleRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const recording = dictation?.active === true;
  const busy = recording || dictation?.transcribing === true;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  /** The position is written straight to the element: following a scroll draws nothing. */
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble) {
      return;
    }
    let frame = 0;
    let marked: Range[] | undefined;
    let spot: Spot | null = null;

    const place = () => {
      const size = bubble.getBoundingClientRect();
      const anchor = target.measure();
      const ranges = target.ranges?.();
      if (ranges && ranges !== marked) {
        marked = ranges;
        mark(ranges);
      }
      if (anchor) {
        spot = spotAt(anchor, size, target.touch, spot?.side);
      } else {
        /** Its passage is out of view. The field stays where it was: it is being typed in. */
        spot = inView(spot ?? { top: window.innerHeight, left: 0, side: 'above' }, size);
      }
      bubble.style.top = `${spot.top}px`;
      bubble.style.left = `${spot.left}px`;
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };

    place();
    const input = fieldRef.current;
    input?.focus({ preventScroll: true });
    input?.setSelectionRange(input.value.length, input.value.length);

    const visual = window.visualViewport;
    const resized = new ResizeObserver(schedule);
    const redrawn = new MutationObserver(schedule);
    resized.observe(bubble);
    if (target.source) {
      redrawn.observe(target.source, { subtree: true, childList: true, characterData: true });
    }
    document.addEventListener('scroll', schedule, { capture: true, passive: true });
    window.addEventListener('resize', schedule);
    visual?.addEventListener('resize', schedule);
    visual?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      resized.disconnect();
      redrawn.disconnect();
      document.removeEventListener('scroll', schedule, { capture: true });
      window.removeEventListener('resize', schedule);
      visual?.removeEventListener('resize', schedule);
      visual?.removeEventListener('scroll', schedule);
      unmark();
    };
  }, [target]);

  /** A press outside closes it, but not one that scrolls the page by touch, nor any while a
   *  recording would be lost with it. */
  useEffect(() => {
    let pressed = false;
    const outside = (event: PointerEvent) =>
      !busyRef.current &&
      event.target instanceof Node &&
      bubbleRef.current?.contains(event.target) === false;
    const down = (event: PointerEvent) => {
      pressed = outside(event);
      if (pressed && event.pointerType === 'mouse') {
        onDismiss(false);
      }
    };
    const up = (event: PointerEvent) => {
      if (pressed && event.pointerType !== 'mouse') {
        onDismiss(false);
      }
      pressed = false;
    };
    const cancel = () => {
      pressed = false;
    };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', cancel, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', cancel, true);
    };
  }, [onDismiss]);

  const toggle = () => {
    if (!dictation) {
      return;
    }
    if (dictation.active) {
      dictation.stopToComposer();
      return;
    }
    onNotice(dictation.unavailable ?? '');
    dictation.start();
  };

  /** The caret goes back to the field, so that Enter adds the reply instead of pressing this again. */
  const press = () => {
    toggle();
    fieldRef.current?.focus({ preventScroll: true });
  };

  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  useEffect(() => {
    if (target.dictate) {
      toggleRef.current();
    }
  }, [target]);

  const submit = () => {
    if (dictation?.active) {
      dictation.stopAndSend();
    } else if (!busy) {
      field.submit(field.read());
    }
  };

  /** A key pressed anywhere in it, before the page's own shortcuts get to see it. */
  const handleKeyDown = (event: KeyboardEvent) => {
    const { key, code, shiftKey, altKey, ctrlKey, metaKey } = event;
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    if (key === 'Escape') {
      event.stopPropagation();
      onDismiss(true);
    } else if (code === 'KeyL' && shiftKey && altKey && !ctrlKey && !metaKey) {
      /** The composer's own chord to dictate, taken here while the caret is here. */
      event.preventDefault();
      event.stopPropagation();
      toggle();
    } else if (key === 'Enter' && !shiftKey && event.target === fieldRef.current) {
      event.preventDefault();
      event.stopPropagation();
      submit();
    }
  };
  const handleKeyDownRef = useRef(handleKeyDown);
  handleKeyDownRef.current = handleKeyDown;
  useEffect(() => {
    const bubble = bubbleRef.current;
    const listener = (event: KeyboardEvent) => handleKeyDownRef.current(event);
    bubble?.addEventListener('keydown', listener);
    return () => bubble?.removeEventListener('keydown', listener);
  }, []);

  let placeholder = localize('com_ui_quote_reply_placeholder');
  if (busy) {
    placeholder = localize(recording ? 'com_ui_listening' : 'com_ui_transcribing');
  }
  const micLabel = localize(recording ? 'com_ui_stop' : 'com_ui_dictate_reply');
  const addLabel = localize('com_ui_quote_reply_add');

  return (
    <div
      ref={bubbleRef}
      role="dialog"
      aria-label={localize('com_ui_quote_reply')}
      data-testid="quote-reply"
      style={{ top: 0, left: 0 }}
      className={cn(
        'border-border-chrome bg-surface-secondary fixed z-50 flex w-88 max-w-[calc(100vw-2rem)] flex-col gap-1.5 rounded-2xl border p-2.5 shadow-lg',
        composerSurfaceOutline,
      )}
    >
      {notice !== '' && (
        <p role="alert" className="text-text-primary px-1 text-sm">
          {notice}
        </p>
      )}
      <blockquote
        dir="auto"
        className="border-border-heavy text-text-secondary mx-1 line-clamp-2 shrink-0 border-s-2 ps-2 text-sm wrap-anywhere"
      >
        {target.quote}
      </blockquote>
      <div className="flex items-end gap-1">
        <TextareaAutosize
          ref={fieldRef}
          rows={1}
          maxRows={5}
          value={text}
          variant="note"
          placeholder={placeholder}
          aria-label={localize('com_ui_quote_reply_placeholder')}
          onChange={(event) => {
            onNotice('');
            field.write(event.target.value);
          }}
          className="min-w-0 flex-1"
        />
        {dictation && (
          <TooltipAnchor
            description={micLabel}
            render={
              <IconButton
                label={micLabel}
                size="touch"
                onClick={press}
                aria-pressed={recording}
                disabled={!recording && (busy || dictation.startDisabled)}
              >
                {recording ? (
                  <Square className="size-4 fill-current" aria-hidden="true" />
                ) : (
                  <Mic className="size-4" aria-hidden="true" />
                )}
              </IconButton>
            }
          />
        )}
        <TooltipAnchor
          description={addLabel}
          render={
            <IconButton
              label={addLabel}
              size="touch"
              onClick={submit}
              variant="primary"
              disabled={busy && !recording}
            >
              <ArrowUp className="size-4" aria-hidden="true" />
            </IconButton>
          }
        />
      </div>
      <span role="status" className="sr-only">
        {busy ? placeholder : ''}
      </span>
    </div>
  );
}

type DictatedProps = Omit<BubbleProps, 'dictation'> & { useDictation: UseReplyDictation };

function Dictated({ useDictation, ...props }: DictatedProps) {
  const dictation = useDictation(props.field);
  return <Bubble {...props} dictation={dictation} />;
}

export type ReplyProps = {
  conversationId: string;
  target: ReplyTarget;
  useDictation?: UseReplyDictation;
  /** Tells screen readers. */
  announce: (text: string) => void;
  onFocusComposer: () => void;
  onClose: () => void;
};

/**
 * The field a reply to a quoted passage is written or dictated in, at the passage. It keeps its
 * own text: the composer and the messages are drawn again only once the reply is added.
 */
export default function Reply({
  target,
  announce,
  useDictation,
  conversationId,
  onFocusComposer,
  onClose,
}: ReplyProps): ReactElement {
  const store = useStore();
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { quote } = target;
  const [text, setText] = useState(() => readReply(store, conversationId, quote));
  const [notice, setNotice] = useState('');
  const textRef = useRef(text);
  const addedRef = useRef(false);
  const latest = useRef({ onClose, onFocusComposer });
  latest.current = { onClose, onFocusComposer };

  /** However it goes away, what was typed and not added is kept. */
  useEffect(
    () => () => {
      keepReply(store, conversationId, quote, addedRef.current ? '' : textRef.current);
    },
    [store, conversationId, quote],
  );

  const field = useMemo<ReplyField>(
    () => ({
      read: () => textRef.current,
      write: (value) => {
        textRef.current = value;
        setText(value);
      },
      submit: (value) => {
        const outcome = stagePassage(store, conversationId, quote, value.trim());
        if (outcome === 'limit') {
          setNotice(localize('com_ui_quote_limit', { 0: MAX_QUOTE_COUNT }));
          return false;
        }
        addedRef.current = true;
        if (outcome === 'repeated') {
          showToast({ message: localize('com_ui_quote_repeated'), status: 'info' });
        } else if (outcome === 'added') {
          const count = countPassages(store, conversationId);
          announce(localize('com_ui_quote_added', { 0: count, 1: MAX_QUOTE_COUNT }));
        }
        latest.current.onClose();
        latest.current.onFocusComposer();
        return true;
      },
    }),
    [store, conversationId, quote, localize, showToast, announce],
  );

  const dismiss = useCallback(
    (escaped: boolean) => {
      if (keepReply(store, conversationId, quote, textRef.current)) {
        showToast({ message: localize('com_ui_quote_reply_kept'), status: 'info' });
      }
      latest.current.onClose();
      if (!escaped) {
        return;
      }
      if (target.origin?.isConnected) {
        target.origin.focus({ preventScroll: true });
      } else if (!target.touch) {
        latest.current.onFocusComposer();
      }
    },
    [store, conversationId, quote, target, localize, showToast],
  );

  const notices = useMemo(
    () => ({
      showToast: ({ message }: { message: string }) => {
        setNotice(message);
        return undefined;
      },
    }),
    [],
  );

  const props = { text, notice, field, target, onNotice: setNotice, onDismiss: dismiss };
  const bubble: ReactNode = useDictation ? (
    <Dictated {...props} useDictation={useDictation} />
  ) : (
    <Bubble {...props} />
  );
  return <ToastContext.Provider value={notices}>{bubble}</ToastContext.Provider>;
}
