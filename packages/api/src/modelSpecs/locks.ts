import { EModelEndpoint, resolveModelSpecEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

type Spec = NonNullable<NonNullable<AppConfig['modelSpecs']>['list']>[number];

function namesAgent(spec: Spec, agentId: string): boolean {
  return (
    resolveModelSpecEndpoint(spec) === EModelEndpoint.agents && spec.preset?.agent_id === agentId
  );
}

/**
 * The fields that an admin has locked for an agent, for callers who name an agent and no model
 * spec. Without a spec to go by, a field is locked when any enforced spec of this agent sets it.
 */
export function getAgentLockedFields(
  modelSpecs: AppConfig['modelSpecs'],
  agentId: string,
): Set<string> {
  const specs = modelSpecs?.enforce ? (modelSpecs.list ?? []) : [];
  return new Set(
    specs
      .filter((spec) => namesAgent(spec, agentId))
      .flatMap(({ preset }) => Object.keys(preset ?? {})),
  );
}

/**
 * Whether a caller who names this agent may run it. Where model specs are enforced, only an agent
 * that one of them names is offered; a spec that is hidden from the menu counts too. As in web
 * chat, enforcement needs at least one spec, and an agent that another one calls is not checked.
 */
export function isAgentOffered(modelSpecs: AppConfig['modelSpecs'], agentId: string): boolean {
  if (!modelSpecs?.enforce || !modelSpecs.list?.length) return true;
  return modelSpecs.list.some((spec) => namesAgent(spec, agentId));
}
