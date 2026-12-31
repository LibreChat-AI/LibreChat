import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { Readable } from 'node:stream';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  createModels,
  createMethods,
  createChannelIdentityStorage,
  createChannelRunStorage,
  createResponseStorage,
  hashToken,
  tenantStorage,
  runAsSystem,
} from '@librechat/data-schemas';
import {
  PermissionBits,
  Permissions,
  PermissionTypes,
  FileSources,
  channelConfigSchema,
  CHANNEL_RUN_MAX_JSON_BYTES,
  CHANNEL_DELIVERY_PARTS_HARD_MAX,
  CHANNEL_DELIVERY_TEXT_MAX_CHARS,
  CHANNEL_DELIVERY_PRESENTATION_MAX_BYTES,
} from 'librechat-data-provider';
import type {
  ChannelRunAdmission,
  ChannelIdentityResult,
  ChannelRunSnapshot,
  ChannelRunSummary,
  ChannelDeliveryPlan,
  ChannelRunLive,
} from 'librechat-data-provider';
import type { IUser, AgentChannelRecord, ChannelRunRecord } from '@librechat/data-schemas';
import type { ChannelResponseCredentialDependencies } from './credentials';
import type { BackgroundResponsesHost } from '~/agents/responses/host';
import type { ApiKeyAuthRequest } from '~/apiKeys/middleware';
import type { ChannelLinkIssueOptions } from './identity';
import type { SlackIdentity } from './service';
import { createChannelAuthority, channelExternalIdentity } from './authority';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';
import { canonicalResponseJSON } from '~/agents/responses/background';
import { createChannelResponseCredentials } from './credentials';
import { ContentFilterError } from '~/middleware/contentFilter';
import { createRequireApiKeyAuth } from '~/apiKeys/middleware';
import { createChannelArtifactService } from './artifacts';
import { createChannelCleanupRuntime } from './cleanup';
import { ChannelExecutionError } from './execution';
import { createChannelHandlers } from './service';
import { createChannelRunHandlers } from './runs';
import { createSlackAppCheck } from './appCheck';

let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
let models: ReturnType<typeof createModels>;
let authority: ReturnType<typeof createChannelAuthority>;
let storage: ReturnType<typeof createChannelRunStorage>;
let users: IUser[];
let acl: Map<string, number>;
let invoked: ChannelRunRecord[];
let advanceError: ChannelExecutionError | undefined;
let retired: ChannelRunRecord[];
let retirement: 'stopped' | 'pending';
let artifactRead: () => Promise<void>;
let nextSnapshot: ChannelRunSnapshot;
let nextLive: ChannelRunLive | undefined;
const requireSignIn = jest.fn(
  async (_channel: AgentChannelRecord, _externalUserId: string, _userId: string) => undefined,
);
let summarize: jest.Mock<Promise<ChannelRunSummary>, [ChannelRunRecord, ChannelRunSnapshot]>;
let responseCredential: jest.Mock<Promise<string>, [ChannelRunRecord]>;
let retireCredential: jest.Mock<Promise<void>, [ChannelRunRecord]>;
let app: express.Express;
let fakeNow: number | undefined;
let interactive: Pick<BackgroundResponsesHost, 'readInteractiveReview' | 'submitInteractiveReview'>;
const getAgentName = jest.fn(
  async (id: string, _tenantId: string | undefined, _viewer: { userId: string }) =>
    id === 'agent_planner' ? 'Planner' : undefined,
);
const tenantId = 'tenant-channel-authority';
const token = 'test-channel-service-bearer-32-characters';
const scoped = (work: () => Promise<void>) => () => tenantStorage.run({ tenantId }, work);
const value = <T>(result: ChannelIdentityResult<T>): T => {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
};

const slackEmails = new Map<string, string>();
let requireSlackLinkEmailMatch = false;

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  models = createModels(mongoose);
  db = createMethods(mongoose);
  storage = createChannelRunStorage(mongoose);
  await Promise.all([
    models.ChannelIdentity.createIndexes(),
    models.ChannelRun.createIndexes(),
    models.ChannelLane.createIndexes(),
  ]);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => {
    await Promise.all([
      models.ChannelIdentity.deleteMany({}),
      models.StoredResponse.deleteMany({}),
      models.ResponseScope.deleteMany({}),
      models.ChannelRun.deleteMany({}),
      models.ChannelLane.deleteMany({}),
      models.AgentChannel.deleteMany({}),
      mongoose.models.ChannelScope.deleteMany({}),
      models.User.deleteMany({}),
      models.Role.deleteMany({}),
      models.File.deleteMany({}),
      models.Message.deleteMany({}),
    ]);
  });
  await tenantStorage.run({ tenantId }, async () => {
    users = await models.User.create([
      { email: 'a@example.test', emailVerified: true, name: 'Account A', role: 'USER' },
      { email: 'b@example.test', emailVerified: true, name: 'Account B', role: 'USER' },
    ]);
    await models.Role.create({
      name: 'USER',
      permissions: {
        [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
        [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
      },
    });
    await db.createAgentChannel({
      channelId: 'channel',
      tenantId,
      agentId: 'agent',
      createdBy: users[0].id,
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'revision-1',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT', appIdVerified: true },
    });
  });
  requireSlackLinkEmailMatch = false;
  acl = new Map(users.map((user) => [user.id, PermissionBits.VIEW]));
  invoked = [];
  fakeNow = undefined;
  advanceError = undefined;
  retired = [];
  retirement = 'stopped';
  artifactRead = async () => {};
  nextSnapshot = { status: 'running', text: '', elapsedMs: 1 };
  nextLive = undefined;
  summarize = jest.fn<Promise<ChannelRunSummary>, [ChannelRunRecord, ChannelRunSnapshot]>(
    async () => ({
      version: 1,
      scope: 'actor_lane',
      throughSequence: 1,
      includesCurrent: true,
      priorRuns: 0,
      expectedRuns: 1,
      observedRuns: 1,
      costUSD: { coverage: 'unavailable', coveredRuns: 0 },
      elapsedMs: { coverage: 'complete', coveredRuns: 1, value: 12 },
      tokens: { coverage: 'unavailable', coveredRuns: 0 },
    }),
  );
  authority = createChannelAuthority({
    channels: db,
    runStorage: storage,
    identityStorage: createChannelIdentityStorage(mongoose),
    getConfig: async () => ({ enabled: true }),
    findUser: (id) => db.findUser({ _id: id }),
    readSlackProfile: async (_channel, actor) => ({ email: slackEmails.get(actor) }),
    requireSlackLinkEmailMatch: async () => requireSlackLinkEmailMatch,
    getRole: (name) => models.Role.findOne({ name }),
    isPrincipalActive: async () => true,
    getAgentPermissions: async (_id, user) => acl.get(user.id) ?? 0,
    publicBaseUrl: 'http://127.0.0.1:3088',
  });
  const handlers = createChannelHandlers({
    db,
    serviceToken: () => token,
    config: async () => ({ enabled: true }),
    getAgent: async (id) => ({ id }),
    verifySlackToken: async () => null,
    logError: jest.fn(),
  });
  responseCredential = jest.fn<Promise<string>, [ChannelRunRecord]>(async () => 'sk-test');
  retireCredential = jest.fn<Promise<void>, [ChannelRunRecord]>(async () => {});
  interactive = {
    readInteractiveReview: jest.fn(async (_owner, responseId) => ({
      responseId,
      status: 'in_progress' as const,
      oauth: [],
      canSubmitDecision: true,
      pendingAction: {
        actionId: 'native-action',
        expiresAt: Date.now() + 60000,
        payload: { type: 'ask_user_question' as const, question: { question: 'Private question' } },
      },
    })),
    submitInteractiveReview: jest.fn(async (_owner, responseId, decision) => ({
      ok: true as const,
      receipt: {
        responseId,
        actionId: (decision as { actionId: string }).actionId,
        intentId: 'intent',
        status: 'queued' as const,
      },
    })),
  };
  const runs = createChannelRunHandlers({
    now: () => fakeNow ?? Date.now(),
    interactive: { ...interactive, getAgentName },
    responseCredential,
    retireCredential,
    storage,
    artifacts: createChannelArtifactService({
      readArtifacts: db.readResponseArtifacts,
      readFile: async () => {
        await artifactRead();
        return Readable.from(Buffer.from('file'));
      },
      limits: async () =>
        channelConfigSchema.parse({
          artifactMaxBytes: 1000,
          artifactMaxFiles: 1,
          artifactReadTimeoutMs: 1000,
        }),
    }),
    guard: handlers.service,
    resolvePrincipal: authority.resolvePrincipal,
    summarize: (run, snapshot) => summarize(run, snapshot),
    requireSignIn: (...run) => requireSignIn(...run),
    publicBaseUrl: 'http://127.0.0.1:3088/base',
    advance: async (run) => {
      if (advanceError) throw advanceError;
      invoked.push(run);
      if (nextSnapshot.status === 'completed' && !run.execution?.responseId) {
        const responseId = nextSnapshot.responseId ?? `resp_${run.runId}`;
        const execution = run.execution!;
        await models.StoredResponse.create({
          tenantId,
          userId: run.principal.userId,
          responseId,
          requestKey: `channel:${run.runId}`,
          sourceKeyId: execution.apiKeyId,
          agentId: run.agentId,
          fingerprint: 'fixture',
          requestJSON: JSON.stringify({
            model: run.agentId,
            input: run.admission.input,
            background: true,
            store: true,
          }),
          conversationId: execution.conversationId,
          parentMessageId: execution.parentMessageId,
          status: 'queued',
          revision: 0,
        });
        const bound = await storage.bindResponse(
          tenantId,
          { runId: run.runId, owner: run.leaseOwner!, epoch: run.leaseEpoch },
          responseId,
          Date.now(),
        );
        run.execution = bound.execution;
        nextSnapshot.responseId = responseId;
      }
      return { snapshot: { ...nextSnapshot }, live: nextLive };
    },
    retireForAuthorityLoss: async (run) => {
      retired.push(run);
      return retirement;
    },
  });
  app = express();
  app.use(express.json());
  app.post('/service/:channelId/runs', runs.admit);
  app.post('/service/:channelId/runs/claim', runs.claim);
  app.post('/service/:channelId/runs/stop-thread', runs.stopThread);
  app.post('/service/:channelId/runs/:runId/yield', runs.yieldLease);
  app.post('/service/:channelId/runs/:runId/renew', runs.renew);
  app.post('/service/:channelId/runs/:runId/advance', runs.advance);
  app.post('/service/:channelId/runs/:runId/response/prepare', runs.prepareResponse);
  app.post('/service/:channelId/runs/:runId/response/bind', runs.bindResponse);
  app.post('/service/:channelId/runs/:runId/cancel', runs.cancel);
  app.post('/service/:channelId/runs/:runId/review', runs.review);
  app.post('/service/:channelId/runs/:runId/review/decision', runs.submitReview);
  app.post('/service/:channelId/runs/:runId/plan', runs.plan);
  app.post('/service/:channelId/runs/:runId/settle', runs.settle);
  app.post('/service/:channelId/runs/:runId/commit', runs.commit);
  app.post('/service/:channelId/runs/:runId/progress/plan', runs.planProgress);
  app.post('/service/:channelId/runs/:runId/progress/begin', runs.beginProgress);
  app.post('/service/:channelId/runs/:runId/progress/settle', runs.settleProgress);
  app.post('/service/:channelId/runs/:runId/preview/begin', runs.beginPreview);
  app.post('/service/:channelId/runs/:runId/preview/settle', runs.settlePreview);
  app.post('/service/:channelId/runs/:runId/delivery/reconcile', runs.reconcileDelivery);
  app.post('/service/:channelId/runs/:runId/progress/reconcile', runs.reconcileProgress);

  app.post('/service/:channelId/runs/:runId/begin', runs.begin);
  app.post('/service/:channelId/runs/:runId/artifacts/:artifactId', runs.artifact);
});

it(
  'refuses to resolve an existing link through an unverified standalone Slack app',
  scoped(async () => {
    await link('U1', users[0]);
    await models.AgentChannel.updateOne(
      { channelId: 'channel' },
      { $unset: { 'slack.appIdVerified': 1 } },
    );
    await post('runs').send(event()).expect(403, { error: 'channel_link_required' });
    expect(invoked).toHaveLength(0);
  }),
);

