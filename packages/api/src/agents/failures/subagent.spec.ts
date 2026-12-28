import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import {
  GraphEvents,
  SubagentResolutionError,
  getSubagentResolutionFailureMessage,
} from '@librechat/agents';
import type { SubagentResolutionDiagnostic } from '@librechat/agents';
import {
  createSubagentExecutionFailureReporter,
  describeErrorCauses,
  describeStackFrames,
  redactSubagentFailures,
  findMCPAuthenticationFailure,
  reportSubagentResolutionFailure,
} from './subagent';
import {
  AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
  REASONING_TOOLS_MESSAGE,
  TOOL_CALL_TRUNCATED_MESSAGE,
} from '~/agents/errors';
import { MCPAuthenticationRefreshError, MCPAuthenticationRejectedError } from '~/mcp/errors';
import { ReauthenticationRequiredError } from '~/mcp/oauth/tokens';
import { createMCPLoad } from '~/agents/authority/readiness';
import { OboTokenResolutionError } from '~/mcp/oauth/obo';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { asMCPLoadError } from '~/agents/remote/mcp';
import { getMCPRequestContext } from '~/mcp/request';
import { A2ARunError } from '../a2a/errors';

const SECRET = 'provider-secret-value';

function diagnostic(
  overrides: Partial<SubagentResolutionDiagnostic> = {},
): SubagentResolutionDiagnostic {
  return {
    phase: 'config',
    subagentType: 'pr-reviewer',
    aborted: false,
    type: 'Error',
    cause: 'unknown',
    message: 'Subagent error: Unable to initialize the selected subagent.',
    parentRunId: 'run-1',
    childRunId: 'child-run-1',
    taskId: 'task-1',
    ...overrides,
  };
}

describe('describeErrorCauses', () => {
  it('keeps name, code and status of every cause, but a message only from trusted errors', () => {
    const root = Object.assign(new Error(`Token refresh failed: api_key=${SECRET}`), {
      code: 'invalid_grant',
      status: 400,
    });
    const error = new SubagentResolutionError('config', 'unknown');
    Object.assign(error, { cause: root });

    const causes = describeErrorCauses(error);

    expect(causes).toEqual([
      {
        name: 'SubagentResolutionError',
        message: 'Subagent error: Unable to initialize the selected subagent.',
      },
      { name: 'Error', code: 'invalid_grant', status: 400 },
    ]);
    expect(JSON.stringify(causes)).not.toContain(SECRET);
  });

  it('stops at a cycle and at its depth bound', () => {
    const first = new Error('first');
    const second = new Error('second', { cause: first });
    Object.assign(first, { cause: second });
    expect(describeErrorCauses(first)).toHaveLength(2);

    let deep: unknown = new Error('0');
    for (let index = 1; index < 10; index++) {
      deep = new Error(String(index), { cause: deep });
    }
    expect(describeErrorCauses(deep)).toHaveLength(4);
  });

  it('describes values that are not errors without echoing them', () => {
    expect(describeErrorCauses(`plain failure ${SECRET}`)).toEqual([{ name: 'string' }]);
    expect(describeErrorCauses(undefined)).toEqual([]);
    expect(describeErrorCauses({ name: 'bad name with spaces', code: { nested: SECRET } })).toEqual(
      [{ name: 'UnknownError' }],
    );
  });
});

describe('describeStackFrames', () => {
  it('keeps where the error was thrown and drops its message', () => {
    const frames = describeStackFrames(new Error(`Authorization: Bearer ${SECRET}\nsecond line`));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => frame.startsWith('at '))).toBe(true);
    expect(JSON.stringify(frames)).not.toContain(SECRET);
    expect(describeStackFrames('not an error')).toEqual([]);
  });

  it('never mistakes a message line shaped like a frame for one', () => {
    const injected = new Error(`provider said:${String.fromCharCode(10)}    at api_key=${SECRET}`);
    const frames = describeStackFrames(injected);
    expect(frames.length).toBeGreaterThan(0);
    expect(JSON.stringify(frames)).not.toContain(SECRET);

    const rewritten = new Error('original');
    void rewritten.stack;
    rewritten.message = `rewritten ${SECRET}`;
    expect(describeStackFrames(rewritten)).toEqual([]);
  });
});

