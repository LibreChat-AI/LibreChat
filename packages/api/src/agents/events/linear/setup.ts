import { logger } from '@librechat/data-schemas';
import type { Callback, Claim, Install, Refusal, Reply } from '../provider';
import type { AppFailure, LinearApp } from './app';
import { LinearError, LINEAR_EVENT_SCOPES } from './app';
import { ProviderError } from '../provider';

/** An authorization code as Linear issues one. */
const CODE = /^[A-Za-z0-9._~-]{1,512}$/;

/**
 * The authorization code each callback carried, kept here and not on the value handed out, so
 * a callback `claim` is given can only be one `linearCallback` read.
 */
const codes = new WeakMap<Callback, string>();

/**
 * What Linear hands the application's callback URL after a workspace admin approves it: an
 * authorization `code`. Linear names no workspace there; the code, once redeemed, does. `null`
 * when the code does not read.
 */
export function linearCallback(body: Readonly<Record<string, unknown>>): Callback | null {
  const { code } = body;
  if (typeof code !== 'string' || !CODE.test(code)) {
    return null;
  }
  const callback: Callback = Object.freeze({});
  codes.set(callback, code);
  return callback;
}

/** A refusal of Linear's, as the setup contract names it. */
function refusal(code: AppFailure): Refusal {
  if (code === 'code' || code === 'revoked') {
    return 'code';
  }
  if (code === 'limited' || code === 'forbidden') {
    return code;
  }
  return 'credential';
}

/** Linear being out of reach, as every provider's setup reports it. */
async function asked<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LinearError) {
      throw new ProviderError(
        `Linear setup request failed: ${error.code}`,
        error.code,
        error.status,
      );
    }
    throw error;
  }
}

/**
 * Connecting a Linear workspace to the deployment's OAuth application, which acts in it as an
 * app (`actor=app`). The one link is Linear's authorization screen; Linear asks which
 * workspace every time. The callback's code is the proof: redeemed, it yields the workspace's
 * tokens, and those tokens name the workspace and the app's own user in it. Only an admin of a
 * workspace can approve an app actor. Verify the scopes and the actor Linear returns.
 */
export function linearSetup(
  app: Pick<LinearApp, 'authorize' | 'redeem' | 'identify'>,
  callback: string,
): Install {
  return {
    kind: 'install',
    callback,
    async start(state) {
      const url = app.authorize(state);
      return { ok: true, value: { url, authorize: url } };
    },
    async claim(read): Promise<Reply<Claim>> {
      const code = codes.get(read);
      if (code == null) {
        throw new Error('claim takes only a callback that was read');
      }
      const redeemed = await asked(() => app.redeem(code));
      if (!redeemed.ok) {
        const { code: reason, retryAfterMs } = redeemed.error;
        logger.warn(`[linearSetup] Linear refused the authorization code exchange (${reason})`, {
          code: reason,
        });
        return {
          ok: false,
          error: {
            code: refusal(reason),
            ...(retryAfterMs != null && { retryAfterMs }),
          },
        };
      }
      const tokens = redeemed.value;
      if (!LINEAR_EVENT_SCOPES.every((scope) => tokens.scopes.includes(scope))) {
        const reason = 'missing_scopes';
        logger.warn(`[linearSetup] Linear granted incomplete event scopes (${reason})`, {
          code: reason,
        });
        return { ok: false, error: { code: 'code' } };
      }
      /**
       * The code is spent once redeemed, so nothing after this point can be sent again: an
       * outage or a refusal naming the workspace is answered as a used code, which a client
       * meets with a new authorization rather than a resend.
       */
      let identity: Awaited<ReturnType<typeof app.identify>>;
      try {
        identity = await app.identify(tokens.access);
      } catch (error) {
        if (!(error instanceof LinearError)) {
          throw error;
        }
        logger.warn('[linearSetup] the workspace a redeemed code names could not be read', {
          code: error.code,
          status: error.status,
        });
        return { ok: false, error: { code: 'code' } };
      }
      if (!identity.ok) {
        logger.warn('[linearSetup] Linear refused to name the workspace of a redeemed code', {
          code: identity.error.code,
        });
        return { ok: false, error: { code: 'code' } };
      }
      const { workspace, name, user } = identity.value;
      return {
        ok: true,
        value: {
          installation: workspace,
          account: { id: workspace, name },
          suspended: false,
          credentials: {
            access: tokens.access,
            refresh: tokens.refresh,
            expiresAt: new Date(tokens.expiresAt),
            scopes: tokens.scopes,
            user,
          },
        },
      };
    },
  };
}
