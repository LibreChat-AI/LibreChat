import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { v4 } from 'uuid';
import { Button } from '@librechat/client';
import type { TArtifactFindings } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Fit, FrameLink, HostContext, Marked, MarkLink } from './bridge';
import type { SlotWords, Slots } from './embed/slots';
import type { Follow, Places } from './follow';
import type { AnswerCall } from './live/desk';
import type { NoticeReason } from './Notice';
import { buildHostStyleVariables, readHostTheme } from '~/hooks/MCP/styles';
import { Away, useAway } from '~/components/Away';
import useLocalize from '~/hooks/useLocalize';
import { connectSlots } from './embed/slots';
import { connectFrame } from './bridge';
import { whenSeen } from './live/desk';
import LinkDialog from './LinkDialog';
import useSteady from './useSteady';
import useFollow from './follow';
import Loading from './Loading';
import Notice from './Notice';

type Phase = 'loading' | 'shown' | Extract<NoticeReason, 'failed' | 'expired' | 'silent' | 'busy'>;

/** Nothing came from a page that was reached, as when one of its scripts never ends. */
const TIMEOUT: TArtifactFindings = {
  status: 'timeout',
  errors: [],
  failedRequests: [],
  violations: [],
};

/** After an answer, so that a script cannot keep a person in one dialog after another. */
const ASK_AGAIN_MS = 1_000;

/** The browser may tell of a click only after the page has asked for its link. */
const CLICK_MS = 500;
const LOOK_MS = 20;

/** Between two new addresses that something in the page asks for. */
const RENEW_MS = 60_000;

/** Without a click or key press somewhere in the page, a script asks by itself. */
const isActive = (): boolean => navigator.userActivation?.isActive ?? true;

const readContext = (): HostContext => ({
  theme: readHostTheme(),
  styles: { variables: buildHostStyleVariables() },
});

export interface FrameProps {
  title: string;
  url: string;
  /** Milliseconds since 1970. Only tells an expired address from one that cannot be reached. */
  expiresAt: number;
  /** Asks for a new address and answers with it. It may be the same one. */
  onRenew: () => Promise<string | undefined>;
  /**
   * What was found out about the artifact, at most a few times for one display. Each time the
   * frame loads is a display with a name of its own.
   */
  onFindings: (findings: TArtifactFindings, renderId: string) => void;
  /** Shown until the artifact is there for the first time, in place of a spinner. */
  cover?: ReactNode;
  /** Answers what a live page asks for, while a person can see it. */
  onCall?: AnswerCall;
  /** What the page may show of other artifacts, in the places that it has for them. */
  slots: Slots;
  /** Loads the page again each time it is another number. */
  round?: number;
  /**
   * Drawn over the page and below it, while the page is there. It stays when the page is closed to
   * keep the focus in LibreChat, as somebody may be writing in it.
   */
  layer?: (link: MarkLink, isAway: boolean) => ReactNode;
  /** For a page that a link shows: it goes on only for as long as the link does. */
  follow?: Follow;
}

/**
 * Shows one version of an artifact. Its content is a page that a model or another user wrote, so
 * it runs on an origin of its own and reaches LibreChat only through `connectFrame`.
 */
