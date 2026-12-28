import { AuthTypeEnum } from 'librechat-data-provider';
import { decryptV2, logger } from '@librechat/data-schemas';
import type { TokenMethods } from '@librechat/data-schemas';
import type { FlowStateManager } from '~/flow/manager';
import { getSafeErrorMetadata, isAbortError } from '~/utils/errors';
import { getRunSecrets } from '~/agents/host/context';
import { refreshAccessToken } from '~/oauth/tokens';
import { getTokenExpiresAt } from '~/oauth/expiry';
import { detachOnAbort } from '~/utils/promises';
import { decryptSensitiveValue } from './crypto';

/** What the requests of an action are sent with, for a person who has signed in to its service. */
export interface ActionToken {
  access_token: string;
  /** When it runs out, as an ISO date. */
  expires_at?: string;
}

/** Where the token endpoint of an action may be, and how long it may take. */
export interface ActionTokenLimits {
  allowedAddresses?: string[] | null;
  /** `actions.allowedDomains`; the OAuth endpoints must match it when it is set. */
  allowedDomains?: string[] | null;
  /** librechat.yaml's own `actions.allowedDomains`, whose hosts an outbound proxy may look up. */
  operatorDomains?: string[] | null;
  timeoutMs?: number;
}

/** How the requests of an action are signed in, as stored with it. */
interface ActionSignIn {
  domain?: string;
  api_key?: string;
  oauth_client_id?: string;
  oauth_client_secret?: string;
  auth?: { type?: string; client_url?: string; token_exchange_method?: string | null };
}

export interface ActionTokenRequest {
  userId: string;
  actionId: string;
  agentId?: string;
  /** As stored, with the credentials sealed. */
  metadata: ActionSignIn;
  limits: ActionTokenLimits;
  signal?: AbortSignal;
}

/** Nothing where the person has to sign in to the action's service first. */
export type ActionTokenReader = (request: ActionTokenRequest) => Promise<ActionToken | undefined>;

/**
 * Reads the token a person has for an action, and renews it when it ran out. Where runs execute
 * elsewhere the web process does so, which alone has the secret of the action's client.
 */
export function createActionTokenReader({
  getFlows,
  ...tokens
}: Pick<TokenMethods, 'findToken' | 'updateToken' | 'createToken'> & {
  getFlows: () => Pick<
    FlowStateManager<Awaited<ReturnType<typeof refreshAccessToken>>>,
    'createFlowWithHandler'
  >;
}): ActionTokenReader {
  return async ({ userId, actionId, agentId = '', metadata, limits, signal }) => {
    const secrets = getRunSecrets();
    if (secrets) return secrets.actionToken({ agentId, actionId }, signal);
    const identifier = `${userId}:${actionId}`;
    const [current, refresh] = await Promise.all([
      tokens.findToken({ userId, type: 'oauth', identifier }),
      tokens.findToken({ userId, type: 'oauth_refresh', identifier: `${identifier}:refresh` }),
    ]);
    if (current) {
      return {
        access_token: await decryptV2(current.token),
        expires_at: current.expiresAt.toISOString(),
      };
    }
    if (!refresh) return;
    const { auth = {}, oauth_client_id = '', oauth_client_secret = '' } = metadata;
    try {
      const refresh_token = await decryptV2(refresh.token);
      const { timeoutMs: timeout, ...places } = limits;
      const renew = () =>
        refreshAccessToken(
          {
            userId,
            identifier,
            refresh_token,
            client_url: auth.client_url ?? '',
            encrypted_oauth_client_id: oauth_client_id,
            token_exchange_method: auth.token_exchange_method,
            encrypted_oauth_client_secret: oauth_client_secret,
            ...places,
            timeout,
          },
          tokens,
        );
      /**
       * Detached rather than signalled: every run of this person for the action waits for the
       * same renewal, so one that stops must not end it for the others.
       */
      const renewed = await detachOnAbort(
        getFlows().createFlowWithHandler(`${identifier}:refresh`, 'oauth_refresh', renew),
        signal,
      );
      return {
        access_token: renewed.access_token,
        expires_at: getTokenExpiresAt(renewed.expires_in)?.toISOString(),
      };
    } catch (error) {
      /** The renewal did not fail: this run stopped waiting for it, and must not ask for a sign-in. */
      if (isAbortError(error)) throw error;
      logger.error('Failed to refresh token, requesting new login:', getSafeErrorMetadata(error));
      return;
    }
  };
}

/** An action's metadata with its credentials opened, for the request itself. */
export async function decryptActionMetadata<T extends ActionSignIn>(metadata: T): Promise<T> {
  const opened = { ...metadata };
  const open = async (field: 'api_key' | 'oauth_client_id' | 'oauth_client_secret') => {
    const sealed = metadata[field];
    if (sealed) opened[field] = await decryptSensitiveValue(sealed);
  };
  if (metadata.auth?.type === AuthTypeEnum.ServiceHttp) await open('api_key');
  if (metadata.auth?.type === AuthTypeEnum.OAuth) {
    await Promise.all([open('oauth_client_id'), open('oauth_client_secret')]);
  }
  return opened;
}

/** `decryptActionMetadata` for a run, which gets from the web process only what it sends on. */
export async function openActionMetadata<
  T extends { action_id: string; agent_id?: string; metadata: ActionSignIn },
>({ action_id: actionId, agent_id: agentId = '', metadata }: T): Promise<T['metadata']> {
  const { type } = metadata.auth ?? {};
  const secrets = getRunSecrets();
  if (!secrets || (type !== AuthTypeEnum.ServiceHttp && type !== AuthTypeEnum.OAuth)) {
    return decryptActionMetadata(metadata);
  }
  return { ...metadata, ...(await secrets.action({ agentId, actionId })) };
}
