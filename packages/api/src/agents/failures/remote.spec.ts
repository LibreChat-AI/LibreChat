import { errors } from 'undici';
import { ErrorTypes } from 'librechat-data-provider';
import { GraphRecursionError } from '@langchain/langgraph';
import {
  ModelNoAnswerError,
  AgentRunBalanceError,
  AgentModelPolicyError,
  TOOL_CALL_TRUNCATED_MESSAGE,
} from '../errors';
import { createRemoteRunFailure, getSafeErrorCode } from './remote';
import { MCPAuthenticationRejectedError } from '~/mcp/errors';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { PreflightError } from '../authority/readiness';

const ID = 'chatcmpl-1';
const GENERAL = `An error occurred while processing the request. (Response id: ${ID})`;

function setup(options: Partial<Parameters<typeof createRemoteRunFailure>[0]> = {}) {
  const logger = { error: jest.fn(), debug: jest.fn() };
  const failure = createRemoteRunFailure({
    logger,
    responseId: ID,
    source: '[Test]',
    protectionEnabled: false,
    ...options,
  });
  /** Fails a model call with `error`, as the graph reports it: wrapped, after the callback. */
  const fail = (error: Error) => {
    failure.modelCallback.handleLLMError(error);
    return new Error('graph failed', { cause: error });
  };
  return { logger, failure, fail };
}

const refusal = (message: string, status = 400, code?: string) =>
  Object.assign(new Error(message), { status, code });

describe('getSafeErrorCode', () => {
  it.each(['context_length_exceeded', 'ECONNRESET', '1210', 'content-filter'])(
    'keeps %s',
    (code) => {
      expect(getSafeErrorCode(code)).toBe(code);
    },
  );

  it.each([
    'https://gateway.internal/v1',
    'gateway.internal',
    '10.11.12.13',
    'sk-abcdefghijklmnopqrstuvwxyz123456',
    'the key is wrong',
    'x'.repeat(65),
    '',
    400,
    null,
  ])('drops %s', (code) => {
    expect(getSafeErrorCode(code)).toBeUndefined();
  });
});

