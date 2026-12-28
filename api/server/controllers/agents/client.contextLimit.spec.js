const { initializeAgent } = require('@librechat/api');
const { EModelEndpoint, Constants } = require('librechat-data-provider');
const AgentClient = require('./client');

const LARGE = 'gpt-4.1';
const SMALL = 'gpt-4o';

const db = {
  getFiles: async () => [],
  getConvoFiles: async () => [],
  getProjectFiles: async () => [],
  getToolFilesByIds: async () => [],
  getUserKey: async () => null,
  getUserKeyValues: async () => null,
  recordFilesUsage: async () => undefined,
};

/** Runs one turn's setup: what the model may read, and what the conversation keeps for the next. */
async function runTurn(endpoint, model, limit) {
  const endpointOption = {
    endpoint,
    model_parameters: { model, ...(limit != null && { maxContextTokens: limit }) },
  };
  const req = {
    user: { id: 'user-1' },
    config: { endpoints: {} },
    body: { conversationId: 'convo-1', endpointOption },
  };
  const agent = {
    id: endpoint === EModelEndpoint.agents ? `agent_${model}` : Constants.EPHEMERAL_AGENT_ID,
    provider: EModelEndpoint.openAI,
    model,
    tools: [],
    model_parameters: { model },
  };
  const { maxContextTokens } = await initializeAgent(
    {
      req,
      agent,
      endpointOption,
      isInitialAgent: true,
      allowedProviders: new Set([EModelEndpoint.openAI]),
      loadTools: async () => ({ tools: [], toolDefinitions: [] }),
    },
    db,
  );
  const client = new AgentClient({ req, agent, endpoint, maxContextTokens });
  return { budget: maxContextTokens, saved: client.getSaveOptions() };
}

describe.each([EModelEndpoint.openAI, EModelEndpoint.agents])(
  'the context limit a %s conversation keeps',
  (endpoint) => {
    const key = process.env.OPENAI_API_KEY;
    beforeAll(() => {
      process.env.OPENAI_API_KEY = 'test-key';
    });
    afterAll(() => {
      if (key === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = key;
      }
    });

    it.each([
      ['large to small', LARGE, SMALL],
      ['small to large', SMALL, LARGE],
    ])('follows the model from %s when the user set none', async (_name, from, to) => {
      const first = await runTurn(endpoint, from);
      const next = await runTurn(endpoint, to, first.saved.maxContextTokens);
      const fresh = await runTurn(endpoint, to);

      expect(fresh.budget).not.toBe(first.budget);
      expect(next.budget).toBe(fresh.budget);
    });

    it('stays at the limit the user set', async () => {
      const first = await runTurn(endpoint, LARGE, 50000);
      const next = await runTurn(endpoint, SMALL, first.saved.maxContextTokens);

      expect(next.budget).toBe(50000);
      expect(next.saved.maxContextTokens).toBe(50000);
    });
  },
);
