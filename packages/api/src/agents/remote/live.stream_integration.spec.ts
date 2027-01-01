import { randomUUID } from 'node:crypto';
import type { RedisTestClient } from '~/stream/__tests__/helpers/redis';
import type { IEventTransport } from '~/stream/interfaces/IJobStore';
import type { SubscribeWithResumeResult } from '~/types/stream';
import type { ServerSentEvent } from '~/types';
import { clearRedisTestPrefix, createRedisTestClient } from '~/stream/__tests__/helpers/redis';
import { GenerationJobManagerClass, TERMINAL_PUBLICATION_RECONNECT_ERROR } from '~/stream';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { RedisEventTransport } from '~/stream/implementations/RedisEventTransport';
import { enrollAgentExecution, enrollResumedAgentExecution } from './lifecycle';
import { PAUSE_PERSISTENCE_TIMEOUT_MS } from '~/stream/interfaces/IJobStore';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { createStreamServices } from '~/stream/createStreamServices';
import { attachReplayStream } from '~/stream/replay';
import { buildPendingAction } from '../hitl/policy';

const prefix = `live-answer:${randomUUID()}:`;
const PIECES = 200;
const word = (i: number) => `w${i} `;
const full = Array.from({ length: PIECES }, (_, i) => word(i)).join('');
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const step = {
  id: 'step_1',
  index: 0,
  type: 'message_creation',
  stepDetails: { type: 'message_creation', message_creation: { message_id: 'msg_1' } },
};
const call = {
  id: 'step_2',
  index: 1,
  type: 'tool_calls',
  stepDetails: { type: 'tool_calls', tool_calls: [{ id: 'call_1', name: 'search', args: '{}' }] },
};
const result = {
  result: {
    id: 'step_2',
    index: 0,
    type: 'tool_call',
    tool_call: { id: 'call_1', name: 'search', args: '{}', output: 'The result', progress: 1 },
  },
};
const delta = (text: string) => ({ id: 'step_1', delta: { content: [{ type: 'text', text }] } });

let redis: RedisTestClient;
let subscribers: RedisTestClient[] = [];
let managers: GenerationJobManagerClass[] = [];

function server(isRedis: boolean): GenerationJobManagerClass {
  const manager = new GenerationJobManagerClass();
  if (isRedis) {
    const subscriber = createRedisTestClient(prefix);
    subscribers.push(subscriber);
    manager.configure({
      jobStore: new RedisJobStore(redis),
      eventTransport: new RedisEventTransport(redis, subscriber),
      isRedis: true,
      cleanupOnComplete: false,
    });
  } else
    manager.configure({ ...createStreamServices({ useRedis: false }), cleanupOnComplete: false });
  manager.initialize();
  managers.push(manager);
  return manager;
}

const identity = () => ({
  runId: randomUUID(),
  userId: 'user-1',
  conversationId: randomUUID(),
  agentId: 'agent-1',
  protocol: 'responses' as const,
  isPrincipalActive: async () => true,
});

async function start(manager: GenerationJobManagerClass, params = identity()) {
  const execution = await enrollAgentExecution(params, { manager });
  await execution.beginProviderExecution();
  execution.openAnswer();
  await execution.announceChat('question-1');
  execution.live.write('on_run_step', step);
  return execution;
}

