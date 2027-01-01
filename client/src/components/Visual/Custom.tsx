import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button, cn } from '@librechat/client';
import type { MessagePartsVisualProps } from '@librechat/chat/react';
import type { TCustomVisuals } from 'librechat-data-provider';
import { hasNote, leaveNote, noteKey } from './note';
import { Away, useAway } from '~/components/Away';
import useCustomVisuals from './useCustomVisuals';
import { useMessageContext } from '~/Providers';
import useLocalize from '~/hooks/useLocalize';
import { connectVisual } from './bridge';

/** Marks each one, so that they can be counted within their answer. */
const MARK = 'data-custom-visual';
/** Starts a little before it is scrolled into view. */
const AHEAD = '200px';
const FIRST_HEIGHT = 160;

/**
 * `waiting` until it is in view, and `held` where a person has to start it: after it was closed, or
 * when the tab was reloaded while it was starting.
 */
type Phase = 'waiting' | 'running' | 'held' | 'failed';

const positionOf = (box: Element): number => {
  const message = box.closest('.message-render') ?? document;
  return [...message.querySelectorAll(`[${MARK}]`)].indexOf(box);
};

function Drawing({
  html,
  title,
  onSize,
  describe,
  settings,
}: Pick<MessagePartsVisualProps, 'html' | 'title' | 'onSize' | 'describe'> & {
  settings: TCustomVisuals;
}) {
  /** Its frame is connected once, so it keeps the limits that it started with. */
  const [{ url, maxHeight, silentMs, maxPerAnswer }] = useState(settings);
  const localize = useLocalize();
  const { conversationId, messageId } = useMessageContext();
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const key = useRef('');
  const [phase, setPhase] = useState<Phase>('waiting');
  const [isOver, setOver] = useState(false);
  const [height, setHeight] = useState(0);
  const isAway = useAway();

  useLayoutEffect(() => {
    const position = box.current ? positionOf(box.current) : 0;
    key.current = noteKey(conversationId ?? '', messageId ?? '', position);
    setOver(position >= maxPerAnswer);
  }, [conversationId, messageId, maxPerAnswer]);

  useEffect(() => {
    const element = box.current;
    if (phase !== 'waiting' || isOver || !element) {
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setPhase(hasNote(key.current) ? 'held' : 'running');
        }
      },
      { rootMargin: AHEAD },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [phase, isOver]);

  /** Before the browser can deliver a message of the new frame. */
  useLayoutEffect(() => {
    if (phase !== 'running' || isAway || !frame.current) {
      return;
    }
    setHeight(0);
    let removeNote = () => {};
    let hasSize = false;
    const link = connectVisual(
      frame.current,
      { url, html, title, maxHeight, silentMs },
      {
        onStart: () => {
          removeNote = leaveNote(key.current, link.hasStood);
        },
        onHeight: (next) => {
          if (!hasSize) {
            hasSize = true;
            onSize();
          }
          setHeight(next);
        },
        onSteady: () => removeNote(),
        onFailed: () => setPhase('failed'),
        onClosed: () => setPhase('held'),
      },
    );
    return () => {
      removeNote();
      link.disconnect();
    };
  }, [phase, isAway, url, html, title, maxHeight, silentMs, onSize]);

  /** The button goes, so the focus stays with what it was for. */
  const start = useCallback(() => {
    box.current?.focus();
    setPhase('running');
  }, []);

  const isRunning = phase === 'running' && !isAway;
  if (isOver || phase === 'failed') {
    return (
      <div ref={box} tabIndex={-1} className="outline-none" {...{ [MARK]: '' }}>
        {describe(false)}
      </div>
    );
  }
  if (phase === 'held') {
    return (
      <div ref={box} tabIndex={-1} className="outline-none" {...{ [MARK]: '' }}>
        {describe(false)}
        <Button size="sm" type="button" variant="outline" onClick={start} className="print:hidden">
          {localize('com_ui_visual_show')}
        </Button>
      </div>
    );
  }
  return (
    <div ref={box} tabIndex={-1} className="outline-none" {...{ [MARK]: '' }}>
      <div className="relative print:hidden" style={{ height: height || FIRST_HEIGHT }}>
        {isAway && phase === 'running' && <Away />}
        {!isAway && height === 0 && (
          <div
            role="status"
            aria-label={localize('com_ui_visual_drawing')}
            className="bg-surface-tertiary absolute inset-0 animate-pulse rounded-xl motion-reduce:animate-none"
          />
        )}
        {isRunning && (
          <iframe
            ref={frame}
            src={url}
            title={title ?? localize('com_ui_visual_custom')}
            referrerPolicy="no-referrer"
            /** The same scheme on both sides, or the browser paints a background behind it. */
            className={cn(
              'block h-full w-full border-0 scheme-light dark:scheme-dark',
              height === 0 && 'opacity-0',
            )}
          />
        )}
      </div>
      <div className="hidden print:block">{describe(false)}</div>
      <div className="print:hidden">{describe(true)}</div>
    </div>
  );
}

/** A visual that the model has drawn itself. Where the server does not allow it, or it is longer than
 *  it may be, people read what it shows. */
export default function Custom({ size, describe, ...visual }: MessagePartsVisualProps) {
  const settings = useCustomVisuals();
  if (!settings || size > settings.maxCharacters) {
    return <>{describe(false)}</>;
  }
  const key = `${visual.title}\n${visual.html}`;
  return <Drawing key={key} {...visual} describe={describe} settings={settings} />;
}
