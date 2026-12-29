import { ContentTypes } from '@librechat/agents';
import { ContentTypes as PartTypes } from 'librechat-data-provider';
import type {
  ToolCause,
  ToolRating,
  SubagentIdentity,
  TMessageContentParts,
} from 'librechat-data-provider';
import type { GoogleThoughtSignatures } from '~/endpoints/google/signatures';
import type { Response, OutputItem, RunSummary, Usage } from './types';
import type { UsageRecord } from '../meter';
import {
  responseCauses,
  responseRatings,
  responseSummary,
  responseSubagents,
  responseSignatures,
  responseCacheReset,
  responseContextMeta,
  responseToolRound,
  responseUsageRecord,
  responsePrivateReasoning,
} from './types';
import {
  pausedOutput,
  stoppedOutput,
  withoutOpenCalls,
  seedResponseAggregator,
  combineResponseSegments,
} from './segments';
import {
  buildAggregatedResponse,
  createResponseAggregator,
  createAggregatorEventHandlers,
} from './service';
import { captureResponseProjectionState, readResponseProjectionState } from './projectionState';
import { createResponseAccountingCollector, combineResponseAccounting } from './accounting';
import { projectStoredResponseMessage } from './foreground';
import { projectResponseMessage } from './persistence';

const usage = (count: number): Usage => ({
  input_tokens: count,
  output_tokens: count,
  total_tokens: count * 2,
  input_tokens_details: { cached_tokens: count },
  output_tokens_details: { reasoning_tokens: count },
  primary: { input_tokens: count, output_tokens: count, total_tokens: count * 2 },
  subagent: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
});

function response(output: OutputItem[], count: number, amount: string): Response {
  const accounting = createResponseAccountingCollector({
    quote: () => ({ amount, basis: 'application_billing' }),
  });
  accounting.record({
    input_tokens: count,
    output_tokens: count,
    total_tokens: count * 2,
    model: 'actual-model',
    provider: 'openAI',
  });
  return {
    ...buildAggregatedResponse(
      { responseId: 'response', model: 'agent', createdAt: 1 },
      createResponseAggregator(),
      usage(count),
      accounting.snapshot(),
    ),
    output,
    background: true,
    store: true,
  };
}

const message = (id: string, text: string): OutputItem => ({
  type: 'message',
  id,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [], logprobs: [] }],
});
const call = (id: string, callId: string): OutputItem => ({
  type: 'function_call',
  id,
  call_id: callId,
  name: 'lookup',
  arguments: '{"key":"original"}',
  status: 'completed',
});
const result = (id: string, callId: string, output: string): OutputItem => ({
  type: 'function_call_output',
  id,
  call_id: callId,
  output,
  status: 'completed',
});

it('preserves the saved prefix and completes a paused tool exactly once without seeding billed usage', () => {
  const previous = response(
    [
      message('before', 'Before. '),
      call('done-call', 'done'),
      result('done-result', 'done', 'old result'),
      call('waiting-call', 'waiting'),
    ],
    3,
    '0.1',
  );
  const original = JSON.stringify(previous);
  const aggregator = createResponseAggregator();
  seedResponseAggregator(aggregator, previous);
  expect(aggregator.usage).toEqual({
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
  });
  expect(aggregator.getText()).toBe('');
  const handlers = createAggregatorEventHandlers(aggregator);
  handlers.on_run_step_completed.handle('on_run_step_completed', {
    result: {
      id: 'step',
      index: 0,
      type: 'tool_call',
      tool_call: {
        id: 'waiting',
        name: 'lookup',
        args: '{"key":"original"}',
        output: 'new result',
        progress: 1,
      },
    },
  });
  aggregator.addText('After.');
  const current = {
    ...response([], 5, '0.2'),
    output: buildAggregatedResponse(
      { responseId: 'response', model: 'agent', createdAt: 2 },
      aggregator,
    ).output,
  };
  const combined = combineResponseSegments(previous, current, 'segment-two');
  expect(combined.created_at).toBe(1);
  expect(combined.usage).toEqual(usage(8));
  expect(combined.accounting).toMatchObject({
    status: 'available',
    amount: '0.3',
    coverage: 'complete',
  });
  expect(combined.output.filter((item) => item.type === 'function_call')).toHaveLength(2);
  expect(combined.output.filter((item) => item.type === 'function_call_output')).toEqual([
    result('done-result', 'done', 'old result'),
    expect.objectContaining({ call_id: 'waiting', output: 'new result' }),
  ]);
  expect(combined.output[0]).toEqual(previous.output[0]);
  expect(projectResponseMessage(combined).text).toBe('Before. After.');
  expect(JSON.stringify(previous)).toBe(original);
});