describe('findMCPAuthenticationFailure', () => {
  it('names the MCP server that needs re-authentication anywhere in the cause chain', () => {
    expect(
      findMCPAuthenticationFailure(
        new Error('child init failed', {
          cause: new ReauthenticationRequiredError('clickhouse-docs', 'expired'),
        }),
      ),
    ).toEqual({ serverName: 'clickhouse-docs', retryable: false });
    expect(
      findMCPAuthenticationFailure(new MCPAuthenticationRejectedError('github', false)),
    ).toEqual({ serverName: 'github', retryable: false });
  });

  it('marks failures that a retry may clear as retryable', () => {
    expect(findMCPAuthenticationFailure(new MCPAuthenticationRefreshError())).toEqual({
      retryable: true,
    });
    expect(
      findMCPAuthenticationFailure(new MCPAuthenticationRejectedError('github', true)),
    ).toEqual({ serverName: 'github', retryable: true });
  });

  it('does not treat a model provider or other HTTP 401 as an MCP sign-in', () => {
    expect(
      findMCPAuthenticationFailure(Object.assign(new Error('401 invalid_grant'), { status: 401 })),
    ).toBeUndefined();
    expect(findMCPAuthenticationFailure(new Error('Model not found'))).toBeUndefined();
    expect(
      findMCPAuthenticationFailure(new OpenIDReauthRequiredError('OpenID ID token is expired')),
    ).toBeUndefined();
  });
});

describe('reportSubagentResolutionFailure', () => {
  it('logs the underlying cause and the MCP server, and names the cause', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const error = new Error(`Initialization failed: ${SECRET}`, {
      cause: new ReauthenticationRequiredError('clickhouse-docs', 'expired'),
    });

    const cause = reportSubagentResolutionFailure(diagnostic(), error);

    expect(cause).toBe('authentication_required');
    expect(warn).toHaveBeenCalledWith(
      '[subagents] Subagent could not start: an MCP server it uses needs re-authentication',
      {
        phase: 'config',
        subagentType: 'pr-reviewer',
        cause: 'unknown',
        errorType: 'Error',
        aborted: false,
        taskId: 'task-1',
        childRunId: 'child-run-1',
        parentRunId: 'run-1',
        mcpAuthentication: { serverName: 'clickhouse-docs', retryable: false },
        causes: [
          { name: 'Error' },
          {
            name: 'ReauthenticationRequiredError',
            message:
              'Re-authentication required for "clickhouse-docs": access token expired and no refresh token available',
          },
        ],
        frames: expect.arrayContaining([expect.stringMatching(/^at /)]),
      },
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET);
    warn.mockRestore();
  });

  it('says a retry may succeed when the MCP sign-in failure is transient', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    reportSubagentResolutionFailure(diagnostic(), new MCPAuthenticationRefreshError());

    expect(warn).toHaveBeenCalledWith(
      '[subagents] Subagent could not start: an MCP server it uses could not authenticate; a retry may succeed',
      expect.objectContaining({ mcpAuthentication: { retryable: true } }),
    );
    warn.mockRestore();
  });

  it('logs other failures without an MCP reason', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);

    reportSubagentResolutionFailure(
      diagnostic({ phase: 'identity', taskId: undefined }),
      new Error('Agent not found'),
    );

    expect(warn).toHaveBeenCalledWith('[subagents] Subagent could not start', {
      phase: 'identity',
      subagentType: 'pr-reviewer',
      cause: 'unknown',
      errorType: 'Error',
      aborted: false,
      childRunId: 'child-run-1',
      parentRunId: 'run-1',
      causes: [{ name: 'Error' }],
      frames: expect.any(Array),
    });
    warn.mockRestore();
  });

  describe('what the parent agent is told', () => {
    const child = 'pr-reviewer';
    const missing = () =>
      Object.assign(new Error(`Agent "${SECRET}" has no MCP tools`, { cause: new Error(SECRET) }), {
        code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
      });

    beforeEach(() => {
      jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    });
    afterEach(() => jest.restoreAllMocks());

    /** The refusal the tool loader throws, after each agent's load ended without its server. */
    function refuse(...loads: Array<[agentId: string, server: string, signIn: boolean]>): unknown {
      const req = {};
      const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
      for (const [agentId, server, signIn] of loads) {
        createMCPLoad(context).end(agentId, [{ server, listed: false }], signIn ? [server] : []);
      }
      return asMCPLoadError(req, missing());
    }

    it('asks for a sign-in when a server of the subagent needs one', () => {
      const cause = reportSubagentResolutionFailure(diagnostic(), refuse([child, 'github', true]));

      expect(cause).toBe('authentication_required');
      expect(getSubagentResolutionFailureMessage('authentication_required')).toBe(
        'Subagent error: Required tool authentication is incomplete. Complete the sign-in prompt before retrying.',
      );
    });

    it('reports missing tools when only another agent of the request needs a sign-in', () => {
      const error = refuse(['parent', 'github', true], [child, 'search', false]);

      expect(reportSubagentResolutionFailure(diagnostic(), error)).toBe('tools_unavailable');
      expect(getSubagentResolutionFailureMessage('tools_unavailable')).toBe(
        'Subagent error: Required tools are unavailable. Retry later.',
      );
    });

    it.each([
      ['missing tools with no server recorded', missing(), 'tools_unavailable'],
      [
        'a rejected credential',
        new MCPAuthenticationRejectedError('github', false),
        'authentication_required',
      ],
      [
        'a rejection after the connection refreshed',
        new MCPAuthenticationRejectedError('github', true),
        'tools_unavailable',
      ],
      ['a refresh outage', new MCPAuthenticationRefreshError(), 'tools_unavailable'],
      [
        'an expired OpenID session',
        new OpenIDReauthRequiredError(SECRET),
        'authentication_required',
      ],
      [
        'a missing upstream token',
        new OboTokenResolutionError('missing_upstream_token', SECRET),
        'authentication_required',
      ],
      [
        'a failed token exchange that may pass',
        new OboTokenResolutionError('exchange_failed', SECRET, true),
        'tools_unavailable',
      ],
      ['a failure outside MCP', new Error(SECRET), undefined],
      [
        'a look-alike code',
        Object.assign(new Error(SECRET), { code: 'MCP_AUTHENTICATION_REJECTED' }),
        undefined,
      ],
    ])('classifies %s', (_label, error, expected) => {
      expect(reportSubagentResolutionFailure(diagnostic(), error)).toBe(expected);
    });

    it('says nothing about a sign-in when the subagent was cancelled', () => {
      expect(
        reportSubagentResolutionFailure(
          diagnostic({ aborted: true }),
          new MCPAuthenticationRejectedError('github', false),
        ),
      ).toBeUndefined();
    });
  });
});

