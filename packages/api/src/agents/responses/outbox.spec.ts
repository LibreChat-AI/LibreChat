import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createResponseStorage,
  tenantStorage,
  runAsSystem,
  getTenantId,
  SYSTEM_TENANT_ID,
} from '@librechat/data-schemas';
import type { ResponseOwner, StoredResponseRecord, ResponseStorage } from '@librechat/data-schemas';
import { createResponseDispatchOutbox } from './outbox';
import { backgroundResponseDeliveryKey } from './queue';

let mongo: MongoMemoryReplSet;
let storage: ResponseStorage;
const owner: ResponseOwner = { userId: 'owner', tenantId: 'named' };
const scoped = <T>(principal: ResponseOwner, fn: () => Promise<T>) =>
  tenantStorage.run({ tenantId: principal.tenantId }, fn);
beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  storage = createResponseStorage(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () =>
  runAsSystem(async () => {
    await mongoose.models.StoredResponse.deleteMany({});
    await mongoose.models.ResponseScope?.deleteMany({});
  }),
);
async function reserve(id: string, principal = owner, dispatch = true, background = true) {
  const result = await scoped(principal, () =>
    storage.reserve({
      ...principal,
      responseId: id,
      requestKey: id,
      fingerprint: id,
      agentId: 'agent',
      requestJSON: JSON.stringify({
        model: 'agent',
        input: 'private fixture request',
        background,
        store: true,
      }),
      conversationId: id,
      parentMessageId: 'root',
      dispatch,
    }),
  );
  if (!result.ok) throw new Error('Fixture reservation failed');
  return result.record;
}
function fixture() {
  let ready = true;
  let fail: string | undefined;
  const published = new Map<string, string>();
  const enqueue = jest.fn(async (record: StoredResponseRecord) => {
    expect(getTenantId()).toBe(record.tenantId || undefined);
    if (record.responseId === fail) throw new Error('Fixture publication unavailable');
    published.set(backgroundResponseDeliveryKey(record), record.responseId);
  });
  const contexts: Array<{ kind: string; tenantId?: string }> = [];
  const proxy = new Proxy(storage, {
    get(target, property, receiver) {
      if (property === 'listPendingDispatches')
        return async (...args: Parameters<ResponseStorage['listPendingDispatches']>) => {
          contexts.push({ kind: 'metadata', tenantId: getTenantId() });
          expect(getTenantId()).toBe(SYSTEM_TENANT_ID);
          return target.listPendingDispatches(...args);
        };
      if (property === 'read')
        return async (principal: ResponseOwner, id: string) => {
          contexts.push({ kind: 'record', tenantId: getTenantId() });
          expect(getTenantId()).toBe(principal.tenantId || undefined);
          expect(getTenantId()).not.toBe(SYSTEM_TENANT_ID);
          return target.read(principal, id);
        };
      return Reflect.get(target, property, receiver);
    },
  });
  const retire = jest.fn(async (record: StoredResponseRecord) => {
    const cancelled = await storage.requestCancellation(record, record.responseId, Date.now());
    if (!cancelled) return 'pending' as const;
    const result = await storage.publish(record, record.responseId, cancelled.revision, {
      status: 'cancelled',
      responseJSON: '{"status":"cancelled"}',
    });
    return result.ok ? ('stopped' as const) : ('pending' as const);
  });
  const onError = jest.fn();
  const finish = jest.fn(async (record: StoredResponseRecord) => {
    expect(getTenantId()).toBe(record.tenantId || undefined);
    if (record.responseId === fail || !record.pendingTerminal)
      throw new Error('Fixture finish unavailable');
    await mongoose.models.StoredResponse.updateOne(
      { responseId: record.responseId },
      { $set: { status: 'completed' }, $unset: { pendingTerminal: 1 } },
    );
  });
  const deps = {
    storage: proxy,
    create: { enqueue, deliveryKey: backgroundResponseDeliveryKey },
    authorize: async (record: StoredResponseRecord) => record.responseId !== 'denied',
    retire,
    expire: retire,
    finish,
    onError,
    isReady: () => ready,
  };
  return {
    outbox: createResponseDispatchOutbox(deps),
    deps,
    contexts,
    published,
    enqueue,
    retire,
    finish,
    onError,
    setReady: (value: boolean) => {
      ready = value;
    },
    setFailure: (id?: string) => {
      fail = id;
    },
  };
}

it('removes a run whose chat was deleted before its server could check, and starts no other twice', async () => {
  await reserve('orphan', { userId: 'deleted-owner' });
  await mongoose.models.ResponseScope.updateMany({}, { $set: { closed: true } });
  await reserve('delivered', owner);
  const f = fixture();
  await f.outbox.recoverPending(5, { found: false });
  await f.outbox.recoverPending(5, { found: false });
  expect([...f.published.values()]).toEqual(['delivered']);
  const rows = await mongoose.models.StoredResponse.find({}).lean();
  expect(rows.map((row) => row.responseId)).toEqual(['delivered']);
  expect(f.onError).not.toHaveBeenCalled();
});