it(
  'admits an existing link again once Slack names the stored app, without a new activation',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    await models.AgentChannel.updateOne(
      { channelId: 'channel' },
      { $unset: { 'slack.appIdVerified': 1 }, $set: { encryptedBotToken: 'stored' } },
    );
    await post('runs').send(event()).expect(403, { error: 'channel_link_required' });
    const check = createSlackAppCheck({
      channels: db,
      decrypt: async (stored) => stored,
      verify: async () => ({ teamId: 'T1', appId: 'A1', botUserId: 'UBOT' }),
      onError: jest.fn(),
    });
    await check(10, 30_000);
    await post('runs').send(event()).expect(201);
    await expect(
      authority.resolvePrincipal((await db.getAgentChannel('channel'))!, event().actor),
    ).resolves.toMatchObject({ linkId: linked.linkId, channelRevision: 'revision-1' });
  }),
);

/** Another active channel of the same Slack app and team. */
async function sibling(): Promise<AgentChannelRecord> {
  const origin = (await db.getAgentChannel('channel'))!;
  return db.createAgentChannel({
    tenantId,
    agentId: origin.agentId,
    createdBy: origin.createdBy,
    type: 'slack',
    status: 'active',
    credentialMode: 'per_user',
    slack: origin.slack,
    channelId: 'remaining',
    revision: 'remaining-revision',
  });
}
const forgetProof = () =>
  models.ChannelIdentity.updateMany({}, { $unset: { originAppVerified: 1 } });

it(
  'keeps a workspace link in other channels after the channel that issued it is deleted',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    const remaining = await sibling();
    await db.deleteAgentChannel('channel', users[0].id);
    expect(await db.getAgentChannel('channel')).toBeNull();
    await expect(authority.resolvePrincipal(remaining, event().actor)).resolves.toMatchObject({
      userId: users[0].id,
      linkId: linked.linkId,
    });
  }),
);

it(
  'keeps a workspace link without a stored proof when its verified channel is deleted',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    const remaining = await sibling();
    await forgetProof();
    await db.deleteAgentChannel('channel', users[0].id);
    await expect(authority.resolvePrincipal(remaining, event().actor)).resolves.toMatchObject({
      linkId: linked.linkId,
    });
  }),
);

it(
  'offers a new link when nothing proves a workspace link whose channel is gone',
  scoped(async () => {
    await link('U1', users[0]);
    const remaining = await sibling();
    await forgetProof();
    await models.AgentChannel.updateOne(
      { channelId: 'channel' },
      { $unset: { 'slack.appIdVerified': 1 } },
    );
    await db.deleteAgentChannel('channel', users[0].id);
    const identity = channelExternalIdentity(remaining, 'U1');

    await expect(authority.resolvePrincipal(remaining, event().actor)).resolves.toBeNull();
    // The stored link is still active and unexpired, which must not count as `already_linked`.
    const old = await models.ChannelIdentity.findOne({ scope: 'workspace' }).lean();
    expect(old).toMatchObject({ state: 'active', originChannelId: 'channel' });
    // The gateway asks for a new link in every state but `active` and `accepted`.
    expect(value(await authority.identity.inspectActor(identity))?.state).toBe('unavailable');
    await link('U1', users[0], undefined, 'remaining');
    await expect(authority.resolvePrincipal(remaining, event().actor)).resolves.toMatchObject({
      userId: users[0].id,
    });
  }),
);

it.each([
  ['Slack named another app', { $set: { 'slack.appIdVerified': false } }],
  ['Slack has not answered', { $unset: { 'slack.appIdVerified': 1 } }],
  ['it moved to another app', { $set: { 'slack.appId': 'AOTHER' } }],
])('refuses a workspace link in other channels while its channel exists and %s', (_name, change) =>
  tenantStorage.run({ tenantId }, async () => {
    await link('U1', users[0]);
    const remaining = await sibling();
    await expect(authority.resolvePrincipal(remaining, event().actor)).resolves.not.toBeNull();
    await models.AgentChannel.updateOne({ channelId: 'channel' }, change);
    await expect(authority.resolvePrincipal(remaining, event().actor)).resolves.toBeNull();
  }),
);

/** Forgets Slack's answers, as for channels that were activated before one was stored. */
const forgetAnswers = () =>
  models.AgentChannel.updateMany(
    {},
    { $unset: { 'slack.appIdVerified': 1 }, $set: { encryptedBotToken: 'stored' } },
  );
/** One cleanup scan of a server that asks Slack about one channel at a time. */
async function scan(verify: () => Promise<SlackIdentity | null>) {
  const onError = jest.fn();
  const clock = () => fakeNow ?? Date.now();
  const cleanup = createChannelCleanupRuntime({
    storage,
    channels: db,
    checkApps: createSlackAppCheck({
      channels: db,
      decrypt: async (stored) => stored,
      verify,
      onError,
      now: clock,
    }),
    resolvePrincipal: authority.resolvePrincipal,
    isCredentialCurrent: async () => true,
    retireForAuthorityLoss: async (run) => {
      retired.push(run);
      return 'stopped';
    },
    deleteApiKey: async () => true,
    getWorkerSettings: async () => channelConfigSchema.parse({ cleanup: { batchSize: 1 } }),
    onError,
    now: clock,
  });
  await runAsSystem(() => cleanup.initialize());
  await cleanup.stop();
  return onError;
}
const named = async () => ({ teamId: 'T1', appId: 'A1', botUserId: 'UBOT' });
const claim = (channelId = 'channel') => post('runs/claim', channelId).send({ owner: 'worker' });

it(
  'keeps a run while more channels wait for Slack than one scan checks, and starts it afterwards',
  scoped(async () => {
    await link('U1', users[0]);
    await sibling();
    const { body } = await post('runs', 'remaining').send(event()).expect(201);
    await forgetAnswers();
    fakeNow = Date.now();
    await scan(named);
    expect(await models.AgentChannel.countDocuments({ 'slack.appIdVerified': true })).toBe(1);
    await claim('remaining').expect(204);
    expect(await storage.read(tenantId, 'remaining', body.runId)).toMatchObject({
      state: 'queued',
      cancellationRequested: false,
    });

    await scan(named);
    // The refused claim above may hold the run until its lease ends.
    fakeNow += 61_000;
    const claimed = await claim('remaining').expect(200);
    expect(claimed.body.fence.runId).toBe(body.runId);
    expect(retired).toHaveLength(0);
  }),
);

it(
  'keeps a run unstarted while Slack is unreachable, and starts it when Slack is back',
  scoped(async () => {
    await link('U1', users[0]);
    const { body } = await post('runs').send(event()).expect(201);
    await forgetAnswers();
    fakeNow = Date.now();
    const onError = await scan(async () => {
      throw new TypeError('fetch failed');
    });
    expect(onError).toHaveBeenCalledTimes(1);
    await claim().expect(204);
    expect(await storage.read(tenantId, 'channel', body.runId)).toMatchObject({
      state: 'queued',
      leaseEpoch: 0,
      cancellationRequested: false,
    });

    fakeNow += 30_000;
    await scan(named);
    const claimed = await claim().expect(200);
    expect(claimed.body.fence.runId).toBe(body.runId);
    expect(retired).toHaveLength(0);
  }),
);

it(
  'refuses a claimed run without ending it until Slack answers',
  scoped(async () => {
    await link('U1', users[0]);
    const { body } = await post('runs').send(event()).expect(201);
    const { body: lease } = await claim().expect(200);
    await forgetAnswers();
    const renew = () => post(`runs/${body.runId}/renew`).send({ fence: lease.fence });
    await renew().expect(403, { error: 'channel_authority_changed' });
    expect(retired).toHaveLength(0);
    await scan(named);
    await renew().expect(200);
  }),
);

it(
  'ends a run whose channel Slack names another app for',
  scoped(async () => {
    await link('U1', users[0]);
    const { body } = await post('runs').send(event()).expect(201);
    await forgetAnswers();
    await scan(async () => ({ teamId: 'T1', appId: 'AOTHER', botUserId: 'UBOT' }));
    expect(retired).toMatchObject([{ runId: body.runId }]);
    expect(await storage.read(tenantId, 'channel', body.runId)).toMatchObject({
      state: 'cancelled',
      errorCode: 'channel_authority_changed',
    });
  }),
);

it.each([
  ['the link expired', () => models.ChannelIdentity.updateMany({}, { $set: { expiresAtMs: 1 } })],
  ['the link was revoked', () => models.ChannelIdentity.updateMany({}, { state: 'revoked' })],
  ['the person lost the agent', async () => acl.clear()],
  [
    'the channel was disabled',
    () => models.AgentChannel.updateOne({ channelId: 'channel' }, { status: 'disabled' }),
  ],
])('ends a run that waits for Slack once %s', (_name, change) =>
  tenantStorage.run({ tenantId }, async () => {
    await link('U1', users[0]);
    const { body } = await post('runs').send(event()).expect(201);
    await forgetAnswers();
    await change();
    await scan(async () => null);
    expect(await storage.read(tenantId, 'channel', body.runId)).toMatchObject({
      state: 'cancelled',
      errorCode: 'channel_authority_changed',
    });
  }),
);

it(
  'refuses a run before it is stored while its user must sign in, and admits the repeat',
  scoped(async () => {
    await link('U1', users[0]);
    requireSignIn.mockRejectedValueOnce(new BackgroundSignInRequiredError('expired'));
    const refused = await post('runs').send(event()).expect(403);
    expect(refused.body).toEqual({
      error: 'channel_sign_in_required',
      url: 'http://127.0.0.1:3088/base/background-sign-in',
    });
    expect(requireSignIn).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: 'channel', credentialMode: 'per_user' }),
      'U1',
      String(users[0]._id),
    );
    expect((await post('runs/claim').send({ owner: 'worker' })).status).toBe(204);

    requireSignIn.mockRejectedValueOnce(new Error('store unavailable'));
    expect((await post('runs').send(event())).status).toBeGreaterThanOrEqual(500);
    await post('runs').send(event()).expect(201);
  }),
);

it(
  'ends a message whose user lost the sign-in before it ran, and keeps the reason and link across prepare retries',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const { body: lease } = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const prepare = `runs/${admitted.body.runId}/response/prepare`;
    requireSignIn.mockRejectedValueOnce(new BackgroundSignInRequiredError('expired'));
    const { body } = await post(prepare).send({ fence: lease.fence }).expect(200);

    expect(body).not.toHaveProperty('apiKey');
    expect(body).toMatchObject({
      signInUrl: 'http://127.0.0.1:3088/base/background-sign-in',
      settled: {
        state: 'delivering',
        cancellationRequested: false,
        signInUrl: 'http://127.0.0.1:3088/base/background-sign-in',
        snapshot: { status: 'failed', failureCode: 'background_sign_in_required' },
      },
    });

    // A second prepare before planning (for example after a gateway restart) keeps the sign-in link.
    const { body: again } = await post(prepare).send({ fence: lease.fence }).expect(200);
    expect(again).not.toHaveProperty('apiKey');
    expect(again).toMatchObject({
      signInUrl: 'http://127.0.0.1:3088/base/background-sign-in',
      settled: {
        state: 'delivering',
        cancellationRequested: false,
        signInUrl: 'http://127.0.0.1:3088/base/background-sign-in',
        snapshot: { status: 'failed', failureCode: 'background_sign_in_required' },
      },
    });

    // A run cancelled by the user still ends as cancelled without a sign-in link.
    await link('U2', users[1]);
    const stopEvent = event('U2', 'Ev-U2-cancel');
    const stopped = await post('runs').send(stopEvent).expect(201);
    const { body: stopLease } = await post('runs/claim').send({ owner: 'worker-2' }).expect(200);
    await post(`runs/${stopped.body.runId}/cancel`)
      .send({ actor: stopEvent.actor, revision: 'revision-1', externalChannelId: 'C1' })
      .expect(202);
    const { body: cancelled } = await post(`runs/${stopped.body.runId}/response/prepare`)
      .send({ fence: stopLease.fence })
      .expect(200);
    expect(cancelled).not.toHaveProperty('signInUrl');
    expect(cancelled).toMatchObject({
      settled: {
        state: 'delivering',
        cancellationRequested: true,
        snapshot: { status: 'cancelled' },
      },
    });
  }),
);

