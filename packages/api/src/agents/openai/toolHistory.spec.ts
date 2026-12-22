import type { ChatMessage } from './types';
import { prepareOpenAIRunPrompt } from '../remote/prompt';
import { validateRequest } from './service';

const call = (id: string, name = 'lookup') => ({
  id,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify({ id }) },
});
const assistant: ChatMessage = {
  role: 'assistant',
  content: 'Checking',
  tool_calls: [call('a'), call('b')],
};
const first: ChatMessage = { role: 'tool', tool_call_id: 'a', content: 'first result' };
const second: ChatMessage = {
  role: 'tool',
  tool_call_id: 'b',
  content: [{ type: 'text', text: 'second result' }],
};

describe('Chat Completions tool history', () => {
  it('presents tool outputs to the model in tool role across parallel and sequential calls', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: 'Be brief.' },
      { role: 'user', content: 'Question' },
      assistant,
      second,
      first,
      { role: 'assistant', content: null, tool_calls: [call('a')] },
      { ...first, content: '' },
      { role: 'user', content: 'Continue' },
    ];
    expect(validateRequest({ model: 'agent-test', messages }).valid).toBe(true);
    const primaryConfig = { id: 'agent-test', endpoint: 'openAI', historicalToolNames: ['lookup'] };
    const prompt = prepareOpenAIRunPrompt({
      messages,
      primaryConfig,
      handoffAgents: [],
    });
    expect(prompt.formattedMessages.map((message) => message.getType())).toEqual([
      'human',
      'ai',
      'tool',
      'tool',
      'ai',
      'tool',
      'human',
    ]);
    expect(prompt.formattedMessages[1]).toMatchObject({
      tool_calls: [
        { name: 'lookup', id: 'a', args: { id: 'a' } },
        { name: 'lookup', id: 'b', args: { id: 'b' } },
      ],
    });
    expect(prompt.formattedMessages[2]).toMatchObject({
      tool_call_id: 'a',
      content: 'first result',
    });
    expect(prompt.formattedMessages[3]).toMatchObject({
      tool_call_id: 'b',
      content: [{ type: 'text', text: 'second result' }],
    });
    expect(prompt.formattedMessages[5]).toMatchObject({ tool_call_id: 'a', content: '' });
    expect(assistant.content).toBe('Checking');
  });

  it('preserves ordinary typed messages and assistant text alongside a tool call', () => {
    const primaryConfig = { id: 'agent-test', endpoint: 'openAI', historicalToolNames: ['lookup'] };
    const typed: ChatMessage = { role: 'assistant', content: [{ type: 'text', text: 'Thinking' }] };
    const messages: ChatMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Question' }] },
      typed,
      { role: 'user', content: 'Look it up' },
      { ...typed, tool_calls: [call('a')] },
      first,
    ];
    const prompt = prepareOpenAIRunPrompt({ messages, primaryConfig, handoffAgents: [] });
    expect(prompt.formattedMessages.map((message) => message.getType())).toEqual([
      'human',
      'ai',
      'human',
      'ai',
      'tool',
    ]);
    expect(JSON.stringify(prompt.formattedMessages[0].content)).toContain('Question');
    expect(JSON.stringify(prompt.formattedMessages[1].content)).toContain('Thinking');
    expect(JSON.stringify(prompt.formattedMessages[3].content)).toContain('Thinking');
    expect(prompt.formattedMessages[4]).toMatchObject({
      tool_call_id: 'a',
      content: 'first result',
    });
  });

  it('keeps replayed calls subject to the agent history tool allowlist', () => {
    const prompt = prepareOpenAIRunPrompt({
      messages: [assistant, first, second],
      primaryConfig: { id: 'agent-test', endpoint: 'openAI' },
      handoffAgents: [],
    });
    expect(prompt.formattedMessages.map((message) => message.getType())).toEqual(['ai']);
    expect(prompt.formattedMessages[0]).toMatchObject({ tool_calls: [] });
    expect(JSON.stringify(prompt.formattedMessages)).not.toContain('first result');
  });

  it.each([
    ['orphan', [first]],
    ['missing entire result batch', [assistant, { role: 'user', content: 'continue' }]],
    [
      'earlier unanswered call followed by a valid batch',
      [
        { ...assistant, tool_calls: [call('earlier')] },
        { role: 'user', content: 'continue' },
        assistant,
        second,
        first,
      ],
    ],
    ['interrupted', [assistant, { role: 'user', content: 'stop' }, first]],
    ['partial', [assistant, first]],
    ['duplicate result', [assistant, first, first]],
    ['mismatched ID', [assistant, { ...first, tool_call_id: 'unexpected' }]],
    ['duplicate declaration', [{ ...assistant, tool_calls: [call('a'), call('a')] }, first]],
    ['malformed part', [assistant, { ...first, content: [null] }, second]],
    ['missing message', [null, first]],
  ])('rejects %s tool history at ingress', (_, messages) => {
    expect(validateRequest({ model: 'agent-test', messages })).toMatchObject({ valid: false });
  });
});
