import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import { createLdapVerify, findLdapUser, ldapProfile, resolveLdapId } from './ldap';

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

describe('ldapProfile', () => {
  it('keeps opaque IDs distinct and produces stable bounded addresses', () => {
    const ids = [
      'A',
      'a',
      ' a ',
      'cn=Lee,ou=Users',
      'é'.repeat(1000),
      Buffer.from([255, 0, 1]).toString('base64'),
    ];
    const addresses = ids.map((id) => ldapProfile({}, id, {})?.email);
    expect(new Set(addresses).size).toBe(ids.length);
    for (const [i, id] of ids.entries()) {
      expect(addresses[i]).toMatch(/^[a-f0-9]{64}@ldap[.]local$/);
      expect(ldapProfile({}, id, {})?.email).toBe(addresses[i]);
    }
  });

  it('falls back to mail or the ID when configured attributes are blank', () => {
    const fields = { email: 'businessMail' };
    const entry = { businessMail: ['  '], mail: 'alex@example.com' };
    expect(ldapProfile(entry, 'one', fields)?.email).toBe(entry.mail);
    expect(ldapProfile({ mail: ['', entry.mail] }, 'one', fields)?.email).toBe(entry.mail);
    expect(ldapProfile({ ...entry, mail: ' ' }, 'one', fields)?.email).toBe(
      ldapProfile({}, 'one', fields)?.email,
    );
  });

  it('reads configured list attributes without flattening the whole entry', () => {
    expect(
      ldapProfile(
        {
          aliases: ['alex', 'lee'],
          emails: ['a@example.com', 'b@example.com'],
          first: ['Alex', 'Jo'],
          last: 'Lee',
        },
        'one',
        { username: 'aliases', email: 'emails', fullName: 'first,last' },
      ),
    ).toMatchObject({ username: 'alex', email: 'a@example.com', name: 'Alex Jo Lee' });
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

describe('createLdapVerify missing email logging', () => {
  it('does not warn when the directory entry supplies an email attribute', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const verify = createLdapVerify(jest.fn().mockResolvedValue(undefined), {});

    await verify({ uid: 'u1', mail: 'alice@example.com' }, jest.fn());

    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('logs only attribute names once per process when directory entries have no email', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const login = jest.fn().mockResolvedValue(undefined);
    const verify = createLdapVerify(login, { email: 'businessMail' });
    const firstEntry = {
      uid: 'user-uid-42',
      cn: 'Alice Example',
      employeeNumber: 'emp-99999',
    };
    const secondEntry = {
      uid: 'user-uid-43',
      cn: 'Bob Example',
    };

    await verify(firstEntry, jest.fn());
    await verify(secondEntry, jest.fn());
    await createLdapVerify(login, { email: 'businessMail' })(secondEntry, jest.fn());

    expect(login).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('uid');
    expect(logged).toContain('cn');
    expect(logged).toContain('employeeNumber');
    expect(logged).not.toContain('user-uid-42');
    expect(logged).not.toContain('Alice Example');
    expect(logged).not.toContain('emp-99999');
    expect(logged).not.toContain('@ldap.local');
    warn.mockRestore();
  });
});
