import { logger } from '@librechat/data-schemas';
import { Constants } from 'librechat-data-provider';
import type { PrimeInvokedSkillsResult } from '../skillFiles';
import { extractInvokedSkillsFromPayload } from '../run';
import { getSafeErrorMetadata } from '~/utils/errors';

/** The stored fields the branch walk reads. */
export interface BranchSkillMessage {
  messageId?: string | null;
  parentMessageId?: string | null;
  isCreatedByUser?: boolean | null;
  content?: unknown;
}

/** Only the fields `collectBranchSkillNames` reads, so a long thread's text is never loaded. */
export const BRANCH_SKILL_SELECT =
  'messageId parentMessageId isCreatedByUser content.type content.tool_call.name content.tool_call.args';

export type GetBranchSkillMessages = (
  filter: { conversationId: string; user: string },
  select: string,
) => Promise<BranchSkillMessage[] | null | undefined>;

type SkillPayload = Array<{ role: string; content: unknown }>;

export type PrimeResumeSkills = (
  payload: SkillPayload,
  skillNames: readonly string[],
) => Promise<Pick<PrimeInvokedSkillsResult, 'initialSessions'> | undefined>;

/**
 * Names of the skills the assistant invoked on the branch that ends at `leafId`. Only the
 * parent chain is walked, so a skill loaded on a sibling branch is never included.
 */
export function collectBranchSkillNames(
  messages: readonly BranchSkillMessage[],
  leafId?: string | null,
): string[] {
  const byId = new Map<string, BranchSkillMessage>();
  for (const message of messages) {
    if (message.messageId && !byId.has(message.messageId)) {
      byId.set(message.messageId, message);
    }
  }
  const names = new Set<string>();
  const visited = new Set<string>();
  let id = leafId;
  while (id && id !== Constants.NO_PARENT && !visited.has(id)) {
    visited.add(id);
    const message = byId.get(id);
    if (!message) {
      break;
    }
    if (message.isCreatedByUser !== true) {
      for (const name of extractInvokedSkillsFromPayload([
        { role: 'assistant', content: message.content },
      ])) {
        names.add(name);
      }
    }
    id = message.parentMessageId;
  }
  return [...names];
}

/** Reads the conversation's stored tool calls and returns the skills invoked on the branch. */
export async function loadBranchSkillNames(
  input: { conversationId: string; userId: string; leafId?: string | null },
  getMessages: GetBranchSkillMessages,
): Promise<string[]> {
  if (!input.leafId || input.leafId === Constants.NO_PARENT) {
    return [];
  }
  const messages = await getMessages(
    { conversationId: input.conversationId, user: input.userId },
    BRANCH_SKILL_SELECT,
  );
  return collectBranchSkillNames(messages ?? [], input.leafId);
}

/**
 * Starts `loadBranchSkillNames` so the read overlaps the run rebuild. The returned promise
 * is marked handled, so a failure before `primeResumeSkills` awaits it is not reported as an
 * unhandled rejection; awaiting it still rejects.
 */
export function startBranchSkillRead(
  input: Parameters<typeof loadBranchSkillNames>[0],
  getMessages: GetBranchSkillMessages,
): Promise<string[]> {
  const read = loadBranchSkillNames(input, getMessages);
  read.catch(() => undefined);
  return read;
}

/**
 * Primes the skill files a resumed run needs: those invoked in the paused reply (`seedContent`)
 * and those invoked earlier on its branch. A failed history read leaves the paused reply's
 * skills primed. Access is checked by `prime` against the user's current skill access, so a
 * skill whose access was revoked since it was loaded is not restored.
 */
export async function primeResumeSkills(input: {
  seedContent: readonly unknown[];
  branchSkillNames: Promise<string[]>;
  prime: PrimeResumeSkills;
}): Promise<PrimeInvokedSkillsResult['initialSessions']> {
  let skillNames: string[] = [];
  try {
    skillNames = await input.branchSkillNames;
  } catch (error) {
    logger.warn(
      '[primeResumeSkills] Failed to read the skills invoked earlier on the branch',
      getSafeErrorMetadata(error),
    );
  }
  const payload: SkillPayload =
    input.seedContent.length > 0 ? [{ role: 'assistant', content: [...input.seedContent] }] : [];
  if (payload.length === 0 && skillNames.length === 0) {
    return undefined;
  }
  const primed = await input.prime(payload, skillNames);
  return primed?.initialSessions;
}

/** What a resume hands `beginResumeSkillPriming`, as the controller holds it. */
export interface ResumeSkillPrimingInput {
  conversationId: string;
  user?: { id?: string } | null;
  /** The paused turn's user message; its parent chain is the branch to read. */
  leafId?: string | null;
  /** The run's priming hook; absent when skills are not enabled for the run. */
  prime?: PrimeResumeSkills;
  getMessages: GetBranchSkillMessages;
}

/**
 * Starts a resume's skill priming. The branch read begins now so it overlaps the run rebuild,
 * and `prime(seedContent)` later returns the rebuilt graph's skill sessions. Without a priming
 * hook nothing is read or primed; without a user the paused reply's skills are still primed.
 */
export function beginResumeSkillPriming(input: ResumeSkillPrimingInput): {
  prime: (seedContent: unknown) => Promise<PrimeInvokedSkillsResult['initialSessions']>;
} {
  const prime = input.prime;
  if (typeof prime !== 'function') {
    return { prime: async () => undefined };
  }
  const userId = input.user?.id;
  const branchSkillNames = userId
    ? startBranchSkillRead(
        { conversationId: input.conversationId, userId, leafId: input.leafId },
        input.getMessages,
      )
    : Promise.resolve([]);
  return {
    prime: (seedContent) =>
      primeResumeSkills({
        seedContent: Array.isArray(seedContent) ? seedContent : [],
        branchSkillNames,
        prime,
      }),
  };
}
