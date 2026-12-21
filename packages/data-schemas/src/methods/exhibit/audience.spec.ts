import { Types } from 'mongoose';
import { PermissionBits, PrincipalType } from 'librechat-data-provider';
import { audienceOf } from './audience';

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