it('uses the cumulative snapshot for the next pause without duplicating earlier text, calls or usage', () => {
  const first = response([message('first', 'First. ')], 1, '0.1');
  const second = combineResponseSegments(
    first,
    response([message('second', 'Second. ')], 2, '0.2'),
    'two',
  );
  const third = combineResponseSegments(
    second,
    response([message('third', 'Third.')], 3, '0.3'),
    'three',
  );
  expect(projectResponseMessage(third).text).toBe('First. Second. Third.');
  expect(third.usage).toEqual(usage(6));
  expect(third.accounting).toMatchObject({ amount: '0.6' });
  expect(third.accounting?.calls).toHaveLength(3);
  expect(third.output.map((item) => item.id)).toEqual(['first', 'second', 'third']);
});

it('adds what a resumed run wrote before its Stop to what it had saved at the pause', () => {
  const previous = response([message('before', 'Before.'), call('fc', 'reviewed')], 1, '0.1');
  const stopped = stoppedOutput([
    call('fc_now', 'reviewed'),
    {
      type: 'function_call_output',
      id: 'fco',
      call_id: 'reviewed',
      output: 'ok',
      status: 'completed',
    },
    message('after', ' After'),
  ]);
  const { output } = combineResponseSegments(previous, { ...previous, output: stopped }, 'intent');
  expect(output).toMatchObject([
    { id: 'before', status: 'completed' },
    { type: 'function_call', call_id: 'reviewed' },
    { type: 'function_call_output', output: 'ok' },
    { id: 'after', status: 'incomplete' },
  ]);
});

it('leaves out the call a run had paused for when it is stopped before that call has a result', () => {
  const paused = call('fc', 'reviewed');
  const join = (saved: OutputItem[], now: OutputItem[]) => {
    const previous = response(saved, 1, '0.1');
    const current = { ...previous, output: stoppedOutput(now, new Set()) };
    return withoutOpenCalls(combineResponseSegments(previous, current, 'intent').output);
  };
  const interrupted: OutputItem[] = [
    call('fc_now', 'reviewed'),
    {
      type: 'function_call_output',
      id: 'fco',
      call_id: 'reviewed',
      output: 'Error: aborted',
      status: 'completed',
    },
  ];

  expect(join([message('before', 'Before.'), paused], interrupted)).toEqual([
    message('before', 'Before.'),
  ]);
  expect(join([paused], interrupted)).toEqual([]);
});

it('marks only the item a run was stopped in as incomplete', () => {
  expect(stoppedOutput([message('first', 'One'), call('fc', 'open')])).toEqual([
    message('first', 'One'),
  ]);
  expect(
    stoppedOutput([
      { type: 'message', id: 'empty', role: 'assistant', status: 'completed', content: [] },
    ]),
  ).toEqual([]);
});

it.each([undefined, '', '{}', 'null', '{"output":1}', 'not json'])(
  'finds no output in a pause saved as %p',
  (saved) => {
    expect(pausedOutput(saved)).toEqual([]);
  },
);

it('keeps what the part before a pause went without', () => {
  const skipped = [{ server: 'files', status: 'mcp_reauth_required' as const }];
  const before = { ...response([], 1, '1'), mcp: skipped };
  expect(combineResponseSegments(before, response([], 1, '1'), 'intent').mcp).toEqual(skipped);
});

