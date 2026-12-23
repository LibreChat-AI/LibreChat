import { z } from 'zod';
import { createServer } from 'node:http';
import { Agent, errors, fetch } from 'undici';
import { ErrorTypes } from 'librechat-data-provider';
import { ChatOpenAI } from '@librechat/agents/llm/openai';
import { GraphRecursionError } from '@langchain/langgraph';
import type { AddressInfo } from 'node:net';
import type { ModelErrorTrackerCallback } from './failures/tracker';
import {
  getLangChainErrorCode,
  getProviderErrorMessage,
  resolveLangChainError,
  isFatalAgentInitializationError,
  getAgentErrorMetadata,
  AgentNotFoundError,
  AgentModelPolicyError,
  CodeInterpreterSpreadsheetUnavailableError,
  AGENT_ATTACHMENT_LIMIT_EXCEEDED,
  AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
  isStepLimitError,
  getModelStreamFailure,
  resolveModelStreamError,
  summarizeValidationIssues,
  getSafeAgentHandlerErrorResponse,
} from './errors';
import {
  SdkAgentRuntimeError,
  applySdkAgentBindingWrite,
  SDK_AGENT_RUNTIME_UNAVAILABLE_MESSAGE,
} from './sdk';
import { MCPAuthenticationRejectedError, MCPAuthenticationRefreshError } from '~/mcp/errors';
import { createTerminalRunErrorObserver } from './failures/terminal';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { assertToolOptionsWithinLimits } from './options';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { RunRefusal } from '~/agents/events/subject';

describe('isFatalAgentInitializationError', () => {
  it('never downgrades a persisted option-limit violation to optional-tool fallback', () => {
    let error;
    try {
      assertToolOptionsWithinLimits({ ['q' + '_mcp_z'.repeat(4000)]: {} });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RangeError);
    expect(isFatalAgentInitializationError(error)).toBe(true);
    expect(isFatalAgentInitializationError(error, { allowExpectedMCPFallback: true })).toBe(true);
  });

  it.each([
    new OpenIDReauthRequiredError('Please sign in again'),
    new MCPAuthenticationRejectedError('private-mcp', false),
    new MCPAuthenticationRejectedError('private-mcp', true),
    new MCPAuthenticationRefreshError(new Error('temporarily unavailable')),
    new OboTokenResolutionError('session_refresh_failed', 'Please sign in again', false),
    new OboTokenResolutionError('session_refresh_failed', 'Retry later', true),
  ])('never hides a credential outcome behind optional-tool fallback: %s', (error) => {
    expect(isFatalAgentInitializationError(error)).toBe(true);
    expect(isFatalAgentInitializationError(error, { allowExpectedMCPFallback: true })).toBe(true);
  });

  it('never leaves out an agent because what it is bound to was refused', () => {
    expect(
      isFatalAgentInitializationError(new SdkAgentRuntimeError('sdk_runtime_unavailable')),
    ).toBe(true);
  });

  it('propagates cancellation even when optional MCP fallback is allowed', () => {
    const abort = new DOMException('Stopped', 'AbortError');
    const controller = new AbortController();
    expect(isFatalAgentInitializationError(abort, { signal: controller.signal })).toBe(false);
    controller.abort(abort);
    expect(
      isFatalAgentInitializationError(abort, {
        allowExpectedMCPFallback: true,
        signal: controller.signal,
      }),
    ).toBe(true);
  });
  it.each(
    [
      ErrorTypes.RESOURCE_RECOVERY_REQUIRED,
      ErrorTypes.STATEFUL_CODE_ENVIRONMENT_NOT_ALLOWED,
      ErrorTypes.CODE_WORKSPACE_UNAVAILABLE,
      ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
      AGENT_ATTACHMENT_LIMIT_EXCEEDED,
      AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
    ].filter((code): code is string => typeof code === 'string'),
  )('classifies %s as fatal', (code) => {
    expect(isFatalAgentInitializationError({ code })).toBe(true);
  });

  it('allows skill-added MCP tools to fall back while keeping resource recovery fatal', () => {
    const options = { allowExpectedMCPFallback: true };
    expect(
      isFatalAgentInitializationError({ code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE }, options),
    ).toBe(false);
    expect(
      isFatalAgentInitializationError({ code: ErrorTypes.RESOURCE_RECOVERY_REQUIRED }, options),
    ).toBe(true);
  });

  it.each([undefined, null, new Error('optional tool failed'), { code: 'OPTIONAL_TOOL_FAILED' }])(
    'keeps non-fatal failures eligible for legacy soft handling',
    (error) => {
      expect(isFatalAgentInitializationError(error)).toBe(false);
    },
  );

  it('does not classify a missing code as fatal when an enum member is unavailable', () => {
    expect(isFatalAgentInitializationError(new Error('ordinary failure'))).toBe(false);
  });
});

