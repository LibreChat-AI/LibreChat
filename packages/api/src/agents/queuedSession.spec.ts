import express from 'express';
import request from 'supertest';
import crypto from 'node:crypto';
import session from 'express-session';
import type { IUser } from '@librechat/data-schemas';
import type { AgentQueuedTurnHttpDeps } from './queuedTurnHttp';
import type { UpstreamTokenProvider } from '~/mcp/oauth/obo';
import {
  createAuthIdentityContext,
  createOpenIDRefreshIdentityTuple,
  isOpenIDSessionIdentityMatch,
  serializeAuthIdentityTuple,
} from '~/utils/identity';
import { captureChatTurnOrigin, AGENT_QUEUED_TURN_SOURCE } from './chat/origin';
import { createOpenIDSessionRefreshService } from '~/auth/openid/session';
import { createAgentQueuedTurnEnqueueHandlers } from './queuedTurnHttp';
import { createQueuedSessionMiddleware } from './queuedSession';
import { resolveOboToken } from '~/mcp/oauth/obo';

const key = 'ab'.repeat(32);
const user = {
  id: '507f191e810c19729de860ea',
  provider: 'openid',
  openidId: 'subject',
  openidIssuer: 'https://issuer.test',
};
const body = {
  conversationId: 'conversation-1',
  parentMessageId: 'assistant-1',
  clientRequestId: 'request-1',
  text: 'Read my calendar',
};
const tokens = {
  appUserId: user.id,
  openidSubject: user.openidId,
  openidIssuer: user.openidIssuer,
  lastRefreshedAt: Date.now() - 60000,
  expiresAt: Date.now() + 600000,
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  accessToken: 'old-access',
  refreshToken: 'old-refresh',
};

async function enqueue() {
  let saved:
    | Parameters<AgentQueuedTurnHttpDeps['methods']['enqueueAgentQueuedTurn']>[0]
    | undefined;
  const methods = {
    getConvo: async () => ({ agent_id: 'agent_1', endpoint: 'agents' }),
    getAgentQueuedTurnByClientRequestId: async () => null,
    enqueueAgentQueuedTurn: async (input: typeof saved) => {
      saved = input;
      return {
        turn: { ...input, queuedTurnId: 'turn-1', status: 'queued', createdAt: new Date() },
        replayed: false,
      };
    },
    listActiveAgentQueuedTurns: async () => [],
  } as unknown as AgentQueuedTurnHttpDeps['methods'];
  const handlers = createAgentQueuedTurnEnqueueHandlers(() => ({
    methods,
    getKey: () => key,
    lifecycle: { schedule: jest.fn(), cancel: jest.fn() },
  }));
  const app = express();
  app.post(
    '/',
    express.json(),
    (req, res, next) => {
      Object.assign(req, {
        user,
        authStrategy: 'openidJwt',
        sessionID: 'browser-session',
        session: { openidTokens: tokens },
      });
      next();
    },
    handlers.enqueueV2,
  );
  const response = await request(app).post('/').send(body).expect(202);
  expect(JSON.stringify(saved)).not.toMatch(/browser-session|old-access|old-refresh/);
  expect(response.body.receipt).not.toHaveProperty('openidSession');
  return saved?.openidSession;
}

type RefreshDeps = Parameters<typeof createOpenIDSessionRefreshService>[0];
const refresh: Partial<RefreshDeps> = {
  crypto,
  isEnabled: () => true,
  jwt: { decode: () => null, verify: jest.fn() },
  createAuthIdentityContext,
  createOpenIDRefreshIdentityTuple,
  isOpenIDSessionIdentityMatch,
  serializeAuthIdentityTuple,
  logger: { debug: jest.fn(), warn: jest.fn(), error: jest.fn(), info: jest.fn() },
  assertOpenIDRefreshSessionGenerationAvailable: async () => true,
};
const { createOpenIDSessionTokenProvider } = createOpenIDSessionRefreshService(
  refresh as RefreshDeps,
);

