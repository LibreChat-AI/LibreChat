import { Keyv } from 'keyv';
import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { Constants } from 'librechat-data-provider';
import { MongoMemoryServer } from 'mongodb-memory-server';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const KeyvRedis = require('@keyv/redis').default as typeof import('@keyv/redis').default;
import {
  createMethods,
  createModels,
  createFixedScheduleHold,
  withGenerationWrites,
} from '@librechat/data-schemas';
import type { ConversationMethods } from '@librechat/data-schemas';
import type { TitleMarker, TitleTasks } from './task';
import type { ServerRequest } from '~/types';
import type { TitleOwner } from './stream';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { AGENT_QUEUED_TURN_SOURCE, captureChatTurnOrigin } from '~/agents/chat/origin';
import { CLAIM_TITLE_MARKER_LUA, createKeyvTitleMarkers } from './markers';
import { TitleStream, titleKey, titleStreamId } from './stream';
import { createConversationClaims } from '~/schedules/claim';
import { createTitleTasks, TITLE_LEASE_MS } from './task';
import { createTitleStreamHandler } from './route';
import { createTitleService } from './service';
import { admitTurnTitle, runResumedTurnTitle } from './turn';

type Methods = Pick<
  ConversationMethods,
  'saveConvo' | 'getConvo' | 'getConvoTitleState' | 'deleteConvos'
>;

let mongoServer: MongoMemoryServer;
let methods: Methods;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  /** A conversation claim waits only briefly for this index, and every model builds at once. */
  await mongoose.models.ResourceLock.init();
  methods = createMethods(mongoose, {
    claimFixedScheduleWrite: createFixedScheduleHold(mongoose).claim,
  });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer.stop();
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** A generation the test releases by hand, which also ends when its signal aborts. */
const heldTitle = () => {
  const held = deferred<string | undefined>();
  let signal: AbortSignal | undefined;
  const generate = jest.fn((received: AbortSignal) => {
    signal = received;
    received.addEventListener('abort', () => held.resolve(undefined), { once: true });
    return held.promise;
  });
  return { generate, release: held.resolve, signal: () => signal };
};

function setup() {
  const store = new Map<string, TitleMarker>();
  const expiry = new Map<string, number>();
  /** Expires like the shared cache: a marker older than its TTL reads as absent. */
  const markers = {
    get: jest.fn(async (key: string) =>
      (expiry.get(key) ?? Infinity) > Date.now() ? store.get(key) : undefined,
    ),
    set: jest.fn(async (key: string, marker: TitleMarker, ttl: number) => {
      expiry.set(key, Date.now() + ttl);
      return store.set(key, marker);
    }),
    delete: jest.fn(async (key: string) => store.delete(key)),
  };
  const legacy = new Map<string, string>();
  const cache = { set: jest.fn(async (key: string, title: string) => legacy.set(key, title)) };
  const transport = new InMemoryEventTransport();
  const stream = new TitleStream(transport);
  const logger = { debug: jest.fn(), error: jest.fn() };
  const tasks: TitleTasks = createTitleTasks({
    saveConvo: methods.saveConvo,
    getConvoTitleState: methods.getConvoTitleState,
    markers,
    cache,
    stream,
    logger,
  });
  const handler = createTitleStreamHandler({
    getConvoTitleState: methods.getConvoTitleState,
    markers,
    stream,
    logger,
  });
  const app = express();
  app.get('/:userId/:conversationId/title/stream', (req, res) => {
    void handler(Object.assign(req, { user: { id: req.params.userId } }) as ServerRequest, res);
  });
  return { store, markers, legacy, transport, stream, logger, tasks, app };
}

/** Another replica: it shares the markers, but no notice of a cancellation reaches it. */
const replica = (markers: ReturnType<typeof setup>['markers']) =>
  createTitleTasks({
    saveConvo: methods.saveConvo,
    getConvoTitleState: methods.getConvoTitleState,
    markers,
    cache: { set: jest.fn() },
    stream: new TitleStream(new InMemoryEventTransport()),
    logger: { debug: jest.fn(), error: jest.fn() },
  });

const owner = (): TitleOwner => ({ userId: `user-${randomUUID()}`, conversationId: randomUUID() });

const ctxFor = ({ userId }: TitleOwner) => ({ userId });

/** Creates the conversation row a first turn's user message write would create. */
const createRow = (target: TitleOwner, title: string | null = 'New Chat') =>
  methods.saveConvo(
    ctxFor(target),
    { conversationId: target.conversationId, endpoint: 'agents', title: title ?? undefined },
    { context: 'titles.spec row' },
  );

