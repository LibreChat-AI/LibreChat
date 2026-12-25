import express from 'express';
import mongoose from 'mongoose';
import request from 'supertest';
import { EventEmitter } from 'node:events';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import type { AgentTriggerRunState, AppConfig } from '@librechat/data-schemas';
import type { GenerationJob } from '~/types/stream';
import type { DeliveryRuns } from './outcome';
import {
  endMCPLoad,
  keepMCPLoad,
  PreflightError,
  noteMCPLoadFailure,
} from '~/agents/authority/readiness';
import { createRunSettler, createResumeMarker, createResumeSettler } from '~/agents/authority';
import { createAgentTriggerIngressHandlers } from '~/agents/triggers/ingress';
import { APPROVAL_EXPIRED_ERROR } from '~/stream/interfaces/IJobStore';
import { createKeyRunRecorder } from '~/agents/keyRuns';
import { getMCPRequestContext } from '~/mcp/request';
import { checkMCPLoad } from '~/agents/remote/mcp';
import { asTurn } from '~/agents/chat/turn.helper';
import { createDeliveryRuns } from './outcome';

jest.mock('~/stream', () => ({ GenerationJobManager: {} }));

const KEY_ID = 'key-evt';
const TENANT = 'tenant-1';
const STARTED = new Date('2026-08-17T12:00:00.000Z');
const GENERATION = STARTED.getTime();

let mongo: MongoMemoryServer;
let models: ReturnType<typeof createModels>;
let methods: ReturnType<typeof createMethods>;
let counter = 0;

const owner = new mongoose.Types.ObjectId().toString();

/** Where each conversation's generation stands, as the shared job store would hold it. */
const jobs = new Map<string, { status: string; createdAt: number; error?: string }>();
const source = { getJobStore: () => ({ getJob: async (id: string) => jobs.get(id) ?? null }) };

/** One replica's view: its own run recorder and key-run subject, over the shared store. */
function replica(config?: Pick<AppConfig, 'endpoints'>): {
  runs: DeliveryRuns;
  subject: ReturnType<typeof createKeyRunRecorder>['subject'];
} {
  const runs = createDeliveryRuns({
    record: methods.recordAgentTriggerRun,
    resume: methods.resumeAgentTriggerRun,
    listOpen: methods.listOpenAgentTriggerRuns,
    touch: methods.touchAgentTriggerRun,
    jobs: source,
    getAppConfig: async () => config,
  });
  const recorder = createKeyRunRecorder({ ...methods, jobs: source, deliveries: runs });
  return { runs, subject: recorder.subject };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { args: ['--nounixsocket'] } });
  await mongoose.connect(mongo.getUri());
  models = createModels(mongoose);
  methods = createMethods(mongoose);
});