describe('LangChain provider error text', () => {
  /** The exact tail `addLangChainErrorFields` appends to `error.message`. */
  const troubleshooting = (code: string) =>
    `\n\nTroubleshooting URL: https://docs.langchain.com/oss/javascript/langchain/errors/${code}/\n`;

  describe('getLangChainErrorCode', () => {
    it('prefers the field LangChain stamps on the error', () => {
      const error = Object.assign(new Error('429 budget exceeded'), {
        lc_error_code: 'MODEL_RATE_LIMIT',
      });
      expect(getLangChainErrorCode(error)).toBe('MODEL_RATE_LIMIT');
    });

    it('recovers the code from the message when the field did not survive', () => {
      const error = new Error(`404 page not found${troubleshooting('MODEL_NOT_FOUND')}`);
      expect(getLangChainErrorCode(error)).toBe('MODEL_NOT_FOUND');
    });

    it.each([undefined, null, 'plain text', new Error('429 Too Many Requests')])(
      'returns undefined for an unclassified error',
      (error) => {
        expect(getLangChainErrorCode(error)).toBeUndefined();
      },
    );

    it('survives an error-like object whose message is not a string', () => {
      expect(getLangChainErrorCode({ message: { error: 'rate limited' } })).toBeUndefined();
    });
  });

  describe('resolveLangChainError', () => {
    it.each([
      ['MODEL_RATE_LIMIT', ErrorTypes.MODEL_RATE_LIMIT],
      ['MODEL_NOT_FOUND', ErrorTypes.MODEL_NOT_FOUND],
    ])('maps %s to the typed payload the client localizes', (code, type) => {
      const error = Object.assign(new Error('failed'), { lc_error_code: code });
      expect(resolveLangChainError(error)).toBe(JSON.stringify({ type }));
    });

    it('carries the provider message as info when the caller allows it', () => {
      const error = Object.assign(
        new Error(
          `429 Budget exhausted, ask the service desk${troubleshooting('MODEL_RATE_LIMIT')}`,
        ),
        { lc_error_code: 'MODEL_RATE_LIMIT' },
      );
      expect(resolveLangChainError(error, { includeProviderMessage: true })).toBe(
        JSON.stringify({
          type: ErrorTypes.MODEL_RATE_LIMIT,
          info: 'Budget exhausted, ask the service desk',
        }),
      );
      expect(resolveLangChainError(error)).toBe(
        JSON.stringify({ type: ErrorTypes.MODEL_RATE_LIMIT }),
      );
    });

    it('applies the caller formatter and omits info that ends up empty', () => {
      const error = Object.assign(new Error('429 secret'), { lc_error_code: 'MODEL_RATE_LIMIT' });
      expect(
        resolveLangChainError(error, {
          includeProviderMessage: true,
          formatProviderMessage: (text) => text.toUpperCase(),
        }),
      ).toBe(JSON.stringify({ type: ErrorTypes.MODEL_RATE_LIMIT, info: 'SECRET' }));
      expect(
        resolveLangChainError(error, {
          includeProviderMessage: true,
          formatProviderMessage: () => ' ',
        }),
      ).toBe(JSON.stringify({ type: ErrorTypes.MODEL_RATE_LIMIT }));
      const bare = Object.assign(new Error('429 '), { lc_error_code: 'MODEL_RATE_LIMIT' });
      expect(resolveLangChainError(bare, { includeProviderMessage: true })).toBe(
        JSON.stringify({ type: ErrorTypes.MODEL_RATE_LIMIT }),
      );
    });

    it('drops the status a tagged error opens with when it carries none', () => {
      const error = Object.assign(new Error('404 The model is not served here.'), {
        lc_error_code: 'MODEL_NOT_FOUND',
      });
      expect(resolveLangChainError(error, { includeProviderMessage: true })).toBe(
        JSON.stringify({
          type: ErrorTypes.MODEL_NOT_FOUND,
          info: 'The model is not served here.',
        }),
      );
    });

    it('leaves codes without localized copy to the provider message', () => {
      const error = Object.assign(new Error('failed'), { lc_error_code: 'OUTPUT_PARSING_FAILURE' });
      expect(resolveLangChainError(error)).toBeUndefined();
    });
  });

  describe('getProviderErrorMessage', () => {
    it('reports the provider wording without the docs URL', () => {
      const error = new Error(`400 masking unavailable${troubleshooting('MODEL_NOT_FOUND')}`);
      expect(getProviderErrorMessage(error)).toBe('400 masking unavailable');
    });

    it('strips a troubleshooting suffix crossing the output boundary', () => {
      const explanation = 'x'.repeat(1990);
      const error = new Error(`${explanation}${troubleshooting('INVALID_PROMPT_INPUT')}`);
      expect(getProviderErrorMessage(error)).toBe(explanation);
    });

    it('bounds scanning before stripping a multi-megabyte suffix', () => {
      const explanation = 'x'.repeat(2000);
      const scan = jest.spyOn(String.prototype, 'indexOf');
      expect(getProviderErrorMessage(new Error(explanation + ' '.repeat(2_000_000)))).toBe(
        explanation,
      );
      expect(scan.mock.contexts.every((text) => text.length <= 2256)).toBe(true);
      scan.mockRestore();
    });

    it('bounds an unbounded provider body', () => {
      const error = new Error('x'.repeat(4096));
      expect(getProviderErrorMessage(error)).toBe('x'.repeat(2000));
    });

    it.each([
      ['a rejection thrown as a string', 'proxy refused the request', 'proxy refused the request'],
      ['an error with nothing to say', new Error('   '), undefined],
      [
        'a non-string message',
        Object.assign(new Error('replaced'), { message: { a: 1 } }),
        undefined,
      ],
      ['a non-object rejection', 42, undefined],
    ])('reads %s defensively', (_case, error, expected) => {
      expect(getProviderErrorMessage(error)).toBe(expected);
    });

    it('contains a hostile message accessor', () => {
      const error = Object.create(null, {
        message: {
          get() {
            throw new Error('hostile message getter');
          },
        },
      });
      expect(getProviderErrorMessage(error)).toBeUndefined();
    });
  });
});

