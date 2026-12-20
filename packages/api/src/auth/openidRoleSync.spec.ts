import { SystemRoles } from 'librechat-data-provider';
import {
  getOpenIdAdminRoleOutcome,
  getOpenIdRoleSyncOptions,
  getOpenIdRolesForOpenIdSync,
  getLibreChatRolesForOpenIdSync,
  selectOpenIdRole,
  writeIdpRoleChange,
  recordIdpRoleChange,
} from './openidRoleSync';

describe('getOpenIdAdminRoleOutcome', () => {
  it('preserves an existing ADMIN on a mismatched access-token audience', () => {
    expect(
      getOpenIdAdminRoleOutcome({
        kind: 'access',
        source: null,
        roles: undefined,
        adminRole: 'admin',
      }),
    ).toBeUndefined();
  });

  it('demotes an existing ADMIN only when its accepted token lacks the admin claim', () => {
    expect(
      getOpenIdAdminRoleOutcome({
        kind: 'access',
        source: {},
        roles: ['other'],
        adminRole: 'admin',
      }),
    ).toBe(false);
    expect(
      getOpenIdAdminRoleOutcome({
        kind: 'access',
        source: { roles: ['admin'] },
        roles: ['admin'],
        adminRole: 'admin',
      }),
    ).toBe(true);
  });
});

describe('getOpenIdRoleSyncOptions', () => {
  it('defaults role sync and API role sync to disabled', () => {
    expect(getOpenIdRoleSyncOptions({})).toEqual({
      enabled: false,
      apiEnabled: false,
      claimSource: 'id',
      claim: undefined,
      rolePriority: [],
      fallbackRole: undefined,
    });
  });

  it('parses enabled config and comma-separated priority roles', () => {
    expect(
      getOpenIdRoleSyncOptions({
        OPENID_ROLE_SYNC_ENABLED: 'true',
        OPENID_ROLE_SYNC_API_ENABLED: 'true',
        OPENID_ROLE_SYNC_SOURCE: 'access',
        OPENID_ROLE_SYNC_CLAIM: 'roles',
        OPENID_ROLE_SYNC_ROLE_PRIORITY: 'STANDARD-USER, BASIC-USER',
        OPENID_ROLE_SYNC_FALLBACK_ROLE: SystemRoles.USER,
      }),
    ).toEqual({
      enabled: true,
      apiEnabled: true,
      claimSource: 'access',
      claim: 'roles',
      rolePriority: ['STANDARD-USER', 'BASIC-USER'],
      fallbackRole: SystemRoles.USER,
    });
  });

  it('requires claim when role sync is enabled', () => {
    expect(() => getOpenIdRoleSyncOptions({ OPENID_ROLE_SYNC_ENABLED: 'true' })).toThrow(
      'OPENID_ROLE_SYNC_CLAIM is required',
    );
  });

  it('rejects invalid claim sources when enabled', () => {
    expect(() =>
      getOpenIdRoleSyncOptions({
        OPENID_ROLE_SYNC_ENABLED: 'true',
        OPENID_ROLE_SYNC_CLAIM: 'roles',
        OPENID_ROLE_SYNC_SOURCE: 'profile',
      }),
    ).toThrow('OPENID_ROLE_SYNC_SOURCE must be one of');
  });

  it('ignores role-sync-specific settings when the feature is disabled', () => {
    expect(
      getOpenIdRoleSyncOptions({
        OPENID_ROLE_SYNC_SOURCE: 'profile',
        OPENID_ROLE_SYNC_ROLE_PRIORITY: SystemRoles.ADMIN,
        OPENID_ROLE_SYNC_FALLBACK_ROLE: SystemRoles.ADMIN,
      }),
    ).toMatchObject({ enabled: false, apiEnabled: false });
  });

  it('rejects API role sync when global role sync is disabled', () => {
    expect(() =>
      getOpenIdRoleSyncOptions({
        OPENID_ROLE_SYNC_API_ENABLED: 'true',
      }),
    ).toThrow('OPENID_ROLE_SYNC_API_ENABLED requires OPENID_ROLE_SYNC_ENABLED=true');
  });

  it('rejects ADMIN in role priority and fallback role when enabled', () => {
    expect(() =>
      getOpenIdRoleSyncOptions({
        OPENID_ROLE_SYNC_ENABLED: 'true',
        OPENID_ROLE_SYNC_CLAIM: 'roles',
        OPENID_ROLE_SYNC_ROLE_PRIORITY: `STANDARD-USER,${SystemRoles.ADMIN}`,
      }),
    ).toThrow('OPENID_ROLE_SYNC_ROLE_PRIORITY cannot include ADMIN');

    expect(() =>
      getOpenIdRoleSyncOptions({
        OPENID_ROLE_SYNC_ENABLED: 'true',
        OPENID_ROLE_SYNC_CLAIM: 'roles',
        OPENID_ROLE_SYNC_FALLBACK_ROLE: SystemRoles.ADMIN,
      }),
    ).toThrow('OPENID_ROLE_SYNC_FALLBACK_ROLE cannot be ADMIN');
  });
});

