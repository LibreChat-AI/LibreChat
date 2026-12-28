import { Schema } from 'mongoose';
import { usageKinds } from 'librechat-data-provider';
import type { UsageKind, ToolCause, ToolDoubt, ToolFault } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

/** Tools are stored beside the items people share, but are not listed with them. A `call` row counts
 *  the calls of one tool by one agent for everyone together, so it names no person. */
export type StoredKind = UsageKind | 'tool' | 'call';

/** Counters that only some rows have. */
type Extra = Exclude<ToolCause, 'failed'> | ToolFault | ToolDoubt | 'rated';

interface Row extends Partial<Record<Extra, number>> {
  tenantId: string | null;
  kind: StoredKind;
  itemId: string;
  day: Date;
  /** Empty on a `call` row. */
  actor: string;
  uses: number;
  failed: number;
  lastUsed: Date;
  expiresAt: Date;
}

const schema = new Schema<Row>({
  tenantId: String,
  kind: { type: String, enum: [...usageKinds, 'tool', 'call'], required: true },
  itemId: { type: String, required: true },
  day: { type: Date, required: true },
  actor: { type: String, default: '' },
  uses: { type: Number, required: true },
  failed: { type: Number, required: true },
  timeout: Number,
  empty: Number,
  unstarted: Number,
  exit: Number,
  auth: Number,
  denied: Number,
  rate: Number,
  network: Number,
  input: Number,
  busy: Number,
  space: Number,
  other: Number,
  rated: Number,
  cut_off: Number,
  nothing_relevant: Number,
  wrong_target: Number,
  lastUsed: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
});

schema.index({ tenantId: 1, kind: 1, itemId: 1, day: 1, actor: 1 }, { unique: true });
schema.index({ tenantId: 1, day: 1, kind: 1, itemId: 1 });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export function createUsageModel(mongoose: typeof import('mongoose')): Model<Row> {
  applyTenantIsolation(schema);
  return mongoose.models.ItemUsage ?? mongoose.model<Row>('ItemUsage', schema);
}

interface Coverage {
  tenantId: string | null;
  since: Date;
  /** Tools were first counted later than the other kinds. */
  tools?: Date;
  /** The calls of each agent were first counted later still. */
  calls?: Date;
  retentionDays: number;
  windows?: Map<string, { first: Date; last: Date }>;
}

// One deployment marker per tenant. No item or account identity is retained.
const coverage = new Schema<Coverage>({
  tenantId: { type: String, unique: true },
  since: { type: Date, required: true },
  tools: Date,
  calls: Date,
  retentionDays: { type: Number, required: true },
  windows: { type: Map, of: new Schema({ first: Date, last: Date }, { _id: false }) },
});

export function createUsageCoverageModel(mongoose: typeof import('mongoose')): Model<Coverage> {
  applyTenantIsolation(coverage);
  return mongoose.models.UsageCoverage ?? mongoose.model<Coverage>('UsageCoverage', coverage);
}