describe('isStepLimitError', () => {
  it('recognizes the real error LangGraph throws when a graph runs out of supersteps', () => {
    /** Constructed exactly as `pregel/index.js` does on `loop.status === 'out_of_steps'`. */
    const thrown = new GraphRecursionError(
      'Recursion limit of 50 reached without hitting a stop condition. You can increase the limit by setting the "recursionLimit" config key.',
      { lc_error_code: 'GRAPH_RECURSION_LIMIT' },
    );

    expect(isStepLimitError(thrown)).toBe(true);
  });

  it('matches on `lc_error_code` alone, so a minified class name cannot break detection', () => {
    expect(isStepLimitError({ lc_error_code: 'GRAPH_RECURSION_LIMIT' })).toBe(true);
  });

  it('matches on `name` alone, so an error rebuilt without fields is still recognized', () => {
    expect(isStepLimitError({ name: 'GraphRecursionError' })).toBe(true);
  });

  it('unwraps a graph error rethrown inside a wrapper', () => {
    const wrapper = new Error('agent run failed', {
      cause: new Error('node failed', {
        cause: new GraphRecursionError('Recursion limit of 50 reached', {
          lc_error_code: 'GRAPH_RECURSION_LIMIT',
        }),
      }),
    });

    expect(isStepLimitError(wrapper)).toBe(true);
  });

  it('terminates on a self-referential cause chain instead of looping forever', () => {
    const looping: { name: string; cause?: unknown } = { name: 'SomeError' };
    looping.cause = looping;

    expect(isStepLimitError(looping)).toBe(false);
  });

  it('treats hostile error accessors as an ordinary failure', () => {
    const error = Object.create(null, {
      lc_error_code: {
        get() {
          throw new Error('hostile code getter');
        },
      },
      name: {
        get() {
          throw new Error('hostile name getter');
        },
      },
      cause: {
        get() {
          throw new Error('hostile cause getter');
        },
      },
    });

    expect(isStepLimitError(error)).toBe(false);
  });

  it.each([
    undefined,
    null,
    'GraphRecursionError',
    new Error('rate limited'),
    { lc_error_code: 'GRAPH_VALUE_ERROR' },
    { name: 'GraphInterrupt' },
  ])('leaves case %# on the ordinary error path', (error) => {
    expect(isStepLimitError(error)).toBe(false);
  });
});

