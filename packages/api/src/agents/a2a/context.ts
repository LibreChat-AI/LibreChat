import { MAX_A2A_ID_LENGTH } from '@librechat/data-schemas';
import type {
  AgentRuntimeKind,
  A2ARuntimeOptions,
  TAgentsEndpoint,
  A2AAgentOption,
  Agent,
} from 'librechat-data-provider';
import type { IAgentA2AContext } from '@librechat/data-schemas';
import { ASK_USER_QUESTION_TOOL_NAME } from '../hitl/askUserQuestionTool';
import { SdkAgentRuntimeError } from '../sdk';

type BoundAgent = Pick<Agent, 'sdk_runtime'>;
type RuntimeConfig = Pick<NonNullable<TAgentsEndpoint>, 'sdkRuntimes'>;

export interface A2ABinding {
  runtimeId: string;
  options: A2ARuntimeOptions;
}

/** The remote agent this agent stands for, if it does. It decides access nowhere. */
export function getA2ABinding(
  agent: BoundAgent | null | undefined,
  endpoint: RuntimeConfig | undefined,
): A2ABinding | undefined {
  const runtimeId = agent?.sdk_runtime?.id;
  const runtimes = endpoint?.sdkRuntimes ?? {};
  if (runtimeId == null || !Object.prototype.hasOwnProperty.call(runtimes, runtimeId)) {
    return undefined;
  }
  const configured = runtimes[runtimeId];
  return configured && 'a2a' in configured ? { runtimeId, options: configured.a2a } : undefined;
}

/** The remote agents that a role may pick, by the names the operator gave them and nothing else. */
export function listA2AAgents(
  endpoint: RuntimeConfig | undefined,
  role: string | undefined,
): A2AAgentOption[] {
  if (role == null) return [];
  return Object.entries(endpoint?.sdkRuntimes ?? {}).flatMap(([id, runtime]) =>
    runtime && 'a2a' in runtime && runtime.roles.includes(role)
      ? [{ id, label: runtime.label || id }]
      : [],
  );
}

/**
 * Whether the agent runs on a remote A2A agent. Such a run has no model of ours, so it is neither
 * priced nor held against a balance, and nothing around it may call one of our models with what
 * was said: no memory, title or label.
 */
export function isA2AAgent(
  agent: BoundAgent | null | undefined,
  endpoint: RuntimeConfig | undefined,
): boolean {
  return getA2ABinding(agent, endpoint) != null;
}

export type BalanceAgentLookup = (query: { id: string }) => Promise<BoundAgent | null | undefined>;

/**
 * Whether the agent about to run skips balance checks: only a primary A2A agent configured on the
 * current app config runs unbilled. When given an agent id, loads the agent at the moment of the
 * check so an agent switched back to a local model is checked again.
 */
export async function isUnbilledA2AAgent(
  target: BoundAgent | string | null | undefined,
  appConfig: { endpoints?: { agents?: RuntimeConfig } } | undefined,
  getAgent?: BalanceAgentLookup,
): Promise<boolean> {
  const endpoint = appConfig?.endpoints?.agents;
  if (!endpoint?.sdkRuntimes) return false;
  let agent: BoundAgent | null | undefined;
  if (typeof target !== 'string') {
    agent = target;
  } else if (target && getAgent) {
    agent = await getAgent({ id: target });
  }
  return isA2AAgent(agent, endpoint);
}

/** What an agent runs on, or nothing when that is a model set up here. */
export function getRuntimeKind(
  agent: BoundAgent | null | undefined,
  endpoint: RuntimeConfig | undefined,
): AgentRuntimeKind | undefined {
  if (agent?.sdk_runtime == null) return undefined;
  return isA2AAgent(agent, endpoint) ? 'a2a' : 'other';
}

/**
 * The agents as a list shows them. Whoever sees an agent may know the kind of its runtime, but
 * not which one it is.
 */
export function listRuntimeKinds<T extends Record<string, unknown>>(
  agents: readonly (T & BoundAgent)[],
  endpoint: RuntimeConfig | undefined,
): Array<Omit<T, 'sdk_runtime'> & Pick<Agent, 'runtime'>> {
  return agents.map(({ sdk_runtime, ...agent }) => {
    const runtime = getRuntimeKind({ sdk_runtime }, endpoint);
    return runtime ? { ...agent, runtime } : agent;
  });
}

/**
 * The tools of an agent that runs remotely, or nothing for any other agent. It may have none of
 * its own: they would never run, and an author who chose them expects them to. The question tool
 * is there for the run alone, so that the remote agent can ask the user something.
 */
export function resolveA2ATools(
  agent: BoundAgent & Pick<Agent, 'tools'>,
  endpoint: RuntimeConfig | undefined,
): string[] | undefined {
  if (!isA2AAgent(agent, endpoint)) return undefined;
  if (agent.tools?.some((name) => name !== ASK_USER_QUESTION_TOOL_NAME)) {
    throw new SdkAgentRuntimeError('sdk_runtime_tools_unsupported');
  }
  return [ASK_USER_QUESTION_TOOL_NAME];
}

const isId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_A2A_ID_LENGTH;

/** The stored tie to a remote agent's memory, or nothing when it is not usable. */
export function readA2AContext(value: unknown): IAgentA2AContext | undefined {
  if (value == null || typeof value !== 'object') return undefined;
  if (!('runtimeId' in value) || !('contextId' in value)) return undefined;
  const { runtimeId, contextId } = value;
  return isId(runtimeId) && isId(contextId) ? { runtimeId, contextId } : undefined;
}
