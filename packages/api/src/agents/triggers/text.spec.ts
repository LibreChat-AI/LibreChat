import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { AgentTriggerDeliveryPersistence, AgentTriggerService } from './service';
import type { AgentTriggerEnvelope } from './envelope';
import { createTriggerText, PRIVATE_TEXT_GONE, PRIVATE_TEXT_REFUSED } from './text';
import { __resetShutdownStateForTests } from '../../app/shutdown';
import { SUBSCRIPTION_SOURCE } from '../authority/context';
import { createAgentTriggerEnvelope } from './envelope';
import { createAgentTriggerService } from './service';

const EMAIL = 'ada.lovelace@example.org';
const PROMPT = `Write to ${EMAIL} about the report.`;
const MARKED = /^Write to \[EMAIL_1_[a-p]{16}\] about the report\.$/;
const REDACT: FiltersConfig = {
  messages: { pii: { action: 'redact', fields: ['text'], starterPatterns: ['email_address'] } },
};
const later = () => new Date(Date.now() + 600_000);

let mongo: MongoMemoryServer;
let service: AgentTriggerService | undefined;
let owner: string;
let filters: FiltersConfig | undefined;
let blocked: string | undefined;
const sent: string[] = [];

const rows = () => mongoose.models.AgentTriggerDelivery.find({}).sort({ _id: 1 }).lean();

function envelope({ id = 'one', source = 'schedule', input = PROMPT } = {}): AgentTriggerEnvelope {
  return createAgentTriggerEnvelope({
    mode: 'fire',
    requestId: `request-${Math.random()}`,
    deliveryId: id,
    receivedAt: Date.now(),
    principal: { id: owner },
    target: { agentId: 'agent-1' },
    event: {
      id,
      type: 'resource.ready',
      occurredAt: 10,
      source: { id: 'source-1', type: source },
      payload: { title: id },
    },
    input,
  });
}

async function start(respond = () => Response.json({ code: 'REFUSED' }, { status: 403 })) {
  const methods = createMethods(mongoose);
  service = createAgentTriggerService({
    methods: methods as typeof methods & AgentTriggerDeliveryPersistence,
    isPrincipalActive: methods.isAgentTriggerPrincipalActive,
    text: createTriggerText({
      store: methods,
      getUser: methods.getUserById,
      getKey: () => 'a'.repeat(64),
      getAppConfig: async () =>
        ({
          filters,
          ...(blocked && {
            messageFilter: {
              pii: {
                starterPatterns: [],
                customPatterns: [{ id: 'x', label: 'x', regex: blocked }],
              },
            },
          }),
        }) as never,
    }),
    deliveryOptions: {
      concurrency: 1,
      tickMs: 5,
      maxIdleTickMs: 20,
      retryBaseMs: 1,
      retryCapMs: 1,
    },
    mintToken: () => 'trigger-token',
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).text);
      return respond();
    },
  });
  await service.initialize({ address: { address: '127.0.0.1', family: 'IPv4', port: 3080 } });
  return service;
}

async function settled(key: string, status = 'dead') {
  for (let i = 0; i < 500; i += 1) {
    const delivery = await service!.getDelivery(key);
    if (delivery?.status === status) return delivery;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`The delivery did not become ${status}`);
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  createModels(mongoose);
  await mongoose.models.AgentTriggerDelivery.init();
}, 60_000);

beforeEach(async () => {
  sent.length = 0;
  filters = REDACT;
  blocked = undefined;
  const user = await mongoose.models.User.create({ email: 'owner@example.com', provider: 'local' });
  owner = user._id.toString();
});

afterEach(async () => {
  await service?.stop();
  service = undefined;
  __resetShutdownStateForTests();
  await Promise.all(
    ['AgentTriggerDelivery', 'User'].map((name) => mongoose.models[name].deleteMany({})),
  );
  await mongoose.connection.collection('usertextkeys').deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
}, 60_000);

