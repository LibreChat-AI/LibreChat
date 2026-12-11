import type {
  SkillLearningMode,
  SkillRevisionActor,
  SkillLearningHoldReason,
} from 'librechat-data-provider';
import type { Document, Types } from 'mongoose';

/**
 * `pending` rows are an attempt in flight: listings ignore them and the TTL removes strays.
 * `suggested` rows are an edit held for the author: the skill was not written, and `proposed`
 * holds what approving would write.
 */
/** `applying` is a suggestion one approval has claimed; no other approval or dismissal can take it. */
export type SkillRevisionStatus = 'pending' | 'committed' | 'suggested' | 'applying';

/** The skill fields a revision preserves: what restoring it writes back. */
export interface ISkillRevisionPreImage {
  name: string;
  description: string;
  body: string;
  frontmatter?: Record<string, unknown>;
  alwaysApply?: boolean;
}

/**
 * One recorded edit to a skill. The row keeps the skill as it stood before the edit (`preImage`,
 * at `fromVersion`); `toVersion` is the version the edit produced and is set when the row commits.
 */
export interface ISkillRevision {
  skillId: Types.ObjectId;
  /** Names one write attempt; unique per skill. */
  attemptId: string;
  fromVersion: number;
  toVersion?: number;
  status: SkillRevisionStatus;
  tenantId?: string;
  /** The skill's author, kept so the row stays attributable after the skill changes hands. */
  author: Types.ObjectId;
  preImage: ISkillRevisionPreImage;
  /** A `suggested` row's content: the fields an approval writes. */
  proposed?: ISkillRevisionPreImage;
  actor: SkillRevisionActor;
  /** Who caused or approved the write. Unset when that account is erased. */
  userId?: Types.ObjectId;
  conversationId?: string;
  messageId?: string;
  agentId?: string;
  /** The skill's learning mode when the write happened. */
  mode: SkillLearningMode;
  reason?: string;
  /** The agent's short name for the change. */
  title?: string;
  /** Why an edit in `automatic` mode was held for review; absent when it applied on its own. */
  held?: SkillLearningHoldReason;
  /** `automatic`: an agent edit applied without review. `review`: a person approved it. Rows
   *  from before this field existed carry neither. */
  verdict?: 'automatic' | 'review';
  /** When an approval claimed the suggestion; a claim older than the lease is open again. */
  claimedAt?: Date;
  /** Who claimed the suggestion to approve it. */
  approvedBy?: Types.ObjectId;
  /** The TTL index removes the row once this passes. */
  expiresAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ISkillRevisionDocument extends ISkillRevision, Document {}

/** A committed revision without its content, as a listing returns it. */
export interface SkillRevisionSummary {
  id: string;
  skillId: string;
  fromVersion: number;
  toVersion: number;
  actor: SkillRevisionActor;
  mode: SkillLearningMode;
  userId?: string;
  conversationId?: string;
  messageId?: string;
  agentId?: string;
  reason?: string;
  /** The agent's short name for the change. */
  title?: string;
  held?: SkillLearningHoldReason;
  createdAt: Date;
}

/** A committed revision with the content it preserves. */
export interface SkillRevisionRecord extends SkillRevisionSummary {
  preImage: ISkillRevisionPreImage;
}

/** A suggestion without its content, as a listing returns it. */
export interface SkillSuggestionSummary {
  id: string;
  skillId: string;
  fromVersion: number;
  userId?: string;
  conversationId?: string;
  messageId?: string;
  agentId?: string;
  reason?: string;
  /** The agent's short name for the change. */
  title?: string;
  held?: SkillLearningHoldReason;
  createdAt: Date;
}

/** A suggestion with the skill as it stood and the fields approving it would write. */
export interface SkillSuggestionRecord extends SkillSuggestionSummary {
  /** Written with the approval's skill update, so a commit that failed can be recovered. */
  attemptId: string;
  author: string;
  tenantId?: string;
  preImage: ISkillRevisionPreImage;
  proposed: ISkillRevisionPreImage;
}