describe('getAgentErrorMetadata', () => {
  it.each([
    ['sdk_runtime_unavailable', 503],
    ['sdk_runtime_forbidden', 403],
    ['sdk_runtime_tools_unsupported', 400],
  ] as const)('names the refusal %s, also under a content policy', (code, status) => {
    expect(getAgentErrorMetadata(new SdkAgentRuntimeError(code), true)).toEqual({ status, code });
  });

  it('keeps the code of a model-policy rejection under content protection', () => {
    expect(getAgentErrorMetadata(new AgentModelPolicyError(), true)).toMatchObject({
      status: 403,
      code: 'model_not_allowed',
    });
  });

  it.each(['model_not_allowed', 'ERR_REMOTE'])(
    'withholds provider code %s under protection',
    (code) => {
      const error = Object.assign(new Error('private provider text'), { status: 403, code });
      expect(getAgentErrorMetadata(error, true)).toEqual({ status: 403 });
    },
  );

  it.each([
    'binding_mismatch',
    'provider_missing',
    'rbac_denied',
    'blocked',
    'capped',
    'ended',
  ] as const)(
    "names a turn a subscription refused (%s) by its own code, never the grant failure's",
    (refusal) => {
      const error = new RunRefusal(refusal, 'agent_1');
      // To the run host it is a grant failure, with that failure's MCP status and HTTP status.
      expect(error.code).toMatch(/^mcp_/);
      const named = { status: error.statusCode, code: ErrorTypes.SUBSCRIPTION_RUN_REFUSED };
      expect(getAgentErrorMetadata(error)).toEqual(named);
      // One fixed word, so a content policy that withholds other codes still tells it.
      expect(getAgentErrorMetadata(error, true)).toEqual(named);
    },
  );

  it('leaves the same grant failure for a schedule or an MCP server as it was', () => {
    const error = new RunGrantPolicyError('binding_mismatch', 'server-a', 'agent_1');
    expect(error.code).toMatch(/^mcp_/);
    expect(getAgentErrorMetadata(error)).toEqual({ status: 403, code: error.code });
    expect(getAgentErrorMetadata(error, true)).toEqual({ status: 403 });
  });

  it('does not take an error that only borrows the name for a refusal', () => {
    const borrowed = Object.assign(new Error('not a refusal'), {
      name: 'RunRefusal',
      statusCode: 403,
      code: 'ERR_OTHER',
    });
    expect(getAgentErrorMetadata(borrowed)).toEqual({ status: 403, code: 'ERR_OTHER' });
    const odd = Object.assign(new Error('odd'), {
      name: 'RunRefusal',
      refusal: 'Not A Code',
      statusCode: 403,
      code: 'ERR_OTHER',
    });
    expect(getAgentErrorMetadata(odd)).toEqual({ status: 403, code: 'ERR_OTHER' });
  });

  it.each([
    [new OpenIDReauthRequiredError('Sign in again'), 401, undefined],
    [new MCPAuthenticationRejectedError('private', false), 403, 'MCP_AUTHENTICATION_REJECTED'],
    [new MCPAuthenticationRefreshError(), 503, 'MCP_AUTHENTICATION_REFRESH_FAILED'],
  ])('preserves typed MCP statusCode and code: %s', (error, status, code) => {
    expect(getAgentErrorMetadata(error)).toEqual({ status, ...(code ? { code } : {}) });
  });

  it.each([false, true])(
    'classifies OBO failure without rewriting the original error: retryable=%s',
    (retryable) => {
      const error = new OboTokenResolutionError('exchange_failed', 'Exchange failed', retryable);
      expect(getAgentErrorMetadata(error)).toEqual({
        status: retryable ? 503 : 403,
        code: retryable ? 'MCP_AUTHENTICATION_REFRESH_FAILED' : 'MCP_AUTHENTICATION_REJECTED',
        retryable,
      });
      expect(error.reason).toBe('exchange_failed');
      expect(error).not.toHaveProperty('statusCode');
    },
  );

  it('names a missing agent with its status and the code the chat route answers with', () => {
    const error = new AgentNotFoundError();

    expect(getAgentErrorMetadata(error)).toEqual({
      status: 404,
      code: ErrorTypes.AGENT_NOT_FOUND,
    });
    expect(error.message).toBe('Agent not found');
  });

  it('keeps the code of an unextracted spreadsheet refusal even under content protection', () => {
    const error = new CodeInterpreterSpreadsheetUnavailableError();

    expect(getAgentErrorMetadata(error)).toEqual({
      status: 400,
      code: ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
    });
    expect(getAgentErrorMetadata(error, true)).toEqual({
      status: 400,
      code: ErrorTypes.CODE_INTERPRETER_SPREADSHEET_UNAVAILABLE,
    });
  });

  it('preserves file ids from an attachment rejection without forwarding arbitrary details', () => {
    expect(
      getAgentErrorMetadata({
        status: 413,
        code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED',
        rejectedFileIds: ['attempted-file'],
        privateDetail: 'private',
      }),
    ).toEqual({
      status: 413,
      code: 'AGENT_ATTACHMENT_LIMIT_EXCEEDED',
      rejectedFileIds: ['attempted-file'],
    });
    expect(getAgentErrorMetadata({ code: 'OTHER', rejectedFileIds: ['private-file'] })).toEqual({
      code: 'OTHER',
    });
  });

  it('keeps status precedence and code-only provider failures', () => {
    expect(getAgentErrorMetadata({ status: 409, statusCode: 401, code: 'RUN_REPLACED' })).toEqual({
      status: 409,
      code: 'RUN_REPLACED',
    });
    expect(getAgentErrorMetadata({ code: 'ERR_REMOTE' })).toEqual({ code: 'ERR_REMOTE' });
  });

  it.each([null, 'bad', 399, 600, 401.5, NaN])('rejects invalid outward status: %s', (status) => {
    expect(getAgentErrorMetadata({ status })).toEqual({});
  });
});

