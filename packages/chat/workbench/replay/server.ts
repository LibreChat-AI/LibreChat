import type { ChatFrame, TMessage } from 'librechat-data-provider';
import type { Chat } from '../scenarios';
import type { Phase } from '../report.mts';
import type { Speed } from '../view.mts';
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
  /** How many of them a reader watched. */
  played: number;
  playing: boolean;
  attached: Set<Attachment>;
};

/** A reply counts as streaming from this beat: its row is up and its first words are drawn. */
const STREAMING = 5;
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
  /** How the last turn ended, for a reader who went to another chat before it did. */
  private outcome?: {
    status: 'complete' | 'aborted';
    createdAt: number;
    responseMessageId: string;
  };
  private turns = 0;

  constructor(
    private readonly scenario: Chat,
    private readonly speed: Speed,
    /** Told as a turn is taken, as its words arrive, and as it ends. */
    private readonly onPhase: (phase: Phase) => void = () => undefined,
    /** Told once a turn is over and its stream closed. */
    private readonly onEnd: () => void = () => undefined,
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
    if (route === `GET ${api}/agents/${agent.id}`) return json(agent);
    if (route === `GET ${api}/convos/${id}` && this.messages.length > 0) {
      return json({ conversationId: id, title, endpoint: 'agents', agent_id: agent.id });
    }
    if (route === `GET ${api}/messages/${id}`) {
      return json(this.run ? [...this.messages, this.run.prompt] : this.messages);
    }
    if (route === `GET ${chat}/status/${id}`) {
      return json(
        this.run
          ? { ...this.generation(this.run), active: true }
          : { active: false, terminalOutcome: this.outcome },
      );
    }
    if (route === `POST ${chat}/agents`) {
      this.onPhase('send');
      const { text, parentMessageId, messageId } = await request.json();
      return json(this.generation(this.begin(text, parentMessageId, messageId)));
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
      if (run.attached.size === 1 && !run.playing) {
        run.playing = true;
        this.play(run);
      }
    });
    return () => void run.attached.delete(reader);
  }

  /** The prompt is saved under the id it was sent with, as LibreChat does. */
  private begin(text: string, parentMessageId: string | null, sent?: string): Run {
    const { id, reply, attachments } = this.scenario;
    const [prompt, answer] = converse(`${id}-live-${this.turns++}`, [
      { prompt: text, reply, attachments },
    ]);
    const messageId = sent ?? prompt.messageId;
    const run: Run = {
      created: 3000 + this.turns,
      prompt: { ...prompt, messageId, conversationId: id, parentMessageId },
      reply: { ...answer, conversationId: id, parentMessageId: messageId },
      beats: [],
      at: 0,
      played: 0,
      playing: false,
      attached: new Set(),
    };
    run.beats = recordTurn(run.prompt, run.reply);
    this.run = run;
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
    if (run !== this.run) return;
    const beat = run.beats[run.at];
    const step = () => {
      if (run !== this.run) return;
      run.at += 1;
      run.played += 1;
      const last = run.at === run.beats.length;
      if (last) this.onPhase('settle');
      else if (run.played === STREAMING) this.onPhase('stream');
      if (last) this.settle(run, 'complete');
      for (const reader of [...run.attached]) reader.write(beat.frame);
      if (last) this.end(run);
      else this.play(run);
    };
    if (this.speed === 'instant') step();
    else if (this.speed === 'real') setTimeout(step, beat.wait);
    /* One beat per page frame, written after that frame is painted. The panel draws what it was
       sent once a frame, so every beat is drawn on its own however fast the machine is, and two
       runs draw the same number of times. */ else requestAnimationFrame(() => setTimeout(step));
  }

  /** Saves what the turn left, before its last frame tells the reader to load it. */
  private settle(run: Run, status: 'complete' | 'aborted', reply = run.reply): void {
    this.messages = [...this.messages, run.prompt, reply];
    this.outcome = { status, createdAt: run.created, responseMessageId: reply.messageId };
    this.run = undefined;
  }

  private end(run: Run): void {
    for (const reader of [...run.attached]) reader.end();
    this.onEnd();
  }

  private stop(): void {
    const { run } = this;
    if (!run) return;
    this.onPhase('settle');
    const { content } = partial(run.reply, run.beats.slice(0, run.at));
    const stopped: TMessage = { ...run.reply, content, unfinished: true };
    this.settle(run, 'aborted', stopped);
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