describe('getOpenIdRolesForOpenIdSync', () => {
  const previous = process.env.OPENID_ROLE_TOKEN_AUDIENCE;
  beforeAll(() => {
    process.env.OPENID_ROLE_TOKEN_AUDIENCE = 'role-resource';
  });
  afterAll(() => {
    if (previous === undefined) delete process.env.OPENID_ROLE_TOKEN_AUDIENCE;
    else process.env.OPENID_ROLE_TOKEN_AUDIENCE = previous;
  });

  const options = {
    enabled: true,
    apiEnabled: false,
    claimSource: 'id' as const,
    claim: 'roles',
    rolePriority: ['STANDARD-USER'],
  };

  it('extracts a configured claim from the selected source', async () => {
    await expect(
      getOpenIdRolesForOpenIdSync({
        options,
        idToken: 'id-token',
        decodeToken: () => ({ roles: ['STANDARD-USER'] }),
      }),
    ).resolves.toEqual(['STANDARD-USER']);
  });

  it('returns an empty list when the source lacks a usable claim value (applies fallback)', async () => {
    await expect(
      getOpenIdRolesForOpenIdSync({
        options,
        idToken: 'id-token',
        decodeToken: () => ({ roles: { STANDARD_USER: true } }),
      }),
    ).resolves.toEqual([]);
  });

  it('returns undefined when no token source is available (skips sync)', async () => {
    await expect(
      getOpenIdRolesForOpenIdSync({
        options,
        decodeToken: () => ({ roles: ['STANDARD-USER'] }),
      }),
    ).resolves.toBeUndefined();
  });

  it('uses overage resolution for id token groups', async () => {
    await expect(
      getOpenIdRolesForOpenIdSync({
        options: { ...options, claim: 'groups' },
        idToken: 'id-token',
        decodeToken: () => ({ hasgroups: true }),
        resolveGroupOverage: async () => ['group-a'],
      }),
    ).resolves.toEqual(['group-a']);
  });

  it('uses the verified API audience for access roles without accepting a different audience', async () => {
    const input = {
      options: { ...options, claimSource: 'access' as const },
      audience: 'remote-agent-api',
      decodeToken: () => ({}),
    };
    await expect(
      getOpenIdRolesForOpenIdSync({
        ...input,
        accessClaims: { aud: 'remote-agent-api', roles: ['STANDARD-USER'] },
      }),
    ).resolves.toEqual(['STANDARD-USER']);
    await expect(
      getOpenIdRolesForOpenIdSync({
        ...input,
        accessClaims: { aud: 'other-resource', roles: ['STANDARD-USER'] },
      }),
    ).resolves.toBeUndefined();
  });

  it('decodes only the configured access token source', async () => {
    const decodeToken = jest.fn((token: string) => ({ token, aud: 'role-resource' }));

    await expect(
      getOpenIdRolesForOpenIdSync({
        options: { ...options, claimSource: 'access' },
        accessToken: 'access-token',
        idToken: 'id-token',
        decodeToken,
      }),
    ).resolves.toEqual([]);
    expect(decodeToken).toHaveBeenCalledTimes(1);
  });

  it('resolves group overage from an access token source (not just id)', async () => {
    await expect(
      getOpenIdRolesForOpenIdSync({
        options: { ...options, claimSource: 'access', claim: 'groups' },
        accessClaims: {
          aud: 'role-resource',
          _claim_names: { groups: 'src1' },
          _claim_sources: { src1: { endpoint: 'https://graph' } },
        },
        decodeToken: () => ({}),
        resolveGroupOverage: async () => ['group-a'],
      }),
    ).resolves.toEqual(['group-a']);
  });

  it('skips mismatched access roles before group overage or fallback selection', async () => {
    const resolveGroupOverage = jest.fn(async () => ['ADMIN']);
    await expect(
      getOpenIdRolesForOpenIdSync({
        options: { ...options, claimSource: 'access', claim: 'groups' },
        accessClaims: { aud: 'other-resource', hasgroups: true, groups: ['ADMIN'] },
        decodeToken: jest.fn(),
        resolveGroupOverage,
      }),
    ).resolves.toBeUndefined();
    expect(resolveGroupOverage).not.toHaveBeenCalled();
  });

  it('accepts matching access claims and rejects azp-only claims', async () => {
    await expect(
      getOpenIdRolesForOpenIdSync({
        options: { ...options, claimSource: 'access' },
        accessClaims: { aud: ['other', 'role-resource'], roles: ['STANDARD-USER'] },
        decodeToken: jest.fn(),
      }),
    ).resolves.toEqual(['STANDARD-USER']);
    await expect(
      getOpenIdRolesForOpenIdSync({
        options: { ...options, claimSource: 'access' },
        accessClaims: { aud: 'other', azp: 'role-resource', roles: ['ADMIN'] },
        decodeToken: jest.fn(),
      }),
    ).resolves.toBeUndefined();
  });

  it('uses claims for the id source when no id token is available', async () => {
    const decodeToken = jest.fn();
    const claims = { roles: ['STANDARD-USER'] };

    await expect(
      getOpenIdRolesForOpenIdSync({
        options,
        claims,
        decodeToken,
      }),
    ).resolves.toEqual(['STANDARD-USER']);
    expect(decodeToken).not.toHaveBeenCalled();
  });

  it('uses userinfo directly for the userinfo source', async () => {
    const userinfo = { roles: ['STANDARD-USER'] };

    await expect(
      getOpenIdRolesForOpenIdSync({
        options: { ...options, claimSource: 'userinfo' },
        userinfo,
        decodeToken: jest.fn(),
      }),
    ).resolves.toEqual(['STANDARD-USER']);
  });
});