it('uses bounded pages and canonical tenant contexts without a failed first intent starving later work', async () => {
  for (let i = 0; i < 5; i++)
    await reserve('record-' + i, i % 2 ? { userId: 'default-owner' } : owner);
  const f = fixture();
  f.setFailure('record-0');
  for (let i = 0; i < 5; i++) await f.outbox.recoverPending(1, { found: false });
  expect([...f.published.values()].sort()).toEqual([
    'record-1',
    'record-2',
    'record-3',
    'record-4',
  ]);
  expect(f.onError).toHaveBeenCalledTimes(1);
  f.setFailure();
  await f.outbox.recoverPending(1, { found: false });
  expect(f.published.size).toBe(5);
  expect(new Set(f.contexts.filter((x) => x.kind === 'record').map((x) => x.tenantId))).toEqual(
    new Set(['named', undefined]),
  );
  expect(
    (await runAsSystem(() => storage.listPendingDispatches(undefined, 10, false))).responses,
  ).toEqual([]);
});

it('finishes results a stopped server left staged, and leaves live finishers alone', async () => {
  const stage = async (id: string, principal: ResponseOwner, age: number) => {
    const record = await reserve(id, principal, false);
    await scoped(principal, async () => {
      const started = await storage.publish(principal, id, record.revision, {
        status: 'in_progress',
        generationCreatedAt: 10,
        responseJSON: '{}',
      });
      if (!started.ok) throw new Error('Fixture start failed');
      const staged = await storage.stageTerminal(
        principal,
        id,
        { execution: started.record },
        {
          generationCreatedAt: 10,
          providerExecutionId: 'provider',
          status: 'completed',
          responseJSON: '{"final":true}',
          turnJSON: '{}',
        },
      );
      if (!staged.ok) throw new Error('Fixture staging failed');
    });
    await mongoose.models.StoredResponse.collection.updateOne(
      { responseId: id },
      { $set: { updatedAt: new Date(Date.now() - age) } },
    );
  };
  await stage('failing', owner, 90_000);
  await stage('abandoned', { userId: 'default-owner' }, 90_000);
  await stage('last', owner, 90_000);
  await stage('live', owner, 30_000);
  const f = fixture();
  f.setFailure('failing');
  const activity = { found: false };
  // One page each: the failing result does not keep the later ones from their turn.
  expect(await f.outbox.recoverPending(1, activity)).toBe(0);
  expect(await f.outbox.recoverPending(1, activity)).toBe(1);
  expect(await f.outbox.recoverPending(1, activity)).toBe(1);
  expect(activity.found).toBe(true);
  expect(f.onError).toHaveBeenCalledTimes(1);
  expect(f.finish.mock.calls.map(([record]) => record.responseId)).toEqual([
    'failing',
    'abandoned',
    'last',
  ]);
  const statuses = await runAsSystem(() =>
    mongoose.models.StoredResponse.find({}).sort({ _id: 1 }).distinct('responseId', {
      status: 'completed',
    }),
  );
  expect(statuses).toEqual(['abandoned', 'last']);
  f.setFailure();
  expect(await f.outbox.recoverPending(5, { found: false })).toBe(1);
  expect(f.finish).toHaveBeenCalledTimes(4);
  const idle = { found: false };
  expect(await f.outbox.recoverPending(5, idle)).toBe(0);
  expect(idle.found).toBe(false);
});

it('preserves immutable delivery identity under concurrent inline/recovery-style publishers', async () => {
  const record = await reserve('concurrent');
  const first = fixture();
  const second = createResponseDispatchOutbox(first.deps);
  await Promise.all([
    first.outbox.recoverPending(5, { found: false }),
    second.recoverPending(5, { found: false }),
  ]);
  expect(first.published.size).toBe(1);
  expect([...first.published.keys()]).toEqual([backgroundResponseDeliveryKey(record)]);
  const count = first.enqueue.mock.calls.length;
  await first.outbox.recoverPending(5, { found: false });
  expect(first.enqueue).toHaveBeenCalledTimes(count);
});

it('retires denied or cancelled work and never executes expired or closed scopes', async () => {
  await reserve('denied');
  const cancelled = await reserve('cancelled');
  await scoped(owner, () => storage.requestCancellation(owner, cancelled.responseId, Date.now()));
  const existingScopes = await mongoose.models.ResponseScope.distinct('_id');
  await reserve('closed');
  await mongoose.models.ResponseScope.updateMany(
    { _id: { $nin: existingScopes } },
    { $set: { closed: true } },
  );
  await reserve('expired');
  await runAsSystem(() =>
    mongoose.models.StoredResponse.updateOne(
      { responseId: 'expired' },
      { $set: { expiredAt: new Date(0) } },
    ),
  );
  const f = fixture();
  await f.outbox.recoverPending(10, { found: false });
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.retire.mock.calls.map(([record]) => record.responseId).sort()).toEqual([
    'cancelled',
    'denied',
  ]);
  expect(f.onError).not.toHaveBeenCalled();
});

