import { resolveSkillLearningConfig } from 'librechat-data-provider';
import type {
  SkillLearningMode,
  TSkillLearningConfig,
  SkillLearningHoldReason,
  ResolvedSkillLearningConfig,
} from 'librechat-data-provider';
import type { TurnCaller } from '~/agents/scope';
import { CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME } from '~/agents/tools';
import { SKILL_FILE_PREFIX } from '~/agents/skills';

/** Tools that can write a skill when their path is under `skills/`. */
export const WRITE_TOOLS: readonly string[] = [CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME];
export const WRITE_TOOL_SET: ReadonlySet<string> = new Set(WRITE_TOOLS);
const SKILL_MD = 'SKILL.md';
const DAY_MS = 24 * 60 * 60 * 1000;
export const OBJECT_ID: RegExp = /^[0-9a-f]{24}$/i;

/**
 * Hold reasons an automatic-mode `SKILL.md` edit is queued for the author for, so the turn goes
 * on. The others (`collaborator`, `unresolved`, `file`) still stop for a person: the editor is
 * not the author, the target could not be checked, or the write is not a targeted edit.
 */
const SUGGESTED_REASONS: ReadonlySet<SkillLearningHoldReason> = new Set([
  'unused',
  'always_apply',
  'shared',
  'tainted',
  'subagent',
  'turn_cap',
  'daily_cap',
  'frontmatter',
  'growth',
]);

/** Whether an edit held for `reason` is stored as a suggestion instead of paused or refused. */
export function isSuggestedReason(reason: SkillLearningHoldReason): boolean {
  return SUGGESTED_REASONS.has(reason);
}

/** Why a skill write was held for review; stable codes the card and Settings can show. */
export type SkillLearningReason = 'review' | 'required' | SkillLearningHoldReason;

/** Effective mode of a stored setting under the admin config. `off` keeps today's behavior. */
export function effectiveLearningMode(
  stored: SkillLearningMode | null | undefined,
  config: ResolvedSkillLearningConfig,
): SkillLearningMode {
  if (!config.enabled) {
    return 'off';
  }
  const mode: SkillLearningMode = stored ?? 'off';
  /** The admin's review requirement reviews every model edit, whatever the author chose. */
  if (config.requireReviewForModelEdits) {
    return 'review';
  }
  if (mode === 'automatic' && config.maxMode === 'review') {
    return 'review';
  }
  return mode;
}

/** Name of the skill a `skills/{name}/...` path writes, or `undefined` for any other path. */
export function skillNameFromPath(path: unknown): string | undefined {
  if (typeof path !== 'string' || !path.startsWith(SKILL_FILE_PREFIX)) {
    return undefined;
  }
  const name = path.slice(SKILL_FILE_PREFIX.length).split('/')[0];
  return name || undefined;
}

export function isSkillMdPath(path: unknown, name: string): boolean {
  return path === `${SKILL_FILE_PREFIX}${name}/${SKILL_MD}`;
}

export function readConfig(req?: TurnCaller): ResolvedSkillLearningConfig {
  const skills = req?.config?.endpoints?.agents?.skills as
    | { learning?: TSkillLearningConfig }
    | undefined;
  return resolveSkillLearningConfig(skills?.learning);
}

/** Start of the daily cap's window. */
export function automaticCapSince(now: number = Date.now()): Date {
  return new Date(now - DAY_MS);
}
