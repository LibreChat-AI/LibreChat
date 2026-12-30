import session from 'express-session';
import type { SessionData } from 'express-session';
import type { SessionOpenIDTokens } from './types';
import { createSealer } from '~/crypto/sealer';
import { sealSessionStore } from './seal';

type Signed = SessionData & { openidTokens?: SessionOpenIDTokens; openidLogoutIdToken?: string };

const code = (key: string) => ({
  key,
  encrypt: async (text: string) => `${key}:${Buffer.from(text).toString('base64')}`,
  decrypt: async (sealed: string) => {
    if (!sealed.startsWith(`${key}:`)) throw new Error('another key');
    return Buffer.from(sealed.slice(key.length + 1), 'base64').toString();
  },
});
const sealer = createSealer(code('key'));
const cookie = { originalMaxAge: 60_000 } as SessionData['cookie'];
const tokens: SessionOpenIDTokens = {
  accessToken: 'token-access',
  idToken: 'token-id',
  refreshToken: 'token-refresh',
  browserRefreshToken: 'token-browser',
  openidSubject: 'subject',
  lastRefreshedAt: 5,
};
const signedIn: Signed = { cookie, openidTokens: tokens, openidLogoutIdToken: 'token-logout' };

/** Two stores on one memory, as two servers on one Redis: what one holds, the other reads. */
function setup() {
  const shared = new session.MemoryStore();
  const other = Object.create(shared) as typeof shared;
  const store = sealSessionStore(other, sealer);
  const read = (from: session.Store) =>
    new Promise<Signed | undefined>((resolve, reject) =>
      from.get('sid', (error, value) => (error ? reject(error) : resolve(value as Signed))),
    );
  const write = (to: session.Store, value: Signed) =>
    new Promise<void>((resolve, reject) =>
      to.set('sid', value, (error) => (error ? reject(error) : resolve())),
    );
  return { shared, store, read, write };
}

it('keeps the tokens of a session unreadable in the store and whole for this process', async () => {
  const { shared, store, read, write } = setup();
  await write(store, signedIn);
  expect(signedIn.openidTokens).toBe(tokens);

  const raw = await read(shared);
  expect(JSON.stringify(raw)).not.toContain('token-');
  /** A server that does not seal has to find none at all, or it would not renew them. */
  expect(raw?.openidTokens).toBeUndefined();
  expect(await read(store)).toMatchObject({
    openidTokens: tokens,
    openidLogoutIdToken: 'token-logout',
  });
});

it('reads a session that a server without sealing wrote', async () => {
  const { shared, store, read, write } = setup();
  await write(shared, signedIn);
  expect(await read(store)).toMatchObject({ openidTokens: tokens });
});

it.each([
  ['renewed later', 9, 'newer'],
  ['renewed earlier', 1, 'token-access'],
])('takes the later tokens when a server without sealing has %s', async (_case, at, expected) => {
  const { shared, store, read, write } = setup();
  await write(store, signedIn);
  const raw = await read(shared);
  await write(shared, {
    cookie,
    ...raw,
    openidTokens: { accessToken: 'newer', refreshToken: 'newer-refresh', lastRefreshedAt: at },
  });
  expect((await read(store))?.openidTokens?.accessToken).toBe(expected);

  await write(store, (await read(store)) ?? signedIn);
  expect(JSON.stringify(await read(shared))).not.toMatch(/newer|token-/);
});

it('goes on without the tokens when the key has changed', async () => {
  const { shared, store, read, write } = setup();
  await write(store, signedIn);
  const changed = sealSessionStore(
    Object.create(shared) as typeof shared,
    createSealer(code('other')),
  );
  const seen = await read(changed);
  expect(seen).toMatchObject({ cookie: expect.anything() });
  expect(seen?.openidTokens).toBeUndefined();
  expect(JSON.stringify(seen)).not.toMatch(/sealed|token-/);
});

it('leaves the store as it is without a key, and answers for an unknown session', async () => {
  const store = new session.MemoryStore();
  const { get } = store;
  expect(sealSessionStore(store, undefined).get).toBe(get);
  const { store: sealed, read } = setup();
  expect(await read(sealed)).toBeUndefined();
});

describe('what is asked of one session at once', () => {
  /** Sealing takes as long as the text says, so a later save could be ready first. */
  const slow = createSealer({
    ...code('key'),
    encrypt: async (text) => {
      await new Promise((resolve) => setTimeout(resolve, text.includes('first') ? 30 : 1));
      return code('key').encrypt(text);
    },
  });
  const named = (accessToken: string): Signed => ({
    cookie,
    openidTokens: { ...tokens, accessToken },
  });
  const store = () => sealSessionStore(new session.MemoryStore(), slow);

  it('saves in the order in which it was asked to', async () => {
    const { read, write } = setup();
    const one = store();
    await Promise.all([write(one, named('first')), write(one, named('second'))]);
    expect((await read(one))?.openidTokens?.accessToken).toBe('second');
  });

  it('reads what is being saved', async () => {
    const { read, write } = setup();
    const one = store();
    const saved = write(one, named('first'));
    expect((await read(one))?.openidTokens?.accessToken).toBe('first');
    await saved;
  });

  it('leaves nothing of a session that is ended while it is saved', async () => {
    const { read, write } = setup();
    const one = store();
    const saved = write(one, named('first'));
    const ended = new Promise<void>((resolve) => one.destroy('sid', () => resolve()));
    await Promise.all([saved, ended]);
    expect(await read(one)).toBeUndefined();
  });

  it('goes on after a save that failed', async () => {
    const { read, write } = setup();
    const failing = createSealer({
      ...code('key'),
      encrypt: async (text) => {
        if (text.includes('first')) throw new Error('no entropy');
        return code('key').encrypt(text);
      },
    });
    const one = sealSessionStore(new session.MemoryStore(), failing);
    await expect(write(one, named('first'))).rejects.toThrow('no entropy');
    await write(one, named('second'));
    expect((await read(one))?.openidTokens?.accessToken).toBe('second');
  });
});