it(
  'ends a start refused for want of a sign-in, and says where to sign in',
  scoped(async () => {
    await link('U1', users[0]);
    const credentials = responseCredentials();
    responseCredential.mockImplementation(credentials.provision);
    retireCredential.mockImplementation(credentials.retire);
    const admitted = await post('runs').send(event()).expect(201);
    const { body: lease } = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const prepare = `runs/${admitted.body.runId}/response/prepare`;
    await post(prepare).send({ fence: lease.fence }).expect(200);
    const refused = 'background_sign_in_required';
    const { body } = await post(prepare).send({ fence: lease.fence, refused }).expect(200);

    expect(body).not.toHaveProperty('apiKey');
    expect(body).toMatchObject({
      signInUrl: 'http://127.0.0.1:3088/base/background-sign-in',
      settled: { state: 'delivering', snapshot: { status: 'failed', failureCode: refused } },
    });
  }),
);

function event(actor = 'U1', eventId = `Ev-${actor}`): ChannelRunAdmission {
  return {
    eventId,
    externalChannelId: 'C1',
    externalThreadKey: 'C1:1.000001',
    externalMessageKey: `C1:${eventId}`,
    actor: { teamId: 'T1', appId: 'A1', externalUserId: actor },
    input: 'Use my own permissions',
  };
}

async function bindFixtureResponse(run: ChannelRunRecord, responseId: string) {
  const execution = run.execution!;
  await models.StoredResponse.create({
    tenantId,
    userId: run.principal.userId,
    responseId,
    requestKey: `channel:${run.runId}`,
    sourceKeyId: execution.apiKeyId,
    agentId: run.agentId,
    fingerprint: 'fixture',
    requestJSON: JSON.stringify({
      model: run.agentId,
      input: run.admission.input,
      background: true,
      store: true,
    }),
    conversationId: execution.conversationId,
    parentMessageId: execution.parentMessageId,
    status: 'queued',
    revision: 0,
  });
  await models.Message.create({
    tenantId,
    user: run.principal.userId,
    conversationId: execution.conversationId,
    messageId: responseId,
    isCreatedByUser: false,
    sender: 'Agent',
    text: 'answer',
    attachments: [],
  });
  return storage.bindResponse(
    tenantId,
    { runId: run.runId, owner: run.leaseOwner!, epoch: run.leaseEpoch },
    responseId,
    Date.now(),
  );
}

function responseCredentials(overrides: Partial<ChannelResponseCredentialDependencies> = {}) {
  const key = randomBytes(32);
  return createChannelResponseCredentials({
    storage,
    responses: createResponseStorage(mongoose),
    getChannel: db.getAgentChannelMetadata,
    resolvePrincipal: authority.resolvePrincipal,
    createKey: db.createAgentApiKey,
    getKey: db.getAgentApiKeyById,
    deleteKey: db.deleteAgentApiKey,
    lifetimeMs: async () => 60000,
    encrypt: async (value) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
    },
    decrypt: async (value) => {
      const encoded = Buffer.from(value, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key, encoded.subarray(0, 12));
      decipher.setAuthTag(encoded.subarray(12, 28));
      return Buffer.concat([decipher.update(encoded.subarray(28)), decipher.final()]).toString(
        'utf8',
      );
    },
    ...overrides,
  });
}

it(
  'provisions one encrypted, run-bound credential under concurrent gateway retries',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
    const credentials = responseCredentials();
    const keys = await Promise.all([
      credentials.provision(run),
      credentials.provision(run),
      credentials.provision(run),
    ]);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toMatch(/^sk-bound-/);
    const saved = (await storage.read(tenantId, 'channel', admitted.body.runId))!;
    expect(saved.execution?.encryptedApiKey).not.toContain(keys[0]);
    expect(saved.execution?.protocol).toBe('responses');
    expect(await db.listAgentApiKeys(users[0].id)).toHaveLength(1);
    expect(await db.validateAgentApiKey(keys[0])).toBeNull();
    const validated = await db.validateBoundAgentApiKey(keys[0]);
    expect(validated?.binding).toEqual({ kind: 'channel_run', id: `channel/${run.runId}` });
    // The pre-binding validator used the raw-token hash. An old replica must not admit this key.
    expect(
      await mongoose.models.AgentApiKey.findOne({ keyHash: await hashToken(keys[0]) }),
    ).toBeNull();
    await db.deleteAgentApiKey(saved.execution!.apiKeyId!, users[0].id);
    await expect(credentials.provision(saved)).rejects.toThrow('authority changed');
  }),
);

it(
  'prepares and binds a canonical Response without executing through the Channels service',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const route = `runs/${admitted.body.runId}/response`;
    const prepared = await post(`${route}/prepare`).send({ fence: claimed.body.fence }).expect(200);
    expect(prepared.body).toEqual({
      apiKey: 'sk-test',
      requestKey: `channel:${admitted.body.runId}`,
      request: {
        model: 'agent',
        input: event().input,
        background: true,
        store: true,
        memory: 'none',
      },
    });
    expect(invoked).toHaveLength(0);
    await post(`${route}/bind`)
      .send({ fence: claimed.body.fence, responseId: 'resp_missing' })
      .expect(409);
    const reserved = await createResponseStorage(mongoose).reserve({
      tenantId,
      userId: users[0].id,
      responseId: `resp_${admitted.body.runId}`,
      requestKey: prepared.body.requestKey,
      fingerprint: 'request',
      agentId: 'agent',
      requestJSON: JSON.stringify(prepared.body.request),
      conversationId: 'canonical-conversation',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    });
    if (!reserved.ok) throw new Error('Reservation failed');
    const body = { fence: claimed.body.fence, responseId: reserved.record.responseId };
    await post(`${route}/bind`).send(body).expect(200);
    await post(`${route}/bind`).send(body).expect(200);
    const run = await storage.read(tenantId, 'channel', admitted.body.runId);
    expect(run?.execution).toMatchObject({
      protocol: 'responses',
      responseId: reserved.record.responseId,
      conversationId: 'canonical-conversation',
    });
    await storage.saveSnapshot(
      tenantId,
      claimed.body.fence,
      {
        responseId: reserved.record.responseId,
        status: 'requires_action',
        text: '',
        elapsedMs: 1,
        pendingAction: { actionId: 'oauth-action', kind: 'oauth', expiresAt: Date.now() + 60_000 },
      },
      Date.now(),
    );
    const reviewPath = `runs/${admitted.body.runId}/review`;
    const review = await post(reviewPath)
      .send({ actor: event().actor, revision: 'revision-1' })
      .expect(200);
    expect(review.body.url).toBe(
      `http://127.0.0.1:3088/base/responses/${reserved.record.responseId}/review`,
    );
    await post(reviewPath)
      .send({ actor: event('U2').actor, revision: 'revision-1' })
      .expect(403);
    expect(invoked).toHaveLength(0);
  }),
);

it(
  'ends a run that is stopped after its start was refused, and lets nothing start later',
  scoped(async () => {
    await link('U1', users[0]);
    const credentials = responseCredentials();
    responseCredential.mockImplementation(credentials.provision);
    retireCredential.mockImplementation(credentials.retire);
    const admitted = await post('runs').send(event()).expect(201);
    const { runId } = admitted.body;
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const route = `runs/${runId}/response/prepare`;
    await post(route).send({ fence: claimed.body.fence }).expect(200);
    const { apiKeyId } = (await storage.read(tenantId, 'channel', runId))!.execution!;
    const owner = { tenantId, userId: users[0].id };
    const binding = { kind: 'channel_run' as const, id: `channel/${runId}` };
    expect(await credentials.authorizeSource(binding, apiKeyId!, owner, 'agent')).toBe(true);

    await post(`runs/${runId}/cancel`)
      .send({ actor: event().actor, revision: 'revision-1' })
      .expect(202);
    const prepared = await post(route).send({ fence: claimed.body.fence }).expect(200);

    expect(prepared.body.settled).toMatchObject({
      state: 'delivering',
      cancellationRequested: true,
      snapshot: { status: 'cancelled' },
    });
    expect(await db.listAgentApiKeys(users[0].id)).toHaveLength(0);
    expect(await credentials.authorizeSource(binding, apiKeyId!, owner, 'agent')).toBe(false);
  }),
);

it(
  'takes a thread summary only as far as the connection lets others’ messages in',
  scoped(async () => {
    await link('U1', users[0]);
    const summary = (id: string) => event('U1', `slack-shortcut-summarize:${id}`);
    const set = (threadContext: 'off' | 'own') =>
      db.updateAgentChannel('channel', users[0].id, { threadContext });
    await post('runs').send(summary('1')).expect(201);

    await set('own');
    const refused = await post('runs').send(summary('2')).expect(403);
    expect(refused.body).toEqual({ error: 'channel_thread_context_disabled' });
    // Refused before the account is looked at, so the text is never kept for a later link.
    await post('runs')
      .send({ ...summary('3'), actor: { ...event().actor, externalUserId: 'U-unlinked' } })
      .expect(403, refused.body);
    await post('runs').send(summary('own:2')).expect(201);

    await set('off');
    await post('runs').send(summary('own:4')).expect(403);
    await post('runs').send(event('U1', 'slack-shortcut-ask:1')).expect(201);
    await post('runs').send(event('U1', 'Ev-mention')).expect(201);
  }),
);

it.each([
  ['everyone', '1', true],
  ['own', '1', false],
  ['own', 'own:1', true],
  ['off', 'own:1', false],
] as const)(
  'with %s set before the account is linked, runs the waiting summary %s: %s',
  async (threadContext, id, replayed) =>
    scoped(async () => {
      const channel = (await db.getAgentChannel('channel'))!;
      const { channelId, revision: channelRevision, agentId } = channel;
      const pendingPrompt = {
        ...event('U1', `slack-shortcut-summarize:${id}`),
        channelId,
        channelRevision,
        agentId,
      };
      await db.updateAgentChannel('channel', users[0].id, { threadContext });
      const confirmed = await link('U1', users[0], { pendingPrompt });
      expect(Boolean(confirmed.replayed)).toBe(replayed);
      expect(await models.ChannelRun.countDocuments({})).toBe(replayed ? 1 : 0);
    })(),
);

