import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { RemotePromptAgent } from './prompt';
import { prepareOpenAIRunPrompt, prepareResponseRunPrompt } from './prompt';

describe('prepareOpenAIRunPrompt', () => {
  it('strips leading system messages before formatting and appends them after context injection', async () => {
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      endpoint: 'openAI',
      instructions: 'You are a librarian.',
    };
    const buildRunToolSet = jest.fn().mockReturnValue(new Set(['search']));
    const formatAgentMessages = jest.fn().mockReturnValue({
      messages: [{ role: 'user', content: 'Hello' }],
      summary: undefined,
      indexTokenCountMap: { 0: 5 },
    });
    const applyContextToAgent = jest.fn(async ({ agent }: { agent: RemotePromptAgent }) => {
      agent.instructions = `${agent.instructions}\n\nMCP server guidance.`;
    });

    const prepared = prepareOpenAIRunPrompt(
      {
        messages: [
          { role: 'system', content: 'Answer in German.' },
          { role: 'user', content: 'Hello' },
        ],
        primaryConfig,
        handoffAgents: [],
      },
      {
        buildRunToolSet,
        formatAgentMessages: formatAgentMessages as never,
      },
    );

    expect(formatAgentMessages).toHaveBeenCalledWith(
      [{ role: 'user', content: 'Hello' }],
      {},
      new Set(['search']),
    );
    expect(primaryConfig.instructions).toBe('You are a librarian.');

    await prepared.applyContext(
      {
        runAgents: [primaryConfig],
        req: {} as never,
        userId: 'user-1',
        memoryAvailable: false,
        getUserMemories: jest.fn(),
        getFormattedMemories: jest.fn(),
        mcpManager: {} as never,
      },
      {
        buildAgentContextAttachmentsByAgentId: jest.fn().mockReturnValue(new Map()),
        buildAgentScopedContext: jest.fn().mockResolvedValue(new Map()),
        buildInlineMemoryContext: jest.fn().mockResolvedValue(''),
        applyContextToAgent: applyContextToAgent as never,
      },
    );

    expect(applyContextToAgent).toHaveBeenCalledTimes(1);
    expect(primaryConfig.instructions).toBe(
      'You are a librarian.\n\nMCP server guidance.\n\nAnswer in German.',
    );
  });

  it('preserves leading client system instructions for handoff agents without touching subagent members', async () => {
    const subagentMember: RemotePromptAgent = {
      id: 'sub-1',
      instructions: 'Isolated subagent.',
    };
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      endpoint: 'openAI',
      instructions: 'Primary.',
      subagentGraphConfigs: [{ memberConfigs: [subagentMember] }],
    };
    const handoffAgent: RemotePromptAgent = {
      id: 'agent-2',
      endpoint: 'openAI',
      instructions: 'Handoff specialist.',
    };

    const prepared = prepareOpenAIRunPrompt(
      {
        messages: [
          { role: 'system', content: 'Answer in German.' },
          { role: 'user', content: 'Hello' },
        ],
        primaryConfig,
        handoffAgents: [handoffAgent],
      },
      {
        buildRunToolSet: jest.fn().mockReturnValue(new Set()),
        formatAgentMessages: jest.fn().mockReturnValue({
          messages: [{ role: 'user', content: 'Hello' }],
          summary: undefined,
          indexTokenCountMap: { 0: 5 },
        }) as never,
      },
    );

    await prepared.applyContext(
      {
        runAgents: [primaryConfig, handoffAgent],
        req: {} as never,
        userId: 'user-1',
        memoryAvailable: false,
        getUserMemories: jest.fn(),
        getFormattedMemories: jest.fn(),
        mcpManager: {} as never,
      },
      {
        buildAgentContextAttachmentsByAgentId: jest.fn().mockReturnValue(new Map()),
        buildAgentScopedContext: jest.fn().mockResolvedValue(new Map()),
        buildInlineMemoryContext: jest.fn().mockResolvedValue(''),
        applyContextToAgent: jest.fn().mockResolvedValue(undefined) as never,
      },
    );

    expect(primaryConfig.instructions).toBe('Primary.\n\nAnswer in German.');
    expect(handoffAgent.instructions).toBe('Handoff specialist.\n\nAnswer in German.');
    expect(subagentMember.instructions).toBe('Isolated subagent.');
  });

  it('uses the mixed skill base directory when OpenAI handoff agents span attached and sandbox routes', () => {
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      endpoint: 'openAI',
      codeEnvAvailable: true,
      codeExecutionContext: {
        environmentType: 'attached',
        codeWorkspace: {
          environmentId: 'env-1',
          workspaceId: 'ws-1',
          operations: ['execute_command'],
        },
      },
      manualSkillPrimes: [
        { name: 'docx', body: 'python scripts/run.py', codeFileLocation: 'programmatic' },
      ],
    };
    const handoffAgent: RemotePromptAgent = {
      id: 'agent-2',
      endpoint: 'openAI',
      codeEnvAvailable: true,
      codeExecutionContext: { environmentType: 'managed' },
    };

    const prepared = prepareOpenAIRunPrompt(
      {
        messages: [{ role: 'user', content: 'Hello' }],
        primaryConfig,
        handoffAgents: [handoffAgent],
      },
      {
        buildRunToolSet: jest.fn().mockReturnValue(new Set()),
        formatAgentMessages: jest.fn().mockReturnValue({
          messages: [new HumanMessage('Hello')],
          summary: undefined,
          indexTokenCountMap: { 0: 5 },
        }) as never,
      },
    );

    expect(prepared.formattedMessages[0].content).toContain(
      'Skill base directory: ${LIBRECHAT_CODE_DATA_DIR:-/mnt/data}/skills/docx',
    );
  });

  it('uses the mixed skill base directory when OpenAI subagentAgentConfigs span attached and sandbox routes', () => {
    const subagent: RemotePromptAgent = {
      id: 'subagent-1',
      endpoint: 'openAI',
      codeEnvAvailable: true,
      codeExecutionContext: { environmentType: 'managed' },
    };
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      endpoint: 'openAI',
      codeEnvAvailable: true,
      codeExecutionContext: {
        environmentType: 'attached',
        codeWorkspace: {
          environmentId: 'env-1',
          workspaceId: 'ws-1',
          operations: ['execute_command'],
        },
      },
      manualSkillPrimes: [
        { name: 'docx', body: 'python scripts/run.py', codeFileLocation: 'programmatic' },
      ],
      subagentAgentConfigs: new Map([[subagent.id, subagent]]),
    };

    const prepared = prepareOpenAIRunPrompt(
      {
        messages: [{ role: 'user', content: 'Hello' }],
        primaryConfig,
        handoffAgents: [],
      },
      {
        buildRunToolSet: jest.fn().mockReturnValue(new Set()),
        formatAgentMessages: jest.fn().mockReturnValue({
          messages: [new HumanMessage('Hello')],
          summary: undefined,
          indexTokenCountMap: { 0: 5 },
        }) as never,
      },
    );

    expect(prepared.formattedMessages[0].content).toContain(
      'Skill base directory: ${LIBRECHAT_CODE_DATA_DIR:-/mnt/data}/skills/docx',
    );
  });
});

