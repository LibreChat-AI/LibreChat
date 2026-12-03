import { Keyv } from 'keyv';
import * as sdk from '@modelcontextprotocol/sdk/client/auth.js';
import type { Request } from 'express';
import type { MCPOAuthFlowMetadata, MCPOAuthTokens } from './types';
import { generateOAuthCsrfToken } from '~/oauth/csrf';
import { claimMCPOAuthCallback } from './callback';
import { FlowStateManager } from '~/flow/manager';
import { MCPOAuthHandler } from './handler';

const type = 'mcp_oauth';
const userId = 'fixture-user';
const serverName = 'fixture-server';
const tenantId = 'fixture-tenant';
const id = MCPOAuthHandler.generateFlowId(userId, serverName, tenantId);
const metadata: MCPOAuthFlowMetadata = {
  userId,
  serverName,
  tenantId,
  serverUrl: 'https://server.example/mcp',
  state: 'first-authorization',
  csrfAttemptBound: true,
  clientInfo: { client_id: 'fixture-client', redirect_uris: ['https://client.example/callback'] },
  codeVerifier: 'fixture-verifier',
  metadata: {
    issuer: 'https://issuer.example',
    authorization_endpoint: 'https://issuer.example/authorize',
    token_endpoint: 'https://issuer.example/token',
    response_types_supported: ['code'],
  },
};
const tokens = { access_token: 'fixture-access', token_type: 'Bearer' };
const csrf = (state: string) =>
  generateOAuthCsrfToken(JSON.stringify([id, state]), process.env.JWT_SECRET);
const request = (cookies: Record<string, string>) => ({ cookies }) as Request;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('MCP OAuth callback attempt ownership', () => {
  let owner: FlowStateManager<MCPOAuthTokens>;
  let peer: FlowStateManager<MCPOAuthTokens>;
  const initial = process.env.JWT_SECRET;

  beforeEach(async () => {
    process.env.JWT_SECRET = 'fixture-signing-key';
    const store = new Keyv();
    owner = new FlowStateManager(store, { ttl: 30_000, ci: true });
    peer = new FlowStateManager(store, { ttl: 30_000, ci: true });
    await MCPOAuthHandler.initializeAttempt(id, metadata, null, owner);
  });

  afterEach(() => {
    if (initial == null) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = initial;
    jest.restoreAllMocks();
  });

  const admit = (manager: typeof owner, state = metadata.state, token = csrf(state)) =>
    claimMCPOAuthCallback(
      request({ oauth_csrf: token }),
      serverName,
      state,
      manager,
      MCPOAuthHandler,
    );

  it('exchanges once for two successful deliveries and recognizes the completed duplicate', async () => {
    const exchange = jest.spyOn(sdk, 'exchangeAuthorization').mockResolvedValue(tokens);
    const results = await Promise.all([admit(owner), admit(peer)]);
    expect(results.map(({ status }) => status).sort()).toEqual(['claimed', 'invalid_state']);
    const winner = results.find((result) => result.status === 'claimed')!;
    await expect(MCPOAuthHandler.resolveStateToFlowId(metadata.state, peer)).resolves.toBeNull();
    await expect(MCPOAuthHandler.resolveCallbackLocator(metadata.state, peer)).resolves.toEqual({
      flowId: id,
      pending: false,
    });
    await MCPOAuthHandler.completeOAuthFlow(
      id,
      'fixture-code',
      owner,
      {},
      undefined,
      undefined,
      winner.attempt,
    );
    expect(exchange).toHaveBeenCalledTimes(1);
    await expect(admit(peer, metadata.state, csrf('different-state'))).resolves.toEqual({
      status: 'csrf_validation_failed',
    });
    await expect(admit(peer)).resolves.toEqual({ status: 'completed' });
  });

  it('does not admit a receipt as a new callback while its attempt is pending', async () => {
    await expect(MCPOAuthHandler.retireCallbackLocator(metadata.state, id, owner)).resolves.toBe(
      true,
    );
    await expect(admit(peer)).resolves.toEqual({ status: 'invalid_state' });
    expect((await owner.getFlowState(id, type))?.callbackClaimed).toBeUndefined();
  });

  it.each(['success', 'error'])(
    'lets only the %s winner settle a success/error pair',
    async (first) => {
      const exchange = jest.spyOn(sdk, 'exchangeAuthorization').mockResolvedValue(tokens);
      const [claim, duplicate] = await Promise.all([admit(owner), admit(peer)]);
      expect(claim.status).toBe('claimed');
      expect(duplicate.status).toBe('invalid_state');
      if (claim.status !== 'claimed') throw new Error('fixture admission failed');
      if (first === 'error') {
        await owner.failFlowIfCurrent(
          id,
          type,
          claim.attempt.createdAt,
          claim.attempt.state,
          'Consent declined',
        );
      } else {
        await MCPOAuthHandler.completeOAuthFlow(
          id,
          'fixture-code',
          owner,
          {},
          undefined,
          undefined,
          claim.attempt,
        );
      }
      expect(exchange).toHaveBeenCalledTimes(first === 'error' ? 0 : 1);
      expect((await peer.getFlowState(id, type))?.status).toBe(
        first === 'error' ? 'FAILED' : 'COMPLETED',
      );
    },
  );

  it.each(['cancel', 'replace'])(
    'does not persist an in-flight exchange after %s',
    async (action) => {
      const exchanged = deferred<typeof tokens>();
      const started = deferred<void>();
      const exchange = jest.spyOn(sdk, 'exchangeAuthorization').mockImplementation(() => {
        started.resolve();
        return exchanged.promise;
      });
      const claim = await admit(owner);
      if (claim.status !== 'claimed') throw new Error('fixture admission failed');
      const persist = jest.fn();
      const rollback = jest.fn();
      const completion = MCPOAuthHandler.completeOAuthFlow(
        id,
        'fixture-code',
        owner,
        {},
        persist,
        rollback,
        claim.attempt,
      );
      const observed = await peer.getFlowState(id, type);
      await started.promise;
      if (action === 'cancel') {
        await MCPOAuthHandler.failFlowAndDeleteStateMapping(id, observed!, peer, 'User cancelled');
      } else {
        await expect(
          MCPOAuthHandler.initializeAttempt(
            id,
            { ...metadata, state: 'next-authorization' },
            observed,
            peer,
          ),
        ).resolves.toBe(true);
      }
      exchanged.resolve(tokens);
      await expect(completion).rejects.toThrow('cancelled before token persistence');
      expect(exchange).toHaveBeenCalledTimes(1);
      expect(persist).not.toHaveBeenCalled();
      expect(rollback).toHaveBeenCalledTimes(1);
      expect(await peer.getFlowState(id, type)).toMatchObject(
        action === 'cancel'
          ? { status: 'FAILED', error: 'User cancelled' }
          : { status: 'PENDING', metadata: { state: 'next-authorization' } },
      );
    },
  );

  it('keeps a replacement bound to its own cookie and preserves session fallback', async () => {
    const observed = await peer.getFlowState(id, type);
    const state = 'next-authorization';
    await MCPOAuthHandler.initializeAttempt(id, { ...metadata, state }, observed, peer);
    await expect(admit(owner, state, csrf(metadata.state))).resolves.toEqual({
      status: 'csrf_validation_failed',
    });
    await expect(
      claimMCPOAuthCallback(
        request({ oauth_session: generateOAuthCsrfToken(userId) }),
        serverName,
        state,
        owner,
        MCPOAuthHandler,
      ),
    ).resolves.toMatchObject({ status: 'claimed', metadata: { tenantId, state } });
  });
});
