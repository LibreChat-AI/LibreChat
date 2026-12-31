import { errors } from 'undici';
import { ProviderTextProtectionError } from '@librechat/agents';
import {
  ErrorTypes,
  ViolationTypes,
  DEFAULT_MAX_PROVIDER_ERROR_CHARS,
} from 'librechat-data-provider';
import {
  getUpstreamModelErrorMetadata,
  getUserFacingRequestError,
  getUserFacingGenerationError,
  createTerminalRunErrorObserver,
} from './terminal';
import { ContentFilterError } from '../../middleware/contentFilter';
import { RunGrantPolicyError } from '../authority/policy';
import { validateEndpointURL } from '~/auth/domain';
import { SdkAgentRuntimeError } from '../sdk';
import { getHostErrorMessage } from './host';
import { A2ARunError } from '../a2a/errors';

describe('terminal agent-run error logging', () => {
  it('logs stable upstream metadata and deterministic trace correlation', () => {
    const logger = { error: jest.fn() };
    const privateValue = 'PRIVATE-PROVIDER-CONTENT';
    const providerError = Object.assign(new Error(`Provider echoed ${privateValue}`), {
      name: 'InternalServerException',
      code: 'InternalServerException',
      response: {
        status: 500,
        headers: { authorization: privateValue },
        data: { prompt: privateValue },
      },
    });
    const observer = createTerminalRunErrorObserver({
      logger,
      responseMessageId: '78847296-b174-4127-a342-78efa427d4a5',
      source: '[Agent API]',
      protectionEnabled: true,
    });
    observer.modelCallback.handleLLMError(providerError);

    observer.log(new Error('graph failed', { cause: providerError }));

    expect(
      observer.getUserFacingError(
        new Error('graph failed', { cause: providerError }),
        () => 'fallback',
      ),
    ).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({ type: 'upstream_model_error', status: 500 }),
    );

    expect(logger.error).toHaveBeenCalledWith('[Agent API] Upstream model error', {
      type: 'Error',
      status: 500,
      errorCode: 'UPSTREAM_MODEL_ERROR',
      errorOrigin: 'model_provider',
      errorType: '500',
      traceId: '3a90048362ec9a2e717c6b77769b9a54',
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain(privateValue);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('InternalServerException');
  });

  /** The rejection a gateway or privacy proxy answers with is only stated in its own message. */
  it('carries the provider explanation for an unclassified upstream failure', () => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const providerError = Object.assign(
      new Error('400 Request rejected: this prompt cannot be masked safely'),
      { status: 400 },
    );
    observer.modelCallback.handleLLMError(providerError);

    expect(
      observer.getUserFacingError(
        new Error('graph failed', { cause: providerError }),
        () => 'fallback',
      ),
    ).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({
          type: 'upstream_model_error',
          status: 400,
          message: 'Request rejected: this prompt cannot be masked safely',
        }),
    );
  });

  /** A provider error rethrown without its own text: the terminal error carries the wording. */
  it('falls back to the terminal error wording when the tracked failure has none', () => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const providerError = Object.assign(new Error(''), { status: 502 });
    observer.modelCallback.handleLLMError(providerError);

    expect(
      observer.getUserFacingError(
        new Error('Bad gateway from proxy', { cause: providerError }),
        () => 'fallback',
      ),
    ).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({
          type: 'upstream_model_error',
          status: 502,
          message: 'Bad gateway from proxy',
        }),
    );
  });

  it.each([true, undefined])(
    'withholds provider text when protection is %s',
    (protectionEnabled) => {
      const observer = createTerminalRunErrorObserver({
        logger: { error: jest.fn() },
        source: '[Agent API]',
        protectionEnabled,
      });
      const privateValue = 'PRIVATE-SUBMITTED-CONTENT';
      const providerError = Object.assign(new Error(`400 rejected: ${privateValue}`), {
        status: 400,
      });
      observer.modelCallback.handleLLMError(providerError);

      const userFacingError = observer.getUserFacingError(
        new Error('graph failed', { cause: providerError }),
        () => 'fallback',
      );

      expect(userFacingError).toBe(
        'The model provider could not complete this request.\n' +
          JSON.stringify({ type: 'upstream_model_error', status: 400 }),
      );
      expect(userFacingError).not.toContain(privateValue);
    },
  );

  it.each([0, 32, 3000])('retains at most the configured %i characters', (limit) => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: false,
      maxProviderErrorChars: limit,
    });
    const error = new Error('x'.repeat(4096));
    observer.modelCallback.handleLLMError(error);
    expect(observer.getUserFacingError(error, () => 'fallback')).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({
          type: 'upstream_model_error',
          ...(limit > 0 ? { message: 'x'.repeat(limit) } : {}),
        }),
    );
  });

  it('keeps unrelated terminal failures on the generic safe path', () => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      responseMessageId: 'response-123',
      source: '[Agent API]',
      protectionEnabled: false,
    });
    observer.modelCallback.handleLLMError(new Error('recovered model attempt'));

    observer.log(new Error('checkpoint failed'));

    const fallback = jest.fn(() => 'fallback');
    expect(observer.getUserFacingError(new Error('checkpoint failed'), fallback)).toBe('fallback');
    expect(fallback).toHaveBeenCalledTimes(1);

    expect(logger.error).toHaveBeenCalledWith('[Agent API] Error:', { type: 'Error' });
  });

  it('does not log a tracked client cancellation as an upstream failure', () => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const controller = new AbortController();
    const abortError = Object.assign(new Error('request aborted'), { name: 'AbortError' });
    observer.modelCallback.handleLLMError(abortError);
    controller.abort();

    observer.log(abortError, controller.signal);

    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps provider AbortErrors observable while the run signal is live', () => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const abortError = Object.assign(new Error('provider aborted'), { name: 'AbortError' });
    observer.modelCallback.handleLLMError(abortError);

    observer.log(abortError, new AbortController().signal);

    expect(logger.error).toHaveBeenCalledWith(
      '[Agent API] Upstream model error',
      expect.objectContaining({ errorCode: 'UPSTREAM_MODEL_ERROR' }),
    );
  });

  it('keeps real provider failures observable when Stop wins the same-tick race', () => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const controller = new AbortController();
    const providerError = new Error('provider failed');
    observer.modelCallback.handleLLMError(providerError);
    controller.abort();

    observer.log(providerError, controller.signal);

    expect(logger.error).toHaveBeenCalledWith(
      '[Agent API] Upstream model error',
      expect.objectContaining({ errorCode: 'UPSTREAM_MODEL_ERROR' }),
    );
  });

  it.each([
    [
      'stalled',
      new errors.BodyTimeoutError(),
      'model_stream_stalled',
      'The model provider stopped sending the response, and the request timed out. Try again.',
    ],
    [
      'closed',
      new errors.SocketError('other side closed'),
      'model_stream_closed',
      'The model provider closed the connection before the response finished. Try again.',
    ],
  ])(
    'names a %s model stream instead of the bare transport error',
    (failure, cause, type, prose) => {
      const logger = { error: jest.fn() };
      const observer = createTerminalRunErrorObserver({
        logger,
        source: '[Agent API]',
        protectionEnabled: false,
      });
      const transportError = new TypeError('terminated', { cause });
      observer.modelCallback.handleLLMError(transportError);
      const terminalError = new Error('graph failed', { cause: transportError });

      expect(observer.getUserFacingError(terminalError, () => 'fallback')).toBe(
        `${prose}\n${JSON.stringify({ type })}`,
      );
      observer.log(terminalError);
      expect(logger.error).toHaveBeenCalledWith(
        '[Agent API] Upstream model error',
        expect.objectContaining({ errorType: `stream_${failure}` }),
      );
    },
  );

  it.each([
    ['a response header timeout', new errors.HeadersTimeoutError()],
    ['a pre-response socket close', new errors.SocketError('other side closed')],
  ])('keeps %s on the generic upstream path', (_label, cause) => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: true,
    });
    const transportError = new TypeError('fetch failed', { cause });
    observer.modelCallback.handleLLMError(transportError);

    expect(observer.getUserFacingError(transportError, () => 'fallback')).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({ type: 'upstream_model_error' }),
    );
    observer.log(transportError);
    expect(logger.error).toHaveBeenCalledWith(
      '[Agent API] Upstream model error',
      expect.objectContaining({ errorType: '_OTHER' }),
    );
  });

  /** A parser reading `parts` off a Vertex candidate that omitted them, as in #18910. */
  const parserFault = () => new TypeError("Cannot read properties of undefined (reading 'length')");

  it('logs our own runtime fault as a host failure with its call sites and no message', () => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      responseMessageId: '78847296-b174-4127-a342-78efa427d4a5',
      source: '[Agent API]',
      protectionEnabled: true,
    });
    const fault = parserFault();
    observer.modelCallback.handleLLMError(fault);

    observer.log(new Error('graph failed', { cause: fault }));

    expect(logger.error).toHaveBeenCalledTimes(1);
    const [message, metadata] = logger.error.mock.calls[0];
    expect(message).toBe('[Agent API] Model call failed in host code');
    expect(metadata).toEqual({
      type: 'Error',
      errorCode: 'MODEL_CALL_INTERNAL_ERROR',
      errorOrigin: 'host',
      errorType: 'TypeError',
      frames: expect.any(Array),
      traceId: expect.any(String),
    });
    expect(metadata.frames.length).toBeGreaterThan(0);
    expect(metadata.frames.every((frame: string) => frame.startsWith('at '))).toBe(true);
    expect(metadata.frames[0]).toContain('terminal.spec.ts');
    expect(JSON.stringify(metadata)).not.toContain('reading');
  });

  it('keeps a value the fault message quotes out of its logged frames', () => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: true,
    });
    const fault = new TypeError(
      "Cannot create property 'x' on string 'PRIVATE-VALUE\n    at forged (private.js:1:1)'",
    );
    observer.modelCallback.handleLLMError(fault);

    observer.log(fault);

    const [, metadata] = logger.error.mock.calls[0];
    expect(metadata.errorCode).toBe('MODEL_CALL_INTERNAL_ERROR');
    expect(JSON.stringify(metadata)).not.toMatch(/PRIVATE-VALUE|forged/);
    expect(metadata.frames[0]).toContain('terminal.spec.ts');
  });

  it('logs no frames from a stack that was rewritten', () => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: true,
    });
    const fault = parserFault();
    fault.stack = 'PRIVATE-VALUE\n    at forged (private.js:1:1)';
    observer.modelCallback.handleLLMError(fault);

    observer.log(fault);

    const [, metadata] = logger.error.mock.calls[0];
    expect(metadata).toMatchObject({ errorCode: 'MODEL_CALL_INTERNAL_ERROR', frames: [] });
  });

  it.each([
    ['a runtime fault with a status', () => Object.assign(parserFault(), { status: 500 }), '500'],
    [
      'a transport failure',
      () => new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }),
      '_OTHER',
    ],
  ])('still logs %s as an upstream model error', (_label, make, errorType) => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: true,
    });
    const failure = make();
    observer.modelCallback.handleLLMError(failure);

    observer.log(failure);

    expect(logger.error).toHaveBeenCalledWith(
      '[Agent API] Upstream model error',
      expect.objectContaining({ errorCode: 'UPSTREAM_MODEL_ERROR', errorType }),
    );
  });

  it.each([
    [true, { type: 'upstream_model_error', internal: true }],
    [
      false,
      {
        type: 'upstream_model_error',
        internal: true,
        message: "Cannot read properties of undefined (reading 'length')",
      },
    ],
  ])('marks our own runtime fault internal with protection=%s', (protectionEnabled, payload) => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled,
    });
    const fault = parserFault();
    observer.modelCallback.handleLLMError(fault);

    expect(observer.getUserFacingError(fault, () => 'fallback')).toBe(
      'The model provider could not complete this request.\n' + JSON.stringify(payload),
    );
  });

  it.each([
    ['a RangeError', new RangeError('Invalid array length'), { internal: true }],
    [
      'a runtime fault with a status',
      Object.assign(parserFault(), { status: 500 }),
      { status: 500 },
    ],
    ['a bare terminated TypeError', new TypeError('terminated'), {}],
    [
      'a connect failure coded in its cause',
      new TypeError('connect failed', { cause: { code: 'ECONNREFUSED' } }),
      {},
    ],
    [
      'an AWS SDK rejection without a status',
      Object.assign(new Error('Duplicate document names'), {
        name: 'ValidationException',
        $metadata: { httpStatusCode: 400 },
      }),
      {},
    ],
    ['a plain provider error', new Error('Something failed upstream'), {}],
  ])('classifies %s', (_label, failure, fields) => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: true,
    });
    observer.modelCallback.handleLLMError(failure);

    expect(observer.getUserFacingError(failure, () => 'fallback')).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({ type: 'upstream_model_error', ...fields }),
    );
  });

  it.each([
    [200, 'stream_stalled', 'model_stream_stalled'],
    [502, '502', 'upstream_model_error'],
  ])('keeps HTTP %i and a body timeout in their correct categories', (status, errorType, type) => {
    const logger = { error: jest.fn() };
    const observer = createTerminalRunErrorObserver({
      logger,
      source: '[Agent API]',
      protectionEnabled: true,
    });
    const failure = Object.assign(
      new TypeError('terminated', { cause: new errors.BodyTimeoutError() }),
      { response: { status } },
    );
    observer.modelCallback.handleLLMError(failure);

    const userError = observer.getUserFacingError(failure, () => 'fallback');
    expect(userError).toContain(JSON.stringify({ type, ...(status >= 400 ? { status } : {}) }));
    expect(userError).not.toContain('terminated');
    observer.log(failure);
    expect(logger.error).toHaveBeenCalledWith(
      '[Agent API] Upstream model error',
      expect.objectContaining({ errorType, status }),
    );
  });

  it('keeps an untracked transport failure off the upstream model path', () => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const transportError = new TypeError('terminated', { cause: new errors.BodyTimeoutError() });

    expect(observer.getUserFacingError(transportError, () => 'fallback')).toBe('fallback');
  });

  it('preserves a more specific localized model classification', () => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const providerError = new TypeError('terminated', { cause: new errors.BodyTimeoutError() });
    const terminalError = Object.assign(new Error('rate limited', { cause: providerError }), {
      lc_error_code: 'MODEL_RATE_LIMIT',
    });
    observer.modelCallback.handleLLMError(providerError);

    expect(observer.getUserFacingError(terminalError, () => 'fallback')).toBe(
      JSON.stringify({ type: 'model_rate_limit', info: 'rate limited' }),
    );
  });

  it('withholds the provider message of a classified failure under protection', () => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: true,
    });
    const providerError = Object.assign(new Error('429 PRIVATE-DETAIL'), {
      lc_error_code: 'MODEL_RATE_LIMIT',
    });
    observer.modelCallback.handleLLMError(providerError);

    expect(observer.getUserFacingError(providerError, () => 'fallback')).toBe(
      JSON.stringify({ type: 'model_rate_limit' }),
    );
  });

  it('contains hostile provider accessors while building the safe fallback', () => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: false,
    });
    const providerError = Object.create(null, {
      lc_error_code: {
        get() {
          throw new Error('hostile code getter');
        },
      },
      message: {
        get() {
          throw new Error('hostile message getter');
        },
      },
    });
    observer.modelCallback.handleLLMError(providerError);

    const fallback = jest.fn(() => {
      throw new Error('unsafe legacy fallback was evaluated');
    });

    expect(observer.getUserFacingError(providerError, fallback)).toBe(
      'The model provider could not complete this request.\n' +
        JSON.stringify({ type: 'upstream_model_error' }),
    );
    expect(fallback).not.toHaveBeenCalled();
  });

  it('uses a bounded fallback type and omits unavailable trace correlation', () => {
    expect(getUpstreamModelErrorMetadata(new Error('provider failed'))).toEqual({
      type: 'Error',
      errorCode: 'UPSTREAM_MODEL_ERROR',
      errorOrigin: 'model_provider',
      errorType: '_OTHER',
    });
  });
});

