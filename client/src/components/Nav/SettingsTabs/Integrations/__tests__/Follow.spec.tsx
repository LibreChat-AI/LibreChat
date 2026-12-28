import type { AdminConnection } from 'librechat-data-provider';
import type { FollowState } from '../Follow';
import { followText, isHeld } from '../Follow';

jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

const one = (overrides: Partial<AdminConnection> = {}): AdminConnection => ({
  id: 'c1',
  provider: 'github',
  installation: '1',
  account: { id: '1', name: 'acme' },
  status: 'active',
  createdBy: 'u1',
  ...overrides,
});
const paused = one({ status: 'suspended', operatorSuspended: true });
const pausedThere = one({ status: 'suspended', operatorSuspended: false });

const base: FollowState = {
  account: 'active',
  connections: [one()],
  canManage: true,
  installable: true,
  app: true,
  tokens: false,
};
const member = { canManage: false, installable: false };
/** A person's own account: it sends only the repositories an event trigger watches. */
const byToken = one({ id: 'c2', kind: 'github_token' });

describe('followText', () => {
  it.each<[string, Partial<FollowState>, string | null]>([
    ['both are there', {}, 'ready'],
    ['one of two organizations is paused', { connections: [paused, one()] }, 'ready'],
    ['only a connected account sends events', { connections: [byToken] }, 'triggers'],
    ['an organization sends events too', { connections: [byToken, one()] }, 'ready'],
    [
      'the account behind the only trigger is signed out',
      { connections: [one({ kind: 'github_token', integration: 'a2' })], lapsed: new Set(['a2']) },
      'reconnect',
    ],
    [
      'only a connected account is paused',
      { connections: [one({ ...paused, kind: 'github_token' })] },
      'paused',
    ],
    ['the account is missing', { account: 'none' }, 'connect'],
    ['the sign-in ended', { account: 'ended' }, 'reconnect'],
    [
      'the sign-in ended and nothing is installed',
      { account: 'ended', connections: [] },
      'reconnect',
    ],
    ['nothing is there', { account: 'none', connections: [] }, 'both'],
    ['the app is missing, for an admin', { connections: [] }, 'install'],
    ['the app is missing, for a member', { connections: [], ...member }, 'ask'],
    ['a member can connect a token instead', { connections: [], ...member, tokens: true }, null],
    ['the server has no second part', { connections: [], installable: false, app: false }, null],
    ['an admin can resume', { connections: [paused] }, 'resume'],
    ['a member cannot resume', { connections: [paused], ...member }, 'paused'],
    ['only GitHub can resume', { connections: [pausedThere] }, 'paused'],
  ])('when %s', (_label, change, expected) => {
    expect(followText({ ...base, ...change })).toBe(
      expected == null ? null : `com_ui_integrations_follow_${expected}`,
    );
  });
});

describe('isHeld', () => {
  it('is what an operator can resume; an older server does not say who paused it', () => {
    expect([one(), paused, pausedThere, one({ status: 'suspended' })].map(isHeld)).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });
});
