import mongoose from 'mongoose';
import { FileSources } from 'librechat-data-provider';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import {
  MANAGED_LANE,
  createModels,
  createMethods,
  physicalLane,
  tenantStorage,
  createRestoreBindingStore,
  conversationWorkspaceInstanceId,
  createRestoreAdmissionStore,
  restoreBindingFingerprint,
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
import type { RestoreEvidenceEnvelope, RestorePairing } from './restoreEvidence';
import type { CodeEnvironmentConfig } from '~/agents/execution';
import { createRestoreBinding, resolveRestoreBindingRun } from './restoreBinding';
import { verifyRestoreBindingEvidence } from './restoreEvidence';
import { createRestoreAdmission } from './restoreAdmission';
import { admitRestoreBindingRun } from './runAdmission';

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

const keys = generateKeyPairSync('ed25519');
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const pairing = {
  tenantId,
  workerId: 'fixture-worker',
  workerIdentityId: 'fixture-identity',
  pairingGeneration: 0,
  checkoutIncarnation: 'fixture-enrollment',
  workspace: selection.workspaceId,
};
const pairingId = hash(
  JSON.stringify([
    'restore-pairing/v1',
    tenantId,
    pairing.workerId,
    pairing.workerIdentityId,
    pairing.pairingGeneration,
  ]),
);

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
    await mongoose.connect(mongo.getUri());
    models = createModels(mongoose);
    methods = createMethods(mongoose);
    store = createRestoreBindingStore(mongoose, { verifyRunDrain: drained });
    peer = createRestoreBindingStore(mongoose, { verifyRunDrain: drained });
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

  const drained = async (grant: RestoreRunGrant) => ({ state: 'drained', grant }) as const;

  function route(admission: RestoreRunAdmission, currentPairing = pairingId) {
    return resolveRestoreBindingRun({
      admission,
      environments,
      getAppConfig: async () => config,
      pairingIsCurrent: async (current, lane) =>
        current.user === user && current.tenantId === tenantId && lane.pairing === currentPairing,
    });
  }

  async function run(scope: RestoreBindingRequest['scope'], pairing?: string) {
    const row = await models.Conversation.findById(scope.row)
      .select(
        '+codeEnvironmentRevision +codeAttachmentEpoch +codeRestoredLane +codeRestoreEvidencePin',
      )
      .lean();
    const claim = await admitRestoreBindingRun({
      store,
      scope,
      observation: row,
      original: originalLane(scope.conversationId),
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
      pairing: pairingId,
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
    const nonce = randomBytes(32).toString('hex');
    const pin = hash(`fixture replacement observation ${nonce}`);
    function seal(
      grant: RestoreBindingGrant,
      edit?: (join: (string | number)[]) => void,
      digest = pin,
    ) {
      const { request } = grant;
      const join = [
        nonce,
        restoreBindingFingerprint(request),
        hash(grant.token),
        (request.expected.epoch ?? 0) + 1,
        request.scope.user,
        request.scope.tenantId,
        request.intent.key,
        request.expected.lane.pairing,
        pairing.checkoutIncarnation,
        request.selection.workspaceId,
        request.intent.selector,
      ];
      edit?.(join);
      const payload = Buffer.from(
        JSON.stringify(['librechat/code-api/restore-binding-evidence/v1', join, digest]),
      );
      return { digest, signature: sign(null, payload, keys.privateKey) };
    }
    const verifier: { envelope: RestoreEvidenceEnvelope | null; current: RestorePairing | null } = {
      envelope: null,
      current: pairing,
    };
    const approval = Symbol('owner approval');
    const verify = async (grant: RestoreBindingGrant) =>
      verifier.envelope == null
        ? null
        : verifyRestoreBindingEvidence({
            key: keys.publicKey,
            nonce,
            pairing: verifier.current,
            envelope: verifier.envelope,
            grant,
          });
    const api = createRestoreBinding({
      store,
      authorize: async (context: symbol, candidate) =>
        context === approval && candidate.intent.authority === request.intent.authority,
      verify: (_context, grant) => verify(grant),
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
          '+codeAttachmentEpoch +codeRestoredLane +codeRestoreGrant +codeRestoreCommit +codeRestoreEvidencePin +codeEnvironmentRevision +codeRunGrant +laneGit',
        )
        .lean();
    return {
      scope,
      request,
      execution,
      original,
      verifier,
      verify,
      seal,
      api,
      reserve,
      replace,
      isCommitted,
      row,
    };
  }

  it('consumes exact evidence once, fences old lane reports and routes the next run through normal capabilities', () =>
    owner(async () => {
      const { scope, request, reserve, replace, seal, verifier, row, original } = await seed();
      const grant = await reserve();
      verifier.envelope = seal(grant);
      await expect(replace(grant)).resolves.toEqual({ ok: true });
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'conflict' } });
      const after = await row();
      expect(after?.codeRestoreGrant).toBeUndefined();
      expect(after?.laneGit).toBeUndefined();
      expect(after?.codeAttachmentEpoch).toBe(1);
      expect(after?.codeRestoreCommit).toMatch(/^[a-f0-9]{64}$/);
      expect(after?.codeRestoreEvidencePin).toBe(verifier.envelope.digest);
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

  it('reconciles a lost replacement reply only with the exact authenticated pin', () =>
    owner(async () => {
      const { scope, api, reserve, replace, isCommitted, seal, verifier, row } = await seed();
      const grant = await reserve();
      const envelope = seal(grant);
      await expect(isCommitted(grant)).resolves.toBe(false);
      verifier.envelope = envelope;
      const commit = store.replace.bind(store);
      const reply = jest
        .spyOn(store, 'replace')
        .mockImplementationOnce(async (candidate, evidence) => {
          expect(await commit(candidate, evidence)).toBe(true);
          throw Error('connection lost after commit');
        });
      try {
        await expect(replace(grant)).rejects.toThrow('connection lost after commit');
      } finally {
        reply.mockRestore();
      }
      const before = await row();
      expect(before?.codeRestoreEvidencePin).toBe(envelope.digest);
      verifier.envelope = null;
      await expect(isCommitted(grant)).resolves.toBe(false);
      verifier.envelope = seal(grant, undefined, hash('another signed pin'));
      await expect(isCommitted(grant)).resolves.toBe(false);
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'conflict' } });
      verifier.envelope = envelope;
      await expect(api.isCommitted(Symbol(), grant)).resolves.toBe(false);
      await expect(
        owner(() => isCommitted(grant), { userId: user, tenantId: 'other' }),
      ).resolves.toBe(false);
      await expect(isCommitted({ ...grant, token: randomUUID() })).resolves.toBe(false);
      await expect(isCommitted(grant)).resolves.toBe(true);
      expect(await row()).toEqual(before);
      expect(await methods.getConvo(user, scope.conversationId)).not.toHaveProperty(
        'codeRestoreEvidencePin',
      );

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
      const after = await row();
      expect(after?.codeRestoreCommit).toBeUndefined();
      expect(after?.codeRestoreEvidencePin).toBeUndefined();
    }));

  it('rejects tampered signed joins, stale pairing, and cross-grant replay without changing the held row', () =>
    owner(async () => {
      const { reserve, replace, seal, verifier, row } = await seed();
      const grant = await reserve();
      const envelope = seal(grant);
      const before = await row();
      for (const field of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
        verifier.envelope = seal(grant, (join) => {
          join[field] = 'different';
        });
        await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'unverified' } });
      }
      for (const candidate of [
        { ...envelope, digest: hash('changed replacement') },
        seal(grant, undefined, 'A'.repeat(64)),
        { ...envelope, signature: Buffer.alloc(64) },
      ]) {
        verifier.envelope = candidate;
        await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'unverified' } });
      }
      verifier.envelope = envelope;
      for (const current of [
        null,
        { ...pairing, pairingGeneration: 1 },
        { ...pairing, checkoutIncarnation: 'successor' },
      ]) {
        verifier.current = current;
        await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'unverified' } });
      }
      verifier.current = pairing;
      await expect(replace({ ...grant, token: randomUUID() })).resolves.toMatchObject({
        error: { code: 'unverified' },
      });
      expect(await row()).toEqual(before);
      await expect(replace(grant)).resolves.toEqual({ ok: true });
      const after = await row();
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'conflict' } });
      expect(await row()).toEqual(after);
    }));

  it('does not attempt replacement when authorization is revoked during evidence verification', () =>
    owner(async () => {
      const { reserve, replace, seal, verifier, verify, row } = await seed();
      const grant = await reserve();
      verifier.envelope = seal(grant);
      const before = await row();
      let authorized = true;
      const replacement = createRestoreBinding({
        store,
        authorize: async () => authorized,
        verify: async (_context, candidate) => {
          const evidence = await verify(candidate);
          expect(evidence).not.toBeNull();
          authorized = false;
          return evidence;
        },
      });
      const cas = jest.spyOn(store, 'replace');
      try {
        await expect(replacement.replace(null, grant)).resolves.toEqual({
          ok: false,
          error: { code: 'unverified' },
        });
        expect(cas).not.toHaveBeenCalled();
        expect(await row()).toEqual(before);
      } finally {
        cas.mockRestore();
      }
      await expect(replace(grant)).resolves.toEqual({ ok: true });
    }));

  it('denies a matching grant-only verifier and a legacy row with only a grant commit', () =>
    owner(async () => {
      const { scope, reserve, replace, isCommitted, seal, verifier, row } = await seed();
      const grant = await reserve();
      const before = await row();
      const legacy = createRestoreBinding({
        store,
        authorize: async () => true,
        // Simulate an untyped legacy adapter at runtime; the typed port also rejects this shape.
        // @ts-expect-error A bare grant is not authenticated evidence.
        verify: async () => grant,
      });
      await expect(legacy.replace(null, grant)).resolves.toMatchObject({
        error: { code: 'unverified' },
      });
      expect(await row()).toEqual(before);
      verifier.envelope = seal(grant);
      await expect(replace(grant)).resolves.toEqual({ ok: true });
      await models.Conversation.updateOne(
        { _id: scope.row },
        { $unset: { codeRestoreEvidencePin: 1 } },
      );
      const committed = await row();
      if (!committed?.codeRestoreCommit) throw Error('Missing legacy commit');
      await expect(isCommitted(grant)).resolves.toBe(false);
      const input = {
        scope,
        selection,
        executionId: randomUUID(),
        expected: {
          lane: grant.request.target,
          revision: committed.codeEnvironmentRevision ?? null,
          epoch: committed.codeAttachmentEpoch ?? null,
        },
      };
      await expect(peer.claimRun(input)).resolves.toBeNull();
      await expect(
        peer.claimRun({
          ...input,
          expected: { ...input.expected, evidencePin: committed.codeRestoreCommit },
        }),
      ).resolves.toBeNull();
      expect(await row()).toEqual(committed);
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
      const { scope, replace, reserve, seal, verifier } = await seed();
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
      verifier.envelope = seal(receipt);
      await expect(replace(grant)).resolves.toMatchObject({ error: { code: 'unverified' } });
      await expect(run(scope)).resolves.toBeNull();
    }),
  );

  it('rejects wrong owner/tenant, old incarnation, and exact evidence for a nonexistent conversation', () =>
    owner(async () => {
      const { scope, request, reserve, replace, seal, verifier, api } = await seed();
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
      verifier.envelope = seal(grant);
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
      verifier.envelope = seal(absent);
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
      const { scope, request, execution, reserve, replace, seal, verifier, row } = await seed();
      const grant = await reserve();
      verifier.envelope = seal(grant);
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

  async function restored() {
    const { execution, request, reserve, seal, verifier, replace, row } = await seed();
    const grant = await reserve();
    verifier.envelope = seal(grant);
    await expect(replace(grant)).resolves.toEqual({ ok: true });
    const binding = await row();
    if (!binding?.codeRestoreEvidencePin) throw Error('Missing committed restore');
    const input: RestoreRunRequest = {
      ...execution,
      expected: {
        revision: binding.codeEnvironmentRevision ?? null,
        epoch: binding.codeAttachmentEpoch ?? null,
        lane: request.target,
        evidencePin: binding.codeRestoreEvidencePin,
      },
    };
    return { input, row };
  }

  it('denies a restored claim without a drain verifier and leaves the row unchanged', () =>
    owner(async () => {
      const { input, row } = await restored();
      const before = await row();
      const unconfigured = createRestoreBindingStore(mongoose);
      await expect(unconfigured.claimRun(input)).resolves.toBeNull();
      expect(await row()).toEqual(before);
      await expect(store.claimRun(input)).resolves.not.toBeNull();
    }));

  it.each([
    'expiredAt',
    'retentionDeadline',
    'isTemporary',
    'isArchived',
    'subagentThread',
  ] as const)(
    'rejects both original claims and a held restore replacement when %s makes the row ineligible',
    (field) =>
      owner(async () => {
        const { scope, request, execution, reserve, seal, verifier, replace, isCommitted, row } =
          await seed();
        const date = new Date(Date.now() + 60 * 60_000);
        const values = {
          expiredAt: date,
          retentionDeadline: date,
          isTemporary: true,
          isArchived: true,
          subagentThread: {
            rootConversationId: randomUUID(),
            parentConversationId: randomUUID(),
            parentMessageId: randomUUID(),
            parentToolCallId: randomUUID(),
            subagentType: 'fixture',
            subagentKind: 'agent',
            depth: 1,
          },
        };
        const filter = { _id: scope.row };
        const mark = () =>
          models.Conversation.updateOne(filter, { $set: { [field]: values[field] } });
        await mark();
        const before = await row();
        await expect(store.claimRun(execution)).resolves.toBeNull();
        await expect(store.reserve(request)).resolves.toBeNull();
        expect(await row()).toEqual(before);

        await models.Conversation.updateOne(filter, { $unset: { [field]: 1 } });
        const grant = await reserve();
        verifier.envelope = seal(grant);
        await mark();
        const held = await row();
        expect(held?.codeRestoreGrant?.token).toBe(grant.token);
        await expect(replace(grant)).resolves.toEqual({ ok: false, error: { code: 'conflict' } });
        await expect(isCommitted(grant)).resolves.toBe(false);
        expect(await row()).toEqual(held);
      }),
  );

  it.each(['expiredAt', 'retentionDeadline'] as const)(
    'keeps exact commit reconciliation and drained cleanup distinct from admission after %s is set',
    (field) =>
      owner(async () => {
        const { scope, execution, request, reserve, seal, verifier, replace, isCommitted, row } =
          await seed();
        const filter = { _id: scope.row };
        await models.Conversation.updateOne(filter, {
          $set: { expiredAt: null, retentionDeadline: null, isTemporary: null, isArchived: null },
        });
        const grant = await reserve();
        verifier.envelope = seal(grant);
        await expect(replace(grant)).resolves.toEqual({ ok: true });
        const binding = await row();
        const input: RestoreRunRequest = {
          ...execution,
          expected: {
            revision: binding?.codeEnvironmentRevision ?? null,
            epoch: binding?.codeAttachmentEpoch ?? null,
            lane: request.target,
            evidencePin: binding?.codeRestoreEvidencePin,
          },
        };
        const claim = await store.claimRun(input);
        if (claim == null) throw Error('Explicit null defaults should admit the run');

        await models.Conversation.updateOne(filter, {
          $set: { [field]: new Date(Date.now() + 60 * 60_000), isTemporary: false },
        });
        await expect(isCommitted(grant)).resolves.toBe(true);
        await expect(peer.releaseRun({ ...claim.grant, token: randomUUID() })).resolves.toBe(false);
        expect((await row())?.codeRunGrant?.token).toBe(claim.grant.token);
        await expect(peer.releaseRun(claim.grant)).resolves.toBe(true);
        const released = await row();
        expect(released?.codeRunGrant).toBeUndefined();
        await expect(
          peer.claimRun({
            ...input,
            expected: { ...input.expected, revision: released?.codeEnvironmentRevision ?? null },
            executionId: randomUUID(),
          }),
        ).resolves.toBeNull();
        expect(await row()).toEqual(released);
      }),
  );

  it('rejects same-primary edits at a restored epoch and clears restore state only after a drained detach', () =>
    owner(async () => {
      const { input, row } = await restored();
      const { scope } = input;
      const decision = async () => {
        const expected = await methods.getConvoCodeEnvironmentDecision(user, scope.conversationId);
        if (!expected) throw Error('Missing binding snapshot');
        return expected;
      };
      const before = await row();
      const expected = await decision();
      for (const codeWorkspaces of [
        [{ ...selection, additionalWorkspaceIds: ['secondary'] }],
        [selection],
      ]) {
        await expect(
          methods.replaceConvoCodeEnvironmentDecision({
            ...scope,
            expected,
            codeEnvironmentMode: 'attached',
            codeWorkspaces,
          }),
        ).resolves.toBeNull();
        expect(await row()).toEqual(before);
      }

      const claim = await store.claimRun(input);
      if (!claim) throw Error('Missing restored run claim');
      const routed = await route(claim);
      expect(routed.codeWorkspace?.workspaceInstanceId).toBe(input.expected.lane.incarnation);
      const detach = async () =>
        methods.replaceConvoCodeEnvironmentDecision({
          ...scope,
          expected: await decision(),
          codeEnvironmentMode: 'without_attached',
        });
      const held = await row();
      expect(held?.codeRunGrant?.token).toBe(claim.grant.token);
      await expect(detach()).resolves.toBeNull();
      expect(await row()).toEqual(held);
      await expect(peer.releaseRun(claim.grant)).resolves.toBe(true);
      await expect(detach()).resolves.not.toBeNull();
      const detached = await row();
      expect(detached?.codeEnvironmentMode).toBe('without_attached');
      expect(detached?.codeAttachmentEpoch).toBe((input.expected.epoch ?? 0) + 1);
      expect(detached?.codeRestoredLane).toBeUndefined();
      expect(detached?.codeRestoreEvidencePin).toBeUndefined();
      expect(detached?.codeRestoreCommit).toBeUndefined();
      await expect(run(scope)).resolves.toBeNull();
    }));

  it('returns the exact evidence pin only on the winning restored run claim', () =>
    owner(async () => {
      const { input, row } = await restored();
      const [a, b] = await Promise.all([store.claimRun(input), peer.claimRun(input)]);
      expect(Number(a != null) + Number(b != null)).toBe(1);
      const claim = a ?? b;
      if (!claim) throw Error('Missing dark run claim');
      const held = await row();
      expect(held?.codeRunGrant?.token).toBe(claim.grant.token);
      expect(claim).not.toHaveProperty('restored');
      expect(claim.binding).not.toHaveProperty('codeRestoreCommit');
      expect(claim.binding.codeRestoreEvidencePin).toBe(input.expected.evidencePin);
      expect(claim.binding.codeAttachmentEpoch).toBe(1);
      expect(claim.grant.request).toEqual(input);
      await expect(
        route({
          ...claim,
          binding: { ...claim.binding, codeRestoreEvidencePin: hash('other observation') },
        }),
      ).rejects.toMatchObject({ reason: 'invalid' });
      const { user, conversationId } = input.scope;
      await expect(
        methods.readAdmittedConvoCodeEnvironmentDecision(user, conversationId),
      ).resolves.toEqual({
        conversationId,
        legacyAdmissionBlocked: true,
      });
      expect(await row()).toEqual(held);
      expect(claim.binding.codeEnvironmentRevision).toBe(4);
      const { evidencePin: _pin, ...expected } = input.expected;
      await expect(
        peer.releaseRun({ ...claim.grant, request: { ...input, expected } }),
      ).resolves.toBe(false);
      await expect(peer.releaseRun(claim.grant)).resolves.toBe(true);
      await expect(peer.claimRun(input)).resolves.toBeNull();
      const legacy = await peer.claimRun({ ...input, expected: { ...expected, revision: 4 } });
      expect(legacy).toBeNull();
    }));

  it('rejects wrong or stale restored scope, retention, and exhausted serials without a holder', () =>
    owner(async () => {
      const { input, row } = await restored();
      const { scope, expected } = input;
      const before = await row();
      for (const candidate of [
        { ...input, scope: { ...scope, row: '0'.repeat(24) } },
        { ...input, selection: { ...selection, workspaceId: 'other-checkout' } },
        { ...input, expected: { ...expected, evidencePin: '0'.repeat(64) } },
        { ...input, expected: { ...expected, evidencePin: '' } },
        { ...input, expected: { ...expected, epoch: 2 } },
        { ...input, expected: { ...expected, revision: 2 } },
        { ...input, expected: { ...expected, revision: null } },
        { ...input, expected: { ...expected, lane: originalLane(scope.conversationId) } },
        { ...input, expected: { ...expected, lane: { ...expected.lane, pairing: 'other' } } },
      ]) {
        await expect(peer.claimRun(candidate)).resolves.toBeNull();
      }
      await expect(
        owner(() => peer.claimRun(input), { userId: 'other', tenantId }),
      ).resolves.toBeNull();
      await expect(
        owner(() => peer.claimRun(input), { userId: user, tenantId: 'other' }),
      ).resolves.toBeNull();
      expect(await row()).toEqual(before);
      const revision = Number.MAX_SAFE_INTEGER - 1;
      for (const patch of [
        { expiredAt: new Date(Date.now() + 60_000) },
        { isTemporary: true },
        { isArchived: true },
        { codeEnvironmentRevision: revision },
      ]) {
        await models.Conversation.updateOne({ _id: scope.row }, { $set: patch });
        const candidate =
          'codeEnvironmentRevision' in patch
            ? { ...input, expected: { ...expected, revision } }
            : input;
        await expect(peer.claimRun(candidate)).resolves.toBeNull();
        expect((await row())?.codeRunGrant).toBeUndefined();
        await models.Conversation.updateOne(
          { _id: scope.row },
          { $unset: { expiredAt: 1 }, $set: { isTemporary: false, isArchived: false } },
        );
      }
    }));

  it('rejects a stale projection after the stored pairing or evidence pin changes', () =>
    owner(async () => {
      const { input, row } = await restored();
      const { scope, expected } = input;
      for (const [field, stale, original] of [
        ['codeRestoredLane.pairing', 'successor-pairing', expected.lane.pairing],
        ['codeRestoreEvidencePin', '0'.repeat(64), expected.evidencePin],
      ] as const) {
        await models.Conversation.updateOne({ _id: scope.row }, { $set: { [field]: stale } });
        const before = await row();
        await expect(peer.claimRun(input)).resolves.toBeNull();
        expect(await row()).toEqual(before);
        await models.Conversation.updateOne({ _id: scope.row }, { $set: { [field]: original } });
      }
      // This tests the persisted pairing identifier, not revocation in the live pairing store.
      const claim = await peer.claimRun(input);
      expect(claim?.binding.codeEnvironmentRevision).toBe(4);
      expect(claim).not.toHaveProperty('restored');
    }));

  it('does not reconstruct a restored witness when the majority claim reply is lost', () =>
    owner(async () => {
      const { input, row } = await restored();
      const claim = store.claimRun.bind(store);
      jest.spyOn(store, 'claimRun').mockImplementationOnce(async (candidate) => {
        const winner = await claim(candidate);
        expect(winner?.binding.codeEnvironmentRevision).toBe(4);
        expect(winner).not.toHaveProperty('restored');
        throw Error('lost restored claim reply');
      });
      await expect(store.claimRun(input)).rejects.toThrow('lost restored claim reply');
      const held = await row();
      expect(held?.codeRunGrant?.token).toBeDefined();
      await expect(peer.claimRun(input)).resolves.toBeNull();
      await expect(
        peer.claimRun({ ...input, expected: { ...input.expected, revision: 4 } }),
      ).resolves.toBeNull();
      expect(await row()).toEqual(held);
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

  it('only compare-releases the exact drained holder, despite a denied legacy read and late cleanup', () =>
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
      await expect(
        methods.readAdmittedConvoCodeEnvironmentDecision(user, scope.conversationId),
      ).resolves.toEqual({
        conversationId: scope.conversationId,
        legacyAdmissionBlocked: true,
      });
      expect((await row())?.codeEnvironmentRevision).toBe(2);
      await expect(peer.releaseRun(grant)).resolves.toBe(true);
      const successor = await peer.claimRun({
        ...execution,
        executionId: randomUUID(),
        expected: { ...execution.expected, revision: 2 },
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
        codeEnvironmentRevision: execution.expected.revision,
      });
      await expect(peer.claimRun(execution)).resolves.toBeNull();
      await expect(peer.reserve(request)).resolves.toBeNull();
    }));

  it('rejects exact but unreserved evidence and invalidates a restored route after a normal detach', () =>
    owner(async () => {
      const { scope, request, reserve, replace, seal, verifier, row } = await seed();
      const grant = await reserve();
      const unreserved = {
        ...grant,
        request: { ...request, target: { ...request.target, incarnation: 'e'.repeat(64) } },
      };
      verifier.envelope = seal(unreserved);
      await expect(replace(unreserved)).resolves.toMatchObject({ error: { code: 'conflict' } });
      verifier.envelope = seal(grant);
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
      const { scope, request, reserve, replace, seal, verifier, row } = await seed();
      const grant = await reserve();
      await methods.bulkSaveConvos([
        {
          ...scope,
          title: 'Imported',
          'codeRestoreGrant.token': randomUUID(),
          codeRestoreCommit: 'forged',
          codeRestoreEvidencePin: 'a'.repeat(64),
          codeRestoredLane: { ...request.target, environmentId: selection.environmentId },
        },
      ]);
      const before = await row();
      expect(before?.codeRestoreGrant?.token).toBe(grant.token);
      expect(before?.codeRestoredLane).toBeUndefined();
      expect(before?.codeRestoreCommit).toBeUndefined();
      expect(before?.codeRestoreEvidencePin).toBeUndefined();
      verifier.envelope = seal(grant);
      await expect(replace(grant)).resolves.toEqual({ ok: true });
    }));

  it('denies legacy reads without invalidating a held restore’s commit revision', () =>
    owner(async () => {
      const { scope, reserve, replace, seal, verifier } = await seed();
      const grant = await reserve();
      verifier.envelope = seal(grant);
      await expect(
        methods.getConvo(user, scope.conversationId, { runAdmission: true }),
      ).resolves.toMatchObject({ [MANAGED_LANE]: true });
      await expect(
        methods.readAdmittedConvoCodeEnvironmentDecision(user, scope.conversationId),
      ).resolves.toEqual({ conversationId: scope.conversationId, legacyAdmissionBlocked: true });
      await expect(run(scope)).resolves.toBeNull();
      await expect(replace(grant)).resolves.toEqual({ ok: true });
    }));
});