it(
  'ends a refused start as failed, frees its thread and lets nothing start later',
  scoped(async () => {
    await link('U1', users[0]);
    const credentials = responseCredentials();
    responseCredential.mockImplementation(credentials.provision);
    retireCredential.mockImplementation(credentials.retire);
    const admitted = await post('runs').send(event()).expect(201);
    const next = await post('runs').send(event('U1', 'Ev-next')).expect(201);
    const { body } = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const { fence } = body;
    const run = `runs/${admitted.body.runId}`;
    const prepare = `${run}/response/prepare`;
    await post(prepare).send({ fence }).expect(200);
    await post(prepare).send({ fence, refused: 'private detail' }).expect(400);
    await post('runs/claim').send({ owner: 'worker' }).expect(204);

    const ended = await post(prepare).send({ fence, refused: 'access_denied' }).expect(200);
    // A gateway that restarted before it planned the reply no longer knows the refusal.
    const again = await post(prepare).send({ fence }).expect(200);
    expect(again.body.settled.snapshot).toEqual(ended.body.settled.snapshot);
    expect(ended.body.settled).toMatchObject({
      state: 'delivering',
      cancellationRequested: false,
      snapshot: { status: 'failed', text: '', failureCode: 'access_denied' },
    });
    expect(await db.listAgentApiKeys(users[0].id)).toHaveLength(0);

    const at = Date.now();
    const part = { operationId: 'reply', kind: 'message' as const, required: true, text: 'No.' };
    const plan = { revision: 'r1', rendererVersion: 'v1', parts: [part] };
    await storage.savePlan(tenantId, fence, plan, at);
    await storage.beginDelivery(tenantId, fence, 'reply', at);
    await storage.settleDelivery(
      tenantId,
      fence,
      { operationId: 'reply', outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:2' },
      at,
    );
    expect((await storage.commitDelivery(tenantId, fence, at)).state).toBe('failed');
    const following = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    expect(following.body.run.runId).toBe(next.body.runId);
  }),
);

it(
  'ends a refused start that was stopped meanwhile as cancelled',
  scoped(async () => {
    await link('U1', users[0]);
    const credentials = responseCredentials();
    responseCredential.mockImplementation(credentials.provision);
    retireCredential.mockImplementation(credentials.retire);
    const admitted = await post('runs').send(event()).expect(201);
    const { body } = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const run = `runs/${admitted.body.runId}`;
    await post(`${run}/response/prepare`).send({ fence: body.fence }).expect(200);
    await post(`${run}/cancel`).send({ actor: event().actor, revision: 'revision-1' }).expect(202);
    const ended = await post(`${run}/response/prepare`)
      .send({ fence: body.fence, refused: 'access_denied' })
      .expect(200);
    expect(ended.body.settled.snapshot).toMatchObject({ status: 'cancelled', text: '' });
    expect(ended.body.settled.snapshot.failureCode).toBeUndefined();
  }),
);

it(
  'keeps a refused start whose earlier try had stored a response',
  scoped(async () => {
    await link('U1', users[0]);
    const credentials = responseCredentials();
    responseCredential.mockImplementation(credentials.provision);
    retireCredential.mockImplementation(credentials.retire);
    const admitted = await post('runs').send(event()).expect(201);
    const { runId } = admitted.body;
    const { body } = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const prepare = `runs/${runId}/response/prepare`;
    await post(prepare).send({ fence: body.fence }).expect(200);
    const { execution } = (await storage.read(tenantId, 'channel', runId))!;
    const responseId = `resp_${runId}`;
    await createResponseStorage(mongoose).reserve({
      tenantId,
      userId: users[0].id,
      responseId,
      requestKey: `channel:${runId}`,
      sourceKeyId: execution!.apiKeyId,
      fingerprint: 'earlier-try',
      agentId: 'agent',
      requestJSON: JSON.stringify({
        model: 'agent',
        input: event().input,
        background: true,
        store: true,
      }),
      conversationId: execution!.conversationId,
      parentMessageId: execution!.parentMessageId,
    });
    const kept = await post(prepare)
      .send({ fence: body.fence, refused: 'access_denied' })
      .expect(200);
    expect(kept.body).toMatchObject({ responseId, requestKey: `channel:${runId}` });
    expect(retireCredential).not.toHaveBeenCalled();
  }),
);

/** A server from before the `memory` field started the answer, and a newer one is asked again. */
it(
  'goes on with the answer to a start that did not say yet that others read along',
  scoped(async () => {
    await link('U1', users[0]);
    const credentials = responseCredentials();
    responseCredential.mockImplementation(credentials.provision);
    const admitted = await post('runs').send(event()).expect(201);
    const { runId } = admitted.body;
    const { body } = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const prepare = `runs/${runId}/response/prepare`;
    const prepared = await post(prepare).send({ fence: body.fence }).expect(200);
    const { memory, ...earlier } = prepared.body.request;
    expect(memory).toBe('none');
    const { execution } = (await storage.read(tenantId, 'channel', runId))!;
    const reserve = (request: object, responseId: string) => {
      const requestJSON = canonicalResponseJSON(request);
      return createResponseStorage(mongoose).reserve({
        tenantId,
        userId: users[0].id,
        responseId,
        requestKey: prepared.body.requestKey,
        sourceKeyId: execution!.apiKeyId,
        fingerprint: createHash('sha256').update(requestJSON).digest('hex'),
        agentId: 'agent',
        requestJSON,
        conversationId: execution!.conversationId,
        parentMessageId: execution!.parentMessageId,
      });
    };
    expect(await reserve(earlier, 'resp_earlier')).toMatchObject({ ok: true });
    expect(await reserve(prepared.body.request, 'resp_later')).toEqual({
      ok: false,
      code: 'idempotency_conflict',
    });
    const kept = await post(prepare)
      .send({ fence: body.fence, refused: 'start_refused' })
      .expect(200);
    expect(kept.body).toMatchObject({ responseId: 'resp_earlier' });
    expect(kept.body.settled).toBeUndefined();
  }),
);

it(
  'holds cancelled unbound credentials and recovers a late canonical response without execution',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const route = `runs/${admitted.body.runId}/response`;
    const unbound = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
    await responseCredentials().provision(unbound);
    const { execution } = (await storage.read(tenantId, 'channel', admitted.body.runId))!;
    await post(`runs/${admitted.body.runId}/cancel`)
      .send({ actor: event().actor, revision: 'revision-1' })
      .expect(202);
    await post(`${route}/prepare`)
      .send({ fence: claimed.body.fence })
      .expect(409, { error: 'invalid_transition' });
    expect(retireCredential).toHaveBeenCalledTimes(1);
    expect(responseCredential).not.toHaveBeenCalled();
    const reserved = await createResponseStorage(mongoose).reserve({
      tenantId,
      userId: users[0].id,
      responseId: `resp_${admitted.body.runId}`,
      requestKey: `channel:${admitted.body.runId}`,
      sourceKeyId: execution!.apiKeyId,
      fingerprint: 'late-request',
      agentId: 'agent',
      requestJSON: JSON.stringify({
        model: 'agent',
        input: event().input,
        background: true,
        store: true,
      }),
      conversationId: 'late-canonical-conversation',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    });
    if (!reserved.ok) throw new Error('Reservation failed');
    for (let attempt = 0; attempt < 2; attempt++) {
      const prepared = await post(`${route}/prepare`)
        .send({ fence: claimed.body.fence })
        .expect(200);
      expect(prepared.body.responseId).toBe(reserved.record.responseId);
    }
    expect(responseCredential).toHaveBeenCalledTimes(2);
    expect(responseCredential.mock.calls[0][0]).toMatchObject({ cancellationRequested: true });
    expect(invoked).toHaveLength(0);
    expect(
      (await storage.read(tenantId, 'channel', admitted.body.runId))?.snapshot,
    ).toBeUndefined();
    expect(
      await createResponseStorage(mongoose).read(reserved.record, reserved.record.responseId),
    ).toEqual(reserved.record);
  }),
);

it.each(['per_user', 'shared'] as const)(
  'keeps native review private and actor-bound in %s mode, including same-account thread participants',
  (mode) =>
    tenantStorage.run({ tenantId }, async () => {
      if (mode === 'shared')
        await models.AgentChannel.updateOne(
          { channelId: 'channel' },
          { $set: { credentialMode: 'shared' } },
        );
      const linked = await link('U1', users[0]);
      await link('U2', users[0]);
      const admitted = await post('runs').send(event()).expect(201);
      const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
      const base = `runs/${admitted.body.runId}`;
      const prepared = await post(`${base}/response/prepare`)
        .send({ fence: claimed.body.fence })
        .expect(200);
      const responseId = `resp_${admitted.body.runId}`;
      await createResponseStorage(mongoose).reserve({
        tenantId,
        userId: users[0].id,
        responseId,
        requestKey: prepared.body.requestKey,
        fingerprint: 'request',
        agentId: 'agent',
        requestJSON: JSON.stringify(prepared.body.request),
        conversationId: 'native-conversation',
        parentMessageId: 'root',
      });
      await post(`${base}/response/bind`)
        .send({ fence: claimed.body.fence, responseId })
        .expect(200);
      await storage.saveSnapshot(
        tenantId,
        claimed.body.fence,
        {
          responseId,
          status: 'requires_action',
          text: '',
          elapsedMs: 1,
          pendingAction: {
            actionId: 'native-action',
            kind: 'ask_user_question',
            expiresAt: Date.now() + 60000,
          },
        },
        Date.now(),
      );
      const body = { actor: event().actor, revision: 'revision-1', externalChannelId: 'C1' };
      const view = await post(`${base}/review`).send(body).expect(200);
      expect(view.body.pendingAction.payload.question.question).toBe('Private question');
      const savedView = await interactive.readInteractiveReview(
        { userId: users[0].id, tenantId },
        responseId,
      );
      if (!savedView) throw new Error('Expected the current actor review');
      const pendingDecision = {
        intentId: 'saved-native-intent',
        decision: { actionId: 'native-action', answer: 'Private saved answer' },
      };
      const asks = (agent_id: string) =>
        jest.mocked(interactive.readInteractiveReview).mockResolvedValueOnce({
          ...savedView,
          pendingAction: {
            actionId: 'native-action',
            expiresAt: Date.now() + 60000,
            payload: { type: 'tool_input', id: 'batch', requests: [], subagent: { agent_id } },
          },
        });
      asks('agent_planner');
      const nested = await post(`${base}/review`).send(body).expect(200);
      expect(nested.body.askingAgent).toBe('Planner');
      expect(getAgentName).toHaveBeenCalledWith('agent_planner', tenantId, {
        userId: users[0].id,
      });
      asks('agent_hidden');
      const hidden = await post(`${base}/review`).send(body).expect(200);
      expect(hidden.body).not.toHaveProperty('askingAgent');
      expect(view.body).not.toHaveProperty('askingAgent');
      jest.mocked(interactive.readInteractiveReview).mockImplementation(async () => ({
        ...savedView,
        pendingDecision,
      }));
      const saved = await post(`${base}/review`).send(body).expect(200);
      expect(saved.body.pendingDecision).toEqual(pendingDecision);
      const browser = await post(`${base}/review`)
        .send({ actor: event().actor, revision: 'revision-1' })
        .expect(200);
      expect(browser.body.pendingAction).toBeUndefined();
      expect(browser.body.pendingDecision).toBeUndefined();
      for (const invalid of [
        { ...body, actor: event('U2').actor },
        { ...body, externalChannelId: 'C2' },
        { ...body, revision: 'stale' },
      ]) {
        await post(`${base}/review`).send(invalid).expect(403);
        await post(`${base}/review/decision`)
          .send({ ...invalid, decision: { actionId: 'native-action', answer: 'yes' } })
          .expect(403);
      }
      expect(interactive.submitInteractiveReview).not.toHaveBeenCalled();
      await post(`${base}/review/decision`)
        .send({ ...body, decision: { actionId: 'native-action', answer: 'yes' } })
        .expect(202);
      expect(interactive.submitInteractiveReview).toHaveBeenCalledWith(
        { userId: users[0].id, tenantId },
        responseId,
        { actionId: 'native-action', answer: 'yes' },
      );
      jest.mocked(interactive.submitInteractiveReview).mockRejectedValueOnce(
        new ContentFilterError({
          source: 'message',
          field: 'answer',
          ruleId: 'rule',
          label: 'Rule',
          detectorId: 'pii-pattern',
          provenance: 'user',
          fragmentId: 'answer',
          fragmentPath: '/answer',
        }),
      );
      const refused = await post(`${base}/review/decision`)
        .send({
          ...body,
          decision: { actionId: 'native-action', answer: 'Private refused answer' },
        })
        .expect(400);
      expect(refused.body).toEqual({ error: 'content_filter_block' });
      value(
        await authority.identity.revoke(
          { tenantId, userId: users[0].id, accountLabel: 'A' },
          linked.linkId,
          linked.revision,
        ),
      );
      await post(`${base}/review`).send(body).expect(403);
      await post(`${base}/review/decision`)
        .send({ ...body, decision: { actionId: 'native-action', answer: 'yes' } })
        .expect(403);
      expect(interactive.submitInteractiveReview).toHaveBeenCalledTimes(2);
      expect(invoked).toHaveLength(0);
    }),
);

it.each([500, 300_000, 300_001])(
  'bounds native Stop clock lead of %dms using the service policy',
  (lead) =>
    scoped(async () => {
      await link('U1', users[0]);
      const admission = event();
      const admitted = await post('runs').send(admission).expect(201);
      await post('runs/claim').send({ owner: 'worker' }).expect(200);
      fakeNow = Date.now() + 10;
      const accepted = lead <= 300_000;
      await post('runs/stop-thread')
        .send({
          actor: admission.actor,
          externalThreadKey: admission.externalThreadKey,
          externalChannelId: admission.externalChannelId,
          eventAt: fakeNow + lead,
        })
        .expect(accepted ? 202 : 400);
      expect(
        (await storage.read(tenantId, 'channel', admitted.body.runId))?.cancellationRequested,
      ).toBe(accepted);
    })(),
);