describe('redactSubagentFailures', () => {
  const said = '401 Invalid key AIzaMADEUP-0000000000000';
  const safe = '401 Invalid key AIza[REDACTED]';

  async function relay(event: string, data: object): Promise<unknown> {
    const received: unknown[] = [];
    const handlers = redactSubagentFailures({
      [event]: {
        handle: (_name, seen) => {
          received.push(seen);
        },
      },
    });
    await handlers?.[event].handle(event, data as never);
    return received[0];
  }

  it('removes keys from the update that ends a failed subagent', async () => {
    const seen = await relay(GraphEvents.ON_SUBAGENT_UPDATE, {
      phase: 'error',
      label: `Subagent "reader" errored: ${said}`,
      data: { message: said },
    });

    expect(seen).toEqual({
      phase: 'error',
      label: `Subagent "reader" errored: ${safe}`,
      data: { message: safe },
    });
  });

  it("removes keys from a nested subagent's result as the child's update carries it", async () => {
    const step = (output: string) => ({
      phase: 'run_step_completed',
      data: { result: { id: 'step', tool_call: { output } } },
    });

    expect(await relay(GraphEvents.ON_SUBAGENT_UPDATE, step(`Subagent error: ${said}`))).toEqual(
      step(`Subagent error: ${safe}`),
    );
  });

  it('removes keys from the result the parent keeps, and leaves other results alone', async () => {
    const step = (output: string) => ({ result: { id: 'step', tool_call: { output } } });

    expect(await relay(GraphEvents.ON_RUN_STEP_COMPLETED, step(`Subagent error: ${said}`))).toEqual(
      step(`Subagent error: ${safe}`),
    );
    expect(await relay(GraphEvents.ON_RUN_STEP_COMPLETED, step(said))).toEqual(step(said));
  });
});

