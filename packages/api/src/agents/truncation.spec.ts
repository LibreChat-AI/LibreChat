import { AIMessageChunk } from '@langchain/core/messages';
import { APPROVAL_EXPIRED_ERROR, ContentTypes } from 'librechat-data-provider';
import type { OutputTruncationSink, TruncationContentPart } from './truncation';
import {
  isModelTruncated,
  getModelCallEnding,
  recordModelTruncation,
  settleOutputTruncation,
  isOutputTruncationError,
  dropUnresolvedToolCallParts,
  stripUnresolvedToolCallParts,
} from './truncation';
import { buildToolApprovalPayload } from './hitl/__fixtures__/approval';
import { stampPausedCalls } from './hitl/resume';

/** A streamed Gemini turn as the SDK aggregates it: each chunk carries its candidate's fields. */
function streamed(chunks: ConstructorParameters<typeof AIMessageChunk>[0][]): AIMessageChunk {
  return chunks
    .map((fields) => new AIMessageChunk(fields))
    .reduce((left, right) => left.concat(right));
}

const code = JSON.stringify({ type: 'output_budget_exhausted' });
const think: TruncationContentPart = { type: 'think', think: 'Reasoning so far' };

it('explains an unanswered call on replay without changing a real empty result or stored history', () => {
  const call = {
    type: ContentTypes.TOOL_CALL as const,
    tool_call: { id: 'waiting', name: 'shell', args: '{}' },
  };
  const client = { contentParts: [call], finalizeSubagentContent: jest.fn() };
  stampPausedCalls(
    client,
    buildToolApprovalPayload([{ tool_call_id: 'waiting', name: 'shell', arguments: {} }]),
  );
  const done = { type: 'tool_call', tool_call: { id: 'done', name: 'shell', output: '' } };
  const notice = { type: 'error', error: APPROVAL_EXPIRED_ERROR };
  const child = {
    type: 'tool_call',
    tool_call: { id: 'parent', name: 'subagent', subagent_content: [done] },
  };
  const content = [done, call, child, notice];
  const message = { content };
  dropUnresolvedToolCallParts(message);
  expect(message.content[1]).toMatchObject({
    tool_call: { output: 'The tool did not run because nobody answered in time' },
  });
  expect(message.content[2]).toMatchObject({
    tool_call: { output: expect.stringContaining('Some steps may have run') },
  });
  expect(message.content[0]).toEqual(done);
  expect(call.tool_call).not.toHaveProperty('output');
  expect(stripUnresolvedToolCallParts([{ content }])[0].content).toEqual(message.content);

  // The same call may later ask for input after its permission was granted.
  stampPausedCalls(client, { type: 'tool_input', id: 'later', requests: [] });
  expect(stripUnresolvedToolCallParts([{ content }])[0].content[1]).toMatchObject({
    tool_call: { output: expect.stringContaining('Some steps may have run') },
  });
});

describe('isModelTruncated', () => {
  it('reads the Google AI Studio finish reason', () => {
    const output = streamed([
      { content: '', additional_kwargs: { reasoning: 'Thinking...' } },
      { content: '', response_metadata: { index: 0, finishReason: 'MAX_TOKENS' } },
    ]);
    expect(isModelTruncated(output)).toBe(true);
  });

  it('reads the Vertex AI finish reason past its stream-end stop sentinel', () => {
    const output = streamed([
      {
        content: [{ type: 'reasoning', reasoning: 'Thinking...' }],
        response_metadata: { finish_reason: 'MAX_TOKENS' },
      },
      { content: '', response_metadata: { finishReason: 'stop' } },
    ]);
    expect(isModelTruncated(output)).toBe(true);
  });

  it('treats a CONTINUATION segment as truncated', () => {
    expect(
      isModelTruncated({ content: 'Segment', response_metadata: { finishReason: 'CONTINUATION' } }),
    ).toBe(true);
  });

  it.each([
    { content: 'Done', response_metadata: { finishReason: 'STOP' } },
    { content: '', response_metadata: { finish_reason: 'STOP', finishReason: 'stop' } },
    { content: 'Done', response_metadata: {} },
    { content: 'Too long', response_metadata: { finish_reason: 'length' } },
    { content: 'Too long', response_metadata: { stop_reason: 'max_tokens' } },
  ])('leaves other endings alone: %j', (output) => {
    expect(isModelTruncated(output)).toBe(false);
  });

  it('does not count calls with tool calls as answers', () => {
    expect(
      isModelTruncated({
        content: '',
        tool_calls: [{ id: 'call_1', name: 'search', args: {} }],
        response_metadata: { finishReason: 'MAX_TOKENS' },
      }),
    ).toBe(false);
    expect(
      isModelTruncated({
        content: '',
        tool_call_chunks: [{ id: 'call_1', name: 'search', args: '{"q":' }],
        response_metadata: { finishReason: 'MAX_TOKENS' },
      }),
    ).toBe(false);
  });

  it('tolerates a missing output', () => {
    expect(isModelTruncated(undefined)).toBe(false);
    expect(isModelTruncated(null)).toBe(false);
  });
});

