import { randomUUID } from 'node:crypto';
import type {
  SkillLearningMode,
  SkillRevisionActor,
  SkillLearningHoldReason,
} from 'librechat-data-provider';
import type { Model, Types, QueryFilter } from 'mongoose';
import type {
  ISkillRevision,
  SkillRevisionRecord,
  SkillRevisionSummary,
  SkillSuggestionRecord,
  SkillSuggestionSummary,
  ISkillRevisionPreImage,
  ISkillRevisionDocument,
} from '~/types/skillRevision';
import {
  SKILL_REVISION_TITLE_MAX_LENGTH,
  SKILL_REVISION_REASON_MAX_LENGTH,
} from '~/schema/skillRevision';
import { isValidObjectIdString } from '~/utils/objectId';

/** The most rows a listing returns, and the default. */
const MAX_LIST_LIMIT = 100;

type RevisionRow = ISkillRevision & { _id: Types.ObjectId };

export type CreatePendingSkillRevisionInput = {
  skillId: string;
  /** The skill's author. */
  author: string;
  tenantId?: string;
  /** Version of the skill the pre-image was read at. */
  fromVersion: number;
  preImage: ISkillRevisionPreImage;
  actor: SkillRevisionActor;
  /** Who caused or approved the write. */
  userId: string;
  mode: SkillLearningMode;
  conversationId?: string;
  messageId?: string;
  agentId?: string;
  reason?: string;
  /** The agent's short name for the change; longer text is cut to the stored limit. */
  title?: string;
  /** Why an edit in `automatic` mode was held for review first. */
  held?: SkillLearningHoldReason;
  /** Whether the agent edit applied without review or after a person approved it. */
  verdict?: 'automatic' | 'review';
  /** When the TTL index may remove the row, whatever its status. */
  expiresAt: Date;
};

export type CreateSkillSuggestionInput = {
  skillId: string;
  /** The skill's author. */
  author: string;
  tenantId?: string;
  /** Version of the skill the suggestion was written against. */
  fromVersion: number;
  /** The skill at that version. */
  preImage: ISkillRevisionPreImage;
  /** The fields approving the suggestion writes. */
  proposed: ISkillRevisionPreImage;
  /** Who caused the edit. */
  userId: string;
  mode: SkillLearningMode;
  conversationId?: string;
  messageId?: string;
  agentId?: string;
  reason?: string;
  /** The agent's short name for the change; longer text is cut to the stored limit. */
  title?: string;
  /** Why the edit was queued instead of applied. */
  held: SkillLearningHoldReason;
  expiresAt: Date;
  /** Open suggestions a skill holds; beyond it new ones are refused. */
  maxPerSkill: number;
};

/** What storing a suggestion did. */
export type SkillSuggestionOutcome = { id: string } | { full: true } | { gone: true };