export default function Frame({
  title,
  url,
  expiresAt,
  onRenew,
  onFindings,
  cover,
  onCall,
  slots,
  round = 0,
  layer,
  follow,
}: FrameProps) {
  const localize = useLocalize();
  const words = useMemo<SlotWords>(
    () => ({
      again: localize('com_ui_retry'),
      absent: localize('com_ui_exhibit_embed_absent'),
      failed: localize('com_ui_exhibit_embed_failed'),
      strict: localize('com_ui_exhibit_embed_strict'),
      alone: localize('com_ui_exhibit_embed_alone'),
    }),
    [localize],
  );
  const frame = useRef<HTMLIFrameElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLSpanElement>(null);
  const link = useRef<FrameLink | null>(null);
  const places = useRef<Places | null>(null);
  const renewed = useRef(false);
  const quietUntil = useRef(0);
  const renewableAt = useRef(0);
  const wasShown = useRef(false);
  const latest = useRef({ url, expiresAt, onFindings, words, reload: async () => {} });
  const [attempt, setAttempt] = useState(0);
  const [asked, setAsked] = useState<string | null>(null);
  const [isRefused, setRefused] = useState(false);
  const [phase, setPhase] = useState<Phase>('loading');
  const isAway = useAway();
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [fit, setFit] = useState<Fit | null>(null);
  const onMarked = useRef<((answer: Marked) => void) | null>(null);
  const mark = useMemo<MarkLink | null>(
    () =>
      stage && {
        stage,
        fit: setFit,
        send: (question) => link.current?.mark(question),
        listen: (listener) => {
          onMarked.current = listener;
          return () => {
            onMarked.current = null;
          };
        },
      },
    [stage],
  );

  const reload = useCallback(async () => {
    const before = latest.current.url;
    renewed.current = true;
    setPhase('loading');
    try {
      const next = await onRenew();
      /** A new address loads by itself, once it arrives in `url`. */
      if (next === before) {
        setAttempt((count) => count + 1);
      }
    } catch {
      setPhase('silent');
    }
  }, [onRenew]);
  useLayoutEffect(() => {
    latest.current = { url, expiresAt, onFindings, words, reload };
  }, [url, expiresAt, onFindings, words, reload]);

  /** Before the browser can deliver a message of the new frame. */
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) {
      return;
    }
    setPhase('loading');
    setRefused(false);
    const renderId = v4();
    const onLinkRefused = () => {
      if (isActive()) {
        setRefused(true);
      }
    };
    let look: number | undefined;
    let paint = 0;
    /** The last link that was asked for is the one that waits. */
    const onLink = (target: string) => {
      window.clearTimeout(look);
      const until = performance.now() + CLICK_MS;
      const ask = () => {
        const now = performance.now();
        if (now < quietUntil.current) {
          return;
        }
        if (isActive()) {
          setAsked((current) => current ?? target);
        } else if (now < until) {
          look = window.setTimeout(ask, LOOK_MS);
        }
      };
      ask();
    };
    const answer = (reply: AnswerCall): AnswerCall => {
      return async (call, signal) => {
        await whenSeen(element, signal);
        return reply(call, signal);
      };
    };
    const { failed, again } = latest.current.words;
    const context = { ...readContext(), places: { failed, again } };
    const { serve } = slots;
    const nested = connectSlots(element, url, context, latest.current.words, {
      ...slots,
      ...(serve && { serve: (member) => answer(serve(member)) }),
      onLink,
      onLinkRefused,
      onLost: () => {
        /** The page can say so too, by itself and as often as it likes. */
        if (isActive() && performance.now() >= renewableAt.current) {
          renewableAt.current = performance.now() + RENEW_MS;
          void latest.current.reload();
        }
      },
    });
    const page = connectFrame(element, url, context, {
      onShown: () => {
        renewed.current = false;
        wasShown.current = true;
        /** The page is there and not painted yet: without the cover, its frame would flash white. */
        paint = requestAnimationFrame(() => {
          paint = requestAnimationFrame(() => setPhase('shown'));
        });
      },
      onFailed: () => {
        cancelAnimationFrame(paint);
        setPhase('failed');
      },
      onFindings: (findings) => latest.current.onFindings(findings, renderId),
      onMarked: (answer) => onMarked.current?.(answer),
      onSilent: (isReachable) => {
        const isExpired = Date.now() > latest.current.expiresAt;
        if (isReachable && !isExpired) {
          setPhase('busy');
          latest.current.onFindings(TIMEOUT, renderId);
          return;
        }
        /** Most often the address has expired, so a new one is tried once before saying so. */
        if (!renewed.current) {
          void latest.current.reload();
          return;
        }
        setPhase(isExpired ? 'expired' : 'silent');
      },
      onCall: onCall && answer(onCall),
      onLink,
      onLinkRefused,
    });
    places.current = nested;
    link.current = {
      mark: page.mark,
      send(next) {
        page.send({ ...next, places: context.places });
        nested.send(next);
      },
      close() {
        page.close();
        nested.close();
      },
    };
    return () => {
      window.clearTimeout(look);
      cancelAnimationFrame(paint);
      link.current?.close();
      link.current = null;
      places.current = null;
    };
  }, [url, attempt, round, isAway, onCall, slots]);

  useFollow(follow, url, places);
  useSteady(box, fit !== null);

  useEffect(() => {
    let last = JSON.stringify(readContext());
    const observer = new MutationObserver(() => {
      const context = readContext();
      const next = JSON.stringify(context);
      if (next !== last) {
        last = next;
        link.current?.send(context);
      }
    });
    observer.observe(document.documentElement, { attributeFilter: ['class', 'style'] });
    return () => observer.disconnect();
  }, []);

  const closeLink = useCallback(() => {
    quietUntil.current = performance.now() + ASK_AGAIN_MS;
    setAsked(null);
  }, []);

  const isShown = phase === 'shown' && !isAway;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {isShown && (
        <button
          type="button"
          onClick={() => end.current?.focus()}
          className="bg-surface-primary text-text-primary sr-only z-10 rounded-md px-3 py-2 text-sm focus:not-sr-only focus:absolute focus:start-2 focus:top-2"
        >
          {localize('com_ui_exhibit_skip')}
        </button>
      )}
      <div ref={setStage} className="relative flex min-h-0 w-full flex-1 flex-col overflow-hidden">
        {isAway ? (
          <Away />
        ) : (
          /* Around the frame: `useAway` takes a frame that is `inert` itself for one that loads. */
          <div ref={box} inert={fit?.isInert ? '' : undefined} className="min-h-0 w-full flex-1">
            <iframe
              key={`${attempt}:${round}:${url}`}
              ref={frame}
              src={url}
              title={title}
              referrerPolicy="no-referrer"
              inert={isShown ? undefined : ''}
              className="block h-full w-full border-0"
              style={
                fit
                  ? {
                      width: fit.width,
                      height: fit.height,
                      transform: `scale(${fit.scale})`,
                      transformOrigin: '0 0',
                    }
                  : undefined
              }
            />
          </div>
        )}
      </div>
      <span ref={end} tabIndex={-1} className="sr-only" />
      {(isShown || isAway) && mark && layer?.(mark, isAway)}
      {isRefused && isShown && (
        <div className="border-border-light bg-surface-primary flex shrink-0 items-center gap-2 border-t py-1 ps-3 pe-1 text-sm">
          <p role="status" className="min-w-0 grow py-1">
            {localize('com_ui_exhibit_link_refused')}
          </p>
          <Button size="sm" type="button" variant="ghost" onClick={() => setRefused(false)}>
            {localize('com_ui_close')}
          </Button>
        </div>
      )}
      {phase !== 'shown' && !isAway && (
        <div className="bg-surface-primary absolute inset-0 flex flex-col">
          {phase === 'loading' ? (
            <Loading cover={wasShown.current ? null : cover} />
          ) : (
            <Notice reason={phase} onRetry={reload} />
          )}
        </div>
      )}
      <LinkDialog
        url={asked}
        onClose={closeLink}
        onClosed={() => (frame.current ?? end.current)?.focus()}
      />
    </div>
  );
}
