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

/**
 * Fields that `revertAgentVersion` (`packages/data-schemas/src/methods/agent.ts`) `$unset`s when
 * absent from a snapshot. An older snapshot without one of these still matches a current agent
 * whose value is absent/empty, and never matches one that currently holds a value.
 */
const UNSET_NULLABLE_FIELDS = [
  'sdk_runtime',
  'code_environment_id',
  'code_workspace_id',
  'repositoryInstructions',
  'git_identity',
  'skills_scope',
  'memory_access',
  'allow_parameter_overrides',
  'allow_caller_instructions',
] as const;

const UNSET_BOOLEAN_FIELDS = ['text_only', 'skill_authoring_enabled'] as const;

const UNSET_STRING_SET_FIELDS = ['code_environment_ids', 'code_additional_workspace_ids'] as const;

/**
 * Fields that `revertAgentVersion` writes via `$set` only when present on the snapshot. An older
 * snapshot that omits them leaves the current agent's value alone, so it still matches.
 */
const SET_SCALAR_FIELDS = [
  'provider',
  'model',
  'recursion_limit',
  'stateful_code_environment',
  'memory_scope',
] as const;

const SET_BOOLEAN_FIELDS = [
  'skills_enabled',
  'hide_sequential_outputs',
  'end_after_tools',
  'stateful_code_sessions',
] as const;

const SET_STRING_SET_FIELDS = ['skills', 'actions', 'agent_ids'] as const;

const SET_ARRAY_FIELDS = ['conversation_starters', 'tool_kwargs'] as const;

const SET_OBJECT_FIELDS = ['support_contact', 'tool_options', 'subagents'] as const;

const restorableFieldsMatch = (
  version: VersionRecord,
  currentAgent: NonNullable<AgentState>,
): boolean => {
  if (
    !isEqual(
      optionalObject(version.model_parameters),
      optionalObject(currentAgent.model_parameters),
    )
  ) {
    return false;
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

  for (const field of SET_SCALAR_FIELDS) {
    if (hasOwn(version, field) && !isEqual(version[field] ?? null, currentAgent[field] ?? null)) {
      return false;
    }
  }

  if (
    hasOwn(version, 'avatar') &&
    !isEqual(normalizeAvatar(version.avatar), normalizeAvatar(currentAgent.avatar))
  ) {
    return false;
  }

  if (
    hasOwn(version, 'category') &&
    (version.category ?? 'general') !== (currentAgent.category ?? 'general')
  ) {
    return false;
  }

  for (const field of SET_BOOLEAN_FIELDS) {
    if (hasOwn(version, field) && Boolean(version[field]) !== Boolean(currentAgent[field])) {
      return false;
    }
  }

  for (const field of SET_STRING_SET_FIELDS) {
    if (
      hasOwn(version, field) &&
      !isEqual(sortedStrings(version[field]), sortedStrings(currentAgent[field]))
    ) {
      return false;
    }
  }

  for (const field of SET_ARRAY_FIELDS) {
    if (hasOwn(version, field) && !isEqual(version[field] ?? [], currentAgent[field] ?? [])) {
      return false;
    }
  }

  for (const field of SET_OBJECT_FIELDS) {
    if (
      hasOwn(version, field) &&
      !isEqual(optionalObject(version[field]), optionalObject(currentAgent[field]))
    ) {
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

  const matchesName = version.name === currentAgent.name;
  const matchesDescription = version.description === currentAgent.description;
  const matchesInstructions = version.instructions === currentAgent.instructions;
  const matchesInstructionsPrompt = instructionsPromptMatch(
    version.instructionsPrompt,
    currentAgent.instructionsPrompt,
  );
  const matchesArtifacts = version.artifacts === currentAgent.artifacts;
  const matchesEdges = edgesMatch(version.edges, currentAgent.edges);

  const toolsMatch = () => {
    if (!version.tools && !currentAgent.tools) return true;
    if (!version.tools || !currentAgent.tools) return false;
    if (version.tools.length !== currentAgent.tools.length) return false;

    const sortedVersionTools = [...version.tools].sort();
    const sortedCurrentTools = [...currentAgent.tools].sort();

    return sortedVersionTools.every((tool, i) => tool === sortedCurrentTools[i]);
  };

  const capabilitiesMatch = () => {
    if (!version.capabilities && !currentAgent.capabilities) return true;
    if (!version.capabilities || !currentAgent.capabilities) return false;
    if (version.capabilities.length !== currentAgent.capabilities.length) return false;

    const sortedVersionCapabilities = [...version.capabilities].sort();
    const sortedCurrentCapabilities = [...currentAgent.capabilities].sort();

    return sortedVersionCapabilities.every(
      (capability, i) => capability === sortedCurrentCapabilities[i],
    );
  };

  return (
    matchesName &&
    matchesDescription &&
    matchesInstructions &&
    matchesInstructionsPrompt &&
    matchesArtifacts &&
    matchesEdges &&
    toolsMatch() &&
    capabilitiesMatch() &&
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

/** Versions can differ only by their files, which `isActiveVersion` does not compare. A matching
 * version is current only if restoring it would leave the files as they are: it holds exactly the
 * agent's files, or records no file lists at all. */
export const findActiveVersion = (
  versions: VersionRecord[],
  currentAgent: AgentState,
): VersionRecord | null => {
  const files = fileKeys(currentAgent?.tool_resources);
  return (
    versions.find(
      (version) =>
        isActiveVersion(version, currentAgent, versions) &&
        (!currentAgent ||
          !version.tool_resources ||
          isEqual(fileKeys(version.tool_resources), files)),
    ) ?? null
  );
};
