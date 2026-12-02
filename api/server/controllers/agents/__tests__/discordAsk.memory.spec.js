const { applyDiscordAskMemoryPolicy } = require('@librechat/api');
const { AgentCapabilities } = require('librechat-data-provider');
const { resolveMemoryAvailability } = require('~/server/services/Endpoints/agents/skillDeps');
const AgentClient = require('../client');
const db = require('~/models');

describe.each([false, true])('Discord ask personal memory, public=%s', (visible) => {
  it('skips memory retrieval, extraction and writable tools for an otherwise eligible account', async () => {
    const req = {
      _isAgentTrigger: true,
      body: {
        public: visible,
        agentTrigger: { event: { type: 'discord.ask', source: { type: 'discord' } } },
      },
      user: { id: 'owner', personalization: { memories: true } },
      config: { memory: { disabled: false } },
    };
    const read = jest.spyOn(db, 'getFormattedMemories');
    const role = jest.fn();
    try {
      applyDiscordAskMemoryPolicy(req);
      const client = { options: { req } };
      expect(await AgentClient.prototype.useMemory.call(client)).toBeUndefined();
      expect(client.processMemory).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(
        resolveMemoryAvailability({
          enabledCapabilities: new Set([AgentCapabilities.memory]),
          memoryConfig: req.config.memory,
          user: req.user,
          getRoleByName: role,
        }),
      ).toBe(false);
      expect(role).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });
});
