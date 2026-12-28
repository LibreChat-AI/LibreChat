import { Readable } from 'node:stream';
import { Providers } from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import type { AppConfig } from '@librechat/data-schemas';
import type { InternalMessage } from '../responses/service';
import type { InputItem } from '../responses/types';
import type { WebHistoryHost } from './webHistory';
import type { RemotePromptAgent } from './prompt';
import type { FileInputHost } from './documents';
import type { ServerRequest } from '~/types';
import {
  prepareOpenAIRunPrompt,
  prepareRemoteChatPrompt,
  prepareRemoteResponsePrompt,
  prepareResponseRunPrompt,
} from './prompt';
import { convertInputToMessages } from '../responses/service';
import { createValidPdf } from '~/files/encode/pdf.fixture';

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
      undefined,
      undefined,
    );
    expect(primaryConfig.instructions).toBe('You are a librarian.');

    await prepared.applyContext(
      {
        runAgents: [primaryConfig],
        req: {} as never,
        readMemories: async () => ({ contents: [] }),
        mcpManager: {} as never,
      },
      {
        buildAgentScopedContext: jest.fn().mockResolvedValue(new Map()),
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
        readMemories: async () => ({ contents: [] }),
        mcpManager: {} as never,
      },
      {
        buildAgentScopedContext: jest.fn().mockResolvedValue(new Map()),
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

describe('when the messages of a stored conversation were sent', () => {
  const agent = (map?: Record<string, unknown>): RemotePromptAgent => ({
    id: 'agent-1',
    dynamicToolContextMap: map,
  });
  const user = (content: InternalMessage['content'], createdAt?: string) => ({
    role: 'user' as const,
    content,
    isCreatedByUser: true,
    ...(createdAt && { createdAt }),
  });
  const run = (
    clock: Parameters<typeof prepareResponseRunPrompt>[0]['clock'],
    primaryConfig = agent(),
  ) => {
    const formatResponseMessages = jest.fn().mockReturnValue({ messages: [] });
    prepareResponseRunPrompt(
      {
        clock,
        primaryConfig,
        handoffAgents: [],
        modelBoundAgents: [primaryConfig],
        previousMessages: [
          user('First?', '2026-03-01T10:00:00Z'),
          { role: 'assistant', content: 'Yes' },
        ],
        submitted: [
          { role: 'user', content: [{ type: 'text', text: 'Second?' }] },
          { role: 'user', content: 'Third?' },
        ],
        inputMessages: [],
      },
      {
        buildRunToolSet: jest.fn().mockReturnValue(new Set()),
        formatResponseMessages: formatResponseMessages as never,
        collectModelBoundAgentFiles: jest.fn().mockReturnValue([]),
      },
    );
    return formatResponseMessages.mock.calls[0][0].map(
      ({ content }: InternalMessage) => content,
    ) as InternalMessage['content'][];
  };
  const clock = {
    turnStartedAt: Date.parse('2026-03-02T09:30:00Z'),
    conversationCreatedAt: '2026-03-01T10:00:00.000Z',
    body: { timezone: 'UTC' },
  };

  it('is told before each message of the person', () => {
    const [first, reply, second, third] = run({
      ...clock,
      config: { endpoints: { agents: { promptMessageTimestamps: true } } },
    });
    expect(first).toMatch(/Message sent: 2026-03-01 10:00:00 [\s\S]*\n\nFirst\?$/);
    expect(reply).toBe('Yes');
    expect(second).toEqual([
      { type: 'text', text: expect.stringMatching(/sent: 2026-03-02 09:30:00 [\s\S]*Second\?$/) },
    ]);
    expect(third).toMatch(/sent: 2026-03-02 09:30:00 [\s\S]*Third\?$/);
  });

  it('says once that the date has changed, to an agent that was told a date', () => {
    const config = { endpoints: { agents: { promptCache: { stableContext: true } } } };
    const [first, , second, third] = run({ ...clock, config }, agent({ web_search: 'Today' }));
    expect(first).toBe('First?');
    expect(JSON.stringify(second)).toContain('Current date changed to: 2026-03-02 (Mon');
    expect(third).toBe('Third?');
    expect(run({ ...clock, config })[3]).toBe('Third?');
  });

  it('is left out when neither setting asks for it, or nothing is stored', () => {
    const plain = ['First?', 'Yes', [{ type: 'text', text: 'Second?' }], 'Third?'];
    expect(run({ ...clock, config: {} })).toEqual(plain);
    expect(run(undefined)).toEqual(plain);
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
      { bodies: undefined, fresh: new Set(), intents: new Set() },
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

  it.each([
    [undefined, undefined, true, true],
    [undefined, false, true, false],
    [false, undefined, false, false],
  ])(
    'tells a handoff agent what a caller adds only if both allow it (%s, %s)',
    (first, second, firstTold, secondTold) => {
      const primaryConfig: RemotePromptAgent = {
        id: 'agent_1',
        instructions: 'Primary.',
        allow_caller_instructions: first,
      };
      const handoffAgent: RemotePromptAgent = {
        id: 'agent_2',
        instructions: 'Specialist.',
        allow_caller_instructions: second,
      };
      const submitted: Array<{ role: 'system' | 'user'; content: string }> = [
        { role: 'system', content: 'Answer in German.' },
        { role: 'user', content: 'Hello' },
        { role: 'system', content: 'Be brief.' },
      ];
      const formatResponseMessages = jest.fn().mockReturnValue({ messages: [] });
      const formatAgentMessages = jest.fn().mockReturnValue({ messages: [] });
      const agents = { primaryConfig, handoffAgents: [handoffAgent] };
      /** All agents read the same history, so one that is closed decides for a later message. */
      const shared = [
        expect.objectContaining({ role: 'user', content: 'Hello' }),
        expect.objectContaining({
          role: first !== false && second !== false ? 'system' : 'user',
          content: 'Be brief.',
        }),
      ];
      const history =
        first !== false ? shared : [expect.objectContaining({ role: 'user' }), ...shared];

      prepareOpenAIRunPrompt(
        { ...agents, messages: submitted },
        { formatAgentMessages, buildRunToolSet: jest.fn().mockReturnValue(new Set()) },
      );
      expect(formatAgentMessages.mock.calls[0][0]).toEqual(history);

      prepareResponseRunPrompt(
        {
          ...agents,
          modelBoundAgents: [primaryConfig, handoffAgent],
          previousMessages: [],
          submitted,
          inputMessages: submitted,
        },
        {
          buildRunToolSet: jest.fn().mockReturnValue(new Set()),
          formatResponseMessages: formatResponseMessages as never,
          collectModelBoundAgentFiles: jest.fn().mockReturnValue([]),
          assertModelBoundContent: jest.fn() as never,
        },
      );
      expect(formatResponseMessages.mock.calls[0][0]).toEqual(history);

      const added = '\n\nAnswer in German.';
      expect(primaryConfig.instructions).toBe(`Primary.${firstTold ? added : ''}`);
      expect(handoffAgent.instructions).toBe(`Specialist.${secondTold ? added : ''}`);
    },
  );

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

it('puts what is new before the words of the person, and what plugins added behind them', async () => {
  const primaryConfig = { id: 'agent', provider: Providers.OPENAI };
  const submitted: InternalMessage[] = [{ role: 'user', content: 'When?' }];
  const formatResponseMessages = jest.fn().mockReturnValue({ messages: [] });
  await prepareRemoteResponsePrompt(
    {
      input: 'When?',
      submitted,
      chain: [],
      primaryConfig,
      handoffAgents: [],
      background: false,
      inputMessages: submitted,
      previousMessages: [
        { messageId: 'q', role: 'user', content: 'Hello' },
        { messageId: 'a', role: 'assistant', content: 'Hi' },
      ],
      conversationId: 'conversation',
      modelBoundAgents: [primaryConfig],
      notes: new Map([[2, 'Memory changed.']]),
      pluginContext: [{ plugin: 'Notes', text: 'It ships on Friday.' }],
    },
    {
      formatResponseMessages,
      buildRunToolSet: () => new Set(),
      files: {
        primaryConfig,
        req: { config: {} } as ServerRequest,
        principal: { userId: 'owner' },
        recipients: [primaryConfig],
        getOwnedFiles: jest.fn(),
        getOwnedFileContents: jest.fn(),
        getStrategyFunctions: jest.fn(),
      },
    },
  );
  const [messages] = formatResponseMessages.mock.calls[0];
  expect(messages.map(({ content }: InternalMessage) => content)).toEqual([
    'Hello',
    'Hi',
    expect.stringMatching(
      /^Memory changed\.\n\nWhen\?\s+\[Added by the plugin "Notes"\]\nIt ships on Friday\.$/,
    ),
  ]);
});

describe('PDF pages in one request', () => {
  const pdf = (name: string, pages: number) => ({
    filename: `${name}.pdf`,
    file_data: `data:application/pdf;base64,${createValidPdf(pages).toString('base64')}`,
  });
  const first = pdf('first', 60);
  const second = pdf('second', 60);
  const note = { type: 'text', text: '[File: "first.pdf" left out of this request]' };
  const kept = expect.objectContaining({ type: 'document' });
  const refusal = {
    name: 'Error',
    status: 400,
    code: 'invalid_file_input',
    message:
      'The PDF files in this request have 120 pages together, and the configured model accepts 100.',
  };

  function host(provider: Providers = Providers.ANTHROPIC): FileInputHost & WebHistoryHost {
    const primaryConfig = { id: 'agent', provider, model_parameters: {} };
    /** Pages are counted in a process of its own, which may start slowly on a busy machine. */
    const config = { fileConfig: { pdfPageCount: { timeoutMs: 10_000 } } } as AppConfig;
    return {
      req: { config } as ServerRequest,
      principal: { userId: 'owner' },
      primaryConfig,
      recipients: [primaryConfig],
      getOwnedFiles: jest.fn(),
      getOwnedFileContents: jest.fn(),
      getStrategyFunctions: jest.fn(),
    };
  }

  const primaryConfig: RemotePromptAgent = { id: 'agent', provider: Providers.ANTHROPIC };

  const chat = (files: FileInputHost, ...turns: Array<Array<ReturnType<typeof pdf>>>) =>
    prepareRemoteChatPrompt(
      {
        primaryConfig,
        handoffAgents: [],
        messages: turns.map((turn) => ({
          role: 'user',
          content: turn.map((file) => ({ type: 'file' as const, file })),
        })),
      },
      { files },
    );

  const responses = (input: InputItem[]) => {
    const submitted = convertInputToMessages(input);
    return prepareRemoteResponsePrompt(
      {
        input,
        submitted,
        primaryConfig,
        chain: [],
        handoffAgents: [],
        background: false,
        previousMessages: [],
        inputMessages: submitted,
        conversationId: 'conversation',
        modelBoundAgents: [primaryConfig],
      },
      { files: host(), buildRunToolSet: () => new Set(['lookup']) },
    );
  };

  const asks = (...files: Array<ReturnType<typeof pdf>>): InputItem => ({
    type: 'message',
    role: 'user',
    content: files.map((file) => ({ type: 'input_file', ...file })),
  });

  it('leaves an earlier PDF out of a Chat Completions request that would pass the limit', async () => {
    const { formattedMessages } = await chat(host(), [first], [second]);
    expect(formattedMessages.map(({ content }) => content)).toEqual([[note], [kept]]);
  });

  it('keeps every PDF for a provider without a page limit', async () => {
    const { formattedMessages } = await chat(host(Providers.OPENAI), [first], [second]);
    expect(JSON.stringify(formattedMessages)).not.toContain('left out');
  });

  it('is not limited by a subagent, which never gets these messages', async () => {
    const files = host(Providers.BEDROCK);
    const child = { provider: Providers.ANTHROPIC, model_parameters: {} };
    const parent = { ...files.primaryConfig, subagentAgentConfigs: [child] };
    const { formattedMessages } = await chat(
      { ...files, primaryConfig: parent, recipients: [parent] },
      [first, second],
    );
    expect(JSON.stringify(formattedMessages)).not.toContain('left out');
  });

  it('refuses a Chat Completions message whose own PDFs pass the limit', async () => {
    await expect(chat(host(), [first, second])).rejects.toMatchObject(refusal);
  });

  it('leaves an earlier PDF out of a Responses request, also one that a function returned', async () => {
    const { formattedMessages } = await responses([
      { type: 'message', role: 'user', content: 'Look it up' },
      { type: 'function_call', call_id: 'call', name: 'lookup', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call',
        output: [{ type: 'input_file', ...first }],
      },
      asks(second),
    ]);
    expect(formattedMessages.find((message) => message.getType() === 'tool')?.content).toEqual([
      note,
    ]);
    expect(formattedMessages[formattedMessages.length - 1].content).toEqual([kept]);
  });

  it('leaves PDFs that a function just returned out instead of refusing the request', async () => {
    const { formattedMessages } = await responses([
      { type: 'message', role: 'user', content: 'Look it up' },
      { type: 'function_call', call_id: 'call', name: 'lookup', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call',
        output: [first, second].map((file) => ({ type: 'input_file', ...file })),
      },
    ]);
    expect(formattedMessages[formattedMessages.length - 1].content).toEqual([
      note,
      expect.objectContaining({ type: 'file', source_type: 'base64' }),
    ]);
  });

  it('gives documents of web chat and of the request names of their own for Bedrock', async () => {
    const small = pdf('report', 1);
    const files = host(Providers.BEDROCK);
    const stored = {
      file_id: 'web',
      user: 'owner',
      type: 'application/pdf',
      bytes: 9,
      source: 's3',
    };
    const bytes = Buffer.from(small.file_data.split(',')[1], 'base64');
    const input = [asks(small)];
    const submitted = convertInputToMessages(input);
    const previousMessages = [
      { messageId: 'q', role: 'user' as const, content: 'Read it', files: [{ file_id: 'web' }] },
    ];
    const agent: RemotePromptAgent = { id: 'agent', provider: Providers.BEDROCK };
    const { formattedMessages, storedMessages } = await prepareRemoteResponsePrompt(
      {
        input,
        submitted,
        previousMessages,
        chain: [],
        handoffAgents: [],
        background: false,
        primaryConfig: agent,
        inputMessages: submitted,
        modelBoundAgents: [agent],
        conversationId: 'conversation',
      },
      {
        files: {
          ...files,
          getOwnedFileContents: jest.fn(async () => [
            { ...stored, filename: small.filename, filepath: '/report.pdf' } as never,
          ]),
          getStrategyFunctions: jest.fn(() => ({
            getDownloadStream: async () => Readable.from([bytes]),
          })),
        },
      },
    );
    const names = JSON.stringify(formattedMessages).match(/"name":"report[^"]*"/g);
    expect(names).toEqual(['"name":"report_pdf"', '"name":"report_pdf (2)"']);
    expect(storedMessages[0].content).toBe('Read it');
  });

  it('refuses a Responses message whose own PDFs pass the limit', async () => {
    await expect(responses([asks(first, second)])).rejects.toMatchObject(refusal);
  });
});

describe('YouTube links', () => {
  const FIRST = 'https://youtu.be/dQw4w9WgXcQ';
  const SECOND = 'https://youtu.be/jNQXAC9IVRw';
  const video = (id: string) => ({
    type: 'media',
    fileUri: `https://www.youtube.com/watch?v=${id}`,
  });
  const gemini: RemotePromptAgent = {
    id: 'agent_1',
    provider: Providers.GOOGLE,
    model: 'gemini-2.5-flash',
    tools: [{ urlContext: {} }],
  };
  type Turn = { role: 'user' | 'assistant'; content: string };
  const prompts = {
    chat: (primaryConfig: RemotePromptAgent, messages: Turn[], check?: () => void) =>
      prepareOpenAIRunPrompt(
        { primaryConfig, messages, handoffAgents: [] },
        { assertModelBoundContent: check },
      ),
    responses: (primaryConfig: RemotePromptAgent, messages: Turn[], check?: () => void) =>
      prepareResponseRunPrompt(
        {
          primaryConfig,
          handoffAgents: [],
          modelBoundAgents: [primaryConfig],
          previousMessages: messages.slice(0, -1),
          submitted: messages.slice(-1),
          inputMessages: messages.slice(-1),
        },
        { assertModelBoundContent: check },
      ),
  };
  const turns: Turn[] = [
    { role: 'user', content: `What is ${FIRST}` },
    { role: 'assistant', content: 'A song.' },
    { role: 'user', content: `And ${SECOND}` },
  ];

  describe.each(['chat', 'responses'] as const)('%s', (api) => {
    it('gives Gemini the video of the newest message only', () => {
      const { formattedMessages, hasVideo } = prompts[api](gemini, turns);
      const [first, , last] = formattedMessages.map(({ content }) => content);
      expect(JSON.stringify(first)).toContain(FIRST);
      expect(JSON.stringify(first)).not.toContain('media');
      expect(last).toEqual([
        { type: 'text', text: 'And' },
        expect.objectContaining(video('jNQXAC9IVRw')),
      ]);
      expect(hasVideo).toBe(true);
    });

    it.each([
      ['an agent without url_context', { tools: [{ googleSearch: {} }] }],
      ['another provider', { provider: Providers.OPENAI, model: 'gpt-4o' }],
    ])('leaves the link as text for %s', (_case, change) => {
      const { formattedMessages, hasVideo } = prompts[api]({ ...gemini, ...change }, turns);
      expect(JSON.stringify(formattedMessages[2].content)).toContain(SECOND);
      expect(JSON.stringify(formattedMessages)).not.toContain('media');
      expect(hasVideo).toBe(false);
    });

    it('lets the content policy see the video', () => {
      const check = jest.fn();
      prompts[api](gemini, turns, check);
      expect(check.mock.calls[0][0].submittedMessages).toEqual([
        {
          role: 'user',
          content: expect.arrayContaining([expect.objectContaining(video('jNQXAC9IVRw'))]),
        },
      ]);
    });
  });

  it('keeps the video when a tool of the caller has answered since', () => {
    const call = {
      id: 'call_1',
      type: 'function' as const,
      function: { name: 'look', arguments: '{}' },
    };
    const { formattedMessages } = prepareOpenAIRunPrompt({
      primaryConfig: gemini,
      handoffAgents: [],
      messages: [
        turns[2],
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: 'call_1', content: 'Seen.' },
      ],
    });
    expect(formattedMessages[0].content).toEqual(
      expect.arrayContaining([expect.objectContaining(video('jNQXAC9IVRw'))]),
    );
  });

  it('does not take a link from the text of a file', async () => {
    const file = { type: 'file' as const, file: { filename: 'links.txt', file_data: 'x' } };
    const { hasVideo } = prepareOpenAIRunPrompt(
      {
        primaryConfig: gemini,
        handoffAgents: [],
        messages: [{ role: 'user', content: [file] }],
      },
      { convertMessages: () => [{ role: 'user', content: [{ type: 'text', text: SECOND }] }] },
    );
    expect(hasVideo).toBe(false);
  });
});