describe('the text of a queued delivery', () => {
  it.each(['schedule', SUBSCRIPTION_SOURCE])(
    'is stored with markers for a %s, and its run gets the original on each attempt',
    async (source) => {
      let attempts = 0;
      const queue = await start(() =>
        ++attempts < 3
          ? Response.json({ code: 'SERVER_IS_STARTING' }, { status: 503 })
          : Response.json({ code: 'REFUSED' }, { status: 403 }),
      );
      const { deliveryKey } = await queue.enqueue(envelope({ source }));
      const [queued] = await rows();
      expect(queued.envelope).toMatchObject({ input: expect.stringMatching(MARKED) });
      expect(JSON.stringify(queued)).not.toContain(EMAIL);
      await settled(deliveryKey);
      expect(sent.length).toBeGreaterThanOrEqual(3);
      expect(new Set(sent)).toEqual(new Set([PROMPT]));
      const [ended] = await rows();
      expect(JSON.stringify(ended)).not.toContain(EMAIL);
      expect(ended.envelope).toEqual(queued.envelope);
      const listed = await createMethods(mongoose).listAgentTriggerDeadLetterPage(undefined, {
        limit: 5,
        offset: 0,
      });
      expect(JSON.stringify(listed)).toContain(source);
      expect(JSON.stringify(listed)).not.toMatch(/ada\.lovelace|EMAIL_1|v2:/);
    },
  );

  it.each([
    ['without a match', 'schedule', () => REDACT, 'Write the report.'],
    ['without `redact`', 'schedule', () => undefined, PROMPT],
    ['of another source', 'webhook', () => REDACT, PROMPT],
  ])('stays as it came %s', async (_name, source, policy, input) => {
    filters = policy();
    const queue = await start();
    const given = envelope({ source, input });
    await queue.enqueue(given, { availableAt: later() });
    const [row] = await rows();
    expect(row.envelope).toEqual(given);
    expect(await mongoose.connection.collection('usertextkeys').countDocuments()).toBe(0);
  });

  it('reads nothing more of its owner where nothing is replaced', async () => {
    const queue = await start();
    /** Beside what the queue does for its rows, whose own passes run at any time. */
    const operations = async (source: string) => {
      const seen: string[] = [];
      mongoose.set('debug', (collection: string, method: string) => {
        if (collection.startsWith('user')) seen.push(`${collection}.${method}`);
      });
      try {
        await queue.enqueue(envelope({ id: source, source }), { availableAt: later() });
      } finally {
        mongoose.set('debug', false);
      }
      return seen;
    };
    filters = undefined;
    const untouched = await operations('webhook');
    expect(untouched).toEqual(['users.findOne', 'users.findOne']);
    expect(await operations('schedule')).toEqual(untouched);
    expect(await operations(SUBSCRIPTION_SOURCE)).toEqual(untouched);
  });

  it('is the same delivery when it comes again, also after the policy changed', async () => {
    const queue = await start();
    const again = async (input = PROMPT) =>
      (await queue.enqueue(envelope({ input }), { availableAt: later() })).replayed;
    expect(await again()).toBe(false);
    expect(await again()).toBe(true);
    filters = undefined;
    expect(await again()).toBe(true);
    await expect(again('Write to grace.hopper@example.org about the report.')).rejects.toThrow();
    filters = REDACT;
    await expect(again('Write to grace.hopper@example.org about the report.')).rejects.toThrow();
    expect(await rows()).toHaveLength(1);

    await mongoose.models.AgentTriggerDelivery.deleteMany({});
    filters = undefined;
    expect(await again()).toBe(false);
    filters = REDACT;
    expect(await again()).toBe(true);
    expect(await rows()).toHaveLength(1);
  });

  it('is one prompt for the events a window gathered, stored before and after `redact`', async () => {
    const queue = await start();
    const window = { key: 'window', ms: 300 };
    const send = (id: string) =>
      queue.enqueue(envelope({ id, source: SUBSCRIPTION_SOURCE }), { window });
    const { deliveryKey } = await send('one');
    await send('two');
    filters = undefined;
    await send('three');
    await settled(deliveryKey);
    expect(sent).toEqual([PROMPT]);
  });

  it('ends its delivery for good, with its own reason, once the key is gone', async () => {
    const queue = await start();
    const { deliveryKey } = await queue.enqueue(envelope(), {
      availableAt: new Date(Date.now() + 200),
    });
    await mongoose.connection.collection('usertextkeys').deleteMany({});
    const { attempts, lastError } = await settled(deliveryKey);
    expect(attempts).toBe(1);
    expect(lastError).toMatchObject({
      code: PRIVATE_TEXT_GONE,
      certainty: 'definite',
      retryable: false,
    });
    expect(sent).toEqual([]);
  });

  it.each(['a rule that blocks it', 'a key that does not open'])(
    'is left out by %s, and the delivery ends without a run',
    async (reason) => {
      if (reason === 'a rule that blocks it') blocked = 'report';
      const queue = await start();
      if (!blocked) {
        await queue.enqueue(envelope({ id: 'first' }), {
          availableAt: later(),
          orderingKey: 'first',
        });
        await mongoose.connection
          .collection('usertextkeys')
          .updateMany({}, { $set: { sealedKey: 'v1:damaged' } });
      }
      const { deliveryKey } = await queue.enqueue(envelope());
      const { lastError } = await settled(deliveryKey);
      expect(lastError).toMatchObject({ code: PRIVATE_TEXT_REFUSED, retryable: false });
      expect(JSON.stringify(await rows())).not.toContain(EMAIL);
      expect(sent).toEqual([]);
    },
  );

  it('runs as written over the limit of the policy where it holds nothing to replace', async () => {
    const pii = { ...REDACT.messages?.pii, action: 'redact' as const, maxCharacters: 5 };
    filters = { messages: { pii } };
    const queue = await start();
    const { deliveryKey } = await queue.enqueue(envelope({ input: 'Read the report.' }));
    await settled(deliveryKey);
    expect(sent).toEqual(['Read the report.']);
  });

  it('is not queued for an account that is being deleted', async () => {
    const queue = await start();
    await mongoose.models.User.updateOne(
      { _id: owner },
      { $set: { agentTriggerDeletionStartedAt: new Date() } },
    );
    await expect(queue.enqueue(envelope())).rejects.toThrow('no longer active');
    expect(await rows()).toEqual([]);
  });
});