describe('getLibreChatRolesForOpenIdSync', () => {
  it('deduplicates configured roles and returns canonical role names', async () => {
    const getRolesByNames = jest.fn(async (roleNames: string[]) =>
      roleNames.map((roleName) => ({
        name: roleName.toLowerCase() === 'standard-user' ? 'STANDARD-USER' : roleName,
      })),
    );

    await expect(
      getLibreChatRolesForOpenIdSync({
        getRolesByNames,
        rolePriority: [' standard-user ', 'STANDARD-USER'],
        fallbackRole: SystemRoles.USER,
      }),
    ).resolves.toEqual({
      rolePriority: ['STANDARD-USER', 'STANDARD-USER'],
      fallbackRole: SystemRoles.USER,
    });
    expect(getRolesByNames).toHaveBeenCalledTimes(1);
    expect(getRolesByNames).toHaveBeenCalledWith(['standard-user', SystemRoles.USER], 'name');
  });

  it('rejects configured roles that do not exist', async () => {
    const getRolesByNames = jest.fn(async (roleNames: string[]) =>
      roleNames
        .filter((roleName) => roleName !== 'MISSING')
        .map((roleName) => ({ name: roleName })),
    );

    await expect(
      getLibreChatRolesForOpenIdSync({
        getRolesByNames,
        rolePriority: ['STANDARD-USER', 'MISSING'],
        logPrefix: '[openidStrategy]',
      }),
    ).rejects.toThrow('[openidStrategy] OpenID role sync configured roles do not exist: MISSING');
  });

  it('accepts a system fallback role even when a tenant-scoped lookup omits it', async () => {
    // Tenant-scoped getRolesByNames returns only the tenant's own roles, not the
    // globally-provisioned system USER role.
    const getRolesByNames = jest.fn(async (roleNames: string[]) =>
      roleNames
        .filter((roleName) => roleName === 'STANDARD-USER')
        .map((roleName) => ({ name: roleName })),
    );

    await expect(
      getLibreChatRolesForOpenIdSync({
        getRolesByNames,
        rolePriority: ['STANDARD-USER'],
        fallbackRole: SystemRoles.USER,
      }),
    ).resolves.toEqual({
      rolePriority: ['STANDARD-USER'],
      fallbackRole: SystemRoles.USER,
    });
  });
});

