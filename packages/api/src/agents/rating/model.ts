import { fetch as undiciFetch } from 'undici';
import {
  withBreaker,
  decisionPreset,
  createDecisionModel,
  mergeDecisionSettings,
} from '@librechat/agents/decisions';
import type { DecisionFetch, DecisionModel } from '@librechat/agents/decisions';
import type { TToolRating } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { Dispatcher } from 'undici';
import { getStoredTransport, hasInternalAddress, warnOnce } from '~/endpoints/address';
import { isCredentialReference, resolveConfigSecret } from '~/admin/secrets';
import { getRatingAddress, readSetting } from './address';
import { getOutboundDispatcher } from '~/utils/proxy';
import { toStream } from '../a2a/fetch';

/** The name operators see in a log line about the address. */
const ENDPOINT = 'agents.toolRating';

function off(reason: string): undefined {
  warnOnce(`[toolRating] Tool calls are not rated: ${reason}`);
}

async function* read(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  yield* body;
}

function sendThrough(dispatcher?: Dispatcher): DecisionFetch {
  return async (input, init) => {
    const { body, status, headers } = await undiciFetch(input, { ...init, dispatcher });
    return new Response(body && toStream(read(body)), { status, headers: [...headers] });
  };
}

function getFetch(url: string, stored: boolean, allowedAddresses?: string[] | null): DecisionFetch {
  if (!stored) return sendThrough(getOutboundDispatcher());
  const transport = getStoredTransport({ url, allowedAddresses, endpoint: ENDPOINT });
  return transport.fetch ?? sendThrough(transport.fetchOptions.dispatcher);
}

/**
 * The model that `endpoints.agents.toolRating` names, or nothing when it cannot be asked. An address
 * from the admin panel must be public, like that of any other endpoint; librechat.yaml's own is not
 * checked. One refused key ends the requests of the run.
 */
export function createRatingModel(
  settings: TToolRating,
  appConfig: Pick<AppConfig, 'config' | 'endpoints'>,
): DecisionModel | undefined {
  const { provider } = settings;
  const address = getRatingAddress(settings);
  const url = readSetting(address);
  if (!url) return off(`"${ENDPOINT}.baseURL" is not set, and "${provider}" has no address`);

  const allowedAddresses = appConfig.endpoints?.allowedAddresses;
  const own = appConfig.config?.endpoints?.agents?.toolRating;
  const stored = own == null || getRatingAddress(own) !== address;
  if (stored && hasInternalAddress(ENDPOINT, [url], allowedAddresses)) return;

  const preset = mergeDecisionSettings(decisionPreset(provider), {});
  const key = resolveConfigSecret(settings.apiKey)?.trim();
  /** What still names a key instead of holding one: a variable that is not set, or each user's own. */
  const apiKey = key && !isCredentialReference(key) ? key : undefined;
  if (!apiKey && preset.requiresAuth !== false) return off(`"${ENDPOINT}.apiKey" is not set`);

  const model = settings.model?.trim() || preset.model;
  return withBreaker(
    createDecisionModel({ ...preset, baseURL: url, model }, apiKey, {
      providerId: provider,
      fetch: getFetch(url, stored, allowedAddresses),
    }),
  );
}
