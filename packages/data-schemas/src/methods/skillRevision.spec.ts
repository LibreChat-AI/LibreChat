import { Mongoose, Types } from 'mongoose';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';
import type { CreateSkillSuggestionInput, CreatePendingSkillRevisionInput } from './skillRevision';
import { tenantStorage } from '~/config/tenantContext';
import { createMethods } from './index';
import { createModels } from '~/models';
import logger from '~/config/winston';

logger.silent = true;

const topologies = [
  ['a standalone server', () => MongoMemoryServer.create()],
  ['a replica set', () => MongoMemoryReplSet.create({ replSet: { count: 1 } })],
] as const;

describe.each(topologies)('skill revisions on %s', (_label, start) => {
  const db = new Mongoose();
  let server: { getUri: () => string; stop: () => Promise<unknown> };
  let methods: ReturnType<typeof createMethods>;
  const author = new Types.ObjectId().toString();
  const editor = new Types.ObjectId().toString();
  const newSkillId = () => new Types.ObjectId().toString();
  const count = (filter: Record<string, unknown>) =>
    db.connection.collection('skillrevisions').countDocuments(filter);

  beforeAll(async () => {
    server = await start();
    await db.connect(server.getUri());
    createModels(db);
    await db.models.SkillRevision.init();
    methods = createMethods(db, { removeAllPermissions: async () => undefined });
  }, 60_000);

  afterAll(async () => {
    await db.disconnect();
    await server.stop();
  });

  afterEach(async () => {
    await Promise.all(
      ['SkillRevision', 'Skill', 'SkillDeletion'].map((name) => db.models[name].deleteMany({})),
    );
  });

  function pending(
    skillId: string,
    overrides: Partial<CreatePendingSkillRevisionInput> = {},
  ): CreatePendingSkillRevisionInput {
    return {
      skillId,
      author,
      fromVersion: 1,
      preImage: {
        name: 'demo',
        description: 'A demo skill.',
        body: 'Original body',
        frontmatter: {},
        alwaysApply: false,
      },
      actor: 'agent',
      userId: editor,
      mode: 'review',
      expiresAt: new Date(Date.now() + 86_400_000),
      ...overrides,
    };
  }

  /** A revision whose write happened: pending, then committed under the version it produced. */
  async function committed(
    skillId: string,
    toVersion: number,
    overrides: Partial<CreatePendingSkillRevisionInput> = {},
  ) {
    const { id, attemptId } = await methods.createPendingSkillRevision(
      pending(skillId, { fromVersion: toVersion - 1, ...overrides }),
    );
    expect(await methods.commitSkillRevision({ skillId, attemptId, toVersion })).toBe(true);
    return id;
  }

  it('lists committed revisions newest first without their content, and ignores pending ones', async () => {
    const skillId = newSkillId();
    const older = await committed(skillId, 2, { reason: 'User corrected the tone.' });
    await committed(skillId, 3);
    const inFlight = await methods.createPendingSkillRevision(pending(skillId, { fromVersion: 3 }));

    const list = await methods.listSkillRevisions({ skillId });

    expect(list.map((row) => row.toVersion)).toEqual([3, 2]);
    expect(list[1]).toMatchObject({
      id: older,
      fromVersion: 1,
      reason: 'User corrected the tone.',
    });
    expect(list[1]).not.toHaveProperty('preImage');
    expect(await methods.listSkillRevisions({ skillId, before: 3 })).toHaveLength(1);
    expect(await methods.getSkillRevision({ skillId, revisionId: inFlight.id })).toBeNull();
    expect(await methods.getSkillRevision({ skillId, revisionId: older })).toMatchObject({
      preImage: { name: 'demo', body: 'Original body', frontmatter: {}, alwaysApply: false },
    });
  });

  it("counts a day's automatic edits even past the revisions it keeps", async () => {
    const skillId = newSkillId();
    for (const version of [2, 3, 4]) {
      await committed(skillId, version, { mode: 'automatic', verdict: 'automatic' });
    }
    /** Approved edits, and rows recorded before verdicts existed, are not automatic ones. */
    await committed(skillId, 5, { mode: 'automatic', held: 'tainted', verdict: 'review' });
    await committed(skillId, 6, { mode: 'automatic' });

    expect(await methods.trimSkillRevisions({ skillId, keep: 1 })).toBe(1);
    const since = new Date(Date.now() - 86_400_000);
    expect(await methods.countAutomaticSkillRevisions({ skillId, since })).toBe(3);

    /** An edit still in flight is counted, so a concurrent one past the new version is held. */
    await methods.createPendingSkillRevision(
      pending(skillId, { fromVersion: 6, mode: 'automatic', verdict: 'automatic' }),
    );
    expect(await methods.countAutomaticSkillRevisions({ skillId, since })).toBe(4);
  });

  it('commits one row per version and leaves a settled row alone', async () => {
    const skillId = newSkillId();
    const winner = await methods.createPendingSkillRevision(pending(skillId));
    const loser = await methods.createPendingSkillRevision(pending(skillId, { userId: author }));

    expect(
      await methods.commitSkillRevision({ skillId, attemptId: winner.attemptId, toVersion: 2 }),
    ).toBe(true);
    expect(
      await methods.commitSkillRevision({ skillId, attemptId: loser.attemptId, toVersion: 2 }),
    ).toBe(false);
    await methods.discardSkillRevision({ skillId, attemptId: loser.attemptId });
    await methods.discardSkillRevision({ skillId, attemptId: winner.attemptId });

    const list = await methods.listSkillRevisions({ skillId });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: winner.id, userId: editor });
    expect(await count({ skillId: new Types.ObjectId(skillId) })).toBe(1);
  });

  it('trims committed rows beyond the newest ones and never counts pending rows', async () => {
    const skillId = newSkillId();
    for (const version of [2, 3, 4, 5, 6]) await committed(skillId, version);
    await methods.createPendingSkillRevision(pending(skillId, { fromVersion: 6 }));

    expect(await methods.trimSkillRevisions({ skillId, keep: 3 })).toBe(2);

    const list = await methods.listSkillRevisions({ skillId });
    expect(list.map((row) => row.toVersion)).toEqual([6, 5, 4]);
    expect(await count({ status: 'pending' })).toBe(1);
    expect(await methods.trimSkillRevisions({ skillId, keep: 3 })).toBe(0);
  });

  it("keeps one tenant's revisions out of another's reach", async () => {
    const skillId = newSkillId();
    const id = await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      await committed(skillId, 2, { tenantId: 'tenant-a' });
      return committed(skillId, 3, { tenantId: 'tenant-a' });
    });

    await tenantStorage.run({ tenantId: 'tenant-b' }, async () => {
      expect(await methods.listSkillRevisions({ skillId })).toEqual([]);
      expect(await methods.getSkillRevision({ skillId, revisionId: id })).toBeNull();
      expect(await methods.deleteSkillRevision({ skillId, revisionId: id })).toBe(false);
      expect(await methods.trimSkillRevisions({ skillId, keep: 1 })).toBe(0);
    });
    await tenantStorage.run({ tenantId: 'tenant-a' }, async () => {
      expect(await methods.listSkillRevisions({ skillId })).toHaveLength(2);
    });
  });

  it('removes the revisions of a skill with the skill and no one else', async () => {
    const make = (name: string) =>
      methods.createSkill({
        name,
        description: 'A skill under test.',
        body: 'Body',
        author: new Types.ObjectId(author),
        authorName: 'Author',
      });
    const { skill: doomed } = await make('doomed');
    const { skill: kept } = await make('kept');
    const doomedId = doomed._id.toString();
    await committed(doomedId, 2);
    await methods.createPendingSkillRevision(pending(doomedId, { fromVersion: 2 }));
    await committed(kept._id.toString(), 2);

    await methods.deleteSkill(doomedId);
    const result = await methods.finalizeSkillDeletion(doomedId);

    expect(result).toMatchObject({ cleanupComplete: true, failedCleanupSteps: [] });
    expect(await count({ skillId: doomed._id })).toBe(0);
    expect(await count({ skillId: kept._id })).toBe(1);
  });

  it('unsets an erased user on every row that names them and nothing else', async () => {
    const skillId = newSkillId();
    await committed(skillId, 2, { userId: editor });
    await committed(skillId, 3, { userId: author });

    expect(await methods.scrubSkillRevisionUser(editor)).toBe(1);

    const list = await methods.listSkillRevisions({ skillId });
    expect(list.find((row) => row.toVersion === 2)).not.toHaveProperty('userId');
    expect(list.find((row) => row.toVersion === 3)).toMatchObject({ userId: author });
    expect(await methods.scrubSkillRevisionUser(editor)).toBe(0);
  });

  describe('suggestions', () => {
    /** Suggestions need a live skill; the tests only care that one exists. */
    const store = async (skillId: string, overrides: Partial<CreateSkillSuggestionInput> = {}) => {
      await db.connection
        .collection('skills')
        .updateOne(
          { _id: new Types.ObjectId(skillId) },
          { $setOnInsert: { name: 'demo' } },
          { upsert: true },
        );
      return methods.createSkillSuggestion({
        skillId,
        author,
        fromVersion: 1,
        preImage: { name: 'demo', description: 'A demo skill.', body: 'Original body' },
        proposed: { name: 'demo', description: 'A demo skill.', body: 'Better body' },
        userId: editor,
        mode: 'automatic',
        held: 'tainted',
        expiresAt: new Date(Date.now() + 86_400_000),
        maxPerSkill: 20,
        ...overrides,
      });
    };
    const suggest = async (
      skillId: string,
      overrides: Partial<CreateSkillSuggestionInput> = {},
    ) => {
      const stored = await store(skillId, overrides);
      if (!('id' in stored)) throw new Error('The suggestion queue is full');
      return stored;
    };

    it('lists suggestions newest first and keeps them out of every committed-row read', async () => {
      const skillId = newSkillId();
      const first = await suggest(skillId);
      const second = await suggest(skillId, { held: 'unused' });
      await committed(skillId, 2, { held: 'tainted', mode: 'automatic' });

      const list = await methods.listSkillSuggestions({ skillId });

      expect(list.map((row) => row.id)).toEqual([second.id, first.id]);
      expect(list[0]).toMatchObject({ held: 'unused', fromVersion: 1 });
      expect(list[0]).not.toHaveProperty('proposed');
      expect((await methods.listSkillRevisions({ skillId })).map((row) => row.toVersion)).toEqual([
        2,
      ]);
      expect(await methods.getSkillRevision({ skillId, revisionId: first.id })).toBeNull();
      expect(await methods.trimSkillRevisions({ skillId, keep: 1 })).toBe(0);
      expect(await methods.countAutomaticSkillRevisions({ skillId, since: new Date(0) })).toBe(0);
      expect(await methods.getSkillSuggestion({ skillId, suggestionId: first.id })).toMatchObject({
        proposed: { body: 'Better body' },
        preImage: { body: 'Original body' },
      });
    });

    it("keeps the agent's title through the approval that commits it, and none for a row without", async () => {
      const skillId = newSkillId();
      const titled = await suggest(skillId, {
        title: `Emoji only on section titles${'!'.repeat(100)}`,
      });
      const plain = await suggest(skillId);

      const list = await methods.listSkillSuggestions({ skillId });
      const title = list.find((row) => row.id === titled.id)?.title;
      expect(title?.startsWith('Emoji only on section titles')).toBe(true);
      expect(title).toHaveLength(80);
      expect(list.find((row) => row.id === plain.id)).not.toHaveProperty('title');

      const claimed = await methods.claimSkillSuggestion({
        skillId,
        suggestionId: titled.id,
        approverId: author,
      });
      await methods.commitSkillSuggestion({
        skillId,
        suggestionId: titled.id,
        claim: claimed!.claim,
        toVersion: 2,
        userId: author,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
      expect((await methods.listSkillRevisions({ skillId }))[0]).toMatchObject({ title });
    });

    it("credits the approver and drops a collaborator's conversation when recovery commits the claim", async () => {
      const skillId = newSkillId();
      const { id } = await suggest(skillId, { conversationId: 'convo-1', messageId: 'msg-1' });
      const claimed = await methods.claimSkillSuggestion({
        skillId,
        suggestionId: id,
        approverId: author,
      });
      const row = await db.connection
        .collection('skillrevisions')
        .findOne({ _id: new Types.ObjectId(id) });

      /** The skill write landed, then the approval died before its commit ran. */
      expect(claimed).not.toBeNull();
      expect(await methods.recoverSkillRevision({ skillId, attemptId: row!.attemptId })).toBe(true);

      const [revision] = await methods.listSkillRevisions({ skillId });
      expect(revision).toMatchObject({ id, userId: author });
      expect(revision).not.toHaveProperty('conversationId');
      expect(revision).not.toHaveProperty('messageId');
    });

    it('forgets an erased approver held on a claim, so recovery cannot restore them', async () => {
      const skillId = newSkillId();
      const { id } = await suggest(skillId, { conversationId: 'convo-1' });
      await methods.claimSkillSuggestion({ skillId, suggestionId: id, approverId: author });
      const row = await db.connection
        .collection('skillrevisions')
        .findOne({ _id: new Types.ObjectId(id) });

      await methods.scrubSkillRevisionUser(author);
      await methods.recoverSkillRevision({ skillId, attemptId: row!.attemptId });

      const [revision] = await methods.listSkillRevisions({ skillId });
      expect(revision).not.toHaveProperty('userId');
      expect(revision).not.toHaveProperty('conversationId');
    });

    it('keeps an approver erased mid-approval out of the commit', async () => {
      const skillId = newSkillId();
      const { id } = await suggest(skillId, { conversationId: 'convo-1' });
      const claimed = await methods.claimSkillSuggestion({
        skillId,
        suggestionId: id,
        approverId: author,
      });

      await methods.scrubSkillRevisionUser(author);
      expect(
        await methods.commitSkillSuggestion({
          skillId,
          suggestionId: id,
          claim: claimed!.claim,
          toVersion: 2,
          userId: author,
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ).toBe(true);

      const [revision] = await methods.listSkillRevisions({ skillId });
      expect(revision).toMatchObject({ id, toVersion: 2 });
      expect(revision).not.toHaveProperty('userId');
      expect(revision).not.toHaveProperty('conversationId');
    });

    it('refuses a suggestion beyond the cap and keeps the queued ones', async () => {
      const skillId = newSkillId();
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) {
        ids.push((await suggest(skillId, { maxPerSkill: 3 })).id);
      }

      expect(await store(skillId, { maxPerSkill: 3 })).toEqual({ full: true });
      const list = await methods.listSkillSuggestions({ skillId });
      expect(list.map((row) => row.id)).toEqual([ids[2], ids[1], ids[0]]);
    });

    it('stores nothing for a skill whose deletion has started', async () => {
      const skillId = newSkillId();
      await db.connection
        .collection('skills')
        .insertOne({ _id: new Types.ObjectId(skillId), name: 'demo', deletingAt: new Date() });

      expect(await store(skillId)).toEqual({ gone: true });
      expect(await count({ skillId: new Types.ObjectId(skillId) })).toBe(0);
    });

    it('keeps the cap when suggestions race for the last slot', async () => {
      const skillId = newSkillId();
      await suggest(skillId, { maxPerSkill: 3 });
      await suggest(skillId, { maxPerSkill: 3 });

      const raced = await Promise.all(
        Array.from({ length: 4 }, () => store(skillId, { maxPerSkill: 3 })),
      );

      expect(raced.filter((result) => 'id' in result)).toHaveLength(1);
      expect(await methods.listSkillSuggestions({ skillId })).toHaveLength(3);
    });

    it('counts an abandoned claim toward the cap and keeps a live one', async () => {
      const skillId = newSkillId();
      const [a, b, c] = [await suggest(skillId), await suggest(skillId), await suggest(skillId)];
      await methods.claimSkillSuggestion({ skillId, suggestionId: a.id, approverId: author });
      await db.models.SkillRevision.updateOne(
        { _id: new Types.ObjectId(a.id) },
        { $set: { claimedAt: new Date(Date.now() - 11 * 60 * 1000) } },
      );
      await methods.claimSkillSuggestion({ skillId, suggestionId: b.id, approverId: author });
      /** The abandoned claim and the queued one fill a cap of two; the live claim does not count. */
      expect(await store(skillId, { maxPerSkill: 2 })).toEqual({ full: true });

      const list = await methods.listSkillSuggestions({ skillId });
      expect(list.map((row) => row.id)).toEqual([c.id, a.id]);
      expect(await count({ _id: new Types.ObjectId(b.id), status: 'applying' })).toBe(1);
    });

    it('reopens a claim an approval left behind once its lease passes', async () => {
      const skillId = newSkillId();
      const a = await suggest(skillId);
      const first = await methods.claimSkillSuggestion({
        skillId,
        suggestionId: a.id,
        approverId: author,
      });
      expect(first).not.toBeNull();
      expect(await methods.listSkillSuggestions({ skillId })).toEqual([]);

      await db.models.SkillRevision.updateOne(
        { _id: new Types.ObjectId(a.id) },
        { $set: { claimedAt: new Date(Date.now() - 11 * 60 * 1000) } },
      );

      expect(await methods.listSkillSuggestions({ skillId })).toHaveLength(1);
      const second = await methods.claimSkillSuggestion({
        skillId,
        suggestionId: a.id,
        approverId: author,
      });
      expect(second).not.toBeNull();

      /* The first approval, still running past its lease, cannot end the second one's claim. */
      await methods.releaseSkillSuggestion({
        skillId,
        suggestionId: a.id,
        claim: first!.claim,
        discard: true,
      });
      expect(await count({ _id: new Types.ObjectId(a.id), status: 'applying' })).toBe(1);
    });

    it('commits a claimed suggestion once, credited to the approver, and dismisses others', async () => {
      const skillId = newSkillId();
      const a = await suggest(skillId);
      const b = await suggest(skillId);

      const claimA = await methods.claimSkillSuggestion({
        skillId,
        suggestionId: a.id,
        approverId: author,
      });
      expect(claimA).not.toBeNull();
      expect(
        await methods.claimSkillSuggestion({ skillId, suggestionId: a.id, approverId: author }),
      ).toBeNull();
      expect(await methods.deleteSkillSuggestion({ skillId, suggestionId: a.id })).toBe(false);
      const claimB = await methods.claimSkillSuggestion({
        skillId,
        suggestionId: b.id,
        approverId: author,
      });
      expect(claimB).not.toBeNull();
      const claim = (id: string) => (id === a.id ? claimA! : claimB!).claim;
      expect(
        await methods.commitSkillSuggestion({
          skillId,
          suggestionId: a.id,
          claim: claim(a.id),
          toVersion: 2,
          userId: author,
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ).toBe(true);
      expect(
        await methods.commitSkillSuggestion({
          skillId,
          suggestionId: a.id,
          claim: claim(a.id),
          toVersion: 2,
          userId: author,
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ).toBe(false);
      expect(
        await methods.commitSkillSuggestion({
          skillId,
          suggestionId: b.id,
          claim: claim(b.id),
          toVersion: 2,
          userId: author,
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ).toBe(false);
      await methods.releaseSkillSuggestion({
        skillId,
        suggestionId: b.id,
        claim: claim(b.id),
        discard: false,
      });
      expect(await methods.deleteSkillSuggestion({ skillId, suggestionId: b.id })).toBe(true);
      expect(await methods.deleteSkillSuggestion({ skillId, suggestionId: b.id })).toBe(false);

      const list = await methods.listSkillRevisions({ skillId });
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: a.id, toVersion: 2, userId: author, held: 'tainted' });
      expect(await methods.listSkillSuggestions({ skillId })).toEqual([]);
    });

    it('goes with the skill and scrubs an erased user like other rows', async () => {
      const skillId = newSkillId();
      const { id } = await suggest(skillId);

      expect(await methods.scrubSkillRevisionUser(editor)).toBe(1);
      expect(await methods.listSkillSuggestions({ skillId })).toEqual([
        expect.not.objectContaining({ userId: expect.anything() }),
      ]);
      expect(await methods.deleteSkillRevisionsBySkill(skillId)).toBe(1);
      expect(await methods.getSkillSuggestion({ skillId, suggestionId: id })).toBeNull();
    });
  });
});
