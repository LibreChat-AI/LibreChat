import { authorizeAgentTools } from './authorizeTools';

describe('authorizeAgentTools', () => {
  it('keeps listed tools and actions, and drops names inherited from Object', async () => {
    const tools = await authorizeAgentTools(
      {
        tools: ['calculator', 'get_action_domain', 'constructor', 'toString', '__proto__'],
        userId: 'user-1',
        availableTools: { calculator: {} },
      },
      { getAllServerConfigs: jest.fn(), canUseServers: jest.fn() },
    );

    expect(tools).toEqual(['calculator', 'get_action_domain']);
  });
});
