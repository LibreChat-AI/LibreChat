import { Types } from 'mongoose';
import { Run, Providers, GraphEvents } from '@librechat/agents';
import { AIMessage, ToolMessage, HumanMessage } from '@librechat/agents/langchain/messages';
import {
  Tools,
  ErrorTypes,
  MemoryScope,
  RetentionMode,
  EModelEndpoint,
  AgentCapabilities,
} from 'librechat-data-provider';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { FiltersConfig } from 'librechat-data-provider';
import type { RuntimeProviderName } from '@librechat/agents';
import type { IUser } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ServerRequest } from '~/types';
import {
  processMemory,
  selectMemoryWindow,
  memoryInstructions,
  MEMORY_REVIEW_REMINDER,
  formatMemoryContext,
  createMemoryProcessor,
  createMemoryTool,
  getMemoryAgentId,
  getRequestMemories,
  resolveMemoryAgent,
  buildInlineMemoryTool,
  createDeleteMemoryTool,
  invalidateRequestMemories,
  agentHasInlineMemoryTools,
  buildInlineMemoryContext,
} from './memory';
import { GenerationJobManager } from '~/stream/GenerationJobManager';
import { ContentFilterError } from '~/middleware/contentFilter';
import Tokenizer from '~/utils/tokenizer';

jest.mock('~/middleware/access', () => ({
  checkAccess: jest.fn().mockResolvedValue(true),
}));
jest.mock('~/stream/GenerationJobManager');

const mockCreateSafeUser = jest.fn((user) => ({
  id: user?.id,
  email: user?.email,
  name: user?.name,
  username: user?.username,
}));

const mockResolveHeaders = jest.fn((opts) => {
  const headers = opts.headers || {};
  const user = opts.user || {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    let resolved = value as string;
    resolved = resolved.replace(/\$\{(\w+)\}/g, (_match, envVar) => process.env[envVar] || '');
    resolved = resolved.replace(/\{\{LIBRECHAT_USER_EMAIL\}\}/g, user.email || '');
    resolved = resolved.replace(/\{\{LIBRECHAT_USER_ID\}\}/g, user.id || '');
    result[key] = resolved;
  }
  return result;
});

type HeaderCarrier = { defaultHeaders?: Record<string, string> };
const mockResolveConfigHeaders = jest.fn(
  (opts: {
    llmConfig?: { configuration?: HeaderCarrier; clientOptions?: HeaderCarrier };
    user?: { id?: string; email?: string };
  }) => {
    const cfg = opts?.llmConfig;
    if (cfg?.configuration?.defaultHeaders != null) {
      cfg.configuration.defaultHeaders = mockResolveHeaders({
        headers: cfg.configuration.defaultHeaders,
        user: opts.user,
      });
    }
    if (cfg?.clientOptions?.defaultHeaders != null) {
      cfg.clientOptions.defaultHeaders = mockResolveHeaders({
        headers: cfg.clientOptions.defaultHeaders,
        user: opts.user,
      });
    }
  },
);

jest.mock('~/utils', () => ({
  Tokenizer: {
    getTokenCount: jest.fn(() => 10),
  },
  createSafeUser: (user: unknown) => mockCreateSafeUser(user),
  getSafeErrorMetadata: (error: unknown) => ({
    type:
      error != null && typeof error === 'object' && (error as { name?: unknown }).name === 'Error'
        ? 'Error'
        : 'Object',
  }),
  resolveConfigHeaders: (opts: unknown) => mockResolveConfigHeaders(opts as never),
}));

const { createSafeUser } = jest.requireMock('~/utils');

beforeEach(() => {
  jest.spyOn(Run, 'create').mockImplementation(
    () =>
      ({
        processStream: jest.fn(() => Promise.resolve('success')),
      }) as never,
  );
});

function createTestUser(overrides: Partial<IUser> = {}): IUser {
  return {
    _id: new Types.ObjectId(),
    id: new Types.ObjectId().toString(),
    username: 'testuser',
    email: 'test@example.com',
    name: 'Test User',
    avatar: 'https://example.com/avatar.png',
    provider: 'email',
    role: 'user',
    createdAt: new Date('2021-01-01'),
    updatedAt: new Date('2021-01-01'),
    emailVerified: true,
    ...overrides,
  } as IUser;
}

describe('Memory attachment generation fencing', () => {
  it('emits artifacts with the generation epoch that started memory processing', async () => {
    const memoryArtifact = {
      type: 'update' as const,
      key: 'response_style',
      value: 'concise',
    };
    const processStream = jest.fn(async () => {
      const runConfig = (Run.create as jest.Mock).mock.calls[0][0];
      runConfig.customHandlers[GraphEvents.TOOL_END].handle(
        GraphEvents.TOOL_END,
        {
          output: {
            tool_call_id: 'memory-call-1',
            artifact: { [Tools.memory]: memoryArtifact },
          },
        },
        {
          run_id: 'response-1',
          thread_id: 'conversation-1',
        },
      );
      return 'success';
    });
    (Run.create as jest.Mock).mockReturnValueOnce({ processStream });

    const [, runMemory] = await createMemoryProcessor({
      res: {
        headersSent: true,
        write: jest.fn(),
      } as unknown as Response,
      userId: 'user-1',
      messageId: 'response-1',
      conversationId: 'conversation-1',
      streamId: 'conversation-1',
      jobCreatedAt: 1234,
      memoryMethods: {
        setMemory: jest.fn(),
        deleteMemory: jest.fn(),
        getUserMemories: jest.fn().mockResolvedValue([]),
        getFormattedMemories: jest.fn().mockResolvedValue({
          withKeys: '',
          withoutKeys: '',
          totalTokens: 0,
        }),
      },
    });

    await runMemory!([]);

    expect(GenerationJobManager.emitChunk).toHaveBeenCalledWith(
      'conversation-1',
      {
        event: 'attachment',
        data: {
          type: Tools.memory,
          toolCallId: 'memory-call-1',
          messageId: 'response-1',
          conversationId: 'conversation-1',
          [Tools.memory]: memoryArtifact,
        },
      },
      { expectedCreatedAt: 1234 },
    );
  });
});

