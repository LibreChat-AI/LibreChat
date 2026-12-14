import { Schema } from 'mongoose';
import { isValidMemoryKey, MEMORY_KEY_ERROR_MESSAGE } from 'librechat-data-provider';
import type { IMemoryEntry } from '~/types/memory';

export { isValidMemoryKey };

const MemoryEntrySchema: Schema<IMemoryEntry> = new Schema({
  userId: {
    type: Schema.Types.ObjectId,
    ref: 'User',
    index: true,
    required: true,
  },
  key: {
    type: String,
    required: true,
    validate: {
      validator: isValidMemoryKey,
      message: MEMORY_KEY_ERROR_MESSAGE,
    },
  },
  value: {
    type: String,
    required: true,
  },
  /** Agent partition; null/absent = shared personal pool */
  agentId: {
    type: String,
    default: undefined,
  },
  tokenCount: {
    type: Number,
    default: 0,
  },
  updated_at: {
    type: Date,
    default: Date.now,
  },
  tenantId: {
    type: String,
    index: true,
  },
});

MemoryEntrySchema.index({ userId: 1, agentId: 1, key: 1 });

export default MemoryEntrySchema;
