import { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createRestoreAdmissionStore, physicalLane } from '@librechat/data-schemas';
import type {
  RestoreAdmissionStore,
  AdmissionSnapshot,
  ManagedLane,
} from '@librechat/data-schemas';
import { createRestoreAdmission } from './restoreAdmission';

type Ports = Parameters<typeof createRestoreAdmission<symbol>>[0];
type Operation = Parameters<Ports['bridge']['start']>[1];

const approval = Symbol('fixture approval');
const lane: ManagedLane = {
  controlPlane: 'bridge',
  worker: 'worker',
  pairing: 'pairing',
  checkout: 'checkout',
  incarnation: 'source',
};
const target = { ...lane, incarnation: 'target' };
const source: AdmissionSnapshot = {
  row: 'row',
  conversation: 'conversation',
  user: 'user',
  tenant: 'tenant',
  selection: 'selected workspace',
  lane,
  epoch: 3,
  revision: 5,
  fence: 7,
};
const request = {
  source,
  intent: { authority: 'approved scope', key: 'key', selector: 'checkpoint' },
};

let mongo: MongoMemoryReplSet;
let clients: MongoClient[];
let stores: RestoreAdmissionStore[];
const rows = () => clients[0].db().collection<typeof seed>('workspace_restore_admission');
const { row, ...fields } = source;
const seed = {
  ...fields,
  _id: row,
  physical: physicalLane(source.tenant, lane),
  topLevel: true,
  hidden: false,
  receipts: [],
  laneGit: { branch: 'old' },
};

function barrier() {
  let enter!: () => void;
  let resume!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return {
    entered,
    release: resume,
    async pause() {
      enter();
      await released;
    },
  };
}

function fixture() {
  let result: Awaited<ReturnType<Ports['bridge']['start']>> = { state: 'unknown' };
  const bridge = {
    start: jest.fn<ReturnType<Ports['bridge']['start']>, Parameters<Ports['bridge']['start']>>(
      async (_, operation) => (result = { state: 'restored', operation, target }),
    ),
    status: jest.fn(async () => result),
  };
  const authorized = jest.fn(async (scope: symbol) => scope === approval);
  const idle = jest.fn(async () => true);
  const drained = jest.fn(async () => true);
  const service = (index: number, ports: Partial<Ports> = {}) =>
    createRestoreAdmission({ store: stores[index], authorized, idle, drained, bridge, ...ports });
  return { service, bridge, authorized, idle, drained };
}

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, args: ['--nounixsocket'] } });
  clients = await Promise.all([
    new MongoClient(mongo.getUri()).connect(),
    new MongoClient(mongo.getUri()).connect(),
  ]);
  stores = await Promise.all(clients.map((client) => createRestoreAdmissionStore(client.db())));
}, 30_000);
afterAll(async () => {
  await Promise.all(clients?.map((client) => client.close()) ?? []);
  await mongo?.stop();
});
beforeEach(async () => {
  await rows().deleteMany({});
  await rows().insertOne({ ...seed });
});

it('rejects an approval observed before a winning run even after the run drains', async () => {
  const { service, bridge } = fixture();
  const gate = barrier();
  const restore = service(0, { idle: async () => (await gate.pause(), true) }).restore(
    approval,
    request,
  );
  await gate.entered;
  try {
    const winners = await Promise.all([service(0).claimRun(source), service(1).claimRun(source)]);
    expect(winners.filter(Boolean)).toHaveLength(1);
    expect(await service(1).releaseRun(winners[0] ?? winners[1]!)).toBe(true);
  } finally {
    gate.release();
  }
  await expect(restore).resolves.toEqual({ state: 'blocked' });
  expect(bridge.start).not.toHaveBeenCalled();
});