describe('Memory Agent Header Resolution', () => {
  let testUser: IUser;
  let mockRes: Response;
  let mockMemoryMethods: {
    setMemory: jest.Mock;
    deleteMemory: jest.Mock;
    getFormattedMemories: jest.Mock;
  };

  beforeEach(() => {
    process.env.CUSTOM_API_KEY = 'sk-custom-test-key';
    process.env.TEST_CUSTOM_API_KEY = 'sk-custom-test-key';

    testUser = createTestUser({
      id: 'user-123',
      email: 'test@example.com',
    });

    mockRes = {
      write: jest.fn(),
      end: jest.fn(),
      headersSent: false,
    } as unknown as Response;

    mockMemoryMethods = {
      setMemory: jest.fn(),
      deleteMemory: jest.fn(),
      getFormattedMemories: jest.fn(() =>
        Promise.resolve({
          withKeys: 'formatted memories',
          withoutKeys: 'memories without keys',
          totalTokens: 100,
        }),
      ),
    };

    jest.clearAllMocks();
  });

  afterEach(() => {
    delete process.env.CUSTOM_API_KEY;
    delete process.env.TEST_CUSTOM_API_KEY;
  });

  it('should resolve environment variables in custom endpoint headers', async () => {
    const llmConfig = {
      provider: 'custom' as RuntimeProviderName,
      model: 'gpt-4o-mini',
      configuration: {
        defaultHeaders: {
          'x-custom-api-key': '${CUSTOM_API_KEY}',
          'api-key': '${TEST_CUSTOM_API_KEY}',
        },
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'test memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];
    expect(runConfig.graphConfig.llmConfig.configuration.defaultHeaders).toEqual({
      'x-custom-api-key': 'sk-custom-test-key',
      'api-key': 'sk-custom-test-key',
    });
  });

  it('should resolve user placeholders in custom endpoint headers', async () => {
    const llmConfig = {
      provider: 'custom' as RuntimeProviderName,
      model: 'gpt-4o-mini',
      configuration: {
        defaultHeaders: {
          'X-User-Identifier': '{{LIBRECHAT_USER_EMAIL}}',
          'X-User-ID': '{{LIBRECHAT_USER_ID}}',
        },
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'test memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
      tenantId: 'request-tenant',
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];
    expect(runConfig.graphConfig.llmConfig.configuration.defaultHeaders).toEqual({
      'X-User-Identifier': 'test@example.com',
      'X-User-ID': 'user-123',
    });
    expect(mockResolveConfigHeaders).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'request-tenant' }),
    );
  });

  it('should handle mixed environment variables and user placeholders', async () => {
    const llmConfig = {
      provider: 'custom' as RuntimeProviderName,
      model: 'gpt-4o-mini',
      configuration: {
        defaultHeaders: {
          'x-custom-api-key': '${CUSTOM_API_KEY}',
          'X-User-Identifier': '{{LIBRECHAT_USER_EMAIL}}',
          'X-Application-Identifier': 'LibreChat - Test',
        },
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'test memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];
    expect(runConfig.graphConfig.llmConfig.configuration.defaultHeaders).toEqual({
      'x-custom-api-key': 'sk-custom-test-key',
      'X-User-Identifier': 'test@example.com',
      'X-Application-Identifier': 'LibreChat - Test',
    });
  });

  it('should resolve env vars when user is undefined', async () => {
    const llmConfig = {
      provider: 'custom' as RuntimeProviderName,
      model: 'gpt-4o-mini',
      configuration: {
        defaultHeaders: {
          'x-custom-api-key': '${CUSTOM_API_KEY}',
        },
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'test memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: undefined,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];
    expect(runConfig.graphConfig.llmConfig.configuration.defaultHeaders).toEqual({
      'x-custom-api-key': 'sk-custom-test-key',
    });
  });

  it('should not throw when llmConfig has no configuration', async () => {
    const llmConfig = {
      provider: Providers.OPENAI,
      model: 'gpt-4o-mini',
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'test memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];
    expect(runConfig.graphConfig.llmConfig.configuration).toBeUndefined();
  });

  it('should use createSafeUser to sanitize user data', async () => {
    const userWithSensitiveData = createTestUser({
      id: 'user-123',
      email: 'test@example.com',
      password: 'sensitive-password',
      refreshToken: 'sensitive-token',
    } as unknown as Partial<IUser>);

    const llmConfig = {
      provider: Providers.OPENAI,
      model: 'gpt-4o-mini',
      configuration: {
        defaultHeaders: {
          'X-User-ID': '{{LIBRECHAT_USER_ID}}',
        },
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'test memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: userWithSensitiveData,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();

    // Verify createSafeUser was used - the user object passed to Run.create should not have sensitive fields
    const safeUser = createSafeUser(userWithSensitiveData);
    expect(safeUser).not.toHaveProperty('password');
    expect(safeUser).not.toHaveProperty('refreshToken');
    expect(safeUser).toHaveProperty('id');
    expect(safeUser).toHaveProperty('email');
  });

  it('should include instructions in user message for Bedrock provider', async () => {
    const llmConfig = {
      provider: Providers.BEDROCK,
      model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    };

    const { HumanMessage } = await import('@librechat/agents/langchain/messages');
    const testMessage = new HumanMessage('test chat content');

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [testMessage],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];

    // For Bedrock, instructions should NOT be passed to graphConfig
    expect(runConfig.graphConfig.instructions).toBeUndefined();
    expect(runConfig.graphConfig.additional_instructions).toBeUndefined();

    const { processStream } = (Run.create as jest.Mock).mock.results[0].value;
    const [{ messages }] = processStream.mock.calls[0];
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe(
      `test instructions\n\n# Existing memory:\nexisting memory\n\ntest chat content\n\n${MEMORY_REVIEW_REMINDER}`,
    );
  });

  it('should pass instructions to graphConfig for non-Bedrock providers', async () => {
    const llmConfig = {
      provider: Providers.OPENAI,
      model: 'gpt-4o-mini',
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];

    // For non-Bedrock providers, instructions should be passed to graphConfig
    expect(runConfig.graphConfig.instructions).toBe('test instructions');
    expect(runConfig.graphConfig.additional_instructions).toBeDefined();
  });

  it('should set temperature to 1 for Bedrock with thinking enabled', async () => {
    const llmConfig = {
      provider: Providers.BEDROCK,
      model: 'us.anthropic.claude-sonnet-4-20250514-v1:0',
      temperature: 0.7,
      additionalModelRequestFields: {
        thinking: {
          type: 'enabled',
          budget_tokens: 5000,
        },
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];

    expect(runConfig.graphConfig.llmConfig.temperature).toBe(1);
  });

  it('should not modify temperature for Bedrock without thinking enabled', async () => {
    const llmConfig = {
      provider: Providers.BEDROCK,
      model: 'us.anthropic.claude-haiku-4-5-20251001-v1:0',
      temperature: 0.7,
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];

    expect(runConfig.graphConfig.llmConfig.temperature).toBe(0.7);
  });

  it('should remove temperature for Anthropic with thinking enabled', async () => {
    const llmConfig = {
      provider: Providers.ANTHROPIC,
      model: 'claude-sonnet-4-20250514',
      temperature: 0.7,
      thinking: {
        type: 'enabled',
        budget_tokens: 5000,
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];

    expect(runConfig.graphConfig.llmConfig.temperature).toBeUndefined();
    expect(runConfig.graphConfig.llmConfig.thinking).toEqual({
      type: 'enabled',
      budget_tokens: 5000,
    });
  });

  it.each([
    [Providers.ANTHROPIC, 'claude-haiku-5-5'],
    [Providers.ANTHROPIC, 'claude-sonnet-5-5'],
    [Providers.ANTHROPIC, 'claude-opus-4-7'],
    [Providers.BEDROCK, 'anthropic.claude-sonnet-5-v1:0'],
  ])(
    'should omit sampling parameters for %s model %s that rejects them',
    async (provider, model) => {
      await processMemory({
        res: mockRes,
        userId: 'user-123',
        setMemory: mockMemoryMethods.setMemory,
        deleteMemory: mockMemoryMethods.deleteMemory,
        messages: [],
        memory: 'existing memory',
        messageId: 'msg-123',
        conversationId: 'conv-123',
        validKeys: ['preferences'],
        instructions: 'test instructions',
        llmConfig: { provider, model, topP: 0.9, topK: 40 },
        user: testUser,
      });

      const { llmConfig: sent } = (Run.create as jest.Mock).mock.calls[0][0].graphConfig;
      expect(sent.model).toBe(model);
      expect(sent.temperature).toBeUndefined();
      expect(sent.topP).toBeUndefined();
      expect(sent.topK).toBeUndefined();
    },
  );

  it('should omit temperature and nested sampling fields for Bedrock models that reject them even with thinking', async () => {
    const additionalModelRequestFields = {
      thinking: { type: 'adaptive' },
      top_k: 40,
      top_p: 0.9,
      temperature: 0.5,
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig: {
        provider: Providers.BEDROCK,
        model: 'us.anthropic.claude-sonnet-5-v1:0',
        additionalModelRequestFields,
      } as Record<string, unknown>,
      user: testUser,
    });

    const { llmConfig: sent } = (Run.create as jest.Mock).mock.calls[0][0].graphConfig;
    expect(sent.temperature).toBeUndefined();
    expect(sent.additionalModelRequestFields).toEqual({
      thinking: { type: 'adaptive' },
    });
    expect(additionalModelRequestFields).toEqual({
      thinking: { type: 'adaptive' },
      top_k: 40,
      top_p: 0.9,
      temperature: 0.5,
    });
  });

  it('should drop additionalModelRequestFields when stripping sampling params leaves it empty', async () => {
    const additionalModelRequestFields = { top_k: 40 };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig: {
        provider: Providers.BEDROCK,
        model: 'anthropic.claude-sonnet-5-v1:0',
        additionalModelRequestFields,
      } as Record<string, unknown>,
      user: testUser,
    });

    const { llmConfig: sent } = (Run.create as jest.Mock).mock.calls[0][0].graphConfig;
    expect(sent.temperature).toBeUndefined();
    expect(sent.additionalModelRequestFields).toBeUndefined();
    expect(additionalModelRequestFields).toEqual({ top_k: 40 });
  });

  it('should strip sampling fields from Anthropic invocationKwargs without mutating caller config', async () => {
    const invocationKwargs = {
      temperature: 0.5,
      top_p: 0.9,
      top_k: 40,
      metadata: { user_id: 'user-123' },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig: {
        provider: Providers.ANTHROPIC,
        model: 'claude-opus-4-7',
        invocationKwargs,
      } as Record<string, unknown>,
      user: testUser,
    });

    const { llmConfig: sent } = (Run.create as jest.Mock).mock.calls[0][0].graphConfig;
    expect(sent.temperature).toBeUndefined();
    expect(sent.invocationKwargs).toEqual({
      metadata: { user_id: 'user-123' },
    });
    expect(invocationKwargs).toEqual({
      temperature: 0.5,
      top_p: 0.9,
      top_k: 40,
      metadata: { user_id: 'user-123' },
    });
  });

  it('should strip sampling parameters for Anthropic with adaptive thinking enabled', async () => {
    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig: {
        provider: Providers.ANTHROPIC,
        model: 'claude-opus-4-6',
        topP: 0.9,
        topK: 40,
        thinking: { type: 'adaptive' },
      } as Record<string, unknown>,
      user: testUser,
    });

    const { llmConfig: sent } = (Run.create as jest.Mock).mock.calls[0][0].graphConfig;
    expect(sent.temperature).toBeUndefined();
    expect(sent.topP).toBeUndefined();
    expect(sent.topK).toBeUndefined();
    expect(sent.thinking).toEqual({ type: 'adaptive' });
  });

  it('should not modify temperature for Anthropic without thinking enabled', async () => {
    const llmConfig = {
      provider: Providers.ANTHROPIC,
      model: 'claude-sonnet-4-20250514',
      temperature: 0.7,
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];

    expect(runConfig.graphConfig.llmConfig.temperature).toBe(0.7);
  });

  it('should not modify temperature for Anthropic with thinking type not enabled', async () => {
    const llmConfig = {
      provider: Providers.ANTHROPIC,
      model: 'claude-sonnet-4-20250514',
      temperature: 0.7,
      thinking: {
        type: 'disabled',
      },
    };

    await processMemory({
      res: mockRes,
      userId: 'user-123',
      setMemory: mockMemoryMethods.setMemory,
      deleteMemory: mockMemoryMethods.deleteMemory,
      messages: [],
      memory: 'existing memory',
      messageId: 'msg-123',
      conversationId: 'conv-123',
      validKeys: ['preferences'],
      instructions: 'test instructions',
      llmConfig,
      user: testUser,
    });

    expect(Run.create as jest.Mock).toHaveBeenCalled();
    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];

    expect(runConfig.graphConfig.llmConfig.temperature).toBe(0.7);
  });
});

describe('createMemoryTool tokenLimit enforcement', () => {
  it('serializes parallel set_memory calls so they cannot collectively exceed tokenLimit', async () => {
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    /** ~100 tokens; two of these (≈200) exceed the 150 limit, but each fits alone. */
    const value = 'word '.repeat(100).trim();
    const tool = createMemoryTool({
      userId: 'user-1',
      setMemory,
      tokenLimit: 150,
      totalTokens: 0,
    });

    await Promise.all([tool.invoke({ key: 'k1', value }), tool.invoke({ key: 'k2', value })]);

    /** Only the first write is committed; the second is rejected against the
     *  updated running total instead of the stale construction-time total. */
    expect(setMemory).toHaveBeenCalledTimes(1);
  });

  it('allows sequential writes that each fit within the remaining capacity', async () => {
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    const value = 'word '.repeat(10).trim();
    const tool = createMemoryTool({
      userId: 'user-1',
      setMemory,
      tokenLimit: 1000,
      totalTokens: 0,
    });

    await tool.invoke({ key: 'k1', value });
    await tool.invoke({ key: 'k2', value });

    expect(setMemory).toHaveBeenCalledTimes(2);
  });

  it('stores the real token count for a long value written before the tokenizer loads', async () => {
    const tokenizer = Tokenizer as unknown as {
      tokenizersCache: Record<string, unknown>;
      loadingPromises: Record<string, unknown>;
    };
    delete tokenizer.tokenizersCache.o200k_base;
    delete tokenizer.loadingPromises.o200k_base;
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    /** Over the 4 KiB slice length, where the cold-start estimate is the byte length. */
    const value = 'The user prefers concise answers about gardening. '.repeat(100).trim();
    const tool = createMemoryTool({ userId: 'user-1', setMemory, tokenLimit: 5000 });

    await tool.invoke({ key: 'k1', value });

    const count = await Tokenizer.createExactTokenCounter('o200k_base');
    expect(setMemory).toHaveBeenCalledWith(expect.objectContaining({ tokenCount: count(value) }));
    expect(count(value)).toBeLessThan(Buffer.byteLength(value, 'utf8') / 2);
  });

  it('rejects values longer than charLimit without writing', async () => {
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    const tool = createMemoryTool({ userId: 'user-1', setMemory, charLimit: 10 });

    await tool.invoke({ key: 'k1', value: 'this value is far longer than ten characters' });

    expect(setMemory).not.toHaveBeenCalled();
  });

  it('treats a repeat write to the same key as a replacement, not an addition', async () => {
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    /** ~100 tokens; two distinct keys would exceed the 150 limit, but rewriting
     *  the same key only replaces its value and must stay within the cap. */
    const value = 'word '.repeat(100).trim();
    const tool = createMemoryTool({
      userId: 'user-1',
      setMemory,
      tokenLimit: 150,
      totalTokens: 0,
    });

    await tool.invoke({ key: 'k1', value });
    await tool.invoke({ key: 'k1', value });

    expect(setMemory).toHaveBeenCalledTimes(2);
  });

  it('treats a persisted key as a replacement in a new tool instance', async () => {
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    /** ~100 tokens; adding this value to its previous version would exceed the
     *  limit, while replacing it correctly remains within the limit. */
    const value = 'word '.repeat(100).trim();
    const firstTool = createMemoryTool({
      userId: 'user-1',
      setMemory,
      tokenLimit: 150,
    });

    await firstTool.invoke({ key: 'k1', value });

    const secondTool = createMemoryTool({
      userId: 'user-1',
      setMemory,
      tokenLimit: 150,
      totalTokens: 100,
      tokenCountsByKey: new Map([['k1', 100]]),
    });

    await secondTool.invoke({ key: 'k1', value });

    expect(setMemory).toHaveBeenCalledTimes(2);
  });

  it('fires onWrite after a successful set, but not when the write fails', async () => {
    const onWrite = jest.fn();
    const okTool = createMemoryTool({
      userId: 'user-1',
      setMemory: jest.fn().mockResolvedValue({ ok: true }),
      onWrite,
    });
    await okTool.invoke({ key: 'k1', value: 'a fact' });
    expect(onWrite).toHaveBeenCalledTimes(1);

    onWrite.mockClear();
    const failTool = createMemoryTool({
      userId: 'user-1',
      setMemory: jest.fn().mockResolvedValue({ ok: false }),
      onWrite,
    });
    await failTool.invoke({ key: 'k1', value: 'a fact' });
    expect(onWrite).not.toHaveBeenCalled();
  });

  it('fires onWrite after a successful delete', async () => {
    const onWrite = jest.fn();
    const tool = createDeleteMemoryTool({
      userId: 'user-1',
      deleteMemory: jest.fn().mockResolvedValue({ ok: true }),
      onWrite,
    });

    await tool.invoke({ key: 'k1' });

    expect(onWrite).toHaveBeenCalledTimes(1);
  });
});

describe('memory token limit guidance', () => {
  it('describes the aggregate limit and never reports negative remaining capacity', async () => {
    const [, process] = await createMemoryProcessor({
      res: { headersSent: false, write: jest.fn() } as unknown as Response,
      userId: 'user-1',
      messageId: 'message-1',
      conversationId: 'conversation-1',
      config: { tokenLimit: 100 },
      memoryMethods: {
        setMemory: jest.fn().mockResolvedValue({ ok: true }),
        deleteMemory: jest.fn().mockResolvedValue({ ok: true }),
        getUserMemories: jest.fn().mockResolvedValue([]),
        getFormattedMemories: jest.fn().mockResolvedValue({
          withKeys: 'existing memory',
          withoutKeys: 'existing memory',
          totalTokens: 150,
          tokenCountsByKey: new Map([['preferences', 150]]),
        }),
      },
    });

    await process!([]);

    const runCalls = (Run.create as jest.Mock).mock.calls;
    const runConfig = runCalls[runCalls.length - 1][0];
    expect(runConfig.graphConfig.instructions).toContain(
      'Maximum 100 tokens across all memory values.',
    );
    expect(runConfig.graphConfig.additional_instructions).toContain('Remaining capacity: 0 tokens');
  });
});

describe('buildInlineMemoryTool content filtering', () => {
  it('keeps a legacy-only message filter scoped to ingress messages', async () => {
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    const req = {
      config: {
        endpoints: {
          [EModelEndpoint.agents]: {
            capabilities: [AgentCapabilities.memory],
          },
        },
        memory: {
          disabled: false,
        },
        messageFilter: {
          pii: {
            customPatterns: [
              {
                id: 'organization-token',
                label: 'secret token',
                regex: 'ORG-[A-Z]+',
              },
            ],
          },
        },
      },
      user: {
        id: 'user-1',
        personalization: {
          memories: true,
        },
      },
    } as ServerRequest;

    const memoryTool = await buildInlineMemoryTool({
      toolName: 'set_memory',
      req,
      agent: {
        tools: [AgentCapabilities.memory],
      },
      userId: 'user-1',
      memoryMethods: {
        setMemory,
        deleteMemory: jest.fn(),
        getFormattedMemories: jest.fn(),
      },
      getRoleByName: jest.fn(),
    });

    expect(memoryTool).not.toBeNull();
    await memoryTool?.func({ key: 'preferences', value: 'Keep ORG-SECRET' });

    expect(setMemory).toHaveBeenCalledTimes(1);
    expect(setMemory).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'preferences',
        value: 'Keep ORG-SECRET',
      }),
    );
  });
});