describe('prepareResponseRunPrompt', () => {
  it('inspects unmerged agent instructions before folding leading system messages', () => {
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      instructions: 'You are a librarian.',
    };
    const seenAgentInstructions: Array<string | null | undefined> = [];
    const formatResponseMessages = jest.fn().mockReturnValue({
      messages: [{ role: 'user', content: 'Hello' }],
      summary: undefined,
      indexTokenCountMap: { 0: 5 },
    });
    const assertModelBoundContent = jest.fn(
      ({ agents }: { agents?: readonly RemotePromptAgent[] }) => {
        seenAgentInstructions.push(agents?.[0]?.instructions);
      },
    );

    const prepared = prepareResponseRunPrompt(
      {
        primaryConfig,
        handoffAgents: [],
        modelBoundAgents: [primaryConfig],
        previousMessages: [],
        submitted: [
          { role: 'system', content: 'Answer in German.' },
          { role: 'user', content: 'Hello' },
        ],
        inputMessages: [
          { role: 'system', content: 'Answer in German.' },
          { role: 'user', content: 'Hello' },
        ],
      },
      {
        buildRunToolSet: jest.fn().mockReturnValue(new Set()),
        formatResponseMessages: formatResponseMessages as never,
        collectModelBoundAgentFiles: jest.fn().mockReturnValue([]),
        assertModelBoundContent: assertModelBoundContent as never,
      },
    );

    expect(formatResponseMessages).toHaveBeenCalledWith(
      [{ role: 'user', content: 'Hello' }],
      new Set(),
      false,
      false,
      { bodies: undefined, fresh: new Set() },
    );
    expect(seenAgentInstructions).toEqual(['You are a librarian.']);
    expect(primaryConfig.instructions).toBe('You are a librarian.\n\nAnswer in German.');
    expect(prepared.formattedMessages).toEqual([{ role: 'user', content: 'Hello' }]);
  });

  it('does not mutate primaryConfig.instructions if content inspection throws', () => {
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      instructions: 'You are a librarian.',
    };

    expect(() =>
      prepareResponseRunPrompt(
        {
          primaryConfig,
          handoffAgents: [],
          modelBoundAgents: [primaryConfig],
          previousMessages: [],
          submitted: [
            { role: 'system', content: 'Secret client prompt.' },
            { role: 'user', content: 'Hello' },
          ],
          inputMessages: [
            { role: 'system', content: 'Secret client prompt.' },
            { role: 'user', content: 'Hello' },
          ],
        },
        {
          buildRunToolSet: jest.fn().mockReturnValue(new Set()),
          formatResponseMessages: jest.fn().mockReturnValue({
            messages: [],
            summary: undefined,
            indexTokenCountMap: {},
          }) as never,
          collectModelBoundAgentFiles: jest.fn().mockReturnValue([]),
          assertModelBoundContent: jest.fn(() => {
            throw new Error('blocked');
          }) as never,
        },
      ),
    ).toThrow('blocked');

    expect(primaryConfig.instructions).toBe('You are a librarian.');
  });

  it('folds leading system instructions into handoff agents after content inspection', () => {
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      instructions: 'Primary.',
    };
    const handoffAgent: RemotePromptAgent = {
      id: 'agent-2',
      instructions: 'Handoff specialist.',
    };
    const seenInstructions: Array<Array<string | null | undefined>> = [];

    prepareResponseRunPrompt(
      {
        primaryConfig,
        handoffAgents: [handoffAgent],
        modelBoundAgents: [primaryConfig, handoffAgent],
        previousMessages: [],
        submitted: [
          { role: 'system', content: 'Answer in German.' },
          { role: 'user', content: 'Hello' },
        ],
        inputMessages: [
          { role: 'system', content: 'Answer in German.' },
          { role: 'user', content: 'Hello' },
        ],
      },
      {
        buildRunToolSet: jest.fn().mockReturnValue(new Set()),
        formatResponseMessages: jest.fn().mockReturnValue({
          messages: [{ role: 'user', content: 'Hello' }],
          summary: undefined,
          indexTokenCountMap: { 0: 5 },
        }) as never,
        collectModelBoundAgentFiles: jest.fn().mockReturnValue([]),
        assertModelBoundContent: jest.fn(
          ({ agents }: { agents?: readonly RemotePromptAgent[] }) => {
            seenInstructions.push((agents ?? []).map((a) => a.instructions));
          },
        ) as never,
      },
    );

    expect(seenInstructions).toEqual([['Primary.', 'Handoff specialist.']]);
    expect(primaryConfig.instructions).toBe('Primary.\n\nAnswer in German.');
    expect(handoffAgent.instructions).toBe('Handoff specialist.\n\nAnswer in German.');
  });

  it('uses the mixed skill base directory when Responses handoff agents span attached and sandbox routes', () => {
    const primaryConfig: RemotePromptAgent = {
      id: 'agent-1',
      codeEnvAvailable: true,
      codeExecutionContext: {
        environmentType: 'attached',
        codeWorkspace: {
          environmentId: 'env-1',
          workspaceId: 'ws-1',
          operations: ['execute_command'],
        },
      },
      manualSkillPrimes: [
        { name: 'docx', body: 'python scripts/run.py', codeFileLocation: 'programmatic' },
      ],
    };
    const handoffAgent: RemotePromptAgent = {
      id: 'agent-2',
      codeEnvAvailable: true,
      codeExecutionContext: { environmentType: 'managed' },
    };

    const prepared = prepareResponseRunPrompt(
      {
        primaryConfig,
        handoffAgents: [handoffAgent],
        modelBoundAgents: [primaryConfig, handoffAgent],
        previousMessages: [],
        submitted: [{ role: 'user', content: 'Hello' }],
        inputMessages: [{ role: 'user', content: 'Hello' }],
      },
      {
        buildRunToolSet: jest.fn().mockReturnValue(new Set()),
        formatResponseMessages: jest.fn().mockReturnValue({
          messages: [new HumanMessage('Hello')],
          summary: undefined,
          indexTokenCountMap: { 0: 5 },
        }) as never,
        collectModelBoundAgentFiles: jest.fn().mockReturnValue([]),
        assertModelBoundContent: jest.fn() as never,
      },
    );

    expect(prepared.formattedMessages[0].content).toContain(
      'Skill base directory: ${LIBRECHAT_CODE_DATA_DIR:-/mnt/data}/skills/docx',
    );
  });
});