/** A page, as the route `/chat/stream/:streamId?resume=true` serves it. */
async function follow(
  manager: GenerationJobManagerClass,
  { runId, createdAt }: { runId: string; createdAt: number },
) {
  const frames: ServerSentEvent[] = [];
  const page = {
    frames,
    end: undefined as ServerSentEvent | undefined,
    error: undefined as string | undefined,
    question: undefined as string | undefined,
    pauses(): string[] {
      const ids: string[] = [];
      for (const frame of frames) {
        if ('sync' in frame) {
          const { resumeState, pendingEvents } = frame as unknown as SubscribeWithResumeResult;
          if (resumeState?.pendingAction?.actionId) ids.push(resumeState.pendingAction.actionId);
          for (const event of pendingEvents ?? []) {
            if ('event' in event && event.event === 'on_pending_action') {
              const id = (event.data as { actionId?: unknown } | undefined)?.actionId;
              if (typeof id === 'string') ids.push(id);
            }
          }
        } else if ('event' in frame && frame.event === 'on_pending_action') {
          const id = (frame.data as { actionId?: unknown } | undefined)?.actionId;
          if (typeof id === 'string') ids.push(id);
        }
      }
      return ids;
    },
    text(): string {
      let text = '';
      for (const frame of frames) {
        if ('sync' in frame) {
          const { resumeState, pendingEvents } = frame as unknown as SubscribeWithResumeResult;
          page.question = resumeState?.userMessage?.messageId;
          for (const part of resumeState?.aggregatedContent ?? [])
            if (part.type === 'text' && typeof part.text === 'string') text += part.text;
          for (const event of pendingEvents ?? []) {
            if ('event' in event && event.event === 'on_message_delta') {
              const { delta: piece } = event.data as ReturnType<typeof delta>;
              text += piece.content[0].text;
            }
          }
        }
        if ('event' in frame && frame.event === 'on_message_delta') {
          const { delta: piece } = frame.data as ReturnType<typeof delta>;
          text += piece.content[0].text;
        }
      }
      return text;
    },
  };
  const job = await manager.getJob(runId);
  if (!job) throw new Error('The run has no job');
  await attachReplayStream({
    jobs: manager,
    job,
    streamId: runId,
    isResume: true,
    res: { writableEnded: false },
    signal: new AbortController().signal,
    expectedCreatedAt: createdAt,
    writeEvent: (frame) => {
      frames.push(frame as ServerSentEvent);
      return true;
    },
    onDone: (event) => {
      page.end = event;
    },
    onError: (error) => {
      page.error = error;
    },
  });
  return page;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await wait(10);
}

beforeAll(() => {
  redis = createRedisTestClient(prefix);
});

afterEach(async () => {
  await Promise.all(managers.map((manager) => manager.destroy()));
  for (const subscriber of subscribers) subscriber.disconnect();
  managers = [];
  subscribers = [];
  jest.restoreAllMocks();
});

afterAll(async () => {
  await clearRedisTestPrefix(redis, prefix);
  redis.disconnect();
});