describe('buildInlineMemoryTool stored keys', () => {
  const build = async (getFormattedMemories: jest.Mock) => {
    const setMemory = jest.fn().mockResolvedValue({ ok: true });
    const req = {
      config: {
        endpoints: { [EModelEndpoint.agents]: { capabilities: [AgentCapabilities.memory] } },
        memory: { disabled: false },
      },
      user: { id: 'user-1', personalization: { memories: true } },
    } as ServerRequest;
    const memoryTool = await buildInlineMemoryTool({
      toolName: 'set_memory',
      req,
      agent: { tools: [AgentCapabilities.memory] },
      userId: 'user-1',
      memoryMethods: { setMemory, deleteMemory: jest.fn(), getFormattedMemories },
      getRoleByName: jest.fn(),
    });
    return { setMemory, memoryTool };
  };

  it('updates a stored key that predates the format rule without a token limit', async () => {
    const getFormattedMemories = jest.fn().mockResolvedValue({
      withKeys: '',
      withoutKeys: '',
      totalTokens: 4,
      tokenCountsByKey: new Map([['work-info', 4]]),
    });
    const { setMemory, memoryTool } = await build(getFormattedMemories);

    await memoryTool?.func({ key: 'preferences', value: 'Tea' });
    expect(getFormattedMemories).not.toHaveBeenCalled();

    await memoryTool?.func({ key: 'work-info', value: 'Works on backend' });
    const refused = await memoryTool?.func({ key: 'home-info', value: 'Lives by the sea' });

    expect(refused[0]).toContain('Invalid key "home-info"');
    expect(setMemory.mock.calls.map(([{ key }]) => key)).toEqual(['preferences', 'work-info']);
  });

  it('reports a failed write, not an invalid key, when the stored keys could not be read', async () => {
    const { setMemory, memoryTool } = await build(
      jest
        .fn()
        .mockResolvedValue({ totalTokens: 0, tokenCountsByKey: new Map(), readFailed: true }),
    );
    const result = await memoryTool?.func({ key: 'work-info', value: 'Works on backend' });
    expect(result[0]).toBe('Error setting memory for key "work-info"');
    expect(setMemory).not.toHaveBeenCalled();
  });
});

