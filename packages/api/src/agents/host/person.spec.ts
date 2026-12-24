import session from 'express-session';
import type { IUser } from '@librechat/data-schemas';
import type { SessionOpenIDTokens } from '~/auth/openid/types';
import type { PersonTokensDependencies } from './person';
import { createPersonTokens } from './person';

const user = {
  id: 'user-1',
  provider: 'openid',
  openidId: 'subject',
  openidIssuer: 'https://id.test',
} as IUser;
const inMinutes = (minutes: number) => Date.now() + minutes * 60_000;
const kept: SessionOpenIDTokens = {
  accessToken: 'current',
  refreshToken: 'long-lived',
  expiresAt: inMinutes(60),
  appUserId: 'user-1',
  openidSubject: 'subject',
  openidIssuer: 'https://id.test',
};
const began = { access_token: 'first', expires_at: Math.floor(inMinutes(30) / 1000) };

let store: session.MemoryStore;
const provide = jest.fn<
  ReturnType<ReturnType<PersonTokensDependencies['createOpenIDSessionTokenProvider']>>,
  Parameters<ReturnType<PersonTokensDependencies['createOpenIDSessionTokenProvider']>>
>();
const createOpenIDSessionTokenProvider = jest.fn(() => provide);
const read = createPersonTokens({ createOpenIDSessionTokenProvider, getSessions: () => store });

const save = (openidTokens?: SessionOpenIDTokens) =>
  store.set('session-1', {
    cookie: Object.assign(new session.Cookie(), { maxAge: 900_000 }),
    openidTokens,
  } as session.SessionData);

beforeEach(() => {
  store = new session.MemoryStore();
  provide.mockReset();
  provide.mockResolvedValue({ access_token: 'current', refresh_token: 'long-lived' });
});

it('reads the session as it is now, and never gives its refresh token', async () => {
  save(kept);
  const answer = await read({ session: { id: 'session-1' }, tokens: began }, user, {});
  expect(answer).toEqual({ access_token: 'current' });
  expect(createOpenIDSessionTokenProvider).toHaveBeenCalledWith(
    expect.objectContaining({ user, tokenPreference: 'access_token' }),
  );
});

it('renews early only the token the session still has', async () => {
  save(kept);
  const person = { session: { id: 'session-1' } };
  await read(person, user, { issued: 'older', renew: true });
  expect(provide).toHaveBeenCalledTimes(1);
  provide.mockResolvedValueOnce({ access_token: 'current' });
  provide.mockResolvedValueOnce({ access_token: 'renewed' });
  expect(await read(person, user, { issued: 'current', renew: true })).toEqual({
    access_token: 'renewed',
  });
  expect(provide).toHaveBeenLastCalledWith({ forceRefresh: true });
});

it.each([
  ['has no tokens any more', undefined],
  ['belongs to another account', { ...kept, openidSubject: 'other' }],
])('refuses a session that %s', async (_name, tokens) => {
  save(tokens);
  const person = { session: { id: 'session-1', lapsesAt: 0 }, tokens: began };
  await expect(read(person, user, {})).rejects.toThrow('no longer available');
  expect(provide).not.toHaveBeenCalled();
});

it('goes on with the tokens a run began with once its session has lapsed', async () => {
  const person = { session: { id: 'session-1', lapsesAt: Date.now() - 1 }, tokens: began };
  expect(await read(person, user, {})).toEqual(began);
  const rejected = { issued: 'first', renew: true };
  await expect(read(person, user, rejected)).rejects.toThrow('no longer available');
  const past = { ...person, tokens: { ...began, expires_at: 1 } };
  await expect(read(past, user, {})).rejects.toThrow('no longer available');
});

it('refuses a session that is gone before that, because it was signed out of', async () => {
  const person = { session: { id: 'session-1', lapsesAt: inMinutes(10) }, tokens: began };
  await expect(read(person, user, {})).rejects.toThrow('no longer available');
  await expect(read({ session: { id: 'session-1' } }, user, {})).rejects.toThrow('available');
});

it('has the tokens of a request that came without a session', async () => {
  expect(await read({ tokens: began }, user, {})).toEqual(began);
});

it('passes on that the sessions cannot be read, instead of calling it a sign-out', async () => {
  jest.spyOn(store, 'get').mockImplementationOnce((_id, done) => done(new Error('store is down')));
  const person = { session: { id: 'session-1', lapsesAt: 0 }, tokens: began };
  await expect(read(person, user, {})).rejects.toThrow('store is down');
});
