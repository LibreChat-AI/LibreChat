import { logger } from '@librechat/data-schemas';
import type { SessionData, Store } from 'express-session';
import type { Sealer } from '~/crypto/sealer';
import type { Part } from '~/crypto/part';
import { isPart, SEALED, openPart, sealPart } from '~/crypto/part';
import { getSafeErrorMetadata } from '~/utils/errors';

const SECRETS = { openidTokens: true, openidLogoutIdToken: true } as const;
const isSecret = (field: string): boolean => field in SECRETS;

const renewedAt = (session: Part): number => {
  const { openidTokens: tokens } = session;
  return isPart(tokens) && typeof tokens.lastRefreshedAt === 'number' ? tokens.lastRefreshedAt : 0;
};

/**
 * A server that does not seal finds no tokens, has the browser renew the sign-in and writes the
 * new ones beside the sealed value. The later of the two counts. Tokens that cannot be opened count
 * as missing, so the browser renews the sign-in then too.
 */
async function openSession(session: Part, sealer: Sealer): Promise<Part> {
  const { [SEALED]: _sealed, ...written } = session;
  try {
    const { [SEALED]: _rest, ...opened } = await openPart(session, sealer);
    return written.openidTokens != null && renewedAt(written) >= renewedAt(opened)
      ? { ...opened, ...written }
      : { ...written, ...opened };
  } catch (error) {
    logger.warn('[OpenID] The tokens of a session cannot be opened', getSafeErrorMetadata(error));
    return written;
  }
}

/**
 * Keeps the tokens of a sign-in unreadable in a session store that other processes share. In this
 * process a session looks as it always did.
 */
export function sealSessionStore<T extends Store>(store: T, sealer?: Sealer): T {
  if (!sealer) return store;
  const get = store.get.bind(store);
  const set = store.set.bind(store);
  store.get = (sid, callback) =>
    get(sid, (error, session) => {
      if (error || !session) return callback(error, session);
      openSession({ ...session }, sealer).then(
        (opened) => callback(null, Object.assign({ cookie: session.cookie }, opened)),
        (failure) => callback(failure),
      );
    });
  store.set = (sid, session: SessionData, callback) => {
    sealPart({ ...session }, isSecret, sealer).then(
      (sealed) => set(sid, Object.assign({ cookie: session.cookie }, sealed), callback),
      (failure) => callback?.(failure),
    );
  };
  return store;
}