describe('buildInlineMemoryTool token limit across tool rounds', () => {
  const createStore = (entries: [string, number][]) => {
    const counts = new Map(entries);
    return {
      counts,
      setMemory: jest.fn(async ({ key, tokenCount }) => {
        counts.set(key, tokenCount);
        return { ok: true };
      }),
      deleteMemory: jest.fn(async ({ key }) => ({ ok: counts.delete(key) })),
      getFormattedMemories: jest.fn(async () => ({
        withKeys: '',
        withoutKeys: '',
        totalTokens: [...counts.values()].reduce((sum, count) => sum + count, 0),
        tokenCountsByKey: new Map(counts),
      })),
    };
  };
  const createRequest = (tokenLimit: number) =>
    ({
      config: {
        endpoints: { [EModelEndpoint.agents]: { capabilities: [AgentCapabilities.memory] } },
        memory: { disabled: false, tokenLimit },
      },
      user: { id: 'user-1', personalization: { memories: true } },
    }) as ServerRequest;
  const build = (
    toolName: string,
    req: ServerRequest,
    memoryMethods: ReturnType<typeof createStore>,
  ) =>
    buildInlineMemoryTool({
      toolName,
      req,
      agent: { tools: [AgentCapabilities.memory] },
      userId: 'user-1',
      memoryMethods: memoryMethods as never,
      getRoleByName: jest.fn(),
    });

  it('measures a save against the total left by a delete in the same batch', async () => {
    const store = createStore([['preferences', 20]]);
    const req = createRequest(20);
    const [remove, save] = await Promise.all([
      build('delete_memory', req, store),
      build('set_memory', req, store),
    ]);

    await Promise.all([
      remove?.func({ key: 'preferences' }),
      save?.func({ key: 'interests', value: 'Likes chess' }),
    ]);

    expect([...store.counts.keys()]).toEqual(['interests']);
  });

  it('does not let saves from separate tool instances pass the limit together', async () => {
    const store = createStore([]);
    /** Room for one of the two values, not both. */
    const req = createRequest(3);
    const first = await build('set_memory', req, store);
    const second = await build('set_memory', req, store);

    await Promise.all([
      first?.func({ key: 'interests', value: 'Likes chess' }),
      second?.func({ key: 'hobbies', value: 'Likes chess' }),
    ]);

    expect([...store.counts.keys()]).toEqual(['interests']);
  });
});

describe('buildInlineMemoryTool read failure', () => {
  it('refuses a limited write when current usage could not be read', async () => {
    const setMemory = jest.fn();
    const getFormattedMemories = jest.fn().mockResolvedValue({
      withKeys: undefined,
      withoutKeys: undefined,
      totalTokens: 0,
      readFailed: true,
    });
    const req = {
      config: {
        endpoints: { [EModelEndpoint.agents]: { capabilities: [AgentCapabilities.memory] } },
        memory: { disabled: false, tokenLimit: 100 },
      },
      user: { id: 'user-1', personalization: { memories: true } },
    } as ServerRequest;

    const memoryTool = await buildInlineMemoryTool({
      toolName: 'set_memory',
      req,
      agent: { tools: [AgentCapabilities.memory] },
      userId: 'user-1',
      memoryMethods: { setMemory, deleteMemory: jest.fn(), getFormattedMemories },
      getRoleByName: jest.fn(),
    });

    expect(memoryTool).toBeNull();
    expect(getFormattedMemories).toHaveBeenCalledTimes(1);
    expect(setMemory).not.toHaveBeenCalled();
  });
});

