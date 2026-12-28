import { ErrorTypes } from 'librechat-data-provider';
import type { GenerationErrorConfig } from '~/agents/failures/terminal';
import type { MCPLoadRequest } from './mcp';
import {
  createResponseContext,
  createResponseAggregator,
  buildAggregatedResponse,
  sendResponsesErrorResponse,
} from '~/agents/responses/service';
import {
  getMCPLoad,
  getMCPNote,
  endMCPLoad,
  refusedMCP,
  PreflightError,
  withRefusedMCP,
  noteMCPLoadFailure,
} from '~/agents/authority/readiness';
import {
  createChunk,
  sendFinalChunk,
  createFirstChunk,
  createOpenAIStreamTracker,
} from '~/agents/openai/handlers';
import { checkMCPLoad, asMCPLoadError, resolveMCPStrict, resolveEventMCPStrict } from './mcp';
import { createErrorResponse, buildNonStreamingResponse } from '~/agents/openai/service';
import { buildResponse, createResponseTracker } from '~/agents/responses/handlers';
import { getInitializationFailure } from '~/agents/failures/initialization';
import { getUserFacingGenerationError } from '~/agents/failures/terminal';
import { AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE } from '~/agents/errors';
import { restoreExecutionContext } from '~/agents/authority/context';
import { OpenIDReauthRequiredError } from '~/utils/oidc';
import { getMCPRequestContext } from '~/mcp/request';
import { asTurn } from '~/agents/chat/turn.helper';
import { IssuerError } from '~/mcp/oauth/issuer';

const deployment = (mcpStrict?: boolean) => ({
  endpoints: { agents: { remoteApi: mcpStrict == null ? {} : { mcpStrict } } },
});
const none = { getAgentApiKeyById: jest.fn(async () => null) };

/** A request whose tool load went without the warehouse server, which needed sign-in. */
function loaded(req: MCPLoadRequest): MCPLoadRequest {
  const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
  noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
  endMCPLoad(context, 'agent_a', [{ server: 'warehouse', listed: false }]);
  return req;
}

const event = (source: Record<string, unknown>): MCPLoadRequest => ({
  user: { id: 'owner' },
  ...asTurn({ triggered: true }),
  body: {
    agent_id: 'agent_a',
    clientRequestId: 'trigger_abc',
    agentTrigger: {
      version: 1,
      deliveryId: 'caller-key',
      event: { id: 'evt_1', type: 'review.submitted', occurredAt: 1_000, source },
    },
  },
});

describe('resolveMCPStrict', () => {
  it.each([
    [true, undefined, true],
    [false, true, false],
    [undefined, true, true],
    [undefined, undefined, false],
  ] as const)(
    "takes the key's choice (%s) over the deployment's (%s): strict %s",
    async (key, fallback, strict) => {
      const req: MCPLoadRequest = {
        user: { id: 'owner' },
        apiKeyId: 'key-1',
        apiKeyMCPStrict: key,
      };
      await expect(resolveMCPStrict(req, deployment(fallback), none)).resolves.toBe(strict);
      expect(none.getAgentApiKeyById).not.toHaveBeenCalled();
    },
  );

  it('follows the deployment for a run no key started', async () => {
    await expect(resolveMCPStrict({ user: { id: 'owner' } }, deployment(true), none)).resolves.toBe(
      true,
    );
    await expect(resolveMCPStrict({ user: { id: 'owner' } }, null, none)).resolves.toBe(false);
  });

  it('reads the choice of the key an event run was started by', async () => {
    const deps = { getAgentApiKeyById: jest.fn(async () => ({ mcpStrict: true })) };
    const req = event({ type: 'remote_api_key', id: 'key-evt' });
    await expect(resolveEventMCPStrict(req, deployment(false), deps)).resolves.toBe(true);
    expect(deps.getAgentApiKeyById).toHaveBeenCalledWith('key-evt', 'owner');
  });

  it("keeps a key's choice when its event run resumes from the saved job", async () => {
    const deps = { getAgentApiKeyById: jest.fn(async () => ({ mcpStrict: true })) };
    const owner = { id: 'owner', tenantId: 'tenant' };
    const saved = {
      userId: 'owner',
      tenantId: 'tenant',
      agent_id: 'agent_a',
      trigger: {
        subject: { kind: 'key' as const, id: 'key-evt' },
        delivery: {
          key: 'trigger_abc',
          event: { id: 'evt_1', type: 'review.submitted', occurredAt: 1_000 },
        },
      },
    };
    const context = restoreExecutionContext({ user: owner }, saved);
    // The owner's resume request is not the event's: only the restored context names the key.
    const req = loaded({ user: { id: 'owner' } });
    await expect(resolveEventMCPStrict(req, deployment(false), deps, context)).resolves.toBe(true);
    expect(deps.getAgentApiKeyById).toHaveBeenCalledWith('key-evt', 'owner');
    expect(() => checkMCPLoad(req)).toThrow(PreflightError);

    // A resumed run no key started stays as it was.
    const scheduled = restoreExecutionContext(
      { user: owner },
      {
        ...saved,
        trigger: undefined,
        scheduleId: 'schedule-1',
      },
    );
    const own: MCPLoadRequest = { user: { id: 'owner' } };
    await expect(resolveEventMCPStrict(own, deployment(true), deps, scheduled)).resolves.toBe(
      false,
    );
  });

  it("never makes a person's own chat, or an event no key posted, strict", async () => {
    const deps = { getAgentApiKeyById: jest.fn(async () => ({ mcpStrict: true })) };
    await expect(
      resolveEventMCPStrict({ user: { id: 'owner' } }, deployment(true), deps),
    ).resolves.toBe(false);
    await expect(
      resolveEventMCPStrict(event({ type: 'webhook', id: 'hook-1' }), deployment(true), deps),
    ).resolves.toBe(false);
    expect(deps.getAgentApiKeyById).not.toHaveBeenCalled();
  });
});

