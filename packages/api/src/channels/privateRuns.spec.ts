import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { channelConfigSchema } from 'librechat-data-provider';
import {
  createModels,
  createMethods,
  tenantStorage,
  createResponseStorage,
  runAsSystem,
  channelKeyKind,
  createChannelRunStorage,
} from '@librechat/data-schemas';
import type {
  ChannelRunRecord,
  ChannelRunAccess,
  ChannelRunStorage,
  AgentChannelRecord,
  AgentApiKeyListItem,
} from '@librechat/data-schemas';
import type {
  ChannelRunFence,
  ChannelRunSnapshot,
  ChannelDeliveryPart,
} from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { ChannelArtifactService } from './artifacts';
import type { KeyRunRequest } from '~/agents/keyRuns';
import { createBackgroundResponseService } from '~/agents/responses/background';
import { OwnAccessRefusedError, requireOwnAccess } from '~/agents/ownAccess';
import { createOwnAccessContext, keyRunContext } from '~/agents/keyRuns';
import { createPrivateTextCipher } from '~/protection/private/crypto';
import { createChannelResponseCredentials } from './credentials';
import { createChannelResponseRetirement } from './responses';
import { createChannelExecutionAdapter } from './execution';
import { createAgentRunEnvelope } from '~/agents/envelope';
import { createChannelRunHandlers } from './runs';

const tenantId = 'private-runs';
const channel: AgentChannelRecord = {
  tenantId,
  channelId: 'channel',
  agentId: 'agent',
  createdBy: 'owner',
  type: 'slack',
  status: 'active',
  credentialMode: 'shared',
  revision: 'v1',
  slack: { teamId: 'T1', appId: 'A1', botUserId: 'B1', appIdVerified: true },
};
const plan = {
  revision: 'r1',
  rendererVersion: 'v1',
  parts: [{ operationId: 'part-1', kind: 'message', required: true, text: 'the answer' }],
};

let mongo: MongoMemoryReplSet;
let storage: ChannelRunStorage;
let app: express.Express;
let clock: number;
let linked: Set<string>;
let keys: Map<string, AgentApiKeyListItem>;
let credentials: ReturnType<typeof createChannelResponseCredentials>;
const usesOwnAccess = jest.fn<Promise<ChannelRunAccess>, [ChannelRunRecord]>();
const warn = jest.fn();
const advance = jest.fn();
const missing = jest.fn();
/** Set by a test whose run has to get as far as its request. */
let credential: string | undefined;
const actor = (externalUserId = 'U1') => ({ teamId: 'T1', appId: 'A1', externalUserId });
const runs = () => mongoose.models.ChannelRun;
const lanes = () => mongoose.models.ChannelLane;
const scoped = (work: () => Promise<void>) => () => tenantStorage.run({ tenantId }, work);
const post = (path: string, body: object) => request(app).post(path).send(body);
const stored = (runId: string) => runs().findOne({ runId }).lean<ChannelRunRecord>();

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
  createModels(mongoose);
  await Promise.all([runs().init(), lanes().init()]);
  storage = createChannelRunStorage(mongoose);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await runAsSystem(async () => {
    const { AgentChannel, ChannelScope, StoredResponse } = mongoose.models;
    for (const model of [runs(), lanes(), AgentChannel, ChannelScope, StoredResponse])
      await model.deleteMany({});
    await createMethods(mongoose).createAgentChannel(channel);
  });
  clock = Date.now();
  linked = new Set(['U1', 'U2']);
  keys = new Map();
  warn.mockReset();
  advance.mockReset().mockImplementation(async (run: ChannelRunRecord) => ({
    snapshot: {
      responseId: run.execution!.responseId,
      status: 'in_progress',
      text: '',
      elapsedMs: 1,
    },
  }));
  usesOwnAccess.mockReset().mockResolvedValue(true);
  credential = undefined;
  missing.mockReset().mockResolvedValue([]);
  const resolvePrincipal: Parameters<
    typeof createChannelRunHandlers
  >[0]['resolvePrincipal'] = async (_channel, { externalUserId }) =>
    linked.has(externalUserId) ? { userId: `user-${externalUserId}`, channelRevision: 'v1' } : null;
  credentials = createChannelResponseCredentials({
    encrypt: async (v) => `enc:${v}`,
    decrypt: async (v) => v.replace(/^enc:/, ''),
    storage,
    responses: { read: async () => null },
    getChannel: async () => channel,
    resolvePrincipal,
    createKey: async ({ userId, name, expiresAt, binding }) => {
      const id = `key-${keys.size + 1}`;
      keys.set(id, {
        id,
        name,
        keyPrefix: 'sk_test',
        userId,
        createdAt: new Date(clock),
        expiresAt,
        binding,
      } as AgentApiKeyListItem);
      return { id, key: `secret-${id}` };
    },
    getKey: async (id) => keys.get(id) ?? null,
    deleteKey: async (id) => keys.delete(id),
    lifetimeMs: async () => 172_800_000,
    now: () => clock,
  });
  const handlers = createChannelRunHandlers({
    storage,
    usesOwnAccess,
    warn,
    now: () => clock,
    getMaxWaitMs: async () => 60_000,
    guard: (handler) => (req, res, next) => {
      handler(req, res, channel, channelConfigSchema.parse({ enabled: true })).catch(next);
    },
    resolvePrincipal,
    responseCredential: async () => {
      if (!credential) throw new Error('A run must not start here');
      return credential;
    },
    isCredentialCurrent: credentials.hasCurrentKey,
    publicBaseUrl: 'https://chat.example',
    advance,
    artifacts: { missing } as unknown as ChannelArtifactService,
    retireForAuthorityLoss: createChannelExecutionAdapter({
      responseRetirement: createChannelResponseRetirement({
        storage: { readCleanupIdentity: async () => null },
        recovery: storage,
        isCredentialCurrent: credentials.isCurrent,
        retireResponse: async () => 'stopped',
        now: () => clock,
      }),
      responseProjection: advance,
    }).retireForAuthorityLoss,
  });
  app = express();
  app.use(express.json());
  app.post('/runs', handlers.admit);
  app.post('/claim', handlers.claim);
  app.post('/:runId/review', handlers.review);
  app.post('/:runId/review/decision', handlers.submitReview);
  app.post('/:runId/advance', handlers.advance);
  app.post('/:runId/tell', handlers.tell);
  app.post('/:runId/post', handlers.post);
  app.post('/:runId/plan', handlers.plan);
  app.post('/:runId/yield', handlers.yieldLease);
  app.post('/:runId/renew', handlers.renew);
  app.post('/:runId/noticed', handlers.noticed);
  app.post('/:runId/shown', handlers.shown);
  app.post('/:runId/prepare', handlers.prepareResponse);
  app.post('/:runId/bind', handlers.bindResponse);
  app.post('/:runId/progress/plan', handlers.planProgress);
  app.post('/:runId/progress/begin', handlers.beginProgress);
  app.post('/:runId/progress/settle', handlers.settleProgress);
  app.post('/:runId/progress/reconcile', handlers.reconcileProgress);
  app.post('/:runId/preview/begin', handlers.beginPreview);
  app.post('/:runId/preview/settle', handlers.settlePreview);
  app.post('/:runId/delivery/begin', handlers.begin);
  app.post('/:runId/delivery/settle', handlers.settle);
  app.post('/:runId/delivery/reconcile', handlers.reconcileDelivery);
  app.post('/:runId/delivery/checkpoint', handlers.checkpointUpload);
  app.post('/:runId/artifact/:artifactId', handlers.artifact);
  app.post('/:runId/commit', handlers.commit);
  app.use((_error: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).end();
  });
});

