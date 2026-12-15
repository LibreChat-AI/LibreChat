import type { ChatFrame, TMessage } from 'librechat-data-provider';
import type { Scenario } from '../scenarios';
import type { Speed } from '../view';
import type { Beat } from './turn';
import { partial, recordTurn, snapshot } from './turn';
import { agent, converse } from './parts';

export type Attachment = {
  write(frame: ChatFrame): void;
  end(): void;
  refuse(status: number): void;
};

type Run = {
  created: number;
  prompt: TMessage;
  reply: TMessage;
  beats: Beat[];
  /** How many beats have been played. */
  at: number;
  attached: Set<Attachment>;
};

/** The gap between frames at `fast`: about one page frame, so most frames draw on their own. */
const FAST_MS = 16;
const api = '/api';
const chat = `${api}/agents/chat`;

const json = (body: unknown, status = 200): Response => Response.json(body, { status });

/**
 * A LibreChat server for one scenario, held in the page: it lists one saved conversation, takes
 * a turn, and plays the scenario's recorded reply to whoever is attached.
 */
export class ReplayServer {
  private messages: TMessage[];
  private run?: Run;
  private turns = 0;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly scenario: Scenario,
    private readonly speed: Speed,
    /** Told when a turn starts and when its last frame is written. */
    private readonly onRun: (running: boolean) => void = () => undefined,
  ) {
    this.messages = scenario.messages;
    if (scenario.joinAt == null) return;
    const run = this.begin(scenario.prompt, scenario.messages.at(-1)?.messageId ?? null);
    run.at = Math.floor(run.beats.length * scenario.joinAt);
  }

  async answer(url: URL, request: Request): Promise<Response> {
    const { id, title } = this.scenario;
    const route = `${request.method} ${url.pathname}`;
    if (route === `GET ${api}/config`) return json({ interface: {} });
    if (route === `GET ${api}/agents`) return json({ data: [agent], has_more: false });
    if (route === `GET ${api}/convos`) {
      const conversations = this.messages.length > 0 ? [{ conversationId: id, title }] : [];
      return json({ conversations, nextCursor: null });
    }
    if (route === `GET ${api}/messages/${id}`) {
      return json(this.run ? [...this.messages, this.run.prompt] : this.messages);
    }
    if (route === `GET ${chat}/status/${id}`) {
      return json(this.run ? { ...this.generation(this.run), active: true } : { active: false });
    }
    if (route === `POST ${chat}/agents`) {
      const { text, parentMessageId } = await request.json();
      return json(this.generation(this.begin(text, parentMessageId)));
    }
    if (route === `POST ${chat}/abort`) {
      this.stop();
      return json({ success: true });
    }
    if (request.method === 'PUT' && url.pathname.endsWith('/feedback')) {
      return json(await request.json());
    }
    if (request.method === 'PUT') return json({});
    return json({}, 404);
  }

  /** Attaches a reader to the running turn; the returned function detaches it. */
  attach(url: URL, reader: Attachment): () => void {
    const { run } = this;
    if (!run) {
      queueMicrotask(() => reader.refuse(404));
      return () => undefined;
    }
    queueMicrotask(() => {
      if (url.searchParams.get('resume') === 'true') {
        reader.write(snapshot(run.prompt, run.reply, run.beats.slice(0, run.at)));
      }
      run.attached.add(reader);
      this.play(run);
    });
    return () => void run.attached.delete(reader);
  }

  private begin(text: string, parentMessageId: string | null): Run {
    const { id, reply } = this.scenario;
    const [prompt, answer] = converse(`${id}-live-${this.turns++}`, [{ prompt: text, reply }]);
    const run: Run = {
      created: 3000 + this.turns,
      prompt: { ...prompt, conversationId: id, parentMessageId },
      reply: { ...answer, conversationId: id },
      beats: [],
      at: 0,
      attached: new Set(),
    };
    run.beats = recordTurn(run.prompt, run.reply);
    this.run = run;
    this.onRun(true);
    return run;
  }

  private generation(run: Run): object {
    const { id } = this.scenario;
    return {
      streamId: id,
      conversationId: id,
      createdAt: run.created,
      generationCreatedAt: run.created,
      generationProtocolVersion: 2,
    };
  }

  private play(run: Run): void {
    if (this.timer != null || run !== this.run) return;
    const beat = run.beats[run.at];
    const step = () => {
      this.timer = undefined;
      if (run !== this.run) return;
      run.at += 1;
      const last = run.at === run.beats.length;
      if (last) this.settle([run.prompt, run.reply]);
      for (const reader of [...run.attached]) reader.write(beat.frame);
      if (last) this.end(run);
      else this.play(run);
    };
    if (this.speed === 'instant') step();
    else this.timer = setTimeout(step, this.speed === 'fast' ? FAST_MS : beat.wait);
  }

  /** Saves what the turn left, before its last frame tells the reader to load it. */
  private settle(rows: TMessage[]): void {
    this.messages = [...this.messages, ...rows];
    this.run = undefined;
  }

  private end(run: Run): void {
    for (const reader of [...run.attached]) reader.end();
    this.onRun(false);
  }

  private stop(): void {
    const { run } = this;
    if (!run) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    const { content } = partial(run.reply, run.beats.slice(0, run.at));
    const stopped: TMessage = { ...run.reply, content, unfinished: true };
    this.settle([run.prompt, stopped]);
    for (const reader of [...run.attached]) {
      reader.write({
        final: true,
        terminalStatus: 'aborted',
        aborted: true,
        requestMessage: run.prompt,
        responseMessage: stopped,
        conversation: { conversationId: this.scenario.id },
      });
    }
    this.end(run);
  }
}
