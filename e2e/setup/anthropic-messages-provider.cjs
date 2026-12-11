/** Return a real Anthropic provider response so the inbound compatibility route is tested
 * through the SDK's actual outgoing HTTP client as well as its public client. */
function fixtureMessage(body) {
  const input = body.messages ?? [];
  const blocks = input.flatMap((message) =>
    Array.isArray(message.content) ? message.content : [],
  );
  const result = blocks.find((p) => p.type === 'tool_result');
  const signed = {
    type: 'thinking',
    thinking: 'fixture private reasoning',
    signature: 'fixture signed state',
  };
  const redacted = { type: 'redacted_thinking', data: 'fixture redacted state' };
  const call = { type: 'tool_use', id: 'toolu_fixture', name: 'lookup', input: { key: 'x' } };
  // Exercise a terminal provider reason with an otherwise well-formed caller tool block.
  const terminal = /E2E_ANTHROPIC_WIRE: stop (max_tokens|refusal)/.exec(JSON.stringify(input))?.[1];
  const valid =
    result?.tool_use_id === call.id &&
    result?.is_error === true &&
    result.content === 'fixture failure' &&
    blocks.some((part) => part.type === 'thinking' && part.signature === signed.signature) &&
    blocks.some((part) => part.type === 'redacted_thinking' && part.data === redacted.data) &&
    blocks.some((part) => part.type === 'tool_use' && part.id === call.id);
  const first =
    body.tool_choice?.type === 'tool' &&
    body.tool_choice.name === 'lookup' &&
    body.tool_choice.disable_parallel_tool_use === true &&
    body.max_tokens === 51;
  let content = [{ type: 'text', text: 'Missing forced tool choice' }];
  if (result)
    content = [
      {
        type: 'text',
        text: valid ? 'Verified signed failed tool on provider wire' : 'Missing signed tool result',
      },
    ];
  else if (terminal)
    content = [
      { type: 'text', text: 'Complete prefix.' },
      { ...call, id: 'toolu_complete', input: { key: 'earlier' } },
      call,
    ];
  else if (first) content = [signed, redacted, call];
  return {
    type: 'message',
    id: 'msg_fixture',
    role: 'assistant',
    model: body.model,
    content,
    stop_reason: terminal ?? (first && !result ? 'tool_use' : 'end_turn'),
    stop_sequence: null,
    usage: { input_tokens: 20, output_tokens: 8 },
  };
}
module.exports = { fixtureMessage };

/** A native streaming provider sends signed and redacted blocks before its tool call. */
module.exports.sendFixtureMessage = function sendFixtureMessage(res, body) {
  const reply = fixtureMessage(body);
  if (!body.stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const event = (type, fields = {}) =>
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
  event('message_start', {
    message: {
      ...reply,
      content: [],
      stop_reason: null,
      usage: { input_tokens: 20, output_tokens: 0 },
    },
  });
  reply.content.forEach((block, index) => {
    if (block.type === 'tool_use') {
      event('content_block_start', { index, content_block: { ...block, input: {} } });
      event('content_block_delta', {
        index,
        delta: {
          type: 'input_json_delta',
          partial_json:
            reply.stop_reason === 'max_tokens' && block.id === 'toolu_fixture'
              ? '{"key":'
              : JSON.stringify(block.input),
        },
      });
    } else if (block.type === 'thinking') {
      event('content_block_start', {
        index,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      });
      event('content_block_delta', {
        index,
        delta: { type: 'thinking_delta', thinking: block.thinking },
      });
      event('content_block_delta', {
        index,
        delta: { type: 'signature_delta', signature: block.signature },
      });
    } else if (block.type === 'text') {
      event('content_block_start', { index, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    } else event('content_block_start', { index, content_block: block });
    event('content_block_stop', { index });
  });
  event('message_delta', {
    delta: { stop_reason: reply.stop_reason, stop_sequence: null },
    usage: { output_tokens: 8 },
  });
  event('message_stop');
  res.end();
};
