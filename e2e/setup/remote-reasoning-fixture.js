/** Loopback Responses transport. Each continuation reports the fields received from the real SDK. */
const { createHash } = require('node:crypto');
function sendReasoningResponse(res, body) {
  const input = body.input;
  const last = JSON.stringify(input.at(-1));
  const nonce = /E2E_NATIVE_REASONING:([a-f0-9-]+):/.exec(last)?.[1] ?? 'unknown';
  const hash = createHash('sha256').update(nonce).digest('hex');
  const nativeId = `resp_provider_${hash}`;
  const cipher = `fixture-private-${hash}`;
  const initial = last.includes(':first');
  const stored = last.includes(':first:stored');
  const successful = last.includes(':next:stored')
    ? body.previous_response_id === nativeId &&
      input.filter((item) => item.role !== 'system' && item.role !== 'developer').length === 1
    : input.some(
        (i) => i.type === 'reasoning' && i.encrypted_content === cipher && i.id === `rs_${hash}`,
      );
  let text = `Missing provider continuity (reference matches ${body.previous_response_id === nativeId}, input ${input.map((item) => item.type ?? item.role).join(',')})`;
  if (initial) text = `First answer ${nonce}`;
  else if (successful) text = 'Verified provider wire';
  const citation = {
    type: 'url_citation',
    title: 'Continuity source',
    url: 'https://example.org/continuity',
    start_index: 0,
    end_index: 5,
  };
  const part = { type: 'output_text', text, annotations: initial ? [citation] : [] };
  const message = {
    id: `msg_${hash}`,
    type: 'message',
    role: 'assistant',
    content: [part],
    status: 'completed',
  };
  const reasoning = {
    type: 'reasoning',
    id: `rs_${hash}`,
    summary: [],
    ...(body.include?.includes('reasoning.encrypted_content') ? { encrypted_content: cipher } : {}),
  };
  const output = initial ? [reasoning, message] : [message];
  const response = {
    object: 'response',
    id: nativeId,
    model: body.model,
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    store: stored,
    output,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  if (!body.stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
    return;
  }
  const index = output.length - 1;
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    ...(initial
      ? [
          { type: 'response.output_item.added', output_index: 0, item: reasoning },
          { type: 'response.output_item.done', output_index: 0, item: reasoning },
        ]
      : []),
    {
      type: 'response.output_item.added',
      output_index: index,
      item: { ...message, content: [], status: 'in_progress' },
    },
    {
      type: 'response.content_part.added',
      item_id: message.id,
      output_index: index,
      content_index: 0,
      part: { ...part, text: '', annotations: [] },
    },
    {
      type: 'response.output_text.delta',
      item_id: message.id,
      output_index: index,
      content_index: 0,
      delta: text,
    },
    ...(initial
      ? [
          {
            type: 'response.output_text.annotation.added',
            item_id: message.id,
            output_index: index,
            content_index: 0,
            annotation_index: 0,
            annotation: citation,
          },
        ]
      : []),
    {
      type: 'response.output_text.done',
      item_id: message.id,
      output_index: index,
      content_index: 0,
      text,
    },
    {
      type: 'response.content_part.done',
      item_id: message.id,
      output_index: index,
      content_index: 0,
      part,
    },
    { type: 'response.output_item.done', output_index: index, item: message },
    { type: 'response.completed', response },
  ];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(
    events
      .map((event, sequence_number) => `data: ${JSON.stringify({ ...event, sequence_number })}\n\n`)
      .join(''),
  );
}
module.exports = { sendReasoningResponse };
