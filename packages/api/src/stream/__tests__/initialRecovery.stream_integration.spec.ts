import { randomUUID } from 'crypto';
import type { ServerSentEvent, StreamSubscription } from '~/types';
import type { AssistantReplayFrame } from '~/protection/assistant';
import type { RedisTestClient } from './helpers/redis';
import {
  buildMCPAuthStepId,
  buildMCPAuthToolCall,
  buildMCPAuthRunStepEvent,
  buildMCPAuthRunStepDeltaEvent,
} from '~/mcp/oauth/events';
import {
  GenerationJobManagerClass,
  TERMINAL_PUBLICATION_RECONNECT_ERROR,
} from '../GenerationJobManager';
import { clearRedisTestPrefix, createRedisTestClient } from './helpers/redis';
import { RedisEventTransport } from '../implementations/RedisEventTransport';
import { RedisJobStore } from '../implementations/RedisJobStore';
import { attachReplayStream } from '../replay';

jest.spyOn(console, 'log').mockImplementation();

const prefix = `initial-recovery:${randomUUID()}:`;
const managers: GenerationJobManagerClass[] = [];
const subscribers: RedisTestClient[] = [];
const subscriptions: StreamSubscription[] = [];
let redis: RedisTestClient;

function replica() {
  const subscriber = createRedisTestClient(prefix);
  subscribers.push(subscriber);
  const jobStore = new RedisJobStore(redis);
  const eventTransport = new RedisEventTransport(redis, subscriber);
  const manager = new GenerationJobManagerClass();
  manager.configure({ jobStore, eventTransport, isRedis: true });
  manager.initialize();
  managers.push(manager);
  return { manager, jobStore, eventTransport, subscriber };
}

async function prompt(manager: GenerationJobManagerClass, streamId: string) {
  const stepId = buildMCPAuthStepId('server');
  const toolCall = buildMCPAuthToolCall({ id: 'user:server:flow', serverName: 'server' });
  const events = [
    buildMCPAuthRunStepEvent({ stepId, toolCall }),
    buildMCPAuthRunStepDeltaEvent({
      stepId,
      toolCall,
      authURL: 'https://auth.example/authorize',
    }),
  ];
  for (const event of events) await manager.emitChunk(streamId, event);
  return events;
}

beforeAll(async () => {
  redis = createRedisTestClient(prefix);
  await redis.ping();
});

afterEach(async () => {
  for (const subscription of subscriptions.splice(0)) subscription.unsubscribe();
  await Promise.all(managers.splice(0).map((manager) => manager.destroy()));
  for (const subscriber of subscribers.splice(0)) subscriber.disconnect();
  await clearRedisTestPrefix(redis, prefix);
});

afterAll(async () => {
  await redis.quit();
});

