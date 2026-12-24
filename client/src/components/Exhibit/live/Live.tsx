import { Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { visible } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Spinner, TooltipAnchor } from '@librechat/client';
import { RefreshCw, TriangleAlert, Zap, ZapOff } from 'lucide-react';
import type { TArtifactLive, TLiveCode } from 'librechat-data-provider';
import type { LiveSession, LiveState } from './session';
import type { Desk } from './desk';
import { useGetStartupConfig, useGetUserQuery } from '~/data-provider';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import useLocalize from '~/hooks/useLocalize';
import { createSession } from './session';
import { createMemory } from './memory';

const Consent = lazyWithRecovery(() => import('./Consent'));
const Connection = lazyWithRecovery(() => import('./Connection'));

const NOTE_MS = 4_000;

interface Line {
  text: string;
  tone?: 'busy' | 'warning' | 'off';
  action?: { label: string; run: () => void };
}

/** Servers that the person has to sign in to before the page can read from them. */
function unconnected({ problems, question }: LiveState, calls: TArtifactLive['calls']): string[] {
  const failed = [...problems].flatMap(([name, code]) =>
    code === 'needs_connection' ? [calls[name].server] : [],
  );
  const missing = (question?.missing ?? []).flatMap(({ server, code }) =>
    code === 'needs_connection' ? [server] : [],
  );
  return [...new Set([...failed, ...missing])];
}

/** What there is to say about the data on the page. One thing at a time, the most useful first. */
function useLine(
  session: LiveSession,
  state: LiveState,
  calls: TArtifactLive['calls'],
  connect: (server: string) => void,
): Line {
  const localize = useLocalize();
  const { browser, end, problems, readAt, dialog } = state;
  const has = (code: TLiveCode) => [...problems.values()].includes(code);
  if (end) {
    return {
      tone: 'off',
      text: localize(end === 'foreign' ? 'com_ui_exhibit_live_foreign' : 'com_ui_exhibit_live_off'),
    };
  }
  if (browser === 'checking') {
    return { tone: 'busy', text: localize('com_ui_exhibit_live_checking') };
  }
  if (browser === 'other') {
    return { tone: 'off', text: localize('com_ui_exhibit_live_browser') };
  }
  if (browser === 'unproven') {
    return {
      tone: 'off',
      text: localize('com_ui_exhibit_live_unproven'),
      action: {
        label: localize('com_ui_exhibit_live_again'),
        run: () => void session.checkAgain(),
      },
    };
  }
  if (dialog === 'page') {
    return { tone: 'busy', text: localize('com_ui_exhibit_live_waiting') };
  }
  const [server] = unconnected(state, calls);
  if (server !== undefined) {
    return {
      tone: 'warning',
      text: localize('com_ui_exhibit_live_connect_info', { 0: visible(server) }),
      action: { label: localize('com_ui_exhibit_live_connect'), run: () => connect(server) },
    };
  }
  if (has('declined')) {
    const { offers = [], missing = [] } = state.question ?? {};
    const isMissing = missing.length > 0 && offers.every(({ isAllowed }) => isAllowed);
    return {
      tone: 'warning',
      /** Which servers is in the dialog: the author may have written anything for a name. */
      text: localize(isMissing ? 'com_ui_exhibit_live_missing' : 'com_ui_exhibit_live_declined'),
    };
  }
  if (has('busy')) {
    return { tone: 'warning', text: localize('com_ui_exhibit_live_busy') };
  }
  if (problems.size > 0) {
    return {
      tone: 'warning',
      text: localize('com_ui_exhibit_live_failed', { 0: [...problems.keys()].join(', ') }),
    };
  }
  return readAt === undefined
    ? { text: localize('com_ui_exhibit_live_idle') }
    : {
        text: localize('com_ui_exhibit_live_read', {
          0: new Date(readAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }),
        }),
      };
}

