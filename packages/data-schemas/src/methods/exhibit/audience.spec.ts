import { Types } from 'mongoose';
import { PermissionBits, PrincipalType } from 'librechat-data-provider';
import { audienceOf, isOnlyKeeper } from './audience';

const now = new Date('2026-01-01T12:00:00Z');
const past = new Date(now.getTime() - 1);
const future = new Date(now.getTime() + 1);
const { USER, GROUP, ROLE, PUBLIC } = PrincipalType;

const grant = (
  principalType: PrincipalType,
  expiredAt?: Date,
  permBits: number = PermissionBits.VIEW,
) => ({
  principalType,
  principalId: new Types.ObjectId(),
  permBits,
  expiredAt,
});

describe('audienceOf', () => {
  it.each([
    ['owner', [grant(USER)]],
    ['owner', []],
    ['users', [grant(USER), grant(USER)]],
    ['groups', [grant(USER), grant(GROUP)]],
    ['groups', [grant(USER), grant(USER), grant(ROLE)]],
    ['everyone', [grant(USER), grant(GROUP), grant(PUBLIC)]],
    ['everyone', [grant(PUBLIC), grant(USER)]],
  ])('is %s for the widest grant', (audience, grants) => {
    expect(audienceOf(grants, now)).toBe(audience);
  });

  it('ignores a grant from the moment it expires', () => {
    expect(audienceOf([grant(USER), grant(PUBLIC, past)], now)).toBe('owner');
    expect(audienceOf([grant(USER), grant(PUBLIC, now)], now)).toBe('owner');
    expect(audienceOf([grant(USER), grant(PUBLIC, future)], now)).toBe('everyone');
  });

  it('ignores a grant that does not let anyone see it', () => {
    expect(audienceOf([grant(USER), grant(GROUP, undefined, 0)], now)).toBe('owner');
  });

  it('counts a person once, however many grants they have', () => {
    const one = grant(USER);
    expect(audienceOf([one, { ...one, principalId: one.principalId.toString() }], now)).toBe(
      'owner',
    );
  });
});

describe('isOnlyKeeper', () => {
  const { VIEW, EDIT, SHARE } = PermissionBits;
  const own = grant(USER, undefined, VIEW | EDIT | SHARE);
  const me = own.principalId.toString();
  const isMine = (...others: ReturnType<typeof grant>[]) => isOnlyKeeper([own, ...others], me, now);

  it('is true for the one person who can change it, whoever else sees it', () => {
    expect(isMine()).toBe(true);
    expect(isMine(grant(USER), grant(GROUP), grant(PUBLIC))).toBe(true);
    expect(isMine(grant(USER, past, VIEW | EDIT))).toBe(true);
  });

  it.each([
    ['another person can change it', grant(USER, undefined, VIEW | EDIT)],
    ['another person can pass it on', grant(USER, undefined, VIEW | SHARE)],
    ['a group can change it', grant(GROUP, undefined, VIEW | EDIT)],
    ['a role can change it', grant(ROLE, future, VIEW | EDIT)],
  ])('is false when %s', (_reason, other) => {
    expect(isMine(other)).toBe(false);
  });

  it('is false for somebody who cannot change it themselves', () => {
    const other = new Types.ObjectId().toString();
    expect(isOnlyKeeper([own], other, now)).toBe(false);
    expect(isOnlyKeeper([], other, now)).toBe(false);
    expect(isOnlyKeeper([{ ...own, permBits: VIEW | SHARE }], me, now)).toBe(false);
    expect(isOnlyKeeper([{ ...own, expiredAt: past }], me, now)).toBe(false);
  });
});