export interface SkillRevisionMethods {
  /**
   * Stores an edit held for the author. The skill is not written. A skill whose queue already
   * holds `maxPerSkill` open suggestions takes no more (`full`): suggestions the author has not
   * seen are never dropped for newer ones. A skill being deleted takes none (`gone`).
   */
  createSkillSuggestion: (input: CreateSkillSuggestionInput) => Promise<SkillSuggestionOutcome>;
  /** A skill's suggestions without their content, newest first. */
  listSkillSuggestions: (params: { skillId: string }) => Promise<SkillSuggestionSummary[]>;
  getSkillSuggestion: (params: {
    skillId: string;
    suggestionId: string;
  }) => Promise<SkillSuggestionRecord | null>;
  /**
   * Takes a suggestion for one approval: it leaves the queue (`applying`) so a second approval or
   * a dismissal cannot take it too. `null` when it is gone or another approval holds it.
   */
  claimSkillSuggestion: (params: {
    skillId: string;
    suggestionId: string;
    /** Who approves it, stored with the claim so a commit that recovery makes credits them. */
    approverId?: string;
    /**
     * Retention of the revision the approval would record, set with the claim, so a row that
     * recovery commits before the approval's own commit keeps it too.
     */
    expiresAt?: Date;
  }) => Promise<(SkillSuggestionRecord & { claim: Date }) | null>;
  /**
   * Ends a claim that did not commit: back to the queue, or deleted when `discard` is set. Only
   * the holder of `claim` can end it, so an approval that outlived its lease cannot touch a
   * later one's claim.
   */
  releaseSkillSuggestion: (params: {
    skillId: string;
    suggestionId: string;
    claim: Date;
    discard: boolean;
  }) => Promise<void>;
  /**
   * Turns a claimed suggestion into the committed record of the version its write produced,
   * credited to the approver. `false` when the claim is gone or the version already has a
   * committed row.
   */
  commitSkillSuggestion: (params: {
    skillId: string;
    suggestionId: string;
    /** The claim this approval holds. */
    claim: Date;
    toVersion: number;
    userId: string;
    /** Retention of the revision the approval records, counted from now. */
    expiresAt: Date;
  }) => Promise<boolean>;
  /** Dismisses a suggestion. `false` when there is none. */
  deleteSkillSuggestion: (params: { skillId: string; suggestionId: string }) => Promise<boolean>;
  /** Inserts the pre-image of a write about to run. Pending rows are invisible to every read. */
  createPendingSkillRevision: (
    input: CreatePendingSkillRevisionInput,
  ) => Promise<{ id: string; attemptId: string }>;
  /**
   * Turns a pending row into the committed record of the version its write produced. `false` when
   * there is nothing to commit (the row expired or was discarded) or another committed row already
   * describes `toVersion`.
   */
  commitSkillRevision: (params: {
    skillId: string;
    attemptId: string;
    toVersion: number;
  }) => Promise<boolean>;
  /**
   * Commits the row of a write that landed but whose commit never ran (a crash, or a failed
   * commit). `attemptId` must come from the skill's `revisionAttempt`, which the write itself set,
   * so the row's write is known to have produced `fromVersion + 1`. A pending row or a claimed
   * suggestion is committed; anything else is left alone. `true` when a row was recovered.
   */
  recoverSkillRevision: (params: { skillId: string; attemptId: string }) => Promise<boolean>;
  /** Drops a pending row whose write did not happen. A committed row is never touched. */
  discardSkillRevision: (params: { skillId: string; attemptId: string }) => Promise<void>;
  /**
   * Deletes committed rows beyond the newest `keep` by version, except automatic edits of the
   * last day, which the daily cap counts. Resolves to how many went.
   */
  trimSkillRevisions: (params: { skillId: string; keep: number }) => Promise<number>;
  /** Committed rows without their content, newest first. `before` pages by `toVersion`. */
  listSkillRevisions: (params: {
    skillId: string;
    limit?: number;
    before?: number;
  }) => Promise<SkillRevisionSummary[]>;
  getSkillRevision: (params: {
    skillId: string;
    revisionId: string;
  }) => Promise<SkillRevisionRecord | null>;
  deleteSkillRevision: (params: { skillId: string; revisionId: string }) => Promise<boolean>;
  /**
   * Agent edits a skill took without review since `since`, the automatic edits the daily cap
   * counts. A pending row counts too: it is written before the skill update, so a concurrent edit
   * that already sees the new skill version also sees the row, and the cap holds exactly.
   */
  countAutomaticSkillRevisions: (params: { skillId: string; since: Date }) => Promise<number>;
  /** Removes every row of a skill, whatever its status. Part of deleting the skill. */
  deleteSkillRevisionsBySkill: (skillId: string) => Promise<number>;
  /**
   * Erasure: unsets the user on every row that names them. Rows of skills they solely owned go
   * with the skill, through its cleanup; the rest stay as history without the account.
   */
  scrubSkillRevisionUser: (userId: string) => Promise<number>;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How long an approval holds a claimed suggestion. A claim left behind by a crashed request is
 * open to approval, dismissal and listing again once this passes; one approval takes seconds.
 */
const CLAIM_LEASE_MS = 10 * 60 * 1000;

/** Suggestions waiting for the author: queued, or claimed by an approval that never settled. */
function openSuggestion(now: number = Date.now()): QueryFilter<ISkillRevisionDocument> {
  return {
    $or: [
      { status: 'suggested' },
      { status: 'applying', claimedAt: { $lt: new Date(now - CLAIM_LEASE_MS) } },
    ],
  };
}

/** A committed agent edit that applied without review, as the daily cap counts it. */
function isAutomatic(row: Pick<RevisionRow, 'actor' | 'verdict'>): boolean {
  return row.actor === 'agent' && row.verdict === 'automatic';
}

function isDuplicateKeyError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 11000;
}

