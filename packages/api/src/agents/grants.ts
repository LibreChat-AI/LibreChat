import type { AgentMCPGrant } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';

/** Only a resolved registry entry can bind a tool to a grant. */
export function recordAgentMCPGrant(
  grants: Map<string, AgentMCPGrant> | undefined,
  name: string,
  config: Pick<ParsedServerConfig, 'source' | 'dbId'> | undefined,
): void {
  if (!grants || !config) return;
  if (config.source === 'user' && config.dbId) {
    grants.set(name, { name, source: 'user', dbId: config.dbId });
  } else if (config.source === 'config') {
    grants.set(name, { name, source: 'config' });
  }
}

/** Keep only identities already present on the source agent when a copy retains its tools. */
export function retainAgentMCPGrants(
  names: Iterable<string>,
  resolved: Map<string, AgentMCPGrant>,
  prior: readonly AgentMCPGrant[],
): AgentMCPGrant[] {
  const existing = new Map(prior.map((grant) => [grant.name, grant]));
  return [...names]
    .map((name) => resolved.get(name) ?? existing.get(name))
    .filter((grant): grant is AgentMCPGrant => grant != null);
}
