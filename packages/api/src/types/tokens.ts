/** `prompt` and `completion` are absent when a fetched price list states no usable price. */
export interface TokenConfig {
  [key: string]: number;
}

/**
 * An endpoint's config object mapping model keys to their respective prompt, completion rates, and context limit.
 * Entries read from a provider's model list with `models.fetchTokenConfig` may carry `context` only.
 */
export type EndpointTokenConfig = Record<string, TokenConfig>;
