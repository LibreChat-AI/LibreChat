import { MongoClient } from 'mongodb';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { AdmissionSnapshot, RestoreAdmissionStore } from './restoreAdmission';
import { createRestoreAdmissionStore, physicalLane } from './restoreAdmission';

const lane = {
  controlPlane: 'bridge',
  worker: 'worker',
  pairing: 'pairing',
  checkout: 'checkout',
  incarnation: 'source',
};
const source: AdmissionSnapshot = {
  row: 'row',
  conversation: 'conversation',
  user: 'user',
  tenant: 'tenant',
  lane,
  selection: 'selection',
  epoch: 1,
  revision: 1,
  fence: 0,
};
const { row: _id, ...fields } = source;
const seed = {
  ...fields,
  _id,
  physical: physicalLane(source.tenant, lane),
  topLevel: true,
  hidden: false,
  receipts: [],
};
const intent = { key: 'key', selector: 'checkpoint', authority: 'context' };
let mongo: MongoMemoryReplSet;
let client: MongoClient;
let store: RestoreAdmissionStore;
const rows = () =>
  client.db().collection<typeof seed & { expiresAt?: Date }>('workspace_restore_admission');

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, args: ['--nounixsocket'] } });
  client = await new MongoClient(mongo.getUri()).connect();
  store = await createRestoreAdmissionStore(client.db());
}, 30_000);
afterAll(async () => {
  await client?.close();
  await mongo?.stop();
});
beforeEach(async () => {
  await rows().deleteMany({});
  await rows().insertOne({ ...seed });
});

it('excludes physical aliases while unrelated lanes still admit work', async () => {
  await expect(
    rows().insertOne({ ...seed, _id: 'alias', conversation: 'alias' }),
  ).rejects.toMatchObject({ code: 11000 });
  await expect(
    rows().insertOne({ ...seed, _id: 'alternate', physical: 'other' }),
  ).rejects.toMatchObject({ code: 11000 });
  const other = { ...lane, incarnation: 'sibling' };
  await rows().insertOne({
    ...seed,
    _id: 'sibling',
    conversation: 'sibling',
    lane: other,
    physical: physicalLane(source.tenant, other),
  });
  await expect(store.claimRestore(source, intent)).resolves.toMatchObject({ kind: 'restore' });
  await expect(
    store.claimRun({ ...source, row: 'sibling', conversation: 'sibling', lane: other }),
  ).resolves.toMatchObject({ kind: 'run' });
});

it('never reads or grants across tenant, owner, or conversation incarnations', async () => {
  const grant = (await store.claimRestore(source, intent))!;
  for (const scope of [
    { user: 'other' },
    { tenant: 'other' },
    { row: 'other' },
    { conversation: 'other' },
  ]) {
    const other = { ...source, ...scope, fence: 1 };
    await expect(store.receipt(other, intent.key)).resolves.toBeNull();
    await expect(store.claimRun(other)).resolves.toBeNull();
    await expect(
      store.settle({ ...grant, source: { ...source, ...scope } }, 'rejected'),
    ).resolves.toBe(false);
  }
  await expect(store.receipt(source, intent.key)).resolves.toMatchObject({ outcome: 'pending' });
});

it.each([{ hidden: true }, { topLevel: false }, { expiresAt: new Date(0) }])(
  'hides receipts and refuses claims outside visible top-level rows: %j',
  async (patch) => {
    const grant = (await store.claimRestore(source, intent))!;
    await rows().updateOne({ _id }, { $set: patch });
    await expect(store.receipt(source, intent.key)).resolves.toBeNull();
    await expect(store.settle(grant, 'rejected')).resolves.toBe(false);
    await expect(store.claimRun(source)).resolves.toBeNull();
  },
);

it('does not let a stale settlement clear a successor', async () => {
  const first = (await store.claimRestore(source, intent))!;
  await expect(store.settle(first, 'rejected')).resolves.toBe(true);
  const next = { ...source, fence: 1 };
  await expect(store.claimRun(next)).resolves.toMatchObject({ kind: 'run' });
  await expect(store.settle(first, { ...lane, incarnation: 'destination' })).resolves.toBe(false);
  await expect(store.claimRun({ ...next, fence: 2 })).resolves.toBeNull();
  await expect(store.receipt(source, intent.key)).resolves.toMatchObject({ outcome: 'rejected' });
});

it('refuses new approvals at capacity rather than dropping a receipt', async () => {
  for (let fence = 0; fence < 32; fence++) {
    const grant = (await store.claimRestore({ ...source, fence }, { ...intent, key: `${fence}` }))!;
    await expect(store.settle(grant, 'rejected')).resolves.toBe(true);
  }
  await expect(store.claimRestore({ ...source, fence: 32 }, intent)).resolves.toBeNull();
  await expect(store.receipt(source, '0')).resolves.toMatchObject({ outcome: 'rejected' });
  await expect(store.claimRun({ ...source, fence: 32 })).resolves.toMatchObject({ kind: 'run' });
});

it('applies the injected capacity without evicting existing receipts', async () => {
  const limited = await createRestoreAdmissionStore(client.db(), { capacity: 1 });
  const grant = (await limited.claimRestore(source, intent))!;
  await expect(limited.settle(grant, 'rejected')).resolves.toBe(true);
  await expect(
    limited.claimRestore({ ...source, fence: 1 }, { ...intent, key: 'next' }),
  ).resolves.toBeNull();
  await expect(limited.receipt(source, intent.key)).resolves.toMatchObject({ outcome: 'rejected' });
  await expect(
    store.claimRestore({ ...source, fence: 1 }, { ...intent, key: 'next' }),
  ).resolves.not.toBeNull();
});
