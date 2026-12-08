import mongoose from 'mongoose';
import { createHash } from 'node:crypto';
import { Providers, Run } from '@librechat/agents';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import { createModels, getTenantId, getUserId, tenantStorage } from '@librechat/data-schemas';
import type { IState } from '@librechat/agents';
import { createOwnedLiveSteerApproval, withLiveSteerGraph } from '../owner';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { createChatFinalization } from '~/stream/chatFinalization';

const tenantId = 'tenant-a';
const userId = new mongoose.Types.ObjectId().toString();
const actor = { id: userId, tenantId };
const agentId = 'agent_saved';
const conversationId = 'conversation';
const model = 'gpt-5.4-mini-2026-03-17';
const metadata = { endpoint: 'agents', agent_id: agentId, model: 'display-only' };
const methods = createModels(mongoose);
let manager: GenerationJobManagerClass;

beforeEach(() => {
  manager = new GenerationJobManagerClass();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await manager.destroy({ settlementBudgetMs: 0 });
});

async function setup() {
  const job = await tenantStorage.run({ tenantId, userId }, () =>
    manager.createJob(conversationId, userId, conversationId, {
      initialMetadata: { ...metadata, generationProtocolVersion: 2 },
    }),
  );
  const executionId = job.metadata.providerExecutionId!;
  const signal = job.abortController.signal;
  const finalization = createChatFinalization({
    jobs: manager,
    streamId: conversationId,
    createdAt: job.createdAt,
    generationProtocolVersion: 2,
    provider: executionId,
    signal,
    failure: {
      req: {},
      read: () => ({ content: [], turn: {} }),
      save: async () => {},
      settle: async () => {},
    },
  });
  const executionOwnerId = (await finalization.begin())!;
  const input = {
    conversationId,
    createdAt: job.createdAt,
    executionId,
    executionOwnerId,
    userId,
    tenantId,
    signal,
  };
  const scope = {
    conversationId,
    createdAt: job.createdAt,
    executionId,
    executionOwnerId,
    agentId,
    provider: Providers.OPENAI,
    model,
    digest: createHash('sha256').update('steer').digest('hex'),
    maxSpendMicrousd: 800_000,
  };
  const llmConfig = {
    provider: Providers.OPENAI,
    model,
    apiKey: 'test-placeholder',
    useResponsesApi: false,
  };
  const run = await Run.create<IState>({
    runId: 'graph',
    graphConfig: {
      type: 'standard',
      llmConfig,
      agents: [{ agentId, provider: Providers.OPENAI, clientOptions: llmConfig }],
    },
  });
  const user = methods.User.hydrate({ _id: userId, tenantId, role: 'USER' });
  const agent = methods.Agent.hydrate({ id: agentId, tenantId });
  const role = methods.Role.hydrate({
    name: 'USER',
    tenantId,
    permissions: { AGENTS: { USE: true } },
  });
  const principals = [{ principalType: PrincipalType.USER, principalId: userId }];
  const db = {
    getUserById: jest.fn(async () => {
      expect([getTenantId(), getUserId()]).toEqual([tenantId, userId]);
      return user;
    }),
    getAgent: jest.fn(async () => agent),
    getRoleByName: jest.fn(async () => role),
    getUserPrincipals: jest.fn(async () => principals),
    findAccessibleResources: jest.fn(async () => [agent._id]),
  };
  const expiresAt = Date.now() + 30_000;
  const approve = (deadline = expiresAt) =>
    createOwnedLiveSteerApproval(actor, scope, deadline, manager, db);
  const active = <T>(invoke: () => Promise<T>) => withLiveSteerGraph(manager, run, input, invoke);
  return { active, approve, db, input, scope, job, run, agent, principals, finalization };
}