const claim = () => post('/claim', { owner: 'worker', private: true });
async function start(eventId: string, { user = 'U1', place = 'C1' } = {}) {
  await post('/runs', {
    eventId,
    externalChannelId: place,
    externalThreadKey: `${place}:1`,
    externalMessageKey: `${place}:${eventId}`,
    actor: actor(user),
    input: 'What is on my calendar?',
  }).expect(201);
  const { body } = await claim().expect(200);
  return body.fence as ChannelRunFence;
}
/** The run once its response is going, under the key `key-<runId>`. */
async function execute(fence: ChannelRunFence) {
  const { runId } = fence;
  await storage.prepareExecution(tenantId, fence, clock);
  await credentials.provision((await stored(runId))!);
  const run = (await stored(runId))!;
  const { conversationId, parentMessageId, apiKeyId } = run.execution!;
  const root = parentMessageId === '00000000-0000-0000-0000-000000000000';
  await mongoose.models.StoredResponse.create({
    tenantId,
    sourceKeyId: apiKeyId,
    userId: run.principal.userId,
    responseId: `answer-${runId}`,
    requestKey: `channel:${runId}`,
    fingerprint: 'request',
    agentId: 'agent',
    requestJSON: JSON.stringify({
      model: 'agent',
      input: run.admission.input,
      background: true,
      store: true,
      ...(root ? {} : { previous_response_id: parentMessageId }),
    }),
    conversationId,
    parentMessageId,
    status: 'queued',
    revision: 0,
  });
  await storage.bindResponse(tenantId, fence, `answer-${runId}`, clock);
  await addAnswerMessage(run, `answer-${runId}`);
  return `answer-${runId}`;
}
async function addAnswerMessage(run: ChannelRunRecord, messageId: string) {
  await mongoose.models.Message.create({
    tenantId,
    conversationId: run.execution!.conversationId,
    messageId,
    user: run.principal.userId,
    isCreatedByUser: false,
  });
}
async function answer(
  fence: ChannelRunFence,
  status: ChannelRunSnapshot['status'] = 'completed',
  files: ChannelDeliveryPart[] = [],
  notes: ChannelDeliveryPart[] = [],
  run: (held: ChannelRunFence) => Promise<string> = execute,
) {
  const responseId = await run(fence);
  const artifacts = files.map(({ artifactId = '', text }) => ({
    artifactId,
    filename: text,
    mediaType: 'text/csv',
    bytes: 1,
    sha256: 'sha',
  }));
  await storage.saveSnapshot(
    tenantId,
    fence,
    { responseId, status, text: 'the answer', elapsedMs: 1, artifacts },
    clock,
  );
  await post(`/${fence.runId}/plan`, {
    fence,
    plan: { ...plan, parts: [...plan.parts, ...files, ...notes] },
  }).expect(200);
}
async function show(eventId: string) {
  const fence = await start(eventId);
  await answer(fence);
  await post(`/${fence.runId}/shown`, { fence, delivered: true }).expect(200);
  return fence.runId;
}
const press = (runId: string, user = 'U1', more: object = {}) =>
  post(`/${runId}/post`, { actor: actor(user), revision: 'v1', ...more });
async function deliver(held?: ChannelRunFence) {
  const fence = held ?? ((await claim().expect(200)).body.fence as ChannelRunFence);
  await post(`/${fence.runId}/delivery/begin`, { fence, operationId: 'part-1' }).expect(200);
  const receipt = { operationId: 'part-1', attempts: 1 };
  await post(`/${fence.runId}/delivery/settle`, {
    fence,
    receipt: { ...receipt, outcome: 'confirmed', externalMessageKey: 'C1:posted' },
  }).expect(200);
  return post(`/${fence.runId}/commit`, { fence }).expect(200);
}

const part = { operationId: 'part-1', attempts: 1 };
const message = { attempts: 1, externalMessageKey: 'C1:9' };
const sent = { ...message, outcome: 'confirmed' };
/** Everything that writes, or records something written, where others read. */
const publicSteps: Array<[string, object]> = [
  ['progress/plan', { revision: 1, rendererVersion: 'v1', text: 'Reading your calendar' }],
  ['progress/begin', { revision: 1 }],
  ['progress/settle', { revision: 1, receipt: sent }],
  ['progress/reconcile', { revision: 1, receipt: sent }],
  ['preview/begin', {}],
  ['preview/settle', { receipt: sent }],
  ['delivery/begin', { operationId: 'part-1' }],
  ['delivery/settle', { receipt: { ...sent, operationId: 'part-1' } }],
  ['delivery/reconcile', { receipt: { ...sent, operationId: 'part-1' } }],
  ['delivery/checkpoint', { ...part, upload: { fileId: 'F1', stage: 'allocated' } }],
  ['artifact/file-1', {}],
  ['commit', {}],
];

