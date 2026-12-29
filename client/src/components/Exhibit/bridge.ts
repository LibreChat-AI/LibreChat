import { readArtifactFindings } from 'librechat-data-provider';
import type { TArtifactFindings } from 'librechat-data-provider';
import type { AnswerCall, LiveValue, PageCall } from './live/desk';

/** A frame that could not be loaded still fires `load`; one that could has said hello by then. */
const GRACE_MS = 1_000;
const SILENCE_MS = 8_000;
const MAX_URL_CHARS = 64 * 1024;
const LINKS = new Set(['https:', 'http:', 'mailto:']);

/** What an artifact says in the places for others, in the language of the person. */
export interface PlaceWords {
  failed: string;
  again: string;
  /** In place of what it would show, when it is itself inside another. */
  nested?: { text: string; url?: string };
}

export interface HostContext {
  theme: 'light' | 'dark';
  styles: { variables: Record<string, string | undefined> };
  places?: PlaceWords;
}

/** What an artifact can ask for, wherever it is shown. */
export interface PageEvents {
  onLink: (url: string) => void;
  /** A live page may only open addresses that stand in its files, and this is another one. */
  onLinkRefused: () => void;
  /** Answers a call of a live page. Left out where nothing is live, and each call is told so. */
  onCall?: AnswerCall;
}

/** What the page answers while somebody draws on it. `markup/page.ts` checks each field. */
export interface Marked {
  id?: unknown;
  params?: Readonly<Record<string, unknown>> | null;
}

/** Between a page and what is drawn over it. */
export interface MarkLink {
  /** Lies exactly over the page. */
  stage: HTMLElement;
  /** Keeps the page at a size and scales it, and may take it out of reach. Null ends that. */
  fit: (fit: Fit | null) => void;
  send: (question: Marked) => void;
  listen: (listener: (answer: Marked) => void) => () => void;
}

export interface Fit {
  width: number;
  height: number;
  scale: number;
  isInert: boolean;
}

export interface FrameEvents extends PageEvents {
  /** The artifact is there. Also called when an artifact answers late, after `onSilent`. */
  onShown: () => void;
  /** Our reader page could not draw the document or diagram. */
  onFailed: () => void;
  /** No answer in time. `isReachable` when the page around the artifact was there at least. */
  onSilent: (isReachable: boolean) => void;
  /** What was found out about the artifact. Comes again if it has changed some seconds later. */
  onFindings: (findings: TArtifactFindings) => void;
  onMarked: (answer: Marked) => void;
}

export interface FrameLink {
  send: (context: HostContext) => void;
  mark: (question: Marked) => void;
  close: () => void;
}

/** What arrives was written by a page we do not control, so every field is checked when read. */
export type Message =
  | {
      id?: unknown;
      method?: unknown;
      params?: {
        url?: unknown;
        name?: unknown;
        isFresh?: unknown;
        requestId?: unknown;
        arguments?: unknown;
      } | null;
    }
  | null
  | undefined;

const isValue = (value: unknown): value is LiveValue =>
  ['string', 'number', 'boolean'].includes(typeof value);

/** Null for a call that `view.js` would not have passed on. */
function readCall({ params }: NonNullable<Message>): PageCall | null {
  const { name, isFresh, arguments: given } = params ?? {};
  if (typeof name !== 'string' || typeof given !== 'object' || given === null) {
    return null;
  }
  const values = Object.entries(given).filter((entry): entry is [string, LiveValue] =>
    isValue(entry[1]),
  );
  /** Only while a person does something in the window. A script alone gets what is in memory. */
  const isActive = navigator.userActivation?.isActive ?? false;
  return { name, params: Object.fromEntries(values), isFresh: isFresh === true && isActive };
}

/** The address as the browser would open it, or null when a person should not be asked about it. */
export function readLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS || !URL.canParse(value)) {
    return null;
  }
  const { href, protocol } = new URL(value);
  return LINKS.has(protocol) ? href : null;
}

