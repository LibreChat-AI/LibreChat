import { PROVISIONING_TOOL_NAMES } from '~/tools/provisioning/tools';
import { SubmitPersonaCardsToolName } from '~/tools/personas/cards';
import { authorizeAgentTools } from './authorizeTools';

describe('authorizeAgentTools', () => {
  it('keeps the native persona-card submission tool during agent writes', async () => {
    const result = await authorizeAgentTools(
      {
        tools: [SubmitPersonaCardsToolName],
        userId: 'user-1',
        availableTools: {},
      },
      {
        canUseServers: async () => true,
        getAllServerConfigs: async () => ({}),
      },
    );

    expect(result).toEqual([SubmitPersonaCardsToolName]);
  });

  it('keeps native resource and legacy proxy provisioning tools during agent writes', async () => {
    const result = await authorizeAgentTools(
      {
        tools: [...PROVISIONING_TOOL_NAMES],
        userId: 'user-1',
        availableTools: {},
      },
      {
        canUseServers: async () => true,
        getAllServerConfigs: async () => ({}),
      },
    );

    expect(result).toEqual(PROVISIONING_TOOL_NAMES);
  });
});
