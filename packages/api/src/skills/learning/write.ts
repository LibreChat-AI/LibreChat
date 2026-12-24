import yaml from 'js-yaml';
import { isDeepStrictEqual } from 'node:util';
import { logger } from '@librechat/data-schemas';
import type {
  SkillLearningMode,
  TSkillLearningStamp,
  SkillLearningHoldReason,
  ResolvedSkillLearningConfig,
} from 'librechat-data-provider';
import type { SkillLearningState, SkillLearningTarget, SkillWriteOrigin } from './state';
import type { ServerRequest } from '~/types';
import { effectiveLearningMode, readConfig } from './mode';
import { getSkillLearningState, release } from './state';
import { foreignSkill } from './provenance';

/** Limits a write the hook let through unreviewed must still meet, checked on the fresh row. */
export interface AutomaticWriteCheck {
  /** Frontmatter blocks of the stored and the new `SKILL.md`; `null` when there is none. */
  before: { block: string | null; body: string };
  after: { block: string | null; body: string };
  /** Committed automatic edits of the skill in the last day. */
  countToday: () => Promise<number>;
}

export type SkillWriteAuthorization =
  | { ok: true; mode: SkillLearningMode; reviewed: false }
  | {
      ok: true;
      mode: SkillLearningMode;
      reviewed: true;
      /** The write applies without review; the handler must still pass `checkAutomaticWrite`. */
      automatic: boolean;
      /** The edit is stored for the author to approve; the handler must not write the skill. */
      suggest: boolean;
      /** Why an automatic-mode write was held, recorded on its revision. */
      held?: SkillLearningHoldReason;
      origin: SkillWriteOrigin;
      revisions: ResolvedSkillLearningConfig['revisions'];
    }
  | { ok: false; error: string };

/**
 * Handler-side authority for a model write to a skill, run after any approval. A write to a
 * skill whose effective mode is not `off` must carry a hook verdict for this call that names the
 * same skill; anything else (a hook that errored or never ran, a route without the gate, an
 * edited or retargeted approval) is refused. An unreviewed verdict holds only while the skill is
 * still in `automatic` mode.
 */
export function authorizeSkillWrite({
  req,
  toolCallId,
  name,
  skill,
}: {
  req?: ServerRequest;
  toolCallId: string;
  name: string;
  /** The skill the handler resolved, or `null` when the write creates a new one. */
  skill: SkillLearningTarget | null;
}): SkillWriteAuthorization {
  const state = getSkillLearningState(req);
  const config = state?.config ?? readConfig(req);
  if (!config.enabled) {
    return { ok: true, mode: 'off', reviewed: false };
  }
  /** A new skill has no stored mode; only the admin's review requirement can gate it. */
  let mode: SkillLearningMode = config.requireReviewForModelEdits ? 'review' : 'off';
  if (skill) {
    mode = effectiveLearningMode(skill.learning, config);
  }
  if (mode === 'off') {
    return { ok: true, mode, reviewed: false };
  }
  const entry = state?.ledger.get(toolCallId);
  const id = skill?._id.toString();
  /** A review taken when no skill of that name existed covers the caller's own skill created
   *  since, as when one approved batch creates a skill and then writes its files. */
  const created =
    entry?.ids?.size === 0 && skill?.author != null && skill.author.toString() === req?.user?.id;
  const matches =
    entry != null &&
    entry.name === name &&
    (entry.ids == null || id == null || created || entry.ids.has(id));
  if (!matches) {
    /** No gate on this route (an API such as Chat Completions): a retry can never be reviewed. */
    if (!state) {
      return {
        ok: false,
        error: `Changes to skill "${name}" need review, which this conversation cannot ask for. Do not retry; tell the user to change the skill from its page.`,
      };
    }
    return {
      ok: false,
      error: `Changes to skill "${name}" need review, and this call was not reviewed. Retry the edit so it can be reviewed.`,
    };
  }
  const automatic = entry.verdict === 'automatic';
  /** Content from outside can arrive between the hook and this write; it voids the verdict. */
  const stale =
    automatic &&
    (mode !== 'automatic' || state?.taint != null || (req != null && foreignSkill(req)));
  if (stale) {
    release(state as SkillLearningState, toolCallId);
    state?.ledger.delete(toolCallId);
    return {
      ok: false,
      error: `Skill "${name}" can no longer change without review in this conversation. Retry the edit so it can be reviewed.`,
    };
  }
  const suggest = entry.verdict === 'suggest';
  /** A queued edit belongs to a skill in `automatic` mode; once it left that, review it afresh. */
  if (suggest && mode !== 'automatic') {
    state?.ledger.delete(toolCallId);
    return {
      ok: false,
      error: `Skill "${name}" can no longer queue changes in this conversation. Retry the edit so it can be reviewed.`,
    };
  }
  const held =
    !automatic && mode === 'automatic' && entry.reason !== 'review' && entry.reason !== 'required'
      ? entry.reason
      : undefined;
  return {
    ok: true,
    mode,
    reviewed: true,
    automatic,
    suggest,
    ...(held != null && { held }),
    origin: { ...state?.origin, ...(entry.agentId != null && { agentId: entry.agentId }) },
    revisions: config.revisions,
  };
}

