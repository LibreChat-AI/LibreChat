import { getVisibleAgentServers } from './summary';

const user = { id: 'user', role: 'USER' };
const deps = () => ({
  canUseServers: jest.fn(async () => true),
  getAccessibleMCPServers: jest.fn(async () => ({ linear: {}, other: {} })),
});

describe('getVisibleAgentServers', () => {
  it('names only the servers in the list of the person', async () => {
    const own = deps();
    await expect(getVisibleAgentServers(['linear', 'private'], user, own)).resolves.toEqual([
      'linear',
    ]);
    expect(own.getAccessibleMCPServers).toHaveBeenCalledWith('user', 'USER');
  });

  it('names none to a person who may not use MCP servers', async () => {
    const own = { ...deps(), canUseServers: async () => false };
    await expect(getVisibleAgentServers(['linear'], user, own)).resolves.toEqual([]);
  });

  it('reads nothing for an agent without servers', async () => {
    const own = deps();
    await expect(getVisibleAgentServers([], user, own)).resolves.toEqual([]);
    await expect(getVisibleAgentServers(undefined, user, own)).resolves.toEqual([]);
    expect(own.canUseServers).not.toHaveBeenCalled();
    expect(own.getAccessibleMCPServers).not.toHaveBeenCalled();
  });

  it('is unknown, not empty, when the list cannot be read', async () => {
    const own = {
      ...deps(),
      getAccessibleMCPServers: async () => {
        throw new Error('registry down');
      },
    };
    await expect(getVisibleAgentServers(['linear'], user, own)).resolves.toBeUndefined();
  });
});