type StreamEnding = 'close' | 'stall' | 'abort' | 'headers' | 'close-before-headers';

interface DyingStreamClient {
  baseURL: string;
  fetch: typeof globalThis.fetch;
  signal: AbortSignal;
}

/** Returns the real transport error from a provider failure before or after response headers. */
async function readDyingStream(
  ending: StreamEnding,
  read: (client: DyingStreamClient) => Promise<void>,
  firstEvent = 'data: {"delta":"Hel"}\n\n',
): Promise<unknown> {
  const controller = new AbortController();
  const server = createServer((_req, res) => {
    if (ending === 'headers') {
      return;
    }
    if (ending === 'close-before-headers') {
      setTimeout(() => res.socket?.destroy(), 20);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(firstEvent);
    if (ending === 'close') {
      setTimeout(() => res.socket?.destroy(), 20);
    }
    if (ending === 'abort') {
      setTimeout(() => controller.abort(), 20);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const dispatcher = new Agent({ bodyTimeout: 150, headersTimeout: 150 });
  const client: DyingStreamClient = {
    baseURL: `http://127.0.0.1:${port}/v1`,
    signal: controller.signal,
    fetch: ((input: string, init?: object) =>
      fetch(input, { ...init, dispatcher })) as unknown as typeof globalThis.fetch,
  };
  try {
    await read(client);
    return undefined;
  } catch (error) {
    return error;
  } finally {
    await dispatcher.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const readRawBody = async ({ baseURL, fetch: read, signal }: DyingStreamClient) => {
  const response = await read(baseURL, { signal });
  await response.text();
};

const CHAT_COMPLETION_EVENT = `data: ${JSON.stringify({
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'test-model',
  choices: [{ index: 0, delta: { role: 'assistant', content: 'Hel' }, finish_reason: null }],
})}\n\n`;

const RESPONSES_EVENT = `event: response.output_text.delta\ndata: ${JSON.stringify({
  type: 'response.output_text.delta',
  item_id: 'msg_1',
  output_index: 0,
  content_index: 0,
  delta: 'Hel',
  sequence_number: 1,
})}\n\n`;

function streamThroughChatOpenAI(
  useResponsesApi: boolean,
  modelCallback?: ModelErrorTrackerCallback,
) {
  return async ({ baseURL, fetch: read, signal }: DyingStreamClient) => {
    const model = new ChatOpenAI({
      apiKey: 'test-key',
      model: 'test-model',
      streaming: true,
      useResponsesApi,
      maxRetries: 0,
      ...(modelCallback != null ? { callbacks: [modelCallback] } : {}),
      configuration: { baseURL, fetch: read },
    } as never);
    for await (const _chunk of await model.stream('hi', { signal })) {
      /* drain */
    }
  };
}

describe('model stream failures', () => {
  it('classifies a provider closing the connection mid-stream', async () => {
    const error = await readDyingStream('close', readRawBody);

    expect(error).toBeInstanceOf(TypeError);
    expect(getModelStreamFailure(error)).toBe('closed');
    expect(resolveModelStreamError(error)).toBe(
      'The model provider closed the connection before the response finished. Try again.\n' +
        JSON.stringify({ type: ErrorTypes.MODEL_STREAM_CLOSED }),
    );
  });

  it('classifies a provider that goes silent past the body timeout', async () => {
    const error = await readDyingStream('stall', readRawBody);

    expect(error).toBeInstanceOf(TypeError);
    expect(getModelStreamFailure(error)).toBe('stalled');
    expect(resolveModelStreamError(error)).toBe(
      'The model provider stopped sending the response, and the request timed out. Try again.\n' +
        JSON.stringify({ type: ErrorTypes.MODEL_STREAM_STALLED }),
    );
  });

  it('still classifies the transport failure when an outer layer rethrows it', async () => {
    const error = await readDyingStream('stall', readRawBody);

    expect(getModelStreamFailure(new Error('graph failed', { cause: error }))).toBe('stalled');
  });

  it('prefers a body timeout over a socket error found earlier in the cause chain', () => {
    const socket = new TypeError('terminated', {
      cause: new errors.SocketError('other side closed'),
    });
    const timeout = Object.assign(new errors.BodyTimeoutError(), { cause: socket });

    expect(getModelStreamFailure(new Error('graph failed', { cause: timeout }))).toBe('stalled');
  });

  it('leaves a cancelled stream to the cancellation path', async () => {
    const error = await readDyingStream('abort', readRawBody);

    expect(error).toBeDefined();
    expect(getModelStreamFailure(error)).toBeUndefined();
  });

  it.each([
    ['Chat Completions', false, CHAT_COMPLETION_EVENT],
    ['Responses', true, RESPONSES_EVENT],
  ])(
    'tracks and classifies a real %s model stream for each ending',
    async (_api, responses, event) => {
      const observer = createTerminalRunErrorObserver({
        logger: { error: jest.fn() },
        source: '[Agent API]',
      });
      const read = streamThroughChatOpenAI(responses, observer.modelCallback);
      const closed = await readDyingStream('close', read, event);
      const stalled = await readDyingStream('stall', read, event);
      const aborted = await readDyingStream('abort', read, event);

      expect(getModelStreamFailure(closed)).toBe('closed');
      expect(observer.getUserFacingError(closed, () => 'untracked')).toBe(
        resolveModelStreamError(closed),
      );
      expect(getModelStreamFailure(stalled)).toBe('stalled');
      expect(observer.getUserFacingError(stalled, () => 'untracked')).toBe(
        resolveModelStreamError(stalled),
      );
      expect(aborted).toBeDefined();
      expect(getModelStreamFailure(aborted)).toBeUndefined();
    },
  );

  it.each([
    ['waiting for headers', 'headers'],
    ['a socket closing before headers', 'close-before-headers'],
  ] as const)('does not mistake %s for a failed response body', async (_label, ending) => {
    const raw = await readDyingStream(ending, readRawBody);
    expect(raw).toBeDefined();
    expect(getModelStreamFailure(raw)).toBeUndefined();

    for (const responses of [false, true]) {
      const modelError = await readDyingStream(ending, streamThroughChatOpenAI(responses));
      expect(modelError).toBeDefined();
      expect(getModelStreamFailure(modelError)).toBeUndefined();
    }
  });

  it.each([
    ['a provider rejection', Object.assign(new Error('500 upstream failed'), { status: 500 })],
    ['prose that happens to say terminated', new Error('terminated')],
    ['a bare terminated TypeError', new TypeError('terminated')],
    ['a socket error before body streaming', new errors.SocketError('other side closed')],
    [
      'a socket close wrapped by a pre-response fetch failure',
      new TypeError('fetch failed', { cause: new errors.SocketError('other side closed') }),
    ],
    [
      'a header timeout',
      new TypeError('fetch failed', { cause: new errors.HeadersTimeoutError() }),
    ],
    ['a non-error value', 'terminated'],
    ['nothing', undefined],
  ])('does not classify %s', (_label, error) => {
    expect(getModelStreamFailure(error)).toBeUndefined();
    expect(resolveModelStreamError(error)).toBeUndefined();
  });

  it('reads the cause chain without trusting hostile accessors', () => {
    const hostile = Object.defineProperty(
      new TypeError('terminated', { cause: new errors.BodyTimeoutError() }),
      'code',
      {
        get() {
          throw new Error('accessor exploded');
        },
      },
    );

    expect(getModelStreamFailure(hostile)).toBe('stalled');
  });
});

describe('summarizeValidationIssues', () => {
  it('keeps each code and a string top-level field, and nothing an issue quotes', () => {
    const marker = 'submitted-text-marker';
    const result = z
      .object({
        name: z.string(),
        tool_options: z.record(z.string(), z.object({ enabled: z.boolean() })),
        graph: z.string().refine(() => false, { message: `Graph "${marker}" is invalid` }),
      })
      .safeParse({ name: 42, tool_options: { [marker]: { enabled: marker } }, graph: marker });
    expect(result.success).toBe(false);
    if (result.success) return;

    const summary = summarizeValidationIssues(result.error.issues);

    expect(summary).toEqual([
      { code: 'invalid_type', field: 'name' },
      { code: 'invalid_type', field: 'tool_options' },
      { code: 'custom', field: 'graph' },
    ]);
    expect(JSON.stringify(summary)).not.toContain(marker);
  });

  it('omits the field when the first path segment is not a string', () => {
    const result = z.array(z.string()).safeParse([1]);
    expect(result.success).toBe(false);
    if (result.success) return;

    expect(summarizeValidationIssues(result.error.issues)).toEqual([{ code: 'invalid_type' }]);
  });
});

describe('getSafeAgentHandlerErrorResponse', () => {
  it('allows recognized domain errors and hides arbitrary conflict, validation, or 5xx diagnostics', () => {
    const conflict = Object.assign(new Error('Agent was modified; reload'), {
      name: 'AgentRevisionConflictError',
      statusCode: 409,
    });
    expect(getSafeAgentHandlerErrorResponse(conflict, 'Failed')).toEqual({
      status: 409,
      body: { error: 'Agent was modified; reload' },
    });

    const unapprovedConflict = Object.assign(new Error('mongo replica secret'), {
      statusCode: 409,
    });
    expect(getSafeAgentHandlerErrorResponse(unapprovedConflict, 'Failed')).toEqual({
      status: 500,
      body: { error: 'Failed' },
    });

    const tooLarge = Object.assign(new Error('Agent passes size limit'), {
      name: 'AgentDocumentTooLargeError',
      statusCode: 413,
    });
    expect(
      getSafeAgentHandlerErrorResponse(tooLarge, 'Failed', { allowDocumentTooLarge: true }),
    ).toEqual({
      status: 413,
      body: { error: 'Agent passes size limit' },
    });
    expect(getSafeAgentHandlerErrorResponse(tooLarge, 'Failed')).toEqual({
      status: 500,
      body: { error: 'Failed' },
    });

    let approvedSdkError: unknown;
    try {
      applySdkAgentBindingWrite({}, { id: 'missing', protocolVersion: 1 }, undefined, 'ADMIN');
    } catch (error) {
      approvedSdkError = error;
    }
    expect(getSafeAgentHandlerErrorResponse(approvedSdkError, 'Failed')).toEqual({
      status: 400,
      body: { error: SDK_AGENT_RUNTIME_UNAVAILABLE_MESSAGE },
    });

    const leakySdkError = new z.ZodError([
      { code: 'custom', path: ['sdk_runtime'], message: 'raw secret token in payload' },
    ]);
    expect(getSafeAgentHandlerErrorResponse(leakySdkError, 'Failed')).toEqual({
      status: 400,
      body: { error: 'Failed' },
    });
  });
});