/**
 * The limits an unreviewed write must meet on the stored row, after the hook let it through:
 * the frontmatter reads the same as data (which pins the name, the description and every
 * privilege field), the body grows by at most `maxGrowthChars`, and the skill is under its daily
 * cap. Comments and formatting are not compared or counted, so the caller must store the
 * frontmatter text it already has, not the edited one. A failed check gives back the turn's slot
 * and refuses with text the model can act on.
 */
export async function checkAutomaticWrite({
  req,
  toolCallId,
  name,
  check,
}: {
  req?: ServerRequest;
  toolCallId: string;
  name: string;
  check: AutomaticWriteCheck;
}): Promise<{ ok: true } | { ok: false; reason: SkillLearningHoldReason; error: string }> {
  const state = getSkillLearningState(req);
  const config = state?.config ?? readConfig(req);
  const refuse = (reason: SkillLearningHoldReason, error: string) => {
    if (state) {
      release(state, toolCallId);
    }
    logger.info('[skillLearning] skill_learning_held', { reason, stage: 'handler' });
    return { ok: false as const, reason, error };
  };
  if (!sameFrontmatter(check.before.block, check.after.block)) {
    return refuse(
      'frontmatter',
      `Automatic edits to skill "${name}" may change only the body below the frontmatter. Keep the frontmatter exactly as it is.`,
    );
  }
  if (check.after.body.length - check.before.body.length > config.maxGrowthChars) {
    return refuse(
      'growth',
      `Automatic edits to skill "${name}" may add at most ${config.maxGrowthChars} characters. Make a smaller, targeted change.`,
    );
  }
  let today: number;
  try {
    today = await check.countToday();
  } catch {
    return refuse('unresolved', `Skill "${name}" could not be checked. Try again later.`);
  }
  if (today >= config.maxAutomaticEditsPerSkillPerDay) {
    return refuse(
      'daily_cap',
      `Skill "${name}" already took its automatic edits for today. Do not retry; tell the user the change can be made by hand.`,
    );
  }
  return { ok: true };
}

/**
 * Whether two frontmatter blocks say the same thing. Byte equality first; otherwise both are
 * parsed and compared as data, so a body edit to a skill whose stored YAML is formatted
 * differently from the writer's output (quoting, spacing, key case, which the parser ignores)
 * is not mistaken for a field change.
 */
function sameFrontmatter(before: string | null, after: string | null): boolean {
  if (before === after) {
    return true;
  }
  if (before == null || after == null) {
    return false;
  }
  try {
    const a = foldKeys(yaml.load(before));
    const b = foldKeys(yaml.load(after));
    return a !== undefined && b !== undefined && isDeepStrictEqual(a, b);
  } catch {
    return false;
  }
}

/** A mapping's top-level keys in lower case, as the skill parser reads them; `undefined` when two
 *  keys fold to the same one, which is then treated as a change. */
function foldKeys(value: unknown): unknown {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return value;
  }
  const folded: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(folded, lower)) {
      return undefined;
    }
    folded[lower] = entry;
  }
  return folded;
}

/** The structured audit line of an applied learning write. Carries no content. */
export function logSkillLearningApplied(
  stamp: TSkillLearningStamp,
  origin: SkillWriteOrigin,
): void {
  logger.info(
    stamp.verdict === 'suggested'
      ? '[skillLearning] skill_learning_suggested'
      : '[skillLearning] skill_learning_applied',
    {
      skillId: stamp.skillId,
      fromVersion: stamp.fromVersion,
      ...(stamp.verdict !== 'suggested' && { toVersion: stamp.toVersion }),
      mode: stamp.mode,
      verdict: stamp.verdict,
      ...(stamp.held != null && { held: stamp.held }),
      conversationId: origin.conversationId,
      agentId: origin.agentId,
    },
  );
}