it('leaves unready publication untouched and ignores records without a dispatch token', async () => {
  await reserve('legacy', owner, false);
  await reserve('foreground', owner, false, false);
  const f = fixture();
  f.setReady(false);
  await f.outbox.recoverPending(5, { found: false });
  expect(f.contexts).toEqual([]);
  f.setReady(true);
  await f.outbox.recoverPending(5, { found: false });
  expect([...f.published.values()]).toEqual([]);
  expect(
    (await scoped(owner, () => storage.read(owner, 'foreground')))?.dispatchOutbox,
  ).toBeUndefined();
});

it('fails closed on unknown future dispatch formats', async () => {
  await reserve('future');
  await mongoose.models.StoredResponse.collection.updateOne(
    { responseId: 'future' },
    { $set: { dispatchOutbox: { kind: 'future', id: 'future', state: 'pending' } } },
  );
  const f = fixture();
  await f.outbox.recoverPending(5, { found: false });
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(
    await scoped(owner, () =>
      storage.settleDispatch(owner, 'future', { kind: 'create', id: 'future' }),
    ),
  ).toBe(false);
});

it('settles a consumed resume after another pause without enqueueing it again', async () => {
  await scoped(owner, async () => {
    const record = await reserve('pause-before-ack');
    const started = await storage.publish(owner, record.responseId, record.revision, {
      status: 'in_progress',
      generationCreatedAt: 10,
      responseJSON: '{}',
    });
    if (!started.ok) throw new Error('Fixture start failed');
    const review = {
      actionId: 'first',
      providerExecutionId: 'provider-one',
      expiresAt: Date.now() + 60_000,
      partialResponseJSON: '{}',
    };
    const paused = await storage.publishReview(
      owner,
      record.responseId,
      { execution: started.record },
      10,
      review,
      '{}',
    );
    expect(paused.ok).toBe(true);
    expect(
      (
        await storage.reserveResume(
          owner,
          record.responseId,
          {
            generationCreatedAt: 10,
            intentId: 'resume-one',
            actionId: 'first',
            previousProviderExecutionId: 'provider-one',
            providerExecutionId: 'provider-two',
            fingerprint: 'approved',
            resolutionJSON: '{}',
          },
          100,
        )
      ).ok,
    ).toBe(true);
    const admitted = await storage.admitResume(
      owner,
      record.responseId,
      'resume-one',
      10,
      'provider-two',
      '{}',
      101,
    );
    if (!admitted.ok) throw new Error('Fixture resume admission failed');
    const nextReview = { ...review, actionId: 'second', providerExecutionId: 'provider-two' };
    const pausedAgain = await storage.publishReview(
      owner,
      record.responseId,
      { execution: admitted.record },
      10,
      nextReview,
      '{}',
    );
    if (!pausedAgain.ok) throw new Error('Fixture second pause failed');
    expect(pausedAgain.record.resume).toBeUndefined();
    expect(pausedAgain.record.dispatchOutbox).toEqual({
      kind: 'resume',
      id: 'resume-one',
      state: 'pending',
    });
    const f = fixture();
    const resumeEnqueue = jest.fn();
    const outbox = createResponseDispatchOutbox({ ...f.deps, resume: { enqueue: resumeEnqueue } });
    expect(await outbox.recoverPending(10, { found: false })).toBe(1);
    expect(resumeEnqueue).not.toHaveBeenCalled();
    expect(f.enqueue).not.toHaveBeenCalled();
    const settled = (await storage.read(owner, record.responseId))!;
    expect(settled).toMatchObject({
      revision: pausedAgain.record.revision,
      status: 'requires_action',
      review: nextReview,
      dispatchOutbox: { kind: 'resume', id: 'resume-one', state: 'settled' },
    });
    expect(
      await storage.settleDispatch(owner, record.responseId, { kind: 'resume', id: 'resume-one' }),
    ).toBe(true);
    const activity = { found: false };
    expect(await outbox.recoverPending(10, activity)).toBe(0);
    expect(activity.found).toBe(false);
    expect(
      (
        await storage.reserveResume(
          owner,
          record.responseId,
          {
            generationCreatedAt: 10,
            intentId: 'resume-two',
            actionId: 'second',
            previousProviderExecutionId: 'provider-two',
            providerExecutionId: 'provider-three',
            fingerprint: 'approved-two',
            resolutionJSON: '{}',
          },
          102,
        )
      ).ok,
    ).toBe(true);
    expect(
      await storage.settleDispatch(owner, record.responseId, { kind: 'resume', id: 'resume-one' }),
    ).toBe(false);
    expect((await storage.read(owner, record.responseId))?.dispatchOutbox).toEqual({
      kind: 'resume',
      id: 'resume-two',
      state: 'pending',
    });
  });
});
