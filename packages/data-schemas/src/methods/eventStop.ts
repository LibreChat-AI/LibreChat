import { Schema } from 'mongoose';
import type { Connection } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { tenantPartitionFilter } from '~/models/plugins/tenantIsolation';
import { createChannelIndexGate } from './channelIndexes';
import { runAsSystem } from '~/config/tenantContext';

interface Receipt {
  _id: string;
  connection: string;
  tenantId?: string;
  cutoff: number;
  expiresAt: Date;
  applied?: boolean;
}

export interface EventStops {
  record: (
    connection: Pick<Connection, 'id' | 'tenantId'>,
    key: string,
    cutoff: number,
    expiresAt: Date,
  ) => Promise<{ cutoff: number; applied: boolean }>;
  applied: (connection: Pick<Connection, 'id' | 'tenantId'>, key: string) => Promise<void>;
}

export function createEventStops(mongoose: typeof import('mongoose')): EventStops {
  const existing = mongoose.models.AgentEventStop as Model<Receipt> | undefined;
  const schema = new Schema<Receipt>(
    {
      _id: { type: String, required: true },
      connection: { type: String, required: true },
      tenantId: String,
      cutoff: { type: Number, required: true },
      expiresAt: { type: Date, required: true, expires: 0 },
      applied: Boolean,
    },
    { versionKey: false },
  );
  const Model = existing ?? mongoose.model<Receipt>('AgentEventStop', schema);
  const indexed = createChannelIndexGate(() => [Model]);
  const scope = (connection: Pick<Connection, 'id' | 'tenantId'>, key: string) => ({
    _id: key,
    connection: connection.id,
    ...(connection.tenantId
      ? { tenantId: connection.tenantId }
      : tenantPartitionFilter('Event Stop receipt')),
  });
  return {
    record: (connection, key, cutoff, expiresAt) =>
      runAsSystem(async () => {
        await indexed();
        const filter = scope(connection, key);
        const insert = { cutoff, expiresAt };
        const options = { new: true, projection: { cutoff: 1, applied: 1 } };
        let row: Pick<Receipt, 'cutoff' | 'applied'> | null;
        try {
          row = await Model.findOneAndUpdate(
            filter,
            { $setOnInsert: insert },
            {
              ...options,
              upsert: true,
            },
          ).lean<Pick<Receipt, 'cutoff' | 'applied'>>();
        } catch (error) {
          if ((error as { code?: number }).code !== 11000) throw error;
          // Concurrent upserts of a tenantless receipt can race on the unique _id.
          row = await Model.findOne(filter, options.projection).lean<
            Pick<Receipt, 'cutoff' | 'applied'>
          >();
          if (row == null) throw error;
        }
        if (row == null) throw new Error('Stop receipt was not recorded');
        return { cutoff: row.cutoff, applied: row.applied === true };
      }),
    applied: (connection, key) =>
      runAsSystem(async () => {
        const result = await Model.updateOne(scope(connection, key), { $set: { applied: true } });
        if (result.matchedCount !== 1) throw new Error('Stop receipt was not found');
      }),
  };
}