beforeEach(async () => {
  jobs.clear();
  await models.AgentTriggerDelivery.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

/** A delivery a key posted, admitted by the queue with the run its start reply reported. */
async function admitted(
  options: {
    /** What happens between the run's dispatch and the worker recording its admission. */
    between?: (key: string, conversationId: string) => Promise<unknown>;
  } = {},
): Promise<{ key: string; conversationId: string }> {
  counter += 1;
  const key = `trigger_${counter.toString(16).padStart(64, '0')}`;
  const conversationId = `conversation-${counter}`;
  const queued = await methods.enqueueAgentTriggerDelivery({
    deliveryKey: key,
    fingerprint: `fingerprint-${counter}`,
    orderingKey: `ordering-${counter}`,
    envelope: { event: { source: { id: KEY_ID, type: 'remote_api_key' } } },
    user: new mongoose.Types.ObjectId(owner),
    tenantId: TENANT,
    availableAt: STARTED,
  });
  const claimToken = `claim-${counter}`;
  await methods.claimNextAgentTriggerDelivery({
    workerId: 'replica-a',
    claimToken,
    now: STARTED,
    leaseUntil: new Date(STARTED.getTime() + 60_000),
  });
  const attempt = await methods.beginAgentTriggerDeliveryAttempt({
    id: queued.delivery.id,
    workerId: 'replica-a',
    claimToken,
    now: STARTED,
  });
  await options.between?.(key, conversationId);
  const run: AgentTriggerRunState = {
    status: 'running',
    conversationId,
    generationCreatedAt: GENERATION,
    startedAt: STARTED,
  };
  await methods.completeAgentTriggerDelivery({
    id: queued.delivery.id,
    workerId: 'replica-a',
    claimToken,
    attempt: attempt!,
    result: { mode: 'fire', status: 'started', conversationId, streamId: conversationId },
    settledAt: STARTED,
    run,
  });
  jobs.set(conversationId, { status: 'running', createdAt: GENERATION });
  return { key, conversationId };
}

/** The chat route's request for the delivery's run, as the trigger host sends it. */
const turn = (key: string) => ({
  user: { id: owner },
  ...asTurn({ triggered: true }),
  body: {
    agent_id: 'agent-1',
    clientRequestId: key,
    agentTrigger: {
      version: 1,
      deliveryId: 'caller-key',
      event: {
        id: 'evt_1',
        type: 'review.submitted',
        occurredAt: 1_000,
        source: { type: 'remote_api_key', id: KEY_ID },
      },
    },
  },
});

/** The paused generation a resume continues, as the job store keeps it. */
const paused = (key: string, conversationId: string): GenerationJob => ({
  streamId: conversationId,
  emitter: new EventEmitter(),
  status: 'requires_action',
  createdAt: GENERATION,
  abortController: new AbortController(),
  metadata: {
    userId: owner,
    agent_id: 'agent-1',
    trigger: {
      subject: { kind: 'key', id: KEY_ID },
      delivery: { key, event: { id: 'evt_1', type: 'review.submitted', occurredAt: 1_000 } },
    },
  },
  readyPromise: Promise.resolve(),
  resolveReady: () => undefined,
});

/** `GET /api/agents/v1/events/:id` as the key that posted the delivery reads it. */
async function get(key: string) {
  const app = express();
  const handlers = createAgentTriggerIngressHandlers({
    enqueue: jest.fn(),
    getDeliveryStatus: methods.getAgentTriggerDeliveryStatus,
  });
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: owner, tenantId: TENANT }, apiKeyId: KEY_ID });
    next();
  });
  app.get('/api/agents/v1/events/:id', handlers.getEvent);
  const response = await request(app).get(`/api/agents/v1/events/${key}`);
  expect(response.status).toBe(200);
  return response.body;
}

