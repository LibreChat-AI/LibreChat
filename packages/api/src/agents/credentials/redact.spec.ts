import winston from 'winston';
import { Writable } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { baseLogFormat } from '@librechat/data-schemas';
import { ToolMessage } from '@librechat/agents/langchain/messages';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client';
import { REDACTED, createRedactor, getStrictRedactor } from './redact';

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

  it('cleans error extra data, keys and accessed stack while keeping instanceof', () => {
    const mcpError = new McpError(ErrorCode.InternalError, `failed ${secret}`, {
      detail: `echoed ${secret}`,
      [secret]: 'keyed',
    });
    void mcpError.stack;
    const httpError = new SdkHttpError(SdkErrorCode.SendFailed, `status ${secret}`, {
      status: 500,
      text: `body ${secret}`,
    });
    const axiosLike = Object.assign(new Error(`http ${secret}`), {
      response: {
        status: 502,
        data: { body: `upstream ${secret}` },
        bodyBytes: Buffer.from(`raw ${secret}`, 'utf8'),
      },
    });

    const cleanedMcp = redact(mcpError);
    const cleanedHttp = redact(httpError);
    const cleanedAxios = redact(axiosLike);

    expect(cleanedMcp).toBeInstanceOf(McpError);
    expect(cleanedHttp).toBeInstanceOf(SdkHttpError);
    expect(cleanedAxios).toBeInstanceOf(Error);

    const lines: string[] = [];
    const testLogger = winston.createLogger({
      level: 'error',
      format: winston.format.combine(baseLogFormat, winston.format.json()),
      transports: [
        new winston.transports.Stream({
          stream: new Writable({
            write(chunk, _encoding, done) {
              lines.push(String(chunk));
              done();
            },
          }),
        }),
      ],
    });
    testLogger.error('mcp error', cleanedMcp);
    testLogger.error('http error', cleanedHttp);
    testLogger.error('axios error', cleanedAxios);

    const logged = lines.join('\n');
    expect(logged).toContain(REDACTED);
    expect(logged).not.toContain(secret);
    expect((cleanedMcp as McpError).stack).not.toContain(secret);
    expect((cleanedMcp as McpError).data).toEqual({
      detail: `echoed ${REDACTED}`,
      [REDACTED]: 'keyed',
    });
    expect((cleanedHttp as SdkHttpError).data).toEqual({ status: 500, text: `body ${REDACTED}` });
    expect((cleanedAxios as typeof axiosLike).response.bodyBytes.toString('utf8')).toBe(
      `raw ${REDACTED}`,
    );
  });

  it('handles circular, deep, large, frozen errors and throwing or secret getters', () => {
    const cyclicData: Record<string, unknown> = { text: `loop ${secret}` };
    cyclicData.self = cyclicData;
    const error = new McpError(ErrorCode.InternalError, `boom ${secret}`, cyclicData);
    error.cause = error;
    Object.defineProperty(error, 'exploding', {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('getter blew up');
      },
    });
    Object.defineProperty(error, 'computed', {
      enumerable: true,
      configurable: true,
      get() {
        return { leaked: `from getter ${secret}` };
      },
    });

    const cleaned = redact(error) as McpError & { computed: { leaked: string } };
    expect(cleaned).toBeInstanceOf(McpError);
    expect((cleaned.data as Record<string, unknown>).text).toBe(`loop ${REDACTED}`);
    expect(cleaned.computed).toEqual({ leaked: `from getter ${REDACTED}` });

    const frozenCause = Object.freeze(new Error(`inner ${secret}`));
    const frozen = Object.freeze(
      Object.assign(
        new McpError(ErrorCode.InvalidParams, `frozen ${secret}`, Object.freeze({ text: secret })),
        { cause: frozenCause },
      ),
    );
    const cleanedFrozen = redact(frozen) as McpError;
    const isError = (Error as { isError?: (value: unknown) => boolean }).isError;
    expect(cleanedFrozen).toBeInstanceOf(McpError);
    if (isError) {
      expect(isError(cleanedFrozen)).toBe(true);
      expect(isError(cleanedFrozen.cause)).toBe(true);
    }
    expect(cleanedFrozen.message).toContain(REDACTED);
    expect(cleanedFrozen.message).not.toContain(secret);
    expect((cleanedFrozen.cause as Error).message).toBe(`inner ${REDACTED}`);
    expect(cleanedFrozen.stack).toContain(REDACTED);
    expect(cleanedFrozen.stack).not.toContain(secret);
    expect(cleanedFrozen.data).toEqual({ text: REDACTED });

    const nonConfigLoop: Record<string, unknown> = {};
    nonConfigLoop.self = nonConfigLoop;
    Object.defineProperty(nonConfigLoop, 'token', {
      value: `locked ${secret}`,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    const cleanedLoop = redact(
      new McpError(ErrorCode.InternalError, 'locked', nonConfigLoop),
    ) as McpError;
    const loopData = cleanedLoop.data as Record<string, unknown>;
    expect(loopData.token).toBe(`locked ${REDACTED}`);
    expect((loopData.self as Record<string, unknown>).token).toBe(`locked ${REDACTED}`);

    let deep: Record<string, unknown> = { tail: secret };
    for (let index = 0; index < 200; index++) deep = { next: deep };
    const largeError = new Error('wide');
    (largeError as unknown as Record<string, unknown>).data = {
      deep,
      many: Array.from({ length: 20_000 }, (_, index) => ({ index, text: `item ${index}` })),
    };
    const cleanedLarge = redact(largeError) as Error & { data: Record<string, unknown> };
    expect(cleanedLarge).toBeInstanceOf(Error);
    expect(JSON.stringify(cleanedLarge.data)).not.toContain(secret);

    const sharedUrl = new URL(`https://example.test/?k=${encodeURIComponent(secret)}`);
    const sharedFrozen = Object.freeze({ note: `frozen ${secret}` });
    const repeated = redact({
      a: sharedUrl,
      b: sharedUrl,
      x: sharedFrozen,
      y: sharedFrozen,
    }) as Record<string, unknown>;
    expect(JSON.stringify(repeated)).not.toContain(secret);
    expect(repeated.a).toBe(repeated.b);
    expect(repeated.x).toBe(repeated.y);

    const frozenA: Record<string, unknown> = {};
    const frozenB: Record<string, unknown> = { a: frozenA };
    frozenA.b = frozenB;
    frozenA.s = secret;
    Object.freeze(frozenB);
    Object.freeze(frozenA);
    const cleanedCycle = redact(frozenA) as { s: string; b: { a: { s: string } } };
    expect(cleanedCycle.s).toBe(REDACTED);
    expect(cleanedCycle.b.a).toBe(cleanedCycle);
    expect(cleanedCycle.b.a.s).toBe(REDACTED);

    const encodedRedact = createRedactor([
      'ab&cd<ef>gh12',
      'Ab1/cd ef+gh',
      'made-up-Strong-secret-42\n',
    ]);
    expect(encodedRedact('go \\u0026: ab\\u0026cd\\u003cef\\u003egh12')).toContain(REDACTED);
    expect(encodedRedact('https://x.test/v/Ab1/cd%20ef+gh')).toBe(`https://x.test/v/${REDACTED}`);
    expect(encodedRedact('trimmed made-up-Strong-secret-42')).toBe(`trimmed ${REDACTED}`);

    let deepResult: Record<string, unknown> = { ok: 'preserved', leaked: secret };
    for (let index = 0; index < 3_500; index++) deepResult = { next: deepResult };
    redact(deepResult);
    let cursor: Record<string, unknown> = deepResult;
    for (let index = 0; index < 3_500; index++) cursor = cursor.next as Record<string, unknown>;
    expect(cursor).toEqual({ ok: 'preserved', leaked: REDACTED });

    let deepFrozen: Record<string, unknown> = Object.freeze({ leaked: secret });
    for (let index = 0; index < 4_000; index++) deepFrozen = Object.freeze({ next: deepFrozen });
    const cleanedDeepFrozen = redact(deepFrozen) as Record<string, unknown>;
    let frozenCursor = cleanedDeepFrozen;
    for (let index = 0; index < 4_000; index++) {
      frozenCursor = frozenCursor.next as Record<string, unknown>;
    }
    expect(frozenCursor).toEqual({ leaked: REDACTED });

    let getterCalls = 0;
    const withGetter = {};
    Object.defineProperty(withGetter, 'lazy', {
      enumerable: true,
      get() {
        getterCalls++;
        return 'value';
      },
    });
    redact(withGetter);
    expect(getterCalls).toBe(0);

    const weakRedact = createRedactor(['calendar', '20261229', 'properties']);
    expect(weakRedact('see calendar 20261229')).toBe(`see ${REDACTED} ${REDACTED}`);
    expect(getStrictRedactor(weakRedact)('see calendar 20261229 properties')).toBe(
      'see calendar 20261229 properties',
    );
    expect(weakRedact({ calendar: 'my calendar entry' })).toEqual({
      calendar: `my ${REDACTED} entry`,
    });

    const escapedSecret = JSON.stringify(secret).slice(1, -1);
    const collidingError = new McpError(ErrorCode.InternalError, 'collision', {
      [secret]: Object.freeze({ tag: 'first', value: secret }),
      [escapedSecret]: Object.freeze({ tag: 'second', value: secret }),
    });
    const cleanedColliding = redact(collidingError) as McpError;
    expect(JSON.stringify(cleanedColliding.data)).not.toContain(secret);
    expect(cleanedColliding.data).toEqual({
      [REDACTED]: { tag: 'first', value: REDACTED },
      [`${REDACTED}#2`]: { tag: 'second', value: REDACTED },
    });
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
