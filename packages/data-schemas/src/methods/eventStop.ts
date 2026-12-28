import { Schema } from 'mongoose';
import type { Connection } from 'librechat-data-provider';
import type { Model, QueryOptions } from 'mongoose';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from './channelIndexes';
import { runAsSystem } from '~/config/tenantContext';

type Scope = Pick<Connection, 'id' | 'tenantId'>;

interface Receipt {
  _id: string;
  connection: string;
  tenantId?: string;
  item?: string;
  cutoff: number;
  expiresAt: Date;
  applied?: boolean;
}

export interface EventStops {
  record: (
    connection: Scope,
    key: string,
    item: string,
    cutoff: number,
    expiresAt: Date,
  ) => Promise<{ cutoff: number; applied: boolean }>;
  /** Whether an unexpired receipt covers the event, even before Stop is applied. */
  covers: (connection: Scope, item: string, occurredAt: number) => Promise<boolean>;
  /** Latest active signed Stop on this item that covers the original event, if any. */
  cutoff: (connection: Scope, item: string, occurredAt: number) => Promise<number | undefined>;
  applied: (connection: Scope, key: string) => Promise<void>;
}

export function createEventStopModel(mongoose: typeof import('mongoose')): Model<Receipt> {
  const existing = mongoose.models.AgentEventStop as Model<Receipt> | undefined;
  const schema = new Schema<Receipt>(
    {
      _id: { type: String, required: true },
      connection: { type: String, required: true },
      tenantId: String,
      item: String,
      cutoff: { type: Number, required: true },
      expiresAt: { type: Date, required: true, expires: 0 },
      applied: Boolean,
    },
    { versionKey: false },
  );
  schema.index({ connection: 1, item: 1, tenantId: 1, cutoff: 1, expiresAt: 1 });
  return existing ?? mongoose.model<Receipt>('AgentEventStop', schema);
}

export function createEventStops(mongoose: typeof import('mongoose')): EventStops {
  const Model = createEventStopModel(mongoose);
  const indexed = createChannelIndexGate(() => [Model]);
  const scope = (connection: Scope) => ({
    connection: connection.id,
    ...(connection.tenantId
      ? { tenantId: connection.tenantId }
      : tenantPartitionFilter('Event Stop receipt')),
  });
  return {
    record: (connection, key, item, cutoff, expiresAt) =>
      runAsSystem(async () => {
        await indexed();
        const filter = { ...scope(connection), _id: key };
        const insert = { cutoff, expiresAt };
        const options = {
          returnDocument: 'after',
          projection: { cutoff: 1, applied: 1 },
        } satisfies QueryOptions;
        let row: Pick<Receipt, 'cutoff' | 'applied'> | null;
        try {
          row = await Model.findOneAndUpdate(
            filter,
            { $set: { item }, $setOnInsert: insert },
            {
              ...options,
              upsert: true,
            },
          ).lean<Pick<Receipt, 'cutoff' | 'applied'>>();
        } catch (error) {
          if ((error as { code?: number }).code !== 11000) throw error;
          // Concurrent upserts of a tenantless receipt can race on the unique _id.
          row = await Model.findOneAndUpdate(filter, { $set: { item } }, options).lean<
            Pick<Receipt, 'cutoff' | 'applied'>
          >();
          if (row == null) throw error;
        }
        if (row == null) throw new Error('Stop receipt was not recorded');
        return { cutoff: row.cutoff, applied: row.applied === true };
      }),
    covers: (connection, item, occurredAt) =>
      runAsSystem(async () => {
        await indexed();
        const receipt = await Model.exists({
          ...scope(connection),
          item,
          cutoff: { $gte: occurredAt },
          expiresAt: { $gt: new Date() },
        }).read('primary');
        return receipt != null;
      }),
    cutoff: (connection, item, occurredAt) =>
      runAsSystem(async () => {
        await indexed();
        const receipt = await Model.findOne(
          {
            ...scope(connection),
            item,
            cutoff: { $gte: occurredAt },
            expiresAt: { $gt: new Date() },
          },
          { cutoff: 1, _id: 0 },
        )
          .sort({ cutoff: -1 })
          .read('primary')
          .lean<Pick<Receipt, 'cutoff'>>();
        return receipt?.cutoff;
      }),
    applied: (connection, key) =>
      runAsSystem(async () => {
        const result = await Model.updateOne(
          { ...scope(connection), _id: key },
          { $set: { applied: true } },
        );
        if (result.matchedCount !== 1) throw new Error('Stop receipt was not found');
      }),
  };
}
