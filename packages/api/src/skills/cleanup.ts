import type { DeleteSkillCleanupStep, DeleteSkillResult } from '@librechat/data-schemas';

export type LegacySkillDeletionResult = DeleteSkillResult & {
  /** Durable deletion marked the skill deleted (`deletingAt`, `__deleted__<id>`), so it is hidden even before physical removal finishes. */
  skillHidden?: boolean;
  /** Finalization is turned off (`skillDeletion.finalizationEnabled !== true`), so cleanup waits by design. */
  cleanupDeferred?: true;
  blobCleanupManaged?: boolean;
};

const CLEANUP_STEPS: DeleteSkillCleanupStep[] = [
  'agent_allowlists',
  'skill_files',
  'upload_intents',
  'permissions',
  'skill_revisions',
  'marketplace_listing',
];

/**
 * Most cleanup steps are monotonic across idempotent attempts: one confirmed
 * success settles a transient failure. Upload intents are different because a
 * late writer can create one after an earlier pass, so the latest confirming
 * result decides whether that step is settled.
 */
export function mergeDeleteSkillResults(
  current: DeleteSkillResult,
  next: DeleteSkillResult,
): DeleteSkillResult {
  const confirmingAttempts = [current, next].filter((result) => result.skillAbsent);
  const failedCleanupSteps = CLEANUP_STEPS.filter((step) => {
    if (step === 'upload_intents') {
      // A late writer can introduce a new intent after an earlier clean pass.
      // Only a newer confirming pass may settle this non-monotonic step.
      return next.skillAbsent
        ? next.failedCleanupSteps.includes(step)
        : current.failedCleanupSteps.includes(step);
    }
    return confirmingAttempts.every((result) => result.failedCleanupSteps.includes(step));
  });
  const skillAbsent = confirmingAttempts.length > 0;

  return {
    deleted: current.deleted || next.deleted,
    skillAbsent,
    cleanupComplete: skillAbsent && failedCleanupSteps.length === 0,
    failedCleanupSteps,
  };
}

/** Retry an idempotent cascade once when the skill row is already gone. */
export async function deleteSkillWithRetry<T extends DeleteSkillResult>(
  deleteSkill: (id: string) => Promise<T>,
  id: string,
): Promise<T> {
  const result = await deleteSkill(id);
  if (!result.skillAbsent || result.cleanupComplete) {
    return result;
  }
  const retried = await deleteSkill(id);
  return { ...result, ...retried, ...mergeDeleteSkillResults(result, retried) };
}