describe('nothing of a private run reaches the channel before its person posts it', () => {
  const conditions: Array<[string, (runId: string) => Promise<unknown>]> = [
    ['private', async () => undefined],
    ['not decided', (runId) => runs().updateOne({ runId }, { $unset: { privacy: 1 } })],
    ['unreadable', (runId) => runs().updateOne({ runId }, { $set: { privacy: {} } })],
  ];
  it.each(conditions)('refuses every public step of a run that is %s', (_name, change) =>
    tenantStorage.run({ tenantId }, async () => {
      const phases = [async () => undefined, execute, answer];
      for (const [index, reach] of phases.entries()) {
        await runs().deleteMany({});
        await lanes().deleteMany({});
        await mongoose.models.StoredResponse.deleteMany({});
        const fence = await start(`Ev${index}`);
        await reach(fence);
        await change(fence.runId);
        const before = await stored(fence.runId);
        for (const [step, body] of publicSteps) {
          const { status } = await post(`/${fence.runId}/${step}`, { fence, ...body });
          expect([step, status]).toEqual([step, 409]);
        }
        expect(await stored(fence.runId)).toEqual(before);
      }
    }),
  );

  it(
    'refuses them in storage as well, whoever calls it',
    scoped(async () => {
      const fence = await start('Ev1');
      await answer(fence);
      const progress = { revision: 1, rendererVersion: 'v1', text: '' };
      for (const step of [
        () => storage.planProgress(tenantId, fence, progress, clock),
        () => storage.beginProgress(tenantId, fence, 1, clock),
        () => storage.beginPreview(tenantId, fence, clock),
        () => storage.beginDelivery(tenantId, fence, 'part-1', clock),
        () => storage.commitDelivery(tenantId, fence, clock),
      ])
        await expect(step()).rejects.toMatchObject({ code: 'private_run' });
    }),
  );

  it(
    'keeps the thread private for its person only, and continues from what they saw',
    scoped(async () => {
      const first = await show('Ev1');
      usesOwnAccess.mockResolvedValue(false);
      const next = await start('Ev2');
      expect((await stored(next.runId))?.privacy).toEqual({ private: true });
      await execute(next);
      expect((await stored(next.runId))?.execution?.parentMessageId).toBe(`answer-${first}`);
      const other = await start('Ev3', { user: 'U2' });
      expect((await stored(other.runId))?.privacy).toEqual({ private: false });
    }),
  );

  it(
    'leaves direct messages as they are',
    scoped(async () => {
      const fence = await start('Ev1', { place: 'D1' });
      expect((await stored(fence.runId))?.privacy).toEqual({ private: false });
      expect(usesOwnAccess).not.toHaveBeenCalled();
    }),
  );

  it(
    'decides again when it could not find out, and gives out nothing until then',
    scoped(async () => {
      usesOwnAccess.mockRejectedValueOnce(new Error('database down'));
      await post('/runs', {
        eventId: 'Ev1',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1',
        externalMessageKey: 'C1:2',
        actor: actor(),
        input: 'hello',
      }).expect(201);
      await claim().expect(500);
      clock += 120_000;
      const { body } = await claim().expect(200);
      expect(body.run.privacy).toEqual({ private: true, first: true });
    }),
  );

  it(
    'stays private when a server stopped after marking the thread and before marking the run',
    scoped(async () => {
      usesOwnAccess.mockResolvedValue(false);
      const { runId } = await start('Ev1');
      await lanes().updateOne({ activeRunId: runId }, { $set: { private: { runId } } });
      clock += 120_000;
      const { body } = await claim().expect(200);
      expect(body.run.privacy).toEqual({ private: true, first: true });
    }),
  );
});

it(
  'keeps a message waiting for the one before it in the thread, whichever of them is private',
  scoped(async () => {
    for (const [index, first] of [true, false].entries()) {
      const place = `C${index}`;
      usesOwnAccess.mockResolvedValue(first);
      const running = await start(`Ev1-${place}`, { place });
      usesOwnAccess.mockResolvedValue(!first);
      await post('/runs', {
        eventId: `Ev2-${place}`,
        externalChannelId: place,
        externalThreadKey: `${place}:1`,
        externalMessageKey: `${place}:2`,
        actor: actor(),
        input: 'And then?',
      }).expect(201);
      await claim().expect(204);
      await answer(running);
      if (first) await post(`/${running.runId}/shown`, { fence: running, delivered: true });
      else await deliver(running);
      expect((await claim().expect(200)).body.run.runId).not.toBe(running.runId);
    }
  }),
);

it(
  'keeps a public run with a space of its thread, and its key, away from a server that knows none',
  scoped(async () => {
    const seen: Array<[boolean, string]> = [];
    for (const [index, needs] of ([false, 'thread'] as const).entries()) {
      usesOwnAccess.mockResolvedValue(needs);
      const { runId } = await start(`Ev${index}`, { place: `C${index}` });
      const run = (await stored(runId))!;
      expect(run.privacy).toEqual({ private: false });
      // Such a server looks for runs under the ID of their thread, and takes one kind of key.
      const found = await lanes().exists({ laneId: run.laneId });
      seen.push([found != null, channelKeyKind(run)]);
    }
    expect(seen).toEqual([
      [true, 'channel_run'],
      [false, 'channel_run_held'],
    ]);
  }),
);

it(
  'gives the gateway nothing of what a private run writes or does before its answer',
  scoped(async () => {
    advance.mockResolvedValue({
      snapshot: { status: 'running', text: '', elapsedMs: 1 },
      live: { text: 'Your calendar says' },
      tasks: [{ id: 'a', title: 'calendar', status: 'in_progress' }],
    });
    const views: Array<Record<string, unknown>> = [];
    for (const own of [true, false]) {
      usesOwnAccess.mockResolvedValue(own);
      const fence = await start(`Ev-${own}`, { place: own ? 'C1' : 'C2' });
      await execute(fence);
      views.push((await post(`/${fence.runId}/advance`, { fence }).expect(200)).body);
    }
    expect(views[0]).not.toHaveProperty('live');
    expect(views[0]).not.toHaveProperty('tasks');
    expect(views[1]).toMatchObject({ live: { text: 'Your calendar says' }, tasks: [{ id: 'a' }] });
  }),
);