it('joins the durable start receipt and the executing graph, then removes the local proof on unwind', async () => {
  const { active, approve, db, input, scope, agent, principals, finalization } = await setup();
  expect(await manager.getJobStore().getJob(conversationId)).toMatchObject({
    createdAt: input.createdAt,
    providerExecutionStartedId: input.executionId,
    providerExecutionOwnerId: input.executionOwnerId,
    providerDrained: false,
  });
  await expect(approve()).resolves.toMatchObject({ code: 'RUN_REPLACED' });
  const approval = await active(async () => {
    const approval = await approve();
    if (!approval.ok) throw new Error(approval.code);
    await expect(
      approval.consume(actor, { ...scope, model: metadata.model }),
    ).resolves.toMatchObject({ code: 'APPROVAL_MISMATCH' });
    await expect(approval.consume({ ...actor, tenantId: 'foreign' }, scope)).resolves.toMatchObject(
      { code: 'UNAUTHORIZED' },
    );
    await expect(approval.consume(actor, scope)).resolves.toEqual({ ok: true });
    expect(db.getAgent).toHaveBeenLastCalledWith({ id: agentId, tenantId }, expect.any(Object));
    expect(db.findAccessibleResources).toHaveBeenLastCalledWith(
      principals,
      ResourceType.AGENT,
      PermissionBits.VIEW,
      [agent._id],
      true,
    );
    return approve();
  });
  if (!approval.ok) throw new Error(approval.code);
  await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_REPLACED' });
  await active(async () => {
    expect(manager.readLiveSteerExecution(conversationId)).toBeUndefined();
    await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_REPLACED' });
  });
  await finalization.drain();
});

it('rejects a stale owner after replacement and cannot publish the predecessor onto the successor', async () => {
  const { active, approve, input, run, scope, finalization } = await setup();
  await active(async () => {
    const approval = await approve();
    if (!approval.ok) throw new Error(approval.code);
    await finalization.drain();
    const replacement = await tenantStorage.run({ tenantId, userId }, () =>
      manager.createJob(conversationId, userId, conversationId, {
        initialMetadata: { ...metadata, generationProtocolVersion: 2 },
      }),
    );
    await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_REPLACED' });
    await withLiveSteerGraph(
      manager,
      run,
      { ...input, signal: replacement.abortController.signal },
      async () => {
        expect(manager.readLiveSteerExecution(conversationId)).toBeUndefined();
      },
    );
  });
});

it('rechecks ACL and expiry after issuance and rejects a different execution in the same generation', async () => {
  const { active, approve, db, input, scope, finalization } = await setup();
  await active(async () => {
    const deadline = Date.now() + 10_000;
    const approval = await approve(deadline);
    if (!approval.ok) throw new Error(approval.code);
    db.findAccessibleResources.mockResolvedValueOnce([]);
    await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
    const now = jest.spyOn(Date, 'now');
    db.findAccessibleResources.mockImplementationOnce(async () => {
      now.mockReturnValue(deadline);
      return [];
    });
    await expect(approval.consume(actor, scope)).resolves.toMatchObject({
      code: 'APPROVAL_EXPIRED',
    });
    now.mockRestore();
    await manager.getJobStore().updateJob(
      conversationId,
      {
        providerExecutionId: 'other-segment',
        providerExecutionStartedId: 'other-segment',
      },
      input.createdAt,
    );
    await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_REPLACED' });
  });
  await finalization.drain();
});

it('denies a foreign agent record and a fresh role without AGENTS:USE', async () => {
  const { active, approve, db, agent, finalization } = await setup();
  await active(async () => {
    db.getAgent.mockResolvedValueOnce(methods.Agent.hydrate({ id: agentId, tenantId: 'other' }));
    await expect(approve()).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
    db.getAgent.mockResolvedValueOnce(agent);
    db.getRoleByName.mockResolvedValueOnce(
      methods.Role.hydrate({ name: 'USER', tenantId, permissions: { AGENTS: { USE: false } } }),
    );
    await expect(approve()).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(db.findAccessibleResources).not.toHaveBeenCalled();
  });
  await finalization.drain();
});

it('fails closed if the exact local provider is cancelled during the durable read', async () => {
  const { active, approve, job, scope, finalization } = await setup();
  await active(async () => {
    const approval = await approve();
    if (!approval.ok) throw new Error(approval.code);
    const store = manager.getJobStore();
    const read = store.getJob.bind(store);
    jest.spyOn(store, 'getJob').mockImplementationOnce(async (id) => {
      const snapshot = await read(id);
      job.abortController.abort();
      return snapshot;
    });
    await expect(approval.consume(actor, scope)).resolves.toMatchObject({ code: 'RUN_REPLACED' });
  });
  await finalization.drain();
});
