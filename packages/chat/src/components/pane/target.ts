import { EModelEndpoint, isAgentsEndpoint, isEphemeralAgentId } from 'librechat-data-provider';
import type { TConversation, TMessage, TPayload } from 'librechat-data-provider';

/** What a turn runs against: a saved agent, or an endpoint with a model; and the model spec it was
 *  chosen through, if any. Outside enforced specs the server does not fill in what a spec implies, so a spec target
 *  carries its `endpoint` and its `model` or `agentId` too. */
export type ChatTarget = {
  endpoint: string;
  /** Required by the server when `endpoint` names a custom endpoint: `custom`. */
  endpointType?: string;
  /** A saved agent's id, with the `agents` endpoint. */
  agentId?: string;
  model?: string;
  spec?: string;
};

export function agentTarget(agentId: string): ChatTarget {
  return { endpoint: EModelEndpoint.agents, agentId };
}

export function sameTarget(
  one: ChatTarget | null | undefined,
  other: ChatTarget | null | undefined,
): boolean {
  if (one == null || other == null) {
    return one == other;
  }
  return (
    one.endpoint === other.endpoint &&
    one.endpointType === other.endpointType &&
    one.agentId === other.agentId &&
    one.model === other.model &&
    one.spec === other.spec
  );
}

/** The fields a request names its target by. */
export function targetFields(
  target: ChatTarget,
): Pick<TPayload, 'endpoint' | 'endpointType' | 'agent_id' | 'model' | 'spec'> {
  return {
    endpoint: target.endpoint,
    endpointType: target.endpointType,
    agent_id: target.agentId,
    model: target.model,
    spec: target.spec,
  };
}

/**
 * The target a stored conversation's next turn runs against; `null` when it names none. A turn on
 * a plain endpoint is stored with the id of the agent the server made up for it, which no later
 * request can name.
 */
export function storedTarget(
  conversation: Pick<Partial<TConversation>, 'endpointType' | 'agent_id' | 'model' | 'spec'> & {
    endpoint?: string | null;
  },
): ChatTarget | null {
  const { endpoint, endpointType, agent_id: agentId, model, spec } = conversation;
  if (!endpoint) {
    return null;
  }
  if (isAgentsEndpoint(endpoint)) {
    return agentId && !isEphemeralAgentId(agentId)
      ? { ...agentTarget(agentId), spec: spec || undefined }
      : null;
  }
  /* A name of the deployment's own is a custom endpoint, which a request has to say. */
  const builtIn = Object.values(EModelEndpoint).some((name) => name === endpoint);
  return {
    endpoint,
    endpointType: endpointType || (builtIn ? undefined : EModelEndpoint.custom),
    model: model || undefined,
    spec: spec || undefined,
  };
}

/**
 * The target of a chat whose record cannot be had: what its latest reply ran against, else what its
 * history row names. A reply does not store the spec it ran through, so a row for the same target
 * supplies it.
 */
export function repliedTarget(
  messages: TMessage[],
  row?: Parameters<typeof storedTarget>[0],
): ChatTarget | null {
  const listed = row ? storedTarget(row) : null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const { isCreatedByUser, endpoint, model } = messages[index];
    if (isCreatedByUser || !endpoint || !model) {
      continue;
    }
    const target = storedTarget({ endpoint, model, agent_id: model });
    if (target) {
      const run = listed && { ...listed, spec: undefined };
      return sameTarget(run, target) ? listed : target;
    }
  }
  return listed;
}