describe('getUserFacingGenerationError', () => {
  /** A fallback is this host's own sentence, so it carries the mark that names no provider. */
  const own = (message: string) => JSON.stringify({ type: 'host_error', message });
  const protectedConfig = {
    filters: {
      messages: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE' }],
        },
      },
    },
  };

  it('replaces a raw exception message with the fallback while a content policy is active', () => {
    const error = new Error('400 Bad Request: prompt "PRIVATE-PROMPT" was rejected');
    expect(getUserFacingGenerationError(error, protectedConfig, 'Generation failed')).toBe(
      own('Generation failed'),
    );
  });

  it('keeps the message with URLs redacted when no content policy is active', () => {
    const error = new Error('request to https://api.example.test/?api_key=secret-key failed');
    expect(getUserFacingGenerationError(error, {}, 'Generation failed')).toBe(
      'request to https://api.example.test/[redacted] failed',
    );
    expect(getUserFacingGenerationError(new Error('  '), undefined, 'Generation failed')).toBe(
      own('Generation failed'),
    );
    expect(getUserFacingGenerationError('PRIVATE-STRING', undefined, 'Generation failed')).toBe(
      own('Generation failed'),
    );
  });

  it.each([
    ['an sk- key', 'Incorrect API key provided: sk-proj-PRIVATEKEY123', 'PRIVATEKEY123'],
    ['an x-api-key header', 'upstream rejected x-api-key: PRIVATEHEADER123', 'PRIVATEHEADER123'],
    [
      'a JWT',
      'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJQUklWQVRFIn0.PRIVATESIG123 expired',
      'PRIVATESIG123',
    ],
    ['an Authorization header', 'sent Authorization: Basic PRIVATEAUTH123', 'PRIVATEAUTH123'],
    ['an email address', 'no account for private.user@example.com', 'private.user@example.com'],
  ])('never returns %s without a content policy', (_label, message, secret) => {
    const text = getUserFacingGenerationError(new Error(message), {}, 'Generation failed');
    expect(text).not.toContain(secret);
    expect(text).not.toBe('Generation failed');
  });

  it('answers every refused base URL of a user alike, in the chat and the agents API', async () => {
    const urls = ['http://10.0.0.5:11434/v1', 'https://unknown.invalid/v1', 'not-a-url'];
    const errors = await Promise.all(
      urls.map((url) => validateEndpointURL(url, 'Mine').catch((error: unknown) => error)),
    );
    const type = ErrorTypes.INVALID_BASE_URL;
    for (const error of errors) {
      expect(JSON.parse(getUserFacingGenerationError(error, {}, 'x'))).toEqual({
        type,
        message: 'The base URL for Mine cannot be used.',
      });
      expect(getHostErrorMessage(error)).toBe(JSON.stringify({ type }));
    }
  });

  it('keeps a typed payload the client maps to localized copy under protection', () => {
    const typed = JSON.stringify({ type: ErrorTypes.NO_USER_KEY });
    const violation = JSON.stringify({ type: ViolationTypes.TOKEN_BALANCE, balance: 0 });
    expect(getUserFacingGenerationError(new Error(typed), protectedConfig, 'x')).toBe(typed);
    expect(getUserFacingGenerationError(new Error(violation), protectedConfig, 'x')).toBe(
      violation,
    );
  });

  it('keeps only the code and numeric fields of a typed payload under a content policy', () => {
    const typed = JSON.stringify({
      type: ViolationTypes.TOKEN_BALANCE,
      balance: 0,
      tokenCost: 120,
      message: 'PRIVATE-PROMPT',
      prompt: 'PRIVATE-FIELD',
      nested: { value: 'PRIVATE-NESTED' },
    });
    const text = getUserFacingGenerationError(new Error(typed), protectedConfig, 'x');
    expect(JSON.parse(text)).toEqual({
      type: ViolationTypes.TOKEN_BALANCE,
      balance: 0,
      tokenCost: 120,
    });
  });

  it('redacts credentials in a typed payload without a content policy', () => {
    const typed = JSON.stringify({ type: ErrorTypes.INVALID_REQUEST, info: 'key sk-PRIVATEKEY99' });
    const text = getUserFacingGenerationError(new Error(typed), {}, 'x');
    expect(JSON.parse(text).type).toBe(ErrorTypes.INVALID_REQUEST);
    expect(text).not.toContain('PRIVATEKEY99');
  });

  it('treats JSON with an unknown type as an ordinary message', () => {
    const untyped = JSON.stringify({ type: 'PRIVATE-TYPE', prompt: 'PRIVATE-PROMPT' });
    expect(getUserFacingGenerationError(new Error(untyped), protectedConfig, 'fallback')).toBe(
      own('fallback'),
    );
    expect(getUserFacingGenerationError(new Error('[1,2]'), protectedConfig, 'fallback')).toBe(
      own('fallback'),
    );
    expect(getUserFacingGenerationError(new Error('{not json'), protectedConfig, 'fallback')).toBe(
      own('fallback'),
    );
  });

  it('classifies a LangChain-coded provider failure under protection', () => {
    const error = Object.assign(new Error('rate limited PRIVATE-DETAIL'), {
      lc_error_code: 'MODEL_RATE_LIMIT',
    });
    expect(getUserFacingGenerationError(error, protectedConfig, 'Generation failed')).toBe(
      JSON.stringify({ type: ErrorTypes.MODEL_RATE_LIMIT }),
    );
  });

  it('keeps the redacted provider message of a classified failure without protection', () => {
    const error = Object.assign(
      new Error('429 Budget exhausted for user@example.com, ask the service desk'),
      { lc_error_code: 'MODEL_RATE_LIMIT' },
    );
    const payload = JSON.parse(getUserFacingGenerationError(error, {}, 'Generation failed'));
    expect(payload.type).toBe(ErrorTypes.MODEL_RATE_LIMIT);
    expect(payload.info).toContain('Budget exhausted for');
    expect(payload.info).not.toContain('user@example.com');

    const limited = JSON.parse(
      getUserFacingGenerationError(
        error,
        { endpoints: { agents: { maxProviderErrorChars: 12 } } },
        'Generation failed',
      ),
    );
    expect(limited.info).toBe('Budget exhau');

    const address = Object.assign(new Error('429 Budget exhausted for alice.secret@example.com'), {
      lc_error_code: 'MODEL_RATE_LIMIT',
    });
    const cut = JSON.parse(
      getUserFacingGenerationError(
        address,
        { endpoints: { agents: { maxProviderErrorChars: 33 } } },
        'Generation failed',
      ),
    );
    expect(cut.info).not.toContain('alice');
    expect(cut.info).toMatch(/^Budget exhausted for/);

    expect(
      getUserFacingGenerationError(
        error,
        { endpoints: { agents: { maxProviderErrorChars: 0 } } },
        'Generation failed',
      ),
    ).toBe(JSON.stringify({ type: ErrorTypes.MODEL_RATE_LIMIT }));
  });

  it('keeps what a content filter found next to its sentence under protection', () => {
    const error = new ContentFilterError({
      detectorId: 'pii-pattern',
      ruleId: 'bearer_header',
      label: 'Bearer token',
      source: 'file',
      field: 'content',
      provenance: 'tool',
      fragmentId: 'generated-file',
      fragmentPath: '/content',
    });
    const text = getUserFacingGenerationError(
      new Error('wrapped', { cause: error }),
      protectedConfig,
      'x',
    );
    expect(JSON.parse(text)).toEqual({
      error: 'content_filter_block',
      message: 'Submitted content contains a Bearer token. Remove it and try again.',
      source: 'file',
      field: 'content',
      rule: 'bearer_header',
      started: true,
    });
  });
});