it(
  'says how many messages wait in the thread while a private run asks for input',
  scoped(async () => {
    const fence = await start('Ev1');
    await execute(fence);
    const responseId = `answer-${fence.runId}`;
    const pendingAction = { actionId: 'a', kind: 'tool_approval', expiresAt: clock + 60_000 };
    advance.mockResolvedValue({
      snapshot: { responseId, status: 'requires_action', text: '', elapsedMs: 1, pendingAction },
    });
    const ask = async () => (await post(`/${fence.runId}/advance`, { fence }).expect(200)).body;
    expect(await ask()).toMatchObject({ state: 'requires_action', waiting: 0 });
    await post('/runs', {
      eventId: 'Ev2',
      externalChannelId: 'C1',
      externalThreadKey: 'C1:1',
      externalMessageKey: 'C1:Ev2',
      actor: actor(),
      input: 'Are you there?',
    }).expect(201);
    expect(await ask()).toMatchObject({ waiting: 1 });
  }),
);

/** The response as the gateway has it made: prepared by the server, then bound to the run. */
async function respond(fence: ChannelRunFence) {
  credential = 'sk-made-up';
  const responses = createBackgroundResponseService({
    storage: createResponseStorage(mongoose),
    getFileCipher: () => createPrivateTextCipher('ab'.repeat(32)),
    authorize: async () => true,
    resolveContinuation: async () => ({ conversationId: 'conversation', parentMessageId: 'root' }),
    enqueue: async () => {},
    observe: async () => null,
    recoverTerminal: async () => {
      throw new Error('The response has not ended');
    },
    cancel: async () => {},
  });
  const { body } = await post(`/${fence.runId}/prepare`, { fence }).expect(200);
  const run = (await stored(fence.runId))!;
  const created = await responses.create(
    createAgentRunEnvelope({
      protocol: 'responses',
      requestId: 'request',
      receivedAt: clock,
      principal: { id: run.principal.userId, tenantId },
      payload: { ...body.request, stream: false },
    }),
    body.requestKey,
  );
  if (!created.ok) throw new Error(created.code);
  const responseId = created.response.id;
  await post(`/${fence.runId}/bind`, { fence, responseId }).expect(200);
  await addAnswerMessage(run, responseId);
  return responseId;
}

describe('a private answer to a message with a file', () => {
  const file = { externalFileId: 'F1', filename: 'cat.png', mediaType: 'image/png', bytes: 3 };

  it(
    'is bound to its run, held for its person and posted once they press',
    scoped(async () => {
      await post('/runs', {
        eventId: 'Ev1',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1',
        externalMessageKey: 'C1:Ev1',
        actor: actor(),
        input: 'What is in this picture?',
        files: [{ ...file, downloadUrl: 'https://files.slack.com/files-pri/T1-F1/cat.png' }],
      }).expect(201);
      const fence = (await claim().expect(200)).body.fence as ChannelRunFence;
      await storage.recordInboundFile(
        tenantId,
        fence,
        { kind: 'ingested', file: { ...file, kind: 'image', fileId: 'file-1' } },
        clock,
      );

      await answer(fence, 'completed', [], [], respond);
      const { runId } = fence;
      await post(`/${runId}/delivery/begin`, { fence, operationId: 'part-1' }).expect(409);
      await post(`/${runId}/shown`, { fence, delivered: true }).expect(200);
      await press(runId).expect(202);
      expect((await deliver()).body).toMatchObject({ runId, state: 'delivered' });
    }),
  );
});

describe('Post here', () => {
  it(
    'posts once, for the person who saw the answer, and leaves the thread where it was',
    scoped(async () => {
      const runId = await show('Ev1');
      await press(runId, 'U2').expect(403, { error: 'channel_action_forbidden' });
      linked.delete('U1');
      await press(runId).expect(403, { error: 'channel_authority_changed' });
      linked.add('U1');
      const second = await show('Ev2');
      const thread = await lanes().findOne({ userId: 'user-U1' }).lean<{ private: object }>();

      const presses = await Promise.all([press(runId), press(runId)]);
      expect(presses.map(({ status }) => status)).toEqual([202, 202]);
      const { body } = await deliver();
      expect(body).toMatchObject({ runId, state: 'delivered' });
      await press(runId).expect(409, { error: 'run_already_posted' });
      expect(await lanes().findOne({ userId: 'user-U1' }).lean()).toMatchObject({
        private: { ...thread!.private, responseId: `answer-${second}` },
      });
    }),
  );

  it(
    'says that an answer could not be posted, or is not there any more',
    scoped(async () => {
      const runId = await show('Ev1');
      await press(runId).expect(202);
      await runs().updateOne({ runId }, { $set: { state: 'failed' } });
      expect((await press(runId).expect(409)).body).toEqual({ error: 'run_post_failed' });
      const failed = await start('Ev2');
      await answer(failed, 'failed');
      await post(`/${failed.runId}/shown`, { fence: failed, delivered: true }).expect(200);
      expect((await press(failed.runId).expect(409)).body).toEqual({ error: 'run_answer_gone' });
    }),
  );

  it(
    'tells the operator when Slack refused every private way, and ends the run',
    scoped(async () => {
      const fence = await start('Ev1');
      await answer(fence);
      const { body } = await post(`/${fence.runId}/shown`, { fence, delivered: false }).expect(200);
      expect(body).toMatchObject({ state: 'delivered', privacy: { undelivered: true } });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Slack took a private answer neither'),
        {
          channelId: 'channel',
          runId: fence.runId,
        },
      );
      // Also with a file that is gone: that does not matter for an answer nobody can post.
      missing.mockResolvedValue([{ operationId: 'file-1', text: 'report.csv' }]);
      await press(fence.runId).expect(409, { error: 'run_answer_gone' });
    }),
  );

  it(
    'names the files that are gone, and posts the answer without them once the person says so',
    scoped(async () => {
      const file: ChannelDeliveryPart = {
        operationId: 'file-1',
        kind: 'artifact',
        required: false,
        text: 'report.csv',
        artifactId: 'file:sha',
      };
      const fence = await start('Ev1');
      await answer(fence, 'completed', [file]);
      const { runId } = fence;
      await post(`/${runId}/shown`, { fence, delivered: true }).expect(200);
      missing.mockResolvedValue([file]);

      expect((await press(runId).expect(200)).body).toMatchObject({
        run: { runId, state: 'delivered' },
        missing: ['report.csv'],
      });
      expect((await stored(runId))?.privacy?.postedAt).toBeUndefined();

      await press(runId, 'U1', { withoutFiles: true }).expect(202);
      expect((await deliver()).body).toMatchObject({ runId, state: 'delivered' });
    }),
  );

  it(
    'says whose answer was not posted when they lose their access after the press',
    scoped(async () => {
      const runId = await show('Ev1');
      await press(runId).expect(202);
      linked.delete('U1');
      const { body } = await claim().expect(200);
      expect(body).toMatchObject({ unposted: { admission: { actor: { externalUserId: 'U1' } } } });
      await claim().expect(204);
      linked.add('U1');
      await press(runId).expect(409, { error: 'run_post_failed' });
    }),
  );
});