/** Every settlement the stream publishes for a conversation. */
const listen = (stream: TitleStream, target: TitleOwner) => {
  const settled: unknown[] = [];
  const subscription = stream.subscribe(target, {
    onSettled: (settlement) => settled.push(settlement),
    onError: jest.fn(),
  });
  return { settled, subscription };
};

const readStream = (app: express.Express, target: TitleOwner, userId = target.userId) =>
  request(app)
    .get(`/${userId}/${target.conversationId}/title/stream`)
    .buffer(true)
    .parse((res, done) => {
      let body = '';
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      res.on('end', () => done(null, body));
    })
    .then((response) =>
      (response.body as string)
        .split('\n\n')
        .filter((frame) => frame.startsWith('data: '))
        .map((frame) => JSON.parse(frame.slice('data: '.length))),
    );

const waitFor = async (check: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !check(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(check()).toBe(true);
};

/** Fakes only what the lease runs on, so the database keeps its real timers. */
const useLeaseClock = () =>
  jest.useFakeTimers({
    now: Date.now(),
    doNotFake: [
      'hrtime',
      'nextTick',
      'setTimeout',
      'performance',
      'clearTimeout',
      'setImmediate',
      'clearImmediate',
      'queueMicrotask',
    ],
  });

describe('title task', () => {
  it('saves the title, then settles it, after the chat that admitted it has moved on', async () => {
    const { tasks, stream, store, legacy } = setup();
    const target = owner();
    await createRow(target);
    const { settled } = listen(stream, target);
    const title = heldTitle();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    expect(store.get(titleKey(target))?.attempt).toBe(attempt.id);
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });

    await waitFor(() => title.generate.mock.calls.length === 1);
    expect(settled).toEqual([]);
    title.release('Late Title');
    await run;

    const row = await methods.getConvo(target.userId, target.conversationId);
    expect(row?.title).toBe('Late Title');
    expect(settled).toEqual([
      {
        attempt: attempt.id,
        title: { conversationId: target.conversationId, title: 'Late Title' },
      },
    ]);
    expect(store.has(titleKey(target))).toBe(false);
    expect(legacy.get(`${target.userId}-${target.conversationId}`)).toBe('Late Title');
  });

  it('saves an automatic title generated after the finished turn releases its claim', async () => {
    const { tasks } = setup();
    const target = owner();
    await createRow(target);
    const held = heldTitle();
    const acquire = createConversationClaims({
      ...createMethods(mongoose),
      claimFixedScheduleWrite: createFixedScheduleHold(mongoose).claim,
    });
    await withGenerationWrites(async () => {
      const claim = await acquire({
        user: target.userId,
        conversationId: target.conversationId,
        fixed: false,
      });
      const title = await admitTurnTitle(
        {
          tasks,
          generate: (_req, input) => {
            if (!input.signal) throw new Error('Expected the title task signal');
            return held.generate(input.signal);
          },
        },
        { user: { id: target.userId }, body: { text: 'First message' } },
        {
          conversationId: target.conversationId,
          parentMessageId: String(Constants.NO_PARENT),
          isNewConvo: true,
        },
      );
      if (!title) throw new Error('Expected a title task');
      const done = deferred<void>();
      try {
        title.finish({
          timing: 'final',
          stopped: false,
          client: { titleConvo: jest.fn() },
          ready: Promise.resolve(),
        });
        title.afterTitle(() => done.resolve());
        await waitFor(() => held.generate.mock.calls.length === 1);
        await title.release();
      } finally {
        await claim.release();
        held.release('Late Title');
        await done.promise;
      }
      expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
        'Late Title',
      );
    });
  });

  it('cancels a generation that outlives its own deadline', async () => {
    const { tasks, stream } = setup();
    const target = owner();
    await createRow(target);
    const { settled } = listen(stream, target);
    const title = heldTitle();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await attempt.run({ generate: title.generate, timeoutMs: 50 });

    expect(title.signal()?.aborted).toBe(true);
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe('New Chat');
    expect(settled).toEqual([{ attempt: attempt.id }]);
  });

  it('waits for the conversation row before saving', async () => {
    const { tasks } = setup();
    const target = owner();
    const ready = deferred<void>();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({
      generate: async () => 'Early Title',
      ready: ready.promise,
      timeoutMs: 60_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await createRow(target);
    ready.resolve();
    await run;

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Early Title',
    );
  });

  it('keeps a manual rename made while the title was generating', async () => {
    const { tasks, stream } = setup();
    const target = owner();
    await createRow(target);
    const { settled } = listen(stream, target);
    const title = heldTitle();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
    await methods.saveConvo(
      ctxFor(target),
      { conversationId: target.conversationId, title: 'My Rename' },
      { context: 'titles.spec rename', titleSource: 'manual' },
    );
    title.release('Generated Title');
    await run;

    const row = await methods.getConvo(target.userId, target.conversationId);
    expect(row?.title).toBe('My Rename');
    expect(settled).toEqual([
      {
        attempt: attempt.id,
        title: expect.objectContaining({ title: 'My Rename', titleSetByUser: true }),
      },
    ]);
  });

  it('never recreates a conversation deleted while its title was generating', async () => {
    const { tasks, stream, markers } = setup();
    const target = owner();
    await createRow(target);
    const { settled } = listen(stream, target);
    const title = heldTitle();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
    await waitFor(() => title.generate.mock.calls.length === 1);
    await methods.deleteConvos(target.userId, { conversationId: target.conversationId });
    await tasks.cancel(target);
    await run;

    expect(title.signal()?.aborted).toBe(true);
    expect(await methods.getConvo(target.userId, target.conversationId)).toBeNull();
    expect(markers.set).toHaveBeenCalledTimes(1);
    expect(settled).toEqual([{}]);
  });

  it('fences out an attempt on another replica once a newer one owns the conversation', async () => {
    const local = setup();
    /** A second process: same shared markers and database, its own in-flight attempts. */
    const remote = createTitleTasks({
      saveConvo: methods.saveConvo,
      getConvoTitleState: methods.getConvoTitleState,
      markers: local.markers,
      cache: { set: jest.fn() },
      stream: local.stream,
      logger: { debug: jest.fn(), error: jest.fn() },
    });
    const target = owner();
    await createRow(target);
    const stale = heldTitle();

    const older = await remote.admit({ ...target, ctx: ctxFor(target) });
    const olderRun = older.run({ generate: stale.generate, timeoutMs: 60_000 });
    await waitFor(() => stale.generate.mock.calls.length === 1);
    const newer = await local.tasks.admit({ ...target, ctx: ctxFor(target) });
    stale.release('Stale Title');
    await olderRun;
    await newer.run({ generate: async () => 'Newer Title', timeoutMs: 60_000 });

    expect(stale.signal()?.aborted).toBe(false);
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Newer Title',
    );
  });

  it('keeps a title that finished before the turn was stopped', async () => {
    const { tasks } = setup();
    const target = owner();
    const ready = deferred<void>();
    const generated = deferred<void>();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({
      generate: async () => {
        generated.resolve();
        return 'Finished Title';
      },
      ready: ready.promise,
      timeoutMs: 60_000,
    });
    await generated.promise;
    attempt.stop();
    await createRow(target);
    ready.resolve();
    await run;

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Finished Title',
    );
  });

  it('cancels the generation of a stopped turn and of a failed one', async () => {
    const { tasks } = setup();
    for (const end of ['stop', 'discard'] as const) {
      const target = owner();
      await createRow(target);
      const title = heldTitle();
      const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
      const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
      await waitFor(() => title.generate.mock.calls.length === 1);
      attempt[end]();
      await run;

      expect(title.signal()?.aborted).toBe(true);
      expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
        'New Chat',
      );
    }
  });

  it('fences an older attempt out once a newer one owns the conversation', async () => {
    const { tasks, stream } = setup();
    const target = owner();
    await createRow(target);
    const { settled } = listen(stream, target);
    const older = heldTitle();

    const first = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const firstRun = first.run({ generate: older.generate, timeoutMs: 60_000 });
    await waitFor(() => older.generate.mock.calls.length === 1);
    const second = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await firstRun;
    await second.run({ generate: async () => 'Newer Title', timeoutMs: 60_000 });

    expect(older.signal()?.aborted).toBe(true);
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Newer Title',
    );
    expect(settled).toEqual([
      { attempt: second.id, title: expect.objectContaining({ title: 'Newer Title' }) },
    ]);
  });

  it('renews its lease, so a title that outlives the lease stays pending and saves', async () => {
    const { tasks, markers } = setup();
    const target = owner();
    await createRow(target);
    const slow = heldTitle();

    useLeaseClock();
    try {
      const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
      const run = attempt.run({ generate: slow.generate, timeoutMs: 60_000 });
      for (let elapsed = 0; elapsed < 2 * TITLE_LEASE_MS; elapsed += TITLE_LEASE_MS / 3) {
        await jest.advanceTimersByTimeAsync(TITLE_LEASE_MS / 3);
        expect(await markers.get(titleKey(target))).toEqual({
          attempt: attempt.id,
          expiresAt: Date.now() + TITLE_LEASE_MS,
        });
      }
      slow.release('Patient Title');
      await run;
    } finally {
      jest.useRealTimers();
    }

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Patient Title',
    );
  });

  it('saves the title when the shared marker was lost', async () => {
    const { tasks, store, stream } = setup();
    const target = owner();
    await createRow(target);
    const { settled } = listen(stream, target);
    const title = heldTitle();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
    store.delete(titleKey(target));
    title.release('Unmarked Title');
    await run;

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Unmarked Title',
    );
    expect(settled).toEqual([
      { attempt: attempt.id, title: expect.objectContaining({ title: 'Unmarked Title' }) },
    ]);
  });

  it('drops the title when another replica cancelled it, even if the notice is lost', async () => {
    const { tasks, markers, app } = setup();
    const remote = replica(markers);
    const target = owner();
    await createRow(target);
    const title = heldTitle();

    const attempt = await remote.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
    await tasks.cancel(target);
    expect(title.signal()?.aborted).toBe(false);
    title.release('Cancelled Title');
    await run;

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe('New Chat');
    /** The cancellation neither shows as a pending title nor blocks a new attempt. */
    expect(await readStream(app, target)).toEqual([{ final: true, titleSettled: true }]);
    const next = await remote.admit({ ...target, ctx: ctxFor(target) });
    await next.run({ generate: async () => 'Next Title', timeoutMs: 60_000 });
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Next Title',
    );
  });

  it('stops a cancelled generation at its next renewal when the notice is lost', async () => {
    const { tasks, markers } = setup();
    const target = owner();
    await createRow(target);
    const title = heldTitle();

    useLeaseClock();
    try {
      const attempt = await replica(markers).admit({ ...target, ctx: ctxFor(target) });
      const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
      await tasks.cancel(target);
      expect(title.signal()?.aborted).toBe(false);
      await jest.advanceTimersByTimeAsync(TITLE_LEASE_MS / 3);
      expect(title.signal()?.aborted).toBe(true);
      await run;
    } finally {
      jest.useRealTimers();
    }

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe('New Chat');
  });

  it('drops the title when an older release cancels by deleting the marker', async () => {
    const { tasks, store, stream } = setup();
    const target = owner();
    await createRow(target);
    const title = heldTitle();

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
    store.delete(titleKey(target));
    await stream.settle(target, {});
    await run;

    expect(title.signal()?.aborted).toBe(true);
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe('New Chat');
  });

  it('keeps the title of a newer attempt that already settled and removed the marker', async () => {
    const { tasks, markers, store } = setup();
    const target = owner();
    await createRow(target);
    const older = heldTitle();

    const first = await replica(markers).admit({ ...target, ctx: ctxFor(target) });
    const firstRun = first.run({ generate: older.generate, timeoutMs: 60_000 });
    const second = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await second.run({ generate: async () => 'Newer Title', timeoutMs: 60_000 });
    expect(store.has(titleKey(target))).toBe(false);
    older.release('Older Title');
    await firstRun;

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Newer Title',
    );
  });

  it('stops a generation on another replica when the conversation is deleted here', async () => {
    const local = setup();
    const remote = createTitleTasks({
      saveConvo: methods.saveConvo,
      getConvoTitleState: methods.getConvoTitleState,
      markers: local.markers,
      cache: { set: jest.fn() },
      stream: local.stream,
      logger: { debug: jest.fn(), error: jest.fn() },
    });
    const target = owner();
    await createRow(target);
    const title = heldTitle();

    const attempt = await remote.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });
    await waitFor(() => title.generate.mock.calls.length === 1);
    await local.tasks.cancel(target);
    await run;

    expect(title.signal()?.aborted).toBe(true);
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe('New Chat');
  });

  it('still saves the title when the shared marker cannot be written', async () => {
    const { tasks, markers, logger } = setup();
    const target = owner();
    await createRow(target);
    markers.set.mockRejectedValueOnce(new Error('cache unavailable'));

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await attempt.run({ generate: async () => 'Unfenced Title', timeoutMs: 60_000 });

    expect(logger.error).toHaveBeenCalledWith(
      '[titles] Failed to admit title attempt',
      expect.anything(),
    );
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Unfenced Title',
    );
  });

  it('settles an attempt that never ran, and ignores a run after release', async () => {
    const { tasks, stream, store } = setup();
    const target = owner();
    const { settled } = listen(stream, target);
    const generate = jest.fn(async () => 'Never');

    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await attempt.release();
    await attempt.run({ generate, timeoutMs: 60_000 });

    expect(generate).not.toHaveBeenCalled();
    expect(store.has(titleKey(target))).toBe(false);
    expect(settled).toEqual([{ attempt: attempt.id }]);
  });
});

