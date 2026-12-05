import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { FileSources } from 'librechat-data-provider';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import {
  createModels,
  createMethods,
  physicalLane,
  tenantStorage,
  createRestoreBindingStore,
  createRestoreAdmissionStore,
} from '@librechat/data-schemas';
import type {
  RestoreBindingGrant,
  RestoreBindingRequest,
  AppConfig,
} from '@librechat/data-schemas';
import type { CodeWorkspaceSelection } from 'librechat-data-provider';
import type { CodeEnvironmentConfig } from '~/agents/execution';
import { createRestoreBinding, resolveRestoreBindingRun } from './restoreBinding';
import { createRestoreAdmission } from './restoreAdmission';

const user = 'owner';
const tenantId = 'tenant';
const plane: CodeEnvironmentConfig = {
  id: 'fixture-plane',
  name: 'Fixture control plane',
  baseURL: 'https://restore-binding.invalid',
  type: 'attached',
  owner: 'deployment',
  pairing: {
    workerId: 'deployment-worker',
    tokenEnv: 'LC_TEST_BINDING_TOKEN',
    allowPrincipalWorkers: true,
  },
};
const worker: CodeEnvironmentConfig = {
  id: 'fixture-machine',
  name: 'Fixture machine',
  baseURL: plane.baseURL,
  type: 'attached',
  owner: 'principal',
  workerId: 'fixture-worker',
  controlPlaneId: plane.id,
  configSchema: { workspaces: { allowCheckoutSelection: true } },
};
const environments = [plane, worker];
const config: AppConfig = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: 'png',
  endpoints: {
    agents: { statefulCodeSessions: { allowedEnvironments: ['conversation'], environments } },
  },
};
const selection: CodeWorkspaceSelection = {
  environmentId: worker.id,
  workspaceId: 'fixture-checkout',
  checkout: 'isolated',
};

function owner<T>(run: () => Promise<T>, identity = { userId: user, tenantId }) {
  return tenantStorage.run(identity, run);
}

