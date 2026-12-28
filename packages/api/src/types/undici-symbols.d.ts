/** undici ships no types for the keys its dispatchers keep their parts under. */
declare module 'undici/lib/core/symbols' {
  export const kHttpProxyAgent: unique symbol;
  export const kHttpsProxyAgent: unique symbol;
}
