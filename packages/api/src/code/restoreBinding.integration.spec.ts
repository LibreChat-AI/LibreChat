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
  conversationWorkspaceInstanceId,
  createRestoreAdmissionStore,
} from '@librechat/data-schemas';
import type {
  RestoreBindingGrant,
  RestoreBindingRequest,
  AppConfig,
  RestoreRunRequest,
  RestoreRunGrant,
  RestoreRunAdmission,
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
  let peer: ReturnType<typeof createRestoreBindingStore>;
  const prior = process.env.LC_TEST_BINDING_TOKEN;

  beforeAll(async () => {
    mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, args: ['--nounixsocket'] } });
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    models = createModels(mongoose);
    methods = createMethods(mongoose);
    store = createRestoreBindingStore(mongoose, { verifyRunDrain: drained });
    peer = createRestoreBindingStore(mongoose, { verifyRunDrain: drained });
    await models.Conversation.createIndexes();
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

  const drained = async (grant: RestoreRunGrant) => ({ state: 'drained', grant }) as const;

  function route(admission: RestoreRunAdmission, pairing = 'fixture-pairing') {
    return resolveRestoreBindingRun({
      admission,
      environments,
      getAppConfig: async () => config,
      pairingIsCurrent: async (current, lane) =>
        current.user === user && current.tenantId === tenantId && lane.pairing === pairing,
    });
  }

  async function run(scope: RestoreBindingRequest['scope'], pairing?: string) {
    const row = await models.Conversation.findById(scope.row)
      .select('+codeEnvironmentRevision +codeAttachmentEpoch +codeRestoredLane')
      .lean();
    const claim = await store.claimRun({
      scope,
      selection,
      expected: {
        revision: row?.codeEnvironmentRevision ?? null,
        epoch: row?.codeAttachmentEpoch ?? null,
        lane: row?.codeRestoredLane ?? originalLane(scope.conversationId),
      },
      executionId: randomUUID(),
    });
    if (claim == null) return null;
    try {
      return await route(claim, pairing);
    } finally {
      await store.releaseRun(claim.grant);
    }
  }

  function originalLane(conversationId: string) {
    return {
      controlPlane: plane.id,
      worker: 'fixture-worker',
      pairing: 'fixture-pairing',
      checkout: selection.workspaceId,
      incarnation: conversationWorkspaceInstanceId(user, conversationId, worker.id),
    };
  }

  async function seed() {
    const identity = { user, tenantId, conversationId: randomUUID() };
    const doc = await models.Conversation.create({
      ...identity,
      endpoint: 'agents',
      codeEnvironmentMode: 'attached',
      codeWorkspaces: [selection],
      laneGit: { branch: 'old', head: 'old-head' },
    });
    const scope = { ...identity, row: String(doc._id) };
    const original = await run(scope);
    const lane = originalLane(scope.conversationId);
    expect(original?.codeWorkspace?.workspaceInstanceId).toBe(lane.incarnation);
    const request: RestoreBindingRequest = {
      scope,
      selection,
      expected: { revision: 1, epoch: null, lane },
      target: { ...lane, incarnation: 'f'.repeat(64) },
      intent: { key: 'restore', authority: 'fixture-authority', selector: `1:${'a'.repeat(64)}` },
    };
    const execution: RestoreRunRequest = {
      scope,
      selection,
      expected: request.expected,
      executionId: randomUUID(),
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
      models.Conversation.findById(scope.row)
        .select(
          '+codeAttachmentEpoch +codeRestoredLane +codeRestoreGrant +codeRestoreCommit +codeEnvironmentRevision +codeRunGrant +laneGit',
        )
        .lean();
    return {
      scope,
      request,
      execution,
      original,
      verifier,
      api,
      reserve,
      replace,
      isCommitted,
      row,
    };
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
      const { scope, replace, reserve, verifier } = await seed();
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
      await expect(run(scope)).resolves.toBeNull();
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
      const { scope, request, execution, replace } = await seed();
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
      const held = await dark.claimRun(source);
      expect(held).not.toBeNull();
      const claim = await peer.claimRun(execution);
      if (!claim || !held) throw Error('Missing independent claim');
      await expect(peer.releaseRun(claim.grant)).resolves.toBe(true);
      await expect(dark.releaseRun(held)).resolves.toBe(true);
      // The dark claim advances only its own fence.
      source.fence++;
      const canonical = await store.reserve({
        ...request,
        expected: { ...request.expected, revision: 2 },
      });
      if (!canonical) throw Error('Missing canonical restore grant');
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
      await expect(replace(canonical)).resolves.toMatchObject({ error: { code: 'unverified' } });
      await expect(run(scope)).resolves.toBeNull();
    }));

  it('blocks an ordinary move and a new restore even at the current revision while restore owns the row', () =>
    owner(async () => {
      const { scope, request, execution, reserve, replace, verifier, row } = await seed();
      const grant = await reserve();
      verifier.receipt = grant;
      const expected = await methods.getConvoCodeEnvironmentDecision(user, scope.conversationId);
      if (!expected) throw Error('Missing binding snapshot');
      const revision = expected.codeEnvironmentRevision ?? null;
      await expect(
        peer.reserve({ ...request, expected: { ...request.expected, revision } }),
      ).resolves.toBeNull();
      await expect(
        peer.claimRun({ ...execution, expected: { ...execution.expected, revision } }),
      ).resolves.toBeNull();
      await expect(
        methods.replaceConvoCodeEnvironmentDecision({
          ...scope,
          expected,
          codeEnvironmentMode: 'without_attached',
        }),
      ).resolves.toBeNull();
      expect((await row())?.codeRestoreGrant?.token).toBe(grant.token);
      await expect(replace(grant)).resolves.toEqual({ ok: true });
      expect((await run(scope))?.codeWorkspace?.workspaceInstanceId).toBe(
        request.target.incarnation,
      );
    }));

  it('lets exactly one competing run claim the canonical snapshot and closes the stale restore window even after drain', () =>
    owner(async () => {
      const { execution, request, scope, row } = await seed();
      const [a, b] = await Promise.all([store.claimRun(execution), peer.claimRun(execution)]);
      expect(Number(a != null) + Number(b != null)).toBe(1);
      const claim = a ?? b;
      if (!claim) throw Error('Missing run claim');
      expect(claim.binding).toEqual({
        conversationId: scope.conversationId,
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [selection],
        codeEnvironmentRevision: 2,
      });
      await expect(peer.claimRun(execution)).resolves.toBeNull();
      await expect(
        peer.claimRun({
          ...execution,
          executionId: randomUUID(),
          expected: { ...execution.expected, revision: 2 },
        }),
      ).resolves.toBeNull();
      await expect(
        peer.reserve({ ...request, expected: { ...request.expected, revision: 2 } }),
      ).resolves.toBeNull();
      const expected = await methods.getConvoCodeEnvironmentDecision(user, scope.conversationId);
      if (!expected) throw Error('Missing binding snapshot');
      await expect(
        methods.replaceConvoCodeEnvironmentDecision({
          ...scope,
          expected,
          codeEnvironmentMode: 'without_attached',
        }),
      ).resolves.toBeNull();
      expect((await row())?.codeAttachmentEpoch).toBeUndefined();
      await expect(peer.releaseRun(claim.grant)).resolves.toBe(true);
      await expect(peer.reserve(request)).resolves.toBeNull();
      await expect(peer.claimRun(execution)).resolves.toBeNull();
      await expect(
        peer.reserve({ ...request, expected: { ...request.expected, revision: 2 } }),
      ).resolves.not.toBeNull();
    }));

  it('linearizes competing run and restore claims across store instances', () =>
    owner(async () => {
      const { execution, request, row } = await seed();
      const [run, restore] = await Promise.all([store.claimRun(execution), peer.reserve(request)]);
      expect(Number(run != null) + Number(restore != null)).toBe(1);
      const current = await row();
      expect(current?.codeRunGrant?.token).toBe(run?.grant.token);
      expect(current?.codeRestoreGrant?.token).toBe(restore?.token);
    }));

  it('does not grant again or clear an ambiguous claim after the real write loses its response', () =>
    owner(async () => {
      const { execution, request, row } = await seed();
      const claim = store.claimRun.bind(store);
      jest.spyOn(store, 'claimRun').mockImplementationOnce(async (input) => {
        expect(await claim(input)).not.toBeNull();
        throw Error('connection lost after claim');
      });
      await expect(store.claimRun(execution)).rejects.toThrow('connection lost after claim');
      const held = await row();
      expect(held?.codeRunGrant?.token).toBeDefined();
      await expect(peer.claimRun(execution)).resolves.toBeNull();
      await expect(
        peer.claimRun({ ...execution, expected: { ...execution.expected, revision: 2 } }),
      ).resolves.toBeNull();
      await expect(
        peer.reserve({ ...request, expected: { ...request.expected, revision: 2 } }),
      ).resolves.toBeNull();
      expect(await row()).toEqual(held);
    }));

  it('only compare-releases the exact drained holder, including across legacy run CAS and late cleanup', () =>
    owner(async () => {
      const { execution, scope, row } = await seed();
      const claim = await store.claimRun(execution);
      if (!claim) throw Error('Missing run claim');
      const { grant } = claim;
      await expect(route(claim, 'wrong-pairing')).rejects.toMatchObject({
        reason: 'worker_unavailable',
      });
      await expect(createRestoreBindingStore(mongoose).releaseRun(grant)).resolves.toBe(false);
      const unknown = createRestoreBindingStore(mongoose, { verifyRunDrain: async () => null });
      await expect(unknown.releaseRun(grant)).resolves.toBe(false);
      const unavailable = createRestoreBindingStore(mongoose, {
        verifyRunDrain: async () => {
          throw Error('drain unknown');
        },
      });
      await expect(unavailable.releaseRun(grant)).rejects.toThrow('drain unknown');
      const mismatched = [
        { ...grant, token: randomUUID() },
        { ...grant, request: { ...execution, executionId: randomUUID() } },
        { ...grant, request: { ...execution, expected: { ...execution.expected, revision: 0 } } },
        {
          ...grant,
          request: {
            ...execution,
            expected: {
              ...execution.expected,
              lane: { ...execution.expected.lane, pairing: 'different' },
            },
          },
        },
      ];
      for (const other of mismatched) {
        const wrong = createRestoreBindingStore(mongoose, { verifyRunDrain: () => drained(other) });
        await expect(wrong.releaseRun(grant)).resolves.toBe(false);
        await expect(peer.releaseRun(other)).resolves.toBe(false);
      }
      await methods.bulkSaveConvos([
        {
          user,
          tenantId,
          conversationId: scope.conversationId,
          'codeRunGrant.token': randomUUID(),
        },
      ]);
      expect((await row())?.codeRunGrant?.token).toBe(grant.token);
      expect(await methods.getConvo(user, scope.conversationId)).not.toHaveProperty('codeRunGrant');
      await methods.readAdmittedConvoCodeEnvironmentDecision(user, scope.conversationId);
      expect((await row())?.codeEnvironmentRevision).toBe(3);
      await expect(peer.releaseRun(grant)).resolves.toBe(true);
      const successor = await peer.claimRun({
        ...execution,
        executionId: randomUUID(),
        expected: { ...execution.expected, revision: 3 },
      });
      if (!successor) throw Error('Missing successor claim');
      await expect(store.releaseRun(grant)).resolves.toBe(false);
      expect((await row())?.codeRunGrant?.token).toBe(successor.grant.token);
    }));

  it('rejects both claims observed before an ordinary move wins', () =>
    owner(async () => {
      const { execution, request, scope } = await seed();
      const expected = await methods.getConvoCodeEnvironmentDecision(user, scope.conversationId);
      if (!expected) throw Error('Missing binding snapshot');
      await expect(
        methods.replaceConvoCodeEnvironmentDecision({
          ...scope,
          expected,
          codeEnvironmentMode: 'without_attached',
        }),
      ).resolves.not.toBeNull();
      await expect(peer.claimRun(execution)).resolves.toBeNull();
      await expect(peer.reserve(request)).resolves.toBeNull();
    }));

  it('refuses wrong owner, tenant and row, including an observation from before deletion and recreation', () =>
    owner(async () => {
      const { execution, request, scope } = await seed();
      await expect(
        owner(() => peer.claimRun(execution), { userId: 'other', tenantId }),
      ).resolves.toBeNull();
      await expect(
        owner(() => peer.claimRun(execution), { userId: user, tenantId: 'other' }),
      ).resolves.toBeNull();
      await models.Conversation.deleteOne({ _id: scope.row });
      const { row: _row, ...identity } = scope;
      await models.Conversation.create({
        ...identity,
        endpoint: 'agents',
        codeEnvironmentMode: 'attached',
        codeWorkspaces: [selection],
        // @ts-expect-error The null revision is part of the legacy evidence being rejected.
        codeEnvironmentRevision: execution.expected.revision,
      });
      await expect(peer.claimRun(execution)).resolves.toBeNull();
      await expect(peer.reserve(request)).resolves.toBeNull();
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

  it('keeps a held restore closed to managed runs after a legacy run invalidates its commit revision', () =>
    owner(async () => {
      const { scope, reserve, replace, verifier } = await seed();
      const grant = await reserve();
      verifier.receipt = grant;
      await methods.readAdmittedConvoCodeEnvironmentDecision(user, scope.conversationId);
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'conflict' } });
      await expect(run(scope)).resolves.toBeNull();
    }));
});