it('keeps output IDs unique even when independent segments generate the same message ID', () => {
  const combined = combineResponseSegments(
    response([message('same', 'Before')], 1, '0.1'),
    response([message('same', 'After')], 1, '0.1'),
    'intent-two',
  );
  expect(combined.output.map((item) => item.id)).toEqual(['same', 'same_intent-two']);
});

it('does not overwrite an already completed tool result with conflicting data', () => {
  const previous = response(
    [call('call', 'lookup'), result('result', 'lookup', 'original-private-result')],
    1,
    '0.1',
  );
  expect(() =>
    combineResponseSegments(
      previous,
      response([result('other', 'lookup', 'different-private-result')], 1, '0.1'),
      'two',
    ),
  ).toThrow('Response tool result changed across segments');
});

it('preserves uncertainty when a previous segment has no usable usage or accounting', () => {
  const previous = { ...response([], 1, '0.1'), usage: null, accounting: undefined };
  const combined = combineResponseSegments(previous, response([], 1, '0.2'), 'two');
  expect(combined.usage).toBeNull();
  expect(combined.accounting).toMatchObject({
    status: 'unavailable',
    coverage: 'partial',
    reason: 'partial_coverage',
  });
  expect(combined.accounting).not.toHaveProperty('amount');
  expect(combined.accounting?.calls).toHaveLength(1);
});

it('retains past quotes rather than consulting current pricing for old calls', () => {
  const prior = response([], 1, '0.1').accounting!;
  const quote = jest.fn(() => ({ amount: '0.9', basis: 'application_billing' as const }));
  const collector = createResponseAccountingCollector({ seed: prior, quote });
  collector.record({ input_tokens: 1, output_tokens: 1 });
  expect(quote).toHaveBeenCalledTimes(1);
  expect(collector.snapshot()).toMatchObject({ amount: '1' });
  expect(prior.amount).toBe('0.1');
});

it('does not erase conflicting or incomplete provenance when combining accounting', () => {
  const priced = response([], 1, '0.1').accounting!;
  const collector = createResponseAccountingCollector();
  collector.record({ input_tokens: 1, output_tokens: 1 }, undefined, undefined, 'same-call');
  collector.record({ input_tokens: 2, output_tokens: 1 }, undefined, undefined, 'same-call');
  expect(combineResponseAccounting(priced, collector.snapshot())).toMatchObject({
    status: 'unavailable',
    reason: 'conflicting_usage',
  });
  expect(
    combineResponseAccounting(priced, createResponseAccountingCollector().snapshot()),
  ).toMatchObject({
    status: 'unavailable',
    coverage: 'partial',
    reason: 'partial_coverage',
  });
});

it('rejects response identity changes and invalid or overflowing usage', () => {
  const prior = response([], 1, '0.1');
  expect(() => combineResponseSegments(prior, { ...prior, id: 'another-response' }, 'two')).toThrow(
    'identity changed',
  );
  const invalid = response([], 1, '0.1');
  invalid.usage!.output_tokens = Number.MAX_SAFE_INTEGER;
  expect(() => combineResponseSegments(prior, invalid, 'two')).toThrow(
    'Response segment usage is invalid',
  );
});

