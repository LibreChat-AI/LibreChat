import { performance } from 'node:perf_hooks';
import { ToolMessage } from '@librechat/agents/langchain/messages';
import { REDACTED, createRedactor } from './redact';

const secret = 'made-up/key+"42"=';
const redact = createRedactor([secret]);

describe('the values that are taken out of a result', () => {
  it.each([
    ['as they are', secret],
    ['in JSON', JSON.stringify({ key: secret })],
    ['in an address', `https://example.test/?key=${encodeURIComponent(secret)}`],
    ['in a form', new URLSearchParams({ key: secret }).toString()],
    ['in base64', Buffer.from(secret).toString('base64')],
    ['in a basic header', `Basic ${Buffer.from(`a:${secret}`).toString('base64')}`],
    ['in base64 behind two bytes', Buffer.from(`ab${secret}cd`).toString('base64')],
    ['in base64 for addresses', Buffer.from(`x${secret}`).toString('base64url')],
  ])('are found %s', (_name, text) => {
    const result = String(redact(`before ${text} after`));
    expect(result).toContain(REDACTED);
    expect(result).toMatch(/^before .* after$/);
    for (const encoding of ['base64', 'base64url'] as const) {
      const found = result
        .split(/[^\w+/=-]+/)
        .map((part) => Buffer.from(part, encoding).toString());
      expect(found.join('\n')).not.toContain(secret);
    }
    expect(decodeURIComponent(result.replace(/\+/g, ' '))).not.toContain(secret);
  });

  it.each([
    ['ab&cd<ef>gh12', 'ab\\u0026cd\\u003cef\\u003egh12'],
    ['Ab1/cd ef+gh', 'Ab1/cd%20ef+gh'],
    ['  spaced value  ', 'spaced value'],
  ])('cleans the written form %s', (value, written) => {
    expect(createRedactor([value])(written)).toBe(REDACTED);
  });

  it('are found in content, artifacts, errors and what appears twice', () => {
    const shared = { note: `key ${secret}` };
    const cyclic: Record<string, unknown> = { shared };
    cyclic.self = cyclic;
    const message = new ToolMessage({ content: secret, artifact: shared, tool_call_id: 'call' });
    const error = new Error(`refused ${secret}`, { cause: new Error(secret) });
    const result = redact([[{ type: 'text', text: secret }], shared, cyclic, message]);
    redact(error);

    expect(shared.note).toBe(`key ${REDACTED}`);
    expect(result).toEqual([[{ type: 'text', text: REDACTED }], shared, cyclic, message]);
    expect(message).toBeInstanceOf(ToolMessage);
    expect(message.content).toBe(REDACTED);
    expect(`${error.message} ${error.stack} ${String(error.cause)}`).not.toContain(secret);
  });

  it('leave everything else alone, also what a short value would match', () => {
    const result = { text: 'the index is short', bytes: Buffer.from(secret), count: 3, none: null };
    expect(redact(result)).toBe(result);
    expect(result.bytes.toString()).toBe(secret);
    expect(createRedactor(['short'])('the index is short')).toBe('the index is short');
  });
});

it('does not hold up the server for a result of 10 MB', () => {
  const page = 'Ordinary words of a page, 0123456789abcdef. '.repeat(24);
  const results = Array.from({ length: 10_000 }, (_, id) => ({ id, page: `${page}${id}` }));
  const image = `data:image/png;base64,${Buffer.alloc(7_500_000, 'made-up picture').toString('base64')}`;
  results[9_999].page += secret;
  const times = [results, { image }].map((value) => {
    const start = performance.now();
    redact(value);
    return performance.now() - start;
  });
  expect(results[9_999].page).toContain(REDACTED);
  console.info(`redaction of 10 MB: ${times.map((ms) => `${ms.toFixed(1)} ms`).join(', ')}`);
  /** Far above what it takes, so that only a different order of magnitude fails here. */
  expect(Math.max(...times)).toBeLessThan(1000);
});
