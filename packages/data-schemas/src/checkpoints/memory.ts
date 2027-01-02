import mongoose from 'mongoose';
import { createHash } from 'crypto';
import type { Binary, Collection, Db, WithId } from 'mongodb';
import type { CheckpointLine, CheckpointMemory } from './types';
import { checkpointOwnerNamespacePrefix } from './identity';
import { createCheckpointCatalog } from './catalog';
import { checkpointDatabase } from './database';

export interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id?: string;
  lc_owner?: string;
  type: string;
  checkpoint: Binary;
  metadata: Binary;
  metadata_search: Record<string, unknown>;
  lc_memory?: CheckpointMemory;
}

export interface WriteRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  task_id: string;
  idx: number;
  channel: string;
  type: string;
  value: Binary;
  lc_owner?: string;
}

export const digest = (text: string): string =>
  createHash('sha256').update(text).digest('base64url').slice(0, 12);

/** Whether every version that a text was made from is still stored. Unknown ones are not. */
export const isStored = (sources: string[] | undefined, stored: ReadonlySet<string>): boolean =>
  sources != null && sources.every((source) => stored.has(source));

/** Lines as they stand in a state, which is JSON. The longest comes first: it may begin with another. */
export const describeLines = (lines: readonly string[]): CheckpointLine[] =>
  lines
    .map((line) => `${JSON.stringify(line).slice(1, -1)}\\n`)
    .sort((a, b) => b.length - a.length)
    .map((line) => ({ start: line.slice(0, 12), length: line.length, digest: digest(line) }));

function cut(text: string, lines: readonly CheckpointLine[]): string {
  for (const { start, length, digest: wanted } of lines) {
    let at = text.indexOf(start);
    while (at >= 0) {
      const found = digest(text.slice(at, at + length)) === wanted;
      if (found) text = text.slice(0, at) + text.slice(at + length);
      at = text.indexOf(start, found ? at : at + 1);
    }
  }
  return text;
}

/** The stored value without the lines, or nothing if it has none of them. */
function without(type: string, value: Binary, { lines }: CheckpointMemory): Binary | undefined {
  if (type !== 'json') return undefined;
  const text = Buffer.from(value.value()).toString('utf8');
  const rest = cut(text, lines);
  return rest === text ? undefined : new mongoose.mongo.Binary(Buffer.from(rest));
}

type WriteKey = Pick<WriteRow, 'thread_id' | 'checkpoint_ns' | 'checkpoint_id'>;

/** Takes the lines out of the writes of one checkpoint, which keep their ids and expiry. */
export async function cutWrites(
  writes: Collection<WriteRow>,
  { thread_id, checkpoint_ns, checkpoint_id }: WriteKey,
  memory: CheckpointMemory,
): Promise<void> {
  for await (const row of writes.find({ thread_id, checkpoint_ns, checkpoint_id })) {
    const value = without(row.type, row.value, memory);
    if (value) await writes.updateOne({ _id: row._id, value: row.value }, { $set: { value } });
  }
}

export async function cutCheckpointMemory(
  db: Db,
  names: { checkpoints: string; writes: string },
  row: WithId<CheckpointRow>,
): Promise<WithId<CheckpointRow>> {
  if (!row.lc_memory) return row;
  await cutWrites(db.collection(names.writes), row, row.lc_memory);
  const checkpoint = without(row.type, row.checkpoint, row.lc_memory);
  if (!checkpoint) return row;
  await db
    .collection<CheckpointRow>(names.checkpoints)
    .updateOne({ _id: row._id, checkpoint: row.checkpoint }, { $set: { checkpoint } });
  return { ...row, checkpoint };
}

/** Takes memories that are not stored any more out of every checkpoint of a person. */
export async function cutStoredMemory(
  userId: string,
  tenantId: string | undefined,
  stored: ReadonlySet<string>,
): Promise<void> {
  const db = checkpointDatabase();
  const owners = (tenantId ? [tenantId, undefined] : [undefined]).map((tenant) =>
    checkpointOwnerNamespacePrefix(userId, tenant),
  );
  for (const storage of await createCheckpointCatalog().configurations(userId, tenantId)) {
    if (storage.type === 'memory') continue;
    const names = {
      checkpoints: storage.checkpointCollectionName,
      writes: storage.checkpointWritesCollectionName,
    };
    const rows = db.collection<CheckpointRow>(names.checkpoints).find({
      lc_memory: { $exists: true },
      $or: [
        ...owners.map((owner) => ({ checkpoint_ns: { $regex: `^${owner}` } })),
        { lc_owner: { $in: owners } },
      ],
    });
    for await (const row of rows) {
      if (!isStored(row.lc_memory?.sources, stored)) await cutCheckpointMemory(db, names, row);
    }
  }
}
