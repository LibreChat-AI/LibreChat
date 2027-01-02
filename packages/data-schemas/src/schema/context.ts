import { Schema } from 'mongoose';

/**
 * One turn context source state (`IContextEntry`). Shared by the message schema (announced
 * changes, segment anchor) and the conversation schema (first segment anchor).
 */
export const contextEntrySchema: Schema = new Schema(
  {
    key: { type: String, required: true },
    value: { type: String, default: null },
    sources: { type: [String], default: undefined },
  },
  { _id: false },
);
