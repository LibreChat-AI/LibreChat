import { Providers, Run } from '@librechat/agents';
import { ChatOpenAI } from '@librechat/agents/llm/openai';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { AIMessage, HumanMessage, AIMessageChunk } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { SubagentConfig } from '@librechat/agents';
import { createHistoryContextNote } from '../contextUpdates';
import { createRun } from '../run';

const anchor = '2026-03-09T20:00:00.000Z';
const clock = {
  conversationCreatedAt: anchor,
  turnStartedAt: Date.parse('2026-03-10T12:00:00.000Z'),
  body: { timezone: 'UTC' },
};
const agent = {
  id: 'agent_calendar',
  name: 'Calendar',
  description: '',
  created_at: 0,
  avatar: null,
  provider: Providers.OPENAI,
  model: 'gpt-4o',
  model_parameters: {
    model: 'gpt-4o',
    apiKey: 'test',
    temperature: null,
    maxContextTokens: null,
    max_context_tokens: null,
    max_output_tokens: null,
    top_p: null,
    frequency_penalty: null,
    presence_penalty: null,
  },
  maxContextTokens: 1000,
  tools: [],
  dynamicToolContextMap: { web_search: 'Conversation Date & Time: 2026-03-09' },
};

it('keeps the current date when the provider window drops the historical date note', async () => {
  const rows = [
    { isCreatedByUser: true, createdAt: '2026-03-10T08:00:00.000Z' },
    { isCreatedByUser: false },
    { isCreatedByUser: true },
  ];
  const note = createHistoryContextNote({
    req: clock,
    messages: rows,
    agents: [agent],
  });
  const correction = note?.(rows[0], 0);
  expect(correction).toContain('Current date changed to: 2026-03-10');
  expect(note?.(rows[2], 2)).toBeUndefined();

  const messages = [
    new HumanMessage(`${correction}\n\nFirst question`),
    new AIMessage('Long response '.repeat(900)),
    new HumanMessage('What date should I search for?'),
  ];
  const run = await createRun({
    agents: [agent],
    signal: new AbortController().signal,
    messages,
    promptClock: clock,
    summarizationConfig: { enabled: false },
    tokenCounter: (message: BaseMessage) => Math.ceil(String(message.content).length / 4) + 3,
    streaming: true,
    streamUsage: true,
  });
  const requests: BaseMessage[][] = [];
  const provider = jest
    .spyOn(ChatOpenAI.prototype, '_streamResponseChunks')
    .mockImplementation(async function* (input): AsyncGenerator<ChatGenerationChunk> {
      requests.push(input);
      yield new ChatGenerationChunk({
        text: 'Answer.',
        message: new AIMessageChunk('Answer.'),
      });
    });
  try {
    await run.processStream({ messages }, { version: 'v2' });
  } finally {
    provider.mockRestore();
  }

  expect(requests).toHaveLength(1);
  const text = JSON.stringify(requests[0].map((message) => message.content));
  expect(text).toContain('Conversation Date & Time: 2026-03-09');
  expect(text).not.toContain('First question');
  expect(text).not.toContain('Current date changed to:');
  expect(text).toContain('What date should I search for?');
  expect(text).toContain('Current date for this run: 2026-03-10 (Tuesday)');
});

it('gives a subagent and a copy of the agent the time of the run, as they see no message times', async () => {
  const statesTime = {
    dynamicToolContextMap: { agent_temporal_instructions: 'It is 2026-03-09 20:00.' },
    statesTime: true,
  };
  const create = jest.spyOn(Run, 'create');
  await createRun({
    agents: [
      {
        ...agent,
        ...statesTime,
        subagents: { enabled: true },
        subagentAgentConfigs: [{ ...agent, ...statesTime, id: 'agent_child' }],
      },
    ],
    signal: new AbortController().signal,
    messages: [new HumanMessage('Plan my day')],
    promptClock: clock,
  });
  const { graphConfig } = create.mock.calls[0][0];
  create.mockRestore();
  const [root] = 'agents' in graphConfig ? graphConfig.agents : [];
  const time = 'Current date and time for this run: 2026-03-10 12:00:00 +00:00 (Tuesday)';
  const told = (root.subagentConfigs ?? []).map(
    ({ agentInputs }: SubagentConfig) => agentInputs?.additional_instructions,
  );
  expect(told).toEqual([expect.stringContaining(time), expect.stringContaining(time)]);
  /** The agent the person talks to reads it with each message. */
  expect(root.additional_instructions).not.toContain(time);
});

it('formats no time for a run whose agents state none', async () => {
  const format = jest.spyOn(Intl, 'DateTimeFormat');
  try {
    await createRun({
      agents: [
        {
          ...agent,
          dynamicToolContextMap: undefined,
          subagents: { enabled: true },
          subagentAgentConfigs: [{ ...agent, dynamicToolContextMap: undefined, id: 'agent_child' }],
        },
      ],
      signal: new AbortController().signal,
      messages: [new HumanMessage('Plan my day')],
      promptClock: clock,
    });
    expect(format).not.toHaveBeenCalled();
  } finally {
    format.mockRestore();
  }
});