describe('getModelCallEnding', () => {
  it.each([
    [{ content: '', response_metadata: { finishReason: 'MAX_TOKENS' } }, 'exhausted'],
    [
      {
        content: [{ type: 'text', text: '\n\n' }],
        response_metadata: { finishReason: 'MAX_TOKENS' },
      },
      'exhausted',
    ],
    [
      {
        content: [
          { type: 'reasoning', text: 'not an answer' },
          { type: 'text', text: 'An answer' },
        ],
        response_metadata: { finish_reason: 'MAX_TOKENS' },
      },
      'partial',
    ],
    [{ content: 'Segment', response_metadata: { finishReason: 'CONTINUATION' } }, 'partial'],
    [{ content: 'Done', response_metadata: { finishReason: 'STOP' } }, 'complete'],
  ] as const)('judges %j as %s', (output, expected) => {
    expect(getModelCallEnding(output)).toBe(expected);
  });

  it.each([
    ['MALFORMED_FUNCTION_CALL', 'tool_call_failed'],
    ['UNEXPECTED_TOOL_CALL', 'tool_call_failed'],
    ['TOO_MANY_TOOL_CALLS', 'tool_call_failed'],
    ['PROHIBITED_CONTENT', 'refused'],
    ['SPII', 'refused'],
    ['MISSING_THOUGHT_SIGNATURE', 'no_answer'],
    ['A_FUTURE_REASON', 'no_answer'],
  ] as const)('judges an answerless %s stop as %s from either provider', (reason, expected) => {
    const studio = streamed([
      { content: '', additional_kwargs: { reasoning: 'Thinking...' } },
      { content: '', response_metadata: { finishReason: reason } },
    ]);
    const vertex = streamed([
      { content: '', response_metadata: { finish_reason: reason } },
      { content: '', response_metadata: { finishReason: 'stop' } },
    ]);
    expect(getModelCallEnding(studio)).toBe(expected);
    expect(getModelCallEnding(vertex)).toBe(expected);
  });

  it.each([
    [
      'OpenAI finish_reason content_filter',
      { content: 'We the People...', response_metadata: { finish_reason: 'content_filter' } },
    ],
    [
      'OpenAI Responses incomplete_details content_filter',
      {
        content: 'Partial answer',
        response_metadata: {
          status: 'incomplete',
          incomplete_details: { reason: 'content_filter' },
        },
      },
    ],
    [
      'Azure content_filter_results with a filtered category',
      {
        content: 'Partial answer',
        response_metadata: {
          finish_reason: 'stop',
          content_filter_results: {
            hate: { filtered: false, severity: 'safe' },
            protected_material_text: { filtered: true, detected: true },
          },
        },
      },
    ],
    [
      'Google partial answer stopped by SAFETY',
      { content: 'Partial answer', response_metadata: { finishReason: 'SAFETY' } },
    ],
    [
      'Google partial answer with promptFeedback blockReason',
      {
        content: 'Partial answer',
        response_metadata: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } },
      },
    ],
  ])('judges %s as filtered', (_label, output) => {
    expect(getModelCallEnding(output)).toBe('filtered');
  });

  it('ignores Azure content_filter_results when no category was filtered', () => {
    expect(
      getModelCallEnding({
        content: 'Normal answer',
        response_metadata: {
          finish_reason: 'stop',
          content_filter_results: {
            hate: { filtered: false, severity: 'safe' },
            violence: { filtered: false, severity: 'safe' },
          },
        },
      }),
    ).toBe('complete');
  });

  it('judges an answerless Google blockReason as refused', () => {
    expect(
      getModelCallEnding({
        content: '',
        response_metadata: { promptFeedback: { blockReason: 'SAFETY' } },
      }),
    ).toBe('refused');
  });

  it.each([
    ['a normal stop', { content: '', response_metadata: { finishReason: 'STOP' } }],
    [
      'an unspecified reason',
      { content: '', response_metadata: { finishReason: 'FINISH_REASON_UNSPECIFIED' } },
    ],
    ['the stream-end sentinel', { content: '', response_metadata: { finishReason: 'stop' } }],
    ['a lowercase provider reason', { content: '', response_metadata: { finish_reason: 'other' } }],
    [
      'free text instead of a reason code',
      { content: '', response_metadata: { finishReason: 'The model failed: see logs' } },
    ],
    [
      'an unusual stop that still answered',
      { content: 'Here is the answer', response_metadata: { finishReason: 'OTHER' } },
    ],
    [
      'an unusual stop that asked for a tool',
      {
        content: '',
        tool_calls: [{ id: 'call_1', name: 'search', args: {} }],
        response_metadata: { finishReason: 'MALFORMED_FUNCTION_CALL' },
      },
    ],
  ])('keeps %s complete', (_label, output) => {
    expect(getModelCallEnding(output)).toBe('complete');
  });
});

