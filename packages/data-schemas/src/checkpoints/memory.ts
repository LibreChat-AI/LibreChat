import mongoose from 'mongoose';
import type { Binary, Db, WithId } from 'mongodb';
import type { CheckpointMemory } from './types';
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

/** Cuts whole lines out of a stored state, which is JSON. The longest goes first: it may begin with another. */
function cut(type: string, value: Binary, lines: readonly string[]): Buffer {
  const stored = Buffer.from(value.value());
  if (type !== 'json') return stored;
  return Buffer.from(
    [...lines]
      .sort((a, b) => b.length - a.length)
      .reduce(
        (text, line) => text.split(`${JSON.stringify(line).slice(1, -1)}\\n`).join(''),
        stored.toString('utf8'),
      ),
  );
}

/** Takes the memory lines out of one checkpoint and its writes, which keep their ids and expiry. */
export async function cutCheckpointMemory(
  db: Db,
  names: { checkpoints: string; writes: string },
  row: WithId<CheckpointRow>,
): Promise<WithId<CheckpointRow>> {
  const lines = row.lc_memory?.lines ?? [];
  const { _id, thread_id, checkpoint_ns, checkpoint_id, type } = row;
  const writes = db.collection<WriteRow>(names.writes);
  for await (const write of writes.find({ thread_id, checkpoint_ns, checkpoint_id })) {
    const value = new mongoose.mongo.Binary(cut(write.type, write.value, lines));
    await writes.updateOne({ _id: write._id }, { $set: { value } });
  }
  const checkpoint = new mongoose.mongo.Binary(cut(type, row.checkpoint, lines));
  await db
    .collection<CheckpointRow>(names.checkpoints)
    .updateOne(
      { _id, checkpoint: row.checkpoint },
      { $set: { checkpoint }, $unset: { lc_memory: 1 } },
    );
  return { ...row, checkpoint, lc_memory: undefined };
}

/** Takes memories that are not among `live` out of every checkpoint of a person. */
export async function cutStoredMemory(
  userId: string,
  tenantId: string | undefined,
  live: string[],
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
      'lc_memory.sources': { $elemMatch: { $nin: live } },
      $or: [
        ...owners.map((owner) => ({ checkpoint_ns: { $regex: `^${owner}` } })),
        { lc_owner: { $in: owners } },
      ],
    });
    for await (const row of rows) await cutCheckpointMemory(db, names, row);
  }
}
