import { destinationPolicyVersion } from 'librechat-data-provider';
import type { DestinationEvidence } from 'librechat-data-provider';
import type { IndexedMessage, SearchHit, SearchKey, SearchSink, SearchSource } from './replacement';
import type { SearchCandidate, SearchOwner } from './projection';
import { createReplacementSearch } from './replacement';
import { searchDestination } from './projection';

const owner = { tenantId: 'tenant-a', userId: 'owner' };
const other = { ...owner, tenantId: 'tenant-b' };
const key = { conversationId: 'conversation', messageId: 'message' };

function row(
  changes: Partial<SearchCandidate> = {},
  proof: DestinationEvidence['proof'] = 'clean',
) {
  const candidate: SearchCandidate = {
    ...owner,
    ...key,
    revision: 'initial',
    source: 'user_message',
    text: 'approved initial text',
    expiresAt: null,
    ...changes,
  };
  return {
    candidate,
    evidence: { ...searchDestination(candidate), version: destinationPolicyVersion, proof },
  };
}

const ownerKey = ({ tenantId, userId }: SearchOwner) => JSON.stringify([tenantId, userId]);
const recordKey = ({ conversationId, messageId }: SearchKey) =>
  JSON.stringify([conversationId, messageId]);

function fixture() {
  let now = 100;
  let readFails = false;
  let scanFails = false;
  const rows = new Map<string, ReturnType<typeof row>[]>();
  const index = new Map<string, Map<string, IndexedMessage>>();
  const locks = new Map<string, Promise<void>>();
  const live = (row: IndexedMessage) => row.expiresAt === null || row.expiresAt > now;
  const source: SearchSource = {
    async read(owner, keys) {
      if (readFails) throw new Error('primary store unavailable');
      const wanted = new Set(keys.map(recordKey));
      return (rows.get(ownerKey(owner)) ?? []).filter(({ candidate }) =>
        wanted.has(recordKey(candidate)),
      );
    },
    async *scan(owner) {
      yield* rows.get(ownerKey(owner)) ?? [];
      if (scanFails) throw new Error('scan interrupted');
    },
  };
  const sink: SearchSink = {
    async replace(owner, keys, produce) {
      const scope = ownerKey(owner);
      const prior = locks.get(scope) ?? Promise.resolve();
      const task = prior.then(async () => {
        const next = new Map<string, IndexedMessage>(keys === null ? undefined : index.get(scope));
        for (const key of keys ?? []) next.delete(recordKey(key));
        for await (const projection of produce()) next.set(recordKey(projection), projection);
        for (const [key, projection] of next) if (!live(projection)) next.delete(key);
        index.set(scope, next);
      });
      const settled = task.catch(() => undefined);
      locks.set(scope, settled);
      try {
        await task;
      } finally {
        if (locks.get(scope) === settled) locks.delete(scope);
      }
    },
  };
  const records = (owner: SearchOwner) => [...(index.get(ownerKey(owner))?.values() ?? [])];
  return {
    search: createReplacementSearch({ source, sink, now: () => now }),
    records,
    hits: (owner: SearchOwner): SearchHit[] =>
      records(owner)
        .filter(live)
        .map(({ tenantId, userId, conversationId, messageId, writeId }) => ({
          tenantId,
          userId,
          conversationId,
          messageId,
          writeId,
        })),
    set: (owner: SearchOwner, ...values: ReturnType<typeof row>[]) =>
      rows.set(ownerKey(owner), values),
    advance: (value: number) => (now = value),
    failRead: (value: boolean) => (readFails = value),
    failScan: (value: boolean) => (scanFails = value),
  };
}

it('hydrates only current authorized matches in index order, never sink-supplied text', async () => {
  const f = fixture();
  f.set(owner, row(), row({ messageId: 'second', text: 'second text' }));
  await f.search.rebuild(owner);
  const [first, second] = f.hits(owner);
  const forged = { ...first, text: 'forged index text' };
  await expect(f.search.hydrate(owner, [second, forged, second])).resolves.toMatchObject([
    { messageId: 'second', text: 'second text' },
    { messageId: 'message', text: 'approved initial text' },
  ]);
  f.set(owner, row({ revision: 'edited', text: 'fresh text' }));
  await expect(f.search.hydrate(owner, [first, second])).resolves.toEqual([]);
  await f.search.refresh(owner, [key]);
  await expect(f.search.hydrate(owner, f.hits(owner))).resolves.toMatchObject([
    { text: 'fresh text' },
  ]);
});

it('isolates identical keys across tenants and rejects cross-tenant source rows', async () => {
  const f = fixture();
  f.set(owner, row());
  f.set(other, row({ ...other, text: 'other tenant' }));
  await Promise.all([f.search.rebuild(owner), f.search.rebuild(other)]);
  await expect(f.search.hydrate(owner, f.hits(other))).resolves.toEqual([]);
  f.set(owner, row({ ...other, text: 'wrong partition' }));
  await expect(f.search.hydrate(owner, f.hits(owner))).resolves.toEqual([]);
  await f.search.rebuild(owner);
  expect(f.records(owner)).toEqual([]);
  expect(f.records(other)).toMatchObject([{ text: 'other tenant' }]);
});

it('withholds stale or audit-only evidence and rechecks a shortened source deadline', async () => {
  const f = fixture();
  const original = row({ expiresAt: 400 });
  f.set(owner, original);
  await f.search.rebuild(owner);
  const hits = f.hits(owner);
  const shorter = row({ expiresAt: 150 });
  f.set(owner, { ...shorter, evidence: original.evidence });
  await expect(f.search.hydrate(owner, hits)).resolves.toEqual([]);
  await f.search.refresh(owner, [key]);
  expect(f.records(owner)).toEqual([]);
  f.set(owner, row({ expiresAt: 150 }, 'audit_only'));
  await f.search.rebuild(owner);
  expect(f.records(owner)).toEqual([]);
  f.set(owner, shorter);
  await f.search.refresh(owner, [key]);
  const current = f.hits(owner);
  expect(current).toHaveLength(1);
  f.advance(150);
  expect(f.hits(owner)).toEqual([]);
  await expect(f.search.hydrate(owner, current)).resolves.toEqual([]);
  await f.search.rebuild(owner);
  expect(f.records(owner)).toEqual([]);
});

it('keeps the prior snapshot on rebuild failure and recovers from current rows', async () => {
  const f = fixture();
  f.set(owner, row(), row({ messageId: 'deleted' }));
  await f.search.rebuild(owner);
  const before = f.hits(owner);
  f.set(owner, row({ revision: 'new', text: 'rebuilt text' }));
  f.failScan(true);
  await expect(f.search.rebuild(owner)).rejects.toThrow('scan interrupted');
  expect(f.hits(owner)).toEqual(before);
  f.failRead(true);
  await expect(f.search.hydrate(owner, before)).rejects.toThrow('primary store unavailable');
  await expect(f.search.refresh(owner, [key])).rejects.toThrow('primary store unavailable');
  expect(f.hits(owner)).toEqual(before);
  f.failRead(false);
  f.failScan(false);
  await expect(f.search.hydrate(owner, before)).resolves.toEqual([]);
  await f.search.rebuild(owner);
  await expect(f.search.hydrate(owner, f.hits(owner))).resolves.toMatchObject([
    { messageId: 'message', text: 'rebuilt text' },
  ]);
});
