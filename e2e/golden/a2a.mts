import type { Client, Stream } from './client.mts';
import type { Harness } from './harness.mts';
import type { Json } from './json.mts';
import { at, text } from './json.mts';

/** Calls the agents that a server offers over A2A, with the owner's key. */
export class A2A {
  private harness: Harness;
  private client: Client;

  constructor(harness: Harness, client: Client = harness.client) {
    this.harness = harness;
    this.client = client;
  }

  private options(method: string, params: Json) {
    return {
      token: this.harness.owner.key,
      headers: { 'A2A-Version': '1.0' },
      body: { jsonrpc: '2.0', id: 1, method, params },
    };
  }

  async call(agent: string, method: string, params: Json): Promise<unknown> {
    const { body } = await this.client.send(path(agent), this.options(method, params));
    return at(body, 'result') ?? at(body, 'error');
  }

  open(agent: string, method: string, params: Json): Promise<Stream> {
    return this.client.stream(path(agent), this.options(method, params));
  }

  /** Reads a task until it is in one of these states. */
  async poll(agent: string, id: string, ...states: string[]): Promise<unknown> {
    const deadline = Date.now() + 60_000;
    for (;;) {
      const task = await this.call(agent, 'GetTask', { id });
      if (states.includes(state(task))) return task;
      if (Date.now() > deadline) throw new Error(`Still waiting: ${JSON.stringify(task)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}

const path = (agent: string) => `/api/agents/a2a/v1/${agent}`;

/** A message, of which each needs an id of its own. */
export const message = (messageId: string, words: string, extra: Json = {}): Json => ({
  message: { messageId, role: 'ROLE_USER', parts: [{ text: words }], ...extra },
});

/** `WORKING`, `COMPLETED` and so on. */
export const state = (task: unknown): string =>
  text(task, 'status', 'state').replace('TASK_STATE_', '');

/** The states a stream has shown, in order, each once in a row. */
export function states(stream: Stream): string[] {
  const seen = stream.frames.flatMap(({ data }) => {
    const shown = at(data, 'result', 'task') ?? at(data, 'result', 'statusUpdate');
    return shown ? [state(shown)] : [];
  });
  return seen.filter((value, index) => value !== seen[index - 1]);
}

/** The answer as a client puts it together from the parts of a stream. */
export function answer(stream: Stream): string {
  let words = '';
  for (const { data } of stream.frames) {
    const update = at(data, 'result', 'artifactUpdate');
    const parts =
      at(update, 'artifact', 'parts') ?? at(data, 'result', 'task', 'artifacts', 0, 'parts');
    if (!Array.isArray(parts)) continue;
    const written = parts.map((part) => String(at(part, 'text') ?? '')).join('');
    words = at(update, 'append') === true ? words + written : written;
  }
  return words;
}