describe('recordModelTruncation', () => {
  const exhausted = { content: '', response_metadata: { finishReason: 'MAX_TOKENS' } };
  const partial = { content: 'Half', response_metadata: { finishReason: 'MAX_TOKENS' } };
  const completed = { content: 'Done', response_metadata: { finishReason: 'STOP' } };

  it('keeps each agent on its latest call', () => {
    const sink: OutputTruncationSink = {};
    recordModelTruncation(sink, exhausted, { langgraph_node: 'agent=a' });
    recordModelTruncation(sink, partial, { langgraph_node: 'agent=b' });
    expect(sink.calls).toEqual({ 'agent=a': 'exhausted', 'agent=b': 'partial' });
    recordModelTruncation(sink, completed, { langgraph_node: 'agent=a' });
    expect(sink.calls).toEqual({ 'agent=a': 'complete', 'agent=b': 'partial' });
  });

  it('ignores summarization calls', () => {
    const sink: OutputTruncationSink = {};
    recordModelTruncation(sink, exhausted, { langgraph_node: 'summarize=agent_1' });
    expect(sink).toEqual({});
  });

  it('skips non-final sequential agents whose output is hidden', () => {
    const sink: OutputTruncationSink = {};
    const hidden = { hide_sequential_outputs: true, last_agent_id: 'agent_b' };
    recordModelTruncation(sink, exhausted, { ...hidden, langgraph_node: 'agent=agent_a' });
    expect(sink).toEqual({});
    recordModelTruncation(sink, partial, { ...hidden, langgraph_node: 'agent=agent_b' });
    expect(sink.calls).toEqual({ 'agent=agent_b': 'partial' });
  });

  it('accepts a missing sink and missing metadata', () => {
    expect(() => recordModelTruncation(undefined, exhausted)).not.toThrow();
    const sink: OutputTruncationSink = {};
    recordModelTruncation(sink, exhausted);
    expect(sink.calls).toEqual({ '': 'exhausted' });
  });
});

