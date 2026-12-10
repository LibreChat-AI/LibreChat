import { logger } from '@librechat/data-schemas';
import type {
  SkillLearningMode,
  SkillRevisionActor,
  SkillLearningHoldReason,
} from 'librechat-data-provider';
import type { SkillRevisionMethods, ISkillRevisionPreImage } from '@librechat/data-schemas';
import { getSafeErrorMetadata } from '~/utils/errors';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The storage steps of the write protocol, supplied by the caller. */
export type SkillRevisionDeps = Pick<
  SkillRevisionMethods,
  | 'createPendingSkillRevision'
  | 'commitSkillRevision'
  | 'discardSkillRevision'
  | 'trimSkillRevisions'
  | 'countAutomaticSkillRevisions'
>;

/** The storage step that queues an edit for the author instead of writing it. */
export type SkillSuggestionDeps = Pick<SkillRevisionMethods, 'createSkillSuggestion'>;

/** Who is writing, and from where: stored on the revision so the owner can trace an edit. */
export interface SkillRevisionContext {
  actor: SkillRevisionActor;
  /** Who caused or approved the write. */
  userId: string;
  /** The skill's learning mode at the time of the write. */
  mode: SkillLearningMode;
  conversationId?: string;
  messageId?: string;
  agentId?: string;
  reason?: string;
  /** Why an edit in `automatic` mode was held for review first. */
  held?: SkillLearningHoldReason;
  /** Whether an agent edit applied without review or after a person approved it. */
  verdict?: 'automatic' | 'review';
}

/** The outcome of a compare-and-swap write, as `updateSkill` reports it. */
export type SkillWriteOutcome =
  | { status: 'updated'; skill: { version: number } }
  | { status: 'conflict' }
  | { status: 'not_found' };

/**
 * Records the pre-image of a skill write around the write itself.
 *
 * A pending row holding the pre-image is inserted first, then `write` runs, then the row is
 * committed under the version the write produced, or discarded when the write did not happen
 * (conflict, not found, or an error). Committed rows beyond `maxPerSkill` are then trimmed.
 *
 * Keying the commit by the produced version means that when two writers start from the same
 * version, the one that wins the compare-and-swap owns the committed row and the loser's pending
 * row is discarded. A crash between steps leaves a pending row, which listings ignore and the TTL
 * removes.
 *
 * `skill` is the document the caller already holds at the version `write` expects, so recording
 * costs no read. A failure to insert the pending row throws and the write does not run. A failure
 * to commit or trim after a successful write is logged and leaves the write's outcome alone.
 *
 * Returns `write`'s result unchanged and rethrows its error.
 */
export async function withSkillRevision<R extends SkillWriteOutcome>(
  deps: SkillRevisionDeps,
  params: {
    skill: {
      _id: string;
      author: string;
      tenantId?: string;
      version: number;
      name: string;
      description: string;
      body: string;
      frontmatter?: Record<string, unknown>;
      alwaysApply?: boolean;
    };
    context: SkillRevisionContext;
    revisions: { retentionDays: number; maxPerSkill: number };
  },
  write: () => Promise<R>,
): Promise<R> {
  const { skill, context, revisions } = params;
  const skillId = skill._id;

  const { attemptId } = await deps.createPendingSkillRevision({
    skillId,
    author: skill.author,
    tenantId: skill.tenantId,
    fromVersion: skill.version,
    preImage: {
      name: skill.name,
      description: skill.description,
      body: skill.body,
      frontmatter: skill.frontmatter,
      alwaysApply: skill.alwaysApply,
    },
    actor: context.actor,
    userId: context.userId,
    mode: context.mode,
    conversationId: context.conversationId,
    messageId: context.messageId,
    agentId: context.agentId,
    reason: context.reason,
    held: context.held,
    verdict: context.verdict,
    expiresAt: new Date(Date.now() + revisions.retentionDays * DAY_MS),
  });

  /** A row that cannot be discarded now expires with its TTL, so this never fails the caller. */
  const discard = async () => {
    try {
      await deps.discardSkillRevision({ skillId, attemptId });
    } catch (error) {
      logger.warn('[withSkillRevision] Failed to discard a pending revision', {
        skillId,
        ...getSafeErrorMetadata(error),
      });
    }
  };

  let outcome: R;
  try {
    outcome = await write();
  } catch (error) {
    await discard();
    throw error;
  }
  if (outcome.status !== 'updated') {
    await discard();
    return outcome;
  }

  try {
    const committed = await deps.commitSkillRevision({
      skillId,
      attemptId,
      toVersion: outcome.skill.version,
    });
    if (!committed) {
      logger.warn('[withSkillRevision] A revision could not be committed', {
        skillId,
        toVersion: outcome.skill.version,
      });
      await discard();
      return outcome;
    }
  } catch (error) {
    logger.error('[withSkillRevision] Failed to commit a revision after the write', {
      skillId,
      toVersion: outcome.skill.version,
      ...getSafeErrorMetadata(error),
    });
    return outcome;
  }

  try {
    await deps.trimSkillRevisions({ skillId, keep: revisions.maxPerSkill });
  } catch (error) {
    logger.warn('[withSkillRevision] Failed to trim revisions', {
      skillId,
      ...getSafeErrorMetadata(error),
    });
  }
  return outcome;
}

/**
 * Queues an edit for the skill's author without writing the skill. The row keeps the skill as it
 * stands (`fromVersion`, `skill`) and what approving would write (`proposed`); approving later is
 * a compare-and-swap against `fromVersion`, so a suggestion the skill outgrew is discarded
 * instead of applied. A skill holds at most `maxPerSkill` open suggestions; beyond that the new
 * one is refused (`full`), so queued edits the author has not seen are never dropped.
 */
export async function storeSkillSuggestion(
  deps: SkillSuggestionDeps,
  params: {
    skill: {
      _id: string;
      author: string;
      tenantId?: string;
      version: number;
      name: string;
      description: string;
      body: string;
      frontmatter?: Record<string, unknown>;
      alwaysApply?: boolean;
    };
    proposed: ISkillRevisionPreImage;
    context: SkillRevisionContext & { held: SkillLearningHoldReason };
    revisions: { retentionDays: number; maxPerSkill: number };
  },
): Promise<{ id: string } | { full: true }> {
  const { skill, proposed, context, revisions } = params;
  return deps.createSkillSuggestion({
    skillId: skill._id,
    author: skill.author,
    tenantId: skill.tenantId,
    fromVersion: skill.version,
    preImage: {
      name: skill.name,
      description: skill.description,
      body: skill.body,
      frontmatter: skill.frontmatter,
      alwaysApply: skill.alwaysApply,
    },
    proposed,
    userId: context.userId,
    mode: context.mode,
    conversationId: context.conversationId,
    messageId: context.messageId,
    agentId: context.agentId,
    reason: context.reason,
    held: context.held,
    expiresAt: new Date(Date.now() + revisions.retentionDays * DAY_MS),
    maxPerSkill: revisions.maxPerSkill,
  });
}