it('preserves the assistant policy decision when the model boundary observed it', () => {
  const logger = { error: jest.fn() };
  const observer = createTerminalRunErrorObserver({
    logger,
    source: 'test',
    protectionEnabled: true,
  });
  const failure = new ProviderTextProtectionError('blocked');
  observer.modelCallback.handleLLMError(failure);
  const error = new Error('test wrapper', { cause: failure });
  expect(observer.getUserFacingError(error, () => 'fallback')).toBe(
    '{"type":"assistant_output_withheld"}',
  );
  observer.log(error);
  expect(logger.error).not.toHaveBeenCalledWith(
    expect.stringContaining('Upstream model error'),
    expect.anything(),
  );
});

describe('what a cut-off tool call spent on thinking', () => {
  const error = Object.assign(new Error('truncated'), { name: 'OutputTruncationError' });
  const call = (reasoning?: number, stop = 'length', output = 32000) => ({
    generations: [
      [
        {
          message: {
            tool_calls: [{ name: 'bash_tool' }],
            response_metadata: { finish_reason: stop },
            usage_metadata: {
              input_tokens: 10,
              output_tokens: output,
              total_tokens: 10 + output,
              ...(reasoning != null && { output_token_details: { reasoning } }),
            },
          },
        },
      ],
    ],
  });
  const share = { reasoningTokens: 31744, outputTokens: 32000 };
  it.each<[string, ReturnType<typeof call>[], object]>([
    ['is said when one call was cut off', [call(5, 'stop'), call(31744)], share],
    ['is left out when it is not reported', [call()], {}],
    ['is left out when nothing went into it', [call(0)], {}],
    ['is left out when it cannot be part of what was written', [call(31744, 'length', 100)], {}],
    ['is left out when two calls were cut off', [call(31744), call(100)], {}],
    ['is left out for a call that ended by itself', [call(31744, 'tool_calls')], {}],
  ])('%s', (_, calls, expected) => {
    const observer = createTerminalRunErrorObserver({ logger: { error: jest.fn() }, source: 't' });
    calls.forEach((result) => observer.modelCallback.handleLLMEnd(result));
    expect(JSON.parse(observer.getUserFacingError(error, () => ''))).toEqual({
      type: ErrorTypes.TOOL_CALL_TRUNCATED,
      ...expected,
    });
  });
});