describe('GET /api/agents/v1/events/:id reports how the run went', () => {
  it('reports a run that is still going as running', async () => {
    const { key } = await admitted();
    const body = await get(key);
    expect(body).toMatchObject({
      status: 'succeeded',
      run: { status: 'running', startedAt: STARTED.toISOString() },
    });
    expect(body.run).not.toHaveProperty('endedAt');
  });

  it.each([
    ['succeeds', { status: 'success' }, { status: 'succeeded' }],
    [
      'fails after it started',
      { status: 'error', error: 'boom' },
      { status: 'failed', reason: 'boom' },
    ],
    [
      'runs out of balance',
      { status: 'skipped_balance' },
      { status: 'failed', reason: 'insufficient_quota' },
    ],
    [
      'is stopped',
      { status: 'interrupted', error: 'Scheduled run was stopped' },
      { status: 'cancelled' },
    ],
  ] as const)(
    'reports a run that %s, settled on another replica',
    async (_case, outcome, expected) => {
      const { key, conversationId } = await admitted();
      const other = replica();
      await createRunSettler([other.subject])(turn(key), { ...outcome, conversationId });

      const body = await get(key);
      expect(body.run).toMatchObject({ ...expected, endedAt: expect.any(String) });
      if (!('reason' in expected)) expect(body.run).not.toHaveProperty('reason');
      // The delivery was handed to its run once; nothing retries it after the run started.
      expect(body.status).toBe('succeeded');
      expect(body.attempts).toBe(1);
    },
  );

  it('names the MCP servers the run went without, or was refused for, as a remote run does', async () => {
    // A lax turn whose tool load went without the warehouse server: the same list a chat
    // completion or Response carries in `mcp`.
    const { key, conversationId } = await admitted();
    const lax = turn(key);
    const context = getMCPRequestContext(lax, undefined, { cleanupOnResponse: false });
    noteMCPLoadFailure(context, 'warehouse', { reason: 'oauth_required' });
    endMCPLoad(context, 'agent-1', [{ server: 'warehouse', listed: false }]);
    const skipped = checkMCPLoad(lax);
    expect(skipped).toEqual([
      { server: 'warehouse', agentId: 'agent-1', status: 'mcp_reauth_required', skipped: true },
    ]);
    await createRunSettler([replica().subject])(lax, { status: 'success', conversationId });
    expect((await get(key)).run).toMatchObject({ status: 'succeeded', mcp: skipped });

    // A strict turn refused for it: the refusal's code, and the servers it names.
    const strict = await admitted();
    const refusedReq = turn(strict.key);
    const refusal = new PreflightError([
      { server: 'warehouse', agentId: 'agent-1', status: 'mcp_reauth_required' },
    ]);
    keepMCPLoad(refusedReq, refusal.outcomes);
    await createRunSettler([replica().subject])(refusedReq, {
      status: 'error',
      error: refusal.message,
      conversationId: strict.conversationId,
    });
    expect((await get(strict.key)).run).toMatchObject({
      status: 'failed',
      reason: 'mcp_reauth_required',
      mcp: refusal.outcomes,
    });

    // A run that loaded every server has no `mcp`.
    const full = await admitted();
    await createRunSettler([replica().subject])(turn(full.key), {
      status: 'success',
      conversationId: full.conversationId,
    });
    expect((await get(full.key)).run).not.toHaveProperty('mcp');
  });

  it('reports a run that pauses for approval, resumes and then succeeds', async () => {
    const { key, conversationId } = await admitted();
    await createRunSettler([replica().subject])(turn(key), {
      status: 'requires_action',
      conversationId,
    });
    expect((await get(key)).run.status).toBe('paused');

    // The owner's approval lands on another replica, which reads the paused job.
    const job = paused(key, conversationId);
    const resume = { user: { id: owner }, body: { conversationId } };
    const other = replica();
    await createResumeMarker([other.subject])(resume, job, conversationId);
    expect((await get(key)).run.status).toBe('running');

    await createResumeSettler([other.subject])(resume, job, { status: 'success', conversationId });
    expect((await get(key)).run).toMatchObject({
      status: 'succeeded',
      endedAt: expect.any(String),
    });
  });

  it('keeps a resumed run running when its earlier turn reports its pause late', async () => {
    const { key, conversationId } = await admitted();
    const first = turn(key);
    const late = createRunSettler([replica().subject]);
    await late(first, { status: 'requires_action', conversationId });

    const job = paused(key, conversationId);
    const resume = { user: { id: owner }, body: { conversationId } };
    const other = replica();
    await createResumeMarker([other.subject])(resume, job, conversationId);
    // The first turn's pause projection lands after the approval resumed the run.
    await late(first, { status: 'requires_action', conversationId });
    expect((await get(key)).run.status).toBe('running');

    // The resumed turn pauses again, for a second approval: that pause is its own.
    await createResumeSettler([other.subject])(resume, job, {
      status: 'requires_action',
      conversationId,
    });
    expect((await get(key)).run.status).toBe('paused');
  });

  it('reports a resumed turn that reported nothing as its generation was left', async () => {
    const { key, conversationId } = await admitted();
    const { subject } = replica();
    await createRunSettler([subject])(turn(key), { status: 'requires_action', conversationId });
    const job = paused(key, conversationId);
    const resume = { user: { id: owner }, body: { conversationId } };
    await createResumeMarker([subject])(resume, job, conversationId);
    jobs.set(conversationId, { status: 'aborted', createdAt: GENERATION });

    await createResumeSettler([subject])(resume, job, { conversationId });
    expect((await get(key)).run.status).toBe('cancelled');
  });

  it('keeps how a run ended when its turn reported before the queue recorded the start', async () => {
    const { key } = await admitted({
      between: (key, conversationId) =>
        createRunSettler([replica().subject])(turn(key), {
          status: 'error',
          error: 'initialization_failed',
          conversationId,
          jobCreatedAt: GENERATION,
        }),
    });
    expect((await get(key)).run).toMatchObject({
      status: 'failed',
      reason: 'initialization_failed',
      endedAt: expect.any(String),
    });
  });

  it('leaves a delivery admitted before runs were recorded without a run', async () => {
    const { key } = await admitted();
    await models.AgentTriggerDelivery.updateOne({ deliveryKey: key }, { $unset: { run: 1 } });
    await createRunSettler([replica().subject])(turn(key), { status: 'success' });
    expect(await get(key)).not.toHaveProperty('run');
  });
});

