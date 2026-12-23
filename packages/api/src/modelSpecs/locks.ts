import { EModelEndpoint, resolveModelSpecEndpoint } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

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
      .filter(
        (spec) =>
          resolveModelSpecEndpoint(spec) === EModelEndpoint.agents &&
          spec.preset?.agent_id === agentId,
      )
      .flatMap(({ preset }) => Object.keys(preset ?? {})),
  );
}
