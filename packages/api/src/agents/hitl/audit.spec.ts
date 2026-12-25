import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, logger, tenantStorage } from '@librechat/data-schemas';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { Agents } from 'librechat-data-provider';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { buildToolApprovalPayload } from './__fixtures__/approval';
import { createDecisionAuditor } from './audit';
import { buildPendingAction } from './policy';

type Audit = NonNullable<AppConfig['config']>['audit'];

const TENANT = 'tenant-a';
const DECISIONS: Agents.ToolApprovalResolution[] = [
  { tool_call_id: 'call_1', decision: 'approve' },
  { tool_call_id: 'call_2', decision: 'reject', reason: 'private reason' },
  { tool_call_id: 'call_3', decision: 'edit', editedArguments: { path: 'private edit' } },
  { tool_call_id: 'call_4', decision: 'respond', responseText: 'private text' },
];

let server: MongoMemoryServer;
let methods: AllMethods;
let userId: string;
let manager: GenerationJobManagerClass;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  const user = await mongoose.models.User.create({
    name: 'Ada',
    email: 'ada@example.com',
    provider: 'local',
    tenantId: TENANT,
  });
  userId = user._id.toString();
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(() => {
  jest.spyOn(logger, 'error').mockReturnValue(logger);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await manager.destroy();
  await mongoose.connection.collection('auditlogs').deleteMany({});
});

/** Pauses a run for four calls. `settled` resolves once every entry it expects was tried. */
async function pause(audit: Audit, failing?: (attempt: number) => boolean) {
  const recordAuditEntry = jest.fn(async (...args: Parameters<AllMethods['recordAuditEntry']>) => {
    if (failing?.(recordAuditEntry.mock.calls.length)) throw new Error('audit store is down');
    return methods.recordAuditEntry(...args);
  });
  const getUserById = jest.fn(methods.getUserById);
  manager = new GenerationJobManagerClass();
  manager.configure({
    jobStore: new InMemoryJobStore({ ttlAfterComplete: 60_000 }),
    eventTransport: new InMemoryEventTransport(),
    auditDecision: createDecisionAuditor({
      config: async () => ({ config: { audit } }),
      getUserById,
      recordAuditEntry,
    }),
  });
  manager.initialize();
  await tenantStorage.run({ tenantId: TENANT }, () =>
    manager.createJob('run-1', userId, 'conversation-1'),
  );
  const names = ['shell', 'write', 'move', 'ask'];
  const action = buildPendingAction(
    buildToolApprovalPayload(
      names.map((name, index) => ({
        name,
        tool_call_id: `call_${index + 1}`,
        arguments: { path: 'private argument' },
      })),
    ),
    {
      streamId: 'run-1',
      conversationId: 'conversation-1',
      runId: 'run-1',
      responseMessageId: 'm',
      ttlMs: 60_000,
    },
  );
  expect(await manager.approvals.pause('run-1', action)).toBe(true);
  const decide = (actionId = action.actionId) =>
    manager.approvals.resolve('run-1', actionId, { toolDecisions: DECISIONS });
  const settled = async (attempts: number) => {
    while (recordAuditEntry.mock.calls.length < attempts) await new Promise(setImmediate);
    await Promise.allSettled(recordAuditEntry.mock.results.map((result) => result.value));
  };
  return { action, decide, settled, recordAuditEntry, getUserById };
}

const entries = async () => {
  const page = await methods.listAuditLogPage(TENANT, { limit: 50 });
  return page.entries.reverse();
};
const summary = async () =>
  (await entries()).map((entry) => `${entry.target.id} ${entry.action} ${entry.outcome}`);