it('maps OutputTruncationError to the tool_call_truncated code across request and generation boundaries', () => {
  const truncationError = Object.assign(
    new Error(
      'The model response was truncated at the maximum output token limit before the tool call arguments were complete (tool call: bash_tool).',
    ),
    { name: 'OutputTruncationError', stopReason: 'length', toolCallNames: ['bash_tool'] },
  );
  const expected = JSON.stringify({ type: ErrorTypes.TOOL_CALL_TRUNCATED });
  const observer = createTerminalRunErrorObserver({
    logger: { error: jest.fn() },
    source: 'test',
    protectionEnabled: true,
  });

  expect(observer.getUserFacingError(truncationError, () => 'fallback')).toBe(expected);
  expect(
    getUserFacingRequestError('An error occurred while processing the request', truncationError, {
      messageFilter: { pii: { starterPatterns: ['email'] } },
    }),
  ).toBe(expected);
  expect(
    getUserFacingGenerationError(
      truncationError,
      { messageFilter: { pii: { starterPatterns: ['email'] } } },
      'Generation failed',
    ),
  ).toBe(expected);
});

it.each([
  [new A2ARunError(ErrorTypes.A2A_TASK_FAILED), ErrorTypes.A2A_TASK_FAILED],
  [new SdkAgentRuntimeError('sdk_runtime_forbidden'), ErrorTypes.SDK_RUNTIME_FORBIDDEN],
  [new SdkAgentRuntimeError('sdk_runtime_unavailable'), ErrorTypes.SDK_RUNTIME_UNAVAILABLE],
  [new SdkAgentRuntimeError('sdk_runtime_extension_required'), ErrorTypes.SDK_RUNTIME_INVALID],
])('names the failure of what an agent runs on by a code: %s', (error, type) => {
  const expected = JSON.stringify({ type });
  const observer = createTerminalRunErrorObserver({
    logger: { error: jest.fn() },
    source: 'test',
    protectionEnabled: false,
  });
  expect(observer.getUserFacingError(error, () => 'fallback')).toBe(expected);
  expect(getUserFacingRequestError('An error occurred', error, {})).toBe(expected);
});

