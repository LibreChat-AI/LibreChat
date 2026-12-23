import { validateActionDomain, validateAndParseOpenAPISpec } from 'librechat-data-provider';
import type { ValidationResult } from 'librechat-data-provider';
import { getActionRefusalKey } from '~/auth/domain';

type ActionDestination = {
  origin: string;
  spec: NonNullable<ValidationResult['spec']>;
};

/** Metadata names the action's tools. Only the server in the executable spec authorizes egress. */
export function resolveActionDestination(
  domain: string,
  rawSpec?: string | null,
): ActionDestination | null {
  if (!rawSpec) return null;
  const { spec, serverUrl } = validateAndParseOpenAPISpec(rawSpec);
  if (!spec || !serverUrl || !validateActionDomain(domain, serverUrl).isValid) {
    return null;
  }

  const origin = actionOriginWithPort(serverUrl);
  return origin ? { origin, spec } : null;
}

/** Express the effective port explicitly for port-scoped checks, including default ports. */
export function actionOriginWithPort(serverUrl?: string): string | undefined {
  if (!serverUrl || !URL.canParse(serverUrl)) return;
  const { protocol, hostname, port } = new URL(serverUrl);
  if (protocol !== 'http:' && protocol !== 'https:') return;

  const effectivePort = port || (protocol === 'https:' ? '443' : '80');
  return `${protocol}//${hostname}:${effectivePort}`;
}

export interface ActionDomainDeps {
  allowedDomains?: string[] | null;
  allowedAddresses?: string[] | null;
  domainParser: (domain: string, inverse?: boolean) => Promise<string>;
  isActionDomainAllowed: (
    domain?: string | null,
    allowedDomains?: string[] | null,
    allowedAddresses?: string[] | null,
  ) => Promise<boolean>;
}

export interface ActionDomainResolution {
  /** Encoded domain used to build tool names. */
  domain: string;
  spec?: ActionDestination['spec'];
  /** Set without a `spec`: why the action is left out, for the server log. */
  refusal?: string;
}

/** Names the origin only: a spec's server URL can hold a path, a query or credentials. */
function describeRefusal(
  id: string | undefined,
  origin: string | undefined,
  allowedDomains?: string[] | null,
): string {
  const action = `[Actions] Action "${id ?? 'unknown'}" was left out`;
  return origin
    ? `${action}: ${origin} is not allowed by ${getActionRefusalKey(origin, allowedDomains)} in librechat.yaml`
    : `${action}: its OpenAPI spec is missing or invalid, or names another server than its domain`;
}

/**
 * Resolves the encoded domain and allow-list verdict of every action set concurrently,
 * so address checks that need DNS cost one round trip instead of one per action.
 * Results keep the order of `actionSets`; a rejected check rejects the whole call.
 */
export function resolveActionDomains(
  actionSets: Array<{
    action_id?: string;
    metadata: { domain: string; raw_spec?: string | null };
  }>,
  deps: ActionDomainDeps,
): Promise<ActionDomainResolution[]> {
  const { allowedDomains, allowedAddresses, domainParser, isActionDomainAllowed } = deps;
  return Promise.all(
    actionSets.map(async (action) => {
      const destination = resolveActionDestination(
        action.metadata.domain,
        action.metadata.raw_spec,
      );
      const [domain, allowed] = await Promise.all([
        domainParser(action.metadata.domain, true),
        destination && isActionDomainAllowed(destination.origin, allowedDomains, allowedAddresses),
      ]);
      return allowed && destination
        ? { domain, spec: destination.spec }
        : {
            domain,
            refusal: describeRefusal(action.action_id, destination?.origin, allowedDomains),
          };
    }),
  );
}
