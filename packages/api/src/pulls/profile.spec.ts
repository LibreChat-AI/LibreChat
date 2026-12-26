import type { PullRequestOAuthConfig } from './settings';
import { fetchProfile } from './profile';

const config = (
  provider: PullRequestOAuthConfig['provider'],
  host: string,
): PullRequestOAuthConfig => ({ provider, host, clientId: 'c', clientSecret: 's' });

const ask = async (settings: PullRequestOAuthConfig, body: unknown, init?: ResponseInit) => {
  const fetchFn = jest.fn(async (_url: string, _init?: RequestInit) => Response.json(body, init));
  const account = await fetchProfile(fetchFn, settings, 'the-token', 1000);
  return { account, url: fetchFn.mock.calls[0][0], init: fetchFn.mock.calls[0][1] };
};

describe('fetchProfile', () => {
  it.each([
    {
      settings: config('github', 'github.com'),
      url: 'https://api.github.com/user',
      body: { id: 1, login: 'mona', name: 'Mona Lane', avatar_url: 'https://img.test/1' },
    },
    {
      settings: config('github', 'git.example.com'),
      url: 'https://git.example.com/api/v3/user',
      body: { id: 1, login: 'mona', name: 'Mona Lane', avatar_url: 'https://img.test/1' },
    },
    {
      settings: config('gitlab', 'gitlab.example.com'),
      url: 'https://gitlab.example.com/api/v4/user',
      body: { id: 1, username: 'mona', name: 'Mona Lane', avatar_url: 'https://img.test/1' },
    },
    {
      settings: config('bitbucket', 'bitbucket.org'),
      url: 'https://api.bitbucket.org/2.0/user',
      body: {
        nickname: 'mona',
        display_name: 'Mona Lane',
        links: { avatar: { href: 'https://img.test/1' } },
      },
    },
  ])('asks $url with the token and keeps login, name and picture', async (one) => {
    const { account, url, init } = await ask(one.settings, one.body);
    expect(url).toBe(one.url);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer the-token');
    expect(init?.redirect).toBe('error');
    expect(account).toEqual({ login: 'mona', name: 'Mona Lane', avatar: 'https://img.test/1' });
  });

  it('keeps no email, and no picture address that is not https', async () => {
    const { account } = await ask(config('github', 'github.com'), {
      login: 'mona',
      name: null,
      email: 'mona@example.com',
      avatar_url: 'http://img.test/1',
    });
    expect(account).toEqual({ login: 'mona' });
  });

  it.each([
    ['a refusal', { message: 'Forbidden' }, { status: 403 }],
    ['an answer that names nobody', { id: 7 }, undefined],
    ['an answer that is not an object', ['mona'], undefined],
  ])('is null for %s', async (_label, body, init) => {
    const { account } = await ask(config('gitlab', 'gitlab.com'), body, init);
    expect(account).toBeNull();
  });
});
