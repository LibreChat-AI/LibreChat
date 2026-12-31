import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import { TokenExchangeMethodEnum } from 'librechat-data-provider';
import type { TokenMethods } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { FlowStateManager } from '~/flow/manager';
import {
  OAUTH_CSRF_COOKIE,
  validateOAuthCsrf,
  OAUTH_SESSION_COOKIE,
  validateOAuthSession,
} from '~/oauth/csrf';
import { normalizeOAuthErrorCode } from '~/mcp/oauth/errors';
import { readActionSignInState } from '~/crypto/signing';
import { getSafeErrorMetadata } from '~/utils/errors';
import { completeActionSignIn } from './signin';
import { getAccessToken } from '~/oauth/tokens';
import { getBasePath } from '~/utils/path';

/** Where the cookies of an action's sign-in are valid. */
export const ACTION_SIGN_IN_COOKIE_PATH = '/api/actions';

const stateSchema = z.object({ action_id: z.string(), user: z.string().min(1) });

/** What a waiting sign-in keeps for the exchange of its code. */
const exchangeSchema = z.object({
  client_url: z.string(),
  redirect_uri: z.string(),
  token_exchange_method: z
    .nativeEnum(TokenExchangeMethodEnum)
    .catch(TokenExchangeMethodEnum.DefaultPost),
  encrypted_oauth_client_id: z.string(),
  encrypted_oauth_client_secret: z.string(),
  allowedAddresses: z.array(z.string()).nullish(),
  allowedDomains: z.array(z.string()).nullish(),
  operatorDomains: z.array(z.string()).nullish(),
  timeout: z.number().optional(),
});

export interface ActionSignInCallbackDependencies {
  getFlows: () => Pick<FlowStateManager, 'completeFlow' | 'failFlow' | 'getFlowState'>;
  tokens: Pick<TokenMethods, 'findToken' | 'updateToken' | 'createToken'>;
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * Answers a provider that sends the person back from the sign-in to an action's service: with a
 * code, which is exchanged for tokens, or with the reason why there is none. Every ending goes to
 * the call that waits, and to the page the person lands on.
 */
export function createActionSignInCallback({
  getFlows,
  tokens,
  env,
}: ActionSignInCallbackDependencies): (
  req: Request<{ action_id: string }>,
  res: Response,
) => Promise<void> {
  return async (req, res) => {
    const { action_id } = req.params;
    const { code, state, error: refusal } = req.query;
    const flows = getFlows();
    let identifier = action_id;
    const fail = async (page: string, reason: Error | string) => {
      await flows.failFlow(identifier, 'oauth', reason);
      res.redirect(`${getBasePath()}/oauth/error?error=${page}`);
    };
    try {
      let claims: z.infer<typeof stateSchema>;
      try {
        claims = stateSchema.parse(readActionSignInState(String(state), env));
      } catch (error) {
        logger.error('[Action OAuth] The state cannot be read', getSafeErrorMetadata(error));
        return await fail('invalid_state', 'Invalid or expired state parameter');
      }
      if (claims.action_id !== action_id) {
        return await fail('invalid_state', 'Mismatched action ID in state parameter');
      }

      identifier = `${claims.user}:${action_id}`;
      if (
        !validateOAuthCsrf(req, res, identifier, ACTION_SIGN_IN_COOKIE_PATH) &&
        !validateOAuthSession(req, claims.user)
      ) {
        logger.error('[Action OAuth] CSRF validation failed: no valid CSRF or session cookie', {
          identifier,
          hasCsrfCookie: !!req.cookies?.[OAUTH_CSRF_COOKIE],
          hasSessionCookie: !!req.cookies?.[OAUTH_SESSION_COOKIE],
        });
        return await fail('csrf_validation_failed', 'CSRF validation failed');
      }

      if (typeof refusal === 'string' && refusal !== '') {
        const reason = normalizeOAuthErrorCode(refusal) ?? 'callback_failed';
        logger.warn('[Action OAuth] The provider refused the sign-in', { identifier, reason });
        return await fail(reason, reason);
      }

      const flow = await flows.getFlowState(identifier, 'oauth');
      if (!flow) throw new Error('OAuth flow not found');
      const token = await getAccessToken(
        {
          ...exchangeSchema.parse(flow.metadata),
          code: String(code),
          userId: claims.user,
          identifier,
        },
        tokens,
      );
      await completeActionSignIn(flows, { identifier, tokens: token, metadata: flow.metadata });

      const name = String(flow.metadata.action_name || `Action ${action_id}`);
      res.redirect(`${getBasePath()}/oauth/success?serverName=${encodeURIComponent(name)}`);
    } catch (error) {
      logger.error('[Action OAuth] The callback failed', getSafeErrorMetadata(error));
      await fail('callback_failed', error instanceof Error ? error : 'OAuth callback failed');
    }
  };
}
