import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type { ClientOptions } from '@anthropic-ai/sdk';
import { withoutAnthropicVariables } from '~/endpoints/environment';

export type AnthropicBearerClientFactory = (options?: ClientOptions) => Anthropic;

const bearerClientTargets = new WeakMap<
  AnthropicBearerClientFactory,
  { bearerAuth: true; tokenDigest: string }
>();

/**
 * Builds an Anthropic SDK client factory that authenticates with the selected
 * key as `Authorization: Bearer <token>` and explicitly suppresses `x-api-key`
 * (including any ambient `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` env var). Only custom
 * endpoints sign in this way, so `ANTHROPIC_CUSTOM_HEADERS` does not apply either.
 */
export function createAnthropicBearerClientFactory(token: string): AnthropicBearerClientFactory {
  const createClient: AnthropicBearerClientFactory = (options?: ClientOptions) =>
    new Anthropic({
      ...withoutAnthropicVariables(
        options,
        { authorization: `Bearer ${token}` },
        process.env.ANTHROPIC_CUSTOM_HEADERS,
      ),
      apiKey: null,
      authToken: token,
    });

  bearerClientTargets.set(createClient, {
    bearerAuth: true,
    tokenDigest: createHash('sha256').update(token).digest('hex'),
  });

  return createClient;
}

export function isAnthropicBearerClientFactory(value: unknown): boolean {
  return (
    typeof value === 'function' && bearerClientTargets.has(value as AnthropicBearerClientFactory)
  );
}

export function getAnthropicBearerClientTarget(value: unknown): unknown {
  if (typeof value !== 'function') {
    return value;
  }
  return bearerClientTargets.get(value as AnthropicBearerClientFactory) ?? value;
}