it('restores each private pause prefix and retains its receipts and function round exactly once', () => {
  const receipt = (n: number) => ({
    id: 'rs_' + n.toString(16).padStart(32, '0'),
    encrypted_content: 'lc_reason_1.test' + n,
  });
  const restore = (partial: Response) => {
    const recovered: Response = JSON.parse(JSON.stringify(partial));
    readResponseProjectionState(
      recovered,
      JSON.parse(JSON.stringify(captureResponseProjectionState(partial))),
    );
    return recovered;
  };
  const pending = call('item-one', 'call-one');
  if (pending.type !== 'function_call') throw new Error('Expected call');
  pending[responseToolRound] = 'round-one';
  const first = response([pending], 1, '0.1');
  first[responsePrivateReasoning] = [receipt(1)];
  const second = response(
    [call('seeded', 'call-one'), result('result', 'call-one', 'ok')],
    1,
    '0.1',
  );
  second[responsePrivateReasoning] = [receipt(2)];
  const third = response([message('message', 'finished')], 1, '0.1');
  third[responsePrivateReasoning] = [receipt(3)];
  const once = combineResponseSegments(restore({ ...first }), second, 'resume-one');
  const resultTurn = combineResponseSegments(restore({ ...once }), third, 'resume-two');
  expect(captureResponseProjectionState(resultTurn)).toEqual({
    rounds: [['item-one', 'call-one', 'round-one']],
    reasoning: [receipt(1), receipt(2), receipt(3)],
  });
  expect(JSON.stringify(resultTurn)).not.toMatch(/lc_reason_1|round-one/);
  const legacy = JSON.parse(JSON.stringify(first));
  readResponseProjectionState(legacy);
  expect(combineResponseSegments(legacy, second, 'legacy')[responsePrivateReasoning]).toEqual([
    receipt(2),
  ]);
  const excessive = response([], 0, '0');
  excessive[responsePrivateReasoning] = Array.from({ length: 64 }, (_, index) =>
    receipt(index + 50),
  );
  const disabled = combineResponseSegments(first, excessive, 'overflow');
  expect(disabled[responsePrivateReasoning]).toBeNull();
  expect(
    combineResponseSegments(restore(disabled), third, 'later')[responsePrivateReasoning],
  ).toBeNull();
  const large = response([], 0, '0');
  large[responsePrivateReasoning] = [
    { ...receipt(99), encrypted_content: 'lc_reason_1.' + 'a'.repeat(600000) },
  ];
  expect(combineResponseSegments(large, large, 'bytes')[responsePrivateReasoning]).toBeNull();
});

describe('the summary of a conversation too long for its model', () => {
  const summary = (text: string, afterCallId?: string): RunSummary => ({
    part: { type: ContentTypes.SUMMARY, content: [{ type: ContentTypes.TEXT, text }] },
    ...(afterCallId && { afterCallId }),
  });
  const types = (reply: Response) => projectResponseMessage(reply).content.map(({ type }) => type);
  const paused = () =>
    response(
      [message('before', 'Before. '), call('done-call', 'done'), call('open-call', 'open')],
      1,
      '0.1',
    );
  const resumed = () =>
    response([result('open-result', 'open', 'ok'), message('after', 'After.')], 1, '0.1');

  it('is stored before what the run wrote after it, and shown to no caller', () => {
    const reply = response(
      [call('one', 'one'), result('r1', 'one', 'ok'), message('text', 'Done.')],
      1,
      '0.1',
    );
    reply[responseSummary] = summary('Short.');
    expect(types(reply)).toEqual(['summary', 'tool_call', 'text']);
    reply[responseSummary] = summary('Short.', 'one');
    expect(types(reply)).toEqual(['tool_call', 'summary', 'text']);
    expect(projectResponseMessage(reply).text).toBe('Done.');
    expect(JSON.stringify(reply)).not.toContain('Short.');
  });

  it('outlives a pause', () => {
    const first = paused();
    first[responseSummary] = summary('Short.');
    const restored: Response = JSON.parse(JSON.stringify(first));
    readResponseProjectionState(
      restored,
      JSON.parse(JSON.stringify(captureResponseProjectionState(first))),
    );
    const whole = combineResponseSegments(restored, resumed(), 'resume');
    expect(whole[responseSummary]).toEqual(summary('Short.'));
  });

  it('covers what was written before the pause when the run makes it after', () => {
    const first = paused();
    first[responseSummary] = summary('Short.');
    const second = resumed();
    second[responseSummary] = summary('Newer.');
    const whole = combineResponseSegments(first, second, 'resume');
    expect(whole[responseSummary]).toEqual(summary('Newer.', 'open'));
    expect(types(whole)).toEqual(['text', 'tool_call', 'summary', 'text']);
  });

  it('is refused when what was stored is no summary', () => {
    const state = JSON.parse('{"summary":{"part":{"type":"summary"}}}');
    expect(() => readResponseProjectionState(paused(), state)).toThrow(
      'Invalid private response turn projection',
    );
  });
});

