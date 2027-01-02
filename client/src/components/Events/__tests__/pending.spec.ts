import {
  MAX_AGE_MS,
  callbackUrl,
  returnPath,
  fromQuery,
  remember,
  leave,
  clear,
  stage,
  take,
} from '../pending';

const STATE = 'aaa.bbb.ccc';
const NOW = Date.UTC(2026, 10, 30, 12, 0, 0);

function visit(path: string) {
  window.history.replaceState(null, '', path);
}

beforeEach(() => {
  window.sessionStorage.clear();
  visit('/events/connect/github');
});

describe('fromQuery', () => {
  it('reads an install callback: code, installation and state', () => {
    expect(
      fromQuery(
        'github',
        `?code=abc123&installation_id=4400&setup_action=install&state=${STATE}`,
        NOW,
      ),
    ).toEqual({
      provider: 'github',
      state: STATE,
      code: 'abc123',
      installation: '4400',
      savedAt: NOW,
    });
  });

  it('reads an authorization that names no installation', () => {
    expect(fromQuery('github', `?code=abc123&state=${STATE}`, NOW)).toEqual({
      provider: 'github',
      state: STATE,
      code: 'abc123',
      savedAt: NOW,
    });
  });

  it("reads Linear's callback: a code and the state, and no installation", () => {
    expect(fromQuery('linear', '?code=lin_code_1&state=aaa.bbb.ccc', 5)).toEqual({
      provider: 'linear',
      state: 'aaa.bbb.ccc',
      code: 'lin_code_1',
      savedAt: 5,
    });
  });

  it('reads a cancelled authorization as cancelled, with no code', () => {
    expect(
      fromQuery('github', `?error=access_denied&error_description=nope&state=${STATE}`, NOW),
    ).toEqual({ provider: 'github', state: STATE, cancelled: true, savedAt: NOW });
  });

  it.each([
    ['no state', '?code=abc123&installation_id=4400'],
    ['a state that is not a signed token', '?code=abc123&state=nope'],
    ['no code', `?installation_id=4400&state=${STATE}`],
    ['a code with characters no code has', `?code=a%20b<script>&state=${STATE}`],
    ['nothing', ''],
  ])('reads nothing from %s', (_name, search) => {
    expect(fromQuery('github', search, NOW)).toBeUndefined();
  });

  it('drops an installation that is not a number rather than passing it on', () => {
    expect(fromQuery('github', `?code=abc123&installation_id=../x&state=${STATE}`, NOW)).toEqual({
      provider: 'github',
      state: STATE,
      code: 'abc123',
      savedAt: NOW,
    });
  });
});

describe('take', () => {
  it('takes the callback off the address at once, and keeps it for this tab', () => {
    visit(`/events/connect/github?code=abc123&installation_id=4400&state=${STATE}`);

    const pending = take('github', NOW);

    expect(pending).toMatchObject({ code: 'abc123', installation: '4400', state: STATE });
    expect(window.location.pathname).toBe('/events/connect/github');
    expect(window.location.search).toBe('');
    expect(window.location.href).not.toContain('abc123');
    // What a sign-in on the way comes back to.
    expect(take('github', NOW + 1000)).toEqual(pending);
  });

  it('scrubs before routing and carries the current callback even if tab storage rejects it', () => {
    const write = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError');
    });
    visit(`/events/connect/github?code=abc123&state=${STATE}#fragment`);

    stage('github', NOW);

    expect(window.location.href).toBe(`${window.location.origin}/events/connect/github`);
    expect(take('github', NOW)).toMatchObject({ code: 'abc123', state: STATE });
    clear();
    expect(take('github', NOW)).toBeUndefined();
    write.mockRestore();
  });

  it('takes a query that is no callback off the address too, and keeps nothing', () => {
    visit('/events/connect/github?code=abc123');

    expect(take('github', NOW)).toBeUndefined();
    expect(window.location.search).toBe('');
    expect(take('github', NOW)).toBeUndefined();
  });

  it('forgets a kept callback once the install state can no longer be good', () => {
    visit(`/events/connect/github?code=abc123&installation_id=4400&state=${STATE}`);
    take('github', NOW);

    expect(take('github', NOW + MAX_AGE_MS)).toBeUndefined();
    expect(window.sessionStorage.length).toBe(0);
  });

  it('gives back nothing once it is cleared, and nothing it did not write itself', () => {
    visit(`/events/connect/github?code=abc123&installation_id=4400&state=${STATE}`);
    take('github', NOW);
    clear();
    expect(take('github', NOW)).toBeUndefined();

    window.sessionStorage.setItem(
      'events_connect_pending',
      JSON.stringify({ provider: 'github', state: 'not-a-token', code: 'abc123', savedAt: NOW }),
    );
    expect(take('github', NOW)).toBeUndefined();
    window.sessionStorage.setItem('events_connect_pending', '{not json');
    expect(take('github', NOW)).toBeUndefined();
  });
});

describe('leaving and coming back', () => {
  it('follows an https address and remembers where from', () => {
    visit('/c/new?agent_id=agent_1');
    const go = jest.fn();

    expect(leave('https://github.com/apps/example/installations/new?state=x', go)).toBe(true);

    expect(go).toHaveBeenCalledWith('https://github.com/apps/example/installations/new?state=x');
    expect(returnPath()).toBe('/c/new?agent_id=agent_1');
  });

  it('keeps a valid stored return path when retrying from the callback page, and drops an invalid one', () => {
    const target = '/workspace/automations/activity?subscription=new&provider=github';
    const go = jest.fn();
    visit(target);
    expect(leave('https://github.com/apps/example/installations/new?state=s1', go)).toBe(true);

    visit('/events/connect/github');
    expect(leave('https://github.com/apps/example/installations/new?state=s2', go)).toBe(true);
    expect(returnPath()).toBe(target);
    expect(leave('https://github.com/apps/example/installations/new?state=s3', go)).toBe(true);
    expect(returnPath()).toBe(target);

    remember('//evil.example/x');
    expect(leave('https://github.com/apps/example/installations/new?state=s4', go)).toBe(true);
    expect(returnPath()).toBeUndefined();
    expect(window.sessionStorage.getItem('events_connect_return')).toBeNull();
  });

  it.each(['javascript:alert(1)', 'http://github.com/apps/example', 'not a url', ''])(
    'does not follow %s',
    (url) => {
      const go = jest.fn();
      expect(leave(url, go)).toBe(false);
      expect(go).not.toHaveBeenCalled();
    },
  );

  it.each([
    '//evil.example/x',
    '/\\evil.example/x',
    '/\t/evil.example/x',
    'https://evil.example/x',
    '/EVENTS/CONNECT/github',
    '',
  ])('leads back nowhere for %s', (path) => {
    remember(path);
    expect(returnPath()).toBeUndefined();
  });

  it("names this app's own connect page as the callback address", () => {
    expect(callbackUrl('github')).toBe(`${window.location.origin}/events/connect/github`);
  });
});