it.each(['start', 'settle'] as const)(
  'blocks all peers while restore is paused at %s',
  async (step) => {
    const { service, bridge } = fixture();
    const gate = barrier();
    const store = stores[0];
    const first = service(0, {
      bridge: {
        ...bridge,
        start: async (...args) => {
          if (step === 'start') await gate.pause();
          return bridge.start(...args);
        },
      },
      store: {
        ...store,
        async settle(...args) {
          if (step === 'settle') await gate.pause();
          return store.settle(...args);
        },
      },
    });
    const peer = service(1);
    const restore = first.restore(approval, request);
    await gate.entered;
    try {
      await expect(peer.claimRun({ ...source, fence: 8 })).resolves.toBeNull();
      await expect(peer.restore(approval, request)).resolves.toEqual({ state: 'pending' });
      await expect(
        peer.restore(approval, { ...request, intent: { ...request.intent, selector: 'other' } }),
      ).resolves.toEqual({ state: 'conflict' });
      await expect(
        peer.restore(approval, { ...request, intent: { ...request.intent, key: 'new' } }),
      ).resolves.toEqual({ state: 'blocked' });
    } finally {
      gate.release();
    }
    await expect(restore).resolves.toEqual({ state: 'attached' });
    await expect(peer.claimRun({ ...source, fence: 8 })).resolves.toBeNull();
    await expect(
      peer.claimRun({ ...source, lane: target, epoch: 4, revision: 6, fence: 8 }),
    ).resolves.toMatchObject({ source: { lane: target } });
    expect(await rows().findOne({})).not.toHaveProperty('laneGit');
    expect(bridge.start).toHaveBeenCalledTimes(1);
  },
);

it.each(['initializing', 'running', 'approval pause', 'terminal save', 'cleanup'])(
  'holds a run through %s without verified drain',
  async () => {
    const { service, drained } = fixture();
    const grant = (await service(0).claimRun(source))!;
    drained.mockResolvedValueOnce(false);
    await expect(service(1).releaseRun(grant)).resolves.toBe(false);
    await expect(
      service(1).restore(approval, { ...request, source: { ...source, fence: 8 } }),
    ).resolves.toEqual({ state: 'blocked' });
    await expect(service(0).releaseRun(grant)).resolves.toBe(true);
    const next = await service(1).claimRun({ ...source, fence: 8 });
    expect(next).not.toBeNull();
    await expect(service(0).releaseRun(grant)).resolves.toBe(false);
    await expect(service(0).claimRun({ ...source, fence: 9 })).resolves.toBeNull();
  },
);

it('keeps a committed claim pending after its acknowledgement is lost, without starting it', async () => {
  const { service, bridge } = fixture();
  const store = stores[0];
  await expect(
    service(0, {
      store: {
        ...store,
        async claimRestore(...args) {
          await store.claimRestore(...args);
          throw Error('lost claim acknowledgement');
        },
      },
    }).restore(approval, request),
  ).resolves.toEqual({ state: 'pending' });
  await expect(service(1).reconcile(approval, request)).resolves.toEqual({ state: 'pending' });
  await expect(service(1).claimRun({ ...source, fence: 8 })).resolves.toBeNull();
  expect(bridge.start).not.toHaveBeenCalled();
  expect(await stores[1].receipt(source, request.intent.key)).toMatchObject({
    outcome: 'pending',
    grant: { token: expect.any(String) },
  });
});

it('reconciles one durable result after lost bridge and attach replies, even with two readers', async () => {
  const { service, bridge } = fixture();
  const store = stores[0];
  await expect(
    service(0, {
      bridge: {
        ...bridge,
        async start(...args) {
          await bridge.start(...args);
          throw Error('lost bridge acknowledgement');
        },
      },
    }).restore(approval, request),
  ).resolves.toEqual({ state: 'pending' });
  const gate = barrier();
  const first = service(0, {
    store: {
      ...store,
      async settle(...args) {
        await store.settle(...args);
        await gate.pause();
        throw Error('lost attach acknowledgement');
      },
    },
  }).reconcile(approval, request);
  await gate.entered;
  try {
    await expect(service(1).reconcile(approval, request)).resolves.toEqual({ state: 'attached' });
  } finally {
    gate.release();
  }
  await expect(first).resolves.toEqual({ state: 'attached' });
  expect(await rows().findOne({})).toMatchObject({
    lane: target,
    epoch: 4,
    revision: 6,
    fence: 8,
    selection: source.selection,
  });
  expect(bridge.start).toHaveBeenCalledTimes(1);
});