it(
  'native Stop resolves only the current actor lane and ignores stale or foreign clicks',
  scoped(async () => {
    await link('U1', users[0]);
    await link('U2', users[1]);
    const admission = event();
    const admitted = await post('runs').send(admission).expect(201);
    await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const stop = {
      actor: admission.actor,
      externalThreadKey: admission.externalThreadKey,
      externalChannelId: admission.externalChannelId,
      eventAt: Date.now(),
    };
    const route = 'runs/stop-thread';
    await post(route)
      .send({ ...stop, actor: { ...stop.actor, externalUserId: 'U2' } })
      .expect(200, { cancellationRequested: false });
    await post(route)
      .send({ ...stop, externalThreadKey: 'C1:other' })
      .expect(200, { cancellationRequested: false });
    await post(route)
      .send({ ...stop, eventAt: 1 })
      .expect(200, { cancellationRequested: false });
    await post(route)
      .send({ ...stop, actor: { ...stop.actor, teamId: 'other' } })
      .expect(403);
    expect(
      (await storage.read(tenantId, 'channel', admitted.body.runId))?.cancellationRequested,
    ).toBe(false);
    await post(route).send(stop).expect(202, { cancellationRequested: true });
    await post(route).send(stop).expect(202, { cancellationRequested: true });
    expect(
      (await storage.read(tenantId, 'channel', admitted.body.runId))?.cancellationRequested,
    ).toBe(true);
  }),
);

it(
  'summarizes only terminal snapshots and freezes the first summary across advance retries',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const route = `runs/${admitted.body.runId}/advance`;
    const body = { fence: claimed.body.fence };
    await post(route).send(body).expect(200);
    expect(summarize).not.toHaveBeenCalled();
    nextSnapshot = { status: 'completed', text: 'Answer', elapsedMs: 12 };
    const first = await post(route).send(body).expect(200);
    expect(summarize).toHaveBeenCalledTimes(2);
    expect(first.body.snapshot.summary).toMatchObject({ version: 1, throughSequence: 1 });
    summarize.mockRejectedValue(new Error('Optional diagnostics unavailable'));
    const replay = await post(route).send(body).expect(200);
    expect(replay.body.snapshot.summary).toEqual(first.body.snapshot.summary);
    expect(summarize).toHaveBeenCalledTimes(3);
  }),
);

it(
  "records a streamed preview through the run routes, only in the run's own channel",
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const route = `runs/${admitted.body.runId}`;
    const fence = claimed.body.fence;
    await post(`${route}/preview/begin`).send({ fence, extra: 1 }).expect(400);
    await post(`${route}/advance`).send({ fence }).expect(200);
    const begun = await post(`${route}/preview/begin`).send({ fence }).expect(200);
    expect(begun.body.preview).toEqual({
      rendererVersion: 'slack-preview-v1',
      outcome: 'inflight',
      attempts: 1,
    });
    const receipt = { outcome: 'confirmed', attempts: 1, externalMessageKey: 'C9:1.2' };
    await post(`${route}/preview/settle`)
      .send({ fence, receipt })
      .expect(400, { error: 'delivery_destination_mismatch' });
    const settled = await post(`${route}/preview/settle`)
      .send({ fence, receipt: { ...receipt, externalMessageKey: 'C1:1.2' } })
      .expect(200);
    expect(settled.body.preview).toMatchObject({
      outcome: 'confirmed',
      externalMessageKey: 'C1:1.2',
    });
    const stored = await storage.read(tenantId, 'channel', admitted.body.runId);
    expect(stored?.preview).toMatchObject({ outcome: 'confirmed', externalMessageKey: 'C1:1.2' });
  }),
);

it(
  'returns the answer so far while a run executes without storing it on the run',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const route = `runs/${admitted.body.runId}/advance`;
    nextLive = { text: 'Partial answer', length: 14 };
    const running = await post(route).send({ fence: claimed.body.fence }).expect(200);
    expect(running.body.live).toEqual({ text: 'Partial answer', length: 14 });
    expect(running.body.snapshot).toMatchObject({ status: 'running', text: '' });
    const persisted = await storage.read(tenantId, 'channel', admitted.body.runId);
    expect(JSON.stringify(persisted)).not.toContain('Partial answer');
    nextSnapshot = { status: 'completed', text: 'Answer', elapsedMs: 12 };
    const done = await post(route).send({ fence: claimed.body.fence }).expect(200);
    expect(done.body.snapshot).toMatchObject({ status: 'completed', text: 'Answer' });
    expect(done.body).not.toHaveProperty('live');
  }),
);

it(
  'keeps a valid terminal answer when optional summary storage is unavailable',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    nextSnapshot = { status: 'completed', text: 'Answer', elapsedMs: 12 };
    summarize.mockRejectedValue(new Error('Private database failure'));
    const response = await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(200);
    expect(response.body.snapshot).toMatchObject({ status: 'completed', text: 'Answer' });
    expect(response.body.snapshot).not.toHaveProperty('summary');
    expect(JSON.stringify(response.body)).not.toContain('Private database failure');
  }),
);

it(
  'rechecks actor authority after summary retrieval before persisting or returning the answer',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    nextSnapshot = { status: 'completed', text: 'Do not deliver', elapsedMs: 12 };
    summarize.mockImplementation(async () => {
      value(
        await authority.identity.revoke(
          { tenantId, userId: users[0].id, accountLabel: 'A' },
          linked.linkId,
          linked.revision,
        ),
      );
      throw new Error('Optional metadata unavailable after revocation');
    });
    const response = await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(403);
    expect(response.body).toEqual({ error: 'channel_authority_changed' });
    const persisted = await storage.read(tenantId, 'channel', admitted.body.runId);
    expect(persisted?.state).toBe('cancelled');
    expect(persisted?.snapshot).toBeUndefined();
    expect(retired).toHaveLength(1);
  }),
);

it(
  'does not swallow an authority lookup outage as an optional summary failure',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    nextSnapshot = { status: 'completed', text: 'Do not deliver', elapsedMs: 12 };
    const lookup = jest.spyOn(db, 'findUser');
    summarize.mockImplementation(async () => {
      lookup.mockRejectedValue(new Error('Authority storage unavailable'));
      throw new Error('Optional summary unavailable');
    });
    try {
      await post(`runs/${admitted.body.runId}/advance`)
        .send({ fence: claimed.body.fence })
        .expect(503);
      const persisted = await storage.read(tenantId, 'channel', admitted.body.runId);
      expect(persisted?.state).toBe('executing');
      expect(persisted?.snapshot).toBeUndefined();
      expect(retired).toHaveLength(0);
    } finally {
      lookup.mockRestore();
    }
  }),
);

it(
  'reports only a stable execution hold code without exposing diagnostics or fabricating completion',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker-A' }).expect(200);
    advanceError = new ChannelExecutionError('dispatch_outcome_unknown');
    advanceError.message = 'sensitive provider details must remain private';
    const response = await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(409);
    expect(response.body).toEqual({ error: 'dispatch_outcome_unknown' });
    const persisted = await storage.read(tenantId, 'channel', admitted.body.runId);
    expect(persisted?.state).toBe('executing');
    expect(persisted?.snapshot).toBeUndefined();
    expect(invoked).toHaveLength(0);
  }),
);

it(
  'validates and durably preserves opaque provider presentation with an immutable text fallback',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker-A' }).expect(200);
    const fence = claimed.body.fence;
    await post(`runs/${admitted.body.runId}/advance`).send({ fence }).expect(200);
    await bindFixtureResponse(
      (await storage.read(tenantId, 'channel', admitted.body.runId))!,
      'reply-1',
    );
    await storage.saveSnapshot(
      tenantId,
      fence,
      { status: 'completed', responseId: 'reply-1', text: '# Answer', elapsedMs: 1 },
      Date.now(),
    );
    const payload = JSON.stringify([
      { type: 'header', text: { type: 'plain_text', text: 'Answer' } },
    ]);
    const part = {
      operationId: 'reply-part',
      kind: 'message',
      required: true,
      text: '*Answer*',
      presentation: { format: 'slack-blocks-v1', payload },
    };
    const plan = { revision: 'plan-1', rendererVersion: 'slack-structured-v2', parts: [part] };
    const route = `runs/${admitted.body.runId}/plan`;
    for (const invalid of [
      { ...part, kind: 'artifact' },
      { ...part, presentation: { format: 'bad format', payload } },
      { ...part, presentation: { format: 'slack-blocks-v1', payload: '{' } },
      { ...part, presentation: { format: 'slack-blocks-v1', payload: 'null' } },
      {
        ...part,
        presentation: { format: 'slack-blocks-v1', payload: JSON.stringify(['界'.repeat(22_000)]) },
      },
    ]) {
      await post(route)
        .send({ fence, plan: { ...plan, parts: [invalid] } })
        .expect(400);
    }
    await post(route).send({ fence, plan }).expect(200);
    expect((await storage.read(tenantId, 'channel', admitted.body.runId))?.plan).toEqual(plan);
    await post(route).send({ fence, plan }).expect(200);
    await post(route)
      .send({
        fence,
        plan: {
          ...plan,
          parts: [{ ...part, presentation: { ...part.presentation, payload: '[]' } }],
        },
      })
      .expect(409);
  }),
);
it(
  'returns a persisted maximum-part plan through claim and fenced mutation within the shared wire budget',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker-A' }).expect(200);
    const fence = claimed.body.fence;
    const route = `runs/${admitted.body.runId}`;
    await post(`${route}/advance`).send({ fence }).expect(200);
    await bindFixtureResponse(
      (await storage.read(tenantId, 'channel', admitted.body.runId))!,
      'reply-1',
    );
    await storage.saveSnapshot(
      tenantId,
      fence,
      { status: 'completed', responseId: 'reply-1', text: 'Answer', elapsedMs: 1 },
      Date.now(),
    );
    const plan: ChannelDeliveryPlan = {
      revision: 'plan-1',
      rendererVersion: 'test',
      parts: Array.from({ length: CHANNEL_DELIVERY_PARTS_HARD_MAX }, (_, i) => ({
        operationId: `part-${i}`,
        kind: 'message',
        required: true,
        text: '\u0000'.repeat(CHANNEL_DELIVERY_TEXT_MAX_CHARS),
        presentation: {
          format: 'slack-blocks-v1',
          payload: JSON.stringify({
            text: 'x'.repeat(CHANNEL_DELIVERY_PRESENTATION_MAX_BYTES - 1000),
          }),
        },
      })),
    };
    await storage.savePlan(tenantId, fence, plan, Date.now());
    // Delivery leases are reclaimed on expiry; the polling-only yield route does not release them.
    fakeNow = claimed.body.leaseExpiresAt + 1;
    const lease = await post('runs/claim').send({ owner: 'worker-B' }).expect(200);
    expect(lease.body.run.plan.parts).toHaveLength(CHANNEL_DELIVERY_PARTS_HARD_MAX);
    expect(lease.body.fence.owner).toBe('worker-B');
    for (const bytes of [
      Buffer.byteLength(lease.text),
      Buffer.byteLength(
        (
          await post(`${route}/begin`)
            .send({ fence: lease.body.fence, operationId: 'part-0' })
            .expect(200)
        ).text,
      ),
    ]) {
      expect(bytes).toBeGreaterThan(2 * 1024 * 1024);
      expect(bytes).toBeLessThan(CHANNEL_RUN_MAX_JSON_BYTES);
    }
  }),
);

function post(path: string, channelId = 'channel') {
  return request(app)
    .post(`/service/${channelId}/${path}`)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Tenant-Id', tenantId);
}

it(
  'yields only a currently authorized exact polling lease and rejects revoked authority',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
    await models.ChannelRun.updateOne(
      { tenantId, runId: run.runId },
      {
        $set: { execution: { ...run.execution, protocol: 'responses', responseId: 'response-1' } },
      },
    );
    const route = `runs/${admitted.body.runId}/yield`;
    await request(app)
      .post(`/service/channel/${route}`)
      .send({ fence: claimed.body.fence })
      .expect(401);
    await post(route)
      .send({ fence: { ...claimed.body.fence, runId: 'foreign' } })
      .expect(400);
    await post(route)
      .send({ fence: { ...claimed.body.fence, owner: 'foreign' } })
      .expect(409);
    const yieldSpy = jest.spyOn(storage, 'yieldLease');
    acl.set(users[0].id, 0);
    await post(route).send({ fence: claimed.body.fence }).expect(403);
    expect(yieldSpy).not.toHaveBeenCalled();
    yieldSpy.mockRestore();
  }),
);