function Icon({ tone }: Pick<Line, 'tone'>) {
  if (tone === 'busy') {
    return <Spinner className="size-4 shrink-0" aria-hidden="true" />;
  }
  if (tone === 'warning') {
    return <TriangleAlert className="text-text-warning size-4 shrink-0" aria-hidden="true" />;
  }
  const Bolt = tone === 'off' ? ZapOff : Zap;
  return <Bolt className="text-text-secondary size-4 shrink-0" aria-hidden="true" />;
}

function Bar({
  session,
  title,
  calls,
}: {
  session: LiveSession;
  title: string;
  calls: TArtifactLive['calls'];
}) {
  const localize = useLocalize();
  const state = useSyncExternalStore(session.subscribe, session.read);
  const [server, setServer] = useState<string | null>(null);
  const [isRecent, setRecent] = useState(false);
  const review = useRef<HTMLButtonElement>(null);
  const { text, tone, action } = useLine(session, state, calls, setServer);
  useEffect(() => {
    if (isRecent) {
      const timer = setTimeout(() => setRecent(false), NOTE_MS);
      return () => clearTimeout(timer);
    }
  }, [isRecent]);
  const refresh = localize('com_ui_exhibit_live_refresh');
  const isOn = !state.end && state.browser === 'able';
  return (
    <div className="border-border-light bg-surface-primary flex shrink-0 items-center gap-2 border-t py-1 ps-3 pe-1 text-sm">
      <Icon tone={tone} />
      <p role="status" className="text-text-secondary min-w-0 grow py-1">
        {isRecent ? localize('com_ui_exhibit_live_recent') : text}
      </p>
      {action && (
        <Button size="sm" type="button" variant="ghost" onClick={action.run}>
          {action.label}
        </Button>
      )}
      <Button
        ref={review}
        size="sm"
        type="button"
        variant="ghost"
        aria-haspopup="dialog"
        onClick={session.review}
        className="shrink-0"
      >
        {localize('com_ui_exhibit_live_review')}
      </Button>
      {isOn && (
        <TooltipAnchor
          side="top"
          description={refresh}
          render={
            <Button
              size="icon"
              type="button"
              variant="ghost"
              aria-label={refresh}
              onClick={() => setRecent(!session.refresh())}
              className="size-8"
            >
              <RefreshCw className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
      {state.dialog && (
        <Suspense fallback={null}>
          <Consent
            session={session}
            state={state}
            title={title}
            onClosed={() => review.current?.focus()}
          />
        </Suspense>
      )}
      {server !== null && (
        <Suspense fallback={null}>
          <Connection
            server={server}
            onClose={() => {
              setServer(null);
              session.restart();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

/**
 * Below a page that reads live data: answers its calls, says how that goes, and has the ways to
 * refresh it and to see and take back what it may read. Loaded only for such a page.
 */
export default function Live({
  artifactId,
  version,
  title,
  live,
  origin,
  desk,
  isHidden,
  onReload,
}: {
  artifactId: string;
  version: number;
  title: string;
  live: TArtifactLive;
  /** The origin that artifacts are served from. */
  origin: string;
  desk: Desk;
  /** Something else is shown in place of the page. Its calls wait. */
  isHidden: boolean;
  /** Loads the page again. */
  onReload: () => void;
}) {
  const client = useQueryClient();
  const { data: user } = useGetUserQuery();
  const { data: startup } = useGetStartupConfig();
  const userId = user?.id;
  const { calls } = live;
  const settings = startup?.exhibitsLive;
  const isKnown = startup !== undefined;
  const session = useMemo(
    () =>
      userId && isKnown
        ? createSession({
            calls,
            origin,
            settings,
            reload: onReload,
            memory: createMemory(client),
            page: { userId, artifactId, version },
          })
        : undefined,
    [artifactId, version, calls, origin, settings, isKnown, userId, client, onReload],
  );
  useEffect(() => {
    if (session && !isHidden) {
      return desk.serve(session.answer);
    }
  }, [desk, session, isHidden]);
  /** Calls that wait for an answer to the dialog must not wait for one that is gone. */
  useEffect(() => session?.dismiss, [session]);
  return session ? <Bar session={session} title={title} calls={calls} /> : null;
}
