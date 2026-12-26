import type { Json } from './json.mts';
import type { Timeline } from './timeline.mts';
import { at, parse } from './json.mts';

/** The app refuses requests that do not look like a browser's on its own routes. */
const BROWSER =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export interface Reply {
  status: number;
  type: string;
  body: unknown;
}

export interface Frame {
  event?: string;
  data: unknown;
}

export interface Stream {
  status: number;
  type: string;
  /** Grows while the stream is open. */
  frames: Frame[];
  /** Resolves when the stream has ended, however it ended. */
  ended: Promise<void>;
  /** Walks away, as a closed tab does. */
  leave: () => void;
}

interface Options {
  body?: Json;
  method?: string;
  /** A personal API key or a session token. */
  token?: string;
  headers?: Record<string, string>;
  /** Names the steps this request adds to the timeline. */
  step?: string;
}

/** Calls the server the way a caller outside it does. */
export class Client {
  private origin: () => string;
  private timeline: Timeline;

  constructor(origin: () => string, timeline: Timeline) {
    this.origin = origin;
    this.timeline = timeline;
  }

  async send(path: string, options: Options = {}): Promise<Reply> {
    const response = await this.request(path, options);
    const raw = await response.text();
    if (options.step) this.timeline.add('client', `${options.step} answered`);
    return { status: response.status, type: mime(response), body: raw ? parse(raw) : undefined };
  }

  /** As `send`, for a request that must succeed. */
  async expect(path: string, options: Options = {}): Promise<unknown> {
    const reply = await this.send(path, options);
    if (reply.status >= 300)
      throw new Error(`${path}: ${reply.status} ${JSON.stringify(reply.body)}`);
    return reply.body;
  }

  async stream(path: string, options: Options = {}): Promise<Stream> {
    const controller = new AbortController();
    const response = await this.request(path, options, controller.signal);
    if (options.step) this.timeline.add('client', `${options.step} opened`);
    const frames: Frame[] = [];
    let texted = false;
    const read = async () => {
      if (!response.body) return;
      const decoder = new TextDecoder();
      let buffer = '';
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          const frame = toFrame(block);
          if (!frame) continue;
          if (options.step && frames.length === 0)
            this.timeline.add('client', `${options.step} first event`);
          if (options.step && !texted && hasText(frame.data)) {
            texted = true;
            this.timeline.add('client', `${options.step} first text`);
          }
          frames.push(frame);
        }
      }
      if (buffer.trim()) frames.push(toFrame(buffer) ?? { data: parse(buffer) });
    };
    const ended = read().catch((error: unknown) => {
      if (!controller.signal.aborted)
        frames.push({ event: 'connection lost', data: String(error) });
    });
    return {
      status: response.status,
      type: mime(response),
      frames,
      ended,
      leave: () => controller.abort(),
    };
  }

  /** The bare response, for a caller that needs its headers. */
  request(path: string, options: Options = {}, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(60_000);
    return fetch(`${this.origin()}${path}`, {
      method: options.method ?? (options.body ? 'POST' : 'GET'),
      headers: {
        'User-Agent': BROWSER,
        ...(options.body && { 'Content-Type': 'application/json' }),
        ...(options.token && { Authorization: `Bearer ${options.token}` }),
        ...options.headers,
      },
      body: options.body && JSON.stringify(options.body),
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  }
}

/** A browser that comes after the first text gets it in the snapshot that its stream begins with. */
function hasText(data: unknown): boolean {
  if (at(data, 'event') === 'on_message_delta') return true;
  const content = at(data, 'resumeState', 'aggregatedContent');
  return Array.isArray(content) && content.some((part) => Boolean(at(part, 'text')));
}

function mime(response: Response): string {
  return (response.headers.get('content-type') ?? '').split(';')[0];
}

function toFrame(block: string): Frame | undefined {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  /* A block without data is a keepalive comment, which arrives on a timer. */
  if (data.length === 0) return undefined;
  return { ...(event && { event }), data: parse(data.join('\n')) };
}