describe('the sweep of event runs nobody reported', () => {
  /** Makes every open run old enough for the sweep to read. */
  const age = () =>
    models.AgentTriggerDelivery.collection.updateMany(
      {},
      { $set: { updatedAt: new Date(Date.now() - 2 * 60 * 60_000) } },
    );

  it('finishes runs whose generation is gone or ended, and leaves the rest', async () => {
    const gone = await admitted();
    const waiting = await admitted();
    const expired = await admitted();
    const stopped = await admitted();
    const ended = await admitted();
    const live = await admitted();
    const replaced = await admitted();
    const lapsed = await admitted();
    jobs.delete(gone.conversationId);
    jobs.set(waiting.conversationId, { status: 'requires_action', createdAt: GENERATION });
    await methods.recordAgentTriggerRun({
      deliveryKey: expired.key,
      status: 'paused',
      at: STARTED,
    });
    jobs.delete(expired.conversationId);
    jobs.set(stopped.conversationId, { status: 'aborted', createdAt: GENERATION });
    jobs.set(ended.conversationId, { status: 'complete', createdAt: GENERATION });
    jobs.set(replaced.conversationId, { status: 'running', createdAt: GENERATION + 1 });
    await methods.recordAgentTriggerRun({ deliveryKey: lapsed.key, status: 'paused', at: STARTED });
    // An approval that expired aborts its generation, which the job store keeps a while.
    jobs.set(lapsed.conversationId, {
      status: 'aborted',
      createdAt: GENERATION,
      error: APPROVAL_EXPIRED_ERROR,
    });
    await age();

    await expect(replica().runs.sweep()).resolves.toBe(6);

    const runOf = async ({ key }: { key: string }) => (await get(key)).run;
    expect(await runOf(gone)).toMatchObject({ status: 'cancelled', reason: 'interrupted' });
    expect(await runOf(waiting)).toMatchObject({ status: 'paused' });
    expect(await runOf(expired)).toMatchObject({ status: 'cancelled', reason: 'approval_expired' });
    expect(await runOf(stopped)).toMatchObject({ status: 'cancelled', reason: 'interrupted' });
    expect(await runOf(ended)).toMatchObject({ status: 'succeeded' });
    expect(await runOf(live)).toMatchObject({ status: 'running' });
    expect(await runOf(replaced)).toMatchObject({ status: 'cancelled', reason: 'interrupted' });
    expect(await runOf(lapsed)).toMatchObject({ status: 'cancelled', reason: 'approval_expired' });
  });

  it('reads as many runs a pass as the deployment sets', async () => {
    const first = await admitted();
    const second = await admitted();
    jobs.delete(first.conversationId);
    jobs.delete(second.conversationId);
    await age();
    const config: Pick<AppConfig, 'endpoints'> = {
      endpoints: { agents: { events: { enabled: true, runs: { sweepBatch: 1 } } } },
    };
    await expect(replica(config).runs.sweep()).resolves.toBe(1);
    await expect(replica().runs.sweep()).resolves.toBe(1);
  });

  it('reads no run reported within the stale age', async () => {
    const recent = await admitted();
    jobs.delete(recent.conversationId);
    await expect(replica().runs.sweep()).resolves.toBe(0);
    expect((await get(recent.key)).run.status).toBe('running');
  });

  it('marks a run it left as looked at, so the next pass reads the others first', async () => {
    const live = await admitted();
    await age();
    await expect(replica().runs.sweep()).resolves.toBe(0);
    const [row] = await models.AgentTriggerDelivery.find({ deliveryKey: live.key }).lean();
    expect(row.run).toMatchObject({ status: 'running', checkedAt: expect.any(Date) });
    await expect(
      methods.listOpenAgentTriggerRuns(new Date(Date.now() - 60 * 60_000), 10),
    ).resolves.toEqual([]);
  });
});