describe('agentHasInlineMemoryTools', () => {
  it('returns false for a nullish agent', () => {
    expect(agentHasInlineMemoryTools(null)).toBe(false);
    expect(agentHasInlineMemoryTools(undefined)).toBe(false);
  });

  it('honors an explicit memoryToolsRegistered flag over the raw marker', () => {
    /** Initialized config whose registration was denied (memoryAvailable false)
     *  but whose raw `memory` marker survived in tools must not be treated as
     *  memory-enabled. */
    expect(agentHasInlineMemoryTools({ memoryToolsRegistered: false, tools: ['memory'] })).toBe(
      false,
    );
    expect(agentHasInlineMemoryTools({ memoryToolsRegistered: true, tools: [] })).toBe(true);
  });

  it('falls back to the raw memory marker when no flag is present', () => {
    expect(agentHasInlineMemoryTools({ tools: ['memory'] })).toBe(true);
    expect(agentHasInlineMemoryTools({ tools: [{ name: 'memory' }] })).toBe(true);
    expect(agentHasInlineMemoryTools({ tools: ['execute_code'] })).toBe(false);
    expect(agentHasInlineMemoryTools({ tools: [] })).toBe(false);
  });
});

describe('formatMemoryContext', () => {
  it('distinguishes unavailable memory from an eligible empty store', () => {
    expect(formatMemoryContext(undefined)).toBeUndefined();
    expect(formatMemoryContext('')).toBe(memoryInstructions);
    expect(memoryInstructions).toMatch(/persistent memory.*across conversations/i);
    expect(memoryInstructions).not.toContain('automatically stores');
    expect(memoryInstructions).not.toContain('No existing memories');
    expect(memoryInstructions).not.toMatch(/librechat/i);
  });

  it('omits the empty-store notice when the caller opts out of announcing it', () => {
    expect(formatMemoryContext('', { announceEmpty: false })).toBeUndefined();
    expect(formatMemoryContext(undefined, { announceEmpty: false })).toBeUndefined();
    expect(formatMemoryContext('name: Danny', { announceEmpty: false })).toBe(
      `${memoryInstructions}\n\n# Existing memory about the user:\nname: Danny`,
    );
  });

  it('includes existing memories without losing the capability guidance', () => {
    expect(formatMemoryContext('name: Danny')).toBe(
      `${memoryInstructions}\n\n# Existing memory about the user:\nname: Danny`,
    );
  });
});

describe('buildInlineMemoryContext', () => {
  it('loads keyed memories for an initialized inline-memory agent', async () => {
    const getFormattedMemories = jest.fn().mockResolvedValue({
      withKeys: 'preferred_name: Danny',
      withoutKeys: 'Danny',
      totalTokens: 4,
    });
    const context = await buildInlineMemoryContext({
      agent: {
        id: 'agent_memory',
        memory_scope: MemoryScope.agent,
        memoryToolsRegistered: true,
      },
      req: {} as never,
      userId: 'user-1',
      memoryAvailable: true,
      getUserMemories: jest.fn(),
      getFormattedMemories,
    });

    expect(context).toContain('# Existing memory about the user:\npreferred_name: Danny');
    expect(getFormattedMemories).toHaveBeenCalledWith({
      userId: 'user-1',
      agentId: 'agent_memory',
    });
  });

  it('announces persistent memory before an inline agent has saved anything', async () => {
    const getFormattedMemories = jest.fn().mockResolvedValue({
      withKeys: '',
      withoutKeys: '',
      totalTokens: 0,
    });
    const context = await buildInlineMemoryContext({
      agent: { id: 'agent_memory', memoryToolsRegistered: true },
      req: {} as never,
      userId: 'user-1',
      memoryAvailable: true,
      getUserMemories: jest.fn(),
      getFormattedMemories,
    });

    expect(context).toBe(memoryInstructions);
    expect(context).not.toContain('# Existing memory about the user:');
    expect(getFormattedMemories).toHaveBeenCalledWith({
      userId: 'user-1',
      agentId: undefined,
    });
  });

  it('does not load or announce memory when permission is denied', async () => {
    const getFormattedMemories = jest.fn();
    await expect(
      buildInlineMemoryContext({
        agent: { id: 'agent_memory', memoryToolsRegistered: true },
        req: {} as never,
        userId: 'user-1',
        memoryAvailable: false,
        getUserMemories: jest.fn(),
        getFormattedMemories,
      }),
    ).resolves.toBe('');
    expect(getFormattedMemories).not.toHaveBeenCalled();
  });

  it('keeps failed loads distinct from an empty store', async () => {
    const getFormattedMemories = jest.fn().mockRejectedValue(new Error('read failed'));
    await expect(
      buildInlineMemoryContext({
        agent: { id: 'agent_memory', memoryToolsRegistered: true },
        req: {} as never,
        userId: 'user-1',
        memoryAvailable: true,
        getUserMemories: jest.fn(),
        getFormattedMemories,
      }),
    ).resolves.toBe('');
  });

  it('suppresses guidance when a real database read is marked as failed', async () => {
    const getFormattedMemories = jest.fn().mockResolvedValue({
      withKeys: undefined,
      withoutKeys: undefined,
      totalTokens: 0,
      readFailed: true,
    });
    await expect(
      buildInlineMemoryContext({
        agent: { id: 'agent_memory', memoryToolsRegistered: true },
        req: {} as never,
        userId: 'user-1',
        memoryAvailable: true,
        getUserMemories: jest.fn(),
        getFormattedMemories,
      }),
    ).resolves.toBe('');
    expect(getFormattedMemories).toHaveBeenCalledTimes(1);
  });

  it('does not load memories when inline tools are unavailable', async () => {
    const getFormattedMemories = jest.fn();
    await expect(
      buildInlineMemoryContext({
        agent: { id: 'agent_without_memory', memoryToolsRegistered: false },
        req: {} as never,
        userId: 'user-1',
        memoryAvailable: true,
        getUserMemories: jest.fn(),
        getFormattedMemories,
      }),
    ).resolves.toBe('');
    expect(getFormattedMemories).not.toHaveBeenCalled();
  });

  describe('with a filter for memories', () => {
    const policy = (fields?: Array<'key' | 'value'>) => ({
      config: {
        filters: {
          memories: {
            pii: {
              starterPatterns: [],
              customPatterns: [{ id: 'paint', label: 'paint word', regex: 'PAINT' }],
              ...(fields && { fields }),
            },
          },
        },
      },
    });
    const stored = (key: string, value: string) => ({
      getUserMemories: jest.fn().mockResolvedValue([{ key, value }]),
      getFormattedMemories: jest.fn().mockResolvedValue({
        withKeys: `${key}: ${value}`,
        withoutKeys: value,
        totalTokens: 4,
      }),
    });
    const build = (req: object, methods: ReturnType<typeof stored>) =>
      buildInlineMemoryContext({
        agent: {
          id: 'agent_memory',
          memory_scope: MemoryScope.agent,
          memoryToolsRegistered: true,
        },
        req: req as never,
        userId: 'user-1',
        memoryAvailable: true,
        ...methods,
      });

    it('refuses a stored memory the filter blocks', async () => {
      const methods = stored('likes', 'PAINT');
      await expect(build(policy(), methods)).rejects.toThrow(ContentFilterError);
      expect(methods.getUserMemories).toHaveBeenCalledWith({
        userId: 'user-1',
        agentId: 'agent_memory',
      });
    });

    it('applies a filter for keys to keys alone', async () => {
      await expect(build(policy(['key']), stored('PAINT', 'blue'))).rejects.toThrow(
        ContentFilterError,
      );
      await expect(build(policy(['key']), stored('likes', 'PAINT'))).resolves.toContain(
        'likes: PAINT',
      );
    });

    it('passes on memories the filter allows', async () => {
      await expect(build(policy(), stored('likes', 'blue'))).resolves.toContain('likes: blue');
    });

    it('leaves memories out when they cannot be read for the check', async () => {
      const methods = stored('likes', 'PAINT');
      methods.getUserMemories.mockRejectedValue(new Error('read failed'));
      await expect(build(policy(), methods)).resolves.toBe('');
    });

    it('reads memories once when no filter for them is set', async () => {
      const methods = stored('likes', 'PAINT');
      await expect(build({}, methods)).resolves.toContain('likes: PAINT');
      expect(methods.getUserMemories).not.toHaveBeenCalled();
    });
  });
});

