import { logger } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import type { Redis, Cluster } from 'ioredis';
import type { ServerSentEvent, StreamEvent } from '~/types';
import {
  ioredisClient as staticRedisClient,
  keyvRedisClient as staticKeyvClient,
  keyvRedisClientReady,
} from '~/cache/redisClients';
import { ATTACHMENTS, KINDS, attachmentData, searchSnapshot, text } from './helpers/attachments';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createStreamServices } from '~/stream/createStreamServices';
import { isAttachmentEvent } from '~/stream/internal/attachments';

logger.silent = true;

const PREFIX = 'AttachmentReplay-Test';
const END = 'the end';

/**
 * Run with: USE_REDIS=true npx jest attachmentReplay.stream_integration
 */
describe('attachments for a reader who joins a running reply late (real Redis)', () => {
  let originalEnv: NodeJS.ProcessEnv;
  let redis: Redis | Cluster;
  let disconnect: Array<() => unknown> = [];
  let managers: GenerationJobManagerClass[] = [];
  let runs = 0;
  let stream = '';

  beforeAll(async () => {
    originalEnv = { ...process.env };
    process.env.USE_REDIS = process.env.USE_REDIS ?? 'true';
    process.env.REDIS_URI = process.env.REDIS_URI ?? 'redis://127.0.0.1:6379';
    process.env.REDIS_KEY_PREFIX = PREFIX;
    jest.resetModules();
    const clients = await import('~/cache/redisClients');
    const client = clients.ioredisClient;
    if (client == null) {
      throw new Error('These specs need a Redis server');
    }
    redis = client;
    await Promise.all([keyvRedisClientReady, clients.keyvRedisClientReady]);
    disconnect = [
      () => client.disconnect(),
      () => clients.keyvRedisClient?.disconnect(),
      () => staticRedisClient?.disconnect(),
      () => staticKeyvClient?.disconnect(),
    ];
  });

  beforeEach(() => {
    stream = `attachment-replay-${Date.now()}-${++runs}`;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await Promise.all(managers.map((manager) => manager.destroy()));
    managers = [];
    held.length = 0;
    const keys = await redis.keys(`*{${stream}}*`);
    await Promise.all(keys.map((key) => redis.del(key)));
  });

  afterAll(async () => {
    await Promise.allSettled(disconnect.map((close) => close()));
    process.env = originalEnv;
  });

  /** One API replica. */
  function replica(redisSubscriber?: Redis | Cluster) {
    const services = createStreamServices({ useRedis: true, redisClient: redis, redisSubscriber });
    const manager = new GenerationJobManagerClass();
    manager.configure(services);
    manager.initialize();
    managers.push(manager);
    return { manager, services };
  }

  /** A run keeps its content alive; the store holds it only weakly. */
  const held: Agents.MessageContentComplex[][] = [];
  const hosted = () => {
    const content: Agents.MessageContentComplex[] = [{ type: 'text', text: 'so far' }];
    held.push(content);
    return content;
  };

  async function host() {
    const owner = replica();
    await owner.manager.createJob(stream, 'user-1');
    owner.manager.setContentParts(stream, hosted());
    await owner.manager.emitChunk(stream, {
      event: 'on_run_step',
      data: {
        id: 'step-message',
        runId: 'run-1',
        index: 0,
        stepDetails: { type: 'message_creation' },
      },
    });
    await owner.manager.emitChunk(stream, text('so far'));
    return owner;
  }

  const until = async (ready: () => boolean): Promise<void> => {
    const deadline = Date.now() + 3000;
    while (!ready() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  const says = (value: string) => (event: ServerSentEvent) =>
    JSON.stringify(event).includes(JSON.stringify(value));

  /** What one reader is sent: the sync frame's replayed events, then live delivery. */
  async function join(manager: GenerationJobManagerClass) {
    const live: ServerSentEvent[] = [];
    const { subscription, resumeState, pendingEvents } = await manager.subscribeWithResume(
      stream,
      (event) => live.push(event),
    );
    expect(subscription).not.toBeNull();
    const replayed: ServerSentEvent[] = JSON.parse(JSON.stringify(pendingEvents));
    subscription?.activate();
    return { live, replayed, resumeState, leave: () => subscription?.unsubscribe() };
  }

  /** Everything the run sent before the marker has reached the reader once the marker has. */
  async function settle(owner: GenerationJobManagerClass, live: ServerSentEvent[]) {
    await owner.emitChunk(stream, text(END));
    await until(() => live.some(says(END)));
  }

  describe.each(['the replica that hosts the run', 'another replica'])('on %s', (where) => {
    const elsewhere = where === 'another replica';

    describe.each(['a second reader', 'a reader who reloads'])('%s', (reader) => {
      test.each(KINDS)('gets a %s sent earlier, once', async (kind) => {
        const owner = await host();
        const first = await join(owner.manager);
        await owner.manager.emitChunk(stream, ATTACHMENTS[kind]);
        await until(() => attachmentData(first.live).length > 0);
        expect(attachmentData(first.live)).toEqual([ATTACHMENTS[kind].data]);
        if (reader === 'a reader who reloads') {
          first.leave();
        }

        const late = await join(elsewhere ? replica().manager : owner.manager);
        expect(late.resumeState).not.toBeNull();
        await settle(owner.manager, late.live);
        expect(attachmentData([...late.replayed, ...late.live])).toEqual([ATTACHMENTS[kind].data]);
      });
    });

    test.each(['before the snapshot', 'after the snapshot', 'after the subscription'] as const)(
      'delivers an attachment sent %s once',
      async (window) => {
        const owner = await host();
        await owner.manager.emitChunk(stream, ATTACHMENTS.file);
        const { manager, services } = elsewhere ? replica() : owner;
        let sent = false;
        const send = async (at: typeof window) => {
          if (!sent && at === window) {
            sent = true;
            await owner.manager.emitChunk(stream, ATTACHMENTS.image);
          }
        };
        const read = manager.getResumeState.bind(manager);
        jest.spyOn(manager, 'getResumeState').mockImplementation(async (...args) => {
          await send('before the snapshot');
          const state = await read(...args);
          await send('after the snapshot');
          return state;
        });
        const peek = services.jobStore.peekSteers.bind(services.jobStore);
        let peeks = 0;
        jest.spyOn(services.jobStore, 'peekSteers').mockImplementation(async (...args) => {
          /** The snapshot reads the queue once; the second read follows the subscription. */
          if (++peeks === 2) {
            await send('after the subscription');
          }
          return peek(...args);
        });

        const late = await join(manager);
        expect(sent).toBe(true);
        await settle(owner.manager, late.live);
        expect(attachmentData([...late.replayed, ...late.live])).toEqual([
          ATTACHMENTS.file.data,
          ATTACHMENTS.image.data,
        ]);
      },
    );

    test('sends only the latest snapshot of one search, and no older one after it', async () => {
      const owner = await host();
      const { manager, services } = elsewhere ? replica() : owner;
      const peek = services.jobStore.peekSteers.bind(services.jobStore);
      let peeks = 0;
      jest.spyOn(services.jobStore, 'peekSteers').mockImplementation(async (...args) => {
        if (++peeks === 2) {
          await owner.manager.emitChunk(stream, searchSnapshot(1));
          await owner.manager.emitChunk(stream, searchSnapshot(2));
        }
        return peek(...args);
      });
      await owner.manager.emitChunk(stream, searchSnapshot(0));
      const late = await join(manager);
      await settle(owner.manager, late.live);
      expect(attachmentData([...late.replayed, ...late.live])).toEqual([searchSnapshot(2).data]);
    });
  });

  test('a run taken over by another replica keeps what its first replica sent', async () => {
    const owner = await host();
    await owner.manager.emitChunk(stream, ATTACHMENTS.file);
    const next = replica();
    expect(await next.manager.getJob(stream)).toBeDefined();
    const reads = jest.spyOn(next.services.jobStore, 'getContentParts');
    const logReads = () => reads.mock.calls.filter(([, , options]) => options?.durableOnly).length;
    next.manager.setContentParts(stream, hosted());
    await next.manager.emitChunk(stream, ATTACHMENTS.image);

    for (const _reader of ['second', 'third']) {
      const late = await join(next.manager);
      await settle(next.manager, late.live);
      expect(attachmentData([...late.replayed, ...late.live])).toEqual([
        ATTACHMENTS.file.data,
        ATTACHMENTS.image.data,
      ]);
      late.leave();
      expect(logReads()).toBe(1);
    }
  });

  test('a reader on the replica that started the run costs no read of the log', async () => {
    const owner = await host();
    await owner.manager.emitChunk(stream, ATTACHMENTS.file);
    const commands = jest.spyOn(redis, 'xrange');
    const reads = jest.spyOn(owner.services.jobStore, 'getContentParts');
    const late = await join(owner.manager);
    expect(attachmentData(late.replayed)).toEqual([ATTACHMENTS.file.data]);
    expect(commands).not.toHaveBeenCalled();
    expect(reads.mock.calls.some(([, , options]) => options?.durableOnly)).toBe(false);
  });

  describe('when an older build, which logs attachments without stamps, hosts the run', () => {
    async function olderHost() {
      const owner = await host();
      const { jobStore } = owner.services;
      const append = jobStore.appendChunk.bind(jobStore);
      jest.spyOn(jobStore, 'appendChunk').mockImplementation((id, chunk, ...rest) => {
        const attachment = typeof chunk === 'object' && chunk != null && isAttachmentEvent(chunk);
        return append(id, attachment ? { ...chunk } : chunk, ...rest);
      });
      return owner;
    }

    /** Joins on a newer replica while `events` go out between its subscription and its log read. */
    async function joinDuring(owner: GenerationJobManagerClass, events: StreamEvent[]) {
      const { manager, services } = replica();
      const peek = services.jobStore.peekSteers.bind(services.jobStore);
      let peeks = 0;
      jest.spyOn(services.jobStore, 'peekSteers').mockImplementation(async (...args) => {
        if (++peeks === 2) {
          for (const event of events) {
            await owner.emitChunk(stream, event);
          }
        }
        return peek(...args);
      });
      const late = await join(manager);
      expect(peeks).toBeGreaterThanOrEqual(2);
      return late;
    }

    test.each(KINDS)('delivers a %s sent while a reader joins once', async (kind) => {
      const owner = await olderHost();
      const late = await joinDuring(owner.manager, [ATTACHMENTS[kind]]);
      await settle(owner.manager, late.live);
      expect(attachmentData([...late.replayed, ...late.live])).toEqual([ATTACHMENTS[kind].data]);
    });

    test('sends no older snapshot of a search after the latest, and goes on with new ones', async () => {
      const owner = await olderHost();
      const late = await joinDuring(owner.manager, [0, 1, 2].map(searchSnapshot));
      await owner.manager.emitChunk(stream, searchSnapshot(3));
      await owner.manager.emitChunk(stream, ATTACHMENTS.file);
      await settle(owner.manager, late.live);
      expect(attachmentData(late.replayed)).toEqual([searchSnapshot(2).data]);
      expect(attachmentData(late.live)).toEqual([searchSnapshot(3).data, ATTACHMENTS.file.data]);
    });
  });

  test('reads attachments from a log an older build wrote without stamps', async () => {
    const owner = await host();
    const { event, data } = ATTACHMENTS.ui_resources;
    await owner.services.jobStore.appendChunk(stream, { event, data });
    const late = await join(replica().manager);
    expect(attachmentData(late.replayed)).toEqual([data]);
  });
});