it(
  'acknowledges a safe polling yield without invoking an Agent or releasing its lane',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
    await models.ChannelRun.updateOne(
      { tenantId, runId: run.runId },
      {
        $set: { execution: { ...run.execution, protocol: 'responses', responseId: 'response-1' } },
      },
    );
    const route = `runs/${admitted.body.runId}/yield`;
    await post(route).send({ fence: claimed.body.fence }).expect(204);
    await post(route).send({ fence: claimed.body.fence }).expect(409);
    expect((await storage.read(tenantId, 'channel', run.runId))?.leaseOwner).toBeUndefined();
    expect(invoked).toHaveLength(0);
    const lane = await models.ChannelLane.findOne({ tenantId, laneId: run.laneId }).lean();
    expect(lane?.activeRunId).toBe(run.runId);
  }),
);
async function link(
  actor: string,
  user: IUser,
  options?: ChannelLinkIssueOptions,
  channelId = 'channel',
) {
  slackEmails.set(actor, user.email);
  const channel = (await db.getAgentChannel(channelId))!;
  const identity = channelExternalIdentity(channel, actor);
  const issued = value(await authority.identity.issue(identity, options));
  const ticket = new URL(issued.url).hash.slice(1);
  const principal = { tenantId, userId: user.id, accountLabel: user.name! };
  const preview = value(await authority.identity.preview(principal, ticket));
  const accepted = value(await authority.identity.accept(principal, ticket, preview.revision));
  return value(await authority.identity.confirm(identity, accepted.linkId, accepted.revision));
}

it.each([false, true])(
  'applies email matching only when required for Slack linking (%s)',
  async (required) => {
    await scoped(async () => {
      requireSlackLinkEmailMatch = required;
      const channel = (await db.getAgentChannel('channel'))!;
      slackEmails.set('U1', users[0].email);
      const issued = value(await authority.identity.issue(channelExternalIdentity(channel, 'U1')));
      const ticket = new URL(issued.url).hash.slice(1);
      const forwarded = { tenantId, userId: users[1].id, accountLabel: 'Account B' };
      const pending = value(await authority.identity.preview(forwarded, ticket));
      const accepted = await authority.identity.accept(forwarded, ticket, pending.revision);
      if (required) {
        expect(accepted).toEqual({ ok: false, error: { code: 'forbidden' } });
      } else {
        const { linkId, revision } = value(accepted);
        const confirmation = await authority.identity.confirm(
          channelExternalIdentity(channel, 'U1'),
          linkId,
          revision,
        );
        expect(confirmation.ok).toBe(true);
      }
    })();
  },
);

it(
  'routes same-thread A and B to their own linked principals and independent histories through actual service handlers',
  scoped(async () => {
    await link('U1', users[0]);
    await post('runs').send(event('U2')).expect(403);
    await link('U2', users[1]);
    const a = await post('runs').send(event()).expect(201);
    const b = await post('runs').send(event('U2')).expect(201);
    const claimedA = await post('runs/claim').send({ owner: 'worker-A' }).expect(200);
    await post(`runs/${a.body.runId}/advance`).send({ fence: claimedA.body.fence }).expect(200);
    const claimedB = await post('runs/claim').send({ owner: 'worker-B' }).expect(200);
    await post(`runs/${b.body.runId}/advance`).send({ fence: claimedB.body.fence }).expect(200);
    expect(invoked.map((run) => run.principal.userId)).toEqual([users[0].id, users[1].id]);
    expect(invoked[0].execution?.conversationId).not.toBe(invoked[1].execution?.conversationId);
    expect(invoked[1].execution?.parentMessageId).toBe('00000000-0000-0000-0000-000000000000');
    expect(
      await storage.requestCancel(
        {
          tenantId,
          channelId: 'channel',
          agentId: 'agent',
          principal: (await authority.resolvePrincipal(
            (await db.getAgentChannelMetadata('channel'))!,
            event('U2').actor,
          ))!,
          admission: event('U2'),
        },
        a.body.runId,
      ),
    ).toBe(false);
  }),
);

it(
  'accepts cancel only from the original actor with its current account link and channel revision',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    await link('U2', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const path = `runs/${admitted.body.runId}/cancel`;
    await post(path)
      .send({ actor: event('U2').actor, revision: 'revision-1' })
      .expect(403);
    await post(path).send({ actor: event().actor, revision: 'old' }).expect(403);
    expect(
      (await storage.read(tenantId, 'channel', admitted.body.runId))?.cancellationRequested,
    ).toBe(false);
    await post(path).send({ actor: event().actor, revision: 'revision-1' }).expect(202);
    expect(
      (await storage.read(tenantId, 'channel', admitted.body.runId))?.cancellationRequested,
    ).toBe(true);
    value(
      await authority.identity.revoke(
        { tenantId, userId: users[0].id, accountLabel: 'A' },
        linked.linkId,
        linked.revision,
      ),
    );
    await post(path).send({ actor: event().actor, revision: 'revision-1' }).expect(403);
  }),
);

it(
  'shared mode is deny-by-default owner-only and never falls back to creator authority for B',
  scoped(async () => {
    await db.updateAgentChannel('channel', users[0].id, { credentialMode: 'shared' });
    await link('U1', users[0]);
    await expect(link('U2', users[1])).rejects.toThrow('forbidden');
    await post('runs').send(event('U2')).expect(403);
    await post('runs')
      .send({ ...event('U2'), principal: { userId: users[0].id } })
      .expect(400);
    await post('runs').send(event()).expect(201);
  }),
);

it(
  'rechecks link revocation and current ACL before execution, not only at admission',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    acl.set(users[0].id, 0);
    await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(403);
    expect((await storage.read(tenantId, 'channel', admitted.body.runId))?.state).toBe('cancelled');
    acl.set(users[0].id, PermissionBits.VIEW);
    const next = await post('runs').send(event('U1', 'after-acl-restored')).expect(201);
    const nextClaim = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    value(
      await authority.identity.revoke(
        { tenantId, userId: users[0].id, accountLabel: 'A' },
        linked.linkId,
        linked.revision,
      ),
    );
    await post(`runs/${next.body.runId}/advance`).send({ fence: nextClaim.body.fence }).expect(403);
    expect(invoked).toHaveLength(0);
  }),
);

it(
  'retires revoked queued work without exposing its view, then admits the next actor lane',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    await link('U2', users[1]);
    const a = await post('runs').send(event()).expect(201);
    const b = await post('runs').send(event('U2')).expect(201);
    value(
      await authority.identity.revoke(
        { tenantId, userId: users[0].id, accountLabel: 'A' },
        linked.linkId,
        linked.revision,
      ),
    );
    await post('runs/claim').send({ owner: 'cleanup-worker' }).expect(204);
    expect(retired).toHaveLength(1);
    expect(retired[0]).toMatchObject({
      runId: a.body.runId,
      cancellationRequested: true,
      errorCode: 'channel_authority_changed',
    });
    expect(retired[0].execution).toBeUndefined();
    expect((await storage.read(tenantId, 'channel', a.body.runId))?.state).toBe('cancelled');
    const next = await post('runs/claim').send({ owner: 'next-worker' }).expect(200);
    expect(next.body.run.runId).toBe(b.body.runId);
    expect(invoked).toHaveLength(0);
  }),
);

it(
  'requires the exact worker fence for cleanup, never another actor action, and latches authority loss',
  scoped(async () => {
    await link('U1', users[0]);
    await link('U2', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    acl.set(users[0].id, 0);
    await post(`runs/${admitted.body.runId}/cancel`)
      .send({ actor: event('U2').actor, revision: 'revision-1' })
      .expect(403);
    await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: { ...claimed.body.fence, owner: 'other-worker' } })
      .expect(409);
    expect(retired).toHaveLength(0);
    retirement = 'pending';
    await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(403);
    expect((await storage.read(tenantId, 'channel', admitted.body.runId))?.state).toBe('queued');
    acl.set(users[0].id, PermissionBits.VIEW);
    retirement = 'stopped';
    await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(403);
    expect((await storage.read(tenantId, 'channel', admitted.body.runId))?.state).toBe('cancelled');
    expect(invoked).toHaveLength(0);
  }),
);

it(
  'does not turn a permission lookup outage into revocation or cleanup',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const lookup = jest
      .spyOn(db, 'getActiveAgentChannel')
      .mockRejectedValueOnce(new Error('database unavailable'));
    await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(503);
    lookup.mockRestore();
    expect(retired).toHaveLength(0);
    expect(await storage.read(tenantId, 'channel', admitted.body.runId)).toMatchObject({
      cancellationRequested: false,
      state: 'queued',
    });
    await post(`runs/${admitted.body.runId}/advance`)
      .send({ fence: claimed.body.fence })
      .expect(200);
  }),
);

it(
  'rejects wrong workspace/app, foreign tenant and unauthenticated admission',
  scoped(async () => {
    await link('U1', users[0]);
    const forged = event();
    forged.actor.teamId = 'T2';
    await post('runs').send(forged).expect(403);
    await request(app).post('/service/channel/runs').send(event()).expect(401);
    await request(app)
      .post('/service/channel/runs')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Tenant-Id', 'other')
      .send(event())
      .expect(404);
    expect(invoked).toHaveLength(0);
  }),
);

it.each(['revoked', 'renewed', 'expired', 'replaced'] as const)(
  'checks refreshed authority and lease after artifact retrieval: %s',
  (change) =>
    scoped(async () => {
      const linked = await link('U1', users[0]);
      await post('runs').send(event()).expect(201);
      const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
      const fence = claimed.body.fence;
      const run = await storage.prepareExecution(tenantId, fence, Date.now());
      await bindFixtureResponse(run, 'response');
      const file = await db.publishRunArtifactFile({
        scope: {
          userId: users[0].id,
          tenantId,
          conversationId: run.execution!.conversationId,
          runId: 'response',
          executionId: 'execution',
          agentId: 'agent',
          sourceFileId: 'source',
        },
        provenance: {
          runId: 'response',
          executionId: 'execution',
          agentId: 'agent',
          sourceFileId: 'source',
          publishedAt: new Date().toISOString(),
          inputFileIds: [],
        },
        file: {
          filename: 'result.txt',
          filepath: '/synthetic/result.txt',
          bytes: 4,
          type: 'text/plain',
          source: FileSources.local,
        },
      });
      const sha256 = createHash('sha256').update('file').digest('hex');
      const descriptor = {
        artifactId: `${file.file_id}:${sha256}`,
        filename: 'result.txt',
        mediaType: 'text/plain',
        bytes: 4,
        sha256,
      };
      await storage.saveSnapshot(
        tenantId,
        fence,
        {
          status: 'completed',
          responseId: 'response',
          text: 'answer',
          elapsedMs: 1,
          artifacts: [descriptor],
        },
        Date.now(),
      );
      const initial = (await storage.read(tenantId, 'channel', run.runId))!;
      artifactRead = async () => {
        if (change === 'revoked') {
          value(
            await authority.identity.revoke(
              { tenantId, userId: users[0].id, accountLabel: 'A' },
              linked.linkId,
              linked.revision,
            ),
          );
          return;
        }
        if (change === 'renewed')
          await storage.renew(tenantId, fence, initial.leaseExpiresAt - 1, 60000);
        fakeNow = initial.leaseExpiresAt + 1;
        if (change === 'replaced')
          expect(
            await storage.claim(tenantId, 'channel', 'replacement', fakeNow, 60000),
          ).not.toBeNull();
      };
      const response = await post(
        `runs/${run.runId}/artifacts/${encodeURIComponent(descriptor.artifactId)}`,
      )
        .send({ fence })
        .expect({ renewed: 200, revoked: 403, expired: 409, replaced: 409 }[change]);
      if (change === 'renewed') {
        expect(response.body).toEqual(Buffer.from('file'));
        expect(response.headers['x-artifact-sha256']).toBe(sha256);
      } else {
        expect(response.body).toEqual({
          error: change === 'revoked' ? 'channel_authority_changed' : 'stale_fence',
        });
        expect(response.headers['x-artifact-sha256']).toBeUndefined();
        if (change === 'revoked')
          expect((await storage.read(tenantId, 'channel', run.runId))?.state).toBe('cancelled');
      }
    })(),
);

