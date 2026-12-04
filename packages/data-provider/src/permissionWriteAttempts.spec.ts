import { configSchema, permissionWriteAttemptsSchema } from './config';

describe('permission write retry budget', () => {
  test('defaults once and retains an operator-supplied budget in librechat.yaml', () => {
    expect(permissionWriteAttemptsSchema.parse(undefined)).toBe(3);
    expect(configSchema.parse({ version: '1.3.1', permissions: {} }).permissions).toEqual({
      maxWriteAttempts: 3,
      leaseTtlMs: 30000,
      roleRenameLeaseTtlMs: 60000,
      leaseWaitMs: 3000,
      leasePollMs: 50,
      leaseIndexBuildWaitMs: 2000,
    });
    expect(
      configSchema.parse({ version: '1.3.1', permissions: { maxWriteAttempts: 7 } }).permissions,
    ).toEqual({
      maxWriteAttempts: 7,
      leaseTtlMs: 30000,
      roleRenameLeaseTtlMs: 60000,
      leaseWaitMs: 3000,
      leasePollMs: 50,
      leaseIndexBuildWaitMs: 2000,
    });
    expect(
      configSchema.parse({
        version: '1.3.1',
        permissions: {
          leaseTtlMs: 60000,
          roleRenameLeaseTtlMs: 95000,
          leaseWaitMs: 5000,
          leasePollMs: 75,
          leaseIndexBuildWaitMs: 4000,
        },
      }).permissions,
    ).toEqual({
      maxWriteAttempts: 3,
      leaseTtlMs: 60000,
      roleRenameLeaseTtlMs: 95000,
      leaseWaitMs: 5000,
      leasePollMs: 75,
      leaseIndexBuildWaitMs: 4000,
    });
  });
  test.each([NaN, Infinity, -1, 0, 1.5, 101])('rejects %s', (value) => {
    expect(permissionWriteAttemptsSchema.safeParse(value).success).toBe(false);
  });
});

describe('permission lease limits', () => {
  test.each([
    [{ roleRenameLeaseTtlMs: 999 }],
    [{ roleRenameLeaseTtlMs: 600001 }],
    [{ leaseTtlMs: 999 }],
    [{ leaseTtlMs: 600001 }],
    [{ leaseWaitMs: -1 }],
    [{ leasePollMs: 0 }],
    [{ leaseIndexBuildWaitMs: 60001 }],
    [{ leaseWaitMs: 60001 }],
    [{ leaseTtlMs: 1.5 }],
  ])('rejects %j', (permissions) => {
    expect(configSchema.safeParse({ version: '1.3.1', permissions }).success).toBe(false);
  });
});

describe('group membership re-sync interval', () => {
  test('is off unless an operator sets it', () => {
    const { permissions } = configSchema.parse({ version: '1.3.1', permissions: {} });
    expect(permissions).not.toHaveProperty('groupSyncIntervalMinutes');
  });

  test.each([5, 60, 1440])('accepts %s minutes', (groupSyncIntervalMinutes) => {
    const { permissions } = configSchema.parse({
      version: '1.3.1',
      permissions: { groupSyncIntervalMinutes },
    });
    expect(permissions?.groupSyncIntervalMinutes).toBe(groupSyncIntervalMinutes);
  });

  test.each([0, 4, 1441, 7.5, -60, '60'])('rejects %j', (groupSyncIntervalMinutes) => {
    expect(
      configSchema.safeParse({ version: '1.3.1', permissions: { groupSyncIntervalMinutes } })
        .success,
    ).toBe(false);
  });
});
