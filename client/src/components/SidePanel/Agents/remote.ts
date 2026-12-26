import {
  MemoryScope,
  SkillsScope,
  EModelEndpoint,
  getEndpointField,
  AgentCapabilities,
} from 'librechat-data-provider';
import type {
  Agent,
  A2AAgentOption,
  AgentUpdateParams,
  TEndpointsConfig,
} from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { AgentForm } from '~/common';
import { resolveCapabilityTools } from './Tools/items/capabilities';

export interface RemoteChoice {
  /** The remote agents that the user may pick. */
  options: A2AAgentOption[];
  /** The one that the form has picked, whose own model, instructions and tools are used. */
  picked?: A2AAgentOption;
  /** What the agent is bound to when it is none of those. The form leaves it as it is. */
  unlisted?: string;
}

const NONE: A2AAgentOption[] = [];

export function getRemoteChoice(
  endpointsConfig: TEndpointsConfig | null | undefined,
  binding: AgentForm['sdk_runtime'],
): RemoteChoice {
  const options = getEndpointField(endpointsConfig, EModelEndpoint.agents, 'a2aAgents') ?? NONE;
  const picked = options.find(({ id }) => id === binding?.id);
  return { options, picked, unlisted: picked ? undefined : binding?.id };
}

/** Whether the agent is bound to a remote server, whether or not this editor may pick it. */
export const isRemoteChoice = ({
  picked,
  unlisted,
}: Pick<RemoteChoice, 'picked' | 'unlisted'>): boolean => picked != null || Boolean(unlisted);

/** Whether a save would change what the stored agent runs on. */
export const isRuntimeChanged = ({
  agent,
  sdk_runtime: binding,
}: Pick<AgentForm, 'agent' | 'sdk_runtime'>): boolean =>
  (binding?.id ?? null) !== (agent?.sdk_runtime?.id ?? null);

/** The question tool is the remote agent's way to ask the user something. */
const hasTools = (tools: readonly string[] | undefined): boolean =>
  tools?.some((name) => name !== AgentCapabilities.ask_user_question) === true;

type Composition = Pick<Agent, 'subagents' | 'edges' | 'agent_ids'>;

const listComposition = ({ subagents, edges, agent_ids }: Composition): TranslationKeys[] => [
  ...(subagents?.enabled ? ['com_ui_agent_subagents' as const] : []),
  ...(edges?.length ? ['com_ui_agent_handoffs' as const] : []),
  ...(agent_ids?.length ? ['com_ui_agent_chain' as const] : []),
];

/** What a switch to a remote agent takes away from this one, by the names the builder uses. */
export function listCleared(form: AgentForm): TranslationKeys[] {
  return [
    ...(hasTools([...(form.tools ?? []), ...resolveCapabilityTools(form)])
      ? ['com_ui_tools' as const]
      : []),
    ...(form.skills_enabled ? ['com_ui_skills' as const] : []),
    ...(form.artifacts ? ['com_ui_artifacts' as const] : []),
    ...listComposition(form),
  ];
}

/** What a stored remote agent has that its run is refused for, such as one made over the API. */
export function listRefused(
  agent: (Composition & Pick<Agent, 'tools'>) | undefined,
): TranslationKeys[] {
  if (!agent) return [];
  return [...(hasTools(agent.tools) ? ['com_ui_tools' as const] : []), ...listComposition(agent)];
}

/**
 * Whether the builder shows the settings of a local run that a remote agent has no use for. Ones
 * that its run is refused for stay in sight, so that they can be removed.
 */
export const showsLocalTools = (
  choice: Pick<RemoteChoice, 'picked' | 'unlisted'>,
  form: Pick<AgentForm, 'agent' | 'sdk_runtime'>,
): boolean =>
  !isRemoteChoice(choice) || (!isRuntimeChanged(form) && listRefused(form.agent).length > 0);

/** The form fields behind `listCleared`. */
export const CLEARED_FIELDS = [
  'tools',
  'tool_options',
  'edges',
  'agent_ids',
  'subagents',
  'skills_enabled',
  'skills_scope',
  'skill_authoring_enabled',
  AgentCapabilities.memory,
  AgentCapabilities.artifacts,
  AgentCapabilities.web_search,
  AgentCapabilities.file_search,
  AgentCapabilities.execute_code,
  AgentCapabilities.stateful_code_sessions,
] as const satisfies ReadonlyArray<keyof AgentForm>;

type Saved = { provider: string; model: string; tools: string[] };

/**
 * What a save says about where the agent runs. Only a switch to a remote agent clears anything.
 * The binding is sent only when it changed, so that an editor whose role may not use it can still
 * save the rest.
 */
export function composeRuntimePayload(
  form: Pick<AgentForm, 'agent' | 'sdk_runtime'>,
  { picked }: Pick<RemoteChoice, 'picked'>,
  { provider, model, tools }: Saved,
): Saved & Partial<AgentUpdateParams> {
  const binding = form.sdk_runtime ?? null;
  const changed = isRuntimeChanged(form);
  if (!binding) return { provider, model, tools, ...(changed && { sdk_runtime: null }) };
  /** An agent is not stored without them, and one that never had a model has none in the form. */
  const stored = {
    provider: provider || form.agent?.provider || EModelEndpoint.openAI,
    model: model || binding.id,
  };
  if (!changed || !picked) {
    /** Attached files or unlisted bindings must not add tools onto a remote agent. */
    const kept = new Set(form.agent?.tools);
    return {
      ...stored,
      tools: tools.filter((name) => kept.has(name)),
      ...(changed && { sdk_runtime: binding }),
    };
  }
  return {
    ...stored,
    sdk_runtime: binding,
    tools: [],
    edges: [],
    agent_ids: [],
    artifacts: '',
    tool_options: {},
    subagents: { enabled: false },
    skills_enabled: false,
    skills_scope: SkillsScope.none,
    skill_authoring_enabled: false,
    memory_scope: MemoryScope.user,
    stateful_code_sessions: false,
  };
}