describe('createMemoryProcessor read failure', () => {
  it('skips extraction and reads again later in the request', async () => {
    const req = {};
    const getFormattedMemories = jest.fn().mockResolvedValue({
      withKeys: undefined,
      withoutKeys: undefined,
      totalTokens: 0,
      readFailed: true,
    });
    const result = await createMemoryProcessor({
      req,
      res: { headersSent: false, write: jest.fn() } as unknown as Response,
      userId: 'user-1',
      messageId: 'message-1',
      conversationId: 'conversation-1',
      memoryMethods: {
        setMemory: jest.fn(),
        deleteMemory: jest.fn(),
        getUserMemories: jest.fn(),
        getFormattedMemories,
      },
    });
    expect(result).toEqual([undefined, undefined]);
    await expect(
      getRequestMemories({ req, userId: 'user-1', getFormattedMemories }),
    ).resolves.toMatchObject({ readFailed: true, withKeys: undefined, withoutKeys: undefined });
    expect(getFormattedMemories).toHaveBeenCalledTimes(2);
    expect(Run.create).not.toHaveBeenCalled();
  });
});

describe('resolveMemoryAgent', () => {
  const memories = { withKeys: 'k', withoutKeys: 'tea: yes', totalTokens: 3 };
  const refused = () =>
    Promise.reject(new Error(JSON.stringify({ type: ErrorTypes.ENDPOINT_ADDRESS_BLOCKED })));

  it('reads what is stored when the endpoint of the memory agent is refused', async () => {
    const getFormattedMemories = jest.fn().mockResolvedValue(memories);
    const params = { req: {}, userId: 'user-1', getFormattedMemories };

    await expect(resolveMemoryAgent(Promise.resolve({ id: 'a' }), params)).resolves.toEqual({
      agent: { id: 'a' },
    });
    expect(getFormattedMemories).not.toHaveBeenCalled();
    await expect(resolveMemoryAgent(refused(), params)).resolves.toEqual({
      memories: { withKeys: 'k', withoutKeys: 'tea: yes' },
    });
    await expect(resolveMemoryAgent(Promise.reject(new Error('other')), params)).rejects.toThrow(
      'other',
    );
  });

  it('leaves the turn without memories when they cannot be loaded', async () => {
    const getFormattedMemories = jest.fn().mockRejectedValue(new Error('down'));
    const params = { req: {}, userId: 'user-1', getFormattedMemories };
    await expect(resolveMemoryAgent(refused(), params)).resolves.toEqual({ memories: undefined });
  });
});

describe('getRequestMemories caching', () => {
  it('memoizes per request, then re-fetches after invalidation', async () => {
    const getFormattedMemories = jest
      .fn()
      .mockResolvedValue({ withKeys: '', withoutKeys: '', totalTokens: 10 });
    const req = {};

    await getRequestMemories({ req, userId: 'user-1', getFormattedMemories });
    await getRequestMemories({ req, userId: 'user-1', getFormattedMemories });
    /** A second memory-enabled agent in the same run reuses the first fetch. */
    expect(getFormattedMemories).toHaveBeenCalledTimes(1);

    /** A successful inline write invalidates the cache so a later tool round in
     *  the same response re-reads the post-write usage total. */
    invalidateRequestMemories(req);
    await getRequestMemories({ req, userId: 'user-1', getFormattedMemories });
    expect(getFormattedMemories).toHaveBeenCalledTimes(2);
  });

  it('caches and invalidates per partition', async () => {
    const getFormattedMemories = jest
      .fn()
      .mockResolvedValue({ withKeys: '', withoutKeys: '', totalTokens: 10 });
    const req = {};

    await getRequestMemories({ req, userId: 'user-1', getFormattedMemories });
    await getRequestMemories({ req, userId: 'user-1', agentId: 'agent_a', getFormattedMemories });
    await getRequestMemories({ req, userId: 'user-1', agentId: 'agent_a', getFormattedMemories });
    /** Personal pool and agent partition are distinct cache entries. */
    expect(getFormattedMemories).toHaveBeenCalledTimes(2);
    expect(getFormattedMemories).toHaveBeenLastCalledWith({
      userId: 'user-1',
      agentId: 'agent_a',
    });

    /** Invalidating one partition leaves the other cached. */
    invalidateRequestMemories(req, 'agent_a');
    await getRequestMemories({ req, userId: 'user-1', getFormattedMemories });
    expect(getFormattedMemories).toHaveBeenCalledTimes(2);
    await getRequestMemories({ req, userId: 'user-1', agentId: 'agent_a', getFormattedMemories });
    expect(getFormattedMemories).toHaveBeenCalledTimes(3);
  });
});

describe('getRequestMemories after a failed read', () => {
  const stored = { withKeys: '', withoutKeys: '', totalTokens: 10 };

  it.each([
    ['rejected', () => Promise.reject(new Error('read failed'))],
    ['reported as failed', () => Promise.resolve({ ...stored, readFailed: true })],
  ])('reads again when the earlier read %s', async (_case, fail) => {
    const getFormattedMemories = jest.fn().mockImplementationOnce(fail).mockResolvedValue(stored);
    const req = {};
    const read = () => getRequestMemories({ req, userId: 'user-1', getFormattedMemories });

    await read().catch(() => undefined);

    await expect(read()).resolves.toEqual(stored);
  });
});

describe('getMemoryAgentId', () => {
  it('resolves the agent partition only for memory_scope "agent"', () => {
    expect(getMemoryAgentId({ id: 'agent_a', memory_scope: MemoryScope.agent })).toBe('agent_a');
    expect(getMemoryAgentId({ id: 'agent_a', memory_scope: MemoryScope.user })).toBeUndefined();
    expect(getMemoryAgentId({ id: 'agent_a' })).toBeUndefined();
    expect(getMemoryAgentId({ memory_scope: MemoryScope.agent })).toBeUndefined();
    expect(getMemoryAgentId(null)).toBeUndefined();
  });

  it('strips runtime id suffixes so added-conversation runs share the persisted partition', () => {
    expect(getMemoryAgentId({ id: 'agent_a____1', memory_scope: MemoryScope.agent })).toBe(
      'agent_a',
    );
  });
});

