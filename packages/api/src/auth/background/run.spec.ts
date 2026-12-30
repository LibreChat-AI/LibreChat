import express from 'express';
import request from 'supertest';
import type { NextFunction, Request, Response } from 'express';
import type { IUser } from '@librechat/data-schemas';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import type { BackgroundSignInSource } from './service';
import { createOpenIDSessionRefreshService } from '~/auth/openid/session';
import { resolveDirectOpenIDBearerConfig } from '~/mcp/openid';
import { captureChatTurnOrigin } from '~/agents/chat/origin';
import { BackgroundSignInRequiredError } from './errors';
import { createBackgroundSignInHttp } from './http';
import { resolveOboToken } from '~/mcp/oauth/obo';
import { resolveHeaders } from '~/utils/env';

/**
 * Follows the stored sign-in from admission to what a run sends, through the real session token
 * provider that every MCP path asks. Only the stored sign-in and the servers are stand-ins.
 */
const principal = { _id: 'user-1', id: 'user-1', provider: 'openid', openidId: 'subject' };
const sessionService = createOpenIDSessionRefreshService(
  {} as Parameters<typeof createOpenIDSessionRefreshService>[0],
);
const bearerServer = {
  type: 'streamable-http' as const,
  source: 'yaml' as const,
  url: 'https://mcp.example.test/mcp',
  headers: { Authorization: 'Bearer {{LIBRECHAT_OPENID_ACCESS_TOKEN}}' },
};

/** Runs `work` where a controller would, behind `attach`, with an empty Express session. */
async function run(
  work: (context: { user: IUser; upstream: UpstreamTokenProvider }) => Promise<unknown>,
  { owner = principal }: { owner?: typeof principal } = {},
) {
  let issued = 1;
  const source = jest.fn<ReturnType<BackgroundSignInSource>, Parameters<BackgroundSignInSource>>(
    async (options) => {
      if (options?.forceRefresh) issued += 1;
      return { access_token: `stored-${issued}`, expires_at: Math.floor(Date.now() / 1000) + 3600 };
    },
  );
  const http = createBackgroundSignInHttp({
    signIn: {
      source: async () => source,
      isEnabled: async () => true,
      isRequired: async () => true,
      begin: jest.fn(),
      recognize: jest.fn(),
      complete: jest.fn(),
      resolve: jest.fn(),
      provide: jest.fn(),
      status: jest.fn(),
      recheck: jest.fn(),
      revoke: jest.fn(),
    },
    runOfKey: async () => null,
    runOfChannelMessage: async () => null,
    getLogin: () => ({ redirectUri: 'https://chat.example.test/oauth/openid/callback' }),
    clientUrl: 'https://chat.example.test',
  });
  const app = express();
  app.post('/run', (req: Request, res: Response, next: NextFunction) => {
    Object.assign(req, { user: { ...principal }, session: {} });
    captureChatTurnOrigin(req, {
      triggered: true,
      schedule: { scheduleId: 'sch', scheduledFor: '2026-01-01T00:00:00.000Z', manual: false },
    });
    void http.attach(req as Parameters<typeof http.attach>[0], res, next);
  });
  app.post('/run', async (req: Request, res: Response) => {
    const { user } = req as unknown as { user: IUser };
    /** A copy, as a controller makes one before it loads tools. */
    const copy = { ...req } as unknown as Request;
    const upstream = sessionService.createOpenIDSessionTokenProvider({
      req: copy as never,
      user: owner === principal ? user : owner,
      tokenPreference: 'access_token',
    });
    try {
      res.json({ result: await work({ user, upstream }) });
    } catch (error) {
      res.status(500).json({ failure: (error as Error).message });
    }
  });
  const response = await request(app).post('/run');
  return { response, source };
}

it('sends the stored token to a model endpoint', async () => {
  const { response } = await run(async ({ user }) =>
    resolveHeaders({ headers: { 'X-User-Token': '{{LIBRECHAT_OPENID_ACCESS_TOKEN}}' }, user }),
  );
  expect(response.body.result).toEqual({ 'X-User-Token': 'stored-1' });
});

it('sends it to an MCP server that takes the user bearer, and replaces one it rejected', async () => {
  const { response } = await run(async ({ user, upstream }) => {
    const resolve = (forceRefresh: boolean) =>
      resolveDirectOpenIDBearerConfig({
        forceRefresh,
        config: bearerServer,
        upstreamTokenProvider: upstream,
      });
    return [await resolve(false), await resolve(true), user.federatedTokens?.access_token];
  });
  expect(response.body.result).toEqual([
    expect.objectContaining({ headers: { Authorization: 'Bearer stored-1' } }),
    expect.objectContaining({ headers: { Authorization: 'Bearer stored-2' } }),
    'stored-2',
  ]);
});

it('exchanges it on behalf of the user for an MCP server that needs that', async () => {
  const exchange = jest.fn(async (_user: IUser, _token: string) => ({ access_token: 'exchanged' }));
  const { response } = await run(async ({ user, upstream }) =>
    resolveOboToken(user, { target: 'api://mcp/.default' }, exchange, upstream),
  );
  expect(response.body.result).toMatchObject({ access_token: 'exchanged' });
  expect(exchange.mock.calls[0]?.[1]).toBe('stored-1');
});

it('asks again during the run, so a sign-in that ended stops the next call', async () => {
  const { response } = await run(async ({ user, upstream }) => {
    const exchange = jest.fn();
    const ended: UpstreamTokenProvider = async (options) => {
      await upstream(options);
      throw new BackgroundSignInRequiredError('missing');
    };
    await resolveOboToken(user, { target: 's' }, exchange, ended);
  });
  expect(response.status).toBe(500);
});

it('never hands it to another user', async () => {
  const { response, source } = await run(async ({ upstream }) => upstream(), {
    owner: { ...principal, _id: 'user-2', id: 'user-2' },
  });
  expect(response.status).toBe(500);
  expect(source).toHaveBeenCalledTimes(1);
});