describe('createDecisionAuditor', () => {
  it.each<[string, Audit]>([
    ['not set', undefined],
    ['off', { toolDecisions: false }],
    ['off in a deployment that fails closed', { failClosed: true }],
  ])('records and reads nothing when the setting is %s', async (_label, audit) => {
    const { decide, recordAuditEntry, getUserById } = await pause(audit);
    expect(await decide()).toBe(true);
    expect(recordAuditEntry).not.toHaveBeenCalled();
    expect(getUserById).not.toHaveBeenCalled();
  });

  it('records who decided what on each call, and nothing of its content', async () => {
    const { action, decide, settled } = await pause({ toolDecisions: true });
    expect(await decide()).toBe(true);
    await settled(4);

    expect(await summary()).toEqual([
      'call_1 tool_call.approved success',
      'call_2 tool_call.rejected success',
      'call_3 tool_call.edited success',
      'call_4 tool_call.responded success',
    ]);
    const [first, ...rest] = await entries();
    expect(first).toMatchObject({
      category: 'approval',
      tenantId: TENANT,
      actor: { type: 'user', id: userId, name: 'Ada' },
      target: { type: 'tool_call', id: 'call_1', name: 'shell' },
      metadata: {
        runId: 'run-1',
        source: 'web',
        actionId: action.actionId,
        conversationId: 'conversation-1',
      },
    });
    expect(JSON.stringify([first, ...rest])).not.toContain('private');
  });

  it('records the decision that took effect once, and not the one that came second', async () => {
    const { decide, settled } = await pause({ toolDecisions: true });
    const taken = await Promise.all([decide(), decide(), decide('another-action')]);
    expect(taken.filter(Boolean)).toHaveLength(1);
    await settled(4);
    expect(await summary()).toHaveLength(4);
  });

  it('lets the decision stand when an entry cannot be written', async () => {
    const { decide, settled } = await pause({ toolDecisions: true }, (attempt) => attempt === 1);
    expect(await decide()).toBe(true);
    await settled(4);
    expect(await manager.getJobStatus('run-1')).toBe('running');
    expect(await summary()).toHaveLength(3);
    expect(logger.error).toHaveBeenCalledWith(
      '[toolDecisions] Audit entry not written',
      expect.anything(),
    );
  });

  describe('when the deployment fails closed', () => {
    const audit = { toolDecisions: true, failClosed: true };

    it('records the decision before it takes effect, and its outcome after', async () => {
      const { decide, settled } = await pause(audit);
      expect(await decide()).toBe(true);
      await settled(8);
      const found = await summary();
      expect(found.slice(0, 4).every((entry) => entry.endsWith('pending'))).toBe(true);
      expect(found.slice(4).every((entry) => entry.endsWith('success'))).toBe(true);
      expect(found).toHaveLength(8);
    });

    it('refuses a decision it cannot record, and takes it once it can', async () => {
      const { decide, settled } = await pause(audit, (attempt) => attempt === 2);
      await expect(decide()).rejects.toThrow('The decision could not be audited');
      expect(await manager.getJobStatus('run-1')).toBe('requires_action');
      expect(await summary()).toEqual([
        'call_1 tool_call.approved pending',
        'call_1 tool_call.approved failure',
      ]);

      expect(await decide()).toBe(true);
      await settled(11);
      expect(await manager.getJobStatus('run-1')).toBe('running');
    });

    it('does not take a decision whose approval expires while it is recorded', async () => {
      const { action, decide, settled } = await pause(audit, (attempt) => {
        if (attempt === 4) jest.spyOn(Date, 'now').mockReturnValue(action.expiresAt ?? 0);
        return false;
      });
      expect(await decide()).toBe(false);
      await settled(8);
      expect(await manager.getJobStatus('run-1')).toBe('aborted');
      const found = await summary();
      expect(found.filter((entry) => entry.endsWith('pending'))).toHaveLength(4);
      expect(found.filter((entry) => entry.endsWith('failure'))).toHaveLength(4);
    });

    it('records a decision that came too late as failed', async () => {
      const { decide, settled } = await pause(audit);
      const taken = await Promise.all([decide(), decide()]);
      expect(taken.filter(Boolean)).toHaveLength(1);
      await settled(16);
      const found = await summary();
      expect(found.filter((entry) => entry.endsWith('success'))).toHaveLength(4);
      expect(found.filter((entry) => entry.endsWith('failure'))).toHaveLength(4);
    });
  });
});