function toSummary(row: RevisionRow): SkillRevisionSummary {
  const summary: SkillRevisionSummary = {
    id: row._id.toString(),
    skillId: row.skillId.toString(),
    fromVersion: row.fromVersion,
    toVersion: row.toVersion as number,
    actor: row.actor,
    mode: row.mode,
    createdAt: row.createdAt as Date,
  };
  if (row.userId) summary.userId = row.userId.toString();
  if (row.conversationId) summary.conversationId = row.conversationId;
  if (row.messageId) summary.messageId = row.messageId;
  if (row.agentId) summary.agentId = row.agentId;
  if (row.reason) summary.reason = row.reason;
  if (row.title) summary.title = row.title;
  if (row.held) summary.held = row.held;
  return summary;
}

function toSuggestionSummary(row: RevisionRow): SkillSuggestionSummary {
  const summary: SkillSuggestionSummary = {
    id: row._id.toString(),
    skillId: row.skillId.toString(),
    fromVersion: row.fromVersion,
    createdAt: row.createdAt as Date,
  };
  if (row.userId) summary.userId = row.userId.toString();
  if (row.conversationId) summary.conversationId = row.conversationId;
  if (row.messageId) summary.messageId = row.messageId;
  if (row.agentId) summary.agentId = row.agentId;
  if (row.reason) summary.reason = row.reason;
  if (row.title) summary.title = row.title;
  if (row.held) summary.held = row.held;
  return summary;
}

