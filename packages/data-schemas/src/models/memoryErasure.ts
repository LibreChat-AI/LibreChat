import type { Model } from 'mongoose';
import type { IMemoryErasure } from '~/types/memory';
import memoryErasureSchema from '~/schema/memoryErasure';

export function createMemoryErasureModel(
  mongoose: typeof import('mongoose'),
): Model<IMemoryErasure> {
  return (
    mongoose.models.MemoryErasure ||
    mongoose.model<IMemoryErasure>('MemoryErasure', memoryErasureSchema)
  );
}