describe('settleOutputTruncation', () => {
  const preamble: TruncationContentPart = { type: 'text', text: 'Let me search first.' };

  it('adds the code-only error part when an agent wrote no answer, whatever text came before', () => {
    const parts: TruncationContentPart[] = [preamble, think];
    expect(settleOutputTruncation({ calls: { 'agent=a': 'exhausted' } }, parts)).toBeUndefined();
    expect(parts).toEqual([preamble, think, { type: 'error', error: code }]);
  });

  it('says what went into thinking when one agent alone ran out', () => {
    /** Vertex leaves thinking out of `output_tokens`; the total has it. */
    const usage_metadata = {
      input_tokens: 10,
      output_tokens: 0,
      total_tokens: 8202,
      output_token_details: { reasoning: 8192 },
    };
    const output = {
      content: '',
      response_metadata: { finishReason: 'MAX_TOKENS' },
      usage_metadata,
    };
    const settle = (...nodes: string[]) => {
      const sink: OutputTruncationSink = {};
      for (const node of nodes) recordModelTruncation(sink, output, { langgraph_node: node });
      const parts: TruncationContentPart[] = [];
      settleOutputTruncation(sink, parts);
      return parts.map(({ error }) => JSON.parse(String(error)));
    };
    const type = 'output_budget_exhausted';
    expect(settle('agent=a')).toEqual([{ type, reasoningTokens: 8192, outputTokens: 8192 }]);
    expect(settle('agent=a', 'agent=b')).toEqual([{ type }]);
  });

  it('forgets the numbers of an earlier call of the same agent', () => {
    const langgraph_node = 'agent=a';
    const sink: OutputTruncationSink = {
      thinking: { [langgraph_node]: { reasoningTokens: 5, outputTokens: 5 } },
    };
    const output = { content: '', response_metadata: { finishReason: 'MAX_TOKENS' } };
    recordModelTruncation(sink, output, { langgraph_node });
    const parts: TruncationContentPart[] = [];
    settleOutputTruncation(sink, parts);
    expect(parts).toEqual([{ type: 'error', error: code }]);
  });

  it('prefers the notice over Continue when parallel agents end both ways', () => {
    const parts: TruncationContentPart[] = [think];
    expect(
      settleOutputTruncation({ calls: { 'agent=a': 'exhausted', 'agent=b': 'partial' } }, parts),
    ).toBeUndefined();
    expect(parts[parts.length - 1]).toEqual({ type: 'error', error: code });
  });

  it('explains an answerless Gemini stop with its code after the reasoning', () => {
    const parts: TruncationContentPart[] = [think];
    expect(settleOutputTruncation({ calls: { 'agent=a': 'tool_call_failed' } }, parts)).toBe(
      undefined,
    );
    expect(parts).toEqual([
      think,
      { type: 'error', error: JSON.stringify({ type: 'model_tool_call_failed' }) },
    ]);
  });

  it('writes one part per distinct cause across parallel agents, ahead of Continue', () => {
    const parts: TruncationContentPart[] = [];
    expect(
      settleOutputTruncation(
        {
          calls: {
            'agent=a': 'no_answer',
            'agent=b': 'refused',
            'agent=c': 'no_answer',
            'agent=d': 'partial',
          },
        },
        parts,
      ),
    ).toBeUndefined();
    expect(parts).toEqual([
      { type: 'error', error: JSON.stringify({ type: 'model_no_answer' }) },
      { type: 'error', error: JSON.stringify({ type: 'refusal' }) },
    ]);
  });

  it('finishes a partial answer as length without touching the content', () => {
    const parts: TruncationContentPart[] = [think, { type: 'text', text: 'The first half' }];
    expect(settleOutputTruncation({ calls: { 'agent=a': 'partial' } }, parts)).toEqual({
      finish_reason: 'length',
    });
    expect(parts).toHaveLength(2);
  });

  it('finishes a content-filtered reply as content_filter without touching the content', () => {
    const parts: TruncationContentPart[] = [{ type: 'text', text: 'We the People...' }];
    expect(settleOutputTruncation({ calls: { 'agent=a': 'filtered' } }, parts)).toEqual({
      finish_reason: 'content_filter',
    });
    expect(parts).toHaveLength(1);
  });

  it('leaves a run that was not truncated unstamped', () => {
    const parts: TruncationContentPart[] = [think];
    expect(settleOutputTruncation({ calls: { 'agent=a': 'complete' } }, parts)).toBeUndefined();
    expect(settleOutputTruncation({}, parts)).toBeUndefined();
    expect(settleOutputTruncation(undefined, parts)).toBeUndefined();
    expect(parts).toEqual([think]);
  });

  it('replaces a provisional batch finish reason without overriding length', () => {
    const run = {
      Graph: {
        providerTextProtection: {
          batching: { version: 1, batchBytes: 128, flushMs: 25, maxMatchChars: 8 },
        },
      },
    } as NonNullable<Parameters<typeof settleOutputTruncation>[2]>['run'];
    expect(settleOutputTruncation(undefined, [], { run })).toEqual({ finish_reason: 'stop' });
    expect(settleOutputTruncation({ calls: { 'agent=a': 'partial' } }, [], { run })).toEqual({
      finish_reason: 'length',
    });
  });

  it('finishes a completed continuation as stop so a stored length does not survive', () => {
    expect(
      settleOutputTruncation({ calls: { 'agent=a': 'complete' } }, [], { continued: true }),
    ).toEqual({ finish_reason: 'stop' });
  });

  it('finishes an exhausted continuation as stop beside its notice', () => {
    const parts: TruncationContentPart[] = [think];
    expect(
      settleOutputTruncation({ calls: { 'agent=a': 'exhausted' } }, parts, { continued: true }),
    ).toEqual({ finish_reason: 'stop' });
    expect(parts[parts.length - 1]).toEqual({ type: 'error', error: code });
  });
});

