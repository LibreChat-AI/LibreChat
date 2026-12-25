import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, runAsSystem } from '@librechat/data-schemas';
import type { AgentTriggerDeliveryEngineDeps, AgentTriggerDeliveryStore } from './engine';
import { MANUAL_SUBSCRIPTION_EVENT } from '~/agents/authority/context';
import { createAgentTriggerDeliveryEngine } from './engine';
import { prepareAgentTriggerDelivery } from './delivery';
import { createAgentTriggerEnvelope } from './envelope';
import { AgentTriggerExecutionError } from './host';

const MINUTE = 60_000;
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

type Failure = Pick<AgentTriggerExecutionError, 'code' | 'certainty' | 'startBy'> & {
  defer?: boolean;
};

const refused: Failure = { code: 'NO_FREE_PLACE', certainty: 'definite' };
const lost: Failure = { code: 'NETWORK_ERROR', certainty: 'ambiguous' };
const busy: Failure = { code: 'WATCH_CONVERSATION_BUSY', certainty: 'definite', defer: true };

/** An event a trigger matched, in the lane of what it is about; answers its delivery's key. */
async function queue(
  id: string,
  lane = id,
  waiting = true,
  minutes = 60,
  user = owner,
): Promise<string> {
  const envelope = createAgentTriggerEnvelope({
    mode: 'fire',
    requestId: `request-${id}`,
    deliveryId: id,
    receivedAt: clock,
    principal: { id: user },
    target: { agentId: 'agent-1' },
    event: {
      id,
      // A run its owner asked for does not wait for a place.
      type: waiting ? 'github.pull_request.opened' : MANUAL_SUBSCRIPTION_EVENT,
      occurredAt: clock,
      source: { type: 'subscription', id: 'sub_1' },
    },
    input: 'Look at it.',
  });
  const prepared = prepareAgentTriggerDelivery(envelope, {
    orderingKey: lane,
    availableAt: new Date(clock),
  });
  await runAsSystem(async () =>
    methods.enqueueAgentTriggerDelivery({
      ...prepared,
      ...(waiting && { wait: { by: new Date(clock + minutes * MINUTE), requeues: 0 } }),
    }),
  );
  return prepared.deliveryKey;
}

const row = async (key: string) => {
  const found = await runAsSystem(async () => methods.getAgentTriggerDelivery(key));
  if (found == null) throw new Error('The delivery is gone');
  return found;
};

/** One server; `answer` says how the chat route answers the start of an event's run. */
function server(
  answer: (id: string) => Failure | undefined | Promise<Failure | undefined>,
  settle?: AgentTriggerDeliveryEngineDeps['settleSourceBeforeDeadLetter'],
) {
  const tried: string[] = [];
  const store = {
    claimNext: methods.claimNextAgentTriggerDelivery,
    findEarlierUnsettled: methods.findEarlierAgentTriggerDelivery,
    getBatch: async () => [],
    release: methods.releaseAgentTriggerDelivery,
    beginAttempt: methods.beginAgentTriggerDeliveryAttempt,
    defer: methods.deferAgentTriggerDeliveryAttempt,
    complete: methods.completeAgentTriggerDelivery,
    retry: methods.retryAgentTriggerDelivery,
    dead: methods.deadLetterAgentTriggerDelivery,
  } as AgentTriggerDeliveryStore;
  const engine = createAgentTriggerDeliveryEngine(
    {
      store,
      settleSourceBeforeDeadLetter: settle,
      now: () => new Date(clock),
      random: () => 1,
      dispatch: async (envelope) => {
        const { id } = (envelope as { event: { id: string } }).event;
        tried.push(id);
        const failure = await answer(id);
        if (failure == null) {
          return { mode: 'fire', status: 'started', conversationId: `chat-${id}` };
        }
        throw new AgentTriggerExecutionError('not started', {
          mode: 'fire',
          certainty: failure.certainty,
          code: failure.code,
          retryable: true,
          deferWithoutAttempt: failure.defer,
          startBy: failure.startBy,
        });
      },
    },
    { concurrency: 1, startWithinMs: async () => 60 * MINUTE },
  );
  const tick = async () => {
    // A release may leave the next delivery of a lane due at once.
    for (let pass = 0; pass < 4; pass += 1) await engine.runTick();
  };
  return {
    tried,
    tick,
    /** What the line pass does every few seconds, then a claim. */
    pass: async (ms: number) => {
      clock += ms;
      await runAsSystem(async () =>
        methods.wakeParkedAgentTriggerDeliveries?.({ now: new Date(clock), limit: 50 }),
      );
      await tick();
    },
  };
}

