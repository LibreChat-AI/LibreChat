import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { createServer } from 'node:http';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  Constants,
  SUBSCRIBE,
  Permissions,
  PermissionBits,
  CREATE_SCHEDULE,
  PermissionTypes,
} from 'librechat-data-provider';
import {
  runAsSystem,
  createModels,
  createMethods,
  tenantStorage,
  createResponseStorage,
  createChannelRunStorage,
  buildChannelResponseInput,
  createChannelIdentityStorage,
} from '@librechat/data-schemas';
import type { ChannelRunRecord, IUser, StoredResponseRecord } from '@librechat/data-schemas';
import type { ChannelIdentityResult } from 'librechat-data-provider';
import type { LCToolRegistry } from '@librechat/agents';
import type { RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { ScheduleWriteDeps } from '~/schedules/write';
import type { ScheduleToolDeps } from '~/schedules/tools';
import type { RunHostTarget } from '~/agents/host/client';
import type { ServerRequest } from '~/types';
import {
  mintResponseResumeWorkerToken,
  createBackgroundResponseWorkerAuth,
  mintBackgroundResponseWorkerToken,
  createBackgroundResponseWorkerAdmission,
} from '~/agents/responses/worker';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { createScheduleToolResolver, registerScheduleTools } from '~/schedules/tools';
import { createBackgroundResponseService } from '~/agents/responses/background';
import { DISCORD_ASK_EVENT, DISCORD_EVENT_SOURCE } from '~/agents/chat/origin';
import { buildToolApprovalPayload } from '~/agents/hitl/__fixtures__/approval';
import { createBackgroundResponseHttpHandlers } from '~/agents/responses/http';
import { createChannelAuthority, channelExternalIdentity } from './authority';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createRunIntake, requireServiceToken } from '~/agents/host/intake';
import { createResponseResumeAdmission } from '~/agents/responses/resume';
import { registerSubscribeTools } from '~/agents/events/subscribe';
import { enrollAgentExecution } from '~/agents/remote/lifecycle';
import { createChannelResponseCredentials } from './credentials';
import { createRequireApiKeyAuth } from '~/apiKeys/middleware';
import { DEFAULT_SCHEDULE_LIMITS } from '~/schedules/types';
import { buildPendingAction } from '~/agents/hitl/policy';
import { createRunIngress } from '~/agents/host/ingress';
import { createScheduleWriter } from '~/schedules/write';
import { GenerationJobManagerClass } from '~/stream';
import { asTurn } from '~/agents/chat/turn.helper';
import { startKeyRun } from '~/apiKeys/run.helper';
import { deriveRunKeys } from '~/agents/host/keys';
import { channelMemory } from './runs';

/**
 * What the run of a channel message may do with schedules: a real link, message and key, through
 * the sign-in, queue and worker routes such a run takes. Only the model is missing: the last route
 * offers and calls the tools as a run does.
 */
const tenantId = 'channel-schedules';
const secret = 'worker-secret';
const serviceToken = 'service-token-'.repeat(4);
const path = '/api/agents/v1/responses';
const AGENT = 'agent';
const plain = async (text: string) => text;
const scope = <T>(work: () => Promise<T>) => tenantStorage.run({ tenantId }, work);
const value = <T>(result: ChannelIdentityResult<T>): T => {
  if (!result.ok) throw new Error(result.error.code);
  return result.value;
};

type Mode = 'owner' | 'delegated';
/** What the tools of a run were, and what came of asking for a schedule. */
interface Seen {
  tools: string[];
  created: boolean;
}

let mongo: MongoMemoryReplSet;
let db: ReturnType<typeof createMethods>;
let runs: ReturnType<typeof createChannelRunStorage>;
let responses: ReturnType<typeof createResponseStorage>;
let authority: ReturnType<typeof createChannelAuthority>;
let credentials: ReturnType<typeof createChannelResponseCredentials>;
let jobs: GenerationJobManagerClass;
let owner: IUser;
let mode: Mode;
const servers: Server[] = [];

