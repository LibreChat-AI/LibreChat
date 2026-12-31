import { readThemeColor } from '@librechat/client';
import InterRegular from '@librechat/client/fonts/Inter-Regular.woff2';
import { readHostTheme } from '~/hooks/MCP/styles';
import { guardFocus } from './focus';

/** What the instructions call each color, and the role of the theme behind it. */
const COLORS: Readonly<Record<string, string>> = {
  '--text': '--text-primary',
  '--soft-text': '--text-secondary',
  '--line': '--border-medium',
  '--soft': '--surface-tertiary',
  '--accent': '--series-1',
  ...Object.fromEntries(
    Array.from({ length: 8 }, (_, index) => [`--s${index + 1}`, `--series-${index + 1}`]),
  ),
};

/** The page itself has to load first, which may take a while on a slow connection. */
const LOAD_MS = 15_000;
const PING_MS = 500;
/** A drawing that has said it is this low has nothing in it. */
const LEAST_HEIGHT = 8;

interface Context {
  theme: 'light' | 'dark';
  colors: Record<string, string>;
}

export const readContext = (): Context => ({
  theme: readHostTheme(),
  colors: Object.fromEntries(
    Object.entries(COLORS).flatMap(([name, role]) => {
      const value = readThemeColor(role);
      return value ? [[name, value]] : [];
    }),
  ),
});

let font: Promise<ArrayBuffer | undefined> | undefined;
/** The frame reaches nothing, so it is given the font of the chat. */
const loadFont = (): Promise<ArrayBuffer | undefined> =>
  (font ??= fetch(InterRegular)
    .then((response) => (response.ok ? response.arrayBuffer() : undefined))
    .catch(() => undefined));

export interface VisualPage {
  url: string;
  html: string;
  title?: string;
  maxHeight: number;
  silentMs: number;
}

export interface VisualEvents {
  /** It is about to run. */
  onStart: () => void;
  onHeight: (height: number) => void;
  /** It has answered for as long as a silent one would have been given. */
  onSteady: () => void;
  /** It did not start, or there is nothing in it. */
  onFailed: () => void;
  /** It has stopped answering, or it has taken the focus. */
  onClosed: () => void;
}

export interface VisualLink {
  disconnect: () => void;
  /** Whether the whole page stood still while the visual was starting. Then it should not start by
   *  itself again. */
  hasStood: () => boolean;
}

interface Said {
  method?: string;
  params?: unknown;
}

/**
 * Connects to the page around a visual (`client/public/exhibit/visual.js`). That page is ours, and the
 * visual inside it is not: only a height, a sign of life and a failure come back, and each is
 * checked here again.
 */
export function connectVisual(
  frame: HTMLIFrameElement,
  { url, html, title, maxHeight, silentMs }: VisualPage,
  events: VisualEvents,
): VisualLink {
  let port: MessagePort | undefined;
  /** It starts because it is in view, or almost. */
  let isSeen = true;
  let isDone = false;
  let hasHeight = false;
  /** It answers, and has drawn nothing yet. */
  let isBlank = false;
  let isSteady = false;
  let wasStanding = false;
  let lastTick = performance.now();
  let wasVisible = false;
  /** Time that a person could have seen it, without an answer and in all. */
  let silent = 0;
  let steady = 0;
  let last = JSON.stringify(readContext());

  const isVisible = () => isSeen && document.visibilityState === 'visible';
  /** The next tick is long overdue, and it was not the browser that slowed it down. */
  const isStanding = () =>
    port !== undefined && !isSteady && performance.now() - lastTick > silentMs;

  const finish = (tell: () => void) => {
    if (!isDone) {
      isDone = true;
      tell();
    }
  };

  const hear = ({ data }: MessageEvent<Said | undefined>) => {
    if (isDone) {
      return;
    }
    const { method, params } = data ?? {};
    if (method === 'visual/failed') {
      finish(events.onFailed);
    } else if (method === 'visual/alive' && hasHeight) {
      silent = 0;
    } else if (method === 'visual/alive') {
      isBlank = true;
    } else if (method === 'visual/height' && typeof params === 'number' && params >= LEAST_HEIGHT) {
      hasHeight = true;
      silent = 0;
      events.onHeight(Math.min(params, maxHeight));
    }
  };

  const greet = ({ source, origin, data }: MessageEvent<Said | undefined>) => {
    const isPage = source === frame.contentWindow && origin === new URL(url).origin;
    if (port || !isPage || data?.method !== 'visual/hello') {
      return;
    }
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = hear;
    silent = 0;
    lastTick = performance.now();
    wasVisible = isVisible();
    events.onStart();
    const params = { ...readContext(), html, title, maxHeight };
    frame.contentWindow?.postMessage({ method: 'visual/draw', params }, origin, [channel.port2]);
    /** Not waited for: until it is there, the visual has the font of the system. */
    void loadFont().then((loaded) => {
      if (loaded && !isDone) {
        channel.port1.postMessage({ method: 'visual/context', params: { font: loaded } });
      }
    });
  };

  /**
   * Counts only while it can be seen, and a pause counts as one step at most: browsers slow a hidden
   * tab down, a computer that slept wakes up with hours on its clock, and a busy visual that shares
   * its process with this page holds up both.
   */
  const tick = () => {
    const now = performance.now();
    const step = Math.min(now - lastTick, PING_MS);
    wasStanding ||= wasVisible && isStanding();
    wasVisible = isVisible();
    lastTick = now;
    if (!wasVisible) {
      silent = 0;
      return;
    }
    silent += step;
    steady += hasHeight ? step : 0;
    if (silent > (port ? silentMs : LOAD_MS)) {
      finish(port && (hasHeight || !isBlank) ? events.onClosed : events.onFailed);
      return;
    }
    if (!isSteady && steady > silentMs) {
      isSteady = true;
      events.onSteady();
    }
    port?.postMessage({ method: 'visual/ping' });
  };

  const seen = new IntersectionObserver(([entry]) => {
    isSeen = entry.isIntersecting;
  });
  const theme = new MutationObserver(() => {
    const context = readContext();
    const next = JSON.stringify(context);
    if (next !== last) {
      last = next;
      port?.postMessage({ method: 'visual/context', params: context });
    }
  });
  const unguard = guardFocus(frame, () => finish(events.onClosed));
  const timer = window.setInterval(tick, PING_MS);
  window.addEventListener('message', greet);
  theme.observe(document.documentElement, { attributeFilter: ['class', 'style'] });
  seen.observe(frame);
  return {
    hasStood: () => wasStanding || (wasVisible && isStanding()),
    disconnect: () => {
      isDone = true;
      unguard();
      port?.close();
      seen.disconnect();
      theme.disconnect();
      window.clearInterval(timer);
      window.removeEventListener('message', greet);
    },
  };
}
