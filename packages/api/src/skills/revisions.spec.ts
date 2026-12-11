import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import { SKILL_NAME_CONFLICT, SKILL_SUGGESTION_STALE } from 'librechat-data-provider';
import type { AllMethods, ISkill, IUser, UpdateSkillInput } from '@librechat/data-schemas';
import type { FiltersConfig } from 'librechat-data-provider';
import type { SkillRevisionContext } from './revisions';
import type { SkillsHandlersDeps } from './handlers';
import type { ServerRequest } from '~/types';
import { skillEditTitle, withSkillRevision, storeSkillSuggestion } from './revisions';
import { createSkillsHandlers } from './handlers';

const tenantId = 'revisions-test';
const author = new Types.ObjectId();
const editor = new Types.ObjectId();
const revisions = { retentionDays: 30, maxPerSkill: 20 };
const agentContext: SkillRevisionContext = {
  actor: 'agent',
  userId: editor.toString(),
  mode: 'review',
  conversationId: 'convo-1',
  reason: 'The user prefers short answers.',
};

let server: MongoMemoryServer;
let db: AllMethods;
let originalStrict: string | undefined;
const inTenant = <T>(fn: () => Promise<T>) => tenantStorage.run({ tenantId }, fn);

beforeAll(async () => {
  originalStrict = process.env.TENANT_ISOLATION_STRICT;
  process.env.TENANT_ISOLATION_STRICT = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose, { removeAllPermissions: async () => undefined });
  await Promise.all([mongoose.models.Skill.init(), mongoose.models.SkillRevision.init()]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
  if (originalStrict == null) delete process.env.TENANT_ISOLATION_STRICT;
  else process.env.TENANT_ISOLATION_STRICT = originalStrict;
});

/** Raw collections: strict tenant isolation refuses model queries made outside a tenant. */
const collection = (name: string) => mongoose.connection.collection(name);

afterEach(async () => {
  await Promise.all(
    ['skills', 'skillrevisions', 'skilldeletions'].map((name) => collection(name).deleteMany({})),
  );
});

async function createSkill(name: string) {
  const { skill } = await inTenant(() =>
    db.createSkill({
      name,
      description: 'A skill used to test revisions.',
      body: 'Original body',
      author,
      authorName: 'Author',
      tenantId,
    }),
  );
  return skill;
}

async function loadSkill(id: string) {
  const skill = await inTenant(async () => db.getSkillById(id));
  if (skill == null) throw new Error(`Skill ${id} is missing`);
  return skill;
}

/** The plain-string view of a skill that `withSkillRevision` takes. */
function held(skill: ISkill & { _id: Types.ObjectId }) {
  return {
    _id: skill._id.toString(),
    author: skill.author.toString(),
    tenantId: skill.tenantId,
    version: skill.version,
    name: skill.name,
    description: skill.description,
    body: skill.body,
    frontmatter: skill.frontmatter,
    alwaysApply: skill.alwaysApply,
  };
}

/** An agent edit that applied: the skill at the version `write` expects is recorded around it. */
async function agentEdit(id: string, update: UpdateSkillInput) {
  const skill = await loadSkill(id);
  return inTenant(() =>
    withSkillRevision(
      db,
      {
        skill: { ...held(skill), revisionAttempt: skill.revisionAttempt },
        context: agentContext,
        revisions,
      },
      (revisionAttempt) =>
        db.updateSkill({
          id,
          expectedVersion: skill.version,
          update: { ...update, revisionAttempt },
        }),
    ),
  );
}

type Row = {
  _id: Types.ObjectId;
  status: string;
  toVersion?: number;
  userId?: Types.ObjectId;
  preImage: { body: string };
};
const rows = (filter: Record<string, unknown> = {}) =>
  collection('skillrevisions').find(filter).toArray() as unknown as Promise<Row[]>;