describe('opt-in managed restore binding', () => {
  let mongo: MongoMemoryReplSet;
  let models: ReturnType<typeof createModels>;
  let methods: ReturnType<typeof createMethods>;
  let store: ReturnType<typeof createRestoreBindingStore>;
  const prior = process.env.LC_TEST_BINDING_TOKEN;

  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri());
    models = createModels(mongoose);
    methods = createMethods(mongoose);
    store = createRestoreBindingStore(mongoose);
    await models.Conversation.init();
    process.env.LC_TEST_BINDING_TOKEN = 'fixture-token';
  }, 30_000);

  afterAll(async () => {
    if (prior === undefined) delete process.env.LC_TEST_BINDING_TOKEN;
    else process.env.LC_TEST_BINDING_TOKEN = prior;
    try {
      await mongoose.disconnect();
    } finally {
      await mongo?.stop();
    }
  });

  beforeEach(() => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        protocolVersion: 1,
        workerId: worker.workerId,
        online: true,
        ready: true,
        leaseExpiresInMs: 45_000,
        capabilities: {
          sandboxProfile: 'anthropic-srt',
          runtimes: ['bash'],
          workspaceTools: {
            protocolVersion: 1,
            operations: ['read_file'],
            workspaces: [{ id: selection.workspaceId, workspaceInstances: ['git_worktree'] }],
          },
        },
      }),
    );
  });

  function run(scope: RestoreBindingRequest['scope'], pairing = 'fixture-pairing') {
    return resolveRestoreBindingRun({
      scope,
      store,
      environments,
      getAppConfig: async () => config,
      pairingIsCurrent: async (current, lane) =>
        current.user === user && current.tenantId === tenantId && lane.pairing === pairing,
    });
  }

  async function seed() {
    const scope = { user, tenantId, conversationId: randomUUID() };
    await models.Conversation.create({
      ...scope,
      endpoint: 'agents',
      codeEnvironmentMode: 'attached',
      codeWorkspaces: [selection],
      laneGit: { branch: 'old', head: 'old-head' },
    });
    const original = await run(scope);
    const incarnation = original?.codeWorkspace?.workspaceInstanceId;
    if (incarnation == null) throw Error('Missing original isolated route');
    const lane = {
      controlPlane: plane.id,
      worker: 'fixture-worker',
      pairing: 'fixture-pairing',
      checkout: selection.workspaceId,
      incarnation,
    };
    const request: RestoreBindingRequest = {
      scope,
      selection,
      expected: { revision: 1, epoch: null, lane },
      target: { ...lane, incarnation: 'f'.repeat(64) },
      intent: { key: 'restore', authority: 'fixture-authority', selector: `1:${'a'.repeat(64)}` },
    };
    const verifier: { receipt: RestoreBindingGrant | null } = { receipt: null };
    const approval = Symbol('owner approval');
    const api = createRestoreBinding({
      store,
      authorize: async (context: symbol, candidate) =>
        context === approval && candidate.intent.authority === request.intent.authority,
      verify: async (context) => (context === approval ? verifier.receipt : null),
    });
    const reserve = async () => {
      const grant = await api.reserve(approval, request);
      if (grant == null) throw Error('Missing canonical grant');
      return grant;
    };
    const replace = (grant: RestoreBindingGrant) => api.replace(approval, grant);
    const isCommitted = (grant: RestoreBindingGrant) => api.isCommitted(approval, grant);
    const row = () =>
      models.Conversation.findOne(scope)
        .select(
          '+codeAttachmentEpoch +codeRestoredLane +codeRestoreGrant +codeRestoreCommit +laneGit',
        )
        .lean();
    return { scope, request, original, verifier, api, reserve, replace, isCommitted, row };
  }

  it('consumes exact evidence once, fences old lane reports and routes the next run through normal capabilities', () =>
    owner(async () => {
      const { scope, request, reserve, replace, verifier, row, original } = await seed();
      const grant = await reserve();
      verifier.receipt = structuredClone(grant);
      await expect(replace(grant)).resolves.toEqual({ ok: true });
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'conflict' } });
      const after = await row();
      expect(after?.codeRestoreGrant).toBeUndefined();
      expect(after?.laneGit).toBeUndefined();
      expect(after?.codeAttachmentEpoch).toBe(1);
      await expect(
        methods.setConvoLaneGit({
          user,
          conversationId: scope.conversationId,
          laneGit: { branch: 'late-old', head: 'late-head' },
          seq: 1,
          workspace: { ...selection, epoch: 0, required: true },
        }),
      ).resolves.toBe(false);
      expect(after?.codeWorkspaces).toEqual([selection]);
      expect(after?.codeRestoredLane).toEqual({
        ...request.target,
        environmentId: selection.environmentId,
      });
      expect(await methods.getConvo(user, scope.conversationId)).not.toHaveProperty(
        'codeRestoredLane',
      );
      const resolved = await run(scope);
      expect(resolved?.bridgeWorkerId).toBe(worker.workerId);
      expect(resolved?.codeWorkspace).toEqual({
        ...original?.codeWorkspace,
        workspaceInstanceId: request.target.incarnation,
      });
      await expect(run(scope, 'new-pairing')).rejects.toMatchObject({
        reason: 'worker_unavailable',
      });
    }));

  it('recognizes an exact lost commit reply without worker evidence, replay, or another write', () =>
    owner(async () => {
      const { scope, request, api, reserve, replace, isCommitted, verifier, row } = await seed();
      const grant = await reserve();
      await expect(isCommitted(grant)).resolves.toBe(false);
      verifier.receipt = grant;
      const commit = store.replace.bind(store);
      const reply = jest.spyOn(store, 'replace').mockImplementationOnce(async (candidate) => {
        expect(await commit(candidate)).toBe(true);
        throw Error('connection lost after commit');
      });
      try {
        await expect(replace(grant)).rejects.toThrow('connection lost after commit');
      } finally {
        reply.mockRestore();
      }
      verifier.receipt = null;
      await expect(api.isCommitted(Symbol(), grant)).resolves.toBe(false);
      await expect(
        owner(() => isCommitted(grant), { userId: user, tenantId: 'other' }),
      ).resolves.toBe(false);
      await expect(isCommitted({ ...grant, token: randomUUID() })).resolves.toBe(false);
      const stale = structuredClone(grant);
      stale.request.intent.selector = 'another-checkpoint';
      await expect(isCommitted(stale)).resolves.toBe(false);
      expect(await methods.getConvo(user, scope.conversationId)).not.toHaveProperty(
        'codeRestoreCommit',
      );
      expect((await run(scope))?.codeWorkspace?.workspaceInstanceId).toBe(
        request.target.incarnation,
      );
      const before = await row();
      await expect(isCommitted(grant)).resolves.toBe(true);
      expect(await row()).toEqual(before);

      const expected = await methods.getConvoCodeEnvironmentDecision(user, scope.conversationId);
      if (!expected) throw Error('Missing binding snapshot');
      await expect(
        methods.replaceConvoCodeEnvironmentDecision({
          ...scope,
          expected,
          codeEnvironmentMode: 'without_attached',
        }),
      ).resolves.not.toBeNull();
      await expect(isCommitted(grant)).resolves.toBe(false);
      expect((await row())?.codeRestoreCommit).toBeUndefined();
    }));

  it.each([
    'token',
    'selector',
    'target',
    'revision',
    'incarnation',
    'tenant',
    'owner',
    'conversation',
    'pairing',
    'authority',
  ] as const)('rejects a receipt with mismatched %s without rerouting', (field) =>
    owner(async () => {
      const { scope, replace, reserve, verifier, original } = await seed();
      const grant = await reserve();
      const receipt = structuredClone(grant);
      if (field === 'token') receipt.token = randomUUID();
      if (field === 'selector') receipt.request.intent.selector = 'different';
      if (field === 'target') receipt.request.target.incarnation = 'e'.repeat(64);
      if (field === 'revision') receipt.request.expected.revision = 0;
      if (field === 'incarnation') receipt.request.expected.lane.incarnation = 'e'.repeat(64);
      if (field === 'tenant') receipt.request.scope.tenantId = 'different';
      if (field === 'owner') receipt.request.scope.user = 'different';
      if (field === 'conversation') receipt.request.scope.conversationId = randomUUID();
      if (field === 'pairing') receipt.request.target.pairing = 'different';
      if (field === 'authority') receipt.request.intent.authority = 'different';
      verifier.receipt = receipt;
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'unverified' } });
      await expect(run(scope)).resolves.toEqual(original);
    }),
  );

  it('rejects wrong owner/tenant, old incarnation, and exact evidence for a nonexistent conversation', () =>
    owner(async () => {
      const { scope, request, reserve, replace, verifier, api } = await seed();
      await expect(api.reserve(Symbol(), request)).resolves.toBeNull();
      await expect(
        store.reserve({
          ...request,
          expected: {
            ...request.expected,
            lane: { ...request.expected.lane, incarnation: 'e'.repeat(64) },
          },
        }),
      ).resolves.toBeNull();
      const grant = await reserve();
      verifier.receipt = grant;
      await expect(
        owner(() => replace(grant), { userId: 'other-user', tenantId }),
      ).resolves.toMatchObject({ error: { code: 'conflict' } });
      await expect(
        owner(() => run(scope), { userId: user, tenantId: 'other-tenant' }),
      ).resolves.toBeNull();
      await expect(
        owner(() => replace(grant), { userId: user, tenantId: 'other-tenant' }),
      ).resolves.toMatchObject({ error: { code: 'conflict' } });
      const absent = {
        ...grant,
        request: { ...request, scope: { ...scope, conversationId: randomUUID() } },
      };
      verifier.receipt = absent;
      await expect(replace(absent)).resolves.toMatchObject({ error: { code: 'conflict' } });
    }));

  it('does not promote a dark attached receipt even with matching scope, source and target', () =>
    owner(async () => {
      const { scope, request, original, reserve, replace } = await seed();
      const grant = await reserve();
      const db = mongoose.connection.db;
      if (!db) throw Error('Missing fixture database');
      const dark = await createRestoreAdmissionStore(db);
      const source = {
        row: randomUUID(),
        conversation: scope.conversationId,
        user,
        tenant: tenantId,
        selection: selection.workspaceId,
        lane: request.expected.lane,
        revision: 1,
        epoch: 0,
        fence: 0,
      };
      const { row, ...fields } = source;
      const darkRow = {
        ...fields,
        _id: row,
        topLevel: true,
        hidden: false,
        receipts: [],
        physical: physicalLane(tenantId, source.lane),
      };
      await db.collection<typeof darkRow>('workspace_restore_admission').insertOne(darkRow);
      const admission = createRestoreAdmission({
        store: dark,
        authorized: async () => true,
        idle: async () => true,
        drained: async () => false,
        bridge: {
          start: async (_, operation) => ({ state: 'restored', operation, target: request.target }),
          status: async () => ({ state: 'unknown' }),
        },
      });
      await expect(admission.restore(null, { source, intent: request.intent })).resolves.toEqual({
        state: 'attached',
      });
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'unverified' } });
      await expect(run(scope)).resolves.toEqual(original);
    }));

  it('lets exactly one writer win the shared revision against a normal binding update', () =>
    owner(async () => {
      const { scope, request, reserve, replace, verifier, row } = await seed();
      const grant = await reserve();
      verifier.receipt = grant;
      const expected = await methods.getConvoCodeEnvironmentDecision(user, scope.conversationId);
      if (!expected) throw Error('Missing binding snapshot');
      const [restored, moved] = await Promise.all([
        replace(grant),
        methods.replaceConvoCodeEnvironmentDecision({
          ...scope,
          expected,
          codeEnvironmentMode: 'without_attached',
        }),
      ]);
      expect(Number(restored.ok) + Number(moved != null)).toBe(1);
      expect((await row())?.codeRestoreGrant).toBeUndefined();
      if (restored.ok) {
        expect((await run(scope))?.codeWorkspace?.workspaceInstanceId).toBe(
          request.target.incarnation,
        );
      } else {
        await expect(run(scope)).resolves.toBeNull();
      }
    }));

  it('rejects exact but unreserved evidence and invalidates a restored route after a normal detach', () =>
    owner(async () => {
      const { scope, request, reserve, replace, verifier, row } = await seed();
      const grant = await reserve();
      const unreserved = {
        ...grant,
        request: { ...request, target: { ...request.target, incarnation: 'e'.repeat(64) } },
      };
      verifier.receipt = unreserved;
      await expect(replace(unreserved)).resolves.toMatchObject({ error: { code: 'conflict' } });
      verifier.receipt = grant;
      await expect(replace(grant)).resolves.toEqual({ ok: true });

      const expected = await methods.getConvoCodeEnvironmentDecision(user, scope.conversationId);
      if (!expected) throw Error('Missing binding snapshot');
      await expect(
        methods.replaceConvoCodeEnvironmentDecision({
          ...scope,
          expected,
          codeEnvironmentMode: 'without_attached',
        }),
      ).resolves.not.toBeNull();
      expect((await row())?.codeRestoredLane).toBeUndefined();
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'conflict' } });
      await expect(run(scope)).resolves.toBeNull();
    }));

  it('keeps grant and route authority out of generic imports', () =>
    owner(async () => {
      const { scope, request, reserve, replace, verifier, row } = await seed();
      const grant = await reserve();
      await methods.bulkSaveConvos([
        {
          ...scope,
          title: 'Imported',
          'codeRestoreGrant.token': randomUUID(),
          codeRestoreCommit: 'forged',
          codeRestoredLane: { ...request.target, environmentId: selection.environmentId },
        },
      ]);
      const before = await row();
      expect(before?.codeRestoreGrant?.token).toBe(grant.token);
      expect(before?.codeRestoredLane).toBeUndefined();
      expect(before?.codeRestoreCommit).toBeUndefined();
      verifier.receipt = grant;
      await expect(replace(grant)).resolves.toEqual({ ok: true });
    }));

  it('rejects an otherwise exact receipt after ordinary run admission advances the fence', () =>
    owner(async () => {
      const { scope, original, reserve, replace, verifier } = await seed();
      const grant = await reserve();
      verifier.receipt = grant;
      await methods.readAdmittedConvoCodeEnvironmentDecision(user, scope.conversationId);
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'conflict' } });
      await expect(run(scope)).resolves.toEqual(original);
    }));
});
