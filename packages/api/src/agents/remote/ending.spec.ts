import { GraphRecursionError } from '@langchain/langgraph';
import type { ModelOutput } from './ending';
import { createRunEnding } from './ending';

const read = (output: ModelOutput) => {
  const ending = createRunEnding();
  ending.record(output, { langgraph_node: 'agent=one' });
  return ending.read();
};
const answer = (response_metadata: ModelOutput['response_metadata'], rest: ModelOutput = {}) =>
  read({ content: 'Half an', ...rest, response_metadata });

describe('how a model call ended', () => {
  it.each([
    ['OpenAI', { finish_reason: 'length' }],
    ['OpenAI Responses', { incomplete_details: { reason: 'max_output_tokens' } }],
    ['Anthropic', { stop_reason: 'max_tokens' }],
    ['a full context window', { stop_reason: 'model_context_window_exceeded' }],
    ['Bedrock', { messageStop: { stopReason: 'max_tokens' } }],
    ['Google', { finishReason: 'MAX_TOKENS' }],
  ])('reads an answer that ran out of room: %s', (_, meta) => {
    expect(answer(meta)).toBe('length');
  });

  it.each([
    ['OpenAI', { finish_reason: 'content_filter' }],
    ['Anthropic', { stop_reason: 'refusal' }],
    ['Bedrock', { messageStop: { stopReason: 'content_filtered' } }],
    ['Google', { finishReason: 'SAFETY' }],
  ])('reads an answer the provider withheld: %s', (_, meta) => {
    expect(answer(meta)).toBe('content_filter');
  });

  it.each([{ finish_reason: 'stop' }, { stop_reason: 'end_turn' }, { finishReason: 'STOP' }, {}])(
    'reads a whole answer (%j)',
    (meta) => expect(answer(meta)).toBeUndefined(),
  );

  it('does not take a call for a tool for an answer', () => {
    expect(answer({ finish_reason: 'length' }, { tool_calls: [{ name: 'search' }] })).toBe(
      undefined,
    );
  });
});

describe('a run without an answer', () => {
  const silent: ModelOutput = {
    content: '',
    response_metadata: { finishReason: 'MALFORMED_FUNCTION_CALL' },
  };
  const whole: ModelOutput = { content: 'Whole', response_metadata: { finishReason: 'STOP' } };
  const end = (...calls: [node: string, output: ModelOutput][]) => {
    const ending = createRunEnding();
    for (const [node, output] of calls) ending.record(output, { langgraph_node: `agent=${node}` });
    return ending;
  };

  it.each([
    ['MALFORMED_FUNCTION_CALL', 'model_tool_call_failed'],
    ['OTHER', 'model_no_answer'],
  ])('fails when the model stopped with %s', (finishReason, code) => {
    const ending = end(['one', { content: '', response_metadata: { finishReason } }]);
    expect(ending.failure()).toMatchObject({ code, status: 502 });
    expect(ending.read()).toBeUndefined();
  });

  it('fails when only a hand-over came before', () => {
    const handover: ModelOutput = { content: 'Over to two', tool_calls: [{ name: 'transfer' }] };
    expect(end(['one', handover], ['two', silent]).failure()).toBeDefined();
  });

  it('does not fail when the agent went on, or another one answered', () => {
    expect(end(['one', silent], ['one', whole]).failure()).toBeUndefined();
    expect(end(['one', whole], ['two', silent]).failure()).toBeUndefined();
  });

  it('does not fail when the model wrote text before it stopped', () => {
    expect(end(['one', { ...silent, content: 'Half' }]).failure()).toBeUndefined();
  });

  it('leaves a run that reached its step limit as it is', () => {
    const ending = end(['one', silent]);
    ending.accept(new GraphRecursionError('Recursion limit of 5'));
    expect(ending.failure()).toBeUndefined();
    expect(ending.read()).toBe('step_limit');
  });
});

describe('how a run ended', () => {
  const cut: ModelOutput = { content: 'Half', response_metadata: { finish_reason: 'length' } };
  const whole: ModelOutput = { content: 'Whole', response_metadata: { finish_reason: 'stop' } };

  it('goes by the latest call of each agent', () => {
    const ending = createRunEnding();
    ending.record(cut, { langgraph_node: 'agent=one' });
    ending.record(whole, { langgraph_node: 'agent=one' });
    expect(ending.read()).toBeUndefined();
    ending.record(cut, { langgraph_node: 'agent=two' });
    ending.record(whole, { langgraph_node: 'agent=one' });
    expect(ending.read()).toBe('length');
  });

  it('leaves out the summary of a long history', () => {
    const ending = createRunEnding();
    ending.record(cut, { langgraph_node: 'summarize=one' });
    expect(ending.read()).toBeUndefined();
  });

  it('accepts a reached limit, and no other error', () => {
    const steps = createRunEnding();
    expect(steps.accept(new GraphRecursionError('Recursion limit of 5'))).toBe(true);
    expect(steps.read()).toBe('step_limit');
    const room = createRunEnding();
    expect(room.accept(Object.assign(new Error('cut'), { name: 'OutputTruncationError' }))).toBe(
      true,
    );
    expect(room.read()).toBe('length');
    const failed = createRunEnding();
    expect(failed.accept(new Error('boom'))).toBe(false);
    expect(failed.read()).toBeUndefined();
  });
});