describe('a public run that turns out to use the access of its person', () => {
  /** Runs `work` the way a request with the key of the run does. */
  const underKey = async <T>(runId: string, work: () => Promise<T>) => {
    const apiKeyId = (await stored(runId))?.execution?.apiKeyId ?? 'a-key-of-no-run';
    return new Promise<T>((resolve, reject) => {
      const req = {
        apiKeyId,
        user: { id: 'user-U1', tenantId },
      } as unknown as KeyRunRequest;
      keyRunContext(req, { statusCode: 200 }, () =>
        createOwnAccessContext({ ...storage, findAccessibleResources: async () => [] })(
          req,
          {} as Response,
          () => work().then(resolve, reject),
        ),
      );
    });
  };

  it(
    'refuses the access, with run and thread private before the person can be told',
    scoped(async () => {
      usesOwnAccess.mockResolvedValue(false);
      const fence = await start('Ev1');
      const { runId } = fence;
      await execute(fence);
      let marks: unknown;
      await underKey(runId, async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        const refusal = await requireOwnAccess().catch((error) => error);
        expect(refusal).toBeInstanceOf(OwnAccessRefusedError);
        marks = [(await stored(runId))?.privacy, await lanes().findOne().lean()];
      });
      expect(marks).toMatchObject([
        { private: true, first: true, stopped: true },
        { private: { runId } },
      ]);
      expect((await stored(runId))?.cancellationRequested).toBe(true);
      await post(`/${runId}/preview/begin`, { fence }).expect(409, { error: 'private_run' });
      await post(`/${runId}/tell`, { fence }).expect(200, { told: false });
    }),
  );

  it(
    'takes nothing it writes afterwards for an answer, even when the refusal was swallowed',
    scoped(async () => {
      const seen = await show('Ev1');
      const lane = async () => (await lanes().findOne().lean<{ private: object }>())?.private;
      const before = await lane();
      const fence = await start('Ev2');
      const { runId } = fence;
      await execute(fence);
      await runs().updateOne({ runId }, { $set: { privacy: { private: false } } });
      await underKey(runId, async () => {
        await requireOwnAccess().catch(() => undefined);
        await expect(requireOwnAccess()).rejects.toBeInstanceOf(OwnAccessRefusedError);
      });
      await storage.saveSnapshot(
        tenantId,
        fence,
        {
          responseId: `answer-${runId}`,
          status: 'completed',
          text: 'written anyway',
          elapsedMs: 1,
        },
        clock,
      );
      expect((await stored(runId))?.snapshot).toMatchObject({ status: 'cancelled', text: '' });
      await post(`/${runId}/shown`, { fence, delivered: true }).expect(200);
      await press(runId).expect(409, { error: 'private_run' });
      expect(await lane()).toMatchObject({ ...before, responseId: `answer-${seen}` });
    }),
  );

  it(
    'gives one answer to all that is asked of it once it is stopped, and can be ended at once',
    scoped(async () => {
      usesOwnAccess.mockResolvedValue(false);
      const fence = await start('Ev1');
      const { runId } = fence;
      await execute(fence);
      const file = { artifactId: 'file:sha', filename: 'a.csv', mediaType: 'text/csv', bytes: 1 };
      await storage.saveSnapshot(
        tenantId,
        fence,
        {
          responseId: `answer-${runId}`,
          status: 'completed',
          text: 'the answer',
          elapsedMs: 1,
          artifacts: [{ ...file, sha256: 'sha' }],
        },
        clock,
      );
      await underKey(runId, () => requireOwnAccess().catch(() => undefined));
      const { artifactId } = file;
      const part = { operationId: 'file-1', kind: 'artifact', required: false, text: 'a.csv' };
      const withFile = { ...plan, parts: [...plan.parts, { ...part, artifactId }] };
      const steps: Array<[string, object]> = [
        ['plan', { plan }],
        ['plan', { plan: withFile }],
        ...publicSteps.filter(([step]) => !/settle|reconcile/.test(step)),
      ];
      for (const [step, body] of steps) {
        const answered = await post(`/${runId}/${step}`, { fence, ...body });
        expect([step, answered.status, answered.body]).toEqual([
          step,
          409,
          { error: 'private_run' },
        ]);
      }
      await press(runId).expect(409, { error: 'private_run' });
      expect((await stored(runId))?.plan).toBeUndefined();

      await post(`/${runId}/yield`, { fence }).expect(204);
      clock += 60_000;
      const { body } = await claim().expect(200);
      expect(body.run).toMatchObject({ runId, privacy: { stopped: true }, state: 'delivering' });
      await post(`/${runId}/shown`, { fence: body.fence, delivered: true }).expect(200);
      expect((await stored(runId))?.state).toBe('cancelled');
    }),
  );

  it(
    'lets a private run and a request of no channel use it',
    scoped(async () => {
      const fence = await start('Ev1');
      await execute(fence);
      await expect(underKey(fence.runId, requireOwnAccess)).resolves.toBeUndefined();
      await expect(underKey('elsewhere', requireOwnAccess)).resolves.toBeUndefined();
      await expect(requireOwnAccess()).resolves.toBeUndefined();
    }),
  );
});