it.each(['expired', 'revoked', 'changed-binding'] as const)(
  'refuses %s issued credentials without minting replacements',
  (change) =>
    scoped(async () => {
      await link('U1', users[0]);
      await post('runs').send(event()).expect(201);
      const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
      const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
      const credentials = responseCredentials();
      await credentials.provision(run);
      const saved = (await storage.read(tenantId, 'channel', run.runId))!;
      expect(await credentials.isCurrent(saved)).toBe(true);
      let checked = saved;
      if (change === 'changed-binding') {
        const foreign = await db.createAgentApiKey({
          userId: users[0].id,
          name: 'Other run credential',
          binding: { kind: 'channel_run', id: 'another/run' },
        });
        checked = { ...saved, execution: { ...saved.execution!, apiKeyId: foreign.id } };
      } else if (change === 'revoked')
        await db.deleteAgentApiKey(saved.execution!.apiKeyId!, users[0].id);
      else
        await models.AgentApiKey.updateOne(
          { _id: saved.execution!.apiKeyId },
          { $set: { expiresAt: new Date(0) } },
        );
      const create = jest.spyOn(db, 'createAgentApiKey');
      expect(await credentials.isCurrent(checked)).toBe(false);
      await expect(credentials.provision(checked)).rejects.toThrow('authority changed');
      expect(create).not.toHaveBeenCalled();
      expect((await storage.read(tenantId, 'channel', run.runId))?.execution?.apiKeyId).toBe(
        saved.execution!.apiKeyId,
      );
    })(),
);

it(
  'reauthorizes trace operations on retry without rewriting frozen answers or metric totals',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claim = await post('runs/claim').send({ owner: 'first' }).expect(200);
    const run = (await storage.read(tenantId, 'channel', admitted.body.runId))!;
    const metrics = await summarize(run, { status: 'completed', text: 'Answer', elapsedMs: 12 });
    let allowed = true;
    const traceUrl = 'https://cloud.langfuse.com/project/project/sessions/conversation';
    let currentUrl = traceUrl;
    let amount = '1';
    summarize.mockImplementation(async () => ({
      ...metrics,
      costUSD: { coverage: 'complete', coveredRuns: 1, value: amount, basis: 'provider_reported' },
      ...(allowed ? { session: { url: currentUrl } } : {}),
    }));
    nextSnapshot = { status: 'completed', text: 'Answer', elapsedMs: 12 };
    const route = `runs/${admitted.body.runId}`;
    const first = await post(`${route}/advance`).send({ fence: claim.body.fence }).expect(200);
    const answer = { operationId: 'answer', kind: 'message', required: true, text: 'Answer' };
    const trace = {
      operationId: 'trace',
      kind: 'message',
      required: false,
      text: traceUrl,
      traceUrl,
    };
    const plan = { revision: 'v1', rendererVersion: 'v1', parts: [answer, trace] };
    await post(`${route}/plan`)
      .send({
        fence: claim.body.fence,
        plan: { ...plan, parts: [answer, { ...trace, required: true }] },
      })
      .expect(400);
    const planned = await post(`${route}/plan`).send({ fence: claim.body.fence, plan }).expect(200);
    expect(planned.body.plan.parts).toEqual(plan.parts);
    allowed = false;
    amount = '999';
    const replay = await post(`${route}/advance`).send({ fence: claim.body.fence }).expect(200);
    expect(JSON.stringify(replay.body)).not.toContain(traceUrl);
    expect(replay.body.plan.parts).toEqual([answer]);
    expect(replay.body.snapshot.summary.costUSD).toEqual(first.body.snapshot.summary.costUSD);
    fakeNow = Date.now() + 60001;
    const retry = await post('runs/claim').send({ owner: 'replacement' }).expect(200);
    expect(JSON.stringify(retry.body)).not.toContain(traceUrl);
    await post(`${route}/begin`)
      .send({ fence: retry.body.fence, operationId: 'trace' })
      .expect(409, { error: 'trace_unavailable' });
    expect(
      (await storage.read(tenantId, 'channel', admitted.body.runId))?.receipts.find(
        (receipt) => receipt.operationId === 'trace',
      ),
    ).toMatchObject({ attempts: 0, outcome: 'planned' });
    await post(`${route}/begin`)
      .send({ fence: retry.body.fence, operationId: 'answer' })
      .expect(200);
    allowed = true;
    currentUrl = 'https://cloud.langfuse.com/project/changed/sessions/conversation';
    const changed = await post(`${route}/advance`).send({ fence: retry.body.fence }).expect(200);
    expect(changed.body.snapshot.summary.session.url).toBe(currentUrl);
    expect(changed.body.plan.parts).toEqual([answer]);
    expect(JSON.stringify(changed.body)).not.toContain(traceUrl);
    const retained = (await storage.read(tenantId, 'channel', admitted.body.runId))!;
    expect(retained.plan).toEqual(plan);
    expect(retained.snapshot!.summary!.costUSD).toEqual(first.body.snapshot.summary.costUSD);
  }),
);

it.each(['revoked', 'expired', 'foreign-binding'] as const)(
  'rejects %s keys in both source and request authorization',
  (change) =>
    scoped(async () => {
      await link('U1', users[0]);
      await post('runs').send(event()).expect(201);
      const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
      const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
      const credentials = responseCredentials();
      await credentials.provision(run);
      const saved = (await storage.read(tenantId, 'channel', run.runId))!;
      const binding = { kind: 'channel_run' as const, id: `channel/${run.runId}` };
      const keyId = saved.execution!.apiKeyId!;
      const owner = { tenantId, userId: users[0].id };
      const probe = express();
      probe.use(express.json());
      probe.post('/probe', async (req, res) => {
        req.originalUrl = '/api/agents/v1/responses';
        res.json({
          allowed: await credentials.authorizeRequest({
            keyId,
            binding,
            user: users[0],
            request: req,
          }),
        });
      });
      const requestAllowed = async () =>
        (
          await request(probe)
            .post('/probe')
            .set('Idempotency-Key', `channel:${run.runId}`)
            .send({
              model: 'agent',
              input: run.admission.input,
              background: true,
              store: true,
              memory: 'none',
            })
            .expect(200)
        ).body.allowed;
      expect(await credentials.authorizeSource(binding, keyId, owner, 'agent')).toBe(true);
      expect(await requestAllowed()).toBe(true);
      if (change === 'revoked') await db.deleteAgentApiKey(keyId, users[0].id);
      else
        await models.AgentApiKey.collection.updateOne(
          { _id: new mongoose.Types.ObjectId(keyId) },
          {
            $set:
              change === 'expired'
                ? { expiresAt: new Date(0) }
                : { binding: { kind: 'channel_run', id: 'other/run' } },
          },
        );
      expect(await credentials.authorizeSource(binding, keyId, owner, 'agent')).toBe(false);
      expect(await requestAllowed()).toBe(false);
    })(),
);

it(
  'requires persisted cancellation intent for a run-key cancel capability',
  scoped(async () => {
    await link('U1', users[0]);
    await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
    const credentials = responseCredentials();
    await credentials.provision(run);
    const saved = (await storage.read(tenantId, 'channel', run.runId))!;
    await bindFixtureResponse(saved, 'resp_cancel');
    const probe = express();
    probe.post('/probe', async (req, res) => {
      req.originalUrl = '/api/agents/v1/responses/resp_cancel/cancel';
      res.json({
        allowed: await credentials.authorizeRequest({
          keyId: saved.execution!.apiKeyId!,
          binding: { kind: 'channel_run', id: `channel/${run.runId}` },
          user: users[0],
          request: req,
        }),
      });
    });
    expect((await request(probe).post('/probe').expect(200)).body.allowed).toBe(false);
    await storage.requestCancel(saved, saved.runId);
    expect((await request(probe).post('/probe').expect(200)).body.allowed).toBe(true);
  }),
);

it.each([false, true])(
  'starts independent authorization reads together and evaluates final expiry: %s',
  (expires) =>
    scoped(async () => {
      await link('U1', users[0]);
      await post('runs').send(event()).expect(201);
      const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
      const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
      await responseCredentials().provision(run);
      const saved = (await storage.read(tenantId, 'channel', run.runId))!;
      const key = (await db.getAgentApiKeyById(saved.execution!.apiKeyId!, users[0].id))!;
      let clock = Date.now();
      key.expiresAt = new Date(clock + 10);
      let entered!: () => void;
      let release!: () => void;
      const policyEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const policyGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const readKey = jest.fn(async () => key);
      const credentials = responseCredentials({
        now: () => clock,
        getKey: readKey,
        resolvePrincipal: async () => {
          entered();
          await policyGate;
          return saved.principal;
        },
      });
      const result = credentials.authorizeSource(
        { kind: 'channel_run', id: `channel/${run.runId}` },
        saved.execution!.apiKeyId!,
        { tenantId, userId: users[0].id },
        'agent',
      );
      try {
        await policyEntered;
        expect(readKey).toHaveBeenCalledTimes(1);
        if (expires) clock += 20;
        release();
        expect(await result).toBe(!expires);
      } finally {
        release();
        await result.catch(() => undefined);
      }
    })(),
);

it(
  'reconciles verified unknown delivery once and releases the actor lane without reexecution',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const first = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const next = await post('runs').send(event('U1', 'next')).expect(201);
    const route = `runs/${admitted.body.runId}`;
    nextSnapshot = { status: 'completed', text: 'Answer', elapsedMs: 1 };
    await post(`${route}/advance`).send({ fence: first.body.fence }).expect(200);
    await post(`${route}/plan`)
      .send({
        fence: first.body.fence,
        plan: {
          revision: 'plan',
          rendererVersion: 'test',
          parts: [{ operationId: 'answer', kind: 'message', required: true, text: 'Answer' }],
        },
      })
      .expect(200);
    await post(`${route}/begin`)
      .send({ fence: first.body.fence, operationId: 'answer' })
      .expect(200);
    const receipt = { operationId: 'answer', outcome: 'unknown', attempts: 1 };
    await post(`${route}/settle`).send({ fence: first.body.fence, receipt }).expect(200);
    await post(`${route}/commit`)
      .send({ fence: first.body.fence })
      .expect(409, { error: 'delivery_incomplete' });
    await post(`${route}/begin`)
      .send({ fence: first.body.fence, operationId: 'answer' })
      .expect(409);
    fakeNow = (await storage.read(tenantId, 'channel', admitted.body.runId))!.leaseExpiresAt + 1;
    const replacement = await post('runs/claim').send({ owner: 'reconciler' }).expect(200);
    const fence = replacement.body.fence;
    const verified = { ...receipt, outcome: 'confirmed', externalMessageKey: 'C1:verified' };
    await post(`${route}/delivery/reconcile`)
      .send({ fence: first.body.fence, receipt: verified })
      .expect(409);
    await post(`${route}/delivery/reconcile`)
      .send({ fence, receipt: { ...verified, attempts: 2 } })
      .expect(409);
    await post(`${route}/delivery/reconcile`)
      .send({ fence, receipt: { ...verified, externalMessageKey: 'C2:foreign' } })
      .expect(400);
    await post(`${route}/delivery/reconcile`)
      .send({ fence, receipt: { ...receipt, outcome: 'confirmed' } })
      .expect(409);
    await post(`${route}/delivery/reconcile`).send({ fence, receipt: verified }).expect(200);
    await post(`${route}/delivery/reconcile`).send({ fence, receipt: verified }).expect(200);
    await post(`${route}/delivery/reconcile`)
      .send({ fence, receipt: { ...verified, externalMessageKey: 'C1:changed' } })
      .expect(409);
    const delivered = await post(`${route}/commit`).send({ fence }).expect(200);
    expect(delivered.body.state).toBe('delivered');
    expect(delivered.body.receipts[0]).toMatchObject({
      outcome: 'confirmed',
      attempts: 1,
      externalMessageKey: 'C1:verified',
    });
    expect(invoked).toHaveLength(1);
    const nextClaim = await post('runs/claim').send({ owner: 'next-worker' }).expect(200);
    expect(nextClaim.body.run.runId).toBe(next.body.runId);
  }),
);

