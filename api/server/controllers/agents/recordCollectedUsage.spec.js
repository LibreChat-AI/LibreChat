/**
 * Tests for AgentClient.recordCollectedUsage
 *
 * This is a critical function that handles token spending for agent LLM calls.
 * The client now delegates to the TS recordCollectedUsage from @librechat/api,
 * passing pricing and bulkWriteOps deps.
 */

const { ContentTypes, EModelEndpoint } = require('librechat-data-provider');

const mockSpendTokens = jest.fn().mockResolvedValue();
const mockSpendStructuredTokens = jest.fn().mockResolvedValue();
const mockGetMultiplier = jest.fn().mockReturnValue(1);
const mockGetCacheMultiplier = jest.fn().mockReturnValue(null);
const mockUpdateBalance = jest.fn().mockResolvedValue({});
const mockBulkInsertTransactions = jest.fn().mockResolvedValue(undefined);
const mockRecordCollectedUsage = jest
  .fn()
  .mockResolvedValue({ input_tokens: 100, output_tokens: 50 });

jest.mock('~/models', () => ({
  initializeMessageBudget: jest.fn(),
  initializeChannelStorageConfig: jest.fn(),
  spendTokens: (...args) => mockSpendTokens(...args),
  spendStructuredTokens: (...args) => mockSpendStructuredTokens(...args),
  getMultiplier: mockGetMultiplier,
  getCacheMultiplier: mockGetCacheMultiplier,
  updateBalance: mockUpdateBalance,
  bulkInsertTransactions: mockBulkInsertTransactions,
}));

jest.mock('~/config', () => ({
  logger: {
    debug: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
  },
  getMCPManager: jest.fn(() => ({
    formatInstructionsForContext: jest.fn(),
  })),
}));

jest.mock('@librechat/agents', () => ({
  ...jest.requireActual('@librechat/agents'),
  createMetadataAggregator: () => ({
    handleLLMEnd: jest.fn(),
    collected: [],
  }),
}));

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    ...actual,
    recordCollectedUsage: (...args) => mockRecordCollectedUsage(...args),
  };
});

const AgentClient = require('./client');