describe('checkMCPLoad', () => {
  it('refuses a strict run with the code and status of its servers, and keeps them', async () => {
    const req = loaded({ user: { id: 'owner' }, apiKeyId: 'key-1', apiKeyMCPStrict: true });
    await resolveMCPStrict(req, null, none);
    let refusal: unknown;
    try {
      checkMCPLoad(req);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(PreflightError);
    expect(refusal).toMatchObject({ code: 'mcp_reauth_required', status: 400 });
    const outcomes = [{ server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required' }];
    expect(refusedMCP(refusal)).toEqual(outcomes);
    expect(getMCPLoad(req)).toEqual(outcomes);
  });

  it('lets any other run go on without the servers, and names them as skipped', async () => {
    const req = loaded({ user: { id: 'owner' }, apiKeyId: 'key-1' });
    await resolveMCPStrict(req, null, none);
    const skipped = [
      { server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required', skipped: true },
    ];
    expect(checkMCPLoad(req)).toEqual(skipped);
    expect(getMCPLoad(req)).toEqual(skipped);
  });

  it('names nothing for a run whose servers all loaded', async () => {
    const req: MCPLoadRequest = { user: { id: 'owner' }, apiKeyId: 'key-1', apiKeyMCPStrict: true };
    await resolveMCPStrict(req, null, none);
    expect(checkMCPLoad(req)).toBeUndefined();
    expect(getMCPLoad(req)).toBeUndefined();
  });
});

describe('asMCPLoadError', () => {
  const missing = Object.assign(new Error('MCP tools unavailable'), {
    code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
  });

  it("turns a strict run's missing MCP tools into the refusal its servers amount to", async () => {
    const req = loaded({ user: { id: 'owner' }, apiKeyId: 'key-1', apiKeyMCPStrict: true });
    await resolveMCPStrict(req, null, none);
    const error = asMCPLoadError(req, missing);
    expect(error).toBeInstanceOf(PreflightError);
    expect(error).toMatchObject({ code: 'mcp_reauth_required', status: 400 });
  });

  it("turns a strict run stopped at a server's credential into the refusal it amounts to", async () => {
    const rejected = new OpenIDReauthRequiredError('Please sign in again');
    const req: MCPLoadRequest = { user: { id: 'owner' }, apiKeyId: 'key-1', apiKeyMCPStrict: true };
    await resolveMCPStrict(req, null, none);
    const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
    // Another agent's server is still retrying in the same request: it is not this agent's.
    noteMCPLoadFailure(context, 'calendar', { error: new Error('connect ECONNREFUSED') });
    // The rejected credential ends the load here, before `endMCPLoad`.
    noteMCPLoadFailure(context, 'warehouse', { error: rejected });
    expect(asMCPLoadError(req, rejected, 'agent_a')).toMatchObject({
      code: 'mcp_reauth_required',
      status: 400,
      outcomes: [{ server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required' }],
    });
    expect(getMCPLoad(req)).toEqual([
      { server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required' },
    ]);

    const lax: MCPLoadRequest = { user: { id: 'owner' }, apiKeyId: 'key-1' };
    await resolveMCPStrict(lax, null, none);
    expect(asMCPLoadError(lax, rejected)).toBe(rejected);
    // Any other failure of a strict run is its own.
    const other = new Error('boom');
    expect(asMCPLoadError(req, other)).toBe(other);
  });

  it('names the servers a run that is not strict was refused for, keeping its 503', async () => {
    const lax = loaded({ user: { id: 'owner' }, apiKeyId: 'key-1' });
    await resolveMCPStrict(lax, null, none);
    const cause = new Error('connect ECONNREFUSED');
    const error = asMCPLoadError(
      lax,
      Object.assign(new Error('MCP tools unavailable', { cause }), {
        name: 'AgentToolInitializationError',
        code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
      }),
    );
    const outcomes = [{ server: 'warehouse', agentId: 'agent_a', status: 'mcp_reauth_required' }];
    expect(error).not.toBeInstanceOf(PreflightError);
    expect(error).toMatchObject({
      name: 'AgentToolInitializationError',
      message: 'MCP tools unavailable',
      code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
      status: 503,
      statusCode: 503,
      cause,
    });
    expect(refusedMCP(error)).toEqual(outcomes);
    expect(withRefusedMCP({ error: {} }, error)).toEqual({ error: {}, mcp: outcomes });
    expect(getMCPLoad(lax)).toEqual(outcomes);
    // A refusal is never wrapped twice.
    expect(asMCPLoadError(lax, error)).toBe(error);
  });

  it('leaves the error of a run that recorded no server, and any other error', async () => {
    const lax = loaded({ user: { id: 'owner' }, apiKeyId: 'key-1' });
    await resolveMCPStrict(lax, null, none);
    const other = new OpenIDReauthRequiredError('Please sign in again');
    expect(asMCPLoadError(lax, other)).toBe(other);

    const bare: MCPLoadRequest = { user: { id: 'owner' }, apiKeyId: 'key-1' };
    await resolveMCPStrict(bare, null, none);
    expect(asMCPLoadError(bare, missing)).toBe(missing);

    const empty: MCPLoadRequest = {
      user: { id: 'owner' },
      apiKeyId: 'key-1',
      apiKeyMCPStrict: true,
    };
    await resolveMCPStrict(empty, null, none);
    expect(asMCPLoadError(empty, missing)).toBe(missing);
    expect(refusedMCP(missing)).toBeUndefined();
  });
});

describe('the servers a run went without, on the wire', () => {
  const skipped = [
    {
      server: 'warehouse',
      agentId: 'agent_a',
      status: 'mcp_unavailable' as const,
      skipped: true as const,
    },
  ];
  const chat = { requestId: 'chatcmpl-1', model: 'agent_a', created: 1 };
  const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

  it('puts them on the first chunk and the completion of a chat run, and nowhere else', () => {
    expect(createFirstChunk({ ...chat, mcp: skipped })).toMatchObject({
      choices: [{ delta: { role: 'assistant' } }],
      mcp: skipped,
    });
    expect(createChunk({ ...chat, mcp: skipped }, { content: 'hi' })).not.toHaveProperty('mcp');
    expect(createFirstChunk(chat)).not.toHaveProperty('mcp');
    expect(
      buildNonStreamingResponse({ ...chat, mcp: skipped }, 'hi', '', new Map(), usage),
    ).toMatchObject({ object: 'chat.completion', mcp: skipped });
    expect(buildNonStreamingResponse(chat, 'hi', '', new Map(), usage)).not.toHaveProperty('mcp');
  });

  it('repeats them on the last chunk only when a subagent added one during the run', () => {
    const last = (named: typeof skipped | undefined, mcp: typeof skipped | undefined) => {
      const frames: string[] = [];
      sendFinalChunk({
        writer: { write: (frame) => frames.push(frame) > 0 },
        context: { ...chat, mcp },
        tracker: createOpenAIStreamTracker(named),
      });
      return JSON.parse(frames[0].slice('data: '.length));
    };
    const grown = [...skipped, { ...skipped[0], agentId: 'agent_child' }];

    expect(last(undefined, skipped)).toMatchObject({ mcp: skipped });
    expect(last(skipped, grown)).toMatchObject({ mcp: grown });
    expect(last(skipped, [...skipped])).not.toHaveProperty('mcp');
    expect(last(undefined, undefined)).not.toHaveProperty('mcp');
  });

  it('puts them on a Response', () => {
    const context = { ...createResponseContext({ model: 'agent_a', input: 'hi' }), mcp: skipped };
    expect(buildResponse(context, createResponseTracker(), 'completed')).toMatchObject({
      mcp: skipped,
    });
    expect(buildAggregatedResponse(context, createResponseAggregator())).toMatchObject({
      mcp: skipped,
    });
    const plain = createResponseContext({ model: 'agent_a', input: 'hi' });
    expect(buildAggregatedResponse(plain, createResponseAggregator())).not.toHaveProperty('mcp');
  });

  it("names a refusal's servers beside the error, on both protocols", () => {
    const refused = [{ server: 'warehouse', status: 'mcp_reauth_required' as const }];
    const refusal = new PreflightError(refused);
    const body = createErrorResponse('not ready', 'invalid_request_error', refusal.code);
    expect(withRefusedMCP(body, refusal)).toEqual({
      error: {
        message: 'not ready',
        type: 'invalid_request_error',
        param: null,
        code: 'mcp_reauth_required',
      },
      mcp: refused,
    });
    // Any other failure leaves the body as it was.
    expect(withRefusedMCP(body, new Error('boom'))).toBe(body);
    expect(withRefusedMCP(body, undefined)).toBe(body);

    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const reply = res as unknown as Parameters<typeof sendResponsesErrorResponse>[0];
    sendResponsesErrorResponse(reply, 400, 'not ready', 'invalid_request', refusal.code, refusal);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({ mcp: refused }));
    sendResponsesErrorResponse(reply, 500, 'boom', 'server_error', 'x', new Error('boom'));
    expect(res.json).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ mcp: expect.anything() }),
    );
  });
});

describe('servers whose sign-in was refused', () => {
  const refused = (req: MCPLoadRequest, servers: string[]): MCPLoadRequest => {
    const context = getMCPRequestContext(req, undefined, { cleanupOnResponse: false });
    noteMCPLoadFailure(context, 'sales', { reason: 'sign_in_refused' });
    noteMCPLoadFailure(context, 'mail', { error: new IssuerError('mail') });
    noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
    endMCPLoad(
      context,
      'agent_a',
      servers.map((server) => ({ server, listed: false })),
    );
    return req;
  };

  it('are a note on the reply of a run that goes on without them, each named once', () => {
    const req = refused({ user: { id: 'owner' } }, ['sales', 'mail', 'warehouse']);
    endMCPLoad(getMCPRequestContext(req), 'agent_b', [{ server: 'sales', listed: false }]);

    expect(checkMCPLoad(req)).toContainEqual({
      server: 'sales',
      agentId: 'agent_a',
      status: 'mcp_reauth_required',
      signInRefused: true,
      skipped: true,
    });
    expect(getMCPNote(req)).toEqual({ mcpRefused: ['sales', 'mail'] });
  });

  it('leave no note when a server only needs a sign-in, or none is missing', () => {
    const waiting = refused({ user: { id: 'owner' } }, ['warehouse']);
    checkMCPLoad(waiting);

    expect(getMCPNote(waiting)).toBeUndefined();
    expect(getMCPNote({})).toBeUndefined();
  });

  const policy: GenerationErrorConfig = {
    filters: {
      messages: {
        pii: { starterPatterns: [], customPatterns: [{ id: 'a', label: 'a', regex: 'PRIVATE' }] },
      },
    },
  };

  it.each<[string, GenerationErrorConfig]>([
    ['', {}],
    [' under a content policy', policy],
  ])('are named in the error of a run that cannot start%s', (_when, config) => {
    const req = refused({ user: { id: 'owner' } }, ['sales', 'warehouse']);
    const missing = Object.assign(new Error('MCP tools unavailable'), {
      code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
    });
    const text = getUserFacingGenerationError(asMCPLoadError(req, missing), config, 'fallback');
    const [sentence, payload] = text.split('\n');

    expect(sentence).toContain('its sign-in provider could not be confirmed');
    expect(JSON.parse(payload)).toEqual({
      type: ErrorTypes.MCP_SIGN_IN_REFUSED,
      servers: ['sales'],
    });
  });

  it('are named in the answer of a chat that could not start, which keeps its status and code', () => {
    const req = refused({ user: { id: 'owner' } }, ['sales', 'warehouse']);
    const missing = Object.assign(new Error('MCP tools unavailable'), {
      code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
    });
    const answer = {
      status: 503,
      code: AGENT_EXPECTED_MCP_TOOLS_UNAVAILABLE,
      error: 'MCP tools unavailable',
    };

    expect(getInitializationFailure(asMCPLoadError(req, missing))).toEqual({
      ...answer,
      type: ErrorTypes.MCP_SIGN_IN_REFUSED,
      servers: ['sales'],
    });
    const waiting = refused({ user: { id: 'owner' } }, ['warehouse']);
    expect(getInitializationFailure(asMCPLoadError(waiting, missing))).toEqual({
      ...answer,
      type: ErrorTypes.HOST_ERROR,
    });
  });
});