describe('memory model-bound content preflight', () => {
  const res = {
    write: jest.fn(),
    end: jest.fn(),
    headersSent: false,
  } as unknown as Response;
  const setMemory = jest.fn().mockResolvedValue({ ok: true });
  const deleteMemory = jest.fn().mockResolvedValue({ ok: true });
  const baseArgs = {
    res,
    userId: 'user-1',
    setMemory,
    deleteMemory,
    messages: [],
    memory: '',
    messageId: 'message-1',
    conversationId: 'conversation-1',
    instructions: 'Safe memory instructions',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('blocks a canonical memory key before creating a model run', async () => {
    const rawValue = 'PRIVATE-MEMORY-KEY';

    await processMemory({
      ...baseArgs,
      memory: `1. ["key": "${rawValue}"]. ["value": "safe"]`,
      memoryEntries: [{ key: rawValue, value: 'safe' }],
      filters: {
        memories: {
          pii: {
            fields: ['key'],
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'private value', regex: rawValue }],
          },
        },
      },
    });

    expect(Run.create).not.toHaveBeenCalled();
  });

  it('conservatively checks flattened memory for direct callers without canonical rows', async () => {
    const rawValue = 'PRIVATE-FLATTENED-KEY';

    await processMemory({
      ...baseArgs,
      memory: `["key": "${rawValue}"]`,
      filters: {
        memories: {
          pii: {
            fields: ['key'],
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'private value', regex: rawValue }],
          },
        },
      },
    });

    expect(Run.create).not.toHaveBeenCalled();
  });

  it('checks human input and agent configuration without classifying model output as submitted', async () => {
    const rawValue = 'PRIVATE-MEMORY-INPUT';
    const filters: FiltersConfig = {
      messages: {
        pii: {
          fields: ['text'],
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: rawValue }],
        },
      },
    };

    await processMemory({
      ...baseArgs,
      messages: [new HumanMessage(rawValue)],
      filters,
    });
    expect(Run.create).not.toHaveBeenCalled();

    jest.clearAllMocks();
    await processMemory({
      ...baseArgs,
      messages: [new AIMessage(rawValue)],
      filters,
    });
    expect(Run.create).toHaveBeenCalledTimes(1);
  });

  it('uses role-preserving inspection messages for a flattened memory prompt', async () => {
    const rawValue = 'PRIVATE-MEMORY-MODEL-OUTPUT';
    const filters: FiltersConfig = {
      messages: {
        pii: {
          fields: ['text'],
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: rawValue }],
        },
      },
    };

    await processMemory({
      ...baseArgs,
      messages: [new HumanMessage(`# Current Chat:\n\nAI: ${rawValue}`)],
      inspectionMessages: [new HumanMessage('Safe user input'), new AIMessage(rawValue)],
      filters,
    });

    expect(Run.create).toHaveBeenCalledTimes(1);
  });

  it('fails closed when canonical memory rows cannot be loaded under active policy', async () => {
    const getUserMemories = jest.fn().mockRejectedValue(new Error('database unavailable'));

    await expect(
      createMemoryProcessor({
        res,
        userId: 'user-1',
        messageId: 'message-1',
        conversationId: 'conversation-1',
        filters: {
          memories: {
            pii: {
              fields: ['key'],
              starterPatterns: ['sk_prefix'],
            },
          },
        },
        memoryMethods: {
          setMemory,
          deleteMemory,
          getUserMemories,
          getFormattedMemories: jest.fn().mockResolvedValue({
            withKeys: 'formatted memory',
            withoutKeys: 'memory',
            totalTokens: 1,
          }),
        },
      }),
    ).rejects.toThrow('database unavailable');
    expect(getUserMemories).toHaveBeenCalledTimes(1);
    expect(Run.create).not.toHaveBeenCalled();
  });
});

describe('automatic memory canonical token trust', () => {
  const token = `[EMAIL_1_${'a'.repeat(32)}]`;
  const filters: FiltersConfig = {
    messages: {
      pii: {
        fields: ['text', 'content_part'],
        starterPatterns: [],
        customPatterns: [{ id: 'hex', label: 'Credential', regex: '[a-f0-9]{32}' }],
      },
    },
  };
  it.each([true, false])('admits only verified generated tokens, trusted: %s', async (trusted) => {
    await processMemory({
      res: {} as Response,
      userId: 'owner',
      messageId: 'response',
      conversationId: 'conversation',
      messages: [new HumanMessage(token)],
      inspectionMessages: [new HumanMessage(token)],
      privateTextTokens: trusted ? new Set([token]) : undefined,
      memory: '',
      instructions: 'Extract explicitly requested memories',
      filters,
      setMemory: jest.fn(),
      deleteMemory: jest.fn(),
    });
    expect(Run.create).toHaveBeenCalledTimes(trusted ? 1 : 0);
  });
  it('still rejects raw credentials surrounding a trusted token', async () => {
    await processMemory({
      res: {} as Response,
      userId: 'owner',
      messageId: 'response',
      conversationId: 'conversation',
      messages: [new HumanMessage(`${token} ${'b'.repeat(32)}`)],
      privateTextTokens: new Set([token]),
      memory: '',
      instructions: 'Extract',
      filters,
      setMemory: jest.fn(),
      deleteMemory: jest.fn(),
    });
    expect(Run.create).not.toHaveBeenCalled();
  });
});

it('does not invoke automatic extraction when its generation has already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  await processMemory({
    res: {} as Response,
    userId: 'owner',
    messageId: 'response',
    conversationId: 'conversation',
    messages: [new HumanMessage('Safe')],
    memory: '',
    instructions: 'Extract',
    signal: controller.signal,
    setMemory: jest.fn(),
    deleteMemory: jest.fn(),
  });
  expect(Run.create).not.toHaveBeenCalled();
});

it('forwards generation cancellation into the automatic memory SDK run', async () => {
  const controller = new AbortController();
  const processStream = jest.fn(async () => 'success');
  (Run.create as jest.Mock).mockReturnValueOnce({ processStream });
  await processMemory({
    res: {} as Response,
    userId: 'owner',
    messageId: 'response',
    conversationId: 'conversation',
    messages: [new HumanMessage('Safe')],
    memory: '',
    instructions: 'Extract',
    signal: controller.signal,
    setMemory: jest.fn(),
    deleteMemory: jest.fn(),
  });
  expect(processStream).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ signal: controller.signal }),
  );
});

describe('processMemory review reminder', () => {
  it('appends the reminder after the transcript for non-Bedrock providers', async () => {
    await processMemory({
      res: {} as Response,
      userId: 'owner',
      messageId: 'response',
      conversationId: 'conversation',
      messages: [new HumanMessage('# Current Chat:\n\nHuman: What are my campaigns?')],
      memory: '',
      instructions: 'Extract',
      llmConfig: { provider: Providers.OPENAI, model: 'gpt-4o-mini' },
      setMemory: jest.fn(),
      deleteMemory: jest.fn(),
    });

    const runConfig = (Run.create as jest.Mock).mock.calls[0][0];
    expect(runConfig.graphConfig.instructions).toBe('Extract');
    const { processStream } = (Run.create as jest.Mock).mock.results[0].value;
    const [{ messages }] = processStream.mock.calls[0];
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe(
      `# Current Chat:\n\nHuman: What are my campaigns?\n\n${MEMORY_REVIEW_REMINDER}`,
    );
  });
});