describe('truncated tool call cleanup', () => {
  const makeTruncationError = () =>
    Object.assign(
      new Error(
        'The model response was truncated at the maximum output token limit before the tool call arguments were complete (tool call: bash_tool).',
      ),
      { name: 'OutputTruncationError', stopReason: 'length', toolCallNames: ['bash_tool'] },
    );

  it('detects OutputTruncationError directly and through a cause chain', () => {
    const direct = makeTruncationError();
    expect(isOutputTruncationError(direct)).toBe(true);
    expect(isOutputTruncationError(new Error('outer', { cause: direct }))).toBe(true);
    expect(isOutputTruncationError(new Error('other'))).toBe(false);
    expect(isOutputTruncationError(null)).toBe(false);
  });

  it('keeps the steps of a remote agent from our models, and stored', () => {
    const step = {
      type: 'tool_call',
      tool_call: { id: 'a1', name: 'a2a_step', args: '{}', output: 'REMOTE' },
    };
    const answer = { type: 'text', text: 'Done.' };
    const message = { role: 'assistant', content: [step, answer] };

    expect(stripUnresolvedToolCallParts([message])).toEqual([
      { role: 'assistant', content: [answer] },
    ]);
    expect(message.content).toEqual([step, answer]);
    const copy = { ...message };
    expect(dropUnresolvedToolCallParts(copy)).toBe(true);
    expect(copy.content).toEqual([answer]);
    expect(message.content).toEqual([step, answer]);
  });

  it('strips unresolved failed/cancelled tool calls before history replay without mutating inputs', () => {
    const completed = {
      type: 'tool_call',
      tool_call: {
        id: 'c1',
        name: 'search',
        args: '{"q":"a"}',
        output: 'ok',
        runStepStatus: 'completed',
      },
    };
    const failedWithOutput = {
      type: 'tool_call',
      tool_call: {
        id: 'c2',
        name: 'search',
        args: '{"q":"b"}',
        output: 'Error: failed',
        runStepStatus: 'failed',
      },
    };
    const truncated = {
      type: 'tool_call',
      tool_call: { id: 'c3', name: 'bash_tool', args: '', runStepStatus: 'failed' },
    };
    const cancelled = {
      type: 'tool_call',
      tool_call: {
        id: 'c4',
        name: 'bash_tool',
        args: '{"cmd":"sleep 60"}',
        runStepStatus: 'cancelled',
      },
    };
    const legacy = {
      type: 'tool_call',
      tool_call: { id: 'c5', name: 'legacy_tool', args: '{}' },
    };
    const clientDelegated = {
      type: 'tool_call',
      tool_call: {
        id: 'c6',
        name: 'client_tool',
        args: '{}',
        clientToolCall: true,
        runStepStatus: 'failed',
      },
    };
    const preamble = { type: 'text', text: 'Working on it.', tool_call_ids: ['c3'] };
    const content = [
      completed,
      failedWithOutput,
      preamble,
      truncated,
      cancelled,
      legacy,
      clientDelegated,
    ];
    const message = { role: 'assistant', content };

    expect(dropUnresolvedToolCallParts(message)).toBe(true);
    expect(content).toHaveLength(7);
    expect(preamble.tool_call_ids).toEqual(['c3']);
    expect(message.content).toEqual([
      completed,
      failedWithOutput,
      { type: 'text', text: 'Working on it.' },
      legacy,
      clientDelegated,
    ]);

    const clean = [{ role: 'assistant', content: [completed] }];
    expect(stripUnresolvedToolCallParts(clean)).toBe(clean);
  });
});