describe('createSubagentExecutionFailureReporter', () => {
  const detail = { subagentType: 'researcher', cause: 'unavailable', childRunId: 'child-run-1' };
  const generic = 'An error occurred while processing the request.';
  const failed = (status: number) => Object.assign(new Error('upstream detail text'), { status });

  it.each([
    ['a rate limit', failed(429), 'The model provider is limiting requests. Try again later.'],
    [
      'a mid-stream rate limit',
      Object.assign(new Error('Rate limit reached'), { code: 'rate_limit_exceeded' }),
      'The model provider is limiting requests. Try again later.',
    ],
    [
      'a reasoning tools refusal',
      Object.assign(
        new Error(
          '400 Function tools with reasoning_effort are not supported for gpt-6 in /v1/chat/completions.',
        ),
        { status: 400 },
      ),
      REASONING_TOOLS_MESSAGE,
    ],
    ['a failed sign-in', failed(401), generic],
    ['a provider outage', failed(503), generic],
    ['a failure with no status', new Error('upstream detail text'), generic],
    [
      'a dropped model stream',
      Object.assign(new TypeError('terminated'), { cause: { code: 'UND_ERR_SOCKET' } }),
      'The model provider closed the connection before the response finished. Try again.',
    ],
    [
      'a stalled model stream',
      Object.assign(new TypeError('terminated'), { cause: { code: 'UND_ERR_BODY_TIMEOUT' } }),
      'The model provider stopped sending the response, and the request timed out. Try again.',
    ],
    [
      'a cut-off tool call',
      Object.assign(new Error('truncated'), { name: 'OutputTruncationError' }),
      TOOL_CALL_TRUNCATED_MESSAGE,
    ],
    [
      'the step limit',
      Object.assign(new Error('Recursion limit reached'), { name: 'GraphRecursionError' }),
      'The agent reached its step limit before it finished.',
    ],
  ])('words %s as a failed main agent does', (_, error, message) => {
    const report = createSubagentExecutionFailureReporter({ protectionEnabled: false });

    expect(report(detail, error)).toBe(message);
  });

  const refused = 'The model provider refused the request.';

  it.each([400, 413, 422])('says that a %i request was refused', (status) => {
    const report = createSubagentExecutionFailureReporter({ protectionEnabled: false });

    expect(report(detail, failed(status))).toBe(refused);
  });

  it('says that a limit of the library was reached', () => {
    const report = createSubagentExecutionFailureReporter({ protectionEnabled: false });
    const limit = Object.assign(new Error('Agent handoff limit (3) reached'), {
      name: 'HandoffLimitError',
    });

    expect(report({ ...detail, cause: 'step_limit' }, limit)).toBe(
      'The agent reached its step limit before it finished.',
    );
  });

  it('goes by the status that the library found on a wrapped error', () => {
    const report = createSubagentExecutionFailureReporter({ protectionEnabled: false });
    const wrapped = new Error('upstream detail text');

    expect(report({ ...detail, status: 429 }, wrapped)).toBe(
      'The model provider is limiting requests. Try again later.',
    );
    expect(report({ ...detail, status: 400 }, wrapped)).toBe(refused);
  });

  it('does not report a child that was stopped on purpose as a failure', () => {
    const warn = jest.spyOn(logger, 'warn');
    warn.mockClear();
    const report = createSubagentExecutionFailureReporter({ protectionEnabled: false });

    expect(report({ ...detail, aborted: true }, new Error('aborted'))).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps the words of an error that the host raised', () => {
    const report = createSubagentExecutionFailureReporter({ protectionEnabled: false });
    const remote = new A2ARunError(ErrorTypes.A2A_UNAVAILABLE);

    expect(report(detail, remote)).toBe(remote.message);
  });

  it('logs a failure whose stack cannot be read', () => {
    const warn = jest.spyOn(logger, 'warn');
    warn.mockClear();
    const report = createSubagentExecutionFailureReporter({ protectionEnabled: true });
    const broken = Object.defineProperty(failed(500), 'stack', {
      get: () => {
        throw new Error('unreadable');
      },
    });

    expect(report(detail, broken)).toBe(generic);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('writes the error text to the log only, and not under a content policy', () => {
    const debug = jest.spyOn(logger, 'debug');
    const warn = jest.spyOn(logger, 'warn');

    createSubagentExecutionFailureReporter({ protectionEnabled: false })(detail, failed(500));
    expect(debug.mock.calls.join(' ')).toContain('upstream detail text');
    expect(warn.mock.calls.map(([message]) => message).join(' ')).toContain('status 500');

    debug.mockClear();
    createSubagentExecutionFailureReporter({ protectionEnabled: true })(detail, failed(500));
    expect(debug).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('upstream detail text');
  });
});
