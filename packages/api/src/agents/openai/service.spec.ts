import { convertMessages, mergeLeadingSystemMessages, validateRequest } from './service';

it('bounds native stored writes without restricting stateless history', () => {
  const messages = Array.from({ length: 4096 }, () => ({ role: 'user', content: 'x' }));
  const payload = { model: 'agent', store: true, messages };
  expect(validateRequest({ ...payload, messages: messages.slice(0, 256) }).valid).toBe(true);
  expect(validateRequest({ ...payload, messages: messages.slice(0, 257) })).toEqual({
    valid: false,
    error: 'store:true supports at most 256 input messages',
  });
  expect(validateRequest(payload).valid).toBe(false);
  expect(validateRequest({ ...payload, store: false }).valid).toBe(true);
  expect(validateRequest({ model: 'agent', messages }).valid).toBe(true);
});

it.each([null, true, 'server_tool_results', ['unknown'], [3]])(
  'rejects a malformed include (%j)',
  (include) => {
    const messages = [{ role: 'user', content: 'hi' }];
    expect(validateRequest({ model: 'agent_test', messages, include }).valid).toBe(false);
  },
);

describe('convertMessages', () => {
  it('clones tool_calls and strips caller-supplied mcpServerName', () => {
    const rawCall = {
      id: 'call_spoof',
      type: 'function' as const,
      function: { name: 'legacy_mcp_tool_mcp_bar', arguments: '{}' },
      mcpServerName: 'bar',
    };
    const converted = convertMessages([
      {
        role: 'assistant',
        content: '',
        tool_calls: [rawCall],
      },
    ]) as Array<{ tool_calls?: Array<Record<string, unknown>> }>;

    expect(converted[0].tool_calls?.[0]).toEqual({
      id: 'call_spoof',
      type: 'function',
      function: { name: 'legacy_mcp_tool_mcp_bar', arguments: '{}' },
    });
    expect(converted[0].tool_calls?.[0]).not.toHaveProperty('mcpServerName');
    expect(rawCall.mcpServerName).toBe('bar');
  });
});

describe('mergeLeadingSystemMessages', () => {
  it('moves the client system prompt behind the agent instructions', () => {
    const result = mergeLeadingSystemMessages(
      [
        { role: 'system', content: 'Answer in German.' },
        { role: 'user', content: 'Hello' },
      ],
      'You are a librarian.',
    );

    expect(result.instructions).toBe('You are a librarian.\n\nAnswer in German.');
    expect(result.messages).toEqual([{ role: 'user', content: 'Hello' }]);
  });

  it('uses the client system prompt alone when the agent has no instructions', () => {
    const result = mergeLeadingSystemMessages(
      [
        { role: 'system', content: 'Answer in German.' },
        { role: 'user', content: 'Hello' },
      ],
      undefined,
    );

    expect(result.instructions).toBe('Answer in German.');
    expect(result.messages).toEqual([{ role: 'user', content: 'Hello' }]);
  });

  it('merges consecutive leading system messages and text parts', () => {
    const result = mergeLeadingSystemMessages(
      [
        { role: 'system', content: 'First.' },
        {
          role: 'system',
          content: [
            { type: 'text', text: 'Second,' },
            { type: 'text', text: 'in parts.' },
          ],
        },
        { role: 'user', content: 'Hello' },
      ],
      'Agent.',
    );

    expect(result.instructions).toBe('Agent.\n\nFirst.\n\nSecond,\nin parts.');
    expect(result.messages).toEqual([{ role: 'user', content: 'Hello' }]);
  });

  it('leaves system messages after the first non-system message in place', () => {
    const messages = [
      { role: 'user', content: 'Hello' },
      { role: 'system', content: 'Late instruction.' },
    ];
    const result = mergeLeadingSystemMessages(messages, 'Agent.');

    expect(result.instructions).toBe('Agent.');
    expect(result.messages).toBe(messages);
  });

  it('keeps a leading system message with non-text content in place', () => {
    const messages = [
      {
        role: 'system',
        content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
      },
      { role: 'user', content: 'Hello' },
    ];
    const result = mergeLeadingSystemMessages(messages, 'Agent.');

    expect(result.instructions).toBe('Agent.');
    expect(result.messages).toBe(messages);
  });

  it('drops empty system messages without inventing instructions', () => {
    const result = mergeLeadingSystemMessages(
      [
        { role: 'system', content: '' },
        { role: 'user', content: 'Hello' },
      ],
      undefined,
    );

    expect(result.instructions).toBeUndefined();
    expect(result.messages).toEqual([{ role: 'user', content: 'Hello' }]);
  });
});

describe('the parameters of a caller', () => {
  const base = { model: 'agent_test', messages: [{ role: 'user', content: 'hi' }] };

  it.each([
    ['temperature', 2.1],
    ['temperature', 'hot'],
    ['top_p', -0.1],
    ['presence_penalty', 3],
    ['frequency_penalty', -3],
    ['max_tokens', 0],
    ['max_completion_tokens', 1.5],
    ['reasoning_effort', 'enormous'],
    ['timezone', 'Nowhere/Town'],
    ['timezone', 2],
    ['memory', 'read'],
    ['memory', ''],
    ['memory', null],
    ['visuals', 'yes'],
    ['visuals', null],
  ])('refuses %s=%p and names it', (field, value) => {
    const result = validateRequest({ ...base, [field]: value });
    expect(result).toEqual({ valid: false, error: expect.stringContaining(field) });
  });

  it('takes the ones that the API knows, and null as not set', () => {
    const values = { temperature: 2, top_p: 1, presence_penalty: -2, max_completion_tokens: 1 };
    expect(validateRequest({ ...base, timezone: 'Europe/Berlin' }).valid).toBe(true);
    expect(validateRequest({ ...base, memory: 'none' }).valid).toBe(true);
    expect(validateRequest({ ...base, visuals: true }).valid).toBe(true);
    expect(validateRequest({ ...base, ...values, reasoning_effort: 'high' }).valid).toBe(true);
    const unset = { temperature: null, max_tokens: null, reasoning_effort: null, timezone: '' };
    expect(validateRequest({ ...base, ...unset }).valid).toBe(true);
  });
});

it.each(['id\nrest', 'id\r', 'id\u0000'])('refuses a parent_message_id of %j', (id) => {
  const messages = [{ role: 'user', content: 'hi' }];
  expect(validateRequest({ model: 'agent_test', messages, parent_message_id: id })).toEqual({
    valid: false,
    error: expect.stringContaining('parent_message_id'),
  });
});