it.each([
  [
    'refused',
    Object.assign(new Error('Failed to provision 1 file(s)'), {
      code: ErrorTypes.CODE_FILES_REFUSED,
    }),
    ErrorTypes.CODE_FILES_REFUSED,
  ],
  [
    'turned away by its rate limit',
    Object.assign(new Error('Code API rate limit reached while uploading "notes.csv"'), {
      code: 'CODE_API_RATE_LIMITED',
      status: 429,
    }),
    ErrorTypes.CODE_FILES_RATE_LIMITED,
  ],
])('names files the code service %s by a code, never by its text', (_label, error, type) => {
  const expected = JSON.stringify({ type });
  const observer = createTerminalRunErrorObserver({
    logger: { error: jest.fn() },
    source: 'test',
    protectionEnabled: false,
  });
  for (const config of [{}, { messageFilter: { pii: { starterPatterns: ['email'] } } }]) {
    const message = getUserFacingRequestError('An error occurred', error, config);
    expect(message).toBe(expected);
    expect(observer.getUserFacingError(error, () => message)).toBe(expected);
    expect(getUserFacingGenerationError(error, config, 'Generation failed')).toBe(expected);
  }
  expect(getHostErrorMessage(error)).toBe(error.message);
});

const failure = 'Headers.append: "made-up\nvalue" is an invalid header value.';