describe('skillEditTitle', () => {
  it('keeps a model-written title as one plain line within the stored limit', () => {
    expect(skillEditTitle('  Emoji only\non section\u202Etitles  ')).toBe(
      'Emoji only on section titles',
    );
    const long = skillEditTitle('word '.repeat(40));
    expect(long).toHaveLength(80);
    expect(long?.endsWith('\u2026')).toBe(true);
    expect(skillEditTitle('   ')).toBeUndefined();
    expect(skillEditTitle({ title: 'x' })).toBeUndefined();
  });
});

describe('withSkillRevision', () => {
  it('records the pre-image of an applied write under the version the write produced', async () => {
    const skill = await createSkill('recorded');

    const result = await agentEdit(skill._id.toString(), { body: 'Edited body' });

    expect(result.status).toBe('updated');
    expect(await rows()).toMatchObject([
      {
        status: 'committed',
        fromVersion: 1,
        toVersion: 2,
        actor: 'agent',
        mode: 'review',
        conversationId: 'convo-1',
        reason: 'The user prefers short answers.',
        preImage: { name: 'recorded', body: 'Original body' },
      },
    ]);
  });

  it('removes the pending row when the write conflicts or throws', async () => {
    const skill = await createSkill('conflicted');
    const id = skill._id.toString();
    const params = { skill: held(skill), context: agentContext, revisions };

    const conflict = await inTenant(() =>
      withSkillRevision(db, params, () =>
        db.updateSkill({ id, expectedVersion: 7, update: { body: 'Never lands' } }),
      ),
    );
    const failure = inTenant(() =>
      withSkillRevision(db, params, async () => {
        throw new Error('storage failed');
      }),
    );

    expect(conflict.status).toBe('conflict');
    await expect(failure).rejects.toThrow('storage failed');
    expect(await rows()).toEqual([]);
  });

  it('attributes one committed row to the writer that wins the compare-and-swap', async () => {
    const skill = await createSkill('contended');
    const id = skill._id.toString();
    const write = (userId: string, body: string) =>
      inTenant(() =>
        withSkillRevision(
          db,
          { skill: held(skill), context: { ...agentContext, userId }, revisions },
          () => db.updateSkill({ id, expectedVersion: 1, update: { body } }),
        ),
      );
    const writers = [editor.toString(), author.toString()];

    const results = await Promise.all(writers.map((userId) => write(userId, `Body by ${userId}`)));

    const winner = writers[results.findIndex((result) => result.status === 'updated')];
    expect(results.map((result) => result.status).sort()).toEqual(['conflict', 'updated']);
    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ status: 'committed', toVersion: 2 });
    expect(stored[0].userId?.toString()).toBe(winner);
  });

  it('keeps the newest revisions of a skill and drops the rest', async () => {
    const skill = await createSkill('trimmed');
    const id = skill._id.toString();
    const trim = { retentionDays: 30, maxPerSkill: 2 };

    for (const body of ['One', 'Two', 'Three']) {
      const current = await loadSkill(id);
      await inTenant(() =>
        withSkillRevision(
          db,
          { skill: held(current), context: agentContext, revisions: trim },
          () => db.updateSkill({ id, expectedVersion: current.version, update: { body } }),
        ),
      );
    }

    const kept = await rows({ status: 'committed' });
    expect(kept.map((row) => row.toVersion).sort()).toEqual([3, 4]);
    expect(kept.map((row) => row.preImage.body).sort()).toEqual(['One', 'Two']);
  });

  it('does not run a write it could not record, and does not fail a write it could not commit', async () => {
    const skill = await createSkill('unrecorded');
    const id = skill._id.toString();
    const params = { skill: held(skill), context: agentContext, revisions };
    const write = jest.fn(() =>
      db.updateSkill({ id, expectedVersion: 1, update: { body: 'New' } }),
    );

    await expect(
      withSkillRevision(
        { ...db, createPendingSkillRevision: jest.fn().mockRejectedValue(new Error('db down')) },
        params,
        write,
      ),
    ).rejects.toThrow('db down');
    expect(write).not.toHaveBeenCalled();

    const result = await inTenant(() =>
      withSkillRevision(
        {
          ...db,
          commitSkillRevision: jest.fn().mockRejectedValue(new Error('db down')),
          trimSkillRevisions: jest.fn().mockRejectedValue(new Error('db down')),
        },
        params,
        write,
      ),
    );
    expect(result.status).toBe('updated');
    expect((await loadSkill(id)).body).toBe('New');
  });
});

