import { Schema, Document, Types } from 'mongoose';

export interface IConversationTag extends Document {
  tag?: string;
  user?: string;
  description?: string;
  count?: number;
  retentionChat?: Types.ObjectId;
  retentionRevision?: number;
  position?: number;
  tenantId?: string;
}

const conversationTag: Schema<IConversationTag> = new Schema<IConversationTag>(
  {
    tag: {
      type: String,
      index: true,
    },
    user: {
      type: String,
      index: true,
    },
    description: {
      type: String,
      index: true,
    },
    count: {
      type: Number,
      default: 0,
    },
    retentionChat: { type: Schema.Types.ObjectId, select: false },
    retentionRevision: { type: Number, select: false },
    position: {
      type: Number,
      default: 0,
      index: true,
    },
    tenantId: {
      type: String,
      index: true,
    },
  },
  { timestamps: true },
);

// Create a compound index on tag and user with unique constraint.
conversationTag.index({ tag: 1, user: 1, tenantId: 1 }, { unique: true });

export default conversationTag;
