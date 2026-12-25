import { owns, actingPrincipal } from './principal';

describe('the principal a run is held to', () => {
  it('is read from an authenticated user, with a tenant only where the user has one', () => {
    expect(actingPrincipal({ id: 'owner', tenantId: 'tenant' })).toEqual({
      userId: 'owner',
      tenantId: 'tenant',
    });
    expect(actingPrincipal({ id: 'owner' })).toEqual({ userId: 'owner' });
    expect(actingPrincipal({ id: 'owner', tenantId: null })).toEqual({ userId: 'owner' });
    expect(Object.isFrozen(actingPrincipal({ id: 'owner', tenantId: 'tenant' }))).toBe(true);
  });

  it.each([undefined, null, {}, { id: '' }, { id: null }, { tenantId: 'tenant' }])(
    'is nobody for %p',
    (user) => {
      expect(actingPrincipal(user)).toBeUndefined();
    },
  );

  const owner = { userId: 'owner', tenantId: 'tenant' };

  it('owns an identity with the same owner in the same tenant', () => {
    expect(owns(owner, { ownerId: 'owner', tenantId: 'tenant' })).toBe(true);
  });

  it('owns an identity in no tenant only when it is in none itself', () => {
    // A deployment without tenants: the identity stores null, the principal carries nothing.
    expect(owns({ userId: 'owner' }, { ownerId: 'owner', tenantId: null })).toBe(true);
    expect(owns({ userId: 'owner' }, { ownerId: 'owner' })).toBe(true);
    expect(owns(owner, { ownerId: 'owner', tenantId: null })).toBe(false);
    expect(owns({ userId: 'owner' }, { ownerId: 'owner', tenantId: 'tenant' })).toBe(false);
  });

  it('owns nothing in another tenant, of another owner, or as nobody', () => {
    expect(owns(owner, { ownerId: 'owner', tenantId: 'other' })).toBe(false);
    expect(owns(owner, { ownerId: 'other', tenantId: 'tenant' })).toBe(false);
    expect(owns(undefined, { ownerId: 'owner', tenantId: 'tenant' })).toBe(false);
    expect(owns(undefined, { ownerId: 'owner', tenantId: null })).toBe(false);
  });
});