describe('selectOpenIdRole', () => {
  it('selects the highest-priority configured role from matching OpenID values', () => {
    expect(
      selectOpenIdRole({
        currentRole: SystemRoles.USER,
        openIdRoleValues: 'BASIC-USER STANDARD-USER',
        rolePriority: ['STANDARD-USER', 'BASIC-USER'],
      }),
    ).toEqual({
      selectedRole: 'STANDARD-USER',
      reason: 'matched_priority',
    });
  });

  it('matches roles case-insensitively and returns the configured canonical role name', () => {
    expect(
      selectOpenIdRole({
        openIdRoleValues: ['standard-user'],
        rolePriority: ['STANDARD-USER'],
      }).selectedRole,
    ).toBe('STANDARD-USER');
  });

  it('uses rolePriority as the ordered assignable role list', () => {
    expect(
      selectOpenIdRole({
        currentRole: 'BASIC-USER',
        openIdRoleValues: ['BASIC-USER', 'STANDARD-USER'],
        rolePriority: ['BASIC-USER', 'STANDARD-USER'],
      }),
    ).toEqual({
      selectedRole: 'BASIC-USER',
      reason: 'matched_priority',
    });
  });

  it('ignores token values that are not in rolePriority or fallbackRole', () => {
    expect(
      selectOpenIdRole({
        currentRole: SystemRoles.USER,
        openIdRoleValues: ['BASIC-USER', 'STANDARD-USER'],
        rolePriority: [],
      }),
    ).toEqual({
      reason: 'no_matching_role',
    });
  });

  it('applies fallback only when no configured role matches', () => {
    expect(
      selectOpenIdRole({
        currentRole: 'BASIC-USER',
        openIdRoleValues: ['UNKNOWN'],
        rolePriority: ['BASIC-USER'],
        fallbackRole: SystemRoles.USER,
      }),
    ).toEqual({
      selectedRole: SystemRoles.USER,
      reason: 'fallback',
    });
  });

  it('does not apply fallback when a priority role already matches', () => {
    expect(
      selectOpenIdRole({
        openIdRoleValues: ['BASIC-USER'],
        rolePriority: ['BASIC-USER'],
        fallbackRole: SystemRoles.USER,
      }),
    ).toEqual({
      selectedRole: 'BASIC-USER',
      reason: 'matched_priority',
    });
  });

  it('keeps the current fallback role when it is present in the OpenID values', () => {
    expect(
      selectOpenIdRole({
        currentRole: SystemRoles.USER,
        openIdRoleValues: [SystemRoles.USER],
        rolePriority: ['BASIC-USER'],
        fallbackRole: SystemRoles.USER,
      }),
    ).toEqual({
      selectedRole: SystemRoles.USER,
      reason: 'kept_current',
    });
  });

  it('does not keep a current role that is outside rolePriority and fallbackRole', () => {
    expect(
      selectOpenIdRole({
        currentRole: 'LOCAL-ROLE',
        openIdRoleValues: ['LOCAL-ROLE'],
        rolePriority: ['STANDARD-USER'],
        fallbackRole: SystemRoles.USER,
      }),
    ).toEqual({
      selectedRole: SystemRoles.USER,
      reason: 'fallback',
    });
  });

  it('selects fallback when the fallback role is present and no priority role matches', () => {
    expect(
      selectOpenIdRole({
        currentRole: 'BASIC-USER',
        openIdRoleValues: [SystemRoles.USER],
        rolePriority: ['STANDARD-USER'],
        fallbackRole: SystemRoles.USER,
      }),
    ).toEqual({
      selectedRole: SystemRoles.USER,
      reason: 'fallback',
    });
  });

  it('excludes ADMIN from generic matching and fallback assignment', () => {
    expect(
      selectOpenIdRole({
        openIdRoleValues: [SystemRoles.ADMIN],
        rolePriority: [SystemRoles.ADMIN],
        fallbackRole: SystemRoles.ADMIN,
      }),
    ).toEqual({
      reason: 'no_matching_role',
    });
  });

  it('ignores unknown normalized values without affecting priority selection', () => {
    expect(
      selectOpenIdRole({
        openIdRoleValues: ['UNKNOWN', 'unknown', 'BASIC-USER', 'ignored'],
        rolePriority: ['BASIC-USER'],
      }),
    ).toEqual({
      selectedRole: 'BASIC-USER',
      reason: 'matched_priority',
    });
  });
});

