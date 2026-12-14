import { Schema } from 'mongoose';

const evidenceSchema = new Schema(
  {
    claim: { type: String, required: true },
    sources: { type: [String], required: true, default: [] },
  },
  { _id: false },
);

const verificationSchema = new Schema(
  {
    status: {
      type: String,
      enum: ['corroborated', 'mixed', 'uncorroborated'],
      required: true,
    },
    evidence: { type: [evidenceSchema], required: true, default: [] },
    assumptions: { type: [String], required: true, default: [] },
  },
  { _id: false },
);

const personaCardSchema: Schema = new Schema(
  {
    personaId: { type: String, required: true, unique: true },
    missionPlanId: { type: String, ref: 'MissionPlan', default: null },
    tenantId: { type: String, required: true },
    ownerId: { type: String, required: true },
    handle: { type: String, required: true },
    name: { type: String, required: true },
    age: { type: Number, required: true },
    occupation: { type: String, required: true },
    location: { type: String, required: true },
    interests: { type: [String], required: true },
    avoids: { type: [String], required: true },
    engagement_archetype: { type: String, required: true },
    active_hours: { type: String, required: true },
    vibe: { type: String, required: true },
    details: { type: Schema.Types.Mixed, required: true, default: null },
    verification: { type: verificationSchema, required: true },
    version: { type: Number, required: true, default: 1, min: 1 },
    idempotencyKey: { type: String },
    deletedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
    collection: 'persona_cards',
  },
);

personaCardSchema.index({ tenantId: 1, ownerId: 1, missionPlanId: 1, updatedAt: -1 });
personaCardSchema.index(
  { tenantId: 1, ownerId: 1, missionPlanId: 1, handle: 1, deletedAt: 1 },
  { unique: true },
);
personaCardSchema.index(
  { tenantId: 1, ownerId: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);

export default personaCardSchema;
