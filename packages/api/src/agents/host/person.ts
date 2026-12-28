import type { IUser } from '@librechat/data-schemas';
import type { Store } from 'express-session';
import type { Request } from 'express';
import type { BackgroundSignInTokens as OpenIDTokens } from '~/auth/background/service';
import type { OpenIDSessionRefreshService } from '~/auth/openid/session';
import type { QueuedSessionReader } from '../queuedSession';
import type { OpenIDRequest } from '~/auth/openid/types';
import type { PersonSignIn, RunSignIn } from './ticket';
import type { RunHandoverRequest } from './handover';
import type { TurnRequest } from './turn';
import { createOpenIDRefreshOwnershipError } from '~/auth/openid/errors';
import { isChannelMessage, isTriggered } from '../chat/origin';
import { loadOpenIDSession } from '../queuedSession';

/** Copied by name: a session also holds the refresh token, which stays where it is. */
const pickTokens = (tokens?: Partial<OpenIDTokens>): OpenIDTokens | undefined => {
  if (!tokens?.access_token) return undefined;
  const { access_token, id_token, expires_at } = tokens;
  return {
    access_token,
    ...(id_token ? { id_token } : {}),
    ...(expires_at == null ? {} : { expires_at }),
  };
};

/**
 * The sign-in of a person at the browser. Their session has the tokens where there is one; the
 * request itself brings them otherwise. A session that has lost its tokens was signed out of,
 * and the cookies of such a request do not count.
 */
function readPerson(req: TurnRequest & OpenIDRequest): PersonSignIn | undefined {
  const { session, sessionID, headers } = req;
  const tokens = pickTokens(req.user?.federatedTokens);
  if (session?.openidTokens && sessionID) {
    const expires = 'cookie' in session ? req.session.cookie?.expires : undefined;
    const lapsesAt = expires ? new Date(expires).getTime() : undefined;
    return {
      session: { id: sessionID, ...(lapsesAt == null ? {} : { lapsesAt }) },
      ...(tokens ? { tokens } : {}),
    };
  }
  const isBearer = tokens && headers.authorization === `Bearer ${tokens.access_token}`;
  return tokens && (!session || isBearer) ? { tokens } : undefined;
}

/**
 * Whose tokens a chat turn may use, for its ticket. A turn that waited in the queue names the
 * session it was sent from; one of the server's own trigger may use the stored sign-in, as in one
 * process. Rejects where a queued turn's session cannot be told.
 */
export function createTurnSignInReader({
  readQueuedSession,
}: {
  readQueuedSession: QueuedSessionReader;
}): (req: RunHandoverRequest) => Promise<RunSignIn | undefined> {
  return async (req) => {
    if ((req as TurnRequest).authStrategy === 'openidJwt') {
      const person = readPerson(req);
      return person && { kind: 'person', person };
    }
    if (!isTriggered(req)) return undefined;
    const open = await readQueuedSession(req);
    if (open) return { kind: 'person', person: { session: { id: open() } } };
    if (req.user?.provider !== 'openid') return undefined;
    return { kind: isChannelMessage(req) ? 'channels' : 'automations' };
  };
}

export interface PersonTokensDependencies
  extends Pick<OpenIDSessionRefreshService, 'createOpenIDSessionTokenProvider'> {
  getSessions: () => Store;
}

/**
 * The person's current tokens, from their session as it is now. A run may go on after the
 * session's record has lapsed, and then has the tokens it began with until those expire. A
 * record that is gone before that was signed out of.
 */
export function createPersonTokens({
  getSessions,
  createOpenIDSessionTokenProvider,
}: PersonTokensDependencies): (
  person: PersonSignIn,
  user: IUser,
  options: { issued?: string; renew?: boolean },
) => Promise<OpenIDTokens> {
  const gone = () => createOpenIDRefreshOwnershipError('The OpenID session is no longer available');
  return async ({ session, tokens }, user, { issued, renew }) => {
    const owner = session && (await loadOpenIDSession(getSessions(), session.id, user));
    if (!owner) {
      const lapsed = !session || (session.lapsesAt != null && session.lapsesAt <= Date.now());
      const isCurrent = tokens?.expires_at != null && tokens.expires_at * 1000 > Date.now();
      /** Nothing here can renew them, so a run whose token was rejected is told to sign in. */
      if (!tokens || !lapsed || !isCurrent || (renew && issued === tokens.access_token)) {
        throw gone();
      }
      return tokens;
    }
    const provide = createOpenIDSessionTokenProvider({
      user,
      req: owner as Request & OpenIDRequest,
      tokenPreference: 'access_token',
    });
    let current = pickTokens((await provide()) ?? undefined);
    if (current && renew && issued === current.access_token) {
      current = pickTokens((await provide({ forceRefresh: true })) ?? undefined);
    }
    if (!current) throw gone();
    return current;
  };
}
