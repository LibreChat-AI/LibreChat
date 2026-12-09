import { getHiddenMCPServerNames, getMCPServerInstructions } from './instructions';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { MCPManager } from '~/mcp/MCPManager';

jest.mock('~/mcp/registry/MCPServersRegistry', () => ({
  MCPServersRegistry: { getInstance: jest.fn() },
}));
jest.mock('~/mcp/MCPManager', () => ({
  MCPManager: { getInstance: jest.fn() },
}));

describe('getMCPServerInstructions', () => {
  it('reads as the system prompt does, in server-name order, with the request connections', async () => {
    const getInstructions = jest.fn().mockResolvedValue({ files: 'Files rule' });
    (MCPManager.getInstance as jest.Mock).mockReturnValue({ getInstructions });
    const user = { id: 'u1', role: 'USER' };
    const options = { requestScopedConnections: { connections: new Map(), pending: new Map() } };
    const configServers = {};
    expect(
      await getMCPServerInstructions(['github', 'files'], configServers, user, options as never),
    ).toEqual({ files: 'Files rule' });
    expect(getInstructions).toHaveBeenCalledWith(['files', 'github'], configServers, user, options);
  });
});

describe('getHiddenMCPServerNames', () => {
  const getInstance = MCPServersRegistry.getInstance as jest.Mock;

  it('lets a failed read propagate instead of treating every server as visible', async () => {
    getInstance.mockReturnValue({
      getUserHiddenServerNames: jest.fn().mockRejectedValue(new Error('config unreadable')),
    });
    await expect(getHiddenMCPServerNames({ id: 'u1' })).rejects.toThrow('config unreadable');
  });
});
