/** `prompt` and `completion` are absent when a fetched price list states no usable price. */
export interface TokenConfig {
  [key: string]: number;
}

/** An endpoint's config object mapping model keys to their respective prompt, completion rates, and context limit */
export type EndpointTokenConfig = Record<string, TokenConfig>;
