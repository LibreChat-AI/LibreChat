import {
  Suspense,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { MenuButton } from '@ariakit/react';
import { useQueryClient } from '@tanstack/react-query';
import { apiBaseUrl, visible } from 'librechat-data-provider';
import { RefreshCw, TriangleAlert, Zap, ZapOff } from 'lucide-react';
import { Button, DropdownPopup, Spinner, TooltipAnchor } from '@librechat/client';
import type { TArtifactLive, TLiveCode } from 'librechat-data-provider';
import type { MutableRefObject, RefObject } from 'react';
import type { LiveSession, LiveState } from './session';
import type { Member } from '../embed/useMembers';
import { useGetStartupConfig, useGetUserQuery } from '~/data-provider';
import { persistRedirectToSession } from '~/utils/redirect';
import { lazyWithRecovery } from '~/lib/assets/lazy';
import useLocalize from '~/hooks/useLocalize';
import { createSession } from './session';
import { createMemory } from './memory';
import { artifactPath } from '../links';

const Consent = lazyWithRecovery(() => import('./Consent'));
const Connection = lazyWithRecovery(() => import('./Connection'));

const NOTE_MS = 4_000;
const MAX_DIALOGS = 3;

type Localize = ReturnType<typeof useLocalize>;

/** What a person is told and asked about, for each artifact on the page that reads live data. */
interface Reader extends Member {
  session: LiveSession;
  state: LiveState;
}

interface Line {
  text: string;
  tone?: 'busy' | 'warning' | 'off';
  action?: { label: string; run: () => void };
}

/** The first server that cannot be read from before the person has done something about it. */
function waitsFor(
  { problems, question }: LiveState,
  calls: TArtifactLive['calls'],
  code: TLiveCode,
): string | undefined {
  const failed = [...problems].find(([, problem]) => problem === code);
  return failed
    ? calls[failed[0]].server
    : question?.missing.find((missing) => missing.code === code)?.server;
}

interface Remedies {
  connect: (server: string) => void;
  /** Left out where nobody can sign in with a company account. */
  signIn?: () => void;
}

/** What there is to say about the data of one artifact, the most useful first. */
function lineOf(
  { session, state, live: { calls }, title, isInside }: Reader,
  localize: Localize,
  { connect, signIn }: Remedies,
): Line {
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
  if (waitsFor(state, calls, 'sign_in') !== undefined) {
    return {
      tone: 'warning',
      text: localize('com_ui_exhibit_live_company'),
      ...(signIn && { action: { label: localize('com_ui_exhibit_live_company_go'), run: signIn } }),
    };
  }
  const server = waitsFor(state, calls, 'needs_connection');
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
    const names = [...problems.keys()].join(', ');
    return {
      tone: 'warning',
      text: localize('com_ui_exhibit_live_failed', {
        0: isInside ? `${visible(title)} (${names})` : names,
      }),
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

const URGENCY = ['warning', 'busy', 'off', undefined];

/** One line for all of them: the most urgent, or else when the newest data was read. */
function mostUrgent(
  readers: Reader[],
  localize: Localize,
  connect: (reader: Reader, server: string) => void,
  signIn?: () => void,
): Line {
  const newest = [...readers].sort((a, b) => (b.state.readAt ?? 0) - (a.state.readAt ?? 0));
  const lines = newest.map((reader) =>
    lineOf(reader, localize, { signIn, connect: (server) => connect(reader, server) }),
  );
  return lines.reduce((first, line) =>
    URGENCY.indexOf(line.tone) < URGENCY.indexOf(first.tone) ? line : first,
  );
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

/** What the person may look at and take back: of the only artifact at once, else from a list. */
function Access({
  readers,
  button,
  opener,
}: {
  readers: Reader[];
  button: RefObject<HTMLButtonElement>;
  /** What the person has opened a dialog with. It gets the focus back. */
  opener: MutableRefObject<HTMLElement | null>;
}) {
  const localize = useLocalize();
  const items = useRef(new Map<string, HTMLElement>());
  const id = useId();
  const [isOpen, setOpen] = useState(false);
  const label = localize('com_ui_exhibit_live_review');
  if (readers.length === 1) {
    return (
      <Button
        ref={button}
        size="sm"
        type="button"
        variant="ghost"
        aria-haspopup="dialog"
        onClick={readers[0].session.review}
        className="shrink-0"
      >
        {label}
      </Button>
    );
  }
  return (
    <DropdownPopup
      portal
      menuId={id}
      isOpen={isOpen}
      setIsOpen={setOpen}
      items={readers.map(({ key, title, session }) => ({
        id: key,
        label: visible(title),
        /** The menu stays, so that it does not take the focus from the dialog. */
        hideOnClick: false,
        render: <button type="button" />,
        ref: (item: HTMLElement | null) => {
          if (item) {
            items.current.set(key, item);
          }
        },
        onClick: () => {
          opener.current = items.current.get(key) ?? null;
          session.review();
        },
      }))}
      trigger={
        <MenuButton
          ref={button}
          render={<Button size="sm" type="button" variant="ghost" className="shrink-0" />}
        >
          {label}
        </MenuButton>
      }
    />
  );
}

function Bar({ readers, title, path }: { readers: Reader[]; title: string; path: string }) {
  const localize = useLocalize();
  const { data: startup } = useGetStartupConfig();
  const signIn = () => {
    persistRedirectToSession(path);
    window.location.assign(`${startup?.serverDomain ?? apiBaseUrl()}/oauth/openid`);
  };
  const [connecting, setConnecting] = useState<{ session: LiveSession; server: string } | null>(
    null,
  );
  const [isRecent, setRecent] = useState(false);
  const review = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const { text, tone, action } = mostUrgent(
    readers,
    localize,
    ({ session }, server) => setConnecting({ session, server }),
    startup?.openidLoginEnabled ? signIn : undefined,
  );
  useEffect(() => {
    if (isRecent) {
      const timer = setTimeout(() => setRecent(false), NOTE_MS);
      return () => clearTimeout(timer);
    }
  }, [isRecent]);
  const refresh = localize('com_ui_exhibit_live_refresh');
  const isOn = readers.some(({ state }) => !state.end && state.browser === 'able');
  /** One after the other. The one that a person is reading stays, whoever asks meanwhile. */
  const shown = useRef<string>();
  const waiting = readers.filter(({ state }) => state.dialog);
  const asking = waiting.find(({ key }) => key === shown.current) ?? waiting[0];
  useLayoutEffect(() => {
    shown.current = asking?.key;
  }, [asking?.key]);
  /** All of them, also after one has said that it has something to load. */
  const refreshAll = () =>
    readers.map(({ session }) => session.refresh()).some((isLoading) => isLoading);
  return (
    <div className="border-border-light bg-surface-primary flex shrink-0 items-center gap-2 border-t py-1 ps-3 pe-1 text-sm">
      <Icon tone={tone} />
      <p role="status" className="text-text-secondary min-w-0 grow py-1 wrap-anywhere">
        {isRecent ? localize('com_ui_exhibit_live_recent') : text}
      </p>
      {action && (
        <Button size="sm" type="button" variant="ghost" onClick={action.run}>
          {action.label}
        </Button>
      )}
      <Access readers={readers} button={review} opener={opener} />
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
              onClick={() => setRecent(!refreshAll())}
              className="size-8"
            >
              <RefreshCw className="size-4" aria-hidden="true" />
            </Button>
          }
        />
      )}
      {asking && (
        <Suspense fallback={null}>
          <Consent
            key={asking.key}
            session={asking.session}
            state={asking.state}
            title={asking.title}
            outer={asking.isInside ? title : undefined}
            onClosed={() => {
              const item = opener.current?.isConnected ? opener.current : review.current;
              opener.current = null;
              item?.focus();
            }}
          />
        </Suspense>
      )}
      {connecting && (
        <Suspense fallback={null}>
          <Connection
            server={connecting.server}
            onClose={() => {
              setConnecting(null);
              connecting.session.restart();
            }}
          />
        </Suspense>
      )}
    </div>
  );
}

/**
 * The sessions of a page, each for as long as the page is open. All together open few dialogs by
 * themselves, and one for each artifact, also if the page shows several versions of it. What is
 * left is in the list of `Access`.
 */
function createSessions(make: (member: Member, mayAsk: () => boolean) => LiveSession) {
  const made = new Map<string, LiveSession>();
  const asked = new Map<string, number>();
  const mayAsk = ({ artifactId, version }: Member): boolean => {
    if (!asked.has(artifactId) && asked.size < MAX_DIALOGS) {
      asked.set(artifactId, version);
    }
    return asked.get(artifactId) === version;
  };
  return {
    of(member: Member): LiveSession {
      const session = made.get(member.key) ?? make(member, () => mayAsk(member));
      made.set(member.key, session);
      return session;
    },
    /** Calls that wait for an answer to a dialog must not wait for one that is gone. */
    dismiss: () => made.forEach((session) => session.dismiss()),
  };
}

/** What is known of all of them together. The list is another one only after a change. */
function createBoard(sessions: LiveSession[]) {
  let known: LiveState[] = [];
  return {
    subscribe(listener: () => void) {
      const ends = sessions.map((session) => session.subscribe(listener));
      return () => ends.forEach((end) => end());
    },
    read(): LiveState[] {
      const next = sessions.map((session) => session.read());
      if (next.length !== known.length || next.some((state, index) => state !== known[index])) {
        known = next;
      }
      return known;
    },
  };
}

/**
 * Below a page that reads live data, itself or in an artifact that it shows: answers the calls,
 * says how that goes, and has the ways to refresh all and to see and take back what may be read.
 * Loaded only for such a page.
 */
export default function Live({
  members,
  page,
  title,
  origin,
  isHidden,
  onReload,
}: {
  /** At least one. More can come while the page is open. */
  members: Member[];
  /** The one that is open, where the person comes back to after signing in. */
  page: { artifactId: string; version: number };
  /** Of the page. */
  title: string;
  /** The origin that artifacts are served from. */
  origin: string;
  /** Something else is shown in place of the page. Its calls wait. */
  isHidden: boolean;
  /** Loads the page again. */
  onReload: () => void;
}) {
  const client = useQueryClient();
  const { data: user } = useGetUserQuery();
  const { data: startup } = useGetStartupConfig();
  const userId = user?.id;
  const settings = startup?.exhibitsLive;
  const isKnown = startup !== undefined;
  const sessions = useMemo(
    () =>
      userId && isKnown
        ? createSessions(({ artifactId, version, live: { calls } }, mayAsk) =>
            createSession({
              calls,
              origin,
              mayAsk,
              settings,
              reload: onReload,
              memory: createMemory(client),
              page: { userId, artifactId, version },
            }),
          )
        : undefined,
    [origin, settings, isKnown, userId, client, onReload],
  );
  const open = useMemo(
    () => (sessions ? members.map((member) => ({ ...member, session: sessions.of(member) })) : []),
    [sessions, members],
  );
  const board = useMemo(() => createBoard(open.map(({ session }) => session)), [open]);
  const states = useSyncExternalStore(board.subscribe, board.read);
  useEffect(() => {
    if (!isHidden) {
      const ends = open.map(({ desk, session }) => desk.serve(session.answer));
      return () => ends.forEach((end) => end());
    }
  }, [open, isHidden]);
  useEffect(() => sessions?.dismiss, [sessions]);
  const readers = open.map((member, index) => ({ ...member, state: states[index] }));
  const path = artifactPath(page.artifactId, page.version);
  return readers.length > 0 ? <Bar readers={readers} title={title} path={path} /> : null;
}