export function createSkillRevisionMethods(
  mongoose: typeof import('mongoose'),
): SkillRevisionMethods {
  const { ObjectId } = mongoose.Types;
  const model = () => mongoose.models.SkillRevision as Model<ISkillRevisionDocument>;

  async function createPendingSkillRevision(input: CreatePendingSkillRevisionInput) {
    const attemptId = randomUUID();
    const row = await model().create({
      skillId: new ObjectId(input.skillId),
      attemptId,
      fromVersion: input.fromVersion,
      status: 'pending',
      tenantId: input.tenantId,
      author: new ObjectId(input.author),
      preImage: input.preImage,
      actor: input.actor,
      userId: new ObjectId(input.userId),
      conversationId: input.conversationId,
      messageId: input.messageId,
      agentId: input.agentId,
      mode: input.mode,
      reason: input.reason?.slice(0, SKILL_REVISION_REASON_MAX_LENGTH),
      title: input.title?.slice(0, SKILL_REVISION_TITLE_MAX_LENGTH),
      held: input.held,
      verdict: input.verdict,
      expiresAt: input.expiresAt,
    });
    return { id: String(row._id), attemptId };
  }

  async function createSkillSuggestion(
    input: CreateSkillSuggestionInput,
  ): Promise<SkillSuggestionOutcome> {
    const skillId = new ObjectId(input.skillId);
    /** Abandoned claims are open again, so they count; a live approval's row does not. */
    const open = await model().countDocuments({ skillId, ...openSuggestion() });
    if (open >= Math.max(1, input.maxPerSkill)) {
      return { full: true };
    }
    const row = await model().create({
      skillId,
      attemptId: randomUUID(),
      fromVersion: input.fromVersion,
      status: 'suggested',
      tenantId: input.tenantId,
      author: new ObjectId(input.author),
      preImage: input.preImage,
      proposed: input.proposed,
      actor: 'agent',
      userId: new ObjectId(input.userId),
      conversationId: input.conversationId,
      messageId: input.messageId,
      agentId: input.agentId,
      mode: input.mode,
      reason: input.reason?.slice(0, SKILL_REVISION_REASON_MAX_LENGTH),
      title: input.title?.slice(0, SKILL_REVISION_TITLE_MAX_LENGTH),
      held: input.held,
      expiresAt: input.expiresAt,
    });
    /**
     * Concurrent suggestions can all pass the count above. The open rows are ordered oldest
     * first, and a row past the cap in that order is the newer one of a race: it removes itself,
     * so the cap holds and no queued suggestion is ever dropped for a newer one.
     */
    const kept = await model()
      .find({ skillId, ...openSuggestion() })
      .sort({ createdAt: 1, _id: 1 })
      .limit(Math.max(1, input.maxPerSkill))
      .select('_id')
      .lean();
    if (!kept.some((open) => open._id.equals(row._id))) {
      await model().deleteOne({ _id: row._id, skillId, status: 'suggested' });
      return { full: true };
    }
    /**
     * A deletion that started meanwhile may already have removed the skill's rows, and nothing
     * would clean this one up; checked after the insert so either side sees the other.
     */
    const live = await mongoose.models.Skill.exists({
      _id: skillId,
      deletingAt: { $exists: false },
    });
    if (!live) {
      await model().deleteOne({ _id: row._id, skillId, status: 'suggested' });
      return { gone: true };
    }
    return { id: String(row._id) };
  }

  async function listSkillSuggestions(params: {
    skillId: string;
  }): Promise<SkillSuggestionSummary[]> {
    if (!isValidObjectIdString(params.skillId)) return [];
    const rows = await model()
      .find({ skillId: new ObjectId(params.skillId), ...openSuggestion() })
      .sort({ createdAt: -1, _id: -1 })
      .limit(MAX_LIST_LIMIT)
      .select('-preImage -proposed')
      .lean();
    return (rows as unknown as RevisionRow[]).map(toSuggestionSummary);
  }

  function toSuggestionRecord(row: RevisionRow | null): SkillSuggestionRecord | null {
    if (!row?.proposed) return null;
    return {
      ...toSuggestionSummary(row),
      attemptId: row.attemptId,
      author: row.author.toString(),
      ...(row.tenantId != null && { tenantId: row.tenantId }),
      preImage: row.preImage,
      proposed: row.proposed,
    };
  }

  async function getSkillSuggestion(params: {
    skillId: string;
    suggestionId: string;
  }): Promise<SkillSuggestionRecord | null> {
    if (!isValidObjectIdString(params.skillId) || !isValidObjectIdString(params.suggestionId)) {
      return null;
    }
    const row = await model()
      .findOne({
        _id: new ObjectId(params.suggestionId),
        skillId: new ObjectId(params.skillId),
        ...openSuggestion(),
      })
      .lean();
    return toSuggestionRecord(row as RevisionRow | null);
  }

  async function claimSkillSuggestion(params: {
    skillId: string;
    suggestionId: string;
    /** Who approves it, so a recovered commit credits them too. */
    approverId?: string;
    expiresAt?: Date;
  }): Promise<(SkillSuggestionRecord & { claim: Date }) | null> {
    if (!isValidObjectIdString(params.skillId) || !isValidObjectIdString(params.suggestionId)) {
      return null;
    }
    const claim = new Date();
    const row = await model()
      .findOneAndUpdate(
        {
          _id: new ObjectId(params.suggestionId),
          skillId: new ObjectId(params.skillId),
          ...openSuggestion(claim.getTime()),
        },
        {
          $set: {
            status: 'applying',
            claimedAt: claim,
            ...(params.approverId != null &&
              isValidObjectIdString(params.approverId) && {
                approvedBy: new ObjectId(params.approverId),
              }),
            ...(params.expiresAt != null && { expiresAt: params.expiresAt }),
          },
        },
        { returnDocument: 'after' },
      )
      .lean();
    const record = toSuggestionRecord(row as RevisionRow | null);
    return record ? { ...record, claim } : null;
  }

  async function releaseSkillSuggestion(params: {
    skillId: string;
    suggestionId: string;
    claim: Date;
    discard: boolean;
  }): Promise<void> {
    if (!isValidObjectIdString(params.skillId) || !isValidObjectIdString(params.suggestionId)) {
      return;
    }
    const filter = {
      _id: new ObjectId(params.suggestionId),
      skillId: new ObjectId(params.skillId),
      status: 'applying' as const,
      claimedAt: params.claim,
    };
    if (params.discard) {
      await model().deleteOne(filter);
      return;
    }
    await model().updateOne(filter, { $set: { status: 'suggested' }, $unset: { approvedBy: '' } });
  }

  async function commitSkillSuggestion(params: {
    skillId: string;
    suggestionId: string;
    claim: Date;
    toVersion: number;
    userId: string;
    expiresAt: Date;
  }): Promise<boolean> {
    if (!isValidObjectIdString(params.skillId) || !isValidObjectIdString(params.suggestionId)) {
      return false;
    }
    const approver = new ObjectId(params.userId);
    const claimed: QueryFilter<ISkillRevisionDocument> = {
      _id: new ObjectId(params.suggestionId),
      skillId: new ObjectId(params.skillId),
      status: 'applying',
      claimedAt: params.claim,
    };
    const set: Partial<ISkillRevision> = {
      status: 'committed',
      toVersion: params.toVersion,
      userId: approver,
      expiresAt: params.expiresAt,
    };
    try {
      /** The edit came from its editor's conversation. Once someone else approves it, the row is
       *  credited to them, so the editor's conversation ids go, or History would show them as the
       *  approver's own. Each step matches the approver the claim stored, so an erasure that
       *  cleared it in between is kept: the row then commits credited to no one. */
      const same = await model().updateOne(
        { ...claimed, approvedBy: approver, userId: approver },
        { $set: set, $unset: { proposed: '', claimedAt: '', approvedBy: '' } },
      );
      if (same.modifiedCount === 1) {
        return true;
      }
      const other = await model().updateOne(
        { ...claimed, approvedBy: approver },
        {
          $set: set,
          $unset: {
            proposed: '',
            claimedAt: '',
            approvedBy: '',
            conversationId: '',
            messageId: '',
          },
        },
      );
      if (other.modifiedCount === 1) {
        return true;
      }
      const { userId: _erased, ...anonymous } = set;
      const erased = await model().updateOne(
        { ...claimed, approvedBy: null },
        {
          $set: anonymous,
          $unset: {
            proposed: '',
            claimedAt: '',
            userId: '',
            conversationId: '',
            messageId: '',
          },
        },
      );
      return erased.modifiedCount === 1;
    } catch (error) {
      if (isDuplicateKeyError(error)) return false;
      throw error;
    }
  }

  async function deleteSkillSuggestion(params: {
    skillId: string;
    suggestionId: string;
  }): Promise<boolean> {
    if (!isValidObjectIdString(params.skillId) || !isValidObjectIdString(params.suggestionId)) {
      return false;
    }
    const result = await model().deleteOne({
      _id: new ObjectId(params.suggestionId),
      skillId: new ObjectId(params.skillId),
      ...openSuggestion(),
    });
    return result.deletedCount === 1;
  }

  async function commitSkillRevision(params: {
    skillId: string;
    attemptId: string;
    toVersion: number;
  }): Promise<boolean> {
    try {
      const result = await model().updateOne(
        { skillId: new ObjectId(params.skillId), attemptId: params.attemptId, status: 'pending' },
        { $set: { status: 'committed', toVersion: params.toVersion } },
      );
      return result.modifiedCount === 1;
    } catch (error) {
      if (isDuplicateKeyError(error)) return false;
      throw error;
    }
  }

  async function recoverSkillRevision(params: {
    skillId: string;
    attemptId: string;
  }): Promise<boolean> {
    if (!isValidObjectIdString(params.skillId)) {
      return false;
    }
    const skillId = new ObjectId(params.skillId);
    const row = await model()
      .findOne({
        skillId,
        attemptId: params.attemptId,
        status: { $in: ['pending', 'applying'] },
      })
      .select('_id status fromVersion claimedAt userId approvedBy')
      .lean();
    if (row == null) {
      return false;
    }
    /** A claimed suggestion is credited to its approver, as its commit would have done, and
     *  loses the editor's conversation when that is someone else. */
    const approver = row.approvedBy;
    const other = approver != null && row.userId?.toString() !== approver.toString();
    try {
      /** Matched on the claim, approver and editor as read, so an erasure, release or new claim
       *  in between leaves the row for the next recovery instead of committing stale identities. */
      const result = await model().updateOne(
        {
          _id: row._id,
          skillId,
          status: row.status,
          fromVersion: row.fromVersion,
          claimedAt: row.claimedAt ?? null,
          approvedBy: row.approvedBy ?? null,
          userId: row.userId ?? null,
        },
        {
          $set: {
            status: 'committed',
            toVersion: row.fromVersion + 1,
            ...(approver != null && { userId: approver }),
          },
          $unset: {
            proposed: '',
            claimedAt: '',
            approvedBy: '',
            ...(other && { conversationId: '', messageId: '' }),
          },
        },
      );
      return result.modifiedCount === 1;
    } catch (error) {
      if (isDuplicateKeyError(error)) return false;
      throw error;
    }
  }

  async function discardSkillRevision(params: {
    skillId: string;
    attemptId: string;
  }): Promise<void> {
    await model().deleteOne({
      skillId: new ObjectId(params.skillId),
      attemptId: params.attemptId,
      status: 'pending',
    });
  }

  async function trimSkillRevisions(params: { skillId: string; keep: number }): Promise<number> {
    if (!Number.isInteger(params.keep) || params.keep < 1) {
      throw new RangeError('keep must be a positive integer');
    }
    const skillId = new ObjectId(params.skillId);
    /** Automatic edits of the last day stay, since the daily cap counts them. */
    const since = Date.now() - DAY_MS;
    const rows = await model()
      .find({ skillId, status: 'committed' })
      .sort({ toVersion: -1 })
      .select('_id actor verdict createdAt')
      .lean();
    const beyond = rows
      .slice(params.keep)
      .filter((row) => !(isAutomatic(row) && (row.createdAt?.getTime() ?? 0) >= since));
    if (beyond.length === 0) return 0;
    const result = await model().deleteMany({
      _id: { $in: beyond.map((row) => row._id) },
      skillId,
      status: 'committed',
    });
    return result.deletedCount;
  }

  async function listSkillRevisions(params: {
    skillId: string;
    limit?: number;
    before?: number;
  }): Promise<SkillRevisionSummary[]> {
    if (!isValidObjectIdString(params.skillId)) return [];
    const filter: QueryFilter<ISkillRevisionDocument> = {
      skillId: new ObjectId(params.skillId),
      status: 'committed',
    };
    if (params.before !== undefined) filter.toVersion = { $lt: params.before };
    const limit = Math.min(Math.max(1, params.limit ?? MAX_LIST_LIMIT), MAX_LIST_LIMIT);
    const rows = await model()
      .find(filter)
      .sort({ toVersion: -1 })
      .limit(limit)
      .select('-preImage')
      .lean();
    return (rows as unknown as RevisionRow[]).map(toSummary);
  }

  async function getSkillRevision(params: {
    skillId: string;
    revisionId: string;
  }): Promise<SkillRevisionRecord | null> {
    if (!isValidObjectIdString(params.skillId) || !isValidObjectIdString(params.revisionId)) {
      return null;
    }
    const row = (await model()
      .findOne({
        _id: new ObjectId(params.revisionId),
        skillId: new ObjectId(params.skillId),
        status: 'committed',
      })
      .lean()) as RevisionRow | null;
    return row ? { ...toSummary(row), preImage: row.preImage } : null;
  }

  async function deleteSkillRevision(params: {
    skillId: string;
    revisionId: string;
  }): Promise<boolean> {
    if (!isValidObjectIdString(params.skillId) || !isValidObjectIdString(params.revisionId)) {
      return false;
    }
    const result = await model().deleteOne({
      _id: new ObjectId(params.revisionId),
      skillId: new ObjectId(params.skillId),
      status: 'committed',
    });
    return result.deletedCount === 1;
  }

  async function countAutomaticSkillRevisions(params: {
    skillId: string;
    since: Date;
  }): Promise<number> {
    if (!isValidObjectIdString(params.skillId)) {
      return 0;
    }
    return model().countDocuments({
      skillId: new ObjectId(params.skillId),
      status: { $in: ['pending', 'committed'] },
      createdAt: { $gte: params.since },
      actor: 'agent',
      verdict: 'automatic',
    });
  }

  async function deleteSkillRevisionsBySkill(skillId: string): Promise<number> {
    if (!isValidObjectIdString(skillId)) return 0;
    const result = await model().deleteMany({ skillId: new ObjectId(skillId) });
    return result.deletedCount;
  }

  async function scrubSkillRevisionUser(userId: string): Promise<number> {
    if (!isValidObjectIdString(userId)) return 0;
    const id = new ObjectId(userId);
    /** An approval in flight names its approver too. It stays theirs and anonymous, so a recovered
     *  commit credits no one rather than falling back to the editor and their conversation. */
    const [own, approving] = await Promise.all([
      model().updateMany({ userId: id }, { $unset: { userId: '' } }),
      model().updateMany(
        { approvedBy: id },
        { $unset: { approvedBy: '', userId: '', conversationId: '', messageId: '' } },
      ),
    ]);
    return own.modifiedCount + approving.modifiedCount;
  }

  return {
    createSkillSuggestion,
    listSkillSuggestions,
    getSkillSuggestion,
    claimSkillSuggestion,
    releaseSkillSuggestion,
    commitSkillSuggestion,
    deleteSkillSuggestion,
    createPendingSkillRevision,
    commitSkillRevision,
    recoverSkillRevision,
    discardSkillRevision,
    trimSkillRevisions,
    listSkillRevisions,
    getSkillRevision,
    deleteSkillRevision,
    countAutomaticSkillRevisions,
    deleteSkillRevisionsBySkill,
    scrubSkillRevisionUser,
  };
}
