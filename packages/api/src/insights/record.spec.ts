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

  it('counts only calls on a resumed turn, whose first part counted the rest', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const usage = createConfiguredTurnUsage(
      { usageStats: true },
      { user, isResume: true },
      { getSecret: () => 'key', write },
    );
    expect(usage?.agents).toBeUndefined();
    usage?.skill('skill-1');
    usage?.prompt('prompt-1');
    usage?.mcp('server-1', true);
    usage?.tool('lookup');
    await new Promise((resolve) => setImmediate(resolve));

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'mcp', itemId: 'server-1', failed: true }),
      expect.objectContaining({ kind: 'tool', itemId: 'lookup' }),
    );
  });

  it('writes an MCP call and its tool together', async () => {
    const write = jest.fn().mockResolvedValue(undefined);
    const usage = createConfiguredTurnUsage(
      { usageStats: true },
      { user },
      { getSecret: () => 'key', write },
    );
    usage?.mcp('server-1', true);
    usage?.tool('lookup_mcp_server', 'failed');
    await new Promise((resolve) => setImmediate(resolve));

    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'mcp', itemId: 'server-1', failed: true }),
      expect.objectContaining({ kind: 'tool', itemId: 'lookup_mcp_server', cause: 'failed' }),
    );
  });
});
