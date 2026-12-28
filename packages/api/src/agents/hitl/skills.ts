import type { PrimeInvokedSkillsResult } from '../skillFiles';
import { extractInvokedSkillsFromPayload } from '../run';

type SkillPayload = Array<{ role: string; content: unknown }>;

export type PrimeResumeSkills = (
  payload: SkillPayload,
  skillNames: readonly string[],
) => Promise<Pick<PrimeInvokedSkillsResult, 'initialSessions'> | undefined>;

/**
 * The skills a turn primed from its branch history when it started, by name. A HITL pause
 * stores them on the job (`invokedSkills`) so the resume can prime them again without
 * reading the conversation.
 */
export function primedSkillNames(
  result?: Pick<PrimeInvokedSkillsResult, 'skills'> | null,
): string[] {
  return result?.skills ? [...result.skills.keys()] : [];
}

/**
 * Primes the skill files a resumed run needs: those invoked in the paused turn so far
 * (`seedContent`, which spans every segment of the turn) and those its branch had invoked
 * before it (`skillNames`, stored on the job at the pause). `prime` resolves each name against
 * the user's current skill access, so a skill whose access was revoked during the pause is
 * not restored. Without a priming hook (skills disabled for the run) nothing is primed.
 */
export async function primeResumeSkills(input: {
  seedContent: unknown;
  skillNames?: readonly string[] | null;
  prime?: PrimeResumeSkills | null;
}): Promise<PrimeInvokedSkillsResult['initialSessions']> {
  if (typeof input.prime !== 'function') {
    return undefined;
  }
  const seedContent = Array.isArray(input.seedContent) ? input.seedContent : [];
  /** Stored job metadata is read back from the job store, so only string names are kept. */
  const skillNames = Array.isArray(input.skillNames)
    ? [...new Set(input.skillNames.filter((name) => typeof name === 'string' && name !== ''))]
    : [];
  const payload: SkillPayload =
    seedContent.length > 0 ? [{ role: 'assistant', content: seedContent }] : [];
  if (payload.length === 0 && skillNames.length === 0) {
    return undefined;
  }
  // The paused turn already loaded these calls, just like the names saved on the job.
  const primed = await input.prime(
    [],
    [...new Set([...skillNames, ...extractInvokedSkillsFromPayload(payload)])],
  );
  return primed?.initialSessions;
}
