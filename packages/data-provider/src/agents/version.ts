import type { Agent, AgentToolResources, AgentBaseResource } from '../types/agents';
import { resolveAgentSkillsScope } from '../schemas';
import { FileSources } from '../types/files';

type State = Record<string, unknown> & Pick<Agent, 'skills' | 'skills_enabled' | 'skills_scope'>;
type Equal = (a: unknown, b: unknown) => boolean;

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
    case 'provider':
    case 'model':
    case 'description':
    case 'instructions':
      return value ?? '';
    case 'skills_scope':
      return resolveAgentSkillsScope(state.skills, state.skills_enabled, state.skills_scope);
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
      if (booleans.some((field) => field === key)) return value ?? false;
      if (sets.some((field) => field === key)) return sortedStrings(value);
      if (lists.some((field) => field === key)) return value ?? [];
      if (objects.some((field) => field === key)) return optionalObject(value);
      return value ?? null;
  }
}

const booleans = [
  'skills_enabled',
  'skill_authoring_enabled',
  'hide_sequential_outputs',
  'end_after_tools',
  'text_only',
  'stateful_code_sessions',
];
const sets = [
  'skills',
  'actions',
  'code_environment_ids',
  'code_additional_workspace_ids',
] as const;
const lists = ['conversation_starters', 'tool_kwargs', 'agent_ids', 'plugins'] as const;
const objects = ['model_parameters', 'support_contact', 'tool_options', 'subagents'];
export const agentVersionLists = ['tools', 'capabilities', 'edges', ...sets, ...lists] as const;

const fields = [
  'name',
  'description',
  'artifacts',
  'category',
  'provider',
  'model',
  'avatar',
  'instructions',
  'tool_resources',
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
  'visuals',
  'custom_visuals',
  ...objects,
  ...booleans,
  ...agentVersionLists,
];

/** Older versions can hold `files` objects instead of ids; a restore reads both. */
const fileKeys = (resources?: AgentToolResources): string[] =>
  Object.entries(resources ?? {})
    .flatMap(([resource, value]: [string, AgentBaseResource | undefined]) => {
      const hydrated = (value?.files ?? []).map((file) => file.file_id);
      const ids = new Set([...(value?.file_ids ?? []), ...hydrated]);
      return Array.from(ids, (id) => `${resource}:${id}`);
    })
    .sort();

export function sameAgentField(key: string, left: State, right: State, equal: Equal): boolean {
  return equal(comparableField(key, left), comparableField(key, right));
}

/** Prompt links are compared separately because editor responses may hide them. */
export function matchesAgentFields(version: State, current: State, equal: Equal): boolean {
  return fields.every((key) => sameAgentField(key, version, current, equal));
}