describe('how a run counted and shortened its context', () => {
  const state = (calibrationRatio: number) => ({ calibrationRatio, encoding: 'claude' });
  const reply = (ratio?: number) => {
    const value = response([message('text', 'Done.')], 1, '0.1');
    if (ratio) value[responseContextMeta] = state(ratio);
    return value;
  };
  const restore = (from: Response) => {
    const value: Response = JSON.parse(JSON.stringify(from));
    readResponseProjectionState(
      value,
      JSON.parse(JSON.stringify(captureResponseProjectionState(from) ?? {})),
    );
    return value;
  };

  it('is stored with the reply, and shown to no caller', () => {
    expect(projectStoredResponseMessage(reply(1.2), 'parent').contextMeta).toEqual(state(1.2));
    expect(projectStoredResponseMessage(reply(), 'parent')).not.toHaveProperty('contextMeta');
    expect(JSON.stringify(reply(1.2))).not.toContain('claude');
  });

  it('outlives a pause, and the part after it has the last word', () => {
    const paused = restore(reply(1.2));
    const kept = combineResponseSegments(paused, reply(), 'resume');
    expect(kept[responseContextMeta]).toEqual(state(1.2));
    const newer = combineResponseSegments(paused, reply(1.4), 'resume');
    expect(newer[responseContextMeta]).toEqual(state(1.4));
  });

  it('is refused when what was stored is something else', () => {
    const stored = JSON.parse('{"contextMeta":{"calibrationRatio":"high"}}');
    expect(() => readResponseProjectionState(reply(), stored)).toThrow(RangeError);
  });
});

describe('why the prompt of a run started anew', () => {
  const reply = () => response([message('text', 'Done.')], 1, '0.1');

  it('is stored with the reply, also after a pause', () => {
    const told = { ...reply(), [responseCacheReset]: ['agent'] };
    const resumed = combineResponseSegments(told, reply(), 'resume');
    for (const value of [told, resumed])
      expect(projectStoredResponseMessage(value, 'parent').metadata.promptCacheReset).toEqual([
        'agent',
      ]);
    const { metadata } = projectStoredResponseMessage(reply(), 'parent');
    expect(metadata).not.toHaveProperty('promptCacheReset');
  });
});

describe('the context and the cost of a reply', () => {
  const usage = (cost?: number) => ({
    input: 10,
    output: 5,
    cacheWrite: 1,
    cacheRead: 2,
    ...(cost != null && { cost }),
  });
  const reply = (record?: UsageRecord) => {
    const value = response([message('text', 'Done.')], 1, '0.1');
    if (record) value[responseUsageRecord] = record;
    return value;
  };
  const restore = (from: Response) => {
    const value: Response = JSON.parse(JSON.stringify(from));
    readResponseProjectionState(
      value,
      JSON.parse(JSON.stringify(captureResponseProjectionState(from) ?? {})),
    );
    return value;
  };
  const join = (before?: UsageRecord, after?: UsageRecord) =>
    combineResponseSegments(restore(reply(before)), reply(after), 'resume')[responseUsageRecord];

  it('are stored where web chat stores them, and shown to no caller', () => {
    const record = { usage: usage(0.5), summaryUsedTokens: 40 };
    expect(projectStoredResponseMessage(reply(record), 'parent').metadata).toMatchObject(record);
    expect(JSON.stringify(reply(record))).not.toContain('summaryUsedTokens');
  });

  it('add up over a pause', () => {
    const whole = { input: 20, output: 10, cacheWrite: 2, cacheRead: 4 };
    const paused = { usage: usage(0.5), summaryUsedTokens: 40 };
    expect(join(paused, { usage: usage(0.25) })).toEqual({
      usage: { ...whole, cost: 0.75 },
      summaryUsedTokens: 40,
    });
    expect(join(paused, { usage: usage() })?.usage).toEqual(whole);
    expect(join(paused)).toEqual(paused);
  });

  it('give no price for a reply whose first part has none', () => {
    expect(join(undefined, { usage: usage(0.25) })).toEqual({ usage: usage() });
  });
});

