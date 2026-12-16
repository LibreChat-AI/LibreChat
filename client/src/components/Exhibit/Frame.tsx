import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Spinner } from '@librechat/client';
import type { FrameLink, HostContext } from './bridge';
import type { NoticeReason } from './Notice';
import { buildHostStyleVariables, readHostTheme } from '~/hooks/MCP/styles';
import useLocalize from '~/hooks/useLocalize';
import { connectFrame } from './bridge';
import LinkDialog from './LinkDialog';
import Notice from './Notice';

type Phase = 'loading' | 'shown' | Extract<NoticeReason, 'failed' | 'expired' | 'silent' | 'busy'>;

/** After an answer, so that a script cannot keep a person in one dialog after another. */
const ASK_AGAIN_MS = 1_000;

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
}

/**
 * Shows one version of an artifact. Its content is a page that a model or another user wrote, so
 * it runs on an origin of its own and reaches LibreChat only through `connectFrame`.
 */
export default function Frame({ title, url, expiresAt, onRenew }: FrameProps) {
  const localize = useLocalize();
  const frame = useRef<HTMLIFrameElement>(null);
  const end = useRef<HTMLSpanElement>(null);
  const link = useRef<FrameLink | null>(null);
  const renewed = useRef(false);
  const quietUntil = useRef(0);
  const latest = useRef({ url, expiresAt, reload: async () => {} });
  const [attempt, setAttempt] = useState(0);
  const [asked, setAsked] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('loading');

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
    latest.current = { url, expiresAt, reload };
  }, [url, expiresAt, reload]);

  /** Before the browser can deliver a message of the new frame. */
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) {
      return;
    }
    setPhase('loading');
    const connected = connectFrame(element, url, readContext(), {
      onShown: () => {
        renewed.current = false;
        setPhase('shown');
      },
      onFailed: () => setPhase('failed'),
      onSilent: (isReachable) => {
        const isExpired = Date.now() > latest.current.expiresAt;
        if (isReachable && !isExpired) {
          setPhase('busy');
          return;
        }
        /** Most often the address has expired, so a new one is tried once before saying so. */
        if (!renewed.current) {
          void latest.current.reload();
          return;
        }
        setPhase(isExpired ? 'expired' : 'silent');
      },
      onLink: (target) => {
        /** Without a click or key press somewhere in the page, a script asks by itself. */
        const isActive = navigator.userActivation?.isActive ?? true;
        if (isActive && performance.now() >= quietUntil.current) {
          setAsked((current) => current ?? target);
        }
      },
    });
    link.current = connected;
    return () => {
      link.current = null;
      connected.close();
    };
  }, [url, attempt]);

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

  const isCovered = phase !== 'shown';
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {!isCovered && (
        <button
          type="button"
          onClick={() => end.current?.focus()}
          className="bg-surface-primary text-text-primary sr-only z-10 rounded-md px-3 py-2 text-sm focus:not-sr-only focus:absolute focus:start-2 focus:top-2"
        >
          {localize('com_ui_exhibit_skip')}
        </button>
      )}
      <iframe
        key={`${attempt}:${url}`}
        ref={frame}
        src={url}
        title={title}
        referrerPolicy="no-referrer"
        inert={isCovered ? '' : undefined}
        className="min-h-0 w-full flex-1 border-0"
      />
      <span ref={end} tabIndex={-1} className="sr-only" />
      {isCovered && (
        <div className="bg-surface-primary absolute inset-0">
          {phase === 'loading' ? (
            <div
              role="status"
              className="text-text-secondary flex h-full items-center justify-center gap-2 text-sm"
            >
              <Spinner className="size-4" aria-hidden="true" />
              {localize('com_ui_exhibit_loading')}
            </div>
          ) : (
            <Notice reason={phase} onRetry={reload} />
          )}
        </div>
      )}
      <LinkDialog url={asked} onClose={closeLink} onClosed={() => frame.current?.focus()} />
    </div>
  );
}