describe('createRemoteRunFailure', () => {
  it.each([
    ['a sign-in the provider refused', { status: 401 }, 'model_sign_in'],
    ['a model the provider does not have', { status: 404 }, 'model_unavailable'],
    [
      'a sign-in Bedrock refused',
      { status: undefined, $metadata: { httpStatusCode: 403 } },
      'model_sign_in',
    ],
    ['a provider that limits requests', { status: 429 }, 'model_busy'],
    ['an overloaded provider', { status: 529 }, 'model_busy'],
    ['a request too large for the model', { status: 413 }, 'input_too_long'],
    ['a refusal it has no reason for', { status: 418 }, undefined],
  ])('gives %s a fixed reason without any of its text', (_case, answer, reason) => {
    const { failure, fail } = setup();
    const refused = refusal(`rejected key sk-fake0123456789abcdefghijklmnop`);
    const error = fail(Object.assign(refused, answer));
    expect(failure.reason(error)).toBe(reason);
  });

  it.each([
    ['a missing user key', new Error(JSON.stringify({ type: 'no_user_key' })), 'user_key'],
    ['an empty balance', new AgentRunBalanceError(), 'insufficient_quota'],
    ['a model the role may not use', new AgentModelPolicyError(), 'model_unavailable'],
    [
      'a tool server that is gone',
      new PreflightError([{ server: 'files', status: 'mcp_configuration_missing' }]),
      'tool_missing',
    ],
    [
      'a tool server that exchanges a sign-in this run has none of',
      new OboTokenResolutionError('missing_upstream_token', 'none'),
      'tool_company_sign_in',
    ],
    [
      'the same, found before the run',
      new PreflightError([
        { server: 'plain', status: 'ready' },
        {
          server: 'files',
          status: 'mcp_configuration_missing',
          detail: 'unattended_auth_required',
        },
      ]),
      'tool_company_sign_in',
    ],
    [
      'a tool server that is denied, although the run has no sign-in for it',
      new PreflightError([
        {
          server: 'files',
          status: 'mcp_permission_denied',
          detail: 'unattended_auth_required',
          reason: 'rbac_denied',
        },
      ]),
      'tool_denied',
    ],
    [
      'that beside a tool server that is gone',
      new PreflightError([
        {
          server: 'files',
          status: 'mcp_configuration_missing',
          detail: 'unattended_auth_required',
        },
        { server: 'gone', status: 'mcp_configuration_missing' },
      ]),
      'tool_missing',
    ],
    [
      'a tool server whose scope nobody has consented to',
      new OboTokenResolutionError('setup_required', 'refused'),
      'tool_denied',
    ],
    [
      'a tool server whose exchange was refused',
      new OboTokenResolutionError('exchange_failed', 'refused'),
      'tool_sign_in',
    ],
    [
      'a tool server that needs a sign-in',
      new PreflightError([{ server: 'files', status: 'mcp_reauth_required' }]),
      'tool_sign_in',
    ],
    [
      'a tool server that refuses the sign-in of a run that is not strict',
      new MCPAuthenticationRejectedError('files', false),
      'tool_sign_in',
    ],
    ['anything else', new Error('socket fell over'), undefined],
  ])('gives %s its reason', (_case, error, reason) => {
    expect(setup().failure.reason(error)).toBe(reason);
  });

  describe('message for the caller', () => {
    it.each([false, true])(
      'names the agent settings that get past a refusal of tools (protected: %s)',
      (protectionEnabled) => {
        const { failure, fail } = setup({ protectionEnabled });
        const said =
          "400 Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.";
        const message = failure.describe(fail(refusal(said)), []);

        expect(message).toContain('"Use Responses API"');
        expect(message).toContain(ID);
        expect(message).not.toMatch(/gpt-6-luna|\/v1\//);
      },
    );

    it('gives the reason the provider refused the request for', () => {
      const { failure, fail } = setup();
      expect(failure.describe(fail(refusal('400 messages.0.content is too long')), [])).toBe(
        `400 messages.0.content is too long (Response id: ${ID})`,
      );
    });

    it.each([false, true])('names the video when Google refuses it (policy: %s)', (policy) => {
      const { failure, fail } = setup({ protectionEnabled: policy });
      const error = fail(refusal('[400 Bad Request] Request contains an invalid argument.'));
      expect(failure.describe(error, [], true)).toMatch(/^Google could not use a YouTube video/);
      expect(failure.describe(error, [])).not.toContain('YouTube');
      const other = fail(refusal('Quota exceeded', 429));
      expect(failure.describe(other, [], true)).not.toContain('YouTube');
    });

    it('gives the provider sentence out of a refusal that arrived as a JSON body', () => {
      const { failure, fail } = setup();
      const body = { type: 'error', error: { message: 'messages.0.content is too long' } };
      const error = fail(refusal(`400 ${JSON.stringify(body)}`));
      expect(failure.describe(error, [])).toBe(
        `messages.0.content is too long (Response id: ${ID})`,
      );
    });

    it('says a rate limit that arrived in the middle of an answer', () => {
      const { failure, fail } = setup();
      const error = fail(
        Object.assign(new Error('Rate limit reached'), { code: 'rate_limit_exceeded' }),
      );
      expect(failure.describe(error, [])).toBe(
        `The model provider is limiting requests. Try again later. (Response id: ${ID})`,
      );
      expect(failure.reason(error)).toBe('model_busy');
    });

    it('reads the status the AWS SDK keeps in its metadata', () => {
      const { failure, fail } = setup();
      const error = Object.assign(new Error('Too many stop sequences'), {
        $metadata: { httpStatusCode: 400 },
      });
      expect(failure.describe(fail(error), [])).toContain('Too many stop sequences');
    });

    it('does not take an error for a refusal because it has a status', () => {
      const { failure } = setup();
      expect(failure.describe(refusal('E11000 duplicate key'), [])).toBe(GENERAL);
    });

    it.each([401, 402, 403, 404, 407, 500, 502])(
      'keeps what a provider said with status %s',
      (status) => {
        const { failure, fail } = setup();
        expect(failure.describe(fail(refusal('account acme-prod', status)), [])).toBe(GENERAL);
      },
    );

    it('keeps what a model call failed with when no status says who failed', () => {
      const { failure, fail } = setup();
      expect(failure.describe(fail(new Error('400 account acme-prod')), [])).toBe(GENERAL);
    });

    it('says in our words that the provider limits requests', () => {
      const { failure, fail } = setup({ protectionEnabled: true });
      expect(failure.describe(fail(refusal('org-123 is over its quota', 429)), [])).toBe(
        `The model provider is limiting requests. Try again later. (Response id: ${ID})`,
      );
    });

    it('says in our words that the connection to the provider was lost', () => {
      const { failure, fail } = setup();
      const closed = new TypeError('terminated', { cause: new errors.SocketError('other side') });
      const message = failure.describe(fail(closed), []);
      expect(message).toContain('closed the connection before the response finished');
      expect(message).not.toContain('terminated');
    });

    it('keeps the words of a provider while a content policy is active', () => {
      const { failure, fail } = setup({ protectionEnabled: true });
      expect(failure.describe(fail(refusal('too long')), [])).toBe(GENERAL);
    });

    it.each([
      'see https://docs.example.test/limits',
      'read file:///srv/gateway.yaml',
      'no route to 10.1.2.3',
      'no route to fe80::1',
      'connect ECONNREFUSED localhost',
      'upstream llm-gateway:8080 refused',
      'upstream vllm.prod.internal refused',
      'bad token Bearer abc.def',
      'bad key sk-abcdefghijklmnopqrstuvwxyz123456',
      'unknown account ops@acme.test',
    ])('answers with the general message for "%s"', (text) => {
      const { failure, fail } = setup();
      expect(failure.describe(fail(refusal(text)), [])).toBe(GENERAL);
    });

    it('withholds a sentence that held a key, even where its cut splits the mark', () => {
      const { failure, fail } = setup();
      const sentence = `${'word '.repeat(250)}AIzaMADEUP-0000000000000 was refused`;
      expect(failure.describe(fail(refusal(sentence)), [])).toBe(GENERAL);
    });

    it('recognizes what the cut would have split', () => {
      const { failure, fail } = setup({ maxProviderErrorChars: 20 });
      expect(failure.describe(fail(refusal('The upstream was at 10.11.12.13')), [])).toBe(GENERAL);
      expect(failure.describe(fail(refusal('The prompt is too long by far')), [])).toBe(
        `The prompt is too lo (Response id: ${ID})`,
      );
    });

    it('limits the text whatever the deployment allows', () => {
      const { failure, fail } = setup({ maxProviderErrorChars: 100_000 });
      const message = failure.describe(fail(refusal('word '.repeat(1000))), []);
      expect(message.length).toBeLessThan(1100);
    });

    it.each([
      ['an endpoint', { configuration: { baseURL: 'http://Gateway-Seven/v1' } }, undefined],
      ['an Azure resource', { azureOpenAIApiInstanceName: 'gateway-seven' }, undefined],
      ['the proxy', {}, 'http://user:pass@gateway-seven:3128'],
    ])(
      'answers with the general message when the text names the host of %s',
      (_, settings, proxy) => {
        const { failure, fail } = setup({ proxy });
        const agents = [{ model_parameters: {} }, { model_parameters: settings }];
        expect(failure.describe(fail(refusal('Gateway-Seven said no')), agents)).toBe(GENERAL);
        expect(failure.describe(fail(refusal('gateway-sevenths said no')), agents)).not.toBe(
          GENERAL,
        );
      },
    );

    it.each([
      new AgentModelPolicyError(),
      new AgentRunBalanceError(),
      new ModelNoAnswerError(ErrorTypes.MODEL_NO_ANSWER),
      new ModelNoAnswerError(ErrorTypes.MODEL_TOOL_CALL_FAILED),
    ])('keeps our own words: %s', (error) => {
      const { failure } = setup({ protectionEnabled: true });
      expect(failure.describe(error, [])).toBe(error.message);
    });

    it('names the step limit and a tool call that was cut off', () => {
      const { failure, fail } = setup();
      expect(failure.describe(new GraphRecursionError('Recursion limit of 5'), [])).toBe(
        'The agent reached its step limit before it finished.',
      );
      const truncated = Object.assign(new Error('raw'), { name: 'OutputTruncationError' });
      expect(failure.describe(fail(truncated), [])).toBe(TOOL_CALL_TRUNCATED_MESSAGE);
    });

    it('answers for anything that is thrown', () => {
      const { failure } = setup();
      for (const thrown of ['boom', null, undefined, {}]) {
        expect(failure.describe(thrown, [])).toBe(GENERAL);
      }
    });
  });

  describe('log lines', () => {
    const marker = 'MARKER-FROM-THE-USER';
    const line = expect.objectContaining({ responseId: ID });

    it('keeps the text of a provider below the error level', () => {
      const { logger, failure, fail } = setup();
      failure.log(fail(refusal(`400 cannot read "${marker}"`, 400, 'invalid_value')));

      expect(logger.error.mock.calls).toEqual([
        [
          '[Test] Upstream model error',
          {
            type: 'Error',
            status: 400,
            errorType: '400',
            responseId: ID,
            providerCode: 'invalid_value',
            errorCode: 'UPSTREAM_MODEL_ERROR',
            errorOrigin: 'model_provider',
            traceId: expect.any(String),
          },
        ],
      ]);
      expect(logger.debug).toHaveBeenCalledTimes(1);
      expect(logger.debug.mock.calls[0][0]).toContain(marker);
      expect(logger.debug.mock.calls[0][0]).toContain(ID);
    });

    it('treats an answer that no model call reported as a provider text', () => {
      const { logger, failure } = setup();
      failure.log(refusal(marker, 400));
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(marker);
      expect(logger.debug.mock.calls[0][0]).toContain(marker);
    });

    it('logs the text of our own failure, redacted and cut', () => {
      const { logger, failure } = setup();
      failure.log(new Error(`read mongodb://user:pass@db/x failed ${'y'.repeat(5000)}`));
      expect(logger.error.mock.calls[0]).toEqual(['[Test] Error:', line]);
      const text: string = logger.error.mock.calls[1][0];
      expect(text).toContain(ID);
      expect(text).toContain('failed yyy');
      expect(text).not.toContain('pass');
      expect(text.length).toBeLessThan(2100);
      expect(logger.debug).not.toHaveBeenCalled();
    });

    it('logs no text while a content policy is active', () => {
      const { logger, failure, fail } = setup({ protectionEnabled: true });
      failure.log(fail(refusal(marker)));
      failure.log(new Error(marker));
      expect(logger.error.mock.calls).toEqual([
        [expect.any(String), line],
        [expect.any(String), line],
      ]);
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(marker);
      expect(logger.debug).not.toHaveBeenCalled();
    });

    it('drops a provider code that is a sentence', () => {
      const { logger, failure, fail } = setup();
      failure.log(fail(refusal('no', 400, `bad value ${marker}`)));
      expect(JSON.stringify(logger.error.mock.calls)).not.toContain(marker);
    });

    it('says nothing of a run its caller stopped', () => {
      const { logger, failure } = setup();
      const controller = new AbortController();
      controller.abort();
      failure.log(controller.signal.reason, controller.signal);
      expect(logger.error).not.toHaveBeenCalled();
      expect(logger.debug).not.toHaveBeenCalled();
    });
  });
});