describe('the signatures that Gemini gave with a reply', () => {
  const turn = (hash: string) => [
    { type: 'text' as const, length: 5, hash, thoughtSignature: `signature of ${hash}` },
  ];
  const reply = (signatures?: GoogleThoughtSignatures) => {
    const value = response([message('text', 'Done.')], 1, '0.1');
    if (signatures) value[responseSignatures] = signatures;
    return value;
  };
  const restore = (from: Response) => {
    const value: Response = JSON.parse(JSON.stringify(from));
    const state = JSON.stringify(captureResponseProjectionState(from) ?? {});
    readResponseProjectionState(value, JSON.parse(state));
    return value;
  };

  it('are stored where web chat stores them, and shown to no caller', () => {
    const signed = reply({ turns: [turn('Done.')] });
    expect(projectStoredResponseMessage(signed, 'parent').metadata.thoughtSignatures).toEqual({
      turns: [turn('Done.')],
    });
    expect(projectStoredResponseMessage(reply(), 'parent').metadata).not.toHaveProperty(
      'thoughtSignatures',
    );
    expect(JSON.stringify(signed)).not.toContain('signature of');
  });

  it('are kept from before and after a pause', () => {
    const paused = restore(reply({ turns: [turn('First')], calls: { a: 'one' } }));
    const whole = combineResponseSegments(
      paused,
      reply({ turns: [turn('Second')], calls: { b: 'two' } }),
      'resume',
    );
    expect(whole[responseSignatures]).toEqual({
      turns: [turn('First'), turn('Second')],
      calls: { a: 'one', b: 'two' },
    });
    const kept = combineResponseSegments(paused, reply(), 'resume');
    expect(kept[responseSignatures]).toEqual(paused[responseSignatures]);
  });

  it('are left out of a paused run where they are too long to store twice', () => {
    expect(restore(reply({ calls: { a: 'x'.repeat(1_000_001) } }))).not.toHaveProperty([
      responseSignatures,
    ]);
  });

  it('are refused when what was stored is something else', () => {
    const stored = JSON.parse('{"signatures":"text"}');
    expect(() => readResponseProjectionState(reply(), stored)).toThrow(
      'Invalid private response turn projection',
    );
  });
});

describe('how the calls of a run ended', () => {
  const reply = (id: string, cause?: ToolCause, rating?: ToolRating) => {
    const value = response([call(id + '-item', id), result(id + '-result', id, '[]')], 1, '0.1');
    if (cause) value[responseCauses] = new Map([[id, cause]]);
    if (rating) value[responseRatings] = new Map([[id, rating]]);
    return value;
  };
  const restore = (from: Response) => {
    const value: Response = JSON.parse(JSON.stringify(from));
    const state = JSON.stringify(captureResponseProjectionState(from) ?? {});
    readResponseProjectionState(value, JSON.parse(state));
    return value;
  };
  const causes = (from: Response) =>
    projectResponseMessage(from).content.map((part) =>
      'tool_call' in part ? part.tool_call?.cause : undefined,
    );

  it('is stored with each call, before and after a pause, and shown to no caller', () => {
    const paused = restore(reply('first', 'empty'));
    expect(causes(paused)).toEqual(['empty']);
    const whole = combineResponseSegments(paused, reply('second', 'timeout'), 'resume');
    expect(causes(whole)).toEqual(['empty', 'timeout']);
    expect(JSON.stringify(whole)).not.toContain('timeout');
  });

  it('keeps the ratings with their calls in the same way', () => {
    const paused = restore(reply('first', undefined, { verdict: 'yes', probability: 0.9 }));
    const resumed = reply('second', undefined, { verdict: 'no', reason: 'wrong_target' });
    const whole = combineResponseSegments(paused, resumed, 'resume');
    const ratings = projectResponseMessage(whole).content.map((part) =>
      'tool_call' in part ? part.tool_call?.rating : undefined,
    );
    expect(ratings).toEqual([
      { verdict: 'yes', probability: 0.9 },
      { verdict: 'no', reason: 'wrong_target' },
    ]);
    expect(JSON.stringify(whole)).not.toContain('verdict');
  });

  it('is absent for a call that gave one', () => {
    const [part] = projectResponseMessage(reply('first')).content;
    expect(part).toHaveProperty('tool_call');
    expect(part).not.toHaveProperty('tool_call.cause');
  });
});

