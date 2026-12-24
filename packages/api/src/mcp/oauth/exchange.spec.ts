import type { IUser } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '../types';
import { getExchangedScopes, limitExchanges } from './exchange';

const user = { id: 'ana', openidId: 'ana', provider: 'openid' } as IUser;
const token = (access_token: string) => ({ access_token, expires_in: 3_600 });
const refusal = () => Object.assign(new Error('no'), { status: 400, retryable: false });
const outage = () => Object.assign(new TypeError('fetch failed'), { retryable: false });

/** A resolver whose answers come when the test gives them. */
function setUp() {
  const asked: { fromCache?: boolean; end: (answer: string | Error) => void }[] = [];
  const resolve = limitExchanges(
    (_user, _signIn, _scopes, fromCache) =>
      new Promise((done, fail) => {
        asked.push({
          fromCache,
          end: (answer) => (typeof answer === 'string' ? done(token(answer)) : fail(answer)),
        });
      }),
  );
  const ask = (fromCache = true, signIn = 'one', scopes = 'read') =>
    resolve(user, signIn, scopes, fromCache).then(
      ({ access_token }) => access_token,
      (error: { retryable?: boolean }) => (error.retryable ? 'later' : 'refused'),
    );
  return { ask, asked };
}

afterEach(() => jest.useRealTimers());

describe('an exchange for a page', () => {
  it('is not repeated for 5 minutes after a refusal, for this sign-in and these scopes', async () => {
    jest.useFakeTimers();
    const { ask, asked } = setUp();
    const first = ask();
    asked[0].end(refusal());
    expect(await first).toBe('refused');
    expect(await Promise.all([ask(), ask(false)])).toEqual(['refused', 'refused']);
    expect(asked).toHaveLength(1);
    void Promise.all([ask(true, 'two'), ask(true, 'one', 'write')]);
    expect(asked).toHaveLength(3);
    jest.advanceTimersByTime(5 * 60_000);
    void ask();
    expect(asked).toHaveLength(4);
  });

  it.each([
    ['an outage', outage],
    ['a busy provider', () => Object.assign(new Error('busy'), { status: 429, retryable: false })],
    ['an answer that nobody can read', () => new Error('unexpected HTTP response status code')],
  ])('is repeated after %s', async (_what, error) => {
    const { ask, asked } = setUp();
    for (const fromCache of [true, false, false]) {
      const answer = ask(fromCache);
      asked[asked.length - 1].end(error());
      expect(await answer).toBe('later');
    }
    expect(asked.map(({ fromCache }) => fromCache)).toEqual([true, false, false]);
  });

  it('replaces a token once, for all who ask at the same time and after them', async () => {
    const { ask, asked } = setUp();
    const all = [ask(false), ask(false), ask()];
    asked[0].end('new');
    expect(await Promise.all(all)).toEqual(['new', 'new', 'new']);
    void ask(false);
    expect(asked.map(({ fromCache }) => fromCache)).toEqual([false, true]);
  });

  it('keeps what is newer when two answers cross', async () => {
    const { ask, asked } = setUp();
    const [old, fresh] = [ask(), ask(false)];
    asked[1].end('new');
    expect(await fresh).toBe('new');
    asked[0].end(refusal());
    expect(await old).toBe('refused');
    /** The late refusal is about a request from before the new token. */
    const next = ask();
    asked[2].end('new');
    expect(await next).toBe('new');
  });

  it('passes on the end of the request itself', async () => {
    const error = Object.assign(new Error('gone'), { name: 'AbortError' });
    const resolve = limitExchanges(() => Promise.reject(error));
    await expect(resolve(user, 'one', 'read')).rejects.toBe(error);
  });
});

describe('the scopes that a server gets a token for', () => {
  const graph = 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}';
  const url = 'https://mcp.example.com';
  it.each<[string, object, unknown]>([
    ['none', { headers: { 'x-key': 'a' } }, undefined],
    ['its own', { obo: { scopes: 'read' } }, { obo: 'read' }],
    ['Graph', { headers: { a: graph } }, { graph: expect.any(String) }],
    ['Graph in the address', { url: `${url}/{{LIBRECHAT_GRAPH_ACCESS_TOKEN}}` }, 'refused'],
    ['both, in a header and the address', { headers: { a: graph }, url: graph }, 'refused'],
    ['of a user', { obo: { scopes: 'read' }, source: 'user' }, 'refused'],
    ['of a plugin', { headers: { a: graph }, source: 'plugin' }, 'refused'],
    ['of a user, where it is only text', { headers: { a: graph }, source: 'user' }, undefined],
  ])('%s', (_name, config, scopes) => {
    const server: ParsedServerConfig = { type: 'streamable-http', url, ...config };
    expect(getExchangedScopes(server)).toEqual(scopes);
  });
});