describe('title stream route', () => {
  it('answers with the saved title at once', async () => {
    const { app } = setup();
    const target = owner();
    await createRow(target, 'Saved Title');

    expect(await readStream(app, target)).toEqual([
      {
        event: 'title',
        data: { conversationId: target.conversationId, title: 'Saved Title' },
      },
      { final: true, titleSettled: true },
    ]);
  });

  it('reports nothing pending when no attempt owns the conversation', async () => {
    const { app } = setup();
    const target = owner();
    await createRow(target);

    expect(await readStream(app, target)).toEqual([{ final: true, titleSettled: false }]);
  });

  it('holds the stream open until the pending attempt settles', async () => {
    const { app, tasks, transport } = setup();
    const target = owner();
    await createRow(target);
    const title = heldTitle();
    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const run = attempt.run({ generate: title.generate, timeoutMs: 60_000 });

    const frames = readStream(app, target);
    await waitFor(() => transport.getSubscriberCount(titleStreamId(target)) > 0);
    title.release('Streamed Title');
    await run;

    expect(await frames).toEqual([
      {
        event: 'title',
        data: { conversationId: target.conversationId, title: 'Streamed Title' },
      },
      { final: true, titleSettled: true },
    ]);
  });

  it('replays a settlement that landed before the browser reconnected', async () => {
    const { app, tasks } = setup();
    const target = owner();
    await createRow(target);
    const attempt = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await attempt.run({ generate: async () => undefined, timeoutMs: 60_000 });

    expect(await readStream(app, target)).toEqual([{ final: true, titleSettled: true }]);
  });

  it('does not wait for a cancelled attempt when the notice was lost', async () => {
    const { app, markers, tasks } = setup();
    const target = owner();
    await createRow(target);
    await tasks.admit({ ...target, ctx: ctxFor(target) });
    await replica(markers).cancel(target);

    expect(await readStream(app, target)).toEqual([{ final: true, titleSettled: false }]);
  });

  it("never reveals another user's pending or saved title", async () => {
    const { app, tasks } = setup();
    const target = owner();
    await createRow(target, 'Private Title');
    await tasks.admit({ ...target, ctx: ctxFor(target) });

    expect(await readStream(app, target, 'someone-else')).toEqual([
      { final: true, titleSettled: false },
    ]);
  });

  it('reports what the row holds once the owning lease expires', async () => {
    const { app, store } = setup();
    const target = owner();
    await createRow(target);
    store.set(titleKey(target), { attempt: 'crashed', expiresAt: Date.now() + 50 });
    setTimeout(() => store.delete(titleKey(target)), 25);

    expect(await readStream(app, target)).toEqual([{ final: true, titleSettled: false }]);
  });

  it('delivers a retry title on the same stream after an earlier attempt settled without one', async () => {
    const { app, tasks, transport } = setup();
    const target = owner();
    await createRow(target);

    const first = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await first.release();

    const retry = await tasks.admit({ ...target, ctx: ctxFor(target) });
    const held = heldTitle();
    const response = readStream(app, target);
    await waitFor(() => transport.getSubscriberCount(titleStreamId(target)) >= 2);

    const run = retry.run({ generate: held.generate, timeoutMs: 60_000 });
    held.release('Recovered Title');
    await run;

    expect(await response).toEqual([
      {
        event: 'title',
        data: { conversationId: target.conversationId, title: 'Recovered Title' },
      },
      { final: true, titleSettled: true },
    ]);
  });

  it('closes an old-server onDone-only subscriber on a no-title settlement without sealing a later retry', async () => {
    const { tasks, transport } = setup();
    const target = owner();
    await createRow(target);

    const oldReceived: unknown[] = [];
    const oldSub = transport.subscribe(
      titleStreamId(target),
      {
        onChunk: () => undefined,
        onReplay: () => undefined,
        onDone: (event) => oldReceived.push(event),
        onError: jest.fn(),
      },
      { replay: { items: 4, bytes: 4096, ttlMs: 120_000 } },
    );

    const first = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await first.release();
    expect(oldReceived).toEqual([{ attempt: first.id }]);

    const retry = await tasks.admit({ ...target, ctx: ctxFor(target) });
    await retry.run({ generate: async () => 'Second Turn Title', timeoutMs: 60_000 });
    expect(oldReceived).toEqual([
      { attempt: first.id },
      {
        attempt: retry.id,
        title: { conversationId: target.conversationId, title: 'Second Turn Title' },
      },
    ]);
    oldSub.unsubscribe();
  });

  it.each(['final', 'immediate'] as const)(
    'does not discard a running %s first-turn title when a follow-up or queued turn arrives',
    async (timing) => {
      const { tasks } = setup();
      const target = owner();
      await createRow(target);
      const firstHeld = heldTitle();
      const req = {
        user: { id: target.userId },
        body: { text: 'Explain black holes' },
      };
      const first = await admitTurnTitle(
        {
          tasks,
          generate: (_r, input) => firstHeld.generate(input.signal!),
        },
        req,
        {
          conversationId: target.conversationId,
          parentMessageId: Constants.NO_PARENT as string,
          isNewConvo: true,
        },
      );
      const signal = new AbortController().signal;
      const client = { titleConvo: jest.fn() };
      first!.begin({ timing, client, ready: Promise.resolve(), signal });
      if (timing === 'final') {
        first!.finish({ timing, stopped: false, client, ready: Promise.resolve() });
      }
      await waitFor(() => firstHeld.generate.mock.calls.length === 1);

      const followUp = await admitTurnTitle(
        { tasks, generate: jest.fn(async () => 'Wrong Retry Title') },
        { user: { id: target.userId }, body: { text: 'Follow-up right away' } },
        {
          conversationId: target.conversationId,
          parentMessageId: 'msg-1',
          isNewConvo: false,
          conversation: { title: 'New Chat', titleDue: true },
        },
      );
      expect(followUp).toBeNull();

      const queuedReq = {
        user: { id: target.userId },
        body: { text: 'Queued turn right after turn 1' },
      };
      captureChatTurnOrigin(queuedReq, {
        triggered: true,
        body: { agentEvent: { source: { type: AGENT_QUEUED_TURN_SOURCE } } },
      });
      const queuedRetry = await admitTurnTitle(
        { tasks, generate: jest.fn(async () => 'Wrong Queued Title') },
        queuedReq,
        {
          conversationId: target.conversationId,
          parentMessageId: 'msg-1',
          isNewConvo: false,
          conversation: { title: 'New Chat', titleDue: true },
        },
      );
      expect(queuedRetry).toBeNull();
      expect(firstHeld.signal()?.aborted).toBe(false);

      firstHeld.release('First Turn Title');
      await new Promise((resolve) => first!.afterTitle(() => resolve(undefined)));
      expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
        'First Turn Title',
      );
    },
  );

  it('atomically fences retries across two Redis-backed servers and reclaims expired markers', async () => {
    const kv = new Map<string, { value: string; expiresAt: number }>();
    const fakeRedisClient = {
      isOpen: true,
      isReady: true,
      on: () => fakeRedisClient,
      connect: async () => fakeRedisClient,
      get: async (key: string) => {
        const entry = kv.get(key);
        if (!entry || entry.expiresAt <= Date.now()) {
          kv.delete(key);
          return null;
        }
        return entry.value;
      },
      set: async (key: string, value: string, opts?: { PX?: number }) => {
        kv.set(key, { value, expiresAt: Date.now() + (opts?.PX ?? TITLE_LEASE_MS) });
        return 'OK';
      },
      del: async (key: string | string[]) => {
        for (const k of Array.isArray(key) ? key : [key]) kv.delete(k);
        return 1;
      },
      unlink: async (key: string | string[]) => {
        for (const k of Array.isArray(key) ? key : [key]) kv.delete(k);
        return 1;
      },
      eval: async (script: string, options: { keys: string[]; arguments: string[] }) => {
        expect(script).toBe(CLAIM_TITLE_MARKER_LUA);
        const [redisKey] = options.keys;
        const [serialized, ttlStr, nowStr] = options.arguments;
        const now = Number(nowStr);
        const entry = kv.get(redisKey);
        if (entry && entry.expiresAt > now) {
          const decoded = JSON.parse(entry.value) as {
            expires?: number;
            value?: { expiresAt?: number };
          };
          const aliveKey = decoded.expires == null || decoded.expires > now;
          const aliveMarker =
            typeof decoded.value?.expiresAt === 'number' && decoded.value.expiresAt > now;
          if (aliveKey && aliveMarker) {
            return 0;
          }
        }
        kv.set(redisKey, { value: serialized, expiresAt: now + Number(ttlStr) });
        return 1;
      },
    };
    const makeRedisMarkers = () => {
      const adapter = new KeyvRedis(fakeRedisClient as never);
      const cache = new Keyv({ store: adapter, namespace: 'TITLE_TASKS' });
      adapter.namespace = 'lc';
      adapter.keyPrefixSeparator = '::';
      return createKeyvTitleMarkers(() => cache);
    };
    const stream = new TitleStream(new InMemoryEventTransport());
    const makeServer = () =>
      createTitleTasks({
        saveConvo: methods.saveConvo,
        getConvoTitleState: methods.getConvoTitleState,
        markers: makeRedisMarkers(),
        cache: { set: jest.fn() },
        stream,
        logger: { debug: jest.fn(), error: jest.fn() },
      });
    const serverA = makeServer();
    const serverB = makeServer();

    // 1. Live attempt on Server A blocks Server B; Server A's title saves.
    const target = owner();
    await createRow(target);
    const held = heldTitle();
    const first = await serverA.admit({ ...target, ctx: ctxFor(target) });
    const firstRun = first.run({ generate: held.generate, timeoutMs: 60_000 });
    await waitFor(() => held.generate.mock.calls.length === 1);

    const retryWhileAlive = await admitTurnTitle(
      { tasks: serverB, generate: jest.fn(async () => 'Stolen Title') },
      { user: { id: target.userId }, body: { text: 'Follow-up on server B' } },
      {
        conversationId: target.conversationId,
        parentMessageId: 'msg-1',
        isNewConvo: false,
        conversation: { title: 'New Chat', titleDue: true },
      },
    );
    expect(retryWhileAlive).toBeNull();
    held.release('First Server Title');
    await firstRun;
    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'First Server Title',
    );

    // 2. Concurrent retries across Server A and Server B: exactly one wins atomically.
    const raceTarget = owner();
    await createRow(raceTarget);
    const [winA, winB] = await Promise.all([
      serverA.admit({ ...raceTarget, ctx: ctxFor(raceTarget) }, { ifIdle: true }),
      serverB.admit({ ...raceTarget, ctx: ctxFor(raceTarget) }, { ifIdle: true }),
    ]);
    const winners = [winA, winB].filter(Boolean);
    expect(winners).toHaveLength(1);
    await winners[0]!.release();

    // 3. After an empty settlement, the next turn retries cleanly.
    const afterEmpty = await serverB.admit(
      { ...raceTarget, ctx: ctxFor(raceTarget) },
      { ifIdle: true },
    );
    expect(afterEmpty).not.toBeNull();
    await afterEmpty!.release();

    // 4. Expired marker from a crashed server is reclaimed atomically.
    const crashedTarget = owner();
    await createRow(crashedTarget);
    const crashedKey = `lc::TITLE_TASKS:${titleKey(crashedTarget)}`;
    kv.set(crashedKey, {
      value: JSON.stringify({
        value: { attempt: 'crashed-replica', expiresAt: Date.now() - 1 },
        expires: Date.now() + 60_000,
      }),
      expiresAt: Date.now() + 60_000,
    });
    const afterExpiry = await admitTurnTitle(
      { tasks: serverB, generate: async () => 'After Expiry Title' },
      { user: { id: crashedTarget.userId }, body: { text: 'Retry after crash' } },
      {
        conversationId: crashedTarget.conversationId,
        parentMessageId: 'msg-1',
        isNewConvo: false,
        conversation: { title: 'New Chat', titleDue: true },
      },
    );
    expect(afterExpiry).not.toBeNull();
    afterExpiry!.finish({
      timing: 'final',
      stopped: false,
      client: { titleConvo: jest.fn() },
      ready: Promise.resolve(),
    });
    await new Promise((resolve) => afterExpiry!.afterTitle(() => resolve(undefined)));
    expect(
      (await methods.getConvo(crashedTarget.userId, crashedTarget.conversationId))?.title,
    ).toBe('After Expiry Title');

    // Resumed retry on Server B while Server A holds a live marker in Redis: skipped until expired.
    const resumedTarget = owner();
    await createRow(resumedTarget);
    await serverA.admit({ ...resumedTarget, ctx: ctxFor(resumedTarget) });
    const genResumed = jest.fn(async () => 'Resumed After Expiry');
    const onTitle = jest.fn();
    const onTitleGenerated = jest.fn();
    await runResumedTurnTitle(
      { tasks: serverB, generate: genResumed },
      {
        req: { user: { id: resumedTarget.userId }, body: {}, config: {} },
        conversationId: resumedTarget.conversationId,
        isFirstTurn: false,
        conversation: { title: 'New Chat', titleDue: true },
        userMessage: { text: 'Resumed follow-up' },
        onTitle,
        onTitleGenerated,
      },
    );
    expect(genResumed).not.toHaveBeenCalled();
    expect(onTitle).not.toHaveBeenCalled();
    expect(onTitleGenerated).not.toHaveBeenCalled();

    const resumedKey = `lc::TITLE_TASKS:${titleKey(resumedTarget)}`;
    kv.set(resumedKey, {
      value: JSON.stringify({
        value: { attempt: 'stale', expiresAt: Date.now() - 1 },
        expires: Date.now() + 60_000,
      }),
      expiresAt: Date.now() + 60_000,
    });
    await runResumedTurnTitle(
      { tasks: serverB, generate: genResumed },
      {
        req: { user: { id: resumedTarget.userId }, body: {}, config: {} },
        conversationId: resumedTarget.conversationId,
        isFirstTurn: false,
        conversation: { title: 'New Chat', titleDue: true },
        userMessage: { text: 'Resumed follow-up' },
        onTitle,
        onTitleGenerated,
      },
    );
    expect(genResumed).toHaveBeenCalledTimes(1);
    expect(onTitle).toHaveBeenCalledWith('Resumed After Expiry');
    expect(onTitleGenerated).toHaveBeenCalledWith({
      conversationId: resumedTarget.conversationId,
      title: 'Resumed After Expiry',
    });
    expect(
      (await methods.getConvo(resumedTarget.userId, resumedTarget.conversationId))?.title,
    ).toBe('Resumed After Expiry');

    // A chat manually renamed while a resumed retry title generates still reports the saved
    // title to `onTitle` (for the final event) without announcing a generated `title` event.
    const renamedTarget = owner();
    await createRow(renamedTarget);
    const onRenamedTitle = jest.fn();
    const onRenamedGenerated = jest.fn();
    await runResumedTurnTitle(
      {
        tasks: serverB,
        generate: async () => {
          await methods.saveConvo(
            ctxFor(renamedTarget),
            { conversationId: renamedTarget.conversationId, title: 'User Renamed Mid-Call' },
            { titleSource: 'manual', noUpsert: true, appendMessageIds: [] },
          );
          return 'Ignored Generated Title';
        },
      },
      {
        req: { user: { id: renamedTarget.userId }, body: {}, config: {} },
        conversationId: renamedTarget.conversationId,
        isFirstTurn: false,
        conversation: { title: 'New Chat', titleDue: true },
        userMessage: { text: 'Resumed follow-up renamed mid-call' },
        onTitle: onRenamedTitle,
        onTitleGenerated: onRenamedGenerated,
      },
    );
    expect(onRenamedTitle).toHaveBeenCalledWith('User Renamed Mid-Call');
    expect(onRenamedGenerated).not.toHaveBeenCalled();
    expect(
      (await methods.getConvo(renamedTarget.userId, renamedTarget.conversationId))?.title,
    ).toBe('User Renamed Mid-Call');
  });
});

describe('title service', () => {
  const create = () => {
    const { markers } = setup();
    return createTitleService({
      saveConvo: methods.saveConvo,
      getConvoTitleState: methods.getConvoTitleState,
      markers,
      cache: { set: jest.fn() },
      logger: { debug: jest.fn(), error: jest.fn() },
    });
  };

  it('keeps the in-process transport while Redis is off, and delivers through it', async () => {
    const service = create();
    service.configure({ enabled: false, client: null });
    const target = owner();
    await createRow(target);

    const attempt = await service.tasks.admit({ ...target, ctx: ctxFor(target) });
    await attempt.run({ generate: async () => 'Service Title', timeoutMs: 60_000 });

    expect((await methods.getConvo(target.userId, target.conversationId))?.title).toBe(
      'Service Title',
    );
    service.destroy();
  });

  it('refuses to enable Redis delivery without a client it can duplicate', () => {
    const service = create();
    expect(() => service.configure({ enabled: true, client: null })).toThrow(
      'Redis title streams require a dedicated subscriber connection.',
    );
    service.destroy();
  });
});
