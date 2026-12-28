import { Keyv } from 'keyv';
import * as sdk from '@modelcontextprotocol/sdk/client/auth.js';
import type { Request, Response } from 'express';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from './types';
import { getReplayablePendingMCPOAuthStartFromFlow } from './pending';
import { createMCPOAuthCallbackHandler } from './routes';
import { generateOAuthCsrfToken } from '~/oauth/csrf';
import { claimMCPOAuthCallback } from './callback';
import { FlowStateManager } from '~/flow/manager';
import { MCPOAuthHandler } from './handler';

const type = 'mcp_oauth';
const serverName = 'fixture-server';
const tokens = { access_token: 'fixture-access', token_type: 'Bearer' };

function attempt(userId: string, state: string): MCPOAuthFlowMetadata {
  return {
    userId,
    serverName,
    serverUrl: 'https://server.example/mcp',
    state,
    csrfAttemptBound: true,
    authorizationUrl: `https://issuer.example/authorize?state=${state}`,
    clientInfo: { client_id: 'fixture-client', redirect_uris: ['https://client.example/callback'] },
    codeVerifier: 'fixture-verifier',
    metadata: {
      issuer: 'https://issuer.example',
      authorization_endpoint: 'https://issuer.example/authorize',
      token_endpoint: 'https://issuer.example/token',
      response_types_supported: ['code'],
    },
  };
}

