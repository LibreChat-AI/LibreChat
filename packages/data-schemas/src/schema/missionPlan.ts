import { Schema } from 'mongoose';

const missionPlanSchema: Schema = new Schema(
  {
    missionPlanId: { type: String, required: true, unique: true },
    tenantId: { type: String, required: true },
    ownerId: { type: String, required: true },
    title: { type: String, required: true },
    endGoal: { type: String, required: true },
    contentMarkdown: { type: String, required: true },
    status: {
      type: String,
      enum: ['draft', 'approved', 'archived'],
      default: 'draft',
      required: true,
    },
    version: { type: Number, required: true, default: 1, min: 1 },
    idempotencyKey: { type: String },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'mission_plans',
  },
);

missionPlanSchema.index({ tenantId: 1, ownerId: 1, status: 1, updatedAt: -1 });
missionPlanSchema.index(
  { tenantId: 1, ownerId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);

export default missionPlanSchema;