describe.each([
  ['without Redis, on its own server', false, false],
  ['with Redis, on its own server', true, false],
  ['with Redis, on another server', true, true],
])('the answer of an API run in an open chat, %s', (_name, isRedis, isRemote) => {
  const setup = () => {
    const owner = server(isRedis);
    return { owner, reader: isRemote ? server(isRedis) : owner };
  };

  it('writes nothing until a page follows, then all of it', async () => {
    const { owner, reader } = setup();
    const emit = jest.spyOn(owner, 'emitChunk');
    const execution = await start(owner);
    for (let i = 0; i < PIECES / 2; i++) execution.live.write('on_message_delta', delta(word(i)));
    await wait(30);
    expect(emit).not.toHaveBeenCalled();

    const page = await follow(reader, execution);
    for (let i = PIECES / 2; i < PIECES; i++) {
      execution.live.write('on_message_delta', delta(word(i)));
      if (i % 20 === 0) await wait(5);
    }
    await until(() => page.text().length >= full.length);
    expect(page.text()).toBe(full);
    expect(page.question).toBe('question-1');
    expect(emit.mock.calls.every(([, , options]) => options?.optional === true)).toBe(true);

    await execution.settle();
    await until(() => page.end != null);
    expect(page.end).toMatchObject({
      final: true,
      reconcile: true,
      generationCreatedAt: execution.createdAt,
    });
  });

  it('gives a second page all of the text once, at whatever kept event it joins', async () => {
    const { owner, reader } = setup();
    const write = owner.emitChunk.bind(owner);
    for (let joinsAt = 1; joinsAt <= 40; joinsAt++) {
      const execution = await start(owner);
      /** Two steps in turn, so that the pieces are not joined and go out one by one. */
      execution.live.write('on_run_step', { ...step, id: 'step_2', index: 1 });
      const words = Array.from({ length: 40 }, (_, i) => word(i).trim());
      words.forEach((piece, i) => {
        const id = i % 2 === 0 ? 'step_1' : 'step_2';
        execution.live.write('on_message_delta', { ...delta(`${piece} `), id });
      });
      let second: ReturnType<typeof follow> | undefined;
      let written = 0;
      const emit = jest.spyOn(owner, 'emitChunk').mockImplementation((...args) => {
        const writing = write(...args);
        if (++written === joinsAt) second = follow(reader, execution);
        return writing;
      });
      const pages = [await follow(reader, execution)];
      await until(() => written >= words.length + 2);
      if (!second) throw new Error('No second page joined');
      pages.push(await second);
      const read = (page: (typeof pages)[number]) => page.text().trim().split(' ');
      await until(() => pages.every((page) => read(page).length >= words.length));
      await wait(5);
      for (const page of pages) expect(read(page).sort()).toEqual([...words].sort());
      emit.mockRestore();
      await execution.settle();
    }
  });

  it('tells its end to a page that comes while the run is ending', async () => {
    const { owner, reader } = setup();
    const execution = await start(owner);
    const complete = owner.completeJob.bind(owner);
    let page: Awaited<ReturnType<typeof follow>> | undefined;
    jest.spyOn(owner, 'completeJob').mockImplementation(async (...args) => {
      page = await follow(reader, execution);
      await wait(50);
      return complete(...args);
    });
    await execution.settle();
    await until(() => page?.end != null);
    expect(page?.end).toMatchObject({ final: true, reconcile: true });
  });

  /** Writes some text and a call, waits for a person at that call, and goes on elsewhere. */
  async function pauseAndGoOn(
    from: GenerationJobManagerClass,
    to: GenerationJobManagerClass,
    onPaused: (execution: Awaited<ReturnType<typeof start>>) => Promise<unknown>,
  ) {
    const params = identity();
    const paused = await start(from, params);
    paused.live.write('on_message_delta', delta('Before. '));
    paused.live.write('on_run_step', call);
    const { runId, createdAt } = paused;
    const action = buildPendingAction(
      { type: 'ask_user_question', question: { question: 'Which one?' } },
      {
        streamId: runId,
        responseMessageId: runId,
        conversationId: params.conversationId,
        runId,
        ttlMs: 60_000,
      },
    );
    expect(await paused.pauseForReview(action, async () => {})).toBe(true);
    await paused.settle();
    await onPaused(paused);
    const providerExecutionId = randomUUID();
    const next = { providerExecutionId, providerDrained: true };
    expect(await from.approvals.resolve(runId, action.actionId, next, createdAt)).toBe(true);
    const execution = await enrollResumedAgentExecution(
      { ...params, generationCreatedAt: createdAt, providerExecutionId },
      { manager: to },
    );
    await execution.beginProviderExecution();
    execution.continueAnswer();
    execution.live.write('on_run_step_completed', result);
    execution.live.write('on_run_step', { ...step, id: 'step_3', index: 2 });
    execution.live.write('on_message_delta', { ...delta('After.'), id: 'step_3' });
    return execution;
  }

  it('goes on after a pause for pages of before it, of the pause and of after it', async () => {
    const { owner, reader } = setup();
    const pages: Awaited<ReturnType<typeof follow>>[] = [];
    const execution = await pauseAndGoOn(owner, reader, async (paused) => {
      pages.push(await follow(reader, paused));
      expect(pages[0].text()).toBe('Before. ');
    });
    pages.push(await follow(owner, execution));
    await until(() => pages.every((page) => page.text().includes('After.')));
    for (const page of pages) {
      expect(page.text()).toBe('Before. After.');
      expect(JSON.stringify(page.frames)).toContain('The result');
    }
    await execution.settle();
    await until(() => pages.every((page) => page.end != null));
  });

  it('writes nothing after a pause that nobody follows', async () => {
    const { owner, reader } = setup();
    let emit: jest.SpyInstance | undefined;
    const execution = await pauseAndGoOn(owner, reader, async () => {
      emit = jest.spyOn(reader, 'emitChunk');
    });
    await wait(50);
    expect(emit).not.toHaveBeenCalled();
    await execution.settle();
  });

  it.each(['failed write', 'old owner missed watch', 'owner gone after release'])(
    'recovers a hidden pause without a live notification (%s)',
    async (failure) => {
      const { owner, reader } = setup();
      const params = identity();
      const execution = await start(owner, params);
      const { runId } = execution;
      const action = buildPendingAction(
        { type: 'ask_user_question', question: { question: 'Continue?' } },
        {
          streamId: runId,
          responseMessageId: runId,
          conversationId: params.conversationId,
          runId,
          ttlMs: 60_000,
        },
      );
      execution.live.write('on_message_delta', delta('Before. '));
      expect(await execution.pauseForReview(action, async () => {})).toBe(true);
      if (failure === 'old owner missed watch')
        jest.spyOn(reader, 'follow').mockImplementationOnce(() => {});
      let page = await follow(reader, execution);
      expect(page.pauses()).toEqual([]);
      let beforeReturn: string[] | undefined;
      if (failure === 'owner gone after release') {
        // The writer makes no progress after the store commits. Prove recovery
        // before letting it return, so even a successful later copy is redundant.
        const finish = owner.approvals.finishPausePersistence.bind(owner.approvals);
        jest
          .spyOn(owner.approvals, 'finishPausePersistence')
          .mockImplementationOnce(async (...args) => {
            const released = await finish(...args);
            await until(() => page.pauses().length > 0);
            beforeReturn = page.pauses();
            return released;
          });
      } else {
        const emit = owner.emitChunk.bind(owner);
        jest.spyOn(owner, 'emitChunk').mockImplementation(async (id, event, options) => {
          if ('event' in event && event.event === 'on_pending_action') {
            if (failure === 'failed write') throw new Error('publish failed');
            // Older owners skipped the event if WATCH had not reached them.
            return;
          }
          await emit(id, event, options);
        });
      }
      await expect(execution.settle()).resolves.toEqual({});
      if (failure === 'owner gone after release') expect(beforeReturn).toEqual([action.actionId]);
      if (failure === 'failed write') {
        /** The run cannot tell who missed it, so it has the pages read anew. */
        await until(() => page.error != null);
        expect(page.error).toBe(TERMINAL_PUBLICATION_RECONNECT_ERROR);
        page = await follow(reader, execution);
      }
      await until(() => page.pauses().length > 0);
      expect(page.pauses()).toEqual([action.actionId]);
      expect(page.text()).toBe('Before. ');
      expect(page.frames[page.frames.length - 1]).toMatchObject({ event: 'on_pending_action' });
    },
  );

  it.each([false, true])(
    'shows the pause after steps queued before activation (snapshot has pause: %s)',
    async (inSnapshot) => {
      const { owner, reader } = setup();
      const params = identity();
      const execution = await start(owner, params);
      const { runId } = execution;
      const action = buildPendingAction(
        { type: 'ask_user_question', question: { question: 'Continue?' } },
        {
          streamId: runId,
          responseMessageId: runId,
          conversationId: params.conversationId,
          runId,
          ttlMs: 60_000,
        },
      );
      execution.live.write('on_run_step', call);
      expect(await execution.pauseForReview(action, async () => {})).toBe(true);
      if (inSnapshot) {
        await execution.settle();
        expect((await reader.getResumeState(runId))?.pendingAction?.actionId).toBe(action.actionId);
        // A pre-pause step reaches the subscription after the snapshot, before activation.
        const transport: IEventTransport = isRedis
          ? RedisEventTransport.prototype
          : InMemoryEventTransport.prototype;
        const subscribe = transport.subscribe;
        jest.spyOn(transport, 'subscribe').mockImplementationOnce(function (
          this: IEventTransport,
          ...args
        ) {
          const subscription = subscribe.apply(this, args);
          args[1].onChunk({ event: 'on_run_step', data: call }, execution.createdAt);
          return subscription;
        });
      } else {
        const store = reader.getJobStore();
        const claim = store.claimFirstSubscriber.bind(store);
        const read = store.getJob.bind(store);
        jest.spyOn(store, 'claimFirstSubscriber').mockImplementationOnce((...args) => {
          const claimed = claim(...args);
          jest.spyOn(store, 'getJob').mockImplementationOnce(async (id) => {
            await claimed;
            await execution.settle();
            return read(id);
          });
          return claimed;
        });
      }
      const page = await follow(reader, execution);
      await until(() => page.pauses().length > 0);
      expect(page.pauses()).toEqual([action.actionId]);
      const events = page.frames.flatMap((frame) =>
        'sync' in frame ? (frame as unknown as SubscribeWithResumeResult).pendingEvents : [frame],
      );
      const names = events.flatMap((frame) => ('event' in frame ? [frame.event] : []));
      expect(names).toContain('on_run_step');
      expect(names[names.length - 1]).toBe('on_pending_action');
    },
  );

  it('delivers the current pause once across watch-gap, persistence, pre-emit, late, and replaced attachments', async () => {
    const { owner, reader } = setup();
    const params = identity();
    const execution = await start(owner, params);
    execution.live.write('on_message_delta', delta('Before. '));
    execution.live.write('on_run_step', call);
    const { runId, createdAt } = execution;
    const makePause = (question: string) =>
      buildPendingAction(
        { type: 'ask_user_question', question: { question } },
        {
          streamId: runId,
          responseMessageId: runId,
          conversationId: params.conversationId,
          runId,
          ttlMs: 60_000,
        },
      );
    const first = makePause('First?');

    /** Follower joins while its watch signal is still in flight when the pause settles. */
    const origFollow = reader.follow.bind(reader);
    const followSpy = jest.spyOn(reader, 'follow').mockImplementationOnce((streamId, epoch) => {
      setTimeout(() => origFollow(streamId, epoch), 120);
    });
    const watchGap = await follow(reader, execution);
    followSpy.mockRestore();

    /** Follower joins while pause persistence is still pending, before live flush or finishPausePersistence. */
    let duringPersist!: Awaited<ReturnType<typeof follow>>;
    expect(
      await execution.pauseForReview(first, async () => {
        duringPersist = await follow(reader, execution);
        expect(duringPersist.pauses()).toEqual([]);
      }),
    ).toBe(true);

    /** Follower joins right after finishPausePersistence clears, before showPause emits. */
    const origFinish = owner.approvals.finishPausePersistence.bind(owner.approvals);
    let beforeEmit!: Awaited<ReturnType<typeof follow>>;
    jest
      .spyOn(owner.approvals, 'finishPausePersistence')
      .mockImplementationOnce(async (...args) => {
        const released = await origFinish(...args);
        beforeEmit = await follow(reader, execution);
        return released;
      });
    await execution.settle();

    /** Follower joins after the pause has fully settled. */
    const late = await follow(reader, execution);
    await until(() =>
      [watchGap, duringPersist, beforeEmit, late].every(
        (page) => page.pauses().length === 1 && page.text() === 'Before. ',
      ),
    );
    await wait(150);
    for (const page of [watchGap, duringPersist, beforeEmit, late]) {
      expect(page.pauses()).toEqual([first.actionId]);
      expect(page.text()).toBe('Before. ');
    }

    /** Snapshot sees Pause 1, then Pause 1 resolves and Pause 2 settles before SUBSCRIBE completes. */
    const second = makePause('Second?');
    const origResume = reader.getResumeState.bind(reader);
    jest.spyOn(reader, 'getResumeState').mockImplementationOnce(async (...args) => {
      const snapshot = await origResume(...args);
      const nextProvider = randomUUID();
      expect(
        await owner.approvals.resolve(
          runId,
          first.actionId,
          { providerExecutionId: nextProvider, providerDrained: true },
          createdAt,
        ),
      ).toBe(true);
      const resumed = await enrollResumedAgentExecution(
        { ...params, generationCreatedAt: createdAt, providerExecutionId: nextProvider },
        { manager: isRemote ? reader : owner },
      );
      await resumed.beginProviderExecution();
      resumed.continueAnswer();
      resumed.live.write('on_run_step_completed', result);
      resumed.live.write('on_run_step', { ...step, id: 'step_3', index: 2 });
      resumed.live.write('on_message_delta', { ...delta('Between. '), id: 'step_3' });
      expect(await resumed.pauseForReview(second, async () => {})).toBe(true);
      await resumed.settle();
      return snapshot;
    });
    const replaced = await follow(reader, execution);
    await wait(50);
    expect(replaced.pauses()).toEqual([second.actionId]);
    expect(replaced.text()).toContain('Between. ');
  });

  /** A run about to wait at a question, with the server a page would read it from. */
  const asking = async () => {
    const { owner, reader } = setup();
    const params = identity();
    const execution = await start(owner, params);
    const action = buildPendingAction(
      { type: 'ask_user_question', question: { question: 'Continue?' } },
      {
        streamId: execution.runId,
        responseMessageId: execution.runId,
        conversationId: params.conversationId,
        runId: execution.runId,
        ttlMs: 60_000,
      },
    );
    const pause = async () => {
      expect(await execution.pauseForReview(action, async () => {})).toBe(true);
      await execution.settle();
    };
    return { owner, reader, execution, action, pause };
  };

  it('reads a waiting pause again after failed reads, for a page that joins', async () => {
    const { reader, execution, action, pause } = await asking();
    await pause();
    jest
      .spyOn(reader.approvals, 'waitForPausePersistence')
      .mockRejectedValueOnce(new Error('read failed'));
    if (isRedis) {
      /** The read after the drain fails too. */
      const drain = RedisEventTransport.prototype.drainSubscription;
      jest
        .spyOn(RedisEventTransport.prototype, 'drainSubscription')
        .mockImplementationOnce(async function (this: RedisEventTransport, streamId) {
          await drain.call(this, streamId);
          jest
            .spyOn(reader.getJobStore(), 'getJob')
            .mockRejectedValueOnce(new Error('read failed'));
        });
    }
    const page = await follow(reader, execution);
    await until(() => page.pauses().length > 0);
    expect(page.pauses()).toEqual([action.actionId]);
    expect(page.error).toBeUndefined();
  });

  it('makes a page connect again while a pause cannot be read, and not without end', async () => {
    const { reader, execution, action, pause } = await asking();
    await pause();
    const reads = jest
      .spyOn(reader.approvals, 'waitForPausePersistence')
      .mockRejectedValue(new Error('read failed'));
    const page = await follow(reader, execution);
    await until(() => page.error != null);
    expect(page.error).toBe(TERMINAL_PUBLICATION_RECONNECT_ERROR);
    const later = Date.now() + PAUSE_PERSISTENCE_TIMEOUT_MS;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(later);
    const kept = await follow(reader, execution);
    await wait(900);
    expect(kept.error).toBeUndefined();
    clock.mockRestore();
    reads.mockRestore();
    const again = await follow(reader, execution);
    await until(() => again.pauses().length > 0);
    expect(again.pauses()).toEqual([action.actionId]);
  });

  it('tells a page whose lease claim failed of a pause that follows', async () => {
    const { reader, execution, action, pause } = await asking();
    jest
      .spyOn(reader.getJobStore(), 'claimFirstSubscriber')
      .mockRejectedValueOnce(new Error('claim failed'));
    const page = await follow(reader, execution);
    await wait(50);
    await pause();
    await until(() => page.pauses().length > 0);
    expect(page.pauses()).toEqual([action.actionId]);
  });

  it.each(['hasActiveSubscriber', 'peek'])(
    'tells an open page of a pause when %s fails once',
    async (read) => {
      const { owner, reader, execution, action, pause } = await asking();
      const page = await follow(reader, execution);
      await wait(50);
      const spy =
        read === 'peek'
          ? jest.spyOn(owner.approvals, 'peek')
          : jest.spyOn(owner, 'hasActiveSubscriber');
      spy.mockRejectedValueOnce(new Error('read failed'));
      await pause();
      await until(() => page.pauses().length > 0);
      expect(page.pauses()).toEqual([action.actionId]);
    },
  );

  /** A page that joined while the run went on has no read of its own left to make. */
  it.each(['pause cannot be read', 'pause cannot be published', 'follow signal is late'])(
    'makes an open page connect again when the %s',
    async (failure) => {
      const { owner, reader, execution, action, pause } = await asking();
      if (failure === 'follow signal is late') {
        /** Its lease claim is lost as well, so nothing tells the run of this page. */
        jest.spyOn(reader, 'follow').mockImplementationOnce(() => {});
        jest
          .spyOn(reader.getJobStore(), 'claimFirstSubscriber')
          .mockRejectedValueOnce(new Error('claim failed'));
      }
      const page = await follow(reader, execution);
      await wait(50);
      const faults: jest.SpyInstance[] = [];
      if (failure === 'pause cannot be read') {
        const transport: IEventTransport = isRedis
          ? RedisEventTransport.prototype
          : InMemoryEventTransport.prototype;
        faults.push(
          jest.spyOn(owner.approvals, 'peek').mockRejectedValue(new Error('read failed')),
          /** Nor does the first signal go out. */
          jest.spyOn(transport, 'emitError').mockImplementationOnce(() => {
            throw new Error('publish failed');
          }),
        );
      }
      if (failure === 'pause cannot be published') {
        const emit = owner.emitChunk.bind(owner);
        faults.push(
          jest.spyOn(owner, 'emitChunk').mockImplementation(async (id, event, options) => {
            if ('event' in event && event.event === 'on_pending_action')
              throw new Error('publish failed');
            await emit(id, event, options);
          }),
        );
      }
      await pause();
      await until(() => page.error != null);
      expect(page.error).toBe(TERMINAL_PUBLICATION_RECONNECT_ERROR);
      expect(page.pauses()).toEqual([]);
      /** Only the page's connection ends: the run waits as before. */
      expect((await owner.getJob(execution.runId))?.abortController.signal.aborted).toBe(false);
      faults.forEach((fault) => fault.mockRestore());
      const again = await follow(reader, execution);
      await until(() => again.pauses().length > 0);
      expect(again.pauses()).toEqual([action.actionId]);
    },
  );

  it('clears a followed pause when the request is answered, refused, stopped, or expired', async () => {
    const { owner, reader } = setup();
    const startPaused = async (retainTerminalPersistence?: true) => {
      const params = {
        ...identity(),
        ...(retainTerminalPersistence && { retainTerminalPersistence }),
      };
      const execution = await start(owner, params);
      execution.live.write('on_message_delta', delta('Before. '));
      execution.live.write('on_run_step', call);
      const action = buildPendingAction(
        { type: 'ask_user_question', question: { question: 'Proceed?' } },
        {
          streamId: execution.runId,
          responseMessageId: execution.runId,
          conversationId: params.conversationId,
          runId: execution.runId,
          ttlMs: 60_000,
        },
      );
      expect(await execution.pauseForReview(action, async () => {})).toBe(true);
      await execution.settle();
      const page = await follow(reader, execution);
      await until(() => page.pauses().length > 0);
      expect(page.pauses()).toEqual([action.actionId]);
      return { params, execution, action, page };
    };

    /** Answered / refused: resumed run resolves the pause, emits a step, and ends cleanly. */
    for (const outcome of ['answered', 'refused'] as const) {
      const { params, execution, action, page } = await startPaused();
      const nextProvider = randomUUID();
      expect(
        await owner.approvals.resolve(
          execution.runId,
          action.actionId,
          { providerExecutionId: nextProvider, providerDrained: true },
          execution.createdAt,
        ),
      ).toBe(true);
      const resumed = await enrollResumedAgentExecution(
        { ...params, generationCreatedAt: execution.createdAt, providerExecutionId: nextProvider },
        { manager: isRemote ? reader : owner },
      );
      await resumed.beginProviderExecution();
      resumed.continueAnswer();
      resumed.live.write('on_run_step_completed', {
        result: {
          ...result.result,
          tool_call: { ...result.result.tool_call, output: outcome },
        },
      });
      await until(() => JSON.stringify(page.frames).includes(outcome));
      expect(page.pauses()).toEqual([action.actionId]);
      await resumed.settle();
      await until(() => page.end != null);
      expect(page.end).toMatchObject({ final: true, reconcile: true });
    }

    /** Stopped: abort + endWatch closes the follower stream with a reconcile frame. */
    {
      const { params, execution, page } = await startPaused(true);
      await owner.abortJob(execution.runId, {
        expectedCreatedAt: execution.createdAt,
        awaitProviderDrain: true,
        retainTerminalPersistence: true,
      });
      await owner.endWatch(execution.runId, execution.createdAt, params.conversationId);
      await until(() => page.end != null);
      expect(page.end).toMatchObject({ final: true, reconcile: true });
    }

    /** Expired: approval expiry closes the follower stream with the expiry error. */
    {
      const { execution, action, page } = await startPaused();
      await owner.expireApproval(execution.runId, action.actionId, execution.createdAt);
      await until(() => page.error != null);
      expect(page.error).toContain('expired');
    }
  });

  it('ends as before when nobody follows', async () => {
    const { owner } = setup();
    const end = jest.spyOn(owner, 'endWatch');
    const execution = await start(owner);
    execution.live.write('on_message_delta', delta('Hello'));
    await execution.settle();
    expect(end).not.toHaveBeenCalled();
    expect((await owner.getJob(execution.runId))?.status).toBe('complete');
  });
});

describe('a run whose answer cannot be written into its stream', () => {
  it.each([
    ['refused', async () => false],
    ['failing', async () => Promise.reject(new Error('append failed'))],
    ['never answered', () => new Promise<boolean>(() => undefined)],
  ])('goes on and ends as a success when the write is %s', async (_name, append) => {
    const owner = server(true);
    const execution = await start(owner);
    jest.spyOn(owner.getJobStore(), 'appendChunk').mockImplementation(append);
    await follow(server(true), execution);
    for (let i = 0; i < PIECES; i++) {
      execution.live.write('on_message_delta', delta(word(i)));
      if (i % 20 === 0) await wait(2);
    }
    expect(execution.signal.aborted).toBe(false);
    const begun = Date.now();
    await execution.settle();
    expect(Date.now() - begun).toBeLessThan(500);
    expect((await owner.getJob(execution.runId))?.status).toBe('complete');
  });
});