async function dispatch(store: session.MemoryStore, account = user) {
  const openidSession = await enqueue();
  if (!openidSession) throw new Error('Queue lost the browser session');
  const app = express();
  let provide: UpstreamTokenProvider | undefined;
  app.post(
    '/',
    express.json(),
    (req, res, next) => {
      Object.assign(req, { user: account, session: {}, sessionStore: store });
      captureChatTurnOrigin(req, { triggered: true, body: req.body });
      next();
    },
    createQueuedSessionMiddleware({
      getKey: () => key,
      createOpenIDSessionTokenProvider,
      getQueuedOpenIDSession: async () => ({
        openidSession,
        clientRequestId: body.clientRequestId,
      }),
    }),
    (req, res) => {
      provide = createOpenIDSessionTokenProvider({
        req,
        user: account,
        tokenPreference: 'access_token',
      });
      res.sendStatus(200);
    },
  );
  await request(app)
    .post('/')
    .send({
      ...body,
      clientRequestId: 'delivery',
      agentContinuationAdmission: {
        source: AGENT_QUEUED_TURN_SOURCE,
        sourceId: 'turn-1',
        claimId: 'claim',
        claimBy: 'worker',
      },
    })
    .expect(200);
  if (!provide) throw new Error('Missing token provider');
  return provide;
}

function save(store: session.MemoryStore, openidTokens?: typeof tokens) {
  const cookie = new session.Cookie();
  cookie.maxAge = 600000;
  const data = { cookie, openidTokens };
  store.set('browser-session', data);
}

it('uses the live token at OBO exchange time and stops after sign-out', async () => {
  const store = new session.MemoryStore();
  save(store, tokens);
  const provide = await dispatch(store);
  save(store, { ...tokens, accessToken: 'rotated' });
  const exchange = async (_user: IUser, assertion: string) => ({
    access_token: 'delegated-' + assertion,
  });
  const call = () =>
    resolveOboToken(user as IUser, { scopes: 'api://mcp/.default' }, exchange, provide);
  await expect(call()).resolves.toMatchObject({ access_token: 'delegated-rotated' });
  save(store);
  await expect(call()).rejects.toMatchObject({ reason: 'session_refresh_failed' });
});

it.each([
  ['missing', undefined],
  ['expired', { ...tokens, expiresAt: Date.now() - 1 }],
  ['another user', { ...tokens, appUserId: 'different' }],
  ['another subject', { ...tokens, openidSubject: 'different' }],
  ['another tenant', { ...tokens, tenantId: 'different' }],
  ['another issuer', { ...tokens, openidIssuer: 'https://other.test' }],
] as const)('rejects an unusable queued session (%s)', async (_label, data) => {
  const store = new session.MemoryStore();
  if (data) save(store, data);
  const provide = await dispatch(store);
  await expect(provide()).rejects.toThrow('Queued OpenID session is no longer available');
});

it('rejects a browser session revoked by a credential change before dispatch', async () => {
  const store = new session.MemoryStore();
  save(store, tokens);
  const account = { ...user, credentialsChangedAt: new Date() };
  const provide = await dispatch(store, account);
  await expect(provide()).rejects.toThrow('Queued OpenID session is no longer available');
});

it('keeps a session store timeout retryable and reads the session on the next attempt', async () => {
  const store = new session.MemoryStore();
  save(store, tokens);
  const provide = await dispatch(store);
  jest.spyOn(store, 'get').mockImplementationOnce((_id, callback) => {
    callback(Object.assign(new Error('Store read failed'), { code: 'ETIMEDOUT' }));
  });
  await expect(
    resolveOboToken(user as IUser, { scopes: 'read' }, jest.fn(), provide),
  ).rejects.toMatchObject({ reason: 'session_refresh_failed', retryable: true });
  await expect(provide()).resolves.toMatchObject({ access_token: tokens.accessToken });
});
