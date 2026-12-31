import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Gate, Timeline } from './timeline.mts';
import { at, isRecord, readJson } from './json.mts';
import { MODELS } from './config.mts';

/** Text with this word is refused where moderation is on. */
export const FORBIDDEN = 'forbidden';

/** What an action reads, at the provider's address (`Setup.stored`). */
export const STOCK = '/stock';
/** The same, at an address that sends its reader on to `Provider.moved`. */
export const MOVED = '/moved';

export interface ToolUse {
  name: string;
  /** What is only known once the model reads it, such as the id of a task, comes from its messages. */
  args: Record<string, unknown> | ((messages: unknown[]) => Record<string, unknown>);
  /** For a provider that uses an id again in a later answer. */
  id?: string;
}

/** The ids of the tasks that the model has read of, in their order. */
const tasks = (messages: unknown[]) => [
  ...new Set(
    [...JSON.stringify(messages).matchAll(/background_task_id\\*":\\*"([\w-]+)/g)].map(
      ([, id]) => id,
    ),
  ),
];

/** The model checks on the task that it started as this one of its run. */
export const check = (index: number, extra: Record<string, unknown> = {}): ToolUse => ({
  name: 'check_background_task',
  args: (messages) => ({ background_task_id: tasks(messages)[index] ?? 'none', ...extra }),
});

/** What the provider does with one request. */
export interface Turn {
  text?: string[];
  reasoning?: string;
  tools?: ToolUse[];
  /** End with this finish reason instead of the usual one. */
  finish?: string;
  /** Answer with an HTTP error and no output. */
  refuse?: { status: number; message: string };
  /** Drop the connection once the text is sent. */
  cut?: boolean;
  /** Wait here before answering at all. */
  wait?: Gate;
  /** Send the text, then wait here before ending. */
  hold?: Gate;
}

/** What an answer carries in either protocol. */
interface Answer {
  id: string;
  model: string;
  usage: { input: number; output: number };
  calls: { id: string; function: { name: string; arguments: string } }[];
}

/** One request the provider answered, and what it charged for. */
export interface Attempt {
  model: string;
  stream: boolean;
  messages: unknown[];
  tools: string[];
  outcome: 'answered' | 'refused' | 'cut' | 'abandoned';
  /** Absent when the provider reported no usage. */
  usage?: { input: number; output: number };
}

/**
 * A provider that answers from a script, in OpenAI's protocol and in Anthropic's. Turns are queued per model, so a
 * parent and its subagent, or two agents running side by side, cannot take each other's answer.
 * Every attempt reports its own token counts, which lets a usage record be traced to its attempt.
 */
export class Provider {
  attempts: Attempt[] = [];
  /** The temperature of each attempt. It is no part of a recording. */
  temperatures: unknown[] = [];
  /** What each request was signed with, a model's or an action's. No part of a recording. */
  bearers: (string | undefined)[] = [];
  /** Requests for which the case wrote no turn. */
  unscripted: string[] = [];
  /**
   * While set, no request is answered before it opens. The web chat sets it until the browser
   * follows the run: what a late reader is told about finished steps depends on how late it is.
   */
  followed: Gate | undefined;
  /** Where `MOVED` leads. */
  moved = '';
  private turns = new Map<string, Turn[]>();
  /** Answers given per model, which number the tokens and ids each one carries. */
  private served = new Map<string, number>();
  private server: http.Server;
  private timeline: Timeline;

  constructor(timeline: Timeline) {
    this.timeline = timeline;
    this.server = http.createServer((req, res) => {
      this.answer(req, res).catch((error: unknown) => {
        res.destroy(error instanceof Error ? error : undefined);
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (address == null || typeof address === 'string') throw new Error('provider has no port');
    const { port }: AddressInfo = address;
    return `http://127.0.0.1:${port}/v1`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  script(model: string, ...turns: Turn[]): void {
    this.turns.set(model, [...(this.turns.get(model) ?? []), ...turns]);
  }

  /** Turns the case wrote that no request took. */
  left(): string[] {
    return [...this.turns].flatMap(([model, turns]) => turns.map(() => model));
  }

  clear(): void {
    this.attempts = [];
    this.temperatures = [];
    this.bearers = [];
    this.unscripted = [];
    this.followed = undefined;
    this.served.clear();
    this.turns.clear();
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    /* Both come from `boot.cjs`: a browser has joined a run, and a run asks whether one has. */
    if (req.method === 'GET' && (req.url === '/v1/joined' || req.url === '/v1/followed')) {
      if (req.url === '/v1/joined') this.followed?.open();
      await this.followed?.opened;
      res.writeHead(204).end();
      return;
    }
    this.bearers.push(req.headers.authorization);
    if (req.method === 'GET' && req.url === `${STOCK}?item=tea`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ left: 3 }));
      return;
    }
    if (req.method === 'GET' && req.url?.startsWith(`${MOVED}?`)) {
      res.writeHead(302, { Location: this.moved }).end();
      return;
    }
    const body = await readJson(req);
    if (req.url?.endsWith('/moderations')) {
      const flagged = JSON.stringify(at(body, 'input')).includes(FORBIDDEN);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: [{ flagged }] }));
      return;
    }
    const native = req.url?.split('?')[0].endsWith('/messages') === true;
    const known = native || req.url?.endsWith('/chat/completions');
    if (req.method !== 'POST' || !known || !isRecord(body)) {
      res.writeHead(404).end();
      return;
    }
    const model = String(body.model);
    const attempt: Attempt = {
      model,
      stream: body.stream === true,
      messages: Array.isArray(body.messages) ? body.messages : [],
      tools: toolNames(body.tools),
      outcome: 'answered',
    };
    this.attempts.push(attempt);
    this.temperatures.push(body.temperature);
    this.timeline.add('provider', model);

