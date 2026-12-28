import type { AgentQueuedTurnMethods } from '@librechat/data-schemas';
import type { Request, RequestHandler, Response } from 'express';
import type { SessionData, Store } from 'express-session';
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
  /** Set in a process that only executes runs: another one has the sessions. */
  remote?: () => unknown;
}

function unavailable() {
  return createOpenIDRefreshOwnershipError('Queued OpenID session is no longer available');
}

/** Session.reload replaces its owning request's session. Give it a detached owner so
 * refresh can save rotations without touching the worker's request or response.
 * Undefined once its record is gone. Rejects where it is no longer this user's sign-in. */
export async function loadOpenIDSession(
  store: Store,
  sessionID: string,
  user: OpenIDUser,
): Promise<(Request & OpenIDRequest) | undefined> {
  const data = await new Promise<SessionData | null | undefined>((resolve, reject) =>
    store.get(sessionID, (error, value) => (error ? reject(error) : resolve(value))),
  );
  if (!data) return undefined;
  const owner = { sessionID, sessionStore: store } as Request & OpenIDRequest;
  store.createSession(owner, data);
  if (!(Number(owner.session.cookie.expires) > Date.now())) return undefined;
  if (!usable(owner.session.openidTokens, user)) throw unavailable();
  return owner;
}

/** Opens the id of the browser session a queued turn was sent from, if it was sent from one. */
export type QueuedSessionReader = (
  req: Request & { user?: OpenIDUser },
) => Promise<(() => string) | undefined>;

/** Rejects where the store cannot tell, or the turn is not the one that was admitted. */
export function createQueuedSessionReader(
  deps: Pick<Dependencies, 'getKey' | 'getQueuedOpenIDSession'>,
): QueuedSessionReader {
  return async (req) => {
    const origin = readChatTurnOrigin(req);
    const user = req.user;
    if (origin?.kind !== 'queued' || !user?.id || !user.openidId) return undefined;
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
    if (!record) return undefined;
    return () =>
      createPrivateTextCipher(deps.getKey() ?? '').open(
        record.openidSession,
        binding(user, conversationId, record.clientRequestId),
      );
  };
}

/** Answers a queued turn whose session could not be told; its sender tries again. */
export function refuseQueuedSession(res: Response): void {
  res.status(503).json({ code: 'QUEUED_TURN_SESSION_UNAVAILABLE' });
}

/** Only an authenticated trigger with the exact queue admission may use this reference.
 * Load the session anew for each MCP call, including after a provider rejects a token. */
export function createQueuedSessionMiddleware(deps: Dependencies): RequestHandler {
  const read = createQueuedSessionReader(deps);
  return async (req: Request & { user?: OpenIDUser }, res, next) => {
    /** The web process has looked it up already, and keeps it. */
    if (deps.remote?.()) return next();
    try {
      const { user, sessionStore: store } = req;
      const open = await read(req);
      if (!open || !user?.id) return next();
      bindUpstreamTokens(req, user.id, async (options) => {
        options?.signal?.throwIfAborted();
        if (!store) throw unavailable();
        const owner = await loadOpenIDSession(store, open(), user);
        if (!owner) throw unavailable();
        return deps.createOpenIDSessionTokenProvider({
          req: owner,
          user,
          tokenPreference: 'access_token',
        })(options);
      });
      return next();
    } catch {
      refuseQueuedSession(res);
    }
  };
}
