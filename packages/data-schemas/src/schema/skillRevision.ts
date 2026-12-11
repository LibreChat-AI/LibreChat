import { Schema } from 'mongoose';
import {
  skillLearningModes,
  skillRevisionActors,
  skillLearningHoldReasons,
} from 'librechat-data-provider';
import type { ISkillRevisionDocument } from '~/types/skillRevision';

/** The longest `reason` a row keeps. */
export const SKILL_REVISION_REASON_MAX_LENGTH = 500;

/** The longest `title` a row keeps. */
export const SKILL_REVISION_TITLE_MAX_LENGTH = 80;

const preImageSchema = new Schema(
  {
    name: { type: String, required: true },
    description: { type: String, required: true },
    body: { type: String, default: '' },
    frontmatter: { type: Schema.Types.Mixed },
    alwaysApply: { type: Boolean },
  },
  { _id: false, minimize: false },
);

const skillRevisionSchema: Schema<ISkillRevisionDocument> = new Schema<ISkillRevisionDocument>(
  {
    skillId: { type: Schema.Types.ObjectId, ref: 'Skill', required: true },
    attemptId: { type: String, required: true },
    fromVersion: { type: Number, required: true, min: 1 },
    /** Set when the row commits, to the version the write produced. */
    toVersion: { type: Number },
    status: {
      type: String,
      enum: ['pending', 'committed', 'suggested', 'applying'],
      default: 'pending',
      required: true,
    },
    tenantId: { type: String },
    author: { type: Schema.Types.ObjectId, required: true },
    preImage: { type: preImageSchema, required: true },
    /** On a `suggested` row, the skill fields the edit would write. */
    proposed: { type: preImageSchema },
    actor: { type: String, enum: skillRevisionActors, required: true },
    userId: { type: Schema.Types.ObjectId },
    conversationId: { type: String },
    messageId: { type: String },
    agentId: { type: String },
    mode: { type: String, enum: skillLearningModes, required: true },
    reason: { type: String, maxlength: SKILL_REVISION_REASON_MAX_LENGTH },
    /** The agent's short name for the change, shown in place of the date. */
    title: { type: String, maxlength: SKILL_REVISION_TITLE_MAX_LENGTH },
    held: { type: String, enum: skillLearningHoldReasons },
    verdict: { type: String, enum: ['automatic', 'review'] },
    claimedAt: { type: Date },
    /** Who claimed a suggestion to approve it; the commit, or the recovery of a lost commit,
     *  credits the row to them. */
    approvedBy: { type: Schema.Types.ObjectId },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true, minimize: false },
);

/** One row per write attempt. */
skillRevisionSchema.index({ skillId: 1, attemptId: 1 }, { unique: true });
/**
 * One write produces each version of a skill, so at most one committed row describes it. Pending
 * rows are left out: racing writers all start from the same version, and only the one that wins
 * the compare-and-swap gets a `toVersion`.
 */
skillRevisionSchema.index(
  { skillId: 1, toVersion: -1 },
  { unique: true, partialFilterExpression: { status: 'committed' } },
);
/** Listings and trims read one skill's committed or suggested rows. */
skillRevisionSchema.index({ skillId: 1, status: 1, createdAt: -1 });
skillRevisionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
/** Erasing a user finds their rows without scanning the collection. */
skillRevisionSchema.index(
  { userId: 1 },
  { partialFilterExpression: { userId: { $exists: true } } },
);

export default skillRevisionSchema;
