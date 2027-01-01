import jwt from 'jsonwebtoken';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Harness } from './harness.mts';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { A2A, message, state } from './a2a.mts';
import { ask, over, Remote } from './remote.mts';
import { HOSTED } from './server.mts';
import { at, text } from './json.mts';
import { DAILY } from './daily.mts';
import { Chat, ROOT } from './chat.mts';

/** A run on its way. */
export interface Begun {
  /** What the start was answered with, as this way gives it. */
  started: unknown;
  /** The ids that this way gives out. Those of a schedule are known once its run waits. */
  conversation?: string;
  response?: string;
  /** The generation of the conversation that the run is. */
  createdAt?: number;
  /** Waits until it is over, also when it was refused or stopped, whatever it asks before that. */
  ends: () => Promise<void>;
  /** Waits until it is over, or asks its person something, and then returns the question. */
  rests: () => Promise<unknown>;
  /** Ends a run that waits for its person. */
  cancel: () => Promise<unknown>;
}

export interface Way {
  /** Whether a run that was started like this can wait for its person. */
  waits: boolean;
  /** Whether the message can say in which folder of a connected computer the run works. */
  places?: boolean;
  /** Starts a run, and does not wait for its end. */
  start: (agent: string, words?: string, folder?: Folder) => Promise<Begun>;
}

/** A folder on a computer that the person connected. */
export interface Folder {
  environmentId: string;
  workspaceId: string;
}

const WORDS = 'Go on';
const OVER = ['COMPLETED', 'FAILED', 'CANCELED', 'REJECTED'];
const ASKING = ['AUTH_REQUIRED', 'INPUT_REQUIRED'];

/** How a request to the API names the folder. */
export const placed = (folder?: Folder): Json =>
  folder ? { code_environment_mode: 'attached', code_workspaces: [{ ...folder }] } : {};

/** What the runs of one harness have been given as ids so far. */
let begun = 0;

