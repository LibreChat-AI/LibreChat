import type { AgentQueuedTurnMethods } from '@librechat/data-schemas';
import type { Request, RequestHandler } from 'express';
import type { SessionData } from 'express-session';
import type { OpenIDRequest, OpenIDUser, SessionOpenIDTokens } from '~/auth/openid/types';
import type { OpenIDSessionRefreshService } from '~/auth/openid/session';
import { createAuthIdentityContext, isOpenIDSessionIdentityMatch } from '~/utils/identity';
import { createOpenIDRefreshOwnershipError } from '~/auth/openid/errors';
import { createPrivateTextCipher } from '~/protection/private/crypto';
import { parseQueuedTurnAdmissionSource } from './queuedTurns';
import { bindUpstreamTokens } from '~/auth/openid/upstream';
import { readChatTurnOrigin } from './chat/origin';
import { isTokenRetired } from '~/auth/twoFactor';

function binding(user: OpenIDUser, conversationId: string, clientRequestId: string) {
  return [
    'queued-openid-v1',
    String(user._id ?? user.id),
    user.tenantId ?? '',
    conversationId,
    clientRequestId,
  ];
}

function usable(tokens: SessionOpenIDTokens | undefined, user: OpenIDUser) {
  return (
    typeof tokens?.expiresAt === 'number' &&
    tokens.expiresAt > Date.now() &&
    !isTokenRetired({ issuedAtMs: tokens.lastRefreshedAt }, user) &&
    isOpenIDSessionIdentityMatch(tokens, createAuthIdentityContext({ user }))
  );
}

export function sealQueuedSession(
  req: Request & OpenIDRequest & { authStrategy?: string },
  key: string | undefined,
  conversationId: string,
  clientRequestId: string,
): string | undefined {
  const { user, sessionID, session } = req;
  if (
    !key ||
    req.authStrategy !== 'openidJwt' ||
    !user ||
    !sessionID ||
    !usable(session?.openidTokens, user)
  ) {
    return;
  }
  return createPrivateTextCipher(key).seal(
    sessionID,
    binding(user, conversationId, clientRequestId),
  );
}

interface Dependencies
  extends Pick<AgentQueuedTurnMethods, 'getQueuedOpenIDSession'>,
    Pick<OpenIDSessionRefreshService, 'createOpenIDSessionTokenProvider'> {
  getKey: () => string | undefined;
}

function unavailable() {
  return createOpenIDRefreshOwnershipError('Queued OpenID session is no longer available');
}

/** Session.reload replaces its owning request's session. Give it a detached owner so
 * refresh can save rotations without touching the worker's request or response. */
async function load(store: Request['sessionStore'], sessionID: string, user: OpenIDUser) {
  const data = await new Promise<SessionData>((resolve, reject) =>
    store.get(sessionID, (error, value) => {
      if (error) return reject(error);
      if (!value) return reject(unavailable());
      resolve(value);
    }),
  );
  const owner = { sessionID, sessionStore: store } as Request & OpenIDRequest;
  store.createSession(owner, data);
  if (
    !(Number(owner.session.cookie.expires) > Date.now()) ||
    !usable(owner.session.openidTokens, user)
  ) {
    throw unavailable();
  }
  return owner;
}

/** Only an authenticated trigger with the exact queue admission may use this reference.
 * Load the session anew for each MCP call, including after a provider rejects a token. */
export function createQueuedSessionMiddleware(deps: Dependencies): RequestHandler {
  return async (req: Request & { user?: OpenIDUser }, res, next) => {
    const origin = readChatTurnOrigin(req);
    const user = req.user;
    if (origin?.kind !== 'queued' || !user?.id || !user.openidId) return next();
    try {
      const source = parseQueuedTurnAdmissionSource(origin.delivery?.agentContinuationAdmission);
      const { conversationId, clientRequestId } = req.body;
      if (!source || typeof conversationId !== 'string' || typeof clientRequestId !== 'string') {
        throw unavailable();
      }
      const record = await deps.getQueuedOpenIDSession({
        userId: user.id,
        tenantId: user.tenantId,
        conversationId,
        queuedTurnId: source.sourceId,
        claimId: source.claimId,
        claimBy: source.claimBy,
        admissionId: clientRequestId,
      });
      if (!record) return next();
      const store = req.sessionStore;
      bindUpstreamTokens(req, user.id, async (options) => {
        options?.signal?.throwIfAborted();
        if (!store) throw unavailable();
        const sessionID = createPrivateTextCipher(deps.getKey() ?? '').open(
          record.openidSession,
          binding(user, conversationId, record.clientRequestId),
        );
        const owner = await load(store, sessionID, user);
        return deps.createOpenIDSessionTokenProvider({
          req: owner,
          user,
          tokenPreference: 'access_token',
        })(options);
      });
      return next();
    } catch {
      res.status(503).json({ code: 'QUEUED_TURN_SESSION_UNAVAILABLE' });
    }
  };
}