describe('initial cross-replica durable recovery', () => {
  test.each([
    { timing: 'before attach', fenced: true },
    { timing: 'before attach', fenced: false },
    { timing: 'during attach', fenced: true },
    { timing: 'during attach', fenced: false },
  ])(
    'reconnects for a prompt emitted $timing (fenced: $fenced), then resumes it',
    async ({ timing, fenced }) => {
      const owner = replica();
      const viewer = replica();
      const streamId = randomUUID();
      const job = await owner.manager.createJob(streamId, 'user', streamId);
      if (timing === 'before attach') {
        await prompt(owner.manager, streamId);
      } else {
        const subscribe = viewer.eventTransport.subscribe.bind(viewer.eventTransport);
        jest.spyOn(viewer.eventTransport, 'subscribe').mockImplementation((...args) => {
          const subscription = subscribe(...args);
          return {
            ...subscription,
            ready: subscription.ready!.then(async () => {
              await prompt(owner.manager, streamId);
            }),
          };
        });
      }
      const received: ServerSentEvent[] = [];
      const onError = jest.fn();
      const subscription = await viewer.manager.subscribe(
        streamId,
        (event) => received.push(event),
        undefined,
        onError,
        fenced ? { expectedCreatedAt: job.createdAt } : undefined,
      );
      expect(subscription).not.toBeNull();
      subscriptions.push(subscription!);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(TERMINAL_PUBLICATION_RECONNECT_ERROR);
      expect(received).toEqual([]);
      expect(viewer.eventTransport.getSubscriberCount(streamId)).toBe(0);
      expect((await viewer.jobStore.getJob(streamId))?.error).toBeUndefined();

      jest.restoreAllMocks();
      const resumed = await viewer.manager.subscribeWithResume(
        streamId,
        (event) => received.push(event),
        undefined,
        onError,
        { expectedCreatedAt: job.createdAt },
      );
      expect(resumed.resumeState?.pendingOAuthPrompts).toEqual([
        expect.objectContaining({
          stepId: buildMCPAuthStepId('server'),
          toolCallId: 'user:server:flow',
          authURL: 'https://auth.example/authorize',
        }),
      ]);
      expect(resumed.subscription).not.toBeNull();
      subscriptions.push(resumed.subscription!);
      resumed.subscription!.activate();
      expect(onError).toHaveBeenCalledTimes(1);
    },
  );

  test('preserves a prompt published after validation but before sequence synchronization', async () => {
    const owner = replica();
    const viewer = replica();
    const streamId = randomUUID();
    const job = await owner.manager.createJob(streamId, 'user', streamId);
    const listeners = viewer.subscriber.listeners('message');
    const held: Array<[string, string]> = [];
    viewer.subscriber.removeAllListeners('message');
    viewer.subscriber.on('message', (channel: string, message: string) => {
      if (JSON.parse(message).type === 'chunk') {
        held.push([channel, message]);
      } else {
        for (const listener of listeners) listener(channel, message);
      }
    });
    const getJob = viewer.jobStore.getJob.bind(viewer.jobStore);
    let emitted = false;
    jest.spyOn(viewer.jobStore, 'getJob').mockImplementation(async (...args) => {
      const snapshot = await getJob(...args);
      if (!emitted && viewer.eventTransport.getSubscriberCount(streamId) > 0) {
        emitted = true;
        await prompt(owner.manager, streamId);
      }
      return snapshot;
    });
    const received: ServerSentEvent[] = [];
    const onError = jest.fn();
    const subscription = await viewer.manager.subscribe(
      streamId,
      (event) => received.push(event),
      undefined,
      onError,
      { expectedCreatedAt: job.createdAt },
    );
    subscriptions.push(subscription!);
    const deadline = Date.now() + 5_000;
    while (held.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(held).toHaveLength(2);
    for (const [channel, message] of held) {
      for (const listener of listeners) listener(channel, message);
    }
    expect(received.map((event) => ('event' in event ? event.event : undefined))).toEqual([
      'on_run_step',
      'on_run_step_delta',
    ]);
    expect(onError).not.toHaveBeenCalled();
  });

  test('keeps owner-local OAuth replay on the initial connection', async () => {
    const owner = replica();
    const streamId = randomUUID();
    const job = await owner.manager.createJob(streamId, 'user', streamId);
    const events = await prompt(owner.manager, streamId);
    const received: ServerSentEvent[] = [];
    const onError = jest.fn();
    const subscription = await owner.manager.subscribe(
      streamId,
      (event) => received.push(event),
      undefined,
      onError,
      { expectedCreatedAt: job.createdAt },
    );
    subscriptions.push(subscription!);
    expect(received).toEqual(events);
    expect(onError).not.toHaveBeenCalled();
  });

  test('keeps an empty remote attachment live without forcing a reconnect', async () => {
    const owner = replica();
    const viewer = replica();
    const streamId = randomUUID();
    const job = await owner.manager.createJob(streamId, 'user', streamId);
    const received: ServerSentEvent[] = [];
    const onError = jest.fn();
    const subscription = await viewer.manager.subscribe(
      streamId,
      (event) => received.push(event),
      undefined,
      onError,
      { expectedCreatedAt: job.createdAt },
    );
    subscriptions.push(subscription!);
    const events = await prompt(owner.manager, streamId);
    const deadline = Date.now() + 5_000;
    while (received.length < events.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(received).toEqual(events);
    expect(onError).not.toHaveBeenCalled();
  });

  describe('inline initial cross-replica replay', () => {
    test('serves created, sync, and live deltas on the initial connection without reconnecting', async () => {
      const owner = replica();
      const viewer = replica();
      const streamId = randomUUID();
      const job = await owner.manager.createJob(streamId, 'user', streamId);

      await owner.manager.emitChunk(streamId, {
        created: true,
        message: {
          messageId: 'user-msg-1',
          conversationId: streamId,
          text: 'Hi',
          sender: 'User',
          isCreatedByUser: true,
        },
        streamId,
      });
      await owner.manager.emitChunk(streamId, {
        event: 'on_run_step',
        data: {
          id: 'step-1',
          runId: 'run-1',
          index: 0,
          stepDetails: { type: 'message_creation' },
        },
      });
      await owner.manager.emitChunk(streamId, {
        event: 'on_message_delta',
        data: { id: 'step-1', delta: { content: { type: 'text', text: 'Hello ' } } },
      });

      const written: AssistantReplayFrame[] = [];
      const onDone = jest.fn();
      const onError = jest.fn();
      const abort = new AbortController();
      const subscription = await attachReplayStream({
        jobs: viewer.manager,
        job,
        streamId,
        isResume: false,
        res: { writableEnded: false },
        signal: abort.signal,
        expectedCreatedAt: job.createdAt,
        writeEvent: (frame) => {
          written.push(frame);
          return true;
        },
        onDone,
        onError,
      });

      expect(subscription).not.toBeNull();
      subscriptions.push(subscription!);
      expect(onError).not.toHaveBeenCalled();

      expect(written).toHaveLength(2);
      expect(written[0]).toMatchObject({
        created: true,
        streamId,
        message: expect.objectContaining({ messageId: 'user-msg-1', isCreatedByUser: true }),
      });
      expect(written[1]).toMatchObject({
        sync: true,
        resumeState: expect.objectContaining({
          aggregatedContent: [expect.objectContaining({ type: 'text', text: 'Hello ' })],
        }),
      });

      await owner.manager.emitChunk(streamId, {
        event: 'on_message_delta',
        data: { id: 'step-1', delta: { content: { type: 'text', text: 'world!' } } },
      });
      await owner.manager.emitDone(streamId, { final: true });

      const deadline = Date.now() + 5_000;
      while (onDone.mock.calls.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      const liveDeltas = written.filter(
        (frame): frame is Extract<ServerSentEvent, { event: string }> =>
          'event' in frame && frame.event === 'on_message_delta',
      );
      expect(liveDeltas).toEqual([
        expect.objectContaining({
          event: 'on_message_delta',
          data: { id: 'step-1', delta: { content: { type: 'text', text: 'world!' } } },
        }),
      ]);
      expect(written.filter((frame) => 'created' in frame)).toHaveLength(1);
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });

    test('serves the original connection on the owning replica after a resume used its buffer up', async () => {
      const { manager } = replica();
      const streamId = randomUUID();
      const job = await manager.createJob(streamId, 'user', streamId);
      const attach = async (isResume: boolean) => {
        const frames: AssistantReplayFrame[] = [];
        const subscription = await attachReplayStream({
          jobs: manager,
          job,
          streamId,
          isResume,
          res: { writableEnded: false },
          signal: new AbortController().signal,
          expectedCreatedAt: job.createdAt,
          writeEvent: (frame) => frames.push(frame) > 0,
          onDone: jest.fn(),
          onError: jest.fn(),
        });
        subscriptions.push(subscription!);
        return frames;
      };
      const say = (text: string) =>
        manager.emitChunk(streamId, {
          event: 'on_message_delta',
          data: { id: 'step-1', delta: { content: { type: 'text', text } } },
        });
      await manager.emitChunk(streamId, {
        created: true,
        message: { messageId: 'user-msg-1', sender: 'User', isCreatedByUser: true },
        streamId,
      });
      await manager.emitChunk(streamId, {
        event: 'on_run_step',
        data: {
          id: 'step-1',
          runId: 'run-1',
          index: 0,
          stepDetails: { type: 'message_creation' },
        },
      });
      await say('Hello ');

      await attach(true);
      const original = await attach(false);
      await say('world!');
      const deadline = Date.now() + 5_000;
      while (original.length < 3 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(original).toMatchObject([
        { created: true, message: { messageId: 'user-msg-1' } },
        {
          sync: true,
          resumeState: { runSteps: [{ id: 'step-1' }], aggregatedContent: [{ text: 'Hello ' }] },
        },
        { event: 'on_message_delta', data: { delta: { content: { text: 'world!' } } } },
      ]);
    });

    test.each(['before attach', 'during attach'] as const)(
      'serves an OAuth prompt emitted %s inline and still delivers live created afterwards',
      async (timing) => {
        const owner = replica();
        const viewer = replica();
        const streamId = randomUUID();
        const job = await owner.manager.createJob(streamId, 'user', streamId);

        if (timing === 'before attach') {
          await prompt(owner.manager, streamId);
        } else {
          let triggered = false;
          const subscribe = viewer.eventTransport.subscribe.bind(viewer.eventTransport);
          jest.spyOn(viewer.eventTransport, 'subscribe').mockImplementation((...args) => {
            const sub = subscribe(...args);
            if (triggered) {
              return sub;
            }
            triggered = true;
            return {
              ...sub,
              ready: sub.ready!.then(async () => {
                await prompt(owner.manager, streamId);
              }),
            };
          });
        }

        const written: AssistantReplayFrame[] = [];
        const onError = jest.fn();
        const abort = new AbortController();
        const subscription = await attachReplayStream({
          jobs: viewer.manager,
          job,
          streamId,
          isResume: false,
          res: { writableEnded: false },
          signal: abort.signal,
          expectedCreatedAt: job.createdAt,
          writeEvent: (frame) => {
            written.push(frame);
            return true;
          },
          onDone: jest.fn(),
          onError,
        });

        expect(subscription).not.toBeNull();
        subscriptions.push(subscription!);
        expect(onError).not.toHaveBeenCalled();
        expect(written.some((frame) => 'created' in frame)).toBe(false);
        expect(written[0]).toMatchObject({
          sync: true,
          resumeState: expect.objectContaining({
            pendingOAuthPrompts: [
              expect.objectContaining({
                stepId: buildMCPAuthStepId('server'),
                toolCallId: 'user:server:flow',
                authURL: 'https://auth.example/authorize',
              }),
            ],
          }),
        });

        await owner.manager.emitChunk(streamId, {
          created: true,
          message: {
            messageId: 'user-after-oauth',
            conversationId: streamId,
            text: 'Proceed',
            sender: 'User',
            isCreatedByUser: true,
          },
          streamId,
        });

        const deadline = Date.now() + 5_000;
        while (!written.some((frame) => 'created' in frame) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(written.filter((frame) => 'created' in frame)).toEqual([
          expect.objectContaining({
            created: true,
            message: expect.objectContaining({ messageId: 'user-after-oauth' }),
          }),
        ]);
        expect(onError).not.toHaveBeenCalled();
      },
    );
  });
});
