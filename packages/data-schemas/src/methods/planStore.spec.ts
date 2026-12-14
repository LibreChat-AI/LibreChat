import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type { StoreResult, MissionPlanInput, PersonaCardCreateInput } from '~/types/planStore';
import { createPlanStoreMethods } from './planStore';
import { createModels } from '~/models';

const scope = { tenantId: 'aslan', ownerId: 'user-a' };
const other = { tenantId: 'aslan', ownerId: 'user-b' };

function value<T>(result: StoreResult<T>): T {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.error));
  }
  return result.value;
}

function error<T>(result: StoreResult<T>) {
  if (result.ok) {
    throw new Error('Expected an error result');
  }
  return result.error;
}

function mission(overrides: Partial<MissionPlanInput> = {}): MissionPlanInput {
  return {
    title: 'GPU safety',
    endGoal: 'Warn first-time GPU buyers',
    contentMarkdown: '# Mission Plan\n\nReduce GPU scams.',
    ...overrides,
  };
}

function card(overrides: Partial<PersonaCardCreateInput> = {}): PersonaCardCreateInput {
  return {
    handle: 'maya',
    name: 'Maya',
    age: 29,
    occupation: 'IT technician',
    location: 'Tacoma',
    interests: ['budget PCs'],
    avoids: ['politics'],
    engagement_archetype: 'commenter',
    active_hours: 'weekday evenings',
    vibe: 'patient',
    details: 'Repairs older desktops.',
    verification: {
      status: 'uncorroborated',
      evidence: [],
      assumptions: ['Fictional design choice.'],
    },
    ...overrides,
  };
}

function corroborated(cardOverrides: Partial<PersonaCardCreateInput> = {}): PersonaCardCreateInput {
  return card({
    verification: {
      status: 'corroborated',
      evidence: [{ claim: 'Plausible role.', sources: ['https://example.com/jobs'] }],
      assumptions: [],
    },
    ...cardOverrides,
  });
}