it(
  'reconciles verified unknown progress with the same revision and provider identity',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const fence = claimed.body.fence;
    const route = `runs/${admitted.body.runId}/progress`;
    await post(`${route}/plan`)
      .send({ fence, revision: 1, rendererVersion: 'test', text: 'Working' })
      .expect(200);
    await post(`${route}/begin`).send({ fence, revision: 1 }).expect(200);
    await post(`${route}/settle`)
      .send({ fence, revision: 1, receipt: { outcome: 'unknown', attempts: 1 } })
      .expect(200);
    const receipt = { outcome: 'confirmed', attempts: 1, externalMessageKey: 'C1:progress' };
    await post(`${route}/reconcile`).send({ fence, revision: 2, receipt }).expect(409);
    await post(`${route}/reconcile`)
      .send({ fence, revision: 1, receipt: { ...receipt, externalMessageKey: 'C2:foreign' } })
      .expect(400);
    await post(`${route}/reconcile`).send({ fence, revision: 1, receipt }).expect(200);
    await post(`${route}/reconcile`).send({ fence, revision: 1, receipt }).expect(200);
    await post(`${route}/reconcile`)
      .send({ fence, revision: 1, receipt: { ...receipt, externalMessageKey: 'C1:changed' } })
      .expect(409);
    const updated = await post(`${route}/plan`)
      .send({ fence, revision: 2, rendererVersion: 'test', text: 'Updated' })
      .expect(200);
    expect(updated.body.progress).toMatchObject({
      revision: 2,
      text: 'Updated',
      externalMessageKey: 'C1:progress',
    });
  }),
);

it(
  'propagates key lookup outages without converting them to revocation',
  scoped(async () => {
    await link('U1', users[0]);
    await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
    await responseCredentials().provision(run);
    const saved = (await storage.read(tenantId, 'channel', run.runId))!;
    const credentials = responseCredentials({
      getKey: async () => {
        throw new Error('key store unavailable');
      },
    });
    await expect(
      credentials.authorizeSource(
        { kind: 'channel_run', id: `channel/${run.runId}` },
        saved.execution!.apiKeyId!,
        { tenantId, userId: users[0].id },
        'agent',
      ),
    ).rejects.toThrow('key store unavailable');
    expect((await storage.read(tenantId, 'channel', run.runId))?.cancellationRequested).toBe(false);
  }),
);

it(
  'enforces run, input, endpoint and live actor-link authority for bound API keys',
  scoped(async () => {
    const linked = await link('U1', users[0]);
    await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    const run = await storage.prepareExecution(tenantId, claimed.body.fence, Date.now());
    const credentials = responseCredentials();
    const key = await credentials.provision(run);
    const saved = (await storage.read(tenantId, 'channel', run.runId))!;
    const authenticate = createRequireApiKeyAuth({
      validateAgentApiKey: db.validateAgentApiKey,
      validateBoundAgentApiKey: db.validateBoundAgentApiKey,
      findUser: db.findUser,
      isPrincipalActive: db.isAgentTriggerPrincipalActive,
      authorizeBinding: credentials.authorizeRequest,
      enrollmentRequired: () => false,
    });
    const api = express();
    api.use(express.json());
    api.use((_req, _res, next) => {
      tenantStorage.run({ tenantId }, next);
    });
    api.use(async (req, res, next) => {
      await authenticate(req as ApiKeyAuthRequest, res, next);
    });
    api.all(/.*/, (_req, res) => {
      res.sendStatus(204);
    });
    const body = {
      model: 'agent',
      input: event().input,
      background: true,
      store: true,
      stream: false,
      memory: 'none',
    };
    const call = (path = '/api/agents/v1/responses', bearer = key) =>
      request(api)
        .post(path)
        .auth(bearer, { type: 'bearer' })
        .set('Idempotency-Key', `channel:${run.runId}`);
    await call().send(body).expect(204);
    await call()
      .send({ ...body, model: 'other-agent' })
      .expect(403);
    await call()
      .send({ ...body, input: 'Not the admitted Slack message' })
      .expect(403);
    /** Others read this channel, and the gateway may not leave that out. */
    await call()
      .send({ ...body, memory: undefined })
      .expect(403);
    /** A field of a newer version: the gateway tries again on this code, and ends the run on others. */
    const newer = await call()
      .send({ ...body, timezone: 'Asia/Tokyo' })
      .expect(403);
    expect(newer.body.error.code).toBe('api_key_authority_changed');
    await call('/api/agents/v1/chat/completions').send(body).expect(403);
    const orphan = await db.createAgentApiKey({
      userId: users[0].id,
      name: 'Unpublished candidate',
      binding: { kind: 'channel_run', id: `channel/${run.runId}` },
    });
    await call('/api/agents/v1/responses', orphan.key).send(body).expect(403);
    const ordinary = await db.createAgentApiKey({ userId: users[0].id, name: 'Ordinary key' });
    await call('/api/agents/v1/chat/completions', ordinary.key).send(body).expect(204);
    const download = (bearer: string) =>
      request(api).get('/api/agents/v1/files/generated/content').auth(bearer, { type: 'bearer' });
    await download(ordinary.key).expect(204);
    await download(key).expect(403);
    await storage.requestCancel(
      {
        tenantId,
        channelId: 'channel',
        agentId: run.agentId,
        principal: run.principal,
        admission: run.admission,
      },
      run.runId,
    );
    await call().send(body).expect(403);
    const response = await createResponseStorage(mongoose).reserve({
      tenantId,
      userId: users[0].id,
      responseId: `resp_${run.runId}`,
      requestKey: `channel:${run.runId}`,
      sourceKeyId: saved.execution!.apiKeyId,
      agentId: 'agent',
      fingerprint: 'cancelled-request',
      requestJSON: JSON.stringify(body),
      conversationId: 'canonical-cancelled',
      parentMessageId: '00000000-0000-0000-0000-000000000000',
    });
    if (!response.ok) throw new Error('Reservation failed');
    const recovered = await storage.recoverResponse(tenantId, claimed.body.fence, Date.now());
    expect(await credentials.provision(recovered!)).toBe(key);
    await call().send(body).expect(403);
    await call(`/api/agents/v1/responses/${response.record.responseId}/cancel`)
      .send({})
      .expect(204);
    await call('/api/agents/v1/responses/resp_unrelated/cancel').send({}).expect(403);
    value(
      await authority.identity.revoke(
        { tenantId, userId: users[0].id, accountLabel: 'A' },
        linked.linkId,
        linked.revision,
      ),
    );
    await call().send(body).expect(403);
    await call(`/api/agents/v1/responses/${response.record.responseId}/cancel`)
      .send({})
      .expect(403);
    expect(
      await credentials.authorizeSource(
        { kind: 'channel_run', id: `channel/${run.runId}` },
        saved.execution!.apiKeyId!,
        { userId: users[0].id, tenantId },
        'agent',
      ),
    ).toBe(false);
  }),
);

it(
  'returns distinct claim, renewal and pre-credential cancellation contracts through real handlers',
  scoped(async () => {
    await link('U1', users[0]);
    const admitted = await post('runs').send(event()).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'worker' }).expect(200);
    expect(Object.keys(claimed.body).sort()).toEqual(['fence', 'leaseExpiresAt', 'run']);
    const base = `runs/${admitted.body.runId}`;
    const renewed = await post(`${base}/renew`).send({ fence: claimed.body.fence }).expect(200);
    expect(Object.keys(renewed.body).sort()).toEqual(['fence', 'leaseExpiresAt']);
    expect(renewed.body.fence).toEqual(claimed.body.fence);
    await post(`${base}/cancel`)
      .send({ actor: event().actor, revision: 'revision-1', externalChannelId: 'C1' })
      .expect(202);
    const prepared = await post(`${base}/response/prepare`)
      .send({ fence: claimed.body.fence })
      .expect(200);
    expect(Object.keys(prepared.body)).toEqual(['settled']);
    expect(prepared.body.settled).toMatchObject({
      runId: admitted.body.runId,
      state: 'delivering',
      cancellationRequested: true,
      snapshot: { status: 'cancelled' },
    });
    expect(responseCredential).not.toHaveBeenCalled();
    expect(invoked).toHaveLength(0);
  }),
);

it.each([0, 1])('keeps Stop retries bound across relinking to account %i', (target) =>
  scoped(async () => {
    const linked = await link('U1', users[0]);
    fakeNow = Date.now() + 1000;
    const admission = event();
    await post('runs').send(admission).expect(201);
    await post('runs/claim').send({ owner: 'first-worker' }).expect(200);
    const stop = {
      actor: admission.actor,
      externalThreadKey: admission.externalThreadKey,
      externalChannelId: admission.externalChannelId,
      eventAt: fakeNow + 60000,
    };
    await post('runs/stop-thread').send(stop).expect(202);
    value(
      await authority.identity.revoke(
        { tenantId, userId: users[0].id, accountLabel: 'A' },
        linked.linkId,
        linked.revision,
      ),
    );
    await link('U1', users[target]);
    fakeNow += 1000;
    const second = await post('runs').send(event('U1', 'after-relink')).expect(201);
    const claimed = await post('runs/claim').send({ owner: 'second-worker' }).expect(200);
    expect(claimed.body.run.runId).toBe(second.body.runId);
    await post('runs/stop-thread').send(stop).expect(200, { cancellationRequested: false });
    expect(
      (await storage.read(tenantId, 'channel', second.body.runId))?.cancellationRequested,
    ).toBe(false);
  })(),
);

describe('after the chat of a thread was deleted', () => {
  /** A message that the gateway claimed and started, up to its stored response. */
  async function start(eventId: string) {
    await post('runs').send(event('U1', eventId)).expect(201);
    const { body } = await post('runs/claim').send({ owner: eventId }).expect(200);
    await post(`runs/${body.fence.runId}/response/prepare`).send({ fence: body.fence }).expect(200);
    const run = await storage.read(tenantId, 'channel', body.fence.runId);
    if (!run) throw new Error('The run is gone');
    const bound = await bindFixtureResponse(run, `resp_${run.runId}`);
    const conversationId = bound.execution?.conversationId;
    await models.Conversation.create({ conversationId, user: users[0].id, endpoint: 'agents' });
    return { fence: body.fence, conversationId, responseId: `resp_${run.runId}` };
  }
  const prepare = async (eventId: string) => {
    await post('runs').send(event('U1', eventId)).expect(201);
    const { body } = await post('runs/claim').send({ owner: eventId }).expect(200);
    return post(`runs/${body.fence.runId}/response/prepare`).send({ fence: body.fence });
  };

  it(
    'asks for an answer without the one that is gone',
    scoped(async () => {
      await link('U1', users[0]);
      const { fence, conversationId, responseId } = await start('first');
      const part = { operationId: 'm', kind: 'message' as const, required: true, text: 'answer' };
      const at = Date.now();
      await storage.saveSnapshot(
        tenantId,
        fence,
        { status: 'completed', text: 'answer', responseId, elapsedMs: 1 },
        at,
      );
      await storage.savePlan(
        tenantId,
        fence,
        { revision: 'p', rendererVersion: 'test', parts: [part] },
        at,
      );
      await storage.beginDelivery(tenantId, fence, 'm', at);
      await storage.settleDelivery(
        tenantId,
        fence,
        { operationId: 'm', attempts: 1, outcome: 'confirmed', externalMessageKey: 'C1:reply' },
        at,
      );
      await post(`runs/${fence.runId}/commit`).send({ fence }).expect(200);
      await db.deleteConvos(users[0].id, { conversationId });

      const next = await prepare('second');

      expect(next.status).toBe(200);
      expect(next.body.request).toEqual({
        model: 'agent',
        input: event().input,
        background: true,
        store: true,
        memory: 'none',
      });
    }),
  );

  it(
    'lets the gateway say that the answer it was waiting for was stopped',
    scoped(async () => {
      await link('U1', users[0]);
      const { fence, conversationId } = await start('first');

      await db.deleteConvos(users[0].id, { conversationId });

      await post(`runs/${fence.runId}/advance`).send({ fence }).expect(409);
      const { body } = await post('runs/claim').send({ owner: 'again' }).expect(200);
      expect(body.fence.runId).toBe(fence.runId);
      const prepared = await post(`runs/${fence.runId}/response/prepare`)
        .send({ fence: body.fence })
        .expect(200);
      // Exactly what the gateway accepts as proof that nothing runs any more.
      expect(prepared.body.settled).toMatchObject({
        state: 'delivering',
        cancellationRequested: true,
        snapshot: { status: 'cancelled', text: '' },
      });
      expect(prepared.body.settled.snapshot).not.toHaveProperty('responseId');
    }),
  );
});
