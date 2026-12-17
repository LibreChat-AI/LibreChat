import type { Harness } from './harness.mts';
import type { Reply, Stream } from './client.mts';
import type { Json } from './json.mts';
import { joinText } from './normalize.mts';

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

const PATHS: Record<Route, string> = {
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

/** Calls the two API routes with the owner's key. */
export class Remote {
  private harness: Harness;

  constructor(harness: Harness) {
    this.harness = harness;
  }

  post(route: Route, body: Json, key = this.harness.owner.key): Promise<Reply> {
    return this.harness.client.send(PATHS[route], { token: key, body });
  }

  get(path: string): Promise<Reply> {
    return this.harness.client.send(`/api/agents/v1${path}`, { token: this.harness.owner.key });
  }

  open(route: Route, body: Json): Promise<Stream> {
    return this.harness.client.stream(PATHS[route], {
      token: this.harness.owner.key,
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