describe('cancelling an MCP sign-in', () => {
  const flowId = MCPOAuthHandler.generateFlowId('first-user', serverName);
  const secret = process.env.JWT_SECRET;
  let flows: FlowStateManager<MCPOAuthTokens>;

  beforeEach(async () => {
    process.env.JWT_SECRET = 'fixture-signing-key';
    jest.useFakeTimers();
    jest.spyOn(sdk, 'exchangeAuthorization').mockResolvedValue(tokens);
    flows = new FlowStateManager(new Keyv(), {
      ttl: 600_000,
      ci: true,
      retainedFailureTypes: [type],
    });
    await MCPOAuthHandler.initializeAttempt(flowId, attempt('first-user', 'first'), null, flows);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (secret == null) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = secret;
  });

  const cancel = async (id = flowId) => {
    const flow = await flows.getFlowState(id, type);
    await MCPOAuthHandler.cancelFlow(id, flow!, flows, 'User cancelled OAuth flow');
  };

  /** What a connection waiting on the sign-in ends with. */
  const wait = (id = flowId) =>
    flows.createFlow(id, type, {}, undefined, false).then(
      (result) => result,
      (error: Error) => error.message,
    );

  /** The provider redirect, as the callback route receives it; resolves to where it sends on. */
  const redirect = async (
    state: string,
    id = flowId,
    answer: Record<string, string> = { code: 'approved' },
  ) => {
    const handler = createMCPOAuthCallbackHandler({
      getFlowManager: () => flows,
      oauth: MCPOAuthHandler,
      claimCallback: claimMCPOAuthCallback,
      completeAuthorization: async ({ completeOAuthFlow }) => {
        await completeOAuthFlow({}, undefined, undefined, undefined);
      },
    });
    const csrf = generateOAuthCsrfToken(JSON.stringify([id, state]), process.env.JWT_SECRET);
    const to = jest.fn();
    await handler(
      {
        params: { serverName },
        query: { ...answer, state },
        cookies: { oauth_csrf: csrf },
      } as unknown as Request<{ serverName: string }>,
      { redirect: to } as unknown as Response,
      jest.fn(),
    );
    return to.mock.calls[0][0] as string;
  };

  const success = expect.stringContaining('/oauth/success');
  const refused = expect.stringContaining('/oauth/error?error=invalid_state');

  it('completes a sign-in approved within the grace period', async () => {
    const waiting = wait();
    await cancel();
    await jest.advanceTimersByTimeAsync(8_000);

    await expect(redirect('first')).resolves.toEqual(success);
    await jest.advanceTimersByTimeAsync(4_000);
    await expect(waiting).resolves.toMatchObject(tokens);
  });

  it('completes a callback that is still exchanging when the grace period ends', async () => {
    let answer!: (value: typeof tokens) => void;
    jest
      .spyOn(sdk, 'exchangeAuthorization')
      .mockReturnValue(new Promise<typeof tokens>((resolve) => (answer = resolve)));
    const waiting = wait();
    const landed = redirect('first');
    await jest.advanceTimersByTimeAsync(0);
    await cancel();
    await jest.advanceTimersByTimeAsync(30_000);
    answer(tokens);

    await expect(landed).resolves.toEqual(success);
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(waiting).resolves.toMatchObject(tokens);
  });

  it('ends the sign-in for whoever waits on it once the grace period passes', async () => {
    const waiting = wait();
    await cancel();
    await jest.advanceTimersByTimeAsync(12_000);

    await expect(waiting).resolves.toBe('User cancelled OAuth flow');
    await expect(redirect('first')).resolves.toEqual(refused);
  });

  it('keeps a callback that claims the sign-in while the waiter is ending it', async () => {
    const waiting = wait();
    await cancel();
    const observed = (await flows.getFlowState(flowId, type))!;
    const end = flows.failFlowIfCurrent.bind(flows);
    jest.spyOn(flows, 'failFlowIfCurrent').mockImplementationOnce(async (...args) => {
      /** The callback arrived inside the grace period; its claim lands only now. */
      const now = Date.now();
      jest.setSystemTime(observed.cancel!.at - 1);
      await flows.claimCallback(flowId, observed);
      jest.setSystemTime(now);
      return end(...args);
    });
    await jest.advanceTimersByTimeAsync(12_000);
    const issued = { ...tokens, obtained_at: Date.now() };
    await flows.completeFlowIfCurrent(flowId, type, observed.createdAt, 'first', issued);
    await jest.advanceTimersByTimeAsync(2_000);

    await expect(waiting).resolves.toMatchObject(tokens);
  });

  it('refuses a late callback when nothing waits on the sign-in, as after a restart', async () => {
    await cancel();
    await jest.advanceTimersByTimeAsync(10_000);

    await expect(redirect('first')).resolves.toEqual(refused);
  });

  it('does not extend the grace period when cancelled again', async () => {
    await cancel();
    await jest.advanceTimersByTimeAsync(8_000);
    await cancel();
    await jest.advanceTimersByTimeAsync(3_000);

    await expect(redirect('first')).resolves.toEqual(refused);
  });

  it('leaves a new attempt for the same server alone', async () => {
    await cancel();
    const observed = await flows.getFlowState(flowId, type);
    await MCPOAuthHandler.initializeAttempt(
      flowId,
      attempt('first-user', 'second'),
      observed,
      flows,
    );
    const waiting = wait();
    await jest.advanceTimersByTimeAsync(30_000);

    await expect(redirect('second')).resolves.toEqual(success);
    await jest.advanceTimersByTimeAsync(2_000);
    await expect(waiting).resolves.toMatchObject(tokens);
  });

  it('installs a new attempt when the cancelled one ends while it is being prepared', async () => {
    const waiting = wait();
    await cancel();
    const observed = await flows.getFlowState(flowId, type);
    await jest.advanceTimersByTimeAsync(12_000);
    await expect(waiting).resolves.toBe('User cancelled OAuth flow');

    await MCPOAuthHandler.initializeAttempt(
      flowId,
      attempt('first-user', 'second'),
      observed,
      flows,
    );

    await expect(redirect('second')).resolves.toEqual(success);
  });

  it('refuses the old callback once a new connect is preparing its replacement', async () => {
    await cancel();
    const observed = (await flows.getFlowState(flowId, type))!;
    await flows.endCancelledFlow(flowId, type, observed);

    await expect(redirect('first')).resolves.toEqual(refused);
    await expect(
      MCPOAuthHandler.initializeAttempt(flowId, attempt('first-user', 'second'), observed, flows),
    ).resolves.toBe(true);
  });

  it.each([
    ['after the waiter saw the cancel', 2_000],
    ['before the waiter looked again', 1],
    ['within the same millisecond', 0],
  ])('ends the old wait when a new connect replaces it %s', async (_when, delay) => {
    const waiting = wait();
    await cancel();
    await jest.advanceTimersByTimeAsync(delay);
    const observed = (await flows.getFlowState(flowId, type))!;
    await flows.endCancelledFlow(flowId, type, observed);
    await MCPOAuthHandler.initializeAttempt(
      flowId,
      attempt('first-user', 'second'),
      observed,
      flows,
    );
    await jest.advanceTimersByTimeAsync(2_000);

    await expect(waiting).resolves.toBe('User cancelled OAuth flow');
    await expect(redirect('second')).resolves.toEqual(success);
  });

  it('ends the old wait after the replacement is cancelled and replaced as well', async () => {
    const waiting = wait();
    for (const state of ['second', 'third']) {
      await cancel();
      await jest.advanceTimersByTimeAsync(1);
      const observed = (await flows.getFlowState(flowId, type))!;
      await flows.endCancelledFlow(flowId, type, observed);
      await MCPOAuthHandler.initializeAttempt(
        flowId,
        attempt('first-user', state),
        observed,
        flows,
      );
    }
    await jest.advanceTimersByTimeAsync(2_000);

    await expect(waiting).resolves.toBe('User cancelled OAuth flow');
  });

  it('reports a cancel made just before the sign-in would have timed out', async () => {
    flows = new FlowStateManager(new Keyv(), {
      ttl: 900_000,
      monitorTimeout: 600_000,
      ci: true,
      retainedFailureTypes: [type],
    });
    await MCPOAuthHandler.initializeAttempt(flowId, attempt('first-user', 'first'), null, flows);
    const waiting = wait();
    await jest.advanceTimersByTimeAsync(595_000);
    await cancel();
    await jest.advanceTimersByTimeAsync(10_000);

    await expect(waiting).resolves.toBe('User cancelled OAuth flow');
  });

  it('keeps a cancel made while a replacement attempt was being prepared', async () => {
    const observed = await flows.getFlowState(flowId, type);
    await cancel();

    await expect(
      MCPOAuthHandler.initializeAttempt(flowId, attempt('first-user', 'second'), observed, flows),
    ).resolves.toBe(false);
  });

  it('stays cancelled when the provider reports an error afterwards', async () => {
    const waiting = wait();
    await cancel();

    await redirect('first', flowId, { error: 'server_error' });

    await jest.advanceTimersByTimeAsync(2_000);
    await expect(waiting).resolves.toBe('User cancelled OAuth flow');
  });

  it('reads as ended once the grace period passes with nothing waiting', async () => {
    await cancel();
    await jest.advanceTimersByTimeAsync(10_000);

    await expect(flows.getFlowState(flowId, type)).resolves.toMatchObject({
      status: 'FAILED',
      error: 'User cancelled OAuth flow',
    });
  });

  it('leaves another user signing in to the same server alone', async () => {
    const other = MCPOAuthHandler.generateFlowId('second-user', serverName);
    await MCPOAuthHandler.initializeAttempt(other, attempt('second-user', 'other'), null, flows);
    await cancel();
    await jest.advanceTimersByTimeAsync(30_000);

    await expect(redirect('other', other)).resolves.toEqual(success);
  });

  it('stops offering the address of a cancelled sign-in at once', async () => {
    const before = await flows.getFlowState(flowId, type);
    expect(getReplayablePendingMCPOAuthStartFromFlow(before)).toBeDefined();

    await cancel();

    const after = await flows.getFlowState(flowId, type);
    expect(getReplayablePendingMCPOAuthStartFromFlow(after)).toBeUndefined();
  });
});
