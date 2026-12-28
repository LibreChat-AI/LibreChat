import type { TEndpoint, TReasoningCapabilityMap } from 'librechat-data-provider';

/** The slice of a keyed cache the reasoning capability lookup needs. */
export interface ReasoningCapabilityCache {
  get: (key: string) => Promise<unknown>;
  set: (key: string, value: unknown, ttl?: number) => Promise<unknown>;
}

/** How a catalog request to an address from a stored config document is checked. */
export interface ReasoningAddressGuard {
  /** The endpoint a refused address is reported under. */
  endpoint: string;
  allowedAddresses?: string[] | null;
}

/** What a caller supplies so the lookup has no hard-wired client or cache. */
export interface ReasoningCapabilityDeps {
  /** Returns one page of the provider's model catalog as parsed JSON. */
  fetchPage: (params: {
    url: string;
    apiKey: string;
    timeoutMs: number;
    /** Static configured headers; the caller adds the API key as a Bearer token. */
    headers: Record<string, string>;
    /** Set when a stored config document decides the address, which is then checked. */
    guard?: ReasoningAddressGuard;
  }) => Promise<unknown>;
  /** The guard for an endpoint whose address a stored config document decides. */
  getGuard?: (endpoint: TEndpoint) => ReasoningAddressGuard | undefined;
  cache: ReasoningCapabilityCache;
}

/**
 * What was read and what could not be: an endpoint in `unavailable` is eligible but its
 * catalog failed, which callers must not confuse with an endpoint whose models report no
 * reasoning. Endpoints that were never eligible (not OpenRouter, user-provided, direct,
 * pinned to one model) appear in neither.
 */
export interface ReasoningCapabilityResult {
  capabilities: TReasoningCapabilityMap;
  unavailable: string[];
  /** Epoch milliseconds at which the earliest catalog behind `capabilities` expires. */
  expiresAt?: number;
}
