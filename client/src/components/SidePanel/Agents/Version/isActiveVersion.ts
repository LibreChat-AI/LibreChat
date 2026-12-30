import isEqual from 'lodash/isEqual';
import { sameAgentField, matchesAgentFields, agentVersionLists } from 'librechat-data-provider';
import type {
  AgentInstructionsPrompt,
  RestrictedAgentInstructionsPrompt,
} from 'librechat-data-provider';
import type { AgentState, VersionRecord } from './types';
import { isRestrictedInstructionsPrompt } from '../instructionsPromptUtils';

export const sameField = (
  key: string,
  left: Record<string, unknown>,
  right: Record<string, unknown>,
) => sameAgentField(key, left, right, isEqual);

/** Compares the linked-prompt field: source, `groupId`, and `selection`. A restricted
 * stub hides the linked group from this editor, so the client cannot deep-compare its
 * shape against the other side. Instead it trusts the server-computed `matchesCurrent`
 * flag the stub carries (set by comparing the raw, unredacted links server-side — see
 * `presentForEditor`/`presentVersionsForEditor`): a restricted stub matches only
 * another restricted stub whose `matchesCurrent` is `true`, and never matches a
 * visible link on either side, because a visible link's group is unknown to the
 * restricted side. Two visible links still compare by value. */
const instructionsPromptMatch = (
  versionPrompt: AgentInstructionsPrompt | RestrictedAgentInstructionsPrompt | null | undefined,
  currentPrompt: AgentInstructionsPrompt | RestrictedAgentInstructionsPrompt | null | undefined,
): boolean => {
  if (isRestrictedInstructionsPrompt(versionPrompt)) {
    return isRestrictedInstructionsPrompt(currentPrompt) && versionPrompt.matchesCurrent === true;
  }
  if (isRestrictedInstructionsPrompt(currentPrompt)) {
    return false;
  }
  return isEqual(versionPrompt ?? null, currentPrompt ?? null);
};

/** Compares two versions' linked-prompt fields directly, with no `currentAgent` to
 * resolve `matchesCurrent` against. A restricted stub on either side hides its group,
 * so two stubs never match here even if their `matchesCurrent` flags happen to agree —
 * that flag only says how each one compares to the current agent, not to each other. */
const instructionsPromptMatchStrict = (
  versionPrompt: AgentInstructionsPrompt | RestrictedAgentInstructionsPrompt | null | undefined,
  otherVersionPrompt:
    | AgentInstructionsPrompt
    | RestrictedAgentInstructionsPrompt
    | null
    | undefined,
): boolean => {
  if (
    isRestrictedInstructionsPrompt(versionPrompt) ||
    isRestrictedInstructionsPrompt(otherVersionPrompt)
  ) {
    return false;
  }
  return isEqual(versionPrompt ?? null, otherVersionPrompt ?? null);
};

export const isActiveVersion = (
  version: VersionRecord,
  currentAgent: AgentState,
  versions: VersionRecord[],
): boolean => {
  if (!versions || versions.length === 0) {
    return false;
  }

  if (!currentAgent) {
    const versionIndex = versions.findIndex(
      (v) =>
        v.name === version.name &&
        v.instructions === version.instructions &&
        v.artifacts === version.artifacts &&
        instructionsPromptMatchStrict(v.instructionsPrompt, version.instructionsPrompt),
    );
    return versionIndex === 0;
  }

  return (
    instructionsPromptMatch(version.instructionsPrompt, currentAgent.instructionsPrompt) &&
    matchesAgentFields(version, currentAgent, isEqual)
  );
};

export const findActiveVersion = (
  versions: VersionRecord[],
  currentAgent: AgentState,
): VersionRecord | null => {
  let equivalent: VersionRecord | null = null;
  let fewest = Infinity;
  for (const version of versions) {
    if (!isActiveVersion(version, currentAgent, versions)) {
      continue;
    }
    /* Restoring older snapshots can materialize omitted lists as []. Prefer the closest
     * stored shape even if the server has filled in another list on both snapshots. */
    let differences = 0;
    for (const key of agentVersionLists) {
      if (currentAgent && Array.isArray(version[key]) !== Array.isArray(currentAgent[key])) {
        differences++;
      }
    }
    if (!differences) {
      return version;
    }
    if (differences < fewest) {
      equivalent = version;
      fewest = differences;
    }
  }
  return equivalent;
};
