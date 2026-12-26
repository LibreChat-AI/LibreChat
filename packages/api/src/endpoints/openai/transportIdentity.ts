import { getWrappedFetch } from '~/endpoints/environment';

/** Records only transports assembled by getOpenAIConfig from resolved server options. */
const known = new WeakMap<object, { fetch: unknown; dispatcher: unknown; target: unknown }>();

export function rememberOpenAITransport(config: object, target: unknown): void {
  const options = config as { fetch?: unknown; fetchOptions?: { dispatcher?: unknown } };
  const fetch = getWrappedFetch(options.fetch);
  if (fetch || options.fetchOptions?.dispatcher)
    known.set(config, {
      fetch,
      dispatcher: options.fetchOptions?.dispatcher,
      target,
    });
}

export function getOpenAITransportTarget(config: object, field: string, value: unknown): unknown {
  const recorded = known.get(config);
  if (!recorded) return value;
  if (field === 'fetch' && value === recorded.fetch) return recorded.target;
  if (
    field === 'fetchOptions' &&
    value &&
    typeof value === 'object' &&
    'dispatcher' in value &&
    value.dispatcher === recorded.dispatcher
  ) {
    return { ...value, dispatcher: recorded.target };
  }
  return value;
}
