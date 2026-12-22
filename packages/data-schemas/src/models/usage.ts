import { Schema } from 'mongoose';
import { usageKinds } from 'librechat-data-provider';
import type { UsageKind } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import { applyTenantIsolation } from './plugins/tenantIsolation';

interface Row {
  tenantId: string | null;
  kind: UsageKind;
  itemId: string;
  day: Date;
  actor: string;
  uses: number;
  failed: number;
  lastUsed: Date;
  expiresAt: Date;
}

const schema = new Schema<Row>({
  tenantId: String,
  kind: { type: String, enum: usageKinds, required: true },
  itemId: { type: String, required: true },
  day: { type: Date, required: true },
  actor: { type: String, required: true },
  uses: { type: Number, required: true },
  failed: { type: Number, required: true },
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
  retentionDays: number;
  windows?: Map<string, { first: Date; last: Date }>;
}

// One deployment marker per tenant. No item or account identity is retained.
const coverage = new Schema<Coverage>({
  tenantId: { type: String, unique: true },
  since: { type: Date, required: true },
  retentionDays: { type: Number, required: true },
  windows: { type: Map, of: new Schema({ first: Date, last: Date }, { _id: false }) },
});

export function createUsageCoverageModel(mongoose: typeof import('mongoose')): Model<Coverage> {
  applyTenantIsolation(coverage);
  return mongoose.models.UsageCoverage ?? mongoose.model<Coverage>('UsageCoverage', coverage);
}
