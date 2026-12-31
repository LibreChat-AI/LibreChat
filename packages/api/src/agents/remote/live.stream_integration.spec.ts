import { randomUUID } from 'node:crypto';
import type { RedisTestClient } from '~/stream/__tests__/helpers/redis';
import type { SubscribeWithResumeResult } from '~/types/stream';
import type { ServerSentEvent } from '~/types';
import { clearRedisTestPrefix, createRedisTestClient } from '~/stream/__tests__/helpers/redis';
import { RedisEventTransport } from '~/stream/implementations/RedisEventTransport';
import { enrollAgentExecution, enrollResumedAgentExecution } from './lifecycle';
import { RedisJobStore } from '~/stream/implementations/RedisJobStore';
import { createStreamServices } from '~/stream/createStreamServices';
import { attachReplayStream } from '~/stream/replay';
import { GenerationJobManagerClass } from '~/stream';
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
    question: undefined as string | undefined,
    text(): string {
      let text = '';
      for (const frame of frames) {
        if ('sync' in frame) {
          const { resumeState } = frame as unknown as SubscribeWithResumeResult;
          page.question = resumeState?.userMessage?.messageId;
          for (const part of resumeState?.aggregatedContent ?? [])
            if (part.type === 'text' && typeof part.text === 'string') text += part.text;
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
    onError: () => undefined,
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
