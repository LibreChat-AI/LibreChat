import mongoose, { Schema, Document, Types } from 'mongoose';
import { tenantStorage } from '~/config/tenantContext';

// @ts-ignore
export interface ITransaction extends Document {
  insightsAgentId?: string;
  user: Types.ObjectId;
  conversationId?: string;
  tokenType: 'prompt' | 'completion' | 'credits';
  model?: string;
  context?: string;
  valueKey?: string;
  rate?: number;
  rawAmount?: number;
  tokenValue?: number;
  inputTokens?: number;
  writeTokens?: number;
  /** Subset of `writeTokens` written to the 1-hour cache */
  write1hTokens?: number;
  /** Subset of `writeTokens` written to the 12-hour cache */
  write12hTokens?: number;
  readTokens?: number;
  messageId?: string;
  createdAt?: Date;
  updatedAt?: Date;
  tenantId?: string;
  /** The API key whose run spent the tokens. Absent for spend no key caused. */
  keyId?: string;
}

const transactionSchema: Schema<ITransaction> = new Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
      required: true,
    },
    conversationId: {
      type: String,
      ref: 'Conversation',
      index: true,
    },
    tokenType: {
      type: String,
      enum: ['prompt', 'completion', 'credits'],
      required: true,
    },
    model: {
      type: String,
      index: true,
    },
    context: {
      type: String,
    },
    valueKey: {
      type: String,
    },
    insightsAgentId: { type: String, select: false },
    rate: Number,
    rawAmount: Number,
    tokenValue: Number,
    inputTokens: { type: Number },
    writeTokens: { type: Number },
    write1hTokens: { type: Number },
    write12hTokens: { type: Number },
    readTokens: { type: Number },
    messageId: { type: String },
    tenantId: {
      type: String,
      index: true,
    },
    keyId: { type: String },
  },
  {
    timestamps: true,
  },
);

transactionSchema.index(
  { tenantId: 1, insightsAgentId: 1, createdAt: 1 },
  { name: 'insights_root_period' },
);
transactionSchema.index({ messageId: 1, conversationId: 1 }, { name: 'insights_reply_usage' });

// Bounded candidate pages for owner-scoped session inspection.
transactionSchema.index({ user: 1, tenantId: 1, conversationId: 1, _id: -1 });
/** Insights reads a deployment's spend over a time window. */
transactionSchema.index({ tenantId: 1, createdAt: -1 });
/** Spend per API key over a time window. */
transactionSchema.index(
  { tenantId: 1, keyId: 1, createdAt: -1 },
  { partialFilterExpression: { keyId: { $exists: true } } },
);

type SpendDoc = Pick<ITransaction, 'keyId' | 'tokenType' | 'rawAmount'>;

/**
 * Spend inside an API key's run names the key, and adds to the run's token totals. The run
 * routes put the key in the request context, so every writer of the run, however deep, is
 * covered without passing it along.
 */
function stampKey(doc: SpendDoc): void {
  const { keyId, keySpend } = tenantStorage.getStore() ?? {};
  if (!keyId) return;
  doc.keyId ??= keyId;
  if (!keySpend || doc.keyId !== keyId) return;
  const tokens = Math.abs(doc.rawAmount ?? 0);
  if (doc.tokenType === 'prompt') keySpend.inputTokens += tokens;
  else if (doc.tokenType === 'completion') keySpend.outputTokens += tokens;
}

transactionSchema.pre('save', function () {
  if (this.isNew) stampKey(this);
});

transactionSchema.pre('insertMany', function (docs: SpendDoc[]) {
  if (!Array.isArray(docs)) return;
  for (const doc of docs) {
    if (doc != null) stampKey(doc);
  }
});

export default transactionSchema;
