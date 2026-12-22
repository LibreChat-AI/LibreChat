import { validateActionDomain, validateAndParseOpenAPISpec } from 'librechat-data-provider';
import type { ValidationResult } from 'librechat-data-provider';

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
}

/**
 * Resolves the encoded domain and allow-list verdict of every action set concurrently,
 * so address checks that need DNS cost one round trip instead of one per action.
 * Results keep the order of `actionSets`; a rejected check rejects the whole call.
 */
export function resolveActionDomains(
  actionSets: Array<{ metadata: { domain: string; raw_spec?: string | null } }>,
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
      return allowed && destination ? { domain, spec: destination.spec } : { domain };
    }),
  );
}