/** Answers what an artifact asks for. `take` says whether a message was such a request. */
export function answerPage(
  port: MessagePort,
  events: PageEvents,
): { take: (data: Message) => boolean; close: () => void } {
  /** Calls that are not answered yet, by the number they came with. */
  const calls = new Map<number, AbortController>();
  const answerCall = async (id: number, call: PageCall | null) => {
    const controller = new AbortController();
    calls.set(id, controller);
    try {
      const reply =
        call && events.onCall
          ? await events.onCall(call, controller.signal)
          : { answer: { ok: false, code: 'off' } };
      if (!controller.signal.aborted) {
        port.postMessage({ id, ...reply });
      }
    } catch {
      if (!controller.signal.aborted) {
        port.postMessage({ id, answer: { ok: false, code: 'failed' } });
      }
    } finally {
      calls.delete(id);
    }
  };
  return {
    take(data) {
      switch (data?.method) {
        case 'tools/call':
          if (typeof data.id === 'number') {
            void answerCall(data.id, readCall(data));
          }
          return true;
        case 'notifications/cancelled':
          if (typeof data.params?.requestId === 'number') {
            calls.get(data.params.requestId)?.abort();
          }
          return true;
        case 'exhibit/link-refused':
          events.onLinkRefused();
          return true;
        case 'ui/open-link': {
          const link = readLink(data.params?.url);
          if (link) {
            events.onLink(link);
          }
          return true;
        }
        default:
          return false;
      }
    },
    close: () => calls.forEach((controller) => controller.abort()),
  };
}

/**
 * Connects to the page around an artifact (`client/public/exhibit/view.js`). That page is ours and
 * runs on the artifact origin; it passes on what the artifact may say. Call it before the frame
 * can answer.
 */
export function connectFrame(
  frame: HTMLIFrameElement,
  url: string,
  context: HostContext,
  events: FrameEvents,
): FrameLink {
  const { origin } = new URL(url);
  let port: MessagePort | undefined;
  let page: ReturnType<typeof answerPage> | undefined;
  let current = context;
  const giveUp = () => events.onSilent(port !== undefined);
  let timer = window.setTimeout(giveUp, SILENCE_MS);

  const receive = ({ data }: MessageEvent<Message>) => {
    if (page?.take(data)) {
      return;
    }
    if (data?.method === 'ui/notifications/initialized') {
      window.clearTimeout(timer);
      events.onShown();
      return;
    }
    if (data?.method === 'exhibit/failed') {
      window.clearTimeout(timer);
      events.onFailed();
      return;
    }
    if (data?.method === 'exhibit/marked') {
      events.onMarked({ id: data.id, params: { ...data.params } });
      return;
    }
    if (data?.method === 'exhibit/report') {
      const findings = readArtifactFindings(data.params);
      if (findings) {
        events.onFindings(findings);
      }
    }
  };

  /** Before the page has connected, this only decides what it is told first. */
  const send = (next: HostContext) => {
    current = next;
    port?.postMessage({ method: 'ui/notifications/host-context-changed', params: next });
  };

  const greet = (event: MessageEvent<Message>) => {
    const target = frame.contentWindow;
    if (port || !target || event.source !== target || event.origin !== origin) {
      return;
    }
    if (event.data?.method !== 'exhibit/hello') {
      return;
    }
    /** Again the full time, as `load` may have shortened it. */
    window.clearTimeout(timer);
    timer = window.setTimeout(giveUp, SILENCE_MS);
    const channel = new MessageChannel();
    port = channel.port1;
    page = answerPage(port, events);
    port.onmessage = receive;
    send(current);
    /** The frame in that page is named after this one, for screen readers. */
    const message = { method: 'exhibit/connect', title: frame.title };
    target.postMessage(message, origin, [channel.port2]);
  };

  const onLoad = () => {
    if (!port) {
      window.clearTimeout(timer);
      timer = window.setTimeout(giveUp, GRACE_MS);
    }
  };

  window.addEventListener('message', greet);
  frame.addEventListener('load', onLoad);
  return {
    send,
    mark: (question) => port?.postMessage({ ...question, method: 'exhibit/mark' }),
    close: () => {
      window.clearTimeout(timer);
      window.removeEventListener('message', greet);
      frame.removeEventListener('load', onLoad);
      page?.close();
      port?.close();
    },
  };
}
