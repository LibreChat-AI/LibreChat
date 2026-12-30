import type { ChunkPublicationReceipt } from '~/stream/internal/chunkPublication';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { registerChunkPublicationCapability } from '~/stream/internal/chunkPublication';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { REDIS_STREAM_INTERRUPTED } from '~/stream/redisOutage';

type Write = () => Promise<ChunkPublicationReceipt>;

const outage = new Error('Connection is closed.');
const accepted: Write = async () => undefined;
const refused: Write = async () => false;
const step = { event: 'on_run_step', data: { id: 'step-1' } };
const delta = { event: 'on_message_delta', data: { id: 'step-1' } };

/** Every way a write of a chunk fails, and how the run it belongs to then ends. */
const failures = [
  {
    name: 'the store refuses it before a page has come',
    event: delta,
    append: refused,
    publish: accepted,
    followed: false,
  },
  {
    name: 'the store fails before a page has come',
    event: delta,
    append: async () => Promise.reject(new Error('append failed')),
    publish: accepted,
    followed: false,
  },
  { name: 'the store refuses it', event: step, append: refused, publish: accepted },
  {
    name: 'the store is out of reach',
    event: step,
    append: async () => Promise.reject(outage),
    publish: accepted,
    interrupted: true,
  },
  { name: 'its publication is refused', event: step, append: accepted, publish: refused },
  {
    name: 'its publication finds Redis out of reach',
    event: step,
    append: accepted,
    publish: async () => Promise.reject(outage),
    interrupted: true,
  },
  {
    name: 'the publication of a batched delta is refused',
    event: delta,
    append: accepted,
    publish: refused,
  },
  {
    name: 'the publication of a batched delta finds Redis out of reach',
    event: delta,
    append: accepted,
    publish: async () => Promise.reject(outage),
    interrupted: true,
  },
];

describe('a chunk that cannot be written', () => {
  const window = process.env.STREAM_DELTA_COALESCE_MS;
  let manager: GenerationJobManagerClass;

  afterEach(async () => {
    await manager.destroy();
    if (window === undefined) delete process.env.STREAM_DELTA_COALESCE_MS;
    else process.env.STREAM_DELTA_COALESCE_MS = window;
  });

  async function emit(
    { event, append, publish, followed = true }: (typeof failures)[number],
    options?: { optional: true },
  ): Promise<AbortSignal> {
    process.env.STREAM_DELTA_COALESCE_MS = '25';
    const jobStore = Object.assign(new InMemoryJobStore({ ttlAfterComplete: 0 }), {
      flushPendingAppends: async () => undefined,
    });
    const eventTransport = Object.assign(new InMemoryEventTransport(), {
      flushPendingChunks: async () => undefined,
    });
    manager = new GenerationJobManagerClass();
    manager.configure({ jobStore, eventTransport, isRedis: true });
    manager.initialize();
    const { createdAt, metadata, abortController } = await manager.createJob(
      'chat-1',
      'user-1',
      'chat-1',
    );
    /** As web chat starts its provider: such a run can still store its answer after an outage. */
    const provider = metadata.providerExecutionId ?? '';
    expect(await manager.beginProviderExecution('chat-1', createdAt, provider, undefined, 0)).toBe(
      true,
    );
    if (followed) await manager.subscribe('chat-1', jest.fn());
    jest.spyOn(jobStore, 'appendChunk').mockImplementation(async () => (await append()) !== false);
    registerChunkPublicationCapability(eventTransport, publish);
    await manager.emitChunk('chat-1', event, options).catch(() => undefined);
    await new Promise((resolve) => setImmediate(resolve));
    return abortController.signal;
  }

  it.each(failures)('ends the run when $name', async (failure) => {
    const signal = await emit(failure);
    expect(signal.aborted).toBe(true);
    expect(signal.reason === REDIS_STREAM_INTERRUPTED).toBe(failure.interrupted === true);
  });

  it.each(failures)('leaves the run alone when $name and it is optional', async (failure) => {
    expect((await emit(failure, { optional: true })).aborted).toBe(false);
  });
});
