import { readArtifactFindings } from 'librechat-data-provider';
import type { TArtifactFindings } from 'librechat-data-provider';

/** A frame that could not be loaded still fires `load`; one that could has said hello by then. */
const GRACE_MS = 1_000;
const SILENCE_MS = 8_000;
const MAX_URL_CHARS = 64 * 1024;
const LINKS = new Set(['https:', 'http:', 'mailto:']);

export interface HostContext {
  theme: 'light' | 'dark';
  styles: { variables: Record<string, string | undefined> };
}

export interface FrameEvents {
  /** The artifact is there. Also called when an artifact answers late, after `onSilent`. */
  onShown: () => void;
  /** Our reader page could not draw the document or diagram. */
  onFailed: () => void;
  /** No answer in time. `isReachable` when the page around the artifact was there at least. */
  onSilent: (isReachable: boolean) => void;
  onLink: (url: string) => void;
  /** What was found out about the artifact. Comes again if it has changed some seconds later. */
  onFindings: (findings: TArtifactFindings) => void;
}

export interface FrameLink {
  send: (context: HostContext) => void;
  close: () => void;
}

/** What arrives was written by a page we do not control, so every field is checked when read. */
type Message = { method?: unknown; params?: { url?: unknown } | null } | null | undefined;

/** The address as the browser would open it, or null when a person should not be asked about it. */
export function readLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_URL_CHARS || !URL.canParse(value)) {
    return null;
  }
  const { href, protocol } = new URL(value);
  return LINKS.has(protocol) ? href : null;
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
  let current = context;
  const giveUp = () => events.onSilent(port !== undefined);
  let timer = window.setTimeout(giveUp, SILENCE_MS);

  const receive = ({ data }: MessageEvent<Message>) => {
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
    if (data?.method === 'exhibit/report') {
      const findings = readArtifactFindings(data.params);
      if (findings) {
        events.onFindings(findings);
      }
      return;
    }
    if (data?.method === 'ui/open-link') {
      const link = readLink(data.params?.url);
      if (link) {
        events.onLink(link);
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
    port.onmessage = receive;
    send(current);
    target.postMessage({ method: 'exhibit/connect' }, origin, [channel.port2]);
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
    close: () => {
      window.clearTimeout(timer);
      window.removeEventListener('message', greet);
      frame.removeEventListener('load', onLoad);
      port?.close();
    },
  };
}
