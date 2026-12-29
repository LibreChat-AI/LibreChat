const express = require('express');
const request = require('supertest');
const { PermissionBits } = require('librechat-data-provider');

const mockAccess = jest.fn(() => (req, res, next) => {
  if (req.headers['x-test-share'] !== 'yes') return res.sendStatus(403);
  next();
});
jest.mock('~/server/middleware', () => ({
  canAccessAgentResource: (...args) => mockAccess(...args),
  checkBan: (_req, _res, next) => next(),
  requireJwtAuth: (req, res, next) => {
    if (req.headers['x-test-owner'] !== 'yes') return res.sendStatus(401);
    next();
  },
  requireSameOrigin: (req, res, next) => {
    if (req.headers.origin !== 'https://fixture.example') return res.sendStatus(403);
    next();
  },
}));
jest.mock('../agents/middleware', () => ({
  checkRemoteAgentsFeature: (req, res, next) => {
    if (req.headers['x-test-enabled'] !== 'yes') return res.sendStatus(403);
    next();
  },
}));
jest.mock('~/server/services/Channels', () => {
  const handler = (name) => (_req, res) => res.json({ handler: name });
  const names = [
    'admit',
    'claim',
    'noticed',
    'stopThread',
    'renew',
    'yieldLease',
    'advance',
    'uploadInboundFile',
    'skipInboundFile',
    'prepareResponse',
    'bindResponse',
    'cancel',
    'retry',
    'review',
    'submitReview',
    'tell',
    'shown',
    'post',
    'plan',
    'planProgress',
    'beginProgress',
    'settleProgress',
    'beginPreview',
    'settlePreview',
    'reconcileProgress',
    'reconcileDelivery',
    'begin',
    'settle',
    'checkpointUpload',
    'artifact',
    'commit',
  ];
  return {
    ...Object.fromEntries(
      [
        'list',
        'create',
        'manifest',
        'update',
        'remove',
        'bundle',
        'started',
        'getThread',
        'putThread',
      ].map((name) => [name, handler(name)]),
    ),
    runs: Object.fromEntries(names.map((name) => [name, handler(name)])),
    assistant: { thread: handler('assistant.thread') },
    home: { home: handler('home.home') },
    identityHandlers: Object.fromEntries(
      ['inspectActor', 'issue', 'confirm', 'reply', 'preview', 'accept', 'list', 'revoke'].map(
        (name) => [name, handler(`identity.${name}`)],
      ),
    ),
    feedbackHandlers: { reaction: handler('reaction') },
    linkHandlers: {
      ...Object.fromEntries(
        ['summary', 'page', 'revoke', 'revokeAll'].map((name) => [name, handler(`links.${name}`)]),
      ),
      known: (req, _res, next) =>
        ['slack', 'discord'].includes(req.params.provider) ? next() : next('route'),
    },
  };
});
const mockLimited = [];
jest.mock('~/server/services/DiscordLimits', () => {
  const limiter = (name) => (_req, _res, next) => {
    mockLimited.push(name);
    next();
  };
  return Object.fromEntries(
    ['reads', 'writes', 'inspect', 'page'].map((name) => [name, limiter(name)]),
  );
});
jest.mock('~/server/services/DiscordManagement', () =>
  Object.fromEntries(
    [
      'callback',
      'agentBindings',
      'binding',
      'bind',
      'unbind',
      'commands',
      'applications',
      'guilds',
      'disconnect',
      'configure',
      'remove',
      'connect',
      'cancel',
    ].map((name) => [name, (_req, res) => res.json({ handler: `discord.${name}` })]),
  ),
);

const app = express();
app.use(express.json());
app.use('/channels', require('../channels'));
app.use('/agents/:agentId/channels', require('../agents/channels'));
const accessOptions = mockAccess.mock.calls[0][0];

