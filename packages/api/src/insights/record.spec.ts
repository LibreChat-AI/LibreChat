import { createConfiguredTurnUsage } from './record';

describe('createConfiguredTurnUsage', () => {
  const user = { id: 'user-1', tenantId: 'tenant-1' };

  it('reads no key and records nothing while usage stats are off', () => {
    const getSecret = jest.fn(() => 'key');
    const usage = createConfiguredTurnUsage({ usageStats: false }, { user }, { getSecret });

    expect(usage).toBeUndefined();
    expect(getSecret).not.toHaveBeenCalled();
  });

  it('records with the key and the retention the settings ask for', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const usage = createConfiguredTurnUsage(
      { usageStats: true, usageStatsRetentionDays: 7 },
      { user },
      { getSecret: () => 'key', write },
    );
    usage?.prompt('prompt-1');
    await new Promise((resolve) => setImmediate(resolve));

    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'prompt',
        itemId: 'prompt-1',
        userId: 'user-1',
        tenantId: 'tenant-1',
        secret: 'key',
        retentionDays: 7,
      }),
    );
  });

  it('records nothing for a resumed turn', () => {
    const usage = createConfiguredTurnUsage(
      { usageStats: true },
      { user, isResume: true },
      { getSecret: () => 'key', write: jest.fn() },
    );

    expect(usage).toBeUndefined();
  });
});
