import type { Model } from 'mongoose';
import type { IProcessPresence } from '~/types';
import processPresenceSchema from '~/schema/processPresence';

export function createProcessPresenceModel(
  mongoose: typeof import('mongoose'),
): Model<IProcessPresence> {
  return (
    mongoose.models.ProcessPresence ||
    mongoose.model<IProcessPresence>('ProcessPresence', processPresenceSchema)
  );
}
