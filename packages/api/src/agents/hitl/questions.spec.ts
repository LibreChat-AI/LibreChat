import { Run } from '@librechat/agents';
import { ChatGenerationChunk } from '@langchain/core/outputs';
import { MemorySaver } from '@langchain/langgraph-checkpoint';
import { FakeListChatModel } from '@langchain/core/utils/testing';
import { AIMessageChunk, HumanMessage } from '@librechat/agents/langchain/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { AppConfig } from '@librechat/data-schemas';
import { captureRunPendingAction } from './capture';
import { toClientPendingAction } from './policy';
import { createRun } from '../run';

const mockSaver = new MemorySaver();
jest.mock('../checkpointer', () => ({
  ...jest.requireActual('../checkpointer'),
  getAgentCheckpointer: async () => mockSaver,
}));

const ask = 'ask_user_question';
const create = Run.create.bind(Run);
type Input = Parameters<typeof createRun>[0];

class Model extends FakeListChatModel {
  constructor(private readonly reply: (messages: BaseMessage[]) => AIMessageChunk) {
    super({ responses: [''] });
  }

  override bindTools(): this {
    return this;
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
  ): AsyncGenerator<ChatGenerationChunk> {
    const message = this.reply(messages);
    yield new ChatGenerationChunk({ text: message.text, message });
  }
}

afterEach(() => jest.restoreAllMocks());

it.each([
  { mode: 'single', ids: ['one'], hideAt: 0 },
  { mode: 'batch', ids: ['one'], hideAt: 0 },
  { mode: 'legacy handoff', ids: ['two'], hideAt: 0 },
  { mode: 'parallel', ids: ['one', 'two'], hideAt: 0 },
  { mode: 'second Responses pause', ids: ['one', 'two'], hideAt: 1 },
])('answers only questions already pending at reload ($mode)', async ({ mode, ids, hideAt }) => {
  const results = new Map<string, string[]>();
  const legacy = mode === 'legacy handoff';
  const agents = (legacy ? ['one', ...ids] : ids).map((id) => ({
    ...(legacy && id === 'one' && { edges: [{ from: 'one', to: 'two', edgeType: 'handoff' }] }),
    id,
    name: id,
    description: '',
    created_at: 1,
    avatar: null,
    provider: 'openAI',
    model: 'gpt-4o',
    model_parameters: { model: 'gpt-4o' } as Input['agents'][number]['model_parameters'],
    maxContextTokens: 100000,
    tools: [],
    toolDefinitions: [{ name: ask, description: 'Ask', parameters: { type: 'object' } }],
  })) as Input['agents'];
  const count = mode === 'batch' ? 3 : 1;
  jest.spyOn(Run, 'create').mockImplementation(async (config) => {
    const graph = config.graphConfig;
    if ('agents' in graph && Array.isArray(graph.agents)) {
      for (const agent of graph.agents) {
        const id = agent.agentId;
        agent.createModel = () =>
          new Model((messages) => {
            if (legacy && id === 'one') {
              return new AIMessageChunk({
                content: '',
                tool_call_chunks: [
                  { name: 'lc_transfer_to_two', id: 'transfer', index: 0, args: '{}' },
                ],
              });
            }
            const answers = messages
              .filter((m) => m.getType() === 'tool' && m.name !== 'lc_transfer_to_two')
              .map((m) => m.text);
            results.set(id, answers);
            if (
              (answers.length >= count && (mode !== 'single' || answers.length > 1)) ||
              messages.some((m) => m.text.startsWith('[Previous tool interaction]'))
            ) {
              return new AIMessageChunk({ content: 'Done' });
            }
            return new AIMessageChunk({
              content: '',
              tool_call_chunks: Array.from({ length: count }, (_, index) => ({
                type: 'tool_call_chunk' as const,
                name: ask,
                index,
                id: `${id}_${answers.length + index}`,
                args: JSON.stringify({ question: `Colour for ${id} ${index}?` }),
              })),
            });
          });
      }
    }
    return create(config);
  });
  const config = {
    version: 'v2' as const,
    streamMode: 'values',
    configurable: { thread_id: mode, user_id: 'user' },
  };
  const build = (resumeAction?: Input['resumeAction'], hidden = false) =>
    createRun({
      runId: mode,
      agents,
      conversationId: mode,
      hitlCapable: true,
      signal: new AbortController().signal,
      streaming: true,
      streamUsage: true,
      appConfig: { endpoints: { agents: {} }, filteredTools: hidden ? [ask] : [] } as AppConfig,
      ...(resumeAction && { sessionStartSource: 'resume' as const, resumeAction }),
    });
  let run = await build();
  await run.processStream({ messages: [new HumanMessage('Start')] }, config);
  for (let i = 0; i < count * ids.length; i++) {
    const interrupt = run.getInterrupt();
    const payload = interrupt?.payload;
    if (!interrupt || payload?.type !== 'ask_user_question')
      throw new Error('Missing waiting question');
    const action = captureRunPendingAction({
      run,
      payload,
      agents,
      aliases: [],
      context: { streamId: mode },
    });
    expect(action.questionAgentId).toBe(payload.tool_call_id?.split('_')[0]);
    expect(toClientPendingAction(action)).not.toHaveProperty('pendingQuestions');
    const saved = legacy
      ? { payload, checkpointId: interrupt.checkpointId, checkpointNs: interrupt.checkpointNs }
      : action;
    run = await build(saved, i >= hideAt);
    await run.resume({ answer: `Blue ${payload.tool_call_id}` }, config);
  }
  expect(run.getInterrupt()).toBeFalsy();
  for (const id of ids) {
    for (let i = 0; i < count; i++) {
      expect(results.get(id)).toContainEqual(expect.stringContaining(`Blue ${id}_${i}`));
    }
  }
  if (mode === 'single') expect(results.get('one')?.[1]).toMatch(/not available/);
});