describe('recordIdpRoleChange', () => {
  it('records an IdP admin grant as a critical user.role_changed entry', async () => {
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await recordIdpRoleChange({
      recordAuditEntry,
      userId: 'u1',
      previousRole: SystemRoles.USER,
      role: SystemRoles.ADMIN,
      source: 'openid_login',
      tenantId: 't1',
    });

    expect(recordAuditEntry).toHaveBeenCalledWith({
      action: 'user.role_changed',
      severity: 'critical',
      actor: { type: 'system', name: 'OpenID role sync' },
      target: { type: 'user', id: 'u1' },
      metadata: { previousRole: SystemRoles.USER, role: SystemRoles.ADMIN, source: 'openid_login' },
      tenantId: 't1',
    });
  });

  it('records a non-admin change at warning severity', async () => {
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await recordIdpRoleChange({
      recordAuditEntry,
      userId: 'u1',
      previousRole: SystemRoles.USER,
      role: 'STAFF',
      source: 'openid_login',
    });

    expect(recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'warning',
        metadata: expect.objectContaining({ role: 'STAFF' }),
      }),
    );
  });

  it('records nothing when the role did not change', async () => {
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);

    await recordIdpRoleChange({
      recordAuditEntry,
      userId: 'u1',
      previousRole: SystemRoles.ADMIN,
      role: SystemRoles.ADMIN,
      source: 'openid_login',
    });

    expect(recordAuditEntry).not.toHaveBeenCalled();
  });

  it('does not throw when the audit write fails', async () => {
    const recordAuditEntry = jest.fn().mockRejectedValue(new Error('audit down'));

    await expect(
      recordIdpRoleChange({
        recordAuditEntry,
        userId: 'u1',
        previousRole: SystemRoles.ADMIN,
        role: SystemRoles.USER,
        source: 'openid_login',
      }),
    ).resolves.toBeUndefined();
  });
});