it.each([
  ['whole', new TypeError(failure)],
  ['cut short', new TypeError('Headers.append: "made-up value')],
  ['classified', Object.assign(new TypeError(failure), { lc_error_code: 'MODEL_RATE_LIMIT' })],
])('shows a live request error in its short form: %s', (_name, error) => {
  const observer = createTerminalRunErrorObserver({
    logger: { error: jest.fn() },
    source: 'test',
    protectionEnabled: false,
  });
  observer.modelCallback.handleLLMError(error);

  for (const shown of [
    observer.getUserFacingError(error, () => 'fallback'),
    getUserFacingRequestError('An error occurred', error, {}),
    getUserFacingGenerationError(error, {}, 'Generation failed'),
  ]) {
    expect(shown).toContain('[REDACTED]');
    expect(shown).not.toContain('made-up');
  }
});

/** The shapes each provider library throws, captured from the libraries against a local server. */
describe('provider errors a reader is shown', () => {
  const rateLimit = ErrorTypes.MODEL_RATE_LIMIT;

  function show(failure: object, protectionEnabled = false): string {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled,
    });
    observer.modelCallback.handleLLMError(failure);
    return observer.getUserFacingError(
      new Error('graph failed', { cause: failure }),
      () => 'fallback',
    );
  }

  function payload(text: string): Record<string, unknown> {
    return JSON.parse(text.slice(text.indexOf('{')));
  }

  const failure = (message: string, fields: object = {}) =>
    Object.assign(new Error(message), fields);

  describe('tools refused because the model reasons', () => {
    const type = ErrorTypes.REASONING_TOOLS_REFUSED;
    const said =
      "400 Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.";
    const structured = {
      status: 400,
      type: 'invalid_request_error',
      code: null,
      param: 'reasoning_effort',
    };

    it.each([
      ['with the structured error', failure(said, structured)],
      [
        'worded another way',
        failure('400 Reasoning and tools need /v1/responses for this model.', structured),
      ],
      ['through a gateway that keeps only the text', failure(said, { status: 400 })],
    ])('has a code of its own and none of the provider text, %s', (_case, error) => {
      for (const protectionEnabled of [false, true]) {
        const text = show(error, protectionEnabled);
        expect(payload(text)).toEqual({ type });
        expect(text).not.toMatch(/gpt-6-luna|\/v1\/|reasoning_effort/);
      }
      expect(payload(getUserFacingGenerationError(error, null, 'fallback'))).toEqual({ type });
    });

    it.each([
      [
        'an effort the model does not have',
        failure("400 Unsupported value: 'minimal' is not supported with this model.", {
          ...structured,
          code: 'unsupported_value',
        }),
      ],
      ['another status', failure(said, { ...structured, status: 500 })],
      [
        'a refusal about another parameter',
        failure('400 Invalid tools. See /v1/responses.', { ...structured, param: 'tools' }),
      ],
    ])('leaves %s as it was', (_case, error) => {
      expect(payload(show(error)).type).toBe(ErrorTypes.UPSTREAM_MODEL_ERROR);
    });
  });
  const anthropic = (type: string, message: string) =>
    JSON.stringify({ type: 'error', error: { type, message }, request_id: 'req_01' });

  it.each([
    [
      'Google, which tags nothing',
      failure('[GoogleGenerativeAI Error]: Resource has been exhausted.', { status: 429 }),
      'Resource has been exhausted.',
    ],
    [
      'Anthropic, whose message is its whole body',
      failure(`429 ${anthropic('rate_limit_error', 'Number of requests has exceeded.')}`, {
        status: 429,
        lc_error_code: 'MODEL_RATE_LIMIT',
      }),
      'Number of requests has exceeded.',
    ],
    [
      'Vertex, which puts the body behind a sentence of its own',
      failure(
        'Google request failed with status code 429: {"error":{"code":429,"message":"Quota exceeded.","status":"RESOURCE_EXHAUSTED"}}',
        { response: { status: 429 } },
      ),
      'Quota exceeded.',
    ],
    [
      'Bedrock, which keeps the status elsewhere',
      failure('Too many requests, please wait before trying again.', {
        name: 'ThrottlingException',
        $metadata: { httpStatusCode: 429 },
      }),
      'Too many requests, please wait before trying again.',
    ],
    [
      'Bedrock in the middle of an answer, which has no status',
      failure('Too many requests, mid-stream.', { name: 'ThrottlingException' }),
      'Too many requests, mid-stream.',
    ],
    [
      'OpenAI in the middle of an answer',
      failure('Rate limit reached mid-stream.', { code: 'rate_limit_exceeded' }),
      'Rate limit reached mid-stream.',
    ],
    [
      'a gateway that answers with a bare string',
      failure('429 "Budget exceeded for this team"', { status: 429 }),
      'Budget exceeded for this team',
    ],
    [
      'a gateway that names the status and explains beside it',
      failure('429 {"statusCode":429,"error":"Too Many Requests","message":"Budget spent."}', {
        status: 429,
      }),
      'Budget spent.',
    ],
    [
      'Vertex answering in plain words',
      failure('Google request failed with status code 429: Slow down.', {
        response: { status: 429 },
      }),
      'Slow down.',
    ],
    [
      'a sentence that starts with a number, with no status',
      failure('500 requests a minute were sent.', { code: 'rate_limit_exceeded' }),
      '500 requests a minute were sent.',
    ],
    [
      'a spent quota named by its type alone',
      failure('You are out of quota.', { type: 'insufficient_quota' }),
      'You are out of quota.',
    ],
  ])('says a rate limit in the provider sentence: %s', (_name, error, sentence) => {
    expect(payload(show(error))).toEqual({ type: rateLimit, info: sentence });
  });

  it.each([
    [
      'an overloaded Anthropic',
      failure(`529 ${anthropic('overloaded_error', 'Overloaded')}`, { status: 529 }),
      'Overloaded',
    ],
    [
      'Anthropic in the middle of an answer',
      failure(anthropic('overloaded_error', 'Overloaded')),
      'Overloaded',
    ],
    [
      'a 400 whose sentence is the point',
      failure(`400 ${anthropic('invalid_request_error', 'Your credit balance is too low.')}`, {
        status: 400,
      }),
      'Your credit balance is too low.',
    ],
    [
      'Google',
      failure('[GoogleGenerativeAI Error]: API key not valid.', { status: 400 }),
      'API key not valid.',
    ],
    [
      'Vertex with a list body',
      failure('Google request failed with status code 500: [{"error":{"message":"Internal."}}]', {
        response: { status: 500 },
      }),
      'Internal.',
    ],
    [
      'a 400 that reports its own deserialization error',
      failure('400 {"error":{"message":"Deserialization error: stop must be a list"}}', {
        status: 400,
      }),
      'Deserialization error: stop must be a list',
    ],
    [
      'an OpenAI-compatible provider, whose library puts the status in front',
      failure('400 Stand-in refusal: the 400 is its own.', { status: 400 }),
      'Stand-in refusal: the 400 is its own.',
    ],
  ])('shows only the provider sentence: %s', (_name, error, sentence) => {
    expect(payload(show(error))).toMatchObject({
      type: ErrorTypes.UPSTREAM_MODEL_ERROR,
      message: sentence,
    });
  });

  it.each([
    ['an HTML page', failure('502 <html><head></head></html>', { status: 502 })],
    [
      'an HTML page from Vertex',
      failure('Google request failed with status code 502: <!DOCTYPE html><html></html>', {
        response: { status: 502 },
      }),
    ],
    [
      'a placeholder of the AWS library',
      failure('UnknownError', { $metadata: { httpStatusCode: 429 } }),
    ],
    [
      'no body',
      failure('429 status code (no body)', { status: 429, lc_error_code: 'MODEL_RATE_LIMIT' }),
    ],
    [
      'a body the AWS library could not parse',
      failure(
        "Unexpected token '<' is not valid JSON\n  Deserialization error: to see the raw response, inspect the hidden field {error}.$response on this object.",
        {
          $metadata: { httpStatusCode: 502 },
        },
      ),
    ],
    [
      'an empty body from Vertex',
      failure('Google request failed with status code 429: ', { response: { status: 429 } }),
    ],
    ['no body and no status', failure('(no status code or body)', { code: 'rate_limit_exceeded' })],
    [
      'the sentence Vertex writes when it kept no body',
      failure('Google request failed with status code 429', { response: { status: 429 } }),
    ],
    [
      'the line Google writes for a gateway page',
      failure('[GoogleGenerativeAI Error]: Google request failed: 502 Bad Gateway', {
        status: 502,
      }),
    ],
    ['a very long HTML page', failure(`502 <html>${'a'.repeat(40_000)}</html>`, { status: 502 })],
    [
      'a very long HTML page from Vertex',
      failure(`Google request failed with status code 502: <html>${'a'.repeat(40_000)}</html>`, {
        response: { status: 502 },
      }),
    ],
  ])('shows no detail for %s', (_name, error) => {
    const shown = payload(show(error));
    expect(shown.info).toBeUndefined();
    expect(shown.message).toBeUndefined();
  });

  it.each([
    [
      'JSON that is not a provider error',
      '429 {"detail":"Budget exceeded"}',
      '{"detail":"Budget exceeded"}',
    ],
    ['broken JSON', '429 {"error":{"message":"cut', '{"error":{"message":"cut'],
  ])('keeps %s as it was', (_name, message, detail) => {
    expect(payload(show(failure(message, { status: 429 })))).toEqual({
      type: rateLimit,
      info: detail,
    });
  });

  it('bounds a very long body without parsing it', () => {
    const body = `429 {"error":{"message":"${'x'.repeat(100_000)}"}}`;
    const info = payload(show(failure(body, { status: 429 }))).info as string;
    expect(info.length).toBeLessThanOrEqual(DEFAULT_MAX_PROVIDER_ERROR_CHARS);
    expect(info.startsWith('{')).toBe(true);
  });

  it('keeps provider text out while a content policy is active', () => {
    const error = failure(`429 ${anthropic('rate_limit_error', 'Echoed prompt.')}`, {
      status: 429,
    });
    expect(payload(show(error, true))).toEqual({ type: rateLimit });
  });

  it('redacts the sentence it shows, and nothing else of the body reaches the reader', () => {
    const error = failure(
      `401 {"error":{"message":"Rejected key sk-made-up-0000 for this team"},"headers":{"authorization":"Bearer made-up-1111"}}`,
      { status: 401 },
    );
    const text = getUserFacingGenerationError(error, undefined, 'fallback');
    expect(text).toBe('Rejected key sk-[REDACTED] for this team');
  });

  it.each([
    ['an unclassified failure', { status: 400 }],
    ['a classified failure', { status: 429, lc_error_code: 'MODEL_RATE_LIMIT' }],
  ])('removes keys from the provider sentence on every path of %s', (_name, fields) => {
    const said =
      'Rejected {"x-api-key":"MADEUPVALUE0000"} and AIzaMADEUP-0000000000000 (req_01, gpt-4o).';
    const error = failure(`${fields.status} ${anthropic('invalid_request_error', said)}`, fields);

    for (const text of [
      show(error),
      getUserFacingRequestError('Failed', error as Error),
      getUserFacingGenerationError(error, undefined, 'fallback'),
    ]) {
      expect(text).not.toContain('MADEUPVALUE0000');
      expect(text).not.toContain('AIzaMADEUP');
      expect(text).toContain('(req_01, gpt-4o).');
    }
  });

  it('removes a key before cutting the sentence to its limit', () => {
    const observer = createTerminalRunErrorObserver({
      logger: { error: jest.fn() },
      source: '[Agent API]',
      protectionEnabled: false,
      maxProviderErrorChars: 20,
    });
    const error = failure('400 Bad key: AIzaMADEUP-0000000000000', { status: 400 });
    observer.modelCallback.handleLLMError(error);

    const shown = payload(observer.getUserFacingError(error, () => 'fallback'));

    expect(shown.message).toBe('Bad key: AIza[REDACT');
  });

  it('does not call a refusal of its own a provider rate limit', () => {
    const own = failure('Too many shared links', { status: 429 });
    expect(getUserFacingRequestError('Failed', own as Error)).toBe('Failed: Too many shared links');
  });
});