beforeAll(async () => {
  mongo = await MongoMemoryReplSet.create({
    replSet: { count: 1 },
    instanceOpts: [{ args: ['--nounixsocket'] }],
  });
  await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  runs = createChannelRunStorage(mongoose);
  responses = createResponseStorage(mongoose);
}, 60_000);
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await runAsSystem(() =>
    Promise.all(
      [
        'User',
        'Schedule',
        'AgentApiKey',
        'AgentChannel',
        'ChannelIdentity',
        'ChannelRun',
        'ChannelLane',
        'StoredResponse',
        'ResponseScope',
      ].map((name) => mongoose.models[name]?.deleteMany({})),
    ),
  );
  jobs = new GenerationJobManagerClass();
  jobs.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
    eventTransport: new InMemoryEventTransport(),
    cleanupOnComplete: false,
  });
  jobs.initialize();
  await scope(async () => {
    [owner] = await mongoose.models.User.create([
      { tenantId, role: 'USER', name: 'Owner', provider: 'local', email: 'owner@example.test' },
    ]);
    await db.createAgentChannel({
      tenantId,
      channelId: 'channel',
      agentId: AGENT,
      createdBy: String(owner._id),
      type: 'slack',
      status: 'active',
      credentialMode: 'per_user',
      revision: 'channel-revision',
      encryptedBotToken: 'xoxb-test',
      slack: { teamId: 'T1', appId: 'A1', botUserId: 'UBOT', appIdVerified: true },
    });
  });
  authority = createChannelAuthority({
    channels: db,
    identityStorage: createChannelIdentityStorage(mongoose),
    findUser: (id) => db.findUser({ _id: id }),
    getRole: async () => roleOf(),
    getConfig: async () => ({ enabled: true }),
    isPrincipalActive: db.isAgentTriggerPrincipalActive,
    enrollmentRequired: () => false,
    getAgentPermissions: async () => PermissionBits.VIEW,
    publicBaseUrl: 'https://chat.example.test',
    runStorage: runs,
    requireSignIn: async () => undefined,
  });
  credentials = createChannelResponseCredentials({
    responses,
    storage: runs,
    encrypt: plain,
    decrypt: plain,
    createKey: db.createAgentApiKey,
    getKey: db.getAgentApiKeyById,
    deleteKey: db.deleteAgentApiKey,
    getChannel: db.getAgentChannelMetadata,
    resolvePrincipal: authority.resolvePrincipal,
    lifetimeMs: async () => 60_000,
  });
});
afterEach(async () => {
  await jobs.destroy();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    }),
  );
});