export async function until<T>(what: string, find: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const found = await find();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`Never came: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Every way to start a run of an agent for the harness's owner, each with the same few words. */
export function createWays(harness: Harness) {
  const chat = new Chat(harness);
  const remote = new Remote(harness);
  const a2a = new A2A(harness);
  const { client, server } = harness;
  const idle = () => harness.store.settled(() => chat.idle());
  const own = () => ({ token: harness.owner.token });

  /** What the run in a conversation asks, or null once `ended` says that it is over. */
  const asked = (conversation: string, ended: () => Promise<boolean>): Promise<unknown> =>
    until(`the end of ${conversation}`, async () => {
      const { body } = await chat.status(conversation);
      const pending = at(body, 'pendingAction');
      if (pending != null) return body;
      return (await ended()) ? null : undefined;
    });

  /** The answer is the run's end, so nothing is known of it before. */
  const answered = (route: 'completions' | 'responses'): Way => ({
    waits: false,
    places: true,
    start: async (agent, words = WORDS, folder) => {
      const body = ask(route, agent, words, placed(folder));
      const reply = remote.post(route, body).then((done) => {
        assert.equal(done.status, 200, JSON.stringify(done.body));
      });
      /* It may fail before anybody waits for it. */
      reply.catch(() => undefined);
      return { started: undefined, ends: () => reply, rests: () => reply, cancel: () => reply };
    },
  });

  const queue = (
    send: (agent: string, words: string, folder?: Folder) => Promise<Reply>,
    places = false,
  ): Way => ({
    waits: true,
    places,
    start: async (agent, words = WORDS, folder) => {
      const accepted = await send(agent, words, folder);
      assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
      const id = text(accepted.body, 'id');
      /* A final response is readable just before its chat publication ticket is removed.
       * Wait for this response alone so the next database comparison still checks every row. */
      const published = () =>
        until(`publication of ${id}`, async () => {
          const tickets = harness.store.db.collection('chatpublicationrepairs');
          const ticket = await tickets.findOne({ 'response.responseId': id });
          return ticket ? undefined : true;
        });
      const ends = async () => {
        await remote.poll(id);
        await published();
      };
      return {
        started: accepted.body,
        response: id,
        ends,
        rests: async () => {
          const ready = (body: unknown) => at(body, 'required_action') != null || over(body);
          const { body } = await remote.poll(id, ready);
          if (at(body, 'required_action') == null) {
            await published();
            return undefined;
          }
          return (await client.send(`/api/agents/responses/${id}/review`, own())).body;
        },
        cancel: async () => {
          const { key } = harness.owner;
          await client.expect(`/api/agents/v1/responses/${id}/cancel`, { token: key, body: {} });
          await ends();
        },
      };
    },
  });

  const web: Way['start'] = async (agent, words = WORDS, folder) => {
    const place = folder && { codeEnvironmentMode: 'attached', codeWorkspaces: [{ ...folder }] };
    const started = await chat.start(chat.turn(agent, words, place));
    const { conversation, createdAt } = started;
    const stream = await chat.follow(started);
    let isOver = false;
    void stream.ended.then(() => (isOver = true));
    const ends = async () => {
      await stream.ended;
      await idle();
    };
    return {
      started,
      conversation,
      createdAt,
      ends,
      rests: async () => {
        const body = await asked(conversation, async () => isOver);
        if (body == null) await idle();
        return at(body, 'pendingAction');
      },
      cancel: async () => {
        await chat.stop(started);
        await ends();
      },
    };
  };

  const stop = (conversation: string, createdAt: number) =>
    chat.stop({ conversation, createdAt, reply: { status: 200, type: '', body: {} } });

  const schedule: Way['start'] = async (agent, words = WORDS) => {
    const created = await client.expect('/api/schedules', {
      ...own(),
      body: {
        name: 'Golden schedule',
        prompt: words,
        agent_id: agent,
        cadence: DAILY,
        timezone: 'America/New_York',
        target: 'new',
        enabled: true,
        clientRequestId: `ways-${++begun}`,
      },
    });
    const path = `/api/schedules/${text(created, 'id')}`;
    const due = { $set: { nextRunAt: new Date(Date.now() - 1_000) } };
    await harness.store.db.collection('schedules').updateOne({ id: text(created, 'id') }, due);
    await fetch(server.tick, { method: 'POST' });
    /** The schedule's last run, once it has none of these states. */
    const past = (...states: unknown[]) =>
      until('the scheduled run', async () => {
        const { body } = await client.send(path, own());
        const last = at(body, 'lastRun');
        /* It waits for a server that it cannot use, and its owner has it go on without. */
        if (at(body, 'mcpWait') != null) {
          const without = { action: 'run', scheduledFor: at(body, 'nextRunAt') };
          await client.send(`${path}/wait`, { ...own(), body: without });
          await fetch(server.tick, { method: 'POST' });
          return undefined;
        }
        return [undefined, 'started', ...states].includes(at(last, 'status')) ? undefined : last;
      });
    const finish = async () => {
      await idle();
      await client.send(path, { ...own(), method: 'DELETE' });
    };
    let paused: { conversation: string; createdAt: number } | undefined;
    return {
      started: created,
      get conversation() {
        return paused?.conversation;
      },
      get createdAt() {
        return paused?.createdAt;
      },
      ends: async () => {
        await past('requires_action');
        await finish();
      },
      rests: async () => {
        const run = await past();
        if (at(run, 'status') !== 'requires_action') {
          await finish();
          return undefined;
        }
        const conversation = text(run, 'conversationId');
        const body = await asked(conversation, async () => false);
        paused = { conversation, createdAt: Number(at(body, 'createdAt')) };
        return at(body, 'pendingAction');
      },
      cancel: async () => {
        assert.ok(paused, 'the scheduled run waits');
        await stop(paused.conversation, paused.createdAt);
        await finish();
      },
    };
  };

  /** As the worker for Discord puts a question, once it knows whose linked account asks. */
  const discord: Way['start'] = async (agent, words = WORDS) => {
    const id = randomUUID().replaceAll('-', '');
    const occurrence = { id, type: 'discord.ask', occurredAt: 1, source: { type: 'discord', id } };
    const claims = { id: harness.owner.id, scope: 'agent_trigger' };
    const accepted = await client.send('/api/agents/chat/agents', {
      token: jwt.sign(claims, server.env.JWT_SECRET ?? '', { expiresIn: '60s' }),
      headers: { 'x-lc-agent-trigger': '1', 'X-LibreChat-Generation-Protocol': '2' },
      body: {
        text: words,
        endpoint: 'agents',
        agent_id: agent,
        parentMessageId: ROOT,
        isContinued: false,
        isRegenerate: false,
        clientRequestId: id,
        generationProtocolVersion: 2,
        agentTrigger: { version: 1, deliveryId: id, event: occurrence },
        newConversationId: randomUUID(),
      },
    });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const conversation = text(accepted.body, 'conversationId');
    const createdAt = Number(at(accepted.body, 'generationCreatedAt'));
    /** The answer 503 says to ask again: it says nothing of the run. */
    const isOver = async () => {
      const { status, body } = await chat.status(conversation);
      return status !== 503 && at(body, 'active') !== true;
    };
    return {
      started: accepted.body,
      conversation,
      createdAt,
      ends: async () => {
        await until('the end of the question', async () => (await isOver()) || undefined);
        await idle();
      },
      rests: async () => {
        const seen = await asked(conversation, isOver);
        if (seen == null) await idle();
        return at(seen, 'pendingAction');
      },
      cancel: async () => {
        await stop(conversation, createdAt);
        await idle();
      },
    };
  };

  const event: Way['start'] = async (agent, words = WORDS) => {
    const occurrence = { id: 'golden-event', type: 'golden.ready', occurredAt: 1, payload: {} };
    const body: Json = {
      mode: 'fire',
      event: occurrence,
      input: words,
      target: { agentId: agent },
    };
    const { key } = harness.owner;
    const accepted = await client.expect('/api/agents/v1/events', {
      token: key,
      headers: { 'Idempotency-Key': `ways-${++begun}` },
      body,
    });
    const read = async () =>
      (await client.send(`/api/agents/v1/events/${text(accepted, 'id')}`, { token: key })).body;
    const started = await until('the run of the event', async () => {
      const seen = await read();
      return at(seen, 'result', 'conversationId') === undefined ? undefined : seen;
    });
    const conversation = text(started, 'result', 'conversationId');
    const createdAt = Number(at(started, 'result', 'generationCreatedAt'));
    const isOver = async () => at(await read(), 'run', 'endedAt') !== undefined;
    return {
      started,
      conversation,
      createdAt,
      ends: async () => {
        await until('the end of the event', async () => (await isOver()) || undefined);
        await idle();
      },
      rests: async () => {
        const seen = await asked(conversation, isOver);
        if (seen == null) await idle();
        return at(seen, 'pendingAction');
      },
      cancel: async () => {
        await stop(conversation, createdAt);
        await idle();
      },
    };
  };

  const task: Way['start'] = async (agent, words = WORDS) => {
    const sent = await a2a.call(agent, 'SendMessage', {
      ...message(`ways-${++begun}`, words),
      configuration: { returnImmediately: true },
    });
    const id = text(sent, 'task', 'id');
    return {
      started: sent,
      ends: async () => void (await a2a.poll(agent, id, ...OVER)),
      rests: async () => {
        const seen = await a2a.poll(agent, id, ...OVER, ...ASKING);
        return state(seen).endsWith('_REQUIRED') ? seen : undefined;
      },
      cancel: async () => {
        await a2a.call(agent, 'CancelTask', { id });
        await a2a.poll(agent, id, 'CANCELED');
      },
    };
  };

  return {
    'web chat': { waits: true, places: true, start: web },
    completions: answered('completions'),
    responses: answered('responses'),
    'background responses': queue(
      (agent, words, folder) =>
        remote.post(
          'responses',
          ask('responses', agent, words, { background: true, ...placed(folder) }),
        ),
      true,
    ),
    /** As the Slack gateway puts a message: stored, as a list, and with a key for a repeat. */
    Slack: queue((agent, words) =>
      client.send('/api/agents/v1/responses', {
        token: harness.owner.key,
        headers: { 'Idempotency-Key': `ways-${++begun}` },
        body: {
          model: agent,
          input: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: words }] },
          ],
          store: true,
          stream: false,
          background: true,
        },
      }),
    ),
    Discord: { waits: true, start: discord },
    /** Its question has to be readable on every server, which takes Redis. */
    schedule: { waits: HOSTED, start: schedule },
    event: { waits: true, start: event },
    A2A: { waits: true, start: task },
  } satisfies Record<string, Way>;
}