describe('AgentClient - recordCollectedUsage', () => {
  let client;
  let mockAgent;
  let mockOptions;

  beforeEach(() => {
    jest.clearAllMocks();

    mockAgent = {
      id: 'agent-123',
      endpoint: EModelEndpoint.openAI,
      provider: EModelEndpoint.openAI,
      model_parameters: {
        model: 'gpt-4',
      },
    };

    mockOptions = {
      req: {
        user: { id: 'user-123' },
        body: { model: 'gpt-4', endpoint: EModelEndpoint.openAI },
      },
      res: {},
      agent: mockAgent,
      endpointTokenConfig: {},
    };

    client = new AgentClient(mockOptions);
    client.conversationId = 'convo-123';
    client.user = 'user-123';
  });

  describe('recordTokenUsage fallback', () => {
    const estimate = { promptTokens: 40, completionTokens: 7 };

    it.each([{ collectedUsage: [] }, { collectedUsage: [{ input_tokens: 0, output_tokens: 0 }] }])(
      'does not estimate a terminal failure with no reported usage: %j',
      async ({ collectedUsage }) => {
        client.collectedUsage = collectedUsage;
        client.contentParts = [{ type: ContentTypes.ERROR, error: 'Request failed' }];

        await client.recordTokenUsage({ ...estimate, model: 'gpt-4' });

        expect(mockSpendTokens).not.toHaveBeenCalled();
      },
    );

    it('does not bill partial text by estimate after a terminal failure', async () => {
      client.contentParts = [
        { type: ContentTypes.TEXT, text: 'Partial answer' },
        { type: ContentTypes.ERROR, error: 'Request failed' },
      ];

      await client.recordTokenUsage({ ...estimate, model: 'gpt-4' });

      expect(mockSpendTokens).not.toHaveBeenCalled();
    });

    it('bounds successful missing-usage billing by the context budget', async () => {
      client.maxContextTokens = 250000;
      client.contentParts = [{ type: ContentTypes.TEXT, text: 'Answer' }];

      await client.recordTokenUsage({
        promptTokens: 2277630,
        completionTokens: 7,
        model: 'gpt-4',
      });

      expect(mockSpendTokens).toHaveBeenCalledWith(
        expect.objectContaining({ context: 'message' }),
        { promptTokens: 250000, completionTokens: 7 },
      );
    });

    it('does not bill the estimate when provider usage was already recorded', async () => {
      await client.recordTokenUsage({
        ...estimate,
        usage: { input_tokens: 40, output_tokens: 0 },
        model: 'gpt-4',
      });

      expect(mockSpendTokens).not.toHaveBeenCalled();
    });

    it('bills the estimate when no provider usage was recorded', async () => {
      await client.recordTokenUsage({ ...estimate, usage: undefined, model: 'gpt-4' });

      expect(mockSpendTokens).toHaveBeenCalledTimes(1);
      expect(mockSpendTokens).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gpt-4', context: 'message' }),
        estimate,
      );
    });

    it('labels the estimate as an abort when the run was stopped and no context is given', async () => {
      client.abortController = { signal: { aborted: true } };

      await client.recordTokenUsage({ ...estimate, usage: undefined, model: 'gpt-4' });

      expect(mockSpendTokens).toHaveBeenCalledWith(
        expect.objectContaining({ context: 'abort' }),
        estimate,
      );
    });

    it('labels the estimate as a message when the run completed and no context is given', async () => {
      client.abortController = { signal: { aborted: false } };

      await client.recordTokenUsage({ ...estimate, usage: undefined, model: 'gpt-4' });

      expect(mockSpendTokens).toHaveBeenCalledWith(
        expect.objectContaining({ context: 'message' }),
        estimate,
      );
    });

    it('does not bill the estimate when a later primary call was billed but the aggregate hides it', async () => {
      client.collectedUsage = [
        { input_tokens: 0, output_tokens: 0 },
        { input_tokens: 5, output_tokens: 0 },
      ];

      await client.recordTokenUsage({
        ...estimate,
        usage: { input_tokens: 0, output_tokens: 0 },
        model: 'gpt-4',
      });

      expect(mockSpendTokens).not.toHaveBeenCalled();
    });

    it('still bills the estimate when the recorded report is all zero', async () => {
      await client.recordTokenUsage({
        ...estimate,
        usage: { input_tokens: 0, output_tokens: 0 },
        model: 'gpt-4',
      });

      expect(mockSpendTokens).toHaveBeenCalledTimes(1);
    });
  });

  describe('basic functionality', () => {
    it('should delegate to recordCollectedUsage with full deps', async () => {
      const collectedUsage = [{ input_tokens: 100, output_tokens: 50, model: 'gpt-4' }];

      await client.recordCollectedUsage({
        collectedUsage,
        balance: { enabled: true },
        transactions: { enabled: true },
      });

      expect(mockRecordCollectedUsage).toHaveBeenCalledTimes(1);
      const [deps, params] = mockRecordCollectedUsage.mock.calls[0];

      expect(deps).toHaveProperty('spendTokens');
      expect(deps).toHaveProperty('spendStructuredTokens');
      expect(deps).toHaveProperty('pricing');
      expect(deps.pricing).toHaveProperty('getMultiplier');
      expect(deps.pricing).toHaveProperty('getCacheMultiplier');
      expect(deps).toHaveProperty('bulkWriteOps');
      expect(deps.bulkWriteOps).toHaveProperty('insertMany');
      expect(deps.bulkWriteOps).toHaveProperty('updateBalance');

      expect(params).toEqual(
        expect.objectContaining({
          user: 'user-123',
          conversationId: 'convo-123',
          collectedUsage,
          context: 'message',
          balance: { enabled: true },
          transactions: { enabled: true },
        }),
      );
    });

    it('leaves what the answer itself took alone', async () => {
      client.usage = { input_tokens: 200, output_tokens: 75 };

      await client.recordCollectedUsage({
        collectedUsage: [{ input_tokens: 1, output_tokens: 1, model: 'gpt-4' }],
      });

      expect(client.getStreamUsage()).toEqual({ input_tokens: 200, output_tokens: 75 });
    });
  });

  describe('model fallback', () => {
    it('should use param model when available', async () => {
      mockRecordCollectedUsage.mockResolvedValue({ input_tokens: 100, output_tokens: 50 });
      const collectedUsage = [{ input_tokens: 100, output_tokens: 50 }];

      await client.recordCollectedUsage({
        model: 'param-model',
        collectedUsage,
        balance: { enabled: true },
        transactions: { enabled: true },
      });

      const [, params] = mockRecordCollectedUsage.mock.calls[0];
      expect(params.model).toBe('param-model');
    });

    it('should fallback to client.model when param model is missing', async () => {
      client.model = 'client-model';
      mockRecordCollectedUsage.mockResolvedValue({ input_tokens: 100, output_tokens: 50 });
      const collectedUsage = [{ input_tokens: 100, output_tokens: 50 }];

      await client.recordCollectedUsage({
        collectedUsage,
        balance: { enabled: true },
        transactions: { enabled: true },
      });

      const [, params] = mockRecordCollectedUsage.mock.calls[0];
      expect(params.model).toBe('client-model');
    });

    it('should fallback to agent model_parameters.model as last resort', async () => {
      mockRecordCollectedUsage.mockResolvedValue({ input_tokens: 100, output_tokens: 50 });
      const collectedUsage = [{ input_tokens: 100, output_tokens: 50 }];

      await client.recordCollectedUsage({
        collectedUsage,
        balance: { enabled: true },
        transactions: { enabled: true },
      });

      const [, params] = mockRecordCollectedUsage.mock.calls[0];
      expect(params.model).toBe('gpt-4');
    });
  });
});
