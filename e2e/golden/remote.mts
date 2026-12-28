import type { Harness } from './harness.mts';
import type { Reply, Stream } from './client.mts';
import type { Json } from './json.mts';
import { joinText } from './normalize.mts';
import { at, text } from './json.mts';
import { pdf } from './pdf.mts';

export type Route = 'completions' | 'responses';
export type Mode = 'json' | 'stream';

export interface Entry {
  route: Route;
  mode: Mode;
}

export const ROUTES: Route[] = ['completions', 'responses'];
export const ENTRIES: Entry[] = ROUTES.flatMap((route) => [
  { route, mode: 'json' },
  { route, mode: 'stream' },
]);

export const PATHS: Record<Route, string> = {
  completions: '/api/agents/v1/chat/completions',
  responses: '/api/agents/v1/responses',
};

/** The same question, put the way each of the two protocols puts it. */
export function ask(route: Route, agent: string, content: string, extra: Json = {}): Json {
  return route === 'completions'
    ? { model: agent, messages: [{ role: 'user', content }], ...extra }
    : { model: agent, input: content, ...extra };
}

/** A question with a small text file beside it, put the way each protocol puts it. */
export function askAboutFile(route: Route, agent: string, content: string, extra: Json = {}): Json {
  const file = {
    filename: 'notes.txt',
    file_data: `data:text/plain;base64,${Buffer.from('The sky is green.').toString('base64')}`,
  };
  return route === 'completions'
    ? {
        model: agent,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: content },
              { type: 'file', file },
            ],
          },
        ],
        ...extra,
      }
    : {
        model: agent,
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: content },
              { type: 'input_file', ...file },
            ],
          },
        ],
        ...extra,
      };
}

/** A user message that holds only PDFs, put the way each protocol puts it. */
export function pdfs(route: Route, pages: Record<string, number>): Json {
  const content = Object.entries(pages).map(([name, count]): Json => {
    const file = { filename: `${name}.pdf`, file_data: pdf(count) };
    return route === 'completions' ? { type: 'file', file } : { type: 'input_file', ...file };
  });
  return { role: 'user', content };
}

/** Calls the two API routes with the owner's key. */
export class Remote {
  private harness: Harness;

  constructor(harness: Harness) {
    this.harness = harness;
  }

  post(route: Route, body: Json, key = this.harness.owner.key): Promise<Reply> {
    return this.harness.client.send(PATHS[route], { token: key, body });
  }

  get(path: string, key = this.harness.owner.key): Promise<Reply> {
    return this.harness.client.send(`/api/agents/v1${path}`, { token: key });
  }

  /** Reads a background response until it looks as `ready` says. */
  async poll(id: string, ready: (body: unknown) => boolean = over, key?: string): Promise<Reply> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const read = await this.get(`/responses/${id}`, key);
      if (ready(read.body)) return read;
      if (Date.now() > deadline) throw new Error(`Still waiting: ${JSON.stringify(read)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  /** Another key of the same owner. */
  async key(extra: Json = {}): Promise<string> {
    const { token } = this.harness.owner;
    const body = { name: 'golden extra', ...extra };
    return text(await this.harness.client.expect('/api/api-keys', { token, body }), 'key');
  }

  /** Asks for one JSON answer, and can walk away before it comes. */
  begin(route: Route, body: Json): { ended: Promise<unknown>; leave: () => void } {
    const controller = new AbortController();
    const options = { token: this.harness.owner.key, body };
    const ended = this.harness.client
      .request(PATHS[route], options, controller.signal)
      .then(({ status }) => ({ status }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) throw error;
        return 'left without an answer';
      });
    return { ended, leave: () => controller.abort() };
  }

  open(route: Route, body: Json, key = this.harness.owner.key): Promise<Stream> {
    return this.harness.client.stream(PATHS[route], {
      token: key,
      body: { ...body, stream: true },
      step: 'answer',
    });
  }

  /** Runs to the end and returns everything the caller received. */
  async run({ route, mode }: Entry, body: Json): Promise<Json> {
    if (mode === 'json') return { ...(await this.post(route, body)) };
    const stream = await this.open(route, body);
    await stream.ended;
    return received(stream);
  }
}

/** Whether a background response has ended. */
export function over(body: unknown): boolean {
  return !['queued', 'in_progress'].includes(String(at(body, 'status')));
}

/** What a stream gave its caller. */
export function received(stream: Stream): Json {
  return { status: stream.status, type: stream.type, events: joinText(stream.frames) };
}

/** Waits until an open stream has carried a text, in however many pieces. */
export async function arrived(stream: Stream, text: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!JSON.stringify(joinText(stream.frames)).includes(text)) {
    if (Date.now() > deadline) throw new Error(`"${text}" did not arrive while it was written`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