describe('writeIdpRoleChange', () => {
  /** A sync of user `u1` from `previous` into `role`, whose role lookup answers with `roles`
   * (or rejects with it). */
  function syncInto(
    role: string,
    roles: Array<{ name: string }> | Error,
    previous: string = SystemRoles.USER,
  ) {
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);
    const updateUser = jest.fn().mockResolvedValue({ role });
    const getRolesByNames = jest.fn<
      Promise<Array<{ name: string }>>,
      [string[], (string | string[] | null)?]
    >(async () => {
      if (roles instanceof Error) {
        throw roles;
      }
      return roles;
    });
    const write = () =>
      writeIdpRoleChange({
        userId: 'u1',
        update: { role },
        observedRole: previous,
        updateUser,
        findUser: jest.fn(),
        getRolesByNames,
        recordAuditEntry,
        source: 'openid_login',
      });
    return { write, updateUser, getRolesByNames, recordAuditEntry };
  }

  it('reads back the custom role it assigned and audits the change while the role exists', async () => {
    const sync = syncInto('BASIC-USER', [{ name: 'BASIC-USER' }]);

    await expect(sync.write()).resolves.toEqual({ role: 'BASIC-USER' });

    expect(sync.getRolesByNames).toHaveBeenCalledWith(['BASIC-USER'], 'name');
    expect(sync.updateUser).toHaveBeenCalledTimes(1);
    expect(sync.recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: { previousRole: SystemRoles.USER, role: 'BASIC-USER', source: 'openid_login' },
      }),
    );
  });

  it('reads back no system role', async () => {
    const sync = syncInto(SystemRoles.ADMIN, []);

    await expect(sync.write()).resolves.toEqual({ role: SystemRoles.ADMIN });

    expect(sync.getRolesByNames).not.toHaveBeenCalled();
    expect(sync.recordAuditEntry).toHaveBeenCalledTimes(1);
  });

  it('takes back a role deleted before it read the role back, unaudited, and fails as a missing role', async () => {
    const sync = syncInto('BASIC-USER', []);
    /** Only a role that differs in case is left: the account would still hold a missing name. */
    sync.getRolesByNames.mockResolvedValue([{ name: 'basic-user' }]);

    await expect(sync.write()).rejects.toThrow(
      'OpenID role sync configured roles do not exist: BASIC-USER',
    );

    expect(sync.updateUser).toHaveBeenLastCalledWith(
      'u1',
      { role: SystemRoles.USER, roleToken: expect.any(String) },
      { role: 'BASIC-USER', roleToken: expect.any(String) },
    );
    expect(sync.recordAuditEntry).not.toHaveBeenCalled();
  });

  it('keeps a previous custom role it puts back while that role exists', async () => {
    const sync = syncInto('BASIC-USER', [], 'STANDARD-USER');
    sync.getRolesByNames.mockImplementation(async (names: string[]) =>
      names.includes('STANDARD-USER') ? [{ name: 'STANDARD-USER' }] : [],
    );

    await expect(sync.write()).rejects.toThrow('configured roles do not exist: BASIC-USER');

    expect(sync.updateUser).toHaveBeenCalledTimes(2);
    expect(sync.updateUser).toHaveBeenLastCalledWith(
      'u1',
      { role: 'STANDARD-USER', roleToken: expect.any(String) },
      { role: 'BASIC-USER', roleToken: expect.any(String) },
    );
    expect(sync.recordAuditEntry).not.toHaveBeenCalled();
  });

  it('moves the account on to USER, audited, when the previous role it puts back is gone too', async () => {
    const sync = syncInto('BASIC-USER', [], 'STANDARD-USER');

    await expect(sync.write()).rejects.toThrow('configured roles do not exist: BASIC-USER');

    /** Each compensating write matches the token of the write it undoes, and no later one. */
    const [write, undo, fallback] = sync.updateUser.mock.calls;
    expect(undo[2]).toEqual({ role: 'BASIC-USER', roleToken: write[1].roleToken });
    expect(fallback[2]).toEqual({ role: 'STANDARD-USER', roleToken: undo[1].roleToken });
    expect(undo[1].roleToken).not.toBe(write[1].roleToken);

    expect(sync.getRolesByNames).toHaveBeenLastCalledWith(['STANDARD-USER'], 'name');
    expect(sync.updateUser).toHaveBeenCalledTimes(3);
    expect(sync.updateUser).toHaveBeenLastCalledWith(
      'u1',
      { role: SystemRoles.USER },
      { role: 'STANDARD-USER', roleToken: expect.any(String) },
    );
    expect(sync.recordAuditEntry).toHaveBeenCalledTimes(1);
    expect(sync.recordAuditEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          previousRole: 'STANDARD-USER',
          role: SystemRoles.USER,
          source: 'openid_login',
        },
      }),
    );
  });

  it('moves the account on to USER when a role was recreated under the previous name', async () => {
    const sync = syncInto('BASIC-USER', [], 'STANDARD-USER');
    const standard = [
      [{ _id: 'standard-1', name: 'STANDARD-USER' }],
      [{ _id: 'standard-2', name: 'STANDARD-USER' }],
    ];
    sync.getRolesByNames.mockImplementation(async (names: string[]) =>
      names.includes('STANDARD-USER') ? (standard.shift() ?? []) : [],
    );

    await expect(sync.write()).rejects.toThrow('configured roles do not exist: BASIC-USER');

    expect(sync.updateUser).toHaveBeenLastCalledWith(
      'u1',
      { role: SystemRoles.USER },
      { role: 'STANDARD-USER', roleToken: expect.any(String) },
    );
    expect(sync.recordAuditEntry).toHaveBeenCalledTimes(1);
  });

  it('audits the change when another write moved the account out before the take-back', async () => {
    const sync = syncInto('BASIC-USER', []);
    sync.updateUser.mockResolvedValueOnce({ role: 'BASIC-USER' }).mockResolvedValueOnce(null);

    await expect(sync.write()).rejects.toThrow('configured roles do not exist');

    expect(sync.recordAuditEntry).toHaveBeenCalledTimes(1);
  });

  it('takes back the role and fails with the read error when the role cannot be read back', async () => {
    const sync = syncInto('BASIC-USER', new Error('database unreachable'));

    await expect(sync.write()).rejects.toThrow('database unreachable');

    expect(sync.updateUser).toHaveBeenLastCalledWith(
      'u1',
      { role: SystemRoles.USER, roleToken: expect.any(String) },
      { role: 'BASIC-USER', roleToken: expect.any(String) },
    );
    expect(sync.recordAuditEntry).not.toHaveBeenCalled();
  });

  it('audits the change it could not take back', async () => {
    const sync = syncInto('BASIC-USER', []);
    sync.updateUser
      .mockResolvedValueOnce({ role: 'BASIC-USER' })
      .mockRejectedValueOnce(new Error('database unreachable'));

    await expect(sync.write()).rejects.toThrow('configured roles do not exist');

    expect(sync.recordAuditEntry).toHaveBeenCalledTimes(1);
  });

  it('throws instead of writing when the stored role changes before every attempt', async () => {
    const recordAuditEntry = jest.fn().mockResolvedValue(undefined);
    let reads = 0;
    const updateUser = jest.fn().mockResolvedValue(null);
    const findUser = jest.fn(async () => ({ role: `ROLE-${++reads}` }));

    await expect(
      writeIdpRoleChange({
        userId: 'u1',
        update: { role: SystemRoles.ADMIN },
        observedRole: SystemRoles.USER,
        updateUser,
        findUser,
        getRolesByNames: jest.fn(),
        recordAuditEntry,
        source: 'openid_login',
      }),
    ).rejects.toThrow('kept changing');

    expect(updateUser).toHaveBeenCalledTimes(3);
    expect(updateUser).toHaveBeenNthCalledWith(
      1,
      'u1',
      { role: SystemRoles.ADMIN, roleToken: expect.any(String) },
      { role: 'USER' },
    );
    expect(updateUser).toHaveBeenNthCalledWith(
      3,
      'u1',
      { role: SystemRoles.ADMIN, roleToken: expect.any(String) },
      { role: 'ROLE-2' },
    );
    expect(recordAuditEntry).not.toHaveBeenCalled();
  });
});