it(
  'gives a gateway from before private answers no work, and says once what to update',
  scoped(async () => {
    await start('Ev1');
    clock += 120_000;
    const old = { owner: 'old-worker' };
    await post('/claim', old).expect(409, { error: 'gateway_outdated' });
    await post('/claim', old).expect(409, { error: 'gateway_outdated' });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('update the gateway'));
    await claim().expect(200);
  }),
);

it(
  'answers a message that waited too long with a plain reason instead of a late run',
  scoped(async () => {
    const fence = await start('Ev1');
    clock += 50_000;
    await post(`/${fence.runId}/prepare`, { fence }).expect(500);
    clock += 11_000;
    const { body } = await claim().expect(200);
    const settled = await post(`/${fence.runId}/prepare`, { fence: body.fence }).expect(200);
    expect(settled.body.settled).toMatchObject({
      state: 'delivering',
      snapshot: { status: 'failed', failureCode: 'waited_too_long' },
    });
  }),
);

it(
  'tells the person once that a private run works',
  scoped(async () => {
    const fence = await start('Ev1');
    const tell = async () => (await post(`/${fence.runId}/tell`, { fence }).expect(200)).body;
    expect(await tell()).toEqual({ told: true });
    expect(await tell()).toEqual({ told: false });
  }),
);

