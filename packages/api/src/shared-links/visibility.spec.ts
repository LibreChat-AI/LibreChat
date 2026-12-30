import { Permissions } from 'librechat-data-provider';
import { isPublicOnCreation } from './visibility';

const sharer = { [Permissions.SHARE]: true, [Permissions.SHARE_PUBLIC]: true };

describe('isPublicOnCreation', () => {
  it('starts a link private for a user who can open it afterwards', () => {
    expect(isPublicOnCreation(sharer, undefined)).toBe(false);
    expect(isPublicOnCreation(sharer, true)).toBe(false);
    expect(isPublicOnCreation(sharer, { public: true })).toBe(false);
  });

  it('opens a link at creation with publicByDefault', () => {
    expect(isPublicOnCreation(sharer, { publicByDefault: true })).toBe(true);
  });

  it('opens a link at creation for a user who has no access window', () => {
    const publicOnly = { [Permissions.SHARE]: false, [Permissions.SHARE_PUBLIC]: true };

    expect(isPublicOnCreation(publicOnly, undefined)).toBe(true);
  });

  it('never opens a link for a user who may not share publicly', () => {
    const peopleOnly = { [Permissions.SHARE]: true, [Permissions.SHARE_PUBLIC]: false };

    expect(isPublicOnCreation(peopleOnly, { publicByDefault: true })).toBe(false);
    expect(isPublicOnCreation(undefined, { publicByDefault: true })).toBe(false);
  });
});
