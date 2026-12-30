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
 * process a session looks as it always did. Sealing takes a moment, so whatever is asked of a
 * session meanwhile waits for it: a sign-out must not be overtaken by a save from before it.
 */
export function sealSessionStore<T extends Store>(store: T, sealer?: Sealer): T {
  if (!sealer) return store;
  const get = store.get.bind(store);
  const set = store.set.bind(store);
  const destroy = store.destroy.bind(store);
  const touch = store.touch?.bind(store);
  const saves = new Map<string, Promise<void>>();
  const inTurn = (sid: string, work: () => void): void => {
    const save = saves.get(sid);
    if (save) void save.then(work);
    else work();
  };

  store.get = (sid, callback) =>
    inTurn(sid, () =>
      get(sid, (error, session) => {
        if (error || !session) return callback(error, session);
        openSession({ ...session }, sealer).then(
          (opened) => callback(null, Object.assign({ cookie: session.cookie }, opened)),
          (failure) => callback(failure),
        );
      }),
    );
  store.set = (sid, session: SessionData, callback) => {
    const sealing = sealPart({ ...session }, isSecret, sealer);
    const save = Promise.allSettled([sealing, saves.get(sid)]).then(([sealed]) => {
      if (saves.get(sid) === save) saves.delete(sid);
      if (sealed.status === 'rejected') return callback?.(sealed.reason);
      set(sid, Object.assign({ cookie: session.cookie }, sealed.value), callback);
    });
    saves.set(sid, save);
  };
  store.destroy = (sid, callback) => inTurn(sid, () => destroy(sid, callback));
  if (touch)
    store.touch = (sid, session, callback) => inTurn(sid, () => touch(sid, session, callback));
  return store;
}