describe('what becomes of a run, call by call', () => {
  const owner = { userId: 'user-U1', tenantId };
  /** How a server from before this one stops a held run whose key it does not know: the same
   *  storage steps, without the mark this server leaves when a person loses a run. */
  async function olderCleanup(runId: string, finish = true) {
    const claimed = await storage.claimAuthorityLost(
      (await stored(runId))!,
      'older-cleanup',
      clock,
      1_000,
    );
    expect(claimed).not.toBeNull();
    await runs().updateOne({ runId }, { $unset: { revokedAt: 1 } });
    if (!finish) return;
    const fence = { runId, owner: 'older-cleanup', epoch: claimed!.leaseEpoch };
    await storage.finishAuthorityLost(tenantId, fence, clock);
  }
  /** This server's own cleanup, for a person who lost the run. */
  async function ownCleanup(runId: string) {
    const claimed = await storage.claimAuthorityLost(
      (await stored(runId))!,
      'cleanup',
      clock,
      1_000,
    );
    const fence = { runId, owner: 'cleanup', epoch: claimed!.leaseEpoch };
    await storage.finishAuthorityLost(tenantId, fence, clock);
  }
  async function running(person: ChannelRunAccess = false) {
    usesOwnAccess.mockResolvedValue(person);
    const fence = await start('Ev1');
    await execute(fence);
    return fence;
  }
  async function waiting(person: ChannelRunAccess = false) {
    const fence = await running(person);
    await storage.saveSnapshot(
      tenantId,
      fence,
      {
        responseId: `answer-${fence.runId}`,
        status: 'requires_action',
        text: '',
        elapsedMs: 1,
        pendingAction: { actionId: 'act-1', kind: 'tool_approval', expiresAt: clock + 600_000 },
      },
      clock,
    );
    return fence;
  }
  /** The run with its key and no response yet. */
  async function preparing(person: ChannelRunAccess = false) {
    usesOwnAccess.mockResolvedValue(person);
    const fence = await start('Ev1');
    await storage.prepareExecution(tenantId, fence, clock);
    await credentials.provision((await stored(fence.runId))!);
    return fence;
  }
  /** Slack confirmed the whole answer; only the commit is left. */
  async function posted(fence: ChannelRunFence) {
    await post(`/${fence.runId}/delivery/begin`, { fence, operationId: 'part-1' }).expect(200);
    await post(`/${fence.runId}/delivery/settle`, {
      fence,
      receipt: { ...part, outcome: 'confirmed', externalMessageKey: 'C1:posted' },
    }).expect(200);
  }
  const states: Record<string, () => Promise<ChannelRunFence>> = {
    'running, public': () => running(),
    'running, private': () => running(true),
    'turned private in the middle': async () => {
      const fence = await running();
      const { execution, principal } = (await stored(fence.runId))!;
      const key = { tenantId, userId: principal.userId, apiKeyId: execution!.apiKeyId! };
      await storage.allowOwnAccess(key, clock);
      expect((await stored(fence.runId))?.privacy).toMatchObject({ private: true, stopped: true });
      return fence;
    },
    'in flight at the update, private since': async () => {
      const fence = await running();
      const { runId } = fence;
      await runs().updateOne({ runId }, { $unset: { privacy: 1 } });
      await post(`/${runId}/yield`, { fence }).expect(204);
      usesOwnAccess.mockResolvedValue(true);
      clock += 61_000;
      return (await claim().expect(200)).body.fence;
    },
    'waiting for approval': () => waiting(),
    'stopped by the update': async () => {
      const fence = await waiting('thread');
      await olderCleanup(fence.runId);
      return fence;
    },
    'stopped by the update, not finished yet': async () => {
      const fence = await running('thread');
      await olderCleanup(fence.runId, false);
      return fence;
    },
    'stopped before its answer began, not finished': async () => {
      const fence = await preparing('thread');
      await olderCleanup(fence.runId, false);
      return fence;
    },
    'stopped by the update, its answer posted': async () => {
      usesOwnAccess.mockResolvedValue('thread');
      const fence = await start('Ev1');
      await answer(fence);
      await posted(fence);
      await olderCleanup(fence.runId);
      return fence;
    },
    'stopped by the update, only a link not posted': async () => {
      usesOwnAccess.mockResolvedValue('thread');
      const fence = await start('Ev1');
      const link = {
        operationId: 'trace',
        kind: 'message' as const,
        required: false,
        text: 'a link',
      };
      await answer(fence, 'completed', [], [link]);
      await posted(fence);
      await olderCleanup(fence.runId);
      return fence;
    },
    'stopped by the update, a file not posted': async () => {
      usesOwnAccess.mockResolvedValue('thread');
      const fence = await start('Ev1');
      const file = {
        operationId: 'file',
        kind: 'artifact' as const,
        required: false,
        artifactId: 'file-1',
        text: 'report.csv',
      };
      await answer(fence, 'completed', [file]);
      await posted(fence);
      await olderCleanup(fence.runId);
      return fence;
    },
    'lost: key withdrawn': async () => {
      const fence = await waiting('thread');
      keys.delete((await stored(fence.runId))!.execution!.apiKeyId!);
      await olderCleanup(fence.runId);
      return fence;
    },
    'lost: key expired': async () => {
      const fence = await waiting('thread');
      const { apiKeyId } = (await stored(fence.runId))!.execution!;
      keys.get(apiKeyId!)!.expiresAt = new Date(clock - 1);
      await olderCleanup(fence.runId);
      return fence;
    },
    'lost: unlinked': async () => {
      const fence = await waiting('thread');
      await olderCleanup(fence.runId);
      linked.delete('U1');
      return fence;
    },
    'lost, rights given back since': async () => {
      const fence = await waiting('thread');
      linked.delete('U1');
      await ownCleanup(fence.runId);
      linked.add('U1');
      return fence;
    },
    finished: async () => {
      usesOwnAccess.mockResolvedValue(false);
      const fence = await start('Ev1');
      await answer(fence);
      await deliver(fence);
      return fence;
    },
  };

  const mayAct = async (runId: string) => {
    const keyId = (await stored(runId))?.execution?.apiKeyId ?? '';
    const binding = keys.get(keyId)?.binding;
    return binding ? credentials.authorizeSource(binding, keyId, owner, 'agent') : false;
  };
  const answered = ({ status, body }: { status: number; body: { error?: string } }) =>
    status < 300 ? status : `${status} ${body.error}`;
  const calls = {
    key: (fence: ChannelRunFence) => mayAct(fence.runId),
    renew: async (fence: ChannelRunFence) =>
      answered(await post(`/${fence.runId}/renew`, { fence })),
    advance: async (fence: ChannelRunFence) =>
      answered(await post(`/${fence.runId}/advance`, { fence })),
    press: async (fence: ChannelRunFence) =>
      answered(
        await post(`/${fence.runId}/review`, {
          actor: actor(),
          revision: 'v1',
          externalChannelId: 'C1',
        }),
      ),
    /** What claims hand out once every lease has run out. */
    claim: async () => {
      const got: string[] = [];
      for (let round = 0; round < 3; round++) {
        clock += 61_000;
        const { status, body } = await claim();
        if (status === 204) continue;
        const { told, unsent } = body.interrupted ?? {};
        if (unsent) got.push(`name ${unsent}`);
        else if (body.interrupted) got.push(told ? 'take back' : 'notice');
        else got.push('run');
        if (body.interrupted) {
          await post(`/${body.interrupted.run.runId}/noticed`, { told: true, cleared: true });
          continue;
        }
        await post(`/${body.fence.runId}/yield`, { fence: body.fence });
      }
      return [...new Set(got)].join();
    },
  };

  const over = '409 channel_run_interrupted';
  const none = '409 run_action_unavailable';
  const stale = '409 stale_fence';
  it.each`
    state                                              | key      | renew    | advance  | press                              | claim
    ${'running, public'}                               | ${true}  | ${200}   | ${200}   | ${none}                            | ${'run'}
    ${'running, private'}                              | ${true}  | ${200}   | ${200}   | ${none}                            | ${'run'}
    ${'turned private in the middle'}                  | ${true}  | ${200}   | ${200}   | ${none}                            | ${'run'}
    ${'in flight at the update, private since'}        | ${true}  | ${200}   | ${200}   | ${none}                            | ${'run'}
    ${'waiting for approval'}                          | ${true}  | ${200}   | ${200}   | ${200}                             | ${'run'}
    ${'stopped by the update'}                         | ${false} | ${over}  | ${over}  | ${over}                            | ${'notice'}
    ${'stopped by the update, not finished yet'}       | ${false} | ${over}  | ${over}  | ${over}                            | ${'notice'}
    ${'stopped before its answer began, not finished'} | ${false} | ${over}  | ${over}  | ${over}                            | ${'notice'}
    ${'stopped by the update, its answer posted'}      | ${false} | ${over}  | ${over}  | ${over}                            | ${'take back'}
    ${'stopped by the update, only a link not posted'} | ${false} | ${over}  | ${over}  | ${over}                            | ${'take back'}
    ${'stopped by the update, a file not posted'}      | ${false} | ${over}  | ${over}  | ${over}                            | ${'name report.csv'}
    ${'lost: key withdrawn'}                           | ${false} | ${stale} | ${stale} | ${none}                            | ${''}
    ${'lost: key expired'}                             | ${false} | ${stale} | ${stale} | ${none}                            | ${''}
    ${'lost: unlinked'}                                | ${false} | ${stale} | ${stale} | ${'403 channel_authority_changed'} | ${''}
    ${'lost, rights given back since'}                 | ${false} | ${stale} | ${stale} | ${none}                            | ${''}
    ${'finished'}                                      | ${false} | ${stale} | ${200}   | ${none}                            | ${''}
  `('$state', ({ state, ...expected }) =>
    tenantStorage.run({ tenantId }, async () => {
      const got: Record<string, unknown> = {};
      for (const [name, call] of Object.entries(calls)) {
        await Promise.all([runs().deleteMany({}), lanes().deleteMany({})]);
        await mongoose.models.StoredResponse.deleteMany({});
        await mongoose.models.Message.deleteMany({});
        linked = new Set(['U1', 'U2']);
        keys.clear();
        got[name] = await call(await states[state]());
      }
      expect(got).toEqual(expected);
    }),
  );

  type Heard = (fence: ChannelRunFence) => Promise<unknown>;
  const first: Array<[string, Heard]> = [
    ['nothing but a claim', async () => undefined],
    ['renew', calls.renew],
    ['advance', calls.advance],
    ['yield', (fence) => post(`/${fence.runId}/yield`, { fence })],
    ['a progress write', (fence) => post(`/${fence.runId}/preview/begin`, { fence })],
  ];
  it.each(first)('tells the person once when %s heard of the stop first', (_name, hear) =>
    tenantStorage.run({ tenantId }, async () => {
      const fence = await waiting('thread');
      const { runId } = fence;
      await olderCleanup(runId);
      await hear(fence);
      const given = async () => (await claim()).body?.interrupted;

      const notice = await given();
      expect(notice).toMatchObject({ run: { runId, admission: { eventId: 'Ev1' } } });
      expect(notice).not.toHaveProperty('told');
      expect(notice.run).not.toHaveProperty('snapshot');
      // Another gateway gets nothing while the first has it.
      expect(await given()).toBeUndefined();
      // Its answer was lost, or it died: handed out again, never dropped.
      clock += 61_000;
      expect(await given()).toMatchObject({ run: { runId } });
      // Told, but a message could not be taken back: again, without the sentence.
      await post(`/${runId}/noticed`, { told: true, release: true }).expect(204);
      expect(await given()).toMatchObject({ told: true });
      await post(`/${runId}/noticed`, { told: true, cleared: true }).expect(204);
      clock += 61_000;
      expect(await given()).toBeUndefined();
    }),
  );

  it(
    'takes a button press for the sentence, and leaves the taking back to a claim',
    scoped(async () => {
      const fence = await waiting('thread');
      const { runId } = fence;
      await olderCleanup(runId);
      const pressed = { actor: actor(), revision: 'v1', externalChannelId: 'C1' };
      const decision = { actionId: 'act-1', answer: 'yes' };
      await post(`/${runId}/review/decision`, { ...pressed, decision }).expect(409, {
        error: 'channel_run_interrupted',
      });
      expect((await claim()).body?.interrupted).toBeUndefined();
      await post(`/${runId}/noticed`, { told: true, release: true }).expect(204);
      expect((await claim().expect(200)).body.interrupted).toMatchObject({ told: true });
    }),
  );

  it(
    'tells a busy channel first and goes on with its work',
    scoped(async () => {
      const fence = await waiting('thread');
      await storage.yieldLease(tenantId, channel.channelId, fence, clock);
      await olderCleanup(fence.runId);
      await post('/runs', {
        eventId: 'Ev-busy',
        externalChannelId: 'C2',
        externalThreadKey: 'C2:1',
        externalMessageKey: 'C2:Ev-busy',
        actor: actor('U2'),
        input: 'Busy channel work',
      }).expect(201);
      const told = await claim().expect(200);
      expect(told.body.interrupted.run.runId).toBe(fence.runId);
      const work = await claim().expect(200);
      expect(work.body.run.admission.eventId).toBe('Ev-busy');
    }),
  );

  it(
    'looks on every claim for an hour, then once a minute, and for a day',
    scoped(async () => {
      const fence = await waiting('thread');
      const given = async () => (await claim()).body?.interrupted;
      clock += 3_600_001;
      expect(await given()).toBeUndefined();
      await olderCleanup(fence.runId);
      expect(await given()).toBeUndefined();
      clock += 60_000;
      expect(await given()).toBeDefined();
      clock += 86_400_000;
      expect(await given()).toBeUndefined();
    }),
  );

  it(
    'finishes a stop that another server left only once its lease is out, and frees the thread',
    scoped(async () => {
      const fence = await preparing('thread');
      const { runId } = fence;
      await olderCleanup(runId, false);
      await post('/runs', {
        eventId: 'Ev2',
        externalChannelId: 'C1',
        externalThreadKey: 'C1:1',
        externalMessageKey: 'C1:Ev2',
        actor: actor(),
        input: 'Are you there?',
      }).expect(201);
      await claim().expect(204);
      expect(await stored(runId)).toMatchObject({
        state: 'executing',
        leaseOwner: 'older-cleanup',
      });
      clock += 1_001;
      await claim().expect(204);
      expect((await stored(runId))?.state).toBe('cancelled');
      const told = await claim().expect(200);
      expect(told.body.interrupted).toEqual({ run: expect.objectContaining({ runId }) });
      await post(`/${runId}/noticed`, { told: true, cleared: true }).expect(204);
      expect((await claim().expect(200)).body.run.admission.eventId).toBe('Ev2');
    }),
  );

  it(
    'answers Post here as the notice does when the answer was shown as the update stopped it',
    scoped(async () => {
      const fence = await start('Ev1');
      await answer(fence);
      await olderCleanup(fence.runId);
      await press(fence.runId).expect(409, { error: 'channel_run_interrupted' });
      // The press was answered with the sentence, so the claim after it only takes back.
      await post(`/${fence.runId}/noticed`, { told: true, release: true }).expect(204);
      expect((await claim().expect(200)).body.interrupted).toMatchObject({ told: true });
    }),
  );

  it(
    'reads no run of the channel that is too old to be told of',
    scoped(async () => {
      const long = clock - 30 * 86_400_000;
      await runs().collection.insertMany(
        Array.from({ length: 200 }, (_, index) => ({
          tenantId,
          channelId: channel.channelId,
          runId: `old-${index}`,
          laneId: `held:old-${index}`,
          sequence: 1,
          admission: { actor: actor(), eventId: `Old-${index}` },
          state: 'cancelled',
          errorCode: 'channel_authority_changed',
          execution: { apiKeyId: 'gone' },
          leaseExpiresAt: 0,
          receivedAt: long,
          updatedAt: new Date(long),
        })),
      );
      const { db } = mongoose.connection;
      await db!.command({ profile: 2 });
      await claim().expect(204);
      await db!.command({ profile: 0 });
      const looks = await db!
        .collection('system.profile')
        .find({ 'command.filter.state': 'cancelled' })
        .toArray();
      expect(looks.map(({ docsExamined }) => docsExamined)).toEqual([0]);
    }),
  );

  it(
    'says nothing of a run whose key is gone by the time of the claim',
    scoped(async () => {
      const fence = await waiting('thread');
      await olderCleanup(fence.runId);
      keys.clear();
      await claim().expect(204);
      expect((await stored(fence.runId))?.notice?.doneAt).toEqual(expect.any(Number));
    }),
  );
});