it.each(['wrong operation', 'wrong target', 'status unavailable'] as const)(
  'keeps the holder on %s',
  async (kind) => {
    const { service, bridge } = fixture();
    const store = stores[0];
    const grant = (await store.claimRestore(source, request.intent))!;
    const status = async (_: symbol, operation: Operation) => {
      if (kind === 'status unavailable') throw Error('not found');
      return {
        state: 'restored' as const,
        operation: kind === 'wrong operation' ? { ...operation, id: 'wrong' } : operation,
        target: lane,
      };
    };
    await expect(
      service(1, { bridge: { ...bridge, status } }).reconcile(approval, request),
    ).resolves.toEqual({ state: 'pending' });
    expect(await rows().findOne({})).toMatchObject({ holder: { token: grant.token }, lane });
  },
);

it('records a final rejection and never dispatches the same key again', async () => {
  const { service, bridge } = fixture();
  const start = jest.fn(async (_: symbol, operation: Operation) => ({
    state: 'rejected' as const,
    operation,
  }));
  const api = service(0, { bridge: { ...bridge, start } });
  await expect(api.restore(approval, request)).resolves.toEqual({ state: 'rejected' });
  await expect(api.restore(approval, request)).resolves.toEqual({ state: 'rejected' });
  expect(start).toHaveBeenCalledTimes(1);
  await expect(service(1).claimRun({ ...source, fence: 8 })).resolves.toMatchObject({
    kind: 'run',
  });
});

it.each(['revision', 'recreate'] as const)(
  'cannot attach after %s invalidates the snapshot',
  async (kind) => {
    const { service, bridge } = fixture();
    const api = service(0, {
      bridge: {
        ...bridge,
        async start(...args) {
          const result = await bridge.start(...args);
          if (kind === 'revision') {
            await rows().updateOne({}, { $inc: { revision: 2 } });
          } else {
            await rows().deleteOne({});
            await rows().insertOne({ ...seed, _id: 'new-row' });
          }
          return result;
        },
      },
    });
    await expect(api.restore(approval, request)).resolves.toEqual({
      state: kind === 'revision' ? 'not_attached' : 'pending',
    });
    expect(await rows().findOne({})).toMatchObject({ lane, epoch: 3, laneGit: seed.laneGit });
  },
);

it('does not dispatch or settle without current authority', async () => {
  const { service, bridge, authorized } = fixture();
  await expect(service(0).restore(Symbol(), request)).resolves.toEqual({ state: 'denied' });
  authorized.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(service(0).restore(approval, request)).resolves.toEqual({ state: 'denied' });
  expect(await rows().findOne({})).toMatchObject({ holder: { kind: 'restore' }, lane });
  expect(bridge.start).toHaveBeenCalledTimes(1);
});

it('converges on one dispatch when two instances claim together', async () => {
  const { service, bridge } = fixture();
  const left = barrier();
  const right = barrier();
  const first = service(0, { idle: async () => (await left.pause(), true) }).restore(
    approval,
    request,
  );
  const second = service(1, { idle: async () => (await right.pause(), true) }).restore(
    approval,
    request,
  );
  await Promise.all([left.entered, right.entered]);
  left.release();
  right.release();
  const results = await Promise.all([first, second]);
  expect(results).toContainEqual({ state: 'attached' });
  expect(results.every(({ state }) => state === 'attached' || state === 'pending')).toBe(true);
  expect(bridge.start).toHaveBeenCalledTimes(1);
});

it('does not infer an outcome when the majority receipt cannot be read', async () => {
  const { service } = fixture();
  const store = stores[0];
  const api = service(0, {
    store: {
      ...store,
      async receipt() {
        throw Error('database unavailable');
      },
      async settle(...args) {
        await store.settle(...args);
        throw Error('lost acknowledgement');
      },
    },
  });
  await expect(api.restore(approval, request)).resolves.toEqual({ state: 'pending' });
  await expect(service(1).reconcile(approval, request)).resolves.toEqual({ state: 'attached' });
});
