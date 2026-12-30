import isEqual from 'lodash/isEqual';
import { FileSources } from 'librechat-data-provider';
import type {
  GraphEdge,
  AgentToolResources,
  AgentInstructionsPrompt,
  RestrictedAgentInstructionsPrompt,
} from 'librechat-data-provider';
import type { AgentState, VersionRecord } from './types';
import { isRestrictedInstructionsPrompt } from '../instructionsPromptUtils';

const edgesMatch = (versionEdges?: GraphEdge[], currentEdges?: GraphEdge[]): boolean =>
  isEqual(versionEdges ?? [], currentEdges ?? []);

const hasOwn = (record: Record<string, unknown>, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined;

const sortedStrings = (value: unknown): string[] =>
  Array.isArray(value) ? [...(value as string[])].sort() : [];

const optionalObject = (value: unknown): Record<string, unknown> =>
  value != null && typeof value === 'object' ? (value as Record<string, unknown>) : {};

/** S3 avatars carry presigned query params refreshed on read without creating a version. */
const normalizeAvatar = (value: unknown): { source: string; filepath: string } | null => {
  if (value == null || typeof value !== 'object') {
    return null;
  }
  const { source, filepath } = value as { source?: unknown; filepath?: unknown };
  if (typeof filepath !== 'string' || !filepath) {
    return null;
  }
  const normalizedSource = typeof source === 'string' ? source : '';
  return {
    source: normalizedSource,
    filepath: normalizedSource === FileSources.s3 ? filepath.split(/[?#]/, 1)[0] : filepath,
  };
};

/** The editor fills defaults that older records omit. Snapshots can also keep empty
 * objects that Mongo drops on a later read. Use the same values for edits and labels. */
export function comparableField(key: string, value: unknown): unknown {
  switch (key) {
    case 'avatar':
      return normalizeAvatar(value);
    case 'category':
      return value ?? 'general';
    case 'stateful_code_environment':
      return value ?? 'user';
    case 'support_contact':
      return Object.fromEntries(
        Object.entries(optionalObject(value)).filter(([, entry]) => entry != null),
      );
    case 'model_parameters':
    case 'tool_options':
      return value ?? {};
    case 'tools':
    case 'skills':
    case 'actions':
      return sortedStrings(value);
    case 'conversation_starters':
    case 'agent_ids':
    case 'edges':
      return value ?? [];
    case 'end_after_tools':
    case 'hide_sequential_outputs':
    case 'stateful_code_sessions':
    case 'text_only':
      return value ?? false;
    default:
      return value ?? null;
  }
}

/**
 * Fields that `revertAgentVersion` (`packages/data-schemas/src/methods/agent.ts`) `$unset`s when
 * absent from a snapshot. An older snapshot without one of these still matches a current agent
 * whose value is absent/empty, and never matches one that currently holds a value.
 */
const UNSET_NULLABLE_FIELDS = [
  'sdk_runtime',
  'recursion_limit',
  'stateful_code_environment',
  'code_environment_id',
  'code_workspace_id',
  'repositoryInstructions',
  'git_identity',
  'skills_scope',
  'memory_scope',
  'memory_access',
  'allow_parameter_overrides',
  'allow_caller_instructions',
] as const;

const UNSET_BOOLEAN_FIELDS = [
  'skills_enabled',
  'skill_authoring_enabled',
  'hide_sequential_outputs',
  'end_after_tools',
  'text_only',
  'stateful_code_sessions',
] as const;

const UNSET_STRING_SET_FIELDS = [
  'skills',
  'actions',
  'agent_ids',
  'code_environment_ids',
  'code_additional_workspace_ids',
] as const;

const UNSET_ARRAY_FIELDS = ['conversation_starters', 'tool_kwargs'] as const;

const UNSET_OBJECT_FIELDS = [
  'model_parameters',
  'support_contact',
  'tool_options',
  'subagents',
] as const;

/**
 * Required fields that `revertAgentVersion` writes via `$set` when present on the snapshot.
 * Synthetic or legacy snapshots that omit them leave the current agent's value alone.
 */
const SET_SCALAR_FIELDS = ['provider', 'model'] as const;

const restorableFieldsMatch = (
  version: VersionRecord,
  currentAgent: NonNullable<AgentState>,
): boolean => {
  for (const field of UNSET_OBJECT_FIELDS) {
    if (!isEqual(optionalObject(version[field]), optionalObject(currentAgent[field]))) {
      return false;
    }
  }

  for (const field of UNSET_NULLABLE_FIELDS) {
    if (!isEqual(version[field] ?? null, currentAgent[field] ?? null)) {
      return false;
    }
  }

  for (const field of UNSET_BOOLEAN_FIELDS) {
    if (Boolean(version[field]) !== Boolean(currentAgent[field])) {
      return false;
    }
  }

  for (const field of UNSET_STRING_SET_FIELDS) {
    if (!isEqual(sortedStrings(version[field]), sortedStrings(currentAgent[field]))) {
      return false;
    }
  }

  for (const field of UNSET_ARRAY_FIELDS) {
    if (!isEqual(version[field] ?? [], currentAgent[field] ?? [])) {
      return false;
    }
  }

  if (
    hasOwn(version, 'avatar') &&
    !isEqual(normalizeAvatar(version.avatar), normalizeAvatar(currentAgent.avatar))
  ) {
    return false;
  }

  if ((version.category ?? 'general') !== (currentAgent.category ?? 'general')) {
    return false;
  }

  for (const field of SET_SCALAR_FIELDS) {
    if (hasOwn(version, field) && !isEqual(version[field] ?? null, currentAgent[field] ?? null)) {
      return false;
    }
  }

  return true;
};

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

  const matchesName = (version.name ?? null) === (currentAgent.name ?? null);
  const matchesDescription = (version.description ?? null) === (currentAgent.description ?? null);
  const matchesInstructions =
    !hasOwn(version, 'instructions') ||
    (version.instructions ?? null) === (currentAgent.instructions ?? null);
  const matchesInstructionsPrompt = instructionsPromptMatch(
    version.instructionsPrompt,
    currentAgent.instructionsPrompt,
  );
  const matchesArtifacts = (version.artifacts ?? null) === (currentAgent.artifacts ?? null);
  const matchesEdges = edgesMatch(version.edges, currentAgent.edges);

  return (
    matchesName &&
    matchesDescription &&
    matchesInstructions &&
    matchesInstructionsPrompt &&
    matchesArtifacts &&
    matchesEdges &&
    isEqual(sortedStrings(version.tools), sortedStrings(currentAgent.tools)) &&
    isEqual(sortedStrings(version.capabilities), sortedStrings(currentAgent.capabilities)) &&
    restorableFieldsMatch(version, currentAgent)
  );
};

/** Older versions can hold `files` objects instead of ids; a restore reads both. */
const fileKeys = (resources?: AgentToolResources): string[] =>
  Object.entries(resources ?? {})
    .flatMap(([resource, value]) => {
      const hydrated = (value?.files ?? []).map((file) => file.file_id);
      const ids = new Set([...(value?.file_ids ?? []), ...hydrated]);
      return Array.from(ids, (id) => `${resource}:${id}`);
    })
    .sort();

const LIST_FIELDS = [
  'tools',
  'capabilities',
  'edges',
  ...UNSET_STRING_SET_FIELDS,
  ...UNSET_ARRAY_FIELDS,
] as const;

/** Versions can differ only by their files, which `isActiveVersion` does not compare. A matching
 * version is current only if restoring it would leave the files as they are: it holds exactly the
 * agent's files, or records no file lists at all. */
export const findActiveVersion = (
  versions: VersionRecord[],
  currentAgent: AgentState,
): VersionRecord | null => {
  const files = fileKeys(currentAgent?.tool_resources);
  let equivalent: VersionRecord | null = null;
  let fewest = Infinity;
  for (const version of versions) {
    if (!isActiveVersion(version, currentAgent, versions)) {
      continue;
    }
    if (
      currentAgent &&
      version.tool_resources &&
      !isEqual(fileKeys(version.tool_resources), files)
    ) {
      continue;
    }
    /* Restoring older snapshots can materialize omitted lists as []. Prefer the closest
     * stored shape even if the server has filled in another list on both snapshots. */
    let differences = 0;
    for (const key of LIST_FIELDS) {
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
