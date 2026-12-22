import { Constants, actionDomainSeparator } from 'librechat-data-provider';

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
  isDomainAllowed: boolean;
}

/**
 * Resolves the encoded domain and allow-list verdict of every action set concurrently,
 * so address checks that need DNS cost one round trip instead of one per action.
 * Results keep the order of `actionSets`; a rejected check rejects the whole call.
 */
export function resolveActionDomains(
  actionSets: Array<{ metadata: { domain: string } }>,
  deps: ActionDomainDeps,
): Promise<ActionDomainResolution[]> {
  const { allowedDomains, allowedAddresses, domainParser, isActionDomainAllowed } = deps;
  return Promise.all(
    actionSets.map(async (action) => {
      const [domain, isDomainAllowed] = await Promise.all([
        domainParser(action.metadata.domain, true),
        isActionDomainAllowed(action.metadata.domain, allowedDomains, allowedAddresses),
      ]);
      return { domain, isDomainAllowed };
    }),
  );
}

/**
 * Encodes an action's host for use in a tool name, which allows only `[a-zA-Z0-9_-]`.
 * `encoded` is set when the key cannot be decoded on its own, and the caller has to store it.
 * A short host keeps its name with the periods replaced, unless it has a port: `:` is not valid
 * in a tool name, and neither is the `=` that pads the shortest base64 values.
 */
export function encodeActionHost(host: string): { key: string; encoded?: string } {
  if (host.length <= Constants.ENCODED_DOMAIN_LENGTH && !host.includes(':')) {
    return { key: host.replace(/\./g, actionDomainSeparator) };
  }
  const encoded = Buffer.from(host).toString('base64');
  return { key: encoded.substring(0, Constants.ENCODED_DOMAIN_LENGTH).replace(/=+$/, ''), encoded };
}
