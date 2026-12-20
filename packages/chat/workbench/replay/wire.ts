import type { ReplayServer } from './server';

/** What answers for an origin: one chat, or several. */
type Server = Pick<ReplayServer, 'answer' | 'attach'>;
import { Stream } from '../../src/__fixtures__/stream';

/** The reserved suffix every replayed server's origin has. Nothing resolves it, so a request
 *  that escapes the replay fails instead of reaching a network. */
const SUFFIX = '.replay.invalid';
const servers = new Map<string, Server>();

const serverOf = (url: URL): Server => {
  const server = servers.get(url.origin);
  if (!server) throw new TypeError(`No replayed server at ${url.origin}`);
  return server;
};

/** The event stream of one attachment, in place of the page's `XMLHttpRequest`. */
class ReplayStream extends Stream {
  private url?: URL;
  private release?: () => void;
  open(_method?: string, url = ''): void {
    this.url = new URL(url);
  }
  send(): void {
    if (!this.url) return;
    this.release = serverOf(this.url).attach(this.url, {
      write: (frame) => this.write(frame),
      end: () => this.dispatchEvent(new Event('load')),
      refuse: (status) => {
        this.status = status;
        this.dispatchEvent(new Event('error'));
      },
    });
  }
  abort(): void {
    this.release?.();
    this.dispatchEvent(new Event('abort'));
  }
}

/** Answers the package's own requests in the page, so the real backend runs with no network. */
export function installReplay(): void {
  const network = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    return url.hostname.endsWith(SUFFIX) ? serverOf(url).answer(url, request) : network(request);
  };
  Object.defineProperty(globalThis, 'XMLHttpRequest', { value: ReplayStream, configurable: true });
}

/** Gives a server an origin of its own, so several run on one page. */
export function listen(name: string, server: Server): string {
  const origin = `https://${name}${SUFFIX}`;
  servers.set(origin, server);
  return origin;
}