describe('planStore', () => {
  let mongod: MongoMemoryServer;
  let store: ReturnType<typeof createPlanStoreMethods>;

  beforeAll(async () => {
    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    store = createPlanStoreMethods(mongoose);
    createModels(mongoose);
    await Promise.all([
      mongoose.models.MissionPlan.createIndexes(),
      mongoose.models.PersonaCard.createIndexes(),
    ]);
  });

  afterEach(async () => {
    await mongoose.models.MissionPlan.deleteMany({});
    await mongoose.models.PersonaCard.deleteMany({});
  });

  afterAll(async () => {
    await mongoose.disconnect();
    await mongod.stop();
  });

  async function seedMission(overrides: Partial<MissionPlanInput> = {}) {
    return value(await store.createMissionPlan(scope, mission(overrides)));
  }

  async function seedCards(missionPlanId: string, cards: PersonaCardCreateInput[] = [card()]) {
    return value(await store.createPersonaCards(scope, missionPlanId, cards));
  }

  describe('createMissionPlan', () => {
    it('creates a draft with version 1', async () => {
      const created = await seedMission();
      expect(created).toMatchObject({
        title: 'GPU safety',
        status: 'draft',
        version: 1,
        deletedAt: null,
      });
      expect(created.missionPlanId).toMatch(/[0-9a-f-]{36}/);
    });

    it('rejects missing required fields and artifact references', async () => {
      expect(error(await store.createMissionPlan(scope, mission({ title: '' }))).code).toBe(
        'validation_failed',
      );
      for (const contentMarkdown of [
        '# Plan^artifact/mission-plan.md',
        '# Plan^file:artifact/mission-plan.md',
        'artifact/mission-plan.md',
      ]) {
        const result = error(await store.createMissionPlan(scope, mission({ contentMarkdown })));
        expect(result).toMatchObject({ code: 'validation_failed', path: 'contentMarkdown' });
      }
    });

    it('is idempotent and detects conflicting reuse', async () => {
      const input = { ...mission(), idempotencyKey: 'create-1' };
      const first = await seedMission(input);
      const second = await seedMission(input);
      expect(second.missionPlanId).toBe(first.missionPlanId);
      expect(await mongoose.models.MissionPlan.countDocuments()).toBe(1);

      const conflict = await store.createMissionPlan(scope, { ...input, title: 'Changed' });
      expect(error(conflict).code).toBe('idempotency_conflict');
    });

    it('allows multiple plans without idempotency keys', async () => {
      await seedMission();
      await seedMission({ title: 'Another plan' });
      expect(await mongoose.models.MissionPlan.countDocuments()).toBe(2);
    });
  });

  describe('getMissionPlan', () => {
    it('includes active linked cards on request and excludes deleted cards', async () => {
      const plan = await seedMission();
      const [first, second] = await seedCards(plan.missionPlanId, [
        card(),
        card({ handle: 'theo', name: 'Theo' }),
      ]);
      await store.deletePersonaCard(scope, second.personaId, 1);

      const withoutCards = value(await store.getMissionPlan(scope, plan.missionPlanId));
      expect(withoutCards.cards).toBeUndefined();
      const withCards = value(await store.getMissionPlan(scope, plan.missionPlanId, true));
      expect(withCards.cards).toHaveLength(1);
      expect(withCards.cards?.[0].personaId).toBe(first.personaId);
    });

    it('returns not_found for unknown or other-owner plans', async () => {
      const plan = await seedMission();
      expect(error(await store.getMissionPlan(scope, 'missing')).code).toBe('not_found');
      expect(error(await store.getMissionPlan(other, plan.missionPlanId)).code).toBe('not_found');
    });
  });

  describe('listMissionPlans', () => {
    it('filters by status/title and excludes other owners and deleted plans', async () => {
      const visible = await seedMission({ title: 'GPU safety', status: 'approved' });
      await seedMission({ title: 'Other topic', status: 'draft' });
      await seedMission({ title: 'Hidden', status: 'draft' }).then((plan) =>
        store.deleteMissionPlan(scope, plan.missionPlanId, 1),
      );
      await store.createMissionPlan(other, mission({ title: 'GPU safety' }));

      const approved = value(await store.listMissionPlans(scope, { status: 'approved' }));
      expect(approved.items.map((plan) => plan.missionPlanId)).toEqual([visible.missionPlanId]);
      const titled = value(await store.listMissionPlans(scope, { titleContains: 'gpu' }));
      expect(titled.items).toHaveLength(1);
    });

    it('paginates deterministically', async () => {
      await seedMission({ title: 'one' });
      await seedMission({ title: 'two' });
      const first = value(await store.listMissionPlans(scope, { limit: 1 }));
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).not.toBeNull();
      const second = value(
        await store.listMissionPlans(scope, { limit: 1, cursor: first.nextCursor! }),
      );
      expect(second.items).toHaveLength(1);
      expect(second.items[0].missionPlanId).not.toBe(first.items[0].missionPlanId);
    });

    it('rejects invalid pagination', async () => {
      expect(error(await store.listMissionPlans(scope, { limit: 0 })).code).toBe(
        'validation_failed',
      );
      expect(error(await store.listMissionPlans(scope, { cursor: 'bad' })).code).toBe(
        'validation_failed',
      );
    });
  });

  describe('updateMissionPlan', () => {
    it('updates only supplied fields and preserves a no-op version', async () => {
      const plan = await seedMission();
      const unchanged = value(await store.updateMissionPlan(scope, plan.missionPlanId, 1, {}));
      expect(unchanged.version).toBe(1);

      const updated = value(
        await store.updateMissionPlan(scope, plan.missionPlanId, 1, { title: 'Updated' }),
      );
      expect(updated).toMatchObject({ title: 'Updated', endGoal: plan.endGoal, version: 2 });
    });

    it('rejects stale versions and invalid fields', async () => {
      const plan = await seedMission();
      expect(
        error(await store.updateMissionPlan(scope, plan.missionPlanId, 99, { title: 'new' })).code,
      ).toBe('version_conflict');
      expect(
        error(await store.updateMissionPlan(scope, plan.missionPlanId, 1, { title: '' })).code,
      ).toBe('validation_failed');
    });
  });

  describe('deleteMissionPlan', () => {
    it('blocks linked cards and allows deletion after cards are removed', async () => {
      const plan = await seedMission();
      const [linked] = await seedCards(plan.missionPlanId);
      expect(error(await store.deleteMissionPlan(scope, plan.missionPlanId, 1)).code).toBe(
        'linked_records',
      );

      await store.deletePersonaCard(scope, linked.personaId, 1);
      const deleted = value(await store.deleteMissionPlan(scope, plan.missionPlanId, 1));
      expect(deleted.deletedAt).not.toBeNull();
      expect(error(await store.getMissionPlan(scope, plan.missionPlanId)).code).toBe('not_found');
    });

    it('rejects stale versions', async () => {
      const plan = await seedMission();
      expect(error(await store.deleteMissionPlan(scope, plan.missionPlanId, 99)).code).toBe(
        'version_conflict',
      );
    });
  });

  describe('createPersonaCards', () => {
    it('creates linked cards with generated IDs', async () => {
      const plan = await seedMission();
      const created = await seedCards(plan.missionPlanId, [
        card(),
        card({ handle: 'theo', name: 'Theo' }),
      ]);
      expect(created).toHaveLength(2);
      expect(new Set(created.map((item) => item.personaId)).size).toBe(2);
      expect(created.every((item) => /^[0-9a-f-]{36}$/.test(item.personaId))).toBe(true);
      expect(
        created.every((item) => item.missionPlanId === plan.missionPlanId && item.version === 1),
      ).toBe(true);
    });

    it('persists a supplied provisioning-safe persona ID', async () => {
      const plan = await seedMission();
      const [created] = await seedCards(plan.missionPlanId, [
        card({ personaId: 'id_Maya.primary-01' }),
      ]);

      expect(created.personaId).toBe('id_Maya.primary-01');
      expect(value(await store.getPersonaCard(scope, 'id_Maya.primary-01')).handle).toBe('maya');
    });

    it('replays supplied IDs idempotently and rejects a changed ID', async () => {
      const plan = await seedMission();
      const input = card({ personaId: 'id_maya.canonical' });
      const first = value(
        await store.createPersonaCards(scope, plan.missionPlanId, [input], 'identified-batch'),
      );
      const replay = value(
        await store.createPersonaCards(scope, plan.missionPlanId, [input], 'identified-batch'),
      );

      expect(replay).toEqual(first);
      expect(await mongoose.models.PersonaCard.countDocuments()).toBe(1);
      const conflict = await store.createPersonaCards(
        scope,
        plan.missionPlanId,
        [card({ personaId: 'id_maya.replacement' })],
        'identified-batch',
      );
      expect(error(conflict)).toMatchObject({
        code: 'idempotency_conflict',
        path: 'idempotencyKey',
      });
      expect(await mongoose.models.PersonaCard.countDocuments()).toBe(1);
    });

    it('rejects invalid and duplicate supplied persona IDs', async () => {
      const plan = await seedMission();
      for (const personaId of ['', 'a'.repeat(201), 'id with spaces', 'id/with/slashes', 'id-é']) {
        const result = await store.createPersonaCards(scope, plan.missionPlanId, [
          card({ personaId }),
        ]);
        expect(error(result)).toMatchObject({ code: 'validation_failed', path: 'personaId' });
      }

      const duplicate = await store.createPersonaCards(scope, plan.missionPlanId, [
        card({ personaId: 'id_shared' }),
        card({ handle: 'theo', personaId: 'id_shared' }),
      ]);
      expect(error(duplicate)).toMatchObject({
        code: 'validation_failed',
        path: 'cards.personaId',
      });
      expect(await mongoose.models.PersonaCard.countDocuments()).toBe(0);
    });

    it('rejects duplicate handles, invalid ages, and missing evidence', async () => {
      const plan = await seedMission();
      expect(
        error(await store.createPersonaCards(scope, plan.missionPlanId, [card(), card()])).code,
      ).toBe('duplicate_handle');
      expect(
        error(await store.createPersonaCards(scope, plan.missionPlanId, [card({ age: 29.5 })]))
          .code,
      ).toBe('validation_failed');
      expect(
        error(
          await store.createPersonaCards(scope, plan.missionPlanId, [
            card({ verification: { status: 'corroborated', evidence: [], assumptions: [] } }),
          ]),
        ).code,
      ).toBe('missing_evidence');
    });

    it('allows uncorroborated choices and corroborated sources', async () => {
      const plan = await seedMission();
      const created = await seedCards(plan.missionPlanId, [
        card(),
        corroborated({ handle: 'theo' }),
      ]);
      expect(created[0].verification.status).toBe('uncorroborated');
      expect(created[1].verification.evidence[0].sources).toEqual(['https://example.com/jobs']);
    });

    it('is idempotent and detects conflicting reuse', async () => {
      const plan = await seedMission();
      const first = value(
        await store.createPersonaCards(scope, plan.missionPlanId, [card()], 'batch-1'),
      );
      const second = value(
        await store.createPersonaCards(scope, plan.missionPlanId, [card()], 'batch-1'),
      );
      expect(second).toHaveLength(1);
      expect(second[0].personaId).toBe(first[0].personaId);
      const repeated = value(
        await store.createPersonaCards(scope, plan.missionPlanId, [card()], 'batch-1'),
      );
      expect(repeated[0].personaId).toBe(second[0].personaId);

      const conflict = await store.createPersonaCards(
        scope,
        plan.missionPlanId,
        [card({ name: 'Changed' })],
        'batch-1',
      );
      expect(error(conflict).code).toBe('idempotency_conflict');
    });

    it('allows multiple card batches without idempotency keys', async () => {
      const plan = await seedMission();
      await seedCards(plan.missionPlanId);
      await seedCards(plan.missionPlanId, [card({ handle: 'theo', name: 'Theo' })]);
      expect(await mongoose.models.PersonaCard.countDocuments()).toBe(2);
    });

    it('cleans up a partial batch on insert failure', async () => {
      const plan = await seedMission();
      const model = mongoose.models.PersonaCard;
      const original = model.insertMany;
      jest.spyOn(model, 'insertMany').mockImplementationOnce(async (docs: unknown) => {
        await model.create((docs as Array<Record<string, unknown>>)[0]);
        throw new Error('injected');
      });
      await expect(
        store.createPersonaCards(scope, plan.missionPlanId, [card(), card({ handle: 'theo' })]),
      ).rejects.toThrow('injected');
      expect(await model.countDocuments()).toBe(0);
      model.insertMany = original;
    });
  });

  describe('standalone cards', () => {
    it('persists and retrieves cards without a mission link', async () => {
      const [standalone] = value(
        await store.createPersonaCards(scope, null, [card({ handle: 'standalone-guide' })]),
      );
      expect(standalone.missionPlanId).toBeNull();

      const linkedMission = await seedMission();
      await seedCards(linkedMission.missionPlanId, [card({ handle: 'linked-guide' })]);
      const listed = value(await store.listPersonaCards(scope, undefined, { standalone: true }));
      expect(listed.items.map((item) => item.personaId)).toEqual([standalone.personaId]);
      expect(
        value(await store.getPersonaCard(scope, standalone.personaId)).missionPlanId,
      ).toBeNull();

      const withMission = value(
        await store.getMissionPlan(scope, linkedMission.missionPlanId, true),
      );
      expect((withMission.cards ?? []).map((item) => item.personaId)).not.toContain(
        standalone.personaId,
      );
      expect(
        error(
          await store.listPersonaCards(scope, linkedMission.missionPlanId, {
            standalone: true,
          }),
        ),
      ).toMatchObject({ code: 'validation_failed', path: 'missionPlanId' });
    });
  });

  describe('getPersonaCard and listPersonaCards', () => {
    it('gets by ID and enforces ownership and deletion', async () => {
      const plan = await seedMission();
      const [created] = await seedCards(plan.missionPlanId);
      expect(value(await store.getPersonaCard(scope, created.personaId)).handle).toBe('maya');
      expect(error(await store.getPersonaCard(other, created.personaId)).code).toBe('not_found');
      await store.deletePersonaCard(scope, created.personaId, 1);
      expect(error(await store.getPersonaCard(scope, created.personaId)).code).toBe('not_found');
    });

    it('lists only active linked cards and paginates', async () => {
      const plan = await seedMission();
      const [first, second] = await seedCards(plan.missionPlanId, [
        card(),
        card({ handle: 'theo' }),
      ]);
      await store.deletePersonaCard(scope, second.personaId, 1);
      expect(
        value(await store.listPersonaCards(scope, plan.missionPlanId)).items.map(
          (item) => item.personaId,
        ),
      ).toEqual([first.personaId]);
      expect(error(await store.listPersonaCards(scope, 'missing')).code).toBe('not_found');
    });
  });

  describe('updatePersonaCard', () => {
    it('updates only supplied fields and handles no-ops and versions', async () => {
      const plan = await seedMission();
      const [created] = await seedCards(plan.missionPlanId);
      expect(value(await store.updatePersonaCard(scope, created.personaId, 1, {})).version).toBe(1);
      const updated = value(
        await store.updatePersonaCard(scope, created.personaId, 1, { occupation: 'Teacher' }),
      );
      expect(updated).toMatchObject({
        occupation: 'Teacher',
        location: created.location,
        version: 2,
      });
      expect(
        error(await store.updatePersonaCard(scope, created.personaId, 1, { name: 'new' })).code,
      ).toBe('version_conflict');
    });

    it('enforces handle uniqueness on rename and allows reuse after deletion', async () => {
      const plan = await seedMission();
      const [first, second] = await seedCards(plan.missionPlanId, [
        card(),
        card({ handle: 'theo' }),
      ]);
      expect(
        error(await store.updatePersonaCard(scope, first.personaId, 1, { handle: 'theo' })).code,
      ).toBe('duplicate_handle');
      await store.deletePersonaCard(scope, second.personaId, 1);
      expect(
        value(await store.updatePersonaCard(scope, first.personaId, 1, { handle: 'theo' })).handle,
      ).toBe('theo');
    });
  });

  describe('deletePersonaCard', () => {
    it('soft-deletes only the selected card and rejects stale versions', async () => {
      const plan = await seedMission();
      const [first, second] = await seedCards(plan.missionPlanId, [
        card(),
        card({ handle: 'theo' }),
      ]);
      const deleted = value(await store.deletePersonaCard(scope, first.personaId, 1));
      expect(deleted.deletedAt).not.toBeNull();
      expect(error(await store.deletePersonaCard(scope, first.personaId, 1)).code).toBe(
        'not_found',
      );
      expect(value(await store.getPersonaCard(scope, second.personaId)).handle).toBe('theo');
      expect(error(await store.deleteMissionPlan(scope, plan.missionPlanId, 1)).code).toBe(
        'linked_records',
      );
      await store.deletePersonaCard(scope, second.personaId, 1);
      expect(
        value(await store.deleteMissionPlan(scope, plan.missionPlanId, 1)).deletedAt,
      ).not.toBeNull();
    });
  });
});
