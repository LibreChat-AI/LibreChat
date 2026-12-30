import type { AgentToolResources, AgentBaseResource } from '../types/agents';
import { FileSources } from '../types/files';

type State = Record<string, unknown>;
type Equal = (a: unknown, b: unknown) => boolean;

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
function comparableField(key: string, state: State): unknown {
  const value = state[key];
  switch (key) {
    case 'avatar':
      return normalizeAvatar(value);
    case 'category':
      return value || 'general';
    case 'stateful_code_environment':
    case 'memory_scope':
      return value ?? 'user';
    case 'model':
    case 'description':
    case 'instructions':
      return value ?? '';
    case 'skills_enabled':
      return state.skills_scope === undefined && Array.isArray(state.skills) && state.skills.length
        ? true
        : (value ?? false);
    case 'skills_scope':
      // Opening a legacy selection enables its picks even if the old switch was off.
      if (value != null) return value;
      if (Array.isArray(state.skills) && state.skills.length) return 'selected';
      return state.skills_enabled === true ? 'all' : 'none';
    case 'tool_resources':
      return fileKeys(optionalObject(value));
    case 'support_contact':
      return Object.fromEntries(
        Object.entries(optionalObject(value)).filter(([, entry]) => entry != null && entry !== ''),
      );
    case 'model_parameters':
      return Object.fromEntries(
        Object.entries(optionalObject(value)).filter(([, entry]) => entry !== undefined),
      );
    case 'tools':
    case 'capabilities':
      return sortedStrings(value);
    case 'edges':
      return value ?? [];
    default:
      if (UNSET_BOOLEAN_FIELDS.some((field) => field === key)) return value ?? false;
      if (UNSET_STRING_SET_FIELDS.some((field) => field === key)) return sortedStrings(value);
      if (UNSET_ARRAY_FIELDS.some((field) => field === key)) return value ?? [];
      if (UNSET_OBJECT_FIELDS.some((field) => field === key)) return optionalObject(value);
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
  'code_environment_ids',
  'code_additional_workspace_ids',
] as const;

const UNSET_ARRAY_FIELDS = ['conversation_starters', 'tool_kwargs', 'agent_ids'] as const;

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
const SET_FIELDS = ['provider', 'model', 'avatar', 'instructions'] as const;
const FIELDS = [
  'name',
  'description',
  'artifacts',
  'category',
  'edges',
  'tools',
  'capabilities',
  ...UNSET_OBJECT_FIELDS,
  ...UNSET_NULLABLE_FIELDS,
  ...UNSET_BOOLEAN_FIELDS,
  ...UNSET_STRING_SET_FIELDS,
  ...UNSET_ARRAY_FIELDS,
] as const;

/** Older versions can hold `files` objects instead of ids; a restore reads both. */
const fileKeys = (resources?: AgentToolResources): string[] =>
  Object.entries(resources ?? {})
    .flatMap(([resource, value]: [string, AgentBaseResource | undefined]) => {
      const hydrated = (value?.files ?? []).map((file) => file.file_id);
      const ids = new Set([...(value?.file_ids ?? []), ...hydrated]);
      return Array.from(ids, (id) => `${resource}:${id}`);
    })
    .sort();

export const agentVersionLists = [
  'tools',
  'capabilities',
  'edges',
  ...UNSET_STRING_SET_FIELDS,
  ...UNSET_ARRAY_FIELDS,
] as const;

export function sameAgentField(key: string, left: State, right: State, equal: Equal): boolean {
  return equal(comparableField(key, left), comparableField(key, right));
}

/** The caller compares prompt links separately because editor responses may hide them.
 * Restoring a legacy snapshot without file lists leaves the current files in place. */
export function matchesAgentFields(version: State, current: State, equal: Equal): boolean {
  return (
    FIELDS.every((key) => sameAgentField(key, version, current, equal)) &&
    SET_FIELDS.every(
      (key) => !hasOwn(version, key) || sameAgentField(key, version, current, equal),
    ) &&
    (version.tool_resources == null || sameAgentField('tool_resources', version, current, equal))
  );
}