it.each([
  ['post', '', 'admit'],
  ['post', '/claim', 'claim'],
  ['post', '/stop-thread', 'stopThread'],
  ['post', '/run/renew', 'renew'],
  ['post', '/run/yield', 'yieldLease'],
  ['post', '/run/advance', 'advance'],
  ['post', '/run/files', 'uploadInboundFile'],
  ['post', '/run/files/skip', 'skipInboundFile'],
  ['post', '/run/response/prepare', 'prepareResponse'],
  ['post', '/run/response/bind', 'bindResponse'],
  ['post', '/run/cancel', 'cancel'],
  ['post', '/run/retry', 'retry'],
  ['post', '/run/review', 'review'],
  ['post', '/run/review/decision', 'submitReview'],
  ['post', '/run/noticed', 'noticed'],
  ['post', '/run/tell', 'tell'],
  ['post', '/run/shown', 'shown'],
  ['post', '/run/post', 'post'],
  ['post', '/run/plan', 'plan'],
  ['post', '/run/progress/plan', 'planProgress'],
  ['post', '/run/progress/begin', 'beginProgress'],
  ['post', '/run/progress/settle', 'settleProgress'],
  ['post', '/run/preview/begin', 'beginPreview'],
  ['post', '/run/preview/settle', 'settlePreview'],
  ['post', '/run/progress/reconcile', 'reconcileProgress'],
  ['post', '/run/delivery/begin', 'begin'],
  ['post', '/run/delivery/settle', 'settle'],
  ['post', '/run/delivery/reconcile', 'reconcileDelivery'],
  ['post', '/run/delivery/checkpoint', 'checkpointUpload'],
  ['post', '/run/artifacts/artifact', 'artifact'],
  ['post', '/run/commit', 'commit'],
])('routes %s /runs%s to the guarded %s handler', async (method, suffix, handler) => {
  const result = await request(app)[method](`/channels/service/channel/runs${suffix}`).expect(200);
  expect(result.body).toEqual({ handler });
});

it('mounts the bound gateway bundle and its start report', async () => {
  const bundle = await request(app).get('/channels/service/slack/tenant/channel').expect(200);
  expect(bundle.body).toEqual({ handler: 'bundle' });
  const started = await request(app)
    .post('/channels/service/slack/tenant/channel/started')
    .expect(200);
  expect(started.body).toEqual({ handler: 'started' });
});

it('mounts feedback and service-side actor confirmation separately', async () => {
  const result = await request(app)
    .post('/channels/service/channel/reactions')
    .expect(200, { handler: 'reaction' });
  expect(result.body.handler).toBe('reaction');
  await request(app)
    .post('/channels/service/channel/identity/actor/confirm')
    .expect(200, { handler: 'identity.confirm' });
  await request(app)
    .post('/channels/service/channel/identity/actor/reply')
    .expect(200, { handler: 'identity.reply' });
});

it('requires browser authentication and same-origin checks before link acceptance', async () => {
  const denied = await request(app).post('/channels/links/accept').expect(401);
  expect(denied.status).toBe(401);
  await request(app).post('/channels/links/accept').set('x-test-owner', 'yes').expect(403);
  mockLimited.length = 0;
  await request(app)
    .post('/channels/links/accept')
    .set('x-test-owner', 'yes')
    .set('Origin', 'https://fixture.example')
    .expect(200, { handler: 'identity.accept' });
  expect(mockLimited).toEqual(['writes']);
});

it('requires feature policy and Agent SHARE for management routes', async () => {
  expect(accessOptions).toEqual({
    requiredPermission: PermissionBits.SHARE,
    resourceIdParam: 'agentId',
  });
  await request(app).post('/agents/agent/channels').expect(403);
  await request(app).post('/agents/agent/channels').set('x-test-enabled', 'yes').expect(403);
  await request(app)
    .post('/agents/agent/channels')
    .set('x-test-enabled', 'yes')
    .set('x-test-share', 'yes')
    .expect(200, { handler: 'create' });
});

it.each([
  ['/channels/discord/agents/agent/bindings', 'discord.agentBindings', ['reads']],
  ['/channels/discord/agents/agent/binding?inspect=true', 'discord.binding', ['inspect']],
  ['/channels/discord/apps/1/commands?revision=r', 'discord.commands', ['reads']],
  ['/channels/discord/apps', 'discord.applications', ['reads']],
  ['/channels/discord/guilds', 'discord.guilds', ['reads']],
  ['/channels/links', 'identity.list', ['reads']],
  ['/channels/links/summary', 'links.summary', ['reads']],
  ['/channels/links/discord', 'links.page', ['page']],
])('GET %s runs %s behind the Discord read limiters %j', async (path, handler, limiters) => {
  mockLimited.length = 0;
  await request(app).get(path).set('x-test-owner', 'yes').expect(200, { handler });
  expect(mockLimited).toEqual(limiters);
});

it.each([
  ['/channels/links/discord/link', 'links.revoke'],
  ['/channels/links/slack', 'links.revokeAll'],
])('DELETE %s runs %s behind the Discord write limiter', async (path, handler) => {
  mockLimited.length = 0;
  await request(app)
    .delete(path)
    .set('x-test-owner', 'yes')
    .set('Origin', 'https://fixture.example')
    .expect(200, { handler });
  expect(mockLimited).toEqual(['writes']);
});
