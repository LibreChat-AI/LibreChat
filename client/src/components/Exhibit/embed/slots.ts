import axios from 'axios';
import { v4 } from 'uuid';
import { readArtifactFindings } from 'librechat-data-provider';
import type { TArtifactLive, TArtifactSlot } from 'librechat-data-provider';
import type { HostContext, Message, PageEvents, PlaceWords } from '../bridge';
import type { AnswerCall } from '../live/desk';
import type { Places } from '../follow';
import { answerPage } from '../bridge';
import { artifactUrl } from '../links';

/** As many as a version may name. What a page makes up beyond that is not asked for. */
const MAX_TICKETS = 20;
/** Places that are open at the same time, also when several show the same. */
const MAX_OPEN = 60;
const MAX_CHARS = 1024;
const NAME = /^[a-z]\w{0,63}$/i;
const RETRY_MS = 5_000;
const BUSY_MS = 60_000;

/** An artifact inside a page that may read live data there. */
export interface LiveMember {
  artifactId: string;
  version: number;
  title: string;
  live: TArtifactLive;
}

export interface Slots {
  /** Exchanges a ticket for what the person may see, by the way the page itself was opened. */
  open: (ticket: string) => Promise<TArtifactSlot>;
  /** Answers the calls of an artifact that may read live data in this page. */
  serve?: (member: LiveMember) => AnswerCall;
}

export interface SlotWords extends PlaceWords {
  /** For every reason there is: nobody learns whether there is such an artifact. */
  absent: string;
  /** It needs scripts that a page with live data does not run. */
  strict: string;
  alone: string;
}

type PlaceRequest = {
  method?: unknown;
  params?: { ticket?: unknown; name?: unknown; key?: unknown } | null;
} | null;
type SlotEvents = Pick<PageEvents, 'onLink' | 'onLinkRefused'> & {
  /** The address of the page has ended, and a person wants to see a place that needs it. */
  onLost: () => void;
};
type Shown = Extract<TArtifactSlot, { isShown: true }>;
type Answer = Shown | 'absent' | 'failed';

/**
 * One answer for each ticket. The ticket of a place is the same each time while the address of the
 * page is, so a page that makes the same places over and over asks once for each.
 */
export function createExchange(open: Slots['open']): {
  ask: (ticket: string) => Promise<Answer>;
  /**
   * The next one asks the server, also while an answer is on its way. Only for what a person has
   * asked for: a page would use up what they may open in a minute.
   */
  retry: (ticket: string) => void;
} {
  const known = new Map<string, { answer: Promise<Answer>; until: number }>();
  const ask = (ticket: string): Promise<Answer> => {
    const kept = known.get(ticket);
    if (kept && kept.until > Date.now()) {
      return kept.answer;
    }
    if (!kept && known.size >= MAX_TICKETS) {
      return Promise.resolve('absent');
    }
    const entry = {
      until: Number.POSITIVE_INFINITY,
      answer: open(ticket).then(
        (slot): Answer => (slot.isShown ? slot : 'absent'),
        (error: unknown): Answer => {
          const status = axios.isAxiosError(error) ? error.response?.status : undefined;
          if (status === 404) {
            return 'absent';
          }
          entry.until = Date.now() + (status === 429 ? BUSY_MS : RETRY_MS);
          return 'failed';
        },
      ),
    };
    known.set(ticket, entry);
    return entry.answer;
  };
  const retry = (ticket: string) => {
    const kept = known.get(ticket);
    if (kept) {
      kept.until = 0;
    }
  };
  return { ask, retry };
}

/**
 * Our page for a place is two levels below the page around the artifact that shows it. The artifact
 * can make frames of its own there, so this does not yet say that it is ours.
 */
function windowOf({ source, origin }: MessageEvent, view: Window | null): Window | undefined {
  try {
    const isPlace =
      origin === 'null' && source !== null && 'parent' in source && source.parent.parent === view;
    return isPlace ? source : undefined;
  } catch {
    /** It is gone. */
    return undefined;
  }
}

