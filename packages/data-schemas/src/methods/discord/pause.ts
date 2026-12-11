import { Schema } from 'mongoose';
import type { Model } from 'mongoose';
import { createChannelIndexGate } from '../channelIndexes';

interface Pause {
  _id: string;
  until: Date;
}

/** Discord's unauthenticated global limit applies to the deployment's outbound IP. */
export function createDiscordWebhookPause(db: typeof import('mongoose')) {
  const schema = new Schema<Pause>(
    { _id: String, until: { type: Date, required: true } },
    { versionKey: false },
  );
  schema.index({ until: 1 }, { expireAfterSeconds: 0 });
  const model: Model<Pause> =
    db.models.DiscordWebhookPause ?? db.model<Pause>('DiscordWebhookPause', schema);
  const ready = createChannelIndexGate(() => [model]);
  const key = { _id: 'interaction-webhooks' };
  return {
    async read(now: Date): Promise<Date | null> {
      const row = await model
        .findOne({ ...key, until: { $gt: now } })
        .read('primary')
        .select('until')
        .lean();
      return row?.until ?? null;
    },
    async extend(until: Date): Promise<void> {
      await ready();
      try {
        await model.updateOne(
          key,
          { $max: { until } },
          { upsert: true, writeConcern: { w: 'majority', j: true } },
        );
      } catch (error) {
        if (!(error instanceof db.mongo.MongoServerError) || error.code !== 11000) throw error;
        await model.updateOne(
          key,
          { $max: { until } },
          { writeConcern: { w: 'majority', j: true } },
        );
      }
    },
  };
}