describe('what the subagents of a run did', () => {
  type Buffer = { subagentIdentity?: SubagentIdentity; contentParts: TMessageContentParts[] };
  const text = (value: string): TMessageContentParts => ({ type: PartTypes.TEXT, text: value });
  const nested = (id: string, output = ''): TMessageContentParts => ({
    type: PartTypes.TOOL_CALL,
    tool_call: { id, name: 'subagent', args: '{}', output },
  });
  const ran = (contentParts: TMessageContentParts[], agentId?: string): Buffer => ({
    contentParts,
    ...(agentId && {
      subagentIdentity: { subagentKind: 'agent', subagentAgentId: agentId },
    }),
  });
  const delegated = (output: OutputItem[]) =>
    response([Object.assign(call('open-call', 'open'), { name: 'subagent' }), ...output], 1, '0.1');
  const restore = (reply: Response) => {
    const restored: Response = JSON.parse(JSON.stringify(reply));
    readResponseProjectionState(
      restored,
      JSON.parse(JSON.stringify(captureResponseProjectionState(reply))),
    );
    return restored;
  };
  const stored = (reply: Response) => projectResponseMessage(reply).content[0];

  it('is stored with the call that started them, and shown to no caller', () => {
    const reply = delegated([result('open-result', 'open', 'ok')]);
    reply[responseSubagents] = new Map([['open', ran([text('Looked.')], 'agent_child')]]);

    const expected = {
      tool_call: {
        id: 'open',
        output: 'ok',
        subagentIdentity: { subagentKind: 'agent', subagentAgentId: 'agent_child' },
        subagent_content: [text('Looked.')],
      },
    };
    expect(stored(restore(reply))).toMatchObject(expected);
    expect(stored(reply)).toMatchObject(expected);
    expect(JSON.stringify(reply)).not.toContain('Looked.');
  });

  it('is joined when they paused and went on, also in a subagent of a subagent', () => {
    const first = delegated([]);
    first[responseSubagents] = new Map([
      ['open', ran([text('Asked another.'), nested('inner')], 'agent_child')],
      ['inner', ran([text('Looked.')], 'agent_grandchild')],
    ]);
    const second = response([result('open-result', 'open', 'ok')], 1, '0.1');
    second[responseSubagents] = new Map([
      ['inner', ran([text('Booked.')])],
      ['open', ran([nested('inner', 'Booked.'), text('Done.')])],
    ]);

    expect(stored(combineResponseSegments(restore(first), second, 'resume'))).toMatchObject({
      tool_call: {
        subagentIdentity: { subagentAgentId: 'agent_child' },
        subagent_content: [
          text('Asked another.'),
          {
            tool_call: {
              id: 'inner',
              output: 'Booked.',
              subagentIdentity: { subagentAgentId: 'agent_grandchild' },
              subagent_content: [text('Looked.'), text('Booked.')],
            },
          },
          text('Done.'),
        ],
      },
    });
  });

  it('leaves out the content that no longer fits, and still says who ran', () => {
    const reply = delegated([result('open-result', 'open', 'ok')]);
    reply[responseSubagents] = new Map([
      ['open', ran([text('a'.repeat(2_000_001))], 'agent_child')],
    ]);
    const part = stored(restore(reply));
    expect(part).toMatchObject({
      tool_call: { output: 'ok', subagentIdentity: { subagentAgentId: 'agent_child' } },
    });
    expect(part).not.toHaveProperty('tool_call.subagent_content');
  });

  it('is refused when what was stored is something else', () => {
    const state = JSON.parse('{"subagents":[["open",{}]]}');
    expect(() => readResponseProjectionState(delegated([]), state)).toThrow(
      'Invalid private response turn projection',
    );
  });
});
