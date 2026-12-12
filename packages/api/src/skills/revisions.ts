import { logger } from '@librechat/data-schemas';
import type {
  SkillRevisionMethods,
  ISkillRevisionPreImage,
  SkillSuggestionOutcome,
} from '@librechat/data-schemas';
import type {
  SkillLearningMode,
  SkillRevisionActor,
  SkillLearningHoldReason,
} from 'librechat-data-provider';
import { getSafeErrorMetadata } from '~/utils/errors';

const DAY_MS = 24 * 60 * 60 * 1000;

/** The storage steps of the write protocol, supplied by the caller. */
export type SkillRevisionDeps = Pick<
  SkillRevisionMethods,
  | 'createPendingSkillRevision'
  | 'commitSkillRevision'
  | 'recoverSkillRevision'
  | 'discardSkillRevision'
  | 'trimSkillRevisions'
  | 'countAutomaticSkillRevisions'
>;

/**
 * Commits the revision of the write that produced the skill's current version, when a crash or a
 * failed commit left it pending. Costs one indexed read when there is nothing to recover.
 *
 * A write that will replace the skill's attempt id passes `strict`: a failure then throws, so the
 * write does not run and the only reference to the pending row survives. A read swallows it and
 * leaves the row for the next attempt.
 */
export async function recoverSkillRevision(
  deps: Pick<SkillRevisionMethods, 'recoverSkillRevision'>,
  skill: { _id: { toString(): string }; revisionAttempt?: string | null },
  strict = false,
): Promise<void> {
  if (!skill.revisionAttempt) {
    return;
  }
  const skillId = skill._id.toString();
  try {
    if (await deps.recoverSkillRevision({ skillId, attemptId: skill.revisionAttempt })) {
      logger.warn('[recoverSkillRevision] Committed a revision its write left pending', {
        skillId,
      });
    }
  } catch (error) {
    if (strict) {
      throw error;
    }
    logger.warn('[recoverSkillRevision] Failed to recover a pending revision', {
      skillId,
      ...getSafeErrorMetadata(error),
    });
  }
}

/** The longest title a revision keeps, the stored limit. */
export const SKILL_EDIT_TITLE_MAX_LENGTH = 80;

/**
 * The agent's short name for a skill edit, read from its tool call. The model writes it, so it is
 * untrusted text: anything but a string is dropped, line breaks, control and format characters
 * (bidi overrides among them) become spaces, runs of whitespace collapse, and the result is cut
 * to the stored limit without splitting a character. Nothing left means no title.
 */
export function skillEditTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const flat = raw
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= SKILL_EDIT_TITLE_MAX_LENGTH) {
    return flat || undefined;
  }
  let cut = '';
  for (const char of flat) {
    if (cut.length + char.length > SKILL_EDIT_TITLE_MAX_LENGTH - 1) {
      break;
    }
    cut += char;
  }
  return `${cut.trimEnd()}\u2026`;
}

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
  /** The agent's short name for the change, already checked by `skillEditTitle`. */
  title?: string;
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
 * `write` receives the row's attempt id and must store it on the skill in the same update
 * (`revisionAttempt`). That makes the skill itself the proof that the write landed: a crash or a
 * failed commit between the write and the commit leaves a pending row that the next recorded
 * write, or the next listing of the skill's history or suggestions, commits
 * (`recoverSkillRevision`). No transaction is needed, since every step is a single-document write.
 *
 * Keying the commit by the produced version means that when two writers start from the same
 * version, the one that wins the compare-and-swap owns the committed row and the loser's pending
 * row is discarded. A crash between steps leaves a pending row, which listings ignore and the TTL
 * removes unless a later reader recovers it.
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
      /** The attempt that wrote this version; recovered first if its commit never ran. */
      revisionAttempt?: string | null;
    };
    context: SkillRevisionContext;
    revisions: { retentionDays: number; maxPerSkill: number };
  },
  write: (attemptId: string) => Promise<R>,
): Promise<R> {
  const { skill, context, revisions } = params;
  const skillId = skill._id;
  /** Before this write replaces the skill's attempt id, the previous one gets its record; if it
   *  cannot, the write does not run, as when the pending row cannot be inserted. */
  await recoverSkillRevision(deps, skill, true);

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
    title: context.title,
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
    outcome = await write(attemptId);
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
): Promise<SkillSuggestionOutcome> {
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
    title: context.title,
    held: context.held,
    expiresAt: new Date(Date.now() + revisions.retentionDays * DAY_MS),
    maxPerSkill: revisions.maxPerSkill,
  });
}