describe('skill revision endpoints', () => {
  let app: express.Express;
  let caller: Types.ObjectId;
  let filters: FiltersConfig | undefined;

  beforeAll(() => {
    const handlers = createSkillsHandlers({
      ...db,
      hasPublicPermission: async () => false,
      isValidObjectIdString: (id: unknown) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id),
    } as unknown as SkillsHandlersDeps);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { id: caller.toString(), _id: caller, role: 'USER', tenantId } as IUser;
      (req as ServerRequest).config = {
        filters,
        endpoints: { agents: { skills: { learning: { revisions } } } },
      } as ServerRequest['config'];
      tenantStorage.run({ tenantId }, next);
    });
    const route =
      (handler: (req: ServerRequest, res: express.Response) => Promise<unknown>) =>
      async (req: express.Request, res: express.Response) => {
        await handler(req as unknown as ServerRequest, res);
      };
    app.get('/skills/:id/revisions', route(handlers.listRevisions));
    app.get('/skills/:id/revisions/:revisionId', route(handlers.getRevision));
    app.post('/skills/:id/revisions/:revisionId/restore', route(handlers.restoreRevision));
    app.delete('/skills/:id/revisions/:revisionId', route(handlers.deleteRevision));
    app.get('/skills/:id/suggestions', route(handlers.listSuggestions));
    app.get('/skills/:id/suggestions/:suggestionId', route(handlers.getSuggestion));
    app.post('/skills/:id/suggestions/:suggestionId/approve', route(handlers.approveSuggestion));
    app.delete('/skills/:id/suggestions/:suggestionId', route(handlers.dismissSuggestion));
  });

  beforeEach(() => {
    caller = author;
    filters = undefined;
  });

  /** A skill an agent has edited once: version 3, with one revision holding version 2. */
  async function editedSkill(name: string) {
    const skill = await createSkill(name);
    const id = skill._id.toString();
    await inTenant(() =>
      db.updateSkill({ id, expectedVersion: 1, update: { learning: 'review' } }),
    );
    await agentEdit(id, { body: 'Edited by the agent' });
    const [revision] = await rows();
    return { id, revisionId: revision._id.toString() };
  }

  it('restores the pre-image, keeps the learning mode, and records the restore as a revision', async () => {
    const { id, revisionId } = await editedSkill('restorable');

    const restored = await request(app)
      .post(`/skills/${id}/revisions/${revisionId}/restore`)
      .send({ expectedVersion: 3 })
      .expect(200);

    expect(restored.body).toMatchObject({ body: 'Original body', version: 4, learning: 'review' });
    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([
      { actor: 'restore', fromVersion: 3, toVersion: 4, userId: author.toString() },
      { actor: 'agent', fromVersion: 2, toVersion: 3, userId: editor.toString() },
    ]);
    /** The collaborator's conversation is theirs, not the author's. */
    expect(list.body.revisions[1].conversationId).toBeUndefined();
    expect(list.body.revisions[0].userId).toBe(author.toString());
    /** Still hidden once the collaborator's account is erased. */
    await inTenant(() => db.scrubSkillRevisionUser(editor.toString()));
    const scrubbed = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(scrubbed.body.revisions[1].conversationId).toBeUndefined();
    const undone = await request(app)
      .get(`/skills/${id}/revisions/${list.body.revisions[0]._id}`)
      .expect(200);
    expect(undone.body.preImage.body).toBe('Edited by the agent');
  });

  it('recovers the history of an edit whose commit never ran, so it can still be undone', async () => {
    const skill = await createSkill('crashed');
    const id = skill._id.toString();
    await inTenant(() =>
      db.updateSkill({ id, expectedVersion: 1, update: { learning: 'automatic' } }),
    );
    /** The process dies after the skill write and before the commit. */
    const crash = new Error('process died');
    const before = held(await loadSkill(id));
    await expect(
      inTenant(() =>
        withSkillRevision(
          { ...db, commitSkillRevision: jest.fn().mockRejectedValue(crash) },
          { skill: before, context: agentContext, revisions },
          (revisionAttempt) =>
            db.updateSkill({ id, expectedVersion: 2, update: { body: 'Lost', revisionAttempt } }),
        ),
      ),
    ).resolves.toMatchObject({ status: 'updated' });
    expect(await rows({ status: 'committed' })).toHaveLength(0);

    /** A next write that cannot recover it does not run, so the reference to the row survives. */
    const after = await loadSkill(id);
    await expect(
      inTenant(() =>
        withSkillRevision(
          { ...db, recoverSkillRevision: jest.fn().mockRejectedValue(new Error('db down')) },
          {
            skill: { ...held(after), revisionAttempt: after.revisionAttempt },
            context: agentContext,
            revisions,
          },
          (revisionAttempt) =>
            db.updateSkill({ id, expectedVersion: 3, update: { body: 'Next', revisionAttempt } }),
        ),
      ),
    ).rejects.toThrow('db down');
    expect((await loadSkill(id)).body).toBe('Lost');

    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([{ actor: 'agent', fromVersion: 2, toVersion: 3 }]);
    await request(app)
      .post(`/skills/${id}/revisions/${list.body.revisions[0]._id}/restore`)
      .send({ expectedVersion: 3 })
      .expect(200);
    expect((await loadSkill(id)).body).toBe('Original body');
  });

  it('recovers an approved suggestion whose commit never ran before the next write', async () => {
    const skill = await createSkill('approved');
    const id = skill._id.toString();
    await inTenant(() =>
      db.updateSkill({ id, expectedVersion: 1, update: { learning: 'automatic' } }),
    );
    const current = held(await loadSkill(id));
    const stored = await inTenant(() =>
      storeSkillSuggestion(db, {
        skill: current,
        proposed: { name: 'approved', description: skill.description, body: 'Suggested' },
        context: { ...agentContext, userId: author.toString(), held: 'tainted' },
        /** Queued a day before it would expire. */
        revisions: { ...revisions, retentionDays: 1 },
      }),
    );
    if (!('id' in stored)) throw new Error('The suggestion queue is full');
    const suggestionId = stored.id;
    const failing = createSkillsHandlers({
      ...db,
      commitSkillSuggestion: jest.fn().mockRejectedValue(new Error('db down')),
      hasPublicPermission: async () => false,
      isValidObjectIdString: (value: unknown) =>
        typeof value === 'string' && /^[a-f\d]{24}$/i.test(value),
    } as unknown as SkillsHandlersDeps);
    const crashed = express();
    crashed.use(express.json());
    crashed.use((req, _res, next) => {
      req.user = { id: author.toString(), _id: author, role: 'USER', tenantId } as IUser;
      (req as ServerRequest).config = {
        endpoints: { agents: { skills: { learning: { revisions } } } },
      } as ServerRequest['config'];
      tenantStorage.run({ tenantId }, next);
    });
    crashed.post('/skills/:id/suggestions/:suggestionId/approve', async (req, res) => {
      await failing.approveSuggestion(req as unknown as ServerRequest, res);
    });
    await request(crashed).post(`/skills/${id}/suggestions/${suggestionId}/approve`).expect(200);
    expect((await loadSkill(id)).body).toBe('Suggested');

    await agentEdit(id, { body: 'Next edit' });

    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([
      { fromVersion: 3, toVersion: 4 },
      { fromVersion: 2, toVersion: 3 },
    ]);
    const suggestions = await request(app).get(`/skills/${id}/suggestions`).expect(200);
    expect(suggestions.body.suggestions).toHaveLength(0);
    /** The recovered approval keeps a revision's retention, not the suggestion's. */
    const approved = await collection('skillrevisions').findOne({ toVersion: 3 });
    expect(approved?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 20 * 86_400_000);
  });

  /** An app whose approval runs on `deps` instead of the real methods. */
  function approvingWith(deps: Partial<AllMethods>) {
    const handlers = createSkillsHandlers({
      ...db,
      ...deps,
      hasPublicPermission: async () => false,
      isValidObjectIdString: (value: unknown) =>
        typeof value === 'string' && /^[a-f\d]{24}$/i.test(value),
    } as unknown as SkillsHandlersDeps);
    const custom = express();
    custom.use(express.json());
    custom.use((req, _res, next) => {
      req.user = { id: author.toString(), _id: author, role: 'USER', tenantId } as IUser;
      (req as ServerRequest).config = {
        endpoints: { agents: { skills: { learning: { revisions } } } },
      } as ServerRequest['config'];
      tenantStorage.run({ tenantId }, next);
    });
    custom.post('/skills/:id/suggestions/:suggestionId/approve', async (req, res) => {
      await handlers.approveSuggestion(req as unknown as ServerRequest, res);
    });
    return custom;
  }

  it('records an approval that resumes after its suggestion was dismissed', async () => {
    const skill = await createSkill('stalled');
    const id = skill._id.toString();
    const suggestionId = await suggest(id, author.toString());
    /** The approval stalls past its claim's lease, and the author dismisses the suggestion. */
    const stalled = approvingWith({
      claimSkillSuggestion: (async (params: Parameters<AllMethods['claimSkillSuggestion']>[0]) => {
        const claimed = await db.claimSkillSuggestion(params);
        await collection('skillrevisions').updateOne(
          { _id: new Types.ObjectId(suggestionId) },
          { $set: { claimedAt: new Date(Date.now() - 86_400_000) } },
        );
        await request(app).delete(`/skills/${id}/suggestions/${suggestionId}`).expect(204);
        return claimed;
      }) as AllMethods['claimSkillSuggestion'],
    });

    await request(stalled).post(`/skills/${id}/suggestions/${suggestionId}/approve`);

    /** The compare-and-swap still let the edit apply; it must keep its revision and Undo. */
    expect((await loadSkill(id)).body).toBe('Proposed body');
    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([{ fromVersion: 1, toVersion: 2 }]);
    const revision = await request(app)
      .get(`/skills/${id}/revisions/${list.body.revisions[0]._id}`)
      .expect(200);
    expect(revision.body.preImage.body).toBe(skill.body);
  });

  it('records a landed approval instead of deleting it when the suggestion is dismissed', async () => {
    const skill = await createSkill('dismissed-landed');
    const id = skill._id.toString();
    const suggestionId = await suggest(id, author.toString());
    await request(
      approvingWith({ commitSkillSuggestion: jest.fn().mockRejectedValue(new Error('db down')) }),
    )
      .post(`/skills/${id}/suggestions/${suggestionId}/approve`)
      .expect(200);
    /** The claim's lease runs out, so the row reads as open again. */
    await collection('skillrevisions').updateOne(
      { _id: new Types.ObjectId(suggestionId) },
      { $set: { claimedAt: new Date(Date.now() - 86_400_000) } },
    );

    await request(app).delete(`/skills/${id}/suggestions/${suggestionId}`);

    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([
      { _id: suggestionId, fromVersion: 1, toVersion: 2 },
    ]);
  });

  it('records the edit an expired claim holder landed before discarding a conflicted approval', async () => {
    const skill = await createSkill('reclaimed');
    const id = skill._id.toString();
    const suggestionId = await suggest(id, author.toString());
    /** The first approval's write lands while this one runs, so this one meets a conflict. */
    const racing = approvingWith({
      updateSkill: async (params: Parameters<AllMethods['updateSkill']>[0]) => {
        await db.updateSkill(params);
        return db.updateSkill(params);
      },
    });

    await request(racing).post(`/skills/${id}/suggestions/${suggestionId}/approve`).expect(409);

    expect((await loadSkill(id)).body).toBe('Proposed body');
    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([
      { _id: suggestionId, fromVersion: 1, toVersion: 2 },
    ]);
  });

  it('answers a stale version with the current skill and records nothing', async () => {
    const { id, revisionId } = await editedSkill('stale');

    const response = await request(app)
      .post(`/skills/${id}/revisions/${revisionId}/restore`)
      .send({ expectedVersion: 2 })
      .expect(409);

    expect(response.body).toMatchObject({
      error: 'skill_version_conflict',
      current: { version: 3, body: 'Edited by the agent' },
    });
    expect(await rows()).toHaveLength(1);
    await request(app).post(`/skills/${id}/revisions/${revisionId}/restore`).send({}).expect(400);
  });

  it('refuses a restore that would take the name of another skill, with a stable code', async () => {
    const renamed = await createSkill('alpha');
    const id = renamed._id.toString();
    await agentEdit(id, { name: 'beta' });
    await createSkill('alpha');
    const [revision] = await rows();
    const revisionId = revision._id.toString();

    const response = await request(app)
      .post(`/skills/${id}/revisions/${revisionId}/restore`)
      .send({ expectedVersion: 2 })
      .expect(409);

    expect(response.body).toMatchObject({ code: SKILL_NAME_CONFLICT });
    expect((await loadSkill(id)).name).toBe('beta');
    expect(await rows({ status: 'pending' })).toEqual([]);
  });

  it('refuses to restore content the filters now block, without writing', async () => {
    const { id, revisionId } = await editedSkill('filtered');
    filters = {
      skills: {
        pii: {
          fields: ['instructions'],
          starterPatterns: [],
          customPatterns: [{ id: 'original', label: 'original text', regex: 'Original body' }],
        },
      },
    };

    await request(app)
      .post(`/skills/${id}/revisions/${revisionId}/restore`)
      .send({ expectedVersion: 3 })
      .expect(400);

    expect((await loadSkill(id)).body).toBe('Edited by the agent');
  });

  it('answers anyone but the author as it answers for a missing skill', async () => {
    const { id, revisionId } = await editedSkill('private');
    caller = editor;

    for (const response of [
      await request(app).get(`/skills/${id}/revisions`),
      await request(app).get(`/skills/${id}/revisions/${revisionId}`),
      await request(app)
        .post(`/skills/${id}/revisions/${revisionId}/restore`)
        .send({ expectedVersion: 3 }),
      await request(app).delete(`/skills/${id}/revisions/${revisionId}`),
    ]) {
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Skill not found' });
    }

    expect(await rows()).toHaveLength(1);
    expect((await loadSkill(id)).version).toBe(3);
  });

  it('deletes a revision for the author, once', async () => {
    const { id, revisionId } = await editedSkill('purged');

    await request(app).delete(`/skills/${id}/revisions/${revisionId}`).expect(204);
    await request(app).delete(`/skills/${id}/revisions/${revisionId}`).expect(404);

    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body).toEqual({ revisions: [] });
  });

  /** An edit the agent proposed in automatic mode, held for the author. By default it came from
   *  the collaborator's run. */
  async function suggest(id: string, userId = editor.toString()) {
    const skill = await loadSkill(id);
    const stored = await inTenant(() =>
      storeSkillSuggestion(db, {
        skill: held(skill),
        proposed: { name: skill.name, description: skill.description, body: 'Proposed body' },
        context: { ...agentContext, userId, mode: 'automatic', held: 'tainted' },
        revisions,
      }),
    );
    if (!('id' in stored)) throw new Error('The suggestion queue is full');
    return stored.id;
  }

  it('applies a suggestion against the version it was made for and commits its row', async () => {
    const skill = await createSkill('suggested');
    const id = skill._id.toString();
    const suggestionId = await suggest(id);

    const listed = await request(app).get(`/skills/${id}/suggestions`).expect(200);
    expect(listed.body.suggestions).toMatchObject([{ _id: suggestionId, held: 'tainted' }]);
    expect(listed.body.suggestions[0]).not.toHaveProperty('proposed');
    const one = await request(app).get(`/skills/${id}/suggestions/${suggestionId}`).expect(200);
    expect(one.body.proposed.body).toBe('Proposed body');

    const approved = await request(app)
      .post(`/skills/${id}/suggestions/${suggestionId}/approve`)
      .expect(200);

    expect(approved.body).toMatchObject({ body: 'Proposed body', version: 2 });
    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([
      { fromVersion: 1, toVersion: 2, userId: author.toString(), held: 'tainted' },
    ]);
    expect((await request(app).get(`/skills/${id}/suggestions`)).body).toEqual({
      suggestions: [],
    });
  });

  it("keeps a collaborator's conversation from the author, before and after approval", async () => {
    const skill = await createSkill('origin');
    const id = skill._id.toString();
    const theirs = await suggest(id);
    const own = await suggest(id, author.toString());

    const listed = await request(app).get(`/skills/${id}/suggestions`).expect(200);
    const byId = (rowId: string) =>
      listed.body.suggestions.find((row: { _id: string }) => row._id === rowId);
    expect(byId(theirs).conversationId).toBeUndefined();
    expect(byId(own).conversationId).toBe('convo-1');
    const one = await request(app).get(`/skills/${id}/suggestions/${theirs}`).expect(200);
    expect(one.body.conversationId).toBeUndefined();

    await request(app).post(`/skills/${id}/suggestions/${theirs}/approve`).expect(200);
    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions[0]).toMatchObject({ userId: author.toString() });
    expect(list.body.revisions[0].conversationId).toBeUndefined();
  });

  it('applies a suggestion once when two approvals race, keeping its revision', async () => {
    const skill = await createSkill('raced');
    const id = skill._id.toString();
    const suggestionId = await suggest(id);
    const approve = () => request(app).post(`/skills/${id}/suggestions/${suggestionId}/approve`);

    const statuses = (await Promise.all([approve(), approve()])).map((r) => r.status).sort();

    expect(statuses).toEqual([200, 404]);
    const list = await request(app).get(`/skills/${id}/revisions`).expect(200);
    expect(list.body.revisions).toMatchObject([{ fromVersion: 1, toVersion: 2 }]);
  });

  it('discards a suggestion the skill outgrew instead of applying it', async () => {
    const skill = await createSkill('outgrown');
    const id = skill._id.toString();
    const suggestionId = await suggest(id);
    await agentEdit(id, { body: 'Edited meanwhile' });

    const response = await request(app)
      .post(`/skills/${id}/suggestions/${suggestionId}/approve`)
      .expect(409);

    expect(response.body).toMatchObject({ code: SKILL_SUGGESTION_STALE });
    expect((await loadSkill(id)).body).toBe('Edited meanwhile');
    expect(await rows({ status: 'suggested' })).toEqual([]);
  });

  it('answers anyone but the author as it answers for a missing skill, and dismisses once', async () => {
    const skill = await createSkill('guarded');
    const id = skill._id.toString();
    const suggestionId = await suggest(id);
    caller = editor;

    for (const response of [
      await request(app).get(`/skills/${id}/suggestions`),
      await request(app).post(`/skills/${id}/suggestions/${suggestionId}/approve`),
      await request(app).delete(`/skills/${id}/suggestions/${suggestionId}`),
    ]) {
      expect(response.status).toBe(404);
      expect(response.body).toEqual({ error: 'Skill not found' });
    }
    expect(await rows({ status: 'suggested' })).toHaveLength(1);

    caller = author;
    await request(app).delete(`/skills/${id}/suggestions/${suggestionId}`).expect(204);
    await request(app).delete(`/skills/${id}/suggestions/${suggestionId}`).expect(404);
    expect((await loadSkill(id)).version).toBe(1);
  });
});
