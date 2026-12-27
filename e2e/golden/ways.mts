import assert from 'node:assert/strict';
import type { Harness } from './harness.mts';
import type { Reply } from './client.mts';
import type { Json } from './json.mts';
import { A2A, message, state } from './a2a.mts';
import { ask, over, Remote } from './remote.mts';
import { at, text } from './json.mts';
import { Chat } from './chat.mts';

/** A run on its way. */
export interface Begun {
  /** Waits until it has ended, or asks its person something, and then returns the question. */
  rests: () => Promise<unknown>;
  /** Ends a run that waits for its person. */
  cancel: () => Promise<unknown>;
}

export type Way = (agent: string) => Promise<Begun>;

const WORDS = 'Go on';
const RESTING = ['COMPLETED', 'FAILED', 'CANCELED', 'REJECTED', 'AUTH_REQUIRED', 'INPUT_REQUIRED'];

/** What the runs of one harness have been given as ids so far. */
let begun = 0;

async function until<T>(what: string, find: () => Promise<T | undefined>): Promise<T> {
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

  const answered =
    (route: 'completions' | 'responses'): Way =>
    async (agent) => {
      const reply = await remote.post(route, ask(route, agent, WORDS));
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      return { rests: async () => undefined, cancel: async () => undefined };
    };

  const queued = async (accepted: Reply): Promise<Begun> => {
    assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
    const id = text(accepted.body, 'id');
    return {
      rests: async () => {
        const ready = (body: unknown) => at(body, 'required_action') != null || over(body);
        const { body } = await remote.poll(id, ready);
        if (at(body, 'required_action') == null) return undefined;
        return (await client.send(`/api/agents/responses/${id}/review`, own())).body;
      },
      cancel: async () => {
        const { key } = harness.owner;
        await client.expect(`/api/agents/v1/responses/${id}/cancel`, { token: key, body: {} });
        await remote.poll(id);
      },
    };
  };

  const web = async (agent: string): Promise<Begun> => {
    const started = await chat.start(chat.turn(agent, WORDS));
    const stream = await chat.follow(started);
    let isOver = false;
    void stream.ended.then(() => (isOver = true));
    return {
      rests: async () => {
        const body = await asked(started.conversation, async () => isOver);
        if (body == null) await idle();
        return at(body, 'pendingAction');
      },
      cancel: async () => {
        await chat.stop(started);
        await stream.ended;
        await idle();
      },
    };
  };

  const schedule = async (agent: string): Promise<Begun> => {
    const created = await client.expect('/api/schedules', {
      ...own(),
      body: {
        name: 'Golden schedule',
        prompt: WORDS,
        agent_id: agent,
        cadence: { frequency: 'daily', hour: 8, minute: 0 },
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
    const remove = () => client.send(path, { ...own(), method: 'DELETE' });
    let conversation = '';
    let createdAt = 0;
    return {
      rests: async () => {
        const run = await until('the scheduled run', async () => {
          const last = at((await client.send(path, own())).body, 'lastRun');
          return ['started', undefined].includes(at(last, 'status') as string) ? undefined : last;
        });
        if (at(run, 'status') !== 'requires_action') {
          await idle();
          await remove();
          return undefined;
        }
        conversation = text(run, 'conversationId');
        const body = await asked(conversation, async () => false);
        createdAt = Number(at(body, 'createdAt'));
        return at(body, 'pendingAction');
      },
      cancel: async () => {
        await chat.stop({ conversation, createdAt, reply: { status: 200, type: '', body: {} } });
        await idle();
        await remove();
      },
    };
  };

  const event = async (agent: string): Promise<Begun> => {
    const occurrence = { id: 'golden-event', type: 'golden.ready', occurredAt: 1, payload: {} };
    const body: Json = {
      mode: 'fire',
      event: occurrence,
      input: WORDS,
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
    return {
      rests: async () => {
        const seen = await asked(
          conversation,
          async () => at(await read(), 'run', 'endedAt') !== undefined,
        );
        if (seen == null) await idle();
        return at(seen, 'pendingAction');
      },
      cancel: async () => {
        await chat.stop({ conversation, createdAt, reply: { status: 200, type: '', body: {} } });
        await idle();
      },
    };
  };

  const task = async (agent: string): Promise<Begun> => {
    const sent = await a2a.call(agent, 'SendMessage', {
      ...message(`ways-${++begun}`, WORDS),
      configuration: { returnImmediately: true },
    });
    const id = text(sent, 'task', 'id');
    return {
      rests: async () => {
        const seen = await a2a.poll(agent, id, ...RESTING);
        return state(seen).endsWith('_REQUIRED') ? seen : undefined;
      },
      cancel: async () => {
        await a2a.call(agent, 'CancelTask', { id });
        await a2a.poll(agent, id, 'CANCELED');
      },
    };
  };

  return {
    'web chat': web,
    completions: answered('completions'),
    responses: answered('responses'),
    'background responses': async (agent) =>
      queued(await remote.post('responses', ask('responses', agent, WORDS, { background: true }))),
    /** As the Slack gateway puts a message: stored, as a list, and with a key for a repeat. */
    Slack: async (agent) =>
      queued(
        await client.send('/api/agents/v1/responses', {
          token: harness.owner.key,
          headers: { 'Idempotency-Key': `ways-${++begun}` },
          body: {
            model: agent,
            input: [
              { type: 'message', role: 'user', content: [{ type: 'input_text', text: WORDS }] },
            ],
            store: true,
            stream: false,
            background: true,
          },
        }),
      ),
    schedule,
    event,
    A2A: task,
  } satisfies Record<string, Way>;
}