/** Another server claimed the delivery, began an attempt and went away. */
async function crash(): Promise<void> {
  const leaseUntil = new Date(clock + 1_000);
  const claim = await runAsSystem(async () =>
    methods.claimNextAgentTriggerDelivery({
      workerId: 'gone',
      claimToken: 'gone',
      now: new Date(clock),
      leaseUntil,
    }),
  );
  await runAsSystem(async () =>
    methods.beginAgentTriggerDeliveryAttempt({
      id: claim!.id,
      workerId: 'gone',
      claimToken: 'gone',
      now: new Date(clock),
    }),
  );
}

describe('an event run that waits for a free place', () => {
  it('starts once a place frees, however often it was refused, on its first attempt', async () => {
    let full = true;
    const key = await queue('event-1');
    const { pass, tried } = server(() => (full ? refused : undefined));
    for (let i = 0; i < 100; i += 1) await pass(10_000);
    const refusals = tried.length;
    full = false;
    await pass(10_000);
    await pass(10_000);

    expect(await row(key)).toMatchObject({ status: 'succeeded', attempts: 1 });
    expect(tried).toHaveLength(refusals + 1);
  });

  it('gives the place to the event that came first, and keeps the order of a lane', async () => {
    let places = 0;
    await queue('first', 'pull-1');
    clock += 1;
    await queue('second', 'pull-1');
    clock += 1;
    await queue('third', 'pull-2');
    const started: string[] = [];
    const { pass } = server((id) => {
      if (places === 0) return refused;
      places -= 1;
      started.push(id);
      return undefined;
    });
    await pass(1_000);
    for (let i = 0; i < 3; i += 1) {
      places = 1;
      await pass(10_000);
    }

    expect(started).toEqual(['first', 'second', 'third']);
  });

  it('wakes a run for each of two places that free at the same moment', async () => {
    const keys = [];
    for (const id of ['first', 'second', 'third']) {
      keys.push(await queue(id));
      clock += 1;
    }
    await server(() => refused).tick();

    /** Both callers have read the line before either moves a run. */
    const model = mongoose.models.AgentTriggerDelivery;
    const update = model.updateOne.bind(model);
    let release: () => void = () => undefined;
    const both = new Promise<void>((resolve) => (release = resolve));
    let callers = 0;
    const spy = jest.spyOn(model, 'updateOne').mockImplementation(((
      ...args: Parameters<typeof update>
    ) => {
      callers += 1;
      if (callers === 2) release();
      return both.then(() => update(...args));
    }) as never);
    const now = new Date(clock);
    const wake = async () =>
      methods.wakeParkedAgentTriggerDeliveries({ now, limit: 1, user: owner });
    const passes = await runAsSystem(async () => Promise.all([wake(), wake()]));
    spy.mockRestore();

    expect(passes.map(({ woken }) => woken)).toEqual([1, 1]);
    const parked = await Promise.all(keys.map(async (key) => (await row(key)).wait?.parkedUntil));
    expect(parked.map((until) => until != null)).toEqual([false, false, true]);
  });

  describe('when a place of the deployment frees', () => {
    const [ended, second, third] = Array.from({ length: 3 }, () =>
      String(new mongoose.Types.ObjectId()),
    );
    /** Waiting runs as [person, lane], longest first; a run in a `busy` lane cannot start yet. */
    it.each<[string, Array<[string, string]>, string[], number[]]>([
      [
        'takes turns by how long they wait, also when the person whose run ended has a long line',
        [
          [ended, 'a'],
          [second, 'b'],
          [ended, 'c'],
          [ended, 'd'],
          [third, 'e'],
        ],
        [],
        [0, 1, 2, 3],
      ],
      [
        'passes over the person whose run ended while they are at their own limit',
        [
          [ended, 'a'],
          [second, 'b'],
          [second, 'c'],
          [third, 'd'],
        ],
        [ended],
        [1, 3],
      ],
      [
        'starts their next run at once when those before it are at their limit or have a busy lane',
        [
          [second, 'a'],
          [third, 'busy'],
          [ended, 'b'],
        ],
        [second],
        [2],
      ],
    ])('%s', async (_case, line, full, order) => {
      const keys: string[] = [];
      for (const [i, [user, lane]] of line.entries()) {
        keys.push(await queue(`run-${i}`, lane, true, 60, user));
        clock += 1;
      }
      await server(() => refused).tick();
      const { AgentTriggerDelivery } = mongoose.models;
      for (const key of keys.filter((_key, i) => line[i][1] === 'busy')) {
        const {
          _id,
          wait: _wait,
          ...rest
        } = await AgentTriggerDelivery.findOne({
          deliveryKey: key,
        }).lean();
        await AgentTriggerDelivery.collection.insertOne({
          ...rest,
          deliveryKey: `before-${key}`,
          laneSequence: rest.laneSequence - 1,
          status: 'leased',
          leaseUntil: new Date(clock + MINUTE),
        });
      }
      const woken: number[] = [];
      for (const _place of order) {
        await runAsSystem(async () =>
          methods.wakeParkedAgentTriggerDeliveries({
            now: new Date(clock),
            limit: 50,
            user: ended,
            mayStart: async (id) => !full.includes(id),
          }),
        );
        const rows = await Promise.all(keys.map(row));
        woken.push(rows.findIndex(({ wait }, i) => !woken.includes(i) && !wait?.parkedUntil));
      }
      expect(woken).toEqual(order);
    });
  });

  it('lets a woken run try before the line pass wakes the next, and waits for no lost server', async () => {
    await queue('first');
    clock += 1;
    await queue('second');
    await server(() => refused).tick();
    const wake = async (user?: string) => {
      const pass = await runAsSystem(async () =>
        methods.wakeParkedAgentTriggerDeliveries({ now: new Date(clock), limit: 50, user }),
      );
      return pass.woken;
    };

    expect(await wake(owner)).toBe(1);
    clock += 1_000;
    expect(await wake()).toBe(0);
    // Nobody took the first up: its server is gone.
    clock += 10_000;
    expect(await wake()).toBe(1);
  });

  it('does not hold up what is queued behind it once it started', async () => {
    let full = true;
    await queue('first', 'chat');
    clock += 1;
    const key = await queue('asked', 'chat', false);
    const { pass } = server((id) => (full && id === 'first' ? refused : undefined));
    await pass(1_000);
    full = false;
    for (let i = 0; i < 6; i += 1) await pass(10_000);

    expect(await row(key)).toMatchObject({ status: 'succeeded' });
  });

  it('is given up at its latest start, and not tried again', async () => {
    const told: string[] = [];
    const key = await queue('event-1');
    const { pass, tried } = server(
      () => refused,
      async (_envelope, { code }) => void told.push(code),
    );
    await pass(0);
    await pass(60 * MINUTE);
    const before = tried.length;
    await pass(5 * MINUTE);

    expect(await row(key)).toMatchObject({
      status: 'dead',
      lastError: { code: 'START_NO_CAPACITY', retryable: false },
    });
    expect(tried).toHaveLength(before);
    expect(told).toEqual(['START_NO_CAPACITY']);
  });

  it('is tried once and then given up where runs may not wait', async () => {
    const [free, full] = [
      await queue('free', 'free', true, 0),
      await queue('full', 'full', true, 0),
    ];
    const { pass, tried } = server((id) => (id === 'full' ? refused : undefined));
    for (let i = 0; i < 4; i += 1) await pass(10_000);

    expect(await row(free)).toMatchObject({ status: 'succeeded' });
    expect(await row(full)).toMatchObject({
      status: 'dead',
      lastError: { code: 'START_NO_CAPACITY' },
    });
    expect(tried.sort()).toEqual(['free', 'full']);
  });

  it('is still tried just after its latest start when no server was there, and later is not', async () => {
    const soon = await queue('soon');
    const { tick, tried } = server(() => undefined);
    clock += 63 * MINUTE;
    await tick();
    expect(await row(soon)).toMatchObject({ status: 'succeeded' });

    const late = await queue('late');
    clock += 120 * MINUTE;
    await tick();
    expect(await row(late)).toMatchObject({ status: 'dead', lastError: { code: 'START_EXPIRED' } });
    expect(tried).toEqual(['soon']);
  });

  it('is tried again after a server went away while it started the run, then given up once', async () => {
    const key = await queue('event-1');
    await crash();
    const { tick, tried } = server(() => refused);
    clock += 120 * MINUTE;
    await tick();
    await tick();

    expect(tried).toEqual(['event-1']);
    expect(await row(key)).toMatchObject({
      status: 'dead',
      lastError: { code: 'START_NO_CAPACITY' },
    });
  });

  it('is tried again after an answer was lost, and a refusal then ends the doubt', async () => {
    const answers = [lost, refused, refused];
    const key = await queue('event-1');
    const { tick, tried } = server(() => answers.shift());
    await tick();
    clock += 90 * MINUTE;
    await tick();
    await tick();

    expect(tried).toEqual(['event-1', 'event-1']);
    expect(await row(key)).toMatchObject({ status: 'dead' });
  });

  it('does not lose events queued behind a conversation that stays busy for hours', async () => {
    let answering = true;
    const keys = [await queue('first', 'chat'), await queue('second', 'chat')];
    const { pass } = server(() => (answering ? busy : undefined));
    for (let i = 0; i < 30; i += 1) await pass(10 * MINUTE);
    answering = false;
    await pass(10 * MINUTE);
    await pass(10_000);

    expect(await Promise.all(keys.map(async (key) => (await row(key)).status))).toEqual([
      'succeeded',
      'succeeded',
    ]);
  });

  it('tells its source again until that succeeded, and is settled only then', async () => {
    const key = await queue('event-1');
    const calls: number[] = [];
    const { pass } = server(
      () => refused,
      async () => {
        calls.push(clock);
        if (calls.length < 7) throw new Error('the database is down');
      },
    );
    await pass(0);
    await pass(60 * MINUTE);
    const from = clock;
    for (let i = 0; i < 20; i += 1) await pass(30_000);
    expect(calls.map((at) => at - from)).toEqual([0, 30_000, 60_000, 120_000, 240_000, 480_000]);
    expect(await row(key)).toMatchObject({ status: 'pending' });
    for (let i = 0; i < 14; i += 1) await pass(30_000);

    expect(calls).toHaveLength(7);
    expect(await row(key)).toMatchObject({
      status: 'dead',
      lastError: { code: 'START_NO_CAPACITY' },
    });
  });

  it('is not started any more once it was given up, also after a server went away meanwhile', async () => {
    const key = await queue('event-1', 'event-1', true, 0);
    const gone = server(
      () => refused,
      () => new Promise<void>(() => undefined),
    );
    void gone.tick();
    for (let i = 0; i < 200 && (await row(key)).lastError == null; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const told: string[] = [];
    const next = server(
      () => undefined,
      async (_envelope, { code }) => void told.push(code),
    );
    for (let i = 0; i < 4; i += 1) await next.pass(10 * MINUTE);

    expect(next.tried).toEqual([]);
    expect(told).toEqual(['START_NO_CAPACITY']);
    expect(await row(key)).toMatchObject({ status: 'dead' });
  });

  it('stays given up for a server whose clock is behind, and counts no attempt it never had', async () => {
    const key = await queue('event-1');
    clock += 120 * MINUTE;
    let told = 0;
    void server(
      () => undefined,
      () => {
        told += 1;
        return new Promise<void>(() => undefined);
      },
    ).tick();
    for (let i = 0; i < 200 && told === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(told).toBe(1);
    const model = mongoose.models.AgentTriggerDelivery;
    await model.updateOne({ deliveryKey: key }, { $set: { leaseUntil: new Date(0) } });
    clock = NOON + 30 * MINUTE;
    const next = server(() => undefined);
    await next.tick();

    expect(next.tried).toEqual([]);
    expect(await model.findOne({ deliveryKey: key }).lean()).toMatchObject({
      status: 'dead',
      attempts: 0,
      lastError: { code: 'START_EXPIRED' },
      history: [
        { attempt: 0, outcome: 'retry' },
        { attempt: 0, outcome: 'dead' },
      ],
    });
  });

  it('keeps why it was given up and holds up nothing while its source cannot be told', async () => {
    const [turn, after] = [await queue('turn', 'chat'), await queue('after', 'chat')];
    const { pass, tried } = server(
      (id) => (id === 'turn' ? { code: 'START_EXPIRED', certainty: 'definite' } : undefined),
      async () => {
        throw new Error('the database is down');
      },
    );
    for (let i = 0; i < 12; i += 1) await pass(10 * MINUTE);

    expect(tried).toEqual(['turn', 'after']);
    expect(await row(after)).toMatchObject({ status: 'succeeded' });
    expect(await row(turn)).toMatchObject({
      status: 'pending',
      lastError: { code: 'START_EXPIRED' },
    });
  });

  it('waits no longer than the start of the conversation it continues', async () => {
    const key = await queue('turn');
    const startBy = new Date(clock + 60 * MINUTE);
    const { pass } = server(() => ({
      code: 'WATCH_CONVERSATION_PENDING',
      certainty: 'definite',
      defer: true,
      startBy,
    }));
    for (let i = 0; i < 5; i += 1) await pass(10 * MINUTE);

    expect((await row(key)).wait?.by).toEqual(startBy);
  });

  it('waits its full time again after an administrator queued it again', async () => {
    const key = await queue('event-1');
    let full = true;
    const { pass } = server(() => (full ? refused : undefined));
    await pass(0);
    await pass(60 * MINUTE);
    const { id } = await row(key);
    await runAsSystem(async () => methods.requeueAgentTriggerDelivery(id, new Date(clock)));
    await pass(30 * MINUTE);
    full = false;
    await pass(10_000);

    expect(await row(key)).toMatchObject({ status: 'succeeded', requeueCount: 1 });
  });

  it('leaves its owner their own messages and approvals, however many events wait', async () => {
    const { env } = process;
    process.env = {
      ...env,
      USE_REDIS: 'false',
      LIMIT_CONCURRENT_MESSAGES: 'true',
      CONCURRENT_MESSAGE_MAX: '1',
    };
    jest.resetModules();
    const { captureChatTurnOrigin } = await import('~/agents/chat/origin');
    const places = await import('~/middleware/concurrency');
    process.env = env;
    places.bindEventRunSettings(async () => ({
      endpoints: { agents: { events: { enabled: true, runs: { concurrentPerUser: 1 } } } },
    }));
    const request = () => ({ user: { id: owner } });
    const going: Array<ReturnType<typeof request>> = [];
    const { tick, tried } = server(async (id) => {
      const req = request();
      const event = { id, type: 'issue.opened', source: { type: 'subscription', id: 'sub_1' } };
      captureChatTurnOrigin(req, { triggered: true, body: { agentTrigger: { event } } });
      const { allowed } = await places.checkAndIncrementPendingRequest(req);
      if (!allowed) return refused;
      going.push(req);
      return undefined;
    });
    await Promise.all(Array.from({ length: 200 }, (_, i) => queue(`event-${i}`)));
    await tick();
    const by = new Date(clock + 60 * MINUTE);
    await mongoose.models.AgentTriggerDelivery.updateMany(
      { status: 'pending' },
      { $set: { availableAt: by, 'wait.refusedAt': new Date(clock), 'wait.parkedUntil': by } },
    );
    /** What the service does with a freed place, before anything else can ask for it. */
    const end = async (req: ReturnType<typeof request>) => {
      await places.decrementPendingRequest(req);
      clock += 1_000;
      await runAsSystem(async () =>
        methods.wakeParkedAgentTriggerDeliveries({ now: new Date(clock), limit: 1, user: owner }),
      );
      await tick();
    };
    const resumed = {
      subject: { kind: 'subscription', id: 'sub_1' },
      delivery: { event: { id: 'event-0', type: 'issue.opened', occurredAt: NOON } },
    } as const;

    expect(going).toHaveLength(1);
    // The first run pauses for an approval, and the next event has its place at once.
    await end(going[0]);
    expect(going).toHaveLength(2);
    const [message, approved] = [request(), request()];
    expect((await places.checkAndIncrementPendingRequest(message)).allowed).toBe(true);
    expect((await places.checkAndIncrementPendingRequest(approved, resumed)).allowed).toBe(true);

    // The approved run counts, so no event starts until both are done.
    const before = tried.length;
    await end(going[1]);
    expect(tried.length).toBe(before + 1);
    expect(going).toHaveLength(2);
    await end(approved);
    expect(going).toHaveLength(3);
    await places.decrementPendingRequest(going[2]);
    await places.decrementPendingRequest(message);
  });
});
