import { randomUUID } from 'node:crypto';
import type { Harness } from './harness.mts';
import type { Client, Reply, Stream } from './client.mts';
import type { Json } from './json.mts';
import { at, text } from './json.mts';
import { received } from './remote.mts';
import { Gate } from './timeline.mts';

/** The parent of a conversation's first message. */
export const ROOT = '00000000-0000-0000-0000-000000000000';
/** The version of the run protocol the web client speaks. */
const PROTOCOL = { 'X-LibreChat-Generation-Protocol': '2' };

/** A turn the app accepted: where to follow it and what it answered. */
export interface Started {
  reply: Reply;
  conversation: string;
  createdAt: number;
}

/** What a caller adds to pass for something it is not. */
export interface Forged {
  headers: Record<string, string>;
  body: Json;
}

/** The web chat's requests, shaped as `packages/chat` shapes them. */
export class Chat {
  private harness: Harness;

  private reader: Client;

  private forged: Forged | undefined;

  private deciders: Client[];

  /** Decisions sent for the run that was started last. */
  private decided = 0;

  /**
   * `reader` is the server a browser follows its runs on, when that is another one. `forged` is
   * added to every request that starts or resumes a run. `deciders` are the servers that get the
   * decisions of a paused run, in turns.
   */
  constructor(
    harness: Harness,
    reader: Client = harness.client,
    forged?: Forged,
    deciders: Client[] = [harness.client],
  ) {
    this.harness = harness;
    this.reader = reader;
    this.forged = forged;
    this.deciders = deciders;
  }

  /** The body of a new message; `extra` turns it into a later one, an edit or a regeneration. */
  turn(agent: string, message: string, extra: Json = {}): Json {
    const id = randomUUID();
    return {
      endpoint: 'agents',
      agent_id: agent,
      text: message,
      sender: 'User',
      isCreatedByUser: true,
      messageId: id,
      overrideUserMessageId: `${id}__0`,
      parentMessageId: ROOT,
      conversationId: null,
      clientRequestId: randomUUID(),
      isTemporary: false,
      isContinued: false,
      ...extra,
    };
  }

  async start(body: Json, path = '/api/agents/chat/agents'): Promise<Started> {
    this.harness.provider.followed = new Gate();
    this.decided = 0;
    const reply = await this.send(this.harness.client, path, body, 'start');
    /* Nobody follows a turn that was refused. */
    if (reply.status >= 400) this.harness.provider.followed?.open();
    return {
      reply,
      conversation: String(at(reply.body, 'conversationId')),
      createdAt: Number(at(reply.body, 'generationCreatedAt')),
    };
  }

  /** Follows a run. `again` is a browser that comes back to one it followed before. */
  async follow({ conversation, createdAt }: Started, again = false): Promise<Stream> {
    const query = new URLSearchParams({
      generationProtocolVersion: '2',
      generationCreatedAt: String(createdAt),
      ...(again && { resume: 'true' }),
    });
    const path = `/api/agents/chat/stream/${conversation}?${query}`;
    const stream = await this.reader.stream(path, {
      token: this.harness.owner.token,
      headers: PROTOCOL,
      step: again ? 'second stream' : 'stream',
    });
    const { provider, server } = this.harness;
    /* With a process of its own for runs, the server says so itself, once it has joined the run. */
    if (server.host && stream.status === 200) await provider.followed?.opened;
    else provider.followed?.open();
    return stream;
  }

  /** Starts a turn, follows it to the end and returns everything the browser received. */
  async run(body: Json): Promise<{ started: Started; seen: Json }> {
    const started = await this.start(body);
    const stream = await this.follow(started);
    await stream.ended;
    return { started, seen: { started: started.reply, ...received(stream) } };
  }

  resume(body: Json): Promise<Reply> {
    const server = this.deciders[this.decided++ % this.deciders.length];
    return this.send(server, '/api/agents/chat/resume', body);
  }

  /** Starts or resumes a run. */
  private send(server: Client, path: string, body: Json, step?: string): Promise<Reply> {
    const { token } = this.harness.owner;
    const headers = { ...PROTOCOL, ...this.forged?.headers };
    const sent = { ...body, ...this.forged?.body };
    return server.send(path, { token, headers, body: sent, step });
  }

  post(path: string, body: Json, step?: string): Promise<Reply> {
    const { token } = this.harness.owner;
    return this.harness.client.send(path, { token, headers: PROTOCOL, body, step });
  }

  status(conversation: string): Promise<Reply> {
    return this.harness.client.send(`/api/agents/chat/status/${conversation}`, {
      token: this.harness.owner.token,
      headers: PROTOCOL,
    });
  }

  /** The turns that wait for the conversation's run to end. */
  queue(conversation: string): Promise<Reply> {
    const query = new URLSearchParams({ conversationId: conversation });
    return this.harness.client.send(`/api/agents/chat/queued-turns?${query}`, {
      token: this.harness.owner.token,
      headers: PROTOCOL,
    });
  }

  /** Waits until the run asks for a decision, and for another one than `last`. */
  async paused({ conversation }: Pick<Started, 'conversation'>, last?: unknown): Promise<Reply> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const reply = await this.status(conversation);
      const pending = at(reply.body, 'pendingAction');
      if (pending != null && at(pending, 'actionId') !== at(last, 'actionId')) return reply;
      if (Date.now() > deadline) throw new Error(`Never paused: ${JSON.stringify(reply.body)}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Whether the owner has no run left that works or waits. */
  async idle(): Promise<boolean> {
    const { token } = this.harness.owner;
    const active = await this.harness.client.expect('/api/agents/chat/active', { token });
    return at(active, 'activeJobIds', 0) === undefined;
  }

  stop({ conversation, createdAt }: Started): Promise<Reply> {
    return this.post('/api/agents/chat/abort', {
      conversationId: conversation,
      generationCreatedAt: createdAt,
    });
  }

  /** Signs in where the link of an MCP server or an action leads, in the browser that shows it. */
  async signIn(place: string, link: string): Promise<Json> {
    const { token } = this.harness.owner;
    /* The app shows the link a moment before it waits for the answer. No person is that fast. */
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const bound = await this.harness.client.request(`${place}/oauth/bind`, {
      method: 'POST',
      token,
    });
    const { origin, searchParams: query } = new URL(link);
    const { identity } = this.harness;
    const back = new URL(query.get('redirect_uri') ?? '');
    back.searchParams.set('code', 'golden-code');
    back.searchParams.set('state', query.get('state') ?? '');
    /* The identity provider takes only a code it gave out. The MCP servers' own one takes any. */
    const path =
      origin === identity.issuer ? identity.agree(link) : `${back.pathname}${back.search}`;
    const cookies = bound.headers.getSetCookie().map((cookie) => cookie.split(';')[0]);
    const returned = await this.harness.client.request(path, {
      headers: { Cookie: cookies.join('; ') },
    });
    return { status: returned.status, location: returned.headers.get('location') };
  }

  /** The latest reply of a conversation and the prompt it answers. */
  async last(conversation: string): Promise<{ prompt: string; reply: string }> {
    const rows = await this.harness.store.db
      .collection('messages')
      .find({ conversationId: conversation })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();
    const last = rows.findLast((row) => row.isCreatedByUser === false);
    return { prompt: text(last, 'parentMessageId'), reply: text(last, 'messageId') };
  }
}