/** Fills the places of a page with other artifacts. It hears nothing of what is in them. */
export function connectSlots(
  frame: HTMLIFrameElement,
  /** Of the page around the artifact. */
  url: string,
  context: HostContext,
  words: SlotWords,
  { open, serve: answerFor, onLost, ...events }: Slots & SlotEvents,
): Places & { send: (context: HostContext) => void; close: () => void } {
  const exchange = createExchange(open);
  const base = new URL('embed/', url).href;
  const places = new Map<
    Window,
    {
      tell: () => void;
      close: () => void;
      ticket: string;
      name: string;
      /** Of what it shows, once it shows something. */
      url?: string;
    }
  >();
  /** Times that a place was loaded anew. */
  let renewals = 0;
  /** For frames that were led to our page and have not asked from there yet. */
  const keys = new Map<Window, string>();
  let current = context;

  function serve(
    port: MessagePort,
    onRetry: () => void,
  ): {
    show: (answer: Answer) => void;
    tell: () => void;
    close: () => void;
  } {
    let page: ReturnType<typeof answerPage> | undefined;
    let nested: PlaceWords['nested'];
    /** The button of the place, which is also there while nothing has come. */
    port.onmessage = ({ data }: MessageEvent<Message>) => {
      if (data?.method === 'exhibit/again') {
        onRetry();
      }
    };
    const tell = () => {
      if (page) {
        const { failed, again } = words;
        const params: HostContext = { ...current, places: { failed, again, nested } };
        port.postMessage({ method: 'ui/notifications/host-context-changed', params });
      }
    };
    const show = (answer: Answer) => {
      if (answer === 'absent' || answer === 'failed') {
        const params =
          answer === 'absent' ? { text: words.absent } : { text: words.failed, again: words.again };
        page = answerPage(port, events);
        port.postMessage({ method: 'exhibit/embedded', params });
        tell();
        return;
      }
      const { url, scope, title, links, isPlain, artifactId, version, live } = answer;
      const isKnown = artifactId !== undefined && version !== undefined;
      const own = isKnown ? artifactUrl(artifactId, version) : undefined;
      nested = { text: words.alone, ...(own && { url: own }) };
      page = answerPage(port, {
        ...events,
        ...(isKnown &&
          live &&
          answerFor && { onCall: answerFor({ artifactId, version, title, live }) }),
      });
      port.onmessage = ({ data }: MessageEvent<Message>) => {
        if (data?.method === 'exhibit/again') {
          onRetry();
          return;
        }
        if (page?.take(data) || live || data?.method !== 'exhibit/report') {
          return;
        }
        const isStopped = readArtifactFindings(data.params)?.violations.some(
          ({ directive, url: from }) =>
            from === 'inline' && (directive === 'script-src-elem' || directive === 'script-src'),
        );
        if (isStopped) {
          port.postMessage({ method: 'exhibit/hidden', params: { text: words.strict } });
        }
      };
      port.postMessage({
        method: 'exhibit/embedded',
        params: { url, scope, title, isPlain, links: links && own ? [...links, own] : links },
      });
      tell();
    };
    return {
      show,
      tell,
      close: () => {
        page?.close();
        port.close();
      },
    };
  }

  /**
   * Leads the frame to our page for the place, whatever is in it now, with a key that only the page
   * there can read. Ours only asks again then. Anything else is gone, and has not seen the key.
   */
  const lead = (source: Window, name: string, query = '') => {
    const key = v4();
    const { failed, again } = words;
    const { theme } = current;
    keys.set(source, key);
    source.location.replace(
      `${base}${name}${query}#${new URLSearchParams({ failed, again, theme, key }).toString()}`,
    );
  };

  const receive = (event: MessageEvent<PlaceRequest>) => {
    if (event.data?.method === 'exhibit/lost' && windowOf(event, frame.contentWindow)) {
      onLost();
      return;
    }
    if (event.data?.method !== 'exhibit/embed') {
      return;
    }
    const [port] = event.ports;
    const { ticket, name, key } = event.data.params ?? {};
    const source = windowOf(event, frame.contentWindow);
    if (!source || !port || typeof ticket !== 'string' || ticket.length > MAX_CHARS) {
      return;
    }
    const known = typeof name === 'string' && NAME.test(name) ? name : undefined;
    places.forEach((place, owner) => {
      if (owner === source || owner.closed) {
        place.close();
        places.delete(owner);
      }
    });
    keys.forEach((_key, owner) => owner.closed && keys.delete(owner));
    if (places.size + keys.size >= MAX_OPEN && !keys.has(source)) {
      port.close();
      return;
    }
    if (typeof key !== 'string' || keys.get(source) !== key) {
      port.close();
      if (known) {
        lead(source, known);
      }
      return;
    }
    keys.delete(source);
    const served = serve(port, () => exchange.retry(ticket));
    const place = { ...served, ticket, name: known ?? '', url: undefined as string | undefined };
    places.set(source, place);
    void exchange.ask(ticket).then((answer) => {
      if (places.get(source) === place) {
        place.url = typeof answer === 'string' ? undefined : answer.url;
        place.show(answer);
      }
    });
  };

  window.addEventListener('message', receive);
  return {
    send(next) {
      current = next;
      places.forEach((place) => place.tell());
    },
    shown() {
      const urls = Array.from(places, ([source, { url }]) => (source.closed ? undefined : url));
      const known = urls.filter((url) => url !== undefined);
      return Array.from(new Set(known)).slice(0, MAX_TICKETS);
    },
    renew(addresses) {
      const stale = new Set(addresses);
      places.forEach((place, source) => {
        const { url, name, ticket } = place;
        if (url === undefined || !stale.has(url) || !name || source.closed) {
          return;
        }
        exchange.retry(ticket);
        place.close();
        places.delete(source);
        /** Another address than it is at, so that it is loaded anew and keeps nothing. */
        renewals += 1;
        lead(source, name, `?again=${renewals}`);
      });
    },
    close() {
      window.removeEventListener('message', receive);
      places.forEach((place) => place.close());
      places.clear();
      keys.clear();
    },
  };
}