    const turn = this.turns.get(model)?.shift();
    if (turn == null) {
      this.unscripted.push(model);
      refuse(res, 400, `No turn was scripted for ${model}`);
      attempt.outcome = 'refused';
      return;
    }
    await this.followed?.opened;
    if (turn.wait) await turn.wait.opened;
    if (turn.refuse) {
      attempt.outcome = 'refused';
      refuse(res, turn.refuse.status, turn.refuse.message);
      return;
    }

    const count = (this.served.get(model) ?? 0) + 1;
    this.served.set(model, count);
    /* Numbered within the model, so agents that run side by side cannot swap numbers. */
    const serial = (Object.values<string>(MODELS).indexOf(model) + 1) * 100 + count;
    const id = `chatcmpl-golden-${serial}`;
    const usage = { input: 1000 + serial, output: serial };
    const reported = {
      prompt_tokens: usage.input,
      completion_tokens: usage.output,
      total_tokens: usage.input + usage.output,
    };
    const calls = (turn.tools ?? []).map((tool, index) => ({
      index,
      id: tool.id ?? `call_golden_${serial}_${index + 1}`,
      type: 'function',
      function: {
        name: tool.name,
        arguments: JSON.stringify(
          typeof tool.args === 'function' ? tool.args(attempt.messages) : tool.args,
        ),
      },
    }));
    const finish = turn.finish ?? (calls.length > 0 ? 'tool_calls' : 'stop');

    res.on('close', () => {
      if (!res.writableFinished && attempt.outcome === 'answered') {
        attempt.outcome = 'abandoned';
        attempt.usage = undefined;
      }
    });

    if (!attempt.stream) {
      if (turn.hold) await turn.hold.opened;
      attempt.usage = usage;
      const message = {
        role: 'assistant',
        content: turn.text?.join('') ?? null,
        ...(calls.length > 0 && { tool_calls: calls }),
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id,
          object: 'chat.completion',
          created: 1,
          model,
          choices: [{ index: 0, message, finish_reason: finish }],
          usage: reported,
        }),
      );
      return;
    }

    if (native) {
      await this.messages(res, turn, attempt, { id, model, usage, calls });
      return;
    }

    const write = (choices: unknown[], extra: Record<string, unknown> = {}) =>
      res.write(
        `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices, ...extra })}\n\n`,
      );
    const delta = (value: Record<string, unknown>, reason: string | null = null) =>
      write([{ index: 0, delta: value, finish_reason: reason }]);

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    delta({ role: 'assistant', content: '' });
    if (turn.reasoning) delta({ reasoning_content: turn.reasoning });
    for (const text of turn.text ?? []) delta({ content: text });
    if (turn.hold) {
      this.timeline.add('provider', `${model} held`);
      await Promise.race([turn.hold.opened, closed(res)]);
      if (res.destroyed) return;
    }
    if (turn.cut) {
      attempt.outcome = 'cut';
      /* Let the text reach the caller before the connection goes. */
      await new Promise((resolve) => setTimeout(resolve, 50));
      res.destroy();
      return;
    }
    for (const call of calls) delta({ tool_calls: [call] });
    delta({}, finish);
    attempt.usage = usage;
    write([], { usage: reported });
    res.end('data: [DONE]\n\n');
  }

  /** The scripted answer as a stream of Anthropic's `/v1/messages`. */
  private async messages(
    res: http.ServerResponse,
    turn: Turn,
    attempt: Attempt,
    { id, model, usage, calls }: Answer,
  ): Promise<void> {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    emit(res, 'message_start', {
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: usage.input, output_tokens: 1 },
      },
    });
    let index = 0;
    const block = (content: Record<string, unknown>, deltas: Record<string, unknown>[]) => {
      emit(res, 'content_block_start', { index, content_block: content });
      for (const delta of deltas) emit(res, 'content_block_delta', { index, delta });
      emit(res, 'content_block_stop', { index });
      index += 1;
    };
    if (turn.reasoning)
      block({ type: 'thinking', thinking: '', signature: '' }, [
        { type: 'thinking_delta', thinking: turn.reasoning },
        { type: 'signature_delta', signature: 'golden-signature' },
      ]);
    if (turn.text)
      block(
        { type: 'text', text: '' },
        turn.text.map((text) => ({ type: 'text_delta', text })),
      );
    if (turn.cut) {
      attempt.outcome = 'cut';
      await new Promise((resolve) => setTimeout(resolve, 50));
      res.destroy();
      return;
    }
    for (const call of calls)
      block({ type: 'tool_use', id: call.id, name: call.function.name, input: {} }, [
        { type: 'input_json_delta', partial_json: call.function.arguments },
      ]);
    attempt.usage = usage;
    emit(res, 'message_delta', {
      delta: { stop_reason: calls.length > 0 ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: usage.output },
    });
    emit(res, 'message_stop', {});
    res.end();
  }
}

/** One event of Anthropic's stream, whose name is also the type in its data. */
function emit(res: http.ServerResponse, type: string, data: Record<string, unknown>): void {
  res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
}

function closed(res: http.ServerResponse): Promise<void> {
  return new Promise((resolve) => res.once('close', () => resolve()));
}

function refuse(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message, type: 'golden_error', code: 'golden_refused' } }));
}

function toolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((tool) => String(at(tool, 'function', 'name') ?? at(tool, 'name') ?? '?'))
    .sort();
}
