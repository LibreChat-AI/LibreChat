import { logger as transportLogger } from '@librechat/data-schemas';
import type { Redis } from 'ioredis';
import type { TitleMarker } from './task';
import { RedisEventTransport } from '~/stream/implementations/RedisEventTransport';
import { createTitleTasks } from './task';
import { TitleStream } from './stream';

transportLogger.silent = true;

/** Delivers a marker only to a channel still subscribed, and holds the SUBSCRIBE reply. */
function createRedis() {
  const channels = new Set<string>();
  let receive: (channel: string, message: string) => void = () => undefined;
  let acknowledge!: () => void;
  let refuse!: (error: Error) => void;
  const reply = new Promise<void>((resolve, reject) => {
    acknowledge = resolve;
    refuse = reject;
  });
  const subscriber = {
    on: (event: string, listener: typeof receive) => {
      if (event === 'message') receive = listener;
    },
    subscribe: (channel: string) => {
      channels.add(channel);
      return reply;
    },
    unsubscribe: async (channel: string) => channels.delete(channel),
  };
  const publisher = {
    eval: async (_script: string, numKeys: number, ...args: string[]) => {
      const [channel, marker] = args.slice(numKeys);
      if (channels.has(channel)) queueMicrotask(() => receive(channel, marker));
      return ['0', []];
    },
  };
  const transport = new RedisEventTransport(
    publisher as unknown as Redis,
    subscriber as unknown as Redis,
  );
  return { transport, acknowledge, refuse };
}

async function admit() {
  const redis = createRedis();
  const store = new Map<string, TitleMarker>();
  const logger = { debug: jest.fn(), error: jest.fn() };
  const tasks = createTitleTasks({
    saveConvo: jest.fn(),
    getConvoTitleState: jest.fn(),
    markers: {
      get: async (key) => store.get(key),
      set: async (key, marker) => store.set(key, marker),
      delete: async (key) => store.delete(key),
    },
    cache: { set: jest.fn() },
    stream: new TitleStream(redis.transport),
    logger,
  });
  const attempt = await tasks.admit({
    userId: 'user',
    conversationId: 'conversation',
    ctx: { userId: 'user' },
  });
  return { ...redis, attempt, logger };
}

describe('title listener over Redis', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('ends silently when the attempt is over before the listener attached', async () => {
    const { transport, acknowledge, attempt, logger } = await admit();

    await attempt.release();
    acknowledge();
    await jest.advanceTimersByTimeAsync(30_000);

    expect(logger.error).not.toHaveBeenCalled();
    transport.destroy();
  });

  it('logs a listener that fails to attach', async () => {
    const { transport, refuse, attempt, logger } = await admit();

    refuse(new Error('fixture SUBSCRIBE failure'));
    await jest.advanceTimersByTimeAsync(30_000);

    expect(logger.error).toHaveBeenCalledWith(
      '[titles] Failed to watch for title cancellation',
      expect.anything(),
    );
    await attempt.release();
    transport.destroy();
  });
});