describe('a failure LibreChat raised itself', () => {
  const message = 'Agent "Helper" is configured to use MCP tools, but none are available.';
  const own = () =>
    Object.assign(new Error(message), {
      code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE',
      status: 503,
    });
  const typed = { type: 'host_error', code: 'AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE', message };
  const protectedConfig = {
    filters: {
      messages: {
        pii: {
          starterPatterns: [],
          customPatterns: [{ id: 'private', label: 'private value', regex: 'PRIVATE' }],
        },
      },
    },
  };

  it('publishes a typed error with its code and message', () => {
    expect(JSON.parse(getUserFacingGenerationError(own(), {}, 'Generation failed'))).toEqual(typed);
  });

  it('keeps the sentence of a failed run around the typed error, for older clients', () => {
    const base = 'An error occurred while processing the request';
    expect(getUserFacingRequestError(base, own(), {})).toBe(`${base}: ${JSON.stringify(typed)}`);
  });

  it('keeps only the fallback and the type while a content policy is active', () => {
    expect(getUserFacingGenerationError(own(), protectedConfig, 'Generation failed')).toBe(
      '{"type":"host_error","message":"Generation failed"}',
    );
  });

  it('names no server or agent of an MCP refusal that writes them into its message', () => {
    const refusal = new RunGrantPolicyError('consent_revoked', 'internal-jira', 'agent_1');
    const stored = getUserFacingGenerationError(refusal, {}, 'Generation failed');
    expect(JSON.parse(stored)).toEqual({
      type: 'host_error',
      code: refusal.code,
      message: refusal.code,
    });
  });

  it('leaves a connection failure of a provider client unmarked', () => {
    class APIConnectionError extends Error {}
    expect(
      getUserFacingGenerationError(
        new APIConnectionError('Connection error.'),
        protectedConfig,
        'Generation failed',
      ),
    ).toBe('Generation failed');
  });

  it('leaves a provider failure unmarked', () => {
    const provider = Object.assign(new Error('The server had an error.'), { status: 500 });
    expect(getUserFacingGenerationError(provider, {}, 'Generation failed')).toBe(
      'The server had an error.',
    );
    expect(getUserFacingGenerationError(provider, protectedConfig, 'Generation failed')).toBe(
      'Generation failed',
    );
  });
});