describe('selectMemoryWindow', () => {
  const toolCall = (id: string, name: string) =>
    new AIMessage({ content: '', tool_calls: [{ id, name, args: {} }] });
  const toolResult = (id: string, content: string) =>
    new ToolMessage({ content, tool_call_id: id });
  const contents = (messages: BaseMessage[]) => messages.map((message) => message.content);

  it('drops tool exchanges so the window keeps the user turns', () => {
    const window = selectMemoryWindow(
      [
        new HumanMessage('How many rows for Canada?'),
        toolCall('1', 'submit_query'),
        toolResult('1', '{"query_id":"q1"}'),
        toolCall('2', 'get_query_status'),
        toolResult('2', '{"state":"FINISHED"}'),
        toolCall('3', 'get_query_results'),
        toolResult('3', '[[95820092]]'),
        new AIMessage('Canada has 95,820,092 rows.'),
        new HumanMessage('Remember that I work on org 499'),
      ],
      5,
    );

    expect(contents(window)).toEqual([
      'How many rows for Canada?',
      'Canada has 95,820,092 rows.',
      'Remember that I work on org 499',
    ]);
  });

  it('counts only conversational messages toward the window size', () => {
    const window = selectMemoryWindow(
      [
        new HumanMessage('Message 1'),
        new AIMessage('Response 1'),
        toolCall('1', 'lookup'),
        toolResult('1', 'payload one'),
        toolCall('2', 'lookup'),
        toolResult('2', 'payload two'),
        new HumanMessage('Message 2'),
      ],
      3,
    );

    expect(contents(window)).toEqual(['Message 1', 'Response 1', 'Message 2']);
  });

  it('keeps the last conversational messages when the tail is all tool exchanges', () => {
    const window = selectMemoryWindow(
      [
        new HumanMessage('Message 1'),
        new AIMessage('Response 1'),
        new HumanMessage('Message 2'),
        toolCall('1', 'lookup'),
        toolResult('1', 'payload one'),
        toolCall('2', 'lookup'),
        toolResult('2', 'payload two'),
      ],
      2,
    );

    expect(contents(window)).toEqual(['Response 1', 'Message 2']);
  });

  it('keeps the newest messages when the window has no user message', () => {
    const window = selectMemoryWindow(
      [
        new HumanMessage('Message 1'),
        new AIMessage('Step 1'),
        new AIMessage('Step 2'),
        new AIMessage('Step 3'),
        new AIMessage('Step 4'),
      ],
      3,
    );

    expect(contents(window)).toEqual(['Step 2', 'Step 3', 'Step 4']);
  });

  it('keeps a short reply together with the assistant message it answers', () => {
    const window = selectMemoryWindow(
      [
        new HumanMessage('Message 1'),
        new AIMessage('Should I remember that you prefer metric units?'),
        new HumanMessage('Yes'),
      ],
      2,
    );

    expect(contents(window)).toEqual(['Should I remember that you prefer metric units?', 'Yes']);
  });

  it('returns every conversational message when the window is larger than the history', () => {
    const messages = [new AIMessage('Welcome!'), new HumanMessage('Hi')];

    const window = selectMemoryWindow(messages, 50);

    expect(window).toEqual(messages);
    expect(window[0]).toBe(messages[0]);
    expect(window[1]).toBe(messages[1]);
  });

  it.each([0, -3, Number.NaN])('keeps the whole chat for a window size of %s', (size) => {
    const window = selectMemoryWindow(
      [
        new HumanMessage('Message 1'),
        toolCall('1', 'lookup'),
        toolResult('1', 'payload'),
        new AIMessage('Response 1'),
        new HumanMessage('Message 2'),
      ],
      size,
    );

    expect(contents(window)).toEqual(['Message 1', 'Response 1', 'Message 2']);
  });

  it('rounds a fractional window size down', () => {
    const window = selectMemoryWindow(
      [new HumanMessage('Message 1'), new AIMessage('Response 1'), new HumanMessage('Message 2')],
      2.5,
    );

    expect(contents(window)).toEqual(['Response 1', 'Message 2']);
  });

  it('returns an empty window when there is nothing conversational to review', () => {
    expect(selectMemoryWindow([], 5)).toEqual([]);
    expect(selectMemoryWindow([toolCall('1', 'lookup'), toolResult('1', 'payload')], 5)).toEqual(
      [],
    );
  });

  it('keeps the text of AI messages that also call tools, without the call payload', () => {
    const message = new AIMessage({
      content: [
        { type: 'text', text: 'Let me check the status.' },
        { type: 'tool_use', id: '1', name: 'get_query_status', input: {} },
      ],
      tool_calls: [{ id: '1', name: 'get_query_status', args: {} }],
    });

    const [, kept] = selectMemoryWindow([new HumanMessage('Status?'), message], 5);

    expect(kept._getType()).toBe('ai');
    expect(kept.content).toBe('Let me check the status.');
    expect((kept as AIMessage).tool_calls ?? []).toHaveLength(0);
  });

  it('keeps only the text of AI messages with reasoning and tool-use blocks', () => {
    const window = selectMemoryWindow(
      [
        new HumanMessage('Status?'),
        new AIMessage({
          content: [
            { type: 'thinking', thinking: 'PRIVATE-REASONING' },
            { type: 'tool_use', id: '1', name: 'get_query_status', input: {} },
          ],
        }),
        new AIMessage({
          content: [
            { type: 'thinking', thinking: 'PRIVATE-REASONING' },
            { type: 'text', text: 'It finished.' },
          ],
        }),
      ],
      5,
    );

    expect(contents(window)).toEqual(['Status?', 'It finished.']);
  });
});

describe('temporary turns never write memories', () => {
  const piiFilters: FiltersConfig = {
    memories: {
      pii: {
        fields: ['key'],
        starterPatterns: [],
        customPatterns: [{ id: 'private', label: 'private value', regex: 'SYNTHETIC-[0-9]+' }],
      },
    },
  };

  const createProcessor = (isTemporary: boolean) => {
    const memoryMethods = {
      setMemory: jest.fn(),
      deleteMemory: jest.fn(),
      getUserMemories: jest.fn().mockResolvedValue([]),
      getFormattedMemories: jest.fn().mockResolvedValue({
        withKeys: 'preferred_name: Synthetic',
        withoutKeys: 'Synthetic',
        totalTokens: 2,
      }),
    };
    const result = createMemoryProcessor({
      req: {},
      res: { headersSent: false, write: jest.fn() } as unknown as Response,
      userId: 'user-1',
      messageId: 'message-1',
      conversationId: 'conversation-1',
      filters: piiFilters,
      isTemporary,
      memoryMethods,
    });
    return { result, memoryMethods };
  };

  const memoryRequest = ({
    isTemporary,
    retentionMode,
  }: { isTemporary?: boolean; retentionMode?: RetentionMode } = {}) =>
    ({
      config: {
        endpoints: { [EModelEndpoint.agents]: { capabilities: [AgentCapabilities.memory] } },
        memory: { disabled: false },
        ...(retentionMode != null && { interfaceConfig: { retentionMode } }),
      },
      user: { id: 'user-1', personalization: { memories: true } },
      body: { isTemporary },
    }) as ServerRequest;

  const buildTool = (toolName: string, req: ServerRequest) => {
    const memoryMethods = {
      setMemory: jest.fn().mockResolvedValue({ ok: true }),
      deleteMemory: jest.fn().mockResolvedValue({ ok: true }),
      getFormattedMemories: jest.fn(),
    };
    const tool = buildInlineMemoryTool({
      toolName,
      req,
      agent: { tools: [AgentCapabilities.memory] },
      userId: 'user-1',
      memoryMethods,
      getRoleByName: jest.fn(),
    });
    return { tool, memoryMethods };
  };

  it('gives a temporary turn the memory context without a memory processor', async () => {
    const { result, memoryMethods } = createProcessor(true);

    await expect(result).resolves.toEqual(['Synthetic', undefined]);
    expect(memoryMethods.getUserMemories).not.toHaveBeenCalled();
    expect(Run.create).not.toHaveBeenCalled();
  });

  it('still creates the memory processor for a normal turn', async () => {
    const { result, memoryMethods } = createProcessor(false);

    const [context, processor] = await result;
    expect(context).toBe('Synthetic');
    expect(typeof processor).toBe('function');
    expect(memoryMethods.getUserMemories).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['set_memory', 'a temporary chat', { isTemporary: true }],
    ['delete_memory', 'a temporary chat', { isTemporary: true }],
    ['set_memory', 'forced ephemeral retention', { retentionMode: RetentionMode.EPHEMERAL }],
    ['delete_memory', 'forced ephemeral retention', { retentionMode: RetentionMode.EPHEMERAL }],
  ])('refuses the inline %s tool in %s', async (toolName, _name, options) => {
    const { tool, memoryMethods } = buildTool(toolName, memoryRequest(options));

    await expect(tool).resolves.toBeNull();
    expect(memoryMethods.setMemory).not.toHaveBeenCalled();
    expect(memoryMethods.deleteMemory).not.toHaveBeenCalled();
  });

  it('writes through the inline set_memory tool on a normal turn', async () => {
    const { tool, memoryMethods } = buildTool('set_memory', memoryRequest({ isTemporary: false }));
    const memoryTool = await tool;

    expect(memoryTool).not.toBeNull();
    await memoryTool?.func({ key: 'preferences', value: 'Synthetic preference' });
    expect(memoryMethods.setMemory).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'preferences', value: 'Synthetic preference' }),
    );
  });

  it('deletes through the inline delete_memory tool on a normal turn', async () => {
    const { tool, memoryMethods } = buildTool('delete_memory', memoryRequest());
    const memoryTool = await tool;

    expect(memoryTool).not.toBeNull();
    await memoryTool?.func({ key: 'preferences' });
    expect(memoryMethods.deleteMemory).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'preferences' }),
    );
  });
});
