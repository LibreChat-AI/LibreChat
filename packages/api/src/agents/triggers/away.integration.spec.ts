import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, runAsSystem } from '@librechat/data-schemas';
import type { AgentTriggerDeliveryStore } from './engine';
import { createAgentTriggerDeliveryEngine } from './engine';
import { prepareAgentTriggerDelivery } from './delivery';
import { createAgentTriggerEnvelope } from './envelope';
import { AgentTriggerExecutionError } from './host';
import { mayHaveStarted } from './away';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const NOON = Date.parse('2026-12-01T12:00:00.000Z');
const owner = new mongoose.Types.ObjectId().toString();

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let clock = NOON;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  await methods.ensureAgentTriggerDeliveryIndexes();
}, 120_000);

beforeEach(() => {
  clock = NOON;
});

afterEach(async () => {
  await mongoose.models.AgentTriggerDelivery.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

interface Queued {
  lane?: string;
  startBy?: Date;
}

async function queue(id: string, { lane = id, startBy }: Queued = {}): Promise<string> {
  const envelope = createAgentTriggerEnvelope({
    mode: 'fire',
    requestId: `request-${id}`,
    deliveryId: id,
    receivedAt: clock,
    principal: { id: owner },
    target: { agentId: 'agent-1' },
    event: { id, type: 'test.ready', occurredAt: clock, source: { type: 'test', id: 'test-1' } },
    input: 'Look at it.',
  });
  const prepared = prepareAgentTriggerDelivery(envelope, {
    orderingKey: lane,
    availableAt: new Date(clock),
    startBy,
  });
  await runAsSystem(async () => methods.enqueueAgentTriggerDelivery(prepared));
  /** The store dates it by the clock of the machine, not by the one of this file. */
  await mongoose.models.AgentTriggerDelivery.collection.updateOne(
    { deliveryKey: prepared.deliveryKey },
    { $set: { createdAt: new Date(clock) } },
  );
  return prepared.deliveryKey;
}

const row = async (key: string) => {
  const found = await runAsSystem(async () => methods.getAgentTriggerDelivery(key));
  if (found == null) throw new Error('The delivery is gone');
  return found;
};

/** Whether the run history shows the run of a delivery as waiting. */
const waits = async (key: string) => {
  const away = await runAsSystem(async () => methods.listAwayAgentTriggerDeliveries([key]));
  return away.some((delivery) => !mayHaveStarted(delivery));
};

const notTaken = () =>
  new AgentTriggerExecutionError('No run process', {
    mode: 'fire',
    certainty: 'definite',
    code: 'FIRE_REJECTED',
    status: 503,
    retryable: true,
    notTaken: true,
  });
const failed = (
  certainty: 'definite' | 'ambiguous',
  options: { code?: string; status?: number } = {},
) =>
  new AgentTriggerExecutionError('Not started', {
    mode: 'fire',
    certainty,
    code: options.code ?? 'FIRE_REJECTED',
    status: options.status,
    retryable: true,
  });

/** A web process; `answer` throws what the chat route refuses a run with. */
function server(
  answer: (id: string, signal?: AbortSignal) => void | Promise<void>,
  {
    minutes = 60,
    concurrency = 5,
    random = () => 1,
  }: { minutes?: number; concurrency?: number; random?: () => number } = {},
) {
  const tried: Array<{ id: string; at: number }> = [];
  const engine = createAgentTriggerDeliveryEngine(
    {
      store: {
        claimNext: methods.claimNextAgentTriggerDelivery,
        findEarlierUnsettled: methods.findEarlierAgentTriggerDelivery,
        getBatch: async () => [],
        release: methods.releaseAgentTriggerDelivery,
        beginAttempt: methods.beginAgentTriggerDeliveryAttempt,
        defer: methods.deferAgentTriggerDeliveryAttempt,
        complete: methods.completeAgentTriggerDelivery,
        retry: methods.retryAgentTriggerDelivery,
        dead: methods.deadLetterAgentTriggerDelivery,
      } as AgentTriggerDeliveryStore,
      now: () => new Date(clock),
      random,
      dispatch: async (envelope, context) => {
        const { id } = (envelope as { event: { id: string } }).event;
        tried.push({ id, at: clock });
        await answer(id, context?.signal);
        return { mode: 'fire', status: 'started', conversationId: `chat-${id}` };
      },
    },
    { concurrency, awayWithinMs: async () => minutes * MINUTE },
  );
  return {
    tried,
    engine,
    /** Lets time go by, with a look at the queue every second. */
    pass: async (ms: number, step = SECOND) => {
      await engine.runTick();
      for (const end = clock + ms; clock < end; ) {
        clock = Math.min(clock + step, end);
        await engine.runTick();
      }
    },
  };
}

describe('a run that no run process takes', () => {
  it('starts on its first attempt once one is back, however often it was tried', async () => {
    let away = true;
    const key = await queue('event-1');
    const { pass, tried } = server(() => {
      if (away) throw notTaken();
    });
    await pass(10 * MINUTE);
    const waiting = await row(key);
    expect(waiting).toMatchObject({ status: 'pending', attempts: 0 });
    expect(waiting.away?.since).toEqual(new Date(NOON));
    expect(await waits(key)).toBe(true);
    const tries = tried.length;
    expect(tries).toBeGreaterThan(10);

    away = false;
    await pass(MINUTE);
    const started = await row(key);
    expect(started).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(started.away).toBeUndefined();
    expect(tried).toHaveLength(tries + 1);
    expect(await waits(key)).toBe(false);
  });

  it('is tried soon at first and at most once or twice a minute later', async () => {
    await queue('event-1');
    const { pass, tried } = server(
      () => {
        throw notTaken();
      },
      { random: Math.random },
    );
    await pass(30 * MINUTE);
    const since = tried.map(({ at }) => (at - NOON) / SECOND);
    expect(since[1]).toBeLessThanOrEqual(7);
    const gaps = since.slice(1).map((at, i) => at - since[i]);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(61);
    const later = since.filter((at) => at > 10 * 60).length / 20;
    expect(later).toBeLessThanOrEqual(2);
  });

  it('is given up at the end of its time, after a last try, and says why', async () => {
    const key = await queue('event-1');
    const { pass, tried } = server(() => {
      throw notTaken();
    });
    await pass(60 * MINUTE - SECOND, 5 * SECOND);
    expect(await row(key)).toMatchObject({ status: 'pending' });
    await pass(2 * SECOND);
    expect(tried[tried.length - 1].at).toBe(NOON + 60 * MINUTE);
    expect(await row(key)).toMatchObject({
      status: 'dead',
      lastError: { code: 'START_EXPIRED' },
    });
    expect(await waits(key)).toBe(true);
    const tries = tried.length;
    await pass(5 * MINUTE);
    expect(tried).toHaveLength(tries);
  });

  it('is not started by a run process that is back right after the last try', async () => {
    const key = await queue('event-1');
    let back = false;
    const { pass, tried } = server(() => {
      if (back) return;
      back = clock === NOON + 60 * MINUTE;
      throw notTaken();
    });
    await pass(65 * MINUTE, 5 * SECOND);
    expect(back).toBe(true);
    expect(tried[tried.length - 1].at).toBe(NOON + 60 * MINUTE);
    expect(tried.filter(({ at }) => at === NOON + 60 * MINUTE)).toHaveLength(1);
    expect(await row(key)).toMatchObject({
      status: 'dead',
      lastError: { code: 'START_EXPIRED' },
    });
  });

  it('starts when the run process is back for the last try', async () => {
    const key = await queue('event-1');
    const { pass } = server(() => {
      if (clock < NOON + 60 * MINUTE) throw notTaken();
    });
    await pass(61 * MINUTE, 5 * SECOND);
    expect(await row(key)).toMatchObject({ status: 'succeeded', attempts: 1 });
  });

  it('keeps an earlier latest start that its schedule or event gave it', async () => {
    const key = await queue('event-1', { startBy: new Date(NOON + 5 * MINUTE) });
    const { pass, tried } = server(() => {
      throw notTaken();
    });
    await pass(6 * MINUTE);
    expect(tried[tried.length - 1].at).toBe(NOON + 5 * MINUTE);
    expect(await row(key)).toMatchObject({
      status: 'dead',
      lastError: { code: 'START_EXPIRED' },
    });
  });

  it('goes on waiting on another server, from where it was', async () => {
    const key = await queue('event-1');
    const refuse = () => {
      throw notTaken();
    };
    await server(refuse).pass(40 * MINUTE, 5 * SECOND);
    await server(refuse).pass(21 * MINUTE);
    expect(await row(key)).toMatchObject({ status: 'dead', lastError: { code: 'START_EXPIRED' } });
  });

  it('does not start hours late when the web process was away as well', async () => {
    const key = await queue('event-1');
    await server(() => {
      throw notTaken();
    }).pass(10 * MINUTE);
    clock = NOON + 3 * 60 * MINUTE;
    const { pass, tried } = server(() => undefined);
    await pass(MINUTE);
    expect(tried).toHaveLength(0);
    expect(await row(key)).toMatchObject({ status: 'dead', lastError: { code: 'START_EXPIRED' } });
  });

  it('starts a few minutes late after a short restart at the end of its time', async () => {
    const key = await queue('event-1');
    await server(() => {
      throw notTaken();
    }).pass(59 * MINUTE, 5 * SECOND);
    clock = NOON + 63 * MINUTE;
    await server(() => undefined).pass(MINUTE);
    expect(await row(key)).toMatchObject({ status: 'succeeded', attempts: 1 });
  });

  it('is not given up for its time once a run process answered and its chat is busy', async () => {
    const key = await queue('event-1');
    const { pass } = server(() => {
      if (clock < NOON + 58 * MINUTE) throw notTaken();
      if (clock < NOON + 68 * MINUTE) {
        throw new AgentTriggerExecutionError('Busy', {
          mode: 'fire',
          certainty: 'definite',
          code: 'CONVERSATION_ACTIVE',
          status: 409,
          retryable: true,
          deferWithoutAttempt: true,
        });
      }
    });
    await pass(70 * MINUTE, 5 * SECOND);
    expect(await row(key)).toMatchObject({ status: 'succeeded', attempts: 1 });
  });

  it('is not shown as waiting once a later try may have started it', async () => {
    const key = await queue('event-1');
    let away = true;
    const { pass } = server(() => {
      throw away ? notTaken() : failed('ambiguous', { code: 'NETWORK_ERROR' });
    });
    await pass(2 * MINUTE);
    expect(await waits(key)).toBe(true);
    away = false;
    await pass(MINUTE);
    expect(await row(key)).toMatchObject({ status: 'pending' });
    expect(await waits(key)).toBe(false);
  });

  it('does not give each message of a line the whole time', async () => {
    const keys = [await queue('first', { lane: 'chat' })];
    clock += SECOND;
    keys.push(await queue('second', { lane: 'chat' }));
    const { pass } = server(() => {
      throw notTaken();
    });
    await pass(62 * MINUTE, 5 * SECOND);
    for (const key of keys) {
      expect(await row(key)).toMatchObject({
        status: 'dead',
        lastError: { code: 'START_EXPIRED' },
      });
    }
  });

  it('starts dozens of runs spread out and within the limit, each once', async () => {
    const keys: string[] = [];
    for (let i = 0; i < 40; i += 1) keys.push(await queue(`event-${i}`));
    let away = true;
    const starts: number[] = [];
    const { pass } = server(
      () => {
        if (away) throw notTaken();
        starts.push(clock);
      },
      { random: Math.random },
    );
    await pass(5 * MINUTE);
    away = false;
    await pass(MINUTE + 5 * SECOND);

    expect(starts).toHaveLength(40);
    for (const key of keys) {
      expect(await row(key)).toMatchObject({ status: 'succeeded', attempts: 1 });
    }
    const perSecond = new Map<number, number>();
    for (const at of starts) perSecond.set(at, (perSecond.get(at) ?? 0) + 1);
    /** The limit of this server is five at a time. */
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(5);
    expect(perSecond.size).toBeGreaterThan(12);
  }, 60_000);

  it('gives up after a few tries as before when no waiting is set', async () => {
    const key = await queue('event-1');
    const { pass, tried } = server(
      () => {
        throw notTaken();
      },
      { minutes: 0 },
    );
    await pass(10 * MINUTE);
    const dead = await row(key);
    expect(dead).toMatchObject({ status: 'dead', attempts: 8, lastError: { status: 503 } });
    expect(dead.away).toBeUndefined();
    expect(tried).toHaveLength(8);
  });
});

describe('a run whose try is cut short', () => {
  it('is not put back to wait when its owner is being deleted', async () => {
    const key = await queue('event-1');
    const { engine, tried } = server(() => {
      void engine.cancelUser(owner);
      throw notTaken();
    });
    await engine.runTick();
    expect(tried).toHaveLength(1);
    const found = await row(key);
    expect(found).toMatchObject({ status: 'pending', attempts: 0 });
    expect(found.away).toBeUndefined();
  });

  it('is not called missed when its owner is being deleted at the end of its time', async () => {
    const key = await queue('event-1');
    const { engine, pass } = server(() => {
      if (clock >= NOON + 60 * MINUTE) void engine.cancelUser(owner);
      throw notTaken();
    });
    await pass(61 * MINUTE, 5 * SECOND);
    const found = await row(key);
    expect(found).toMatchObject({ status: 'pending', attempts: 0 });
    expect(found.lastError).toBeUndefined();
  });

  it('does not begin to wait because this server stops', async () => {
    const key = await queue('event-1');
    const { engine } = server(async (_id, signal) => {
      void engine.stop();
      expect(signal?.aborted).toBe(true);
      throw failed('ambiguous', { code: 'NETWORK_ERROR' });
    });
    await engine.runTick();
    const found = await row(key);
    expect(found).toMatchObject({ status: 'pending', attempts: 1 });
    expect(found.away).toBeUndefined();
  });
});

describe('a run that may have started', () => {
  it.each([
    ['a connection that broke', failed('ambiguous', { code: 'NETWORK_ERROR' })],
    ['an outcome that is not known', failed('ambiguous', { status: 502 })],
    ['a plain 503', failed('definite', { status: 503 })],
    ['an error of the server', failed('definite', { status: 500 })],
    ['a web process that is not reached', failed('definite', { code: 'NETWORK_ERROR' })],
  ])('does not wait after %s, and uses its attempts', async (_name, error) => {
    const key = await queue('event-1');
    const { pass, tried } = server(() => {
      throw error;
    });
    await pass(20 * MINUTE);
    const dead = await row(key);
    expect(dead).toMatchObject({ status: 'dead', attempts: 8 });
    expect(dead.lastError?.code).not.toBe('START_EXPIRED');
    expect(dead.away).toBeUndefined();
    expect(tried).toHaveLength(8);
  });

  it('is not called missed when no run process takes it after that', async () => {
    const key = await queue('event-1');
    let first = true;
    const { pass } = server(() => {
      if (first) {
        first = false;
        throw failed('ambiguous', { code: 'NETWORK_ERROR' });
      }
      throw notTaken();
    });
    await pass(90 * MINUTE, 5 * SECOND);
    const dead = await row(key);
    expect(dead).toMatchObject({ status: 'dead', attempts: 8 });
    expect(dead.lastError?.code).not.toBe('START_EXPIRED');
  });
});