const roleOf = () =>
  ({
    permissions: {
      [PermissionTypes.AGENTS]: { [Permissions.USE]: true },
      [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
      [PermissionTypes.SCHEDULES]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
      [PermissionTypes.AGENT_EVENTS]: { [Permissions.USE]: true, [Permissions.CREATE]: true },
    },
  }) as never;

/** All an operator can allow, so that only the kind of run decides. */
const configOf = () =>
  ({
    interfaceConfig: { schedules: true },
    endpoints: {
      agents: {
        schedule: { unattended: true },
        subscribe: { unattended: true },
        toolApproval: { allow: [CREATE_SCHEDULE, SUBSCRIBE] },
        remoteApi: { integrations: { mode } },
      },
    },
  }) as unknown as ServerRequest['config'];

/** Offers a run its tools, once it stands under its key, and asks for a schedule. */
async function askForSchedule(req: ServerRequest): Promise<Seen> {
  req.config = configOf();
  Object.assign(req, { app: { locals: { scheduleEngineState: 'armed' } } });
  await startKeyRun(req, AGENT, db.getAgentApiKeyById);
  const toolRegistry: LCToolRegistry = new Map();
  const access = { req, toolRegistry, config: req.config, user: req.user };
  const getRoleByName = async () => roleOf();
  const { toolNames } = await registerScheduleTools({ ...access, getRoleByName });
  const events = await registerSubscribeTools({ ...access, getRoleByName });
  const tool = await createScheduleToolResolver({
    getRoleByName,
    checkCapability: async () => true,
    getDeps: () =>
      ({
        methods: db,
        clientUrl: 'https://chat.example.test/',
        writer: createScheduleWriter({
          methods: db,
          getLimits: async () => ({ ...DEFAULT_SCHEDULE_LIMITS }),
          canViewAgent: async () => true,
          canUseProject: async () => true,
          filterOwnedFileIds: async (ids: string[]) => ids,
          markFilesUsed: async () => undefined,
          isUserDeleting: async () => false,
          preflightMCP: async () => [],
        } as unknown as ScheduleWriteDeps),
      }) as unknown as ScheduleToolDeps,
  })({ tool: CREATE_SCHEDULE, req, agent: { id: AGENT }, toolRegistry })?.();
  const result = await tool?.invoke(
    {
      id: 'call-1',
      type: 'tool_call',
      name: CREATE_SCHEDULE,
      args: { name: 'Check', prompt: 'Check again', in_minutes: 5 },
    },
    { configurable: { requestBody: { messageId: 'message-1', conversationId: 'chat-1' } } },
  );
  const created = result != null && JSON.parse(String(result.content ?? result)).created != null;
  return { tools: [...toolNames, ...events.toolNames], created };
}

const run: RequestHandler = (req, res, next) => {
  askForSchedule(req as ServerRequest).then((seen) => res.json(seen), next);
};

/** Somebody linked to the owner's account writes to the bot. */
async function message(): Promise<ChannelRunRecord> {
  const channel = (await db.getAgentChannelMetadata('channel'))!;
  const identity = channelExternalIdentity(channel, 'U1');
  const actor = { teamId: 'T1', appId: 'A1', externalUserId: 'U1' };
  const principal = { userId: String(owner._id), tenantId, accountLabel: 'Owner' };
  const link = new URL(value(await authority.identity.issue(identity)).url).hash.slice(1);
  const preview = value(await authority.identity.preview(principal, link));
  const accepted = value(await authority.identity.accept(principal, link, preview.revision));
  value(await authority.identity.confirm(identity, accepted.linkId, accepted.revision));
  const linked = await authority.resolvePrincipal(channel, actor);
  if (!linked) throw new Error('The link does not work');
  const admission = {
    actor,
    eventId: 'Ev1',
    input: 'Check this again later',
    externalChannelId: 'C1',
    externalThreadKey: 'C1:1.1',
    externalMessageKey: 'C1:1.1',
  };
  const { run } = await runs.admit(
    { tenantId, channelId: 'channel', agentId: AGENT, principal: linked, admission },
    Date.now(),
  );
  const claimed = (await runs.claim(tenantId, 'channel', 'worker', Date.now(), 60_000))!;
  const fence = { runId: run.runId, owner: 'worker', epoch: claimed.leaseEpoch };
  return runs.prepareExecution(tenantId, fence, Date.now());
}

const personalKey = async () =>
  (await db.createAgentApiKey({ userId: String(owner._id), name: 'Mine' })).key;

/** Sends a request to the public route and hands back what was queued. */
async function queue(key: string, requestKey: string, body: object): Promise<StoredResponseRecord> {
  const queued: StoredResponseRecord[] = [];
  const service = createBackgroundResponseService({
    storage: responses,
    authorize: async () => true,
    resolveContinuation: async () => ({
      conversationId: '1cb257b0-56a6-40a6-b096-cd6e05f26963',
      parentMessageId: String(Constants.NO_PARENT),
    }),
    enqueue: async (record) => void queued.push(record),
    observe: async () => null,
    recoverTerminal: async () => {
      throw new Error('Nothing ends here');
    },
    cancel: async () => undefined,
  });
  const unused: RequestHandler = (_req, res) => void res.sendStatus(500);
  const { create } = createBackgroundResponseHttpHandlers({
    service: () => service,
    ordinary: { create: unused, retrieve: unused },
    onError: (error) => {
      throw error;
    },
  });
  const signIn = createRequireApiKeyAuth({
    findUser: db.findUser,
    validateAgentApiKey: db.validateAgentApiKey,
    validateBoundAgentApiKey: db.validateBoundAgentApiKey,
    isPrincipalActive: async () => true,
    enrollmentRequired: () => false,
    authorizeBinding: credentials.authorizeRequest,
  });
  const app = express();
  app.use(express.json(), (_req, _res, next) => tenantStorage.run({ tenantId }, next));
  app.post(path, signIn as RequestHandler, create);
  await request(app)
    .post(path)
    .auth(key, { type: 'bearer' })
    .set('Idempotency-Key', requestKey)
    .send(body)
    .expect(202);
  return queued[0];
}

/** A channel message, queued with the key the server makes for it. */
async function channelRun(): Promise<StoredResponseRecord> {
  const asked = await message();
  const key = await credentials.provision(asked);
  const memory = channelMemory(asked);
  const { timezone } = asked.execution!;
  return queue(key, `channel:${asked.runId}`, {
    model: AGENT,
    input: buildChannelResponseInput(asked),
    background: true,
    store: true,
    ...(timezone && { timezone }),
    ...(memory && { memory }),
  });
}

/** What the workers of both servers admit a queued run with. */
const workerDeps = () => ({
  storage: responses,
  findUser: (id: string) => db.findUser({ _id: id }),
  authorize: async () => true,
  admitResume: (record: StoredResponseRecord, _user: IUser, intentId: string) =>
    createResponseResumeAdmission({
      jobs,
      storage: responses,
      authorize: async () => true,
      validate: async () => ({ ok: true, provenance: {} }),
    })(record, record.responseId, intentId),
  onError: (error: unknown) => {
    throw error;
  },
});

/** Another server, which runs what the first one hands it. */
async function otherServer(): Promise<RunHostTarget> {
  const intake = createRunIntake({
    findUser: (id) => db.findUser({ _id: id }),
    admitWorker: createBackgroundResponseWorkerAdmission(workerDeps()),
    turns: { signIn: () => undefined } as unknown as Parameters<typeof createRunIntake>[0]['turns'],
  });
  const app = express();
  app.use(requireServiceToken([serviceToken]), express.json());
  app.post(path, intake('responses'), run);
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    token: serviceToken,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
}

/** The queue delivers a run to its worker, on this server or handed to `target`. */
async function deliver(token: string, target?: RunHostTarget): Promise<Seen> {
  const ingress = createRunIngress({
    signingSecret: () => secret,
    readTurnSignIn: async () => undefined,
    readGrant: async () => ({
      keys: deriveRunKeys('ab'.repeat(32), tenantId),
      settings: new Map(),
    }),
    tickets: { end: async () => {}, follow: async () => {} },
  });
  ingress.configure(target);
  const refused: RequestHandler = (_req, res) => void res.sendStatus(401);
  const app = express();
  app.use(express.json());
  app.use(
    path,
    createBackgroundResponseWorkerAuth(
      { ...workerDeps(), signingSecret: () => secret, handOver: ingress.handOverWorker },
      refused,
    ),
    run,
  );
  const { body } = await request(app)
    .post(path)
    .set('x-lc-response-worker', '1')
    .auth(token, { type: 'bearer' })
    .send({})
    .expect(200);
  return body;
}

/** Pauses a run for an approval and answers it, which queues the run again. */
async function approve(record: StoredResponseRecord): Promise<StoredResponseRecord> {
  const { responseId, conversationId } = record;
  const execution = await enrollAgentExecution(
    {
      runId: responseId,
      userId: record.userId,
      conversationId,
      agentId: AGENT,
      protocol: 'responses',
      isPrincipalActive: async () => true,
    },
    { manager: jobs },
  );
  await responses.publish(record, responseId, record.revision, {
    status: 'in_progress',
    generationCreatedAt: execution.createdAt,
    responseJSON: '{}',
  });
  await execution.beginProviderExecution();
  const action = buildPendingAction(
    buildToolApprovalPayload([{ name: 'search', arguments: {}, tool_call_id: 'call-0' }]),
    {
      streamId: responseId,
      responseMessageId: responseId,
      conversationId,
      runId: responseId,
      ttlMs: 60_000,
    },
  );
  const { providerExecutionId } = (await jobs.getJob(responseId))!.metadata;
  const paused = await execution.pauseForReview(action, async () => {
    const current = (await responses.read(record, responseId))!;
    const published = await responses.publishReview(
      record,
      responseId,
      { execution: current },
      execution.createdAt,
      {
        actionId: action.actionId,
        providerExecutionId: providerExecutionId!,
        expiresAt: action.expiresAt!,
        partialResponseJSON: '{"output":[]}',
        pendingActionJSON: JSON.stringify(action),
      },
      '{"status":"requires_action"}',
    );
    if (!published.ok) throw new Error('The pause was not stored');
  });
  expect(paused).toBe(true);
  await execution.settle();
  const resumed = await responses.reserveResume(
    record,
    responseId,
    {
      generationCreatedAt: execution.createdAt,
      intentId: 'intent',
      actionId: action.actionId,
      previousProviderExecutionId: providerExecutionId!,
      providerExecutionId: 'next-provider',
      fingerprint: 'approved',
      resolutionJSON: '[{"type":"approve"}]',
    },
    Date.now(),
  );
  if (!resumed.ok) throw new Error('The answer was not stored');
  return resumed.record;
}

const scheduled = () => db.getSchedulesByUser(String(owner._id));

describe.each<Mode>(['owner', 'delegated'])('a channel message where keys act as %s', (keys) => {
  beforeEach(() => {
    mode = keys;
  });

  it.each<[string, (record: StoredResponseRecord) => Promise<Seen>]>([
    ['on its first run', (record) => deliver(mintBackgroundResponseWorkerToken(record, secret))],
    [
      'once an approval lets it go on',
      async (record) => deliver(mintResponseResumeWorkerToken(await approve(record), secret)),
    ],
    [
      'on another server',
      async (record) =>
        deliver(mintBackgroundResponseWorkerToken(record, secret), await otherServer()),
    ],
    [
      'on another server once an approval lets it go on',
      async (record) =>
        deliver(mintResponseResumeWorkerToken(await approve(record), secret), await otherServer()),
    ],
  ])('may create a schedule %s, and still not subscribe', (_when, start) =>
    scope(async () => {
      const { tools, created } = await start(await channelRun());
      expect(tools).toContain(CREATE_SCHEDULE);
      expect(tools).not.toContain(SUBSCRIBE);
      expect(created).toBe(true);
      expect(await scheduled()).toHaveLength(1);
    }),
  );

  it('may in Discord, where a message comes with no key', () =>
    scope(async () => {
      const source = { type: DISCORD_EVENT_SOURCE, id: 'app-1' };
      const event = { id: 'ask-1', type: DISCORD_ASK_EVENT, occurredAt: 1, source };
      const body = { agent_id: AGENT, agentTrigger: { version: 1, deliveryId: 'd-1', event } };
      const user = { id: String(owner._id), role: 'USER', tenantId };
      const turn = { ...asTurn({ triggered: true, body }), body, user };
      const { tools, created } = await askForSchedule(turn as unknown as ServerRequest);
      expect(tools).toContain(CREATE_SCHEDULE);
      expect(tools).not.toContain(SUBSCRIBE);
      expect(created).toBe(true);
    }));
});

describe('a run that is not known to answer a channel message', () => {
  const mine = { model: AGENT, input: 'Hello', background: true, store: true };
  beforeEach(() => {
    mode = 'delegated';
  });

  /** Nothing is offered but looking and stopping, and nothing is stored. */
  const limited = { create: false, subscribe: false, created: false, stored: 0 };
  const outcome = async (start: Promise<Seen>) => {
    const { tools, created } = await start;
    return {
      create: tools.includes(CREATE_SCHEDULE),
      subscribe: tools.includes(SUBSCRIBE),
      created,
      stored: (await scheduled()).length,
    };
  };
  const first = (record: StoredResponseRecord) =>
    deliver(mintBackgroundResponseWorkerToken(record, secret));

  it('is limited when a personal key started it, whatever the request says', () =>
    scope(async () => {
      const body = { ...mine, sourceKeyBound: true, apiKeyBound: true };
      const record = await queue(await personalKey(), 'channel:run-1', body);
      expect(record.sourceKeyBound).toBeUndefined();
      expect(await outcome(first(record))).toEqual(limited);
    }));

  it('is limited when its record was stored without the mark', () =>
    scope(async () => {
      const { responseId } = await channelRun();
      await mongoose.models.StoredResponse.updateOne(
        { responseId },
        { $unset: { sourceKeyBound: 1 } },
      );
      const record = (await responses.read({ userId: String(owner._id), tenantId }, responseId))!;
      expect(await outcome(first(record))).toEqual(limited);
    }));

  it('is limited when the mark is in its record or its token alone', () =>
    scope(async () => {
      const record = await channelRun();
      const unmarked = { ...record, sourceKeyBound: undefined };
      expect(await outcome(first(unmarked))).toEqual(limited);
      const personal = await queue(await personalKey(), 'mine', mine);
      expect(await outcome(first({ ...personal, sourceKeyBound: true }))).toEqual(limited);
    }));
});
