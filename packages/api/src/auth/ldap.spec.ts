import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import { findLdapUser, resolveLdapId } from './ldap';

describe('resolveLdapId', () => {
  const entry = { employeeId: 'e1', uid: 'u1', sAMAccountName: 's1', mail: 'm1@example.com' };

  it('prefers the configured attribute, then uid, sAMAccountName and mail', () => {
    expect(resolveLdapId(entry, 'employeeId')).toBe('e1');
    expect(resolveLdapId(entry)).toBe('u1');
    expect(resolveLdapId({ ...entry, uid: undefined })).toBe('s1');
    expect(resolveLdapId({ mail: entry.mail }, 'employeeId')).toBe('m1@example.com');
  });

  it('names the attributes to configure when none holds an id', () => {
    const error = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    expect(resolveLdapId({ cn: 'Alice' }, 'employeeId')).toBeNull();
    expect(error).toHaveBeenCalledWith(
      expect.stringMatching(/employeeId, uid, sAMAccountName, mail.*LDAP_ID/),
    );
    error.mockRestore();
  });
});

describe('findLdapUser', () => {
  it.each([undefined, ''])('fails without a lookup when the id is %p', async (ldapId) => {
    const findUser = jest.fn().mockResolvedValue({ _id: 'u1', provider: 'ldap' });

    const result = await findLdapUser({ findUser, ldapId: ldapId as string });

    expect(result).toEqual({ user: null, error: ErrorTypes.AUTH_FAILED });
    expect(findUser).not.toHaveBeenCalled();
  });
});
