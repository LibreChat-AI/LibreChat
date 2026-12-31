import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import request from 'supertest';
import { Readable } from 'node:stream';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, projectFileRefs } from '@librechat/data-schemas';
import {
  AccessRoleIds,
  FileContext,
  FileSources,
  PrincipalType,
  ResourceType,
  SystemRoles,
} from 'librechat-data-provider';
import type { AllMethods, IChatProject, RecordAuditEntryInput } from '@librechat/data-schemas';
import type { Response } from 'express';
import type { ProjectHandOverDeps, ProjectHandOverHandlers } from './handover';
import { canOpenProject, checkProjectAccess, projectReaderFor } from './access';
import { createS3ImageHandler, createS3ImageResolver } from '~/cdn/s3-images';
import { createImageAuthorizationMiddleware } from '~/images/authorization';
import { createFileResponder } from '~/files/serve';
import { createProjectChatHandlers } from './chats';
import { createProjectHandlers } from './handlers';
import { createProjectHandOver } from './handover';
import { canReadFile } from '~/files/access';

jest.setTimeout(60_000);

let server: MongoMemoryServer;
let methods: AllMethods;
let projectId: string;
let audit: RecordAuditEntryInput[];

const id = () => new mongoose.Types.ObjectId().toString();
const olga = id();
const milo = id();
const eva = id();
const adam = id();

const projects = () => mongoose.models.ChatProject;
const chats = () => mongoose.models.Conversation;
const grants = () => mongoose.models.AclEntry;
const stored = async () =>
  (await projects().findById(projectId).lean<IChatProject>()) as IChatProject;
const accessOf = (user: string) =>
  checkProjectAccess({ id: user, role: SystemRoles.USER }, projectId, 'content', methods);
const roleOf = async (user: string) => {
  const entry = await grants()
    .findOne({ principalId: new mongoose.Types.ObjectId(user), resourceType: ResourceType.PROJECT })
    .lean<{ permBits: number }>();
  return entry ? { 1: 'viewer', 3: 'editor' }[entry.permBits] : undefined;
};

const grantsOf = async (user: string) =>
  (
    await grants()
      .find({ principalId: new mongoose.Types.ObjectId(user), resourceType: ResourceType.PROJECT })
      .lean<{ permBits: number }[]>()
  ).map(({ permBits }) => permBits);

const letIn = async (
  principalId: string,
  accessRoleId = AccessRoleIds.PROJECT_VIEWER,
  principalType = PrincipalType.USER,
) => {
  const role = await methods.findRoleByIdentifier(accessRoleId);
  return methods.grantPermission(
    principalType,
    principalId,
    ResourceType.PROJECT,
    projectId,
    role?.permBits ?? 0,
    olga,
  );
};

const addChat = (user: string, title: string) =>
  chats().create({
    conversationId: id(),
    user,
    title,
    endpoint: 'openAI',
    chatProjectId: projectId,
  });

function setup(overrides: Partial<ProjectHandOverDeps> = {}): ProjectHandOverDeps {
  return {
    ...methods,
    getAppConfig: async () => ({}),
    recordAuditEntry: async (entry) => {
      audit.push(entry);
    },
    ...overrides,
  };
}

interface Call {
  by?: string;
  to?: string;
  leave?: boolean;
  managed?: boolean;
  deps?: Partial<ProjectHandOverDeps>;
}

async function call(
  action: keyof ProjectHandOverHandlers,
  request: object,
  deps: Partial<ProjectHandOverDeps> = {},
) {
  const result = { status: 0, body: undefined as unknown };
  const res = {
    status: (status: number) => {
      result.status = status;
      return res;
    },
    json: (body: unknown) => {
      result.body = body;
      return res;
    },
  } as unknown as Response;
  await createProjectHandOver(setup(deps))[action](
    { headers: {}, query: {}, params: {}, body: {}, ...request } as never,
    res,
  );
  return result;
}

const handOver = ({ by = olga, to = milo, leave, managed = false, deps }: Call = {}) =>
  call(
    managed ? 'handOverManaged' : 'handOver',
    {
      user: { id: by, role: SystemRoles.USER },
      params: { projectId },
      body: { userId: to, leave },
    },
    { ...(managed && { hasCapability: async () => true }), ...deps },
  );

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  methods = createMethods(mongoose);
  await projects().createIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

beforeEach(async () => {
  await Promise.all(
    Object.values(mongoose.connection.collections).map((collection) => collection.deleteMany({})),
  );
  audit = [];
  await methods.seedDefaultRoles();
  await mongoose.models.User.create(
    [olga, milo, eva, adam].map((_id, index) => ({
      _id,
      name: ['Olga', 'Milo', 'Eva', 'Adam'][index],
      email: `${_id}@example.com`,
      provider: 'local',
      role: SystemRoles.USER,
    })),
  );
  const project = await methods.createChatProject(olga, { name: 'Secret plan' });
  projectId = String(project._id);
  await letIn(milo);
  await letIn(eva, AccessRoleIds.PROJECT_EDITOR);
});

describe('handing a project over', () => {
  it('makes the member the owner and keeps the old owner as an editor', async () => {
    expect(await handOver()).toEqual({ status: 200, body: { projectId, owner: milo } });
    expect((await stored()).user).toBe(milo);
    expect(await accessOf(milo)).toMatchObject({ ok: true, owner: true });
    expect(await accessOf(olga)).toMatchObject({ ok: true, owner: false });
    expect(await roleOf(olga)).toBe('editor');
    expect(await roleOf(milo)).toBeUndefined();
    expect(await roleOf(eva)).toBe('editor');
  });

  it('lets the old owner leave: their chats go, a chat they shared stays', async () => {
    const chat = await addChat(olga, 'Mine');
    await mongoose.models.Message.create({
      messageId: id(),
      conversationId: chat.conversationId,
      user: olga,
      text: 'Hello',
      isCreatedByUser: true,
    });
    const shared = await methods.shareProjectChat({
      author: olga,
      projectId,
      conversationId: chat.conversationId,
      files: false,
    });
    expect(shared.ok).toBe(true);

    expect((await handOver({ leave: true })).status).toBe(200);
    expect(await accessOf(olga)).toMatchObject({ ok: false });
    expect(await roleOf(olga)).toBeUndefined();
    expect((await chats().findOne({ user: olga }).lean())?.chatProjectId).toBeUndefined();
    expect((await methods.listProjectChats(projectId, { limit: 10 })).chats).toHaveLength(1);
  });

  it('leaves the chats of somebody who stays where they are', async () => {
    await addChat(olga, 'Mine');
    await handOver();
    expect(await chats().countDocuments({ user: olga, chatProjectId: projectId })).toBe(1);
  });

  it("counts the new owner's chats from the next read on, and never the old owner's", async () => {
    await Promise.all([addChat(olga, 'One'), addChat(olga, 'Two'), addChat(milo, 'Three')]);
    await methods.assignConversationToProject(
      olga,
      (await chats().findOne({ user: olga }).lean())?.conversationId ?? '',
      projectId,
    );
    await handOver();
    const listed = await methods.listChatProjects(milo);
    expect(listed.projects).toEqual([expect.objectContaining({ conversationCount: 1 })]);
    const opened = await methods.getChatProjectGrant({ id: milo }, projectId);
    expect(opened?.project.conversationCount).toBe(1);
    expect((await methods.listChatProjects(olga)).projects).toEqual([]);
  });

  it('keeps naming everybody for the files they added', async () => {
    await projects().updateOne(
      { _id: projectId },
      {
        $set: {
          file_ids: ['of-olga', 'of-milo', 'of-eva'],
          contributed: [
            { file_id: 'of-milo', user: milo },
            { file_id: 'of-eva', user: eva },
          ],
        },
      },
    );
    await handOver();
    const refs = () => stored().then(projectFileRefs);
    const expected = [
      { file_id: 'of-olga', user: olga },
      { file_id: 'of-milo', user: milo },
      { file_id: 'of-eva', user: eva },
    ];
    expect(await refs()).toEqual(expected);
    /** And once more, which names the second owner and drops the third. */
    await handOver({ by: milo, to: eva });
    expect(await refs()).toEqual(expected);
  });

  it('puts the old owner, the new one and who did it on record, without the name', async () => {
    await handOver();
    expect(audit.map(({ outcome }) => outcome)).toEqual(['pending', 'success']);
    expect(audit[1]).toMatchObject({
      action: 'project.handed_over',
      actor: { id: olga },
      target: { type: 'project', id: projectId },
      metadata: { from: olga, to: milo },
    });
    expect(JSON.stringify(audit)).not.toContain('Secret plan');
  });

  it('does nothing when that cannot be put on record', async () => {
    const recordAuditEntry = async () => {
      throw new Error('down');
    };
    expect((await handOver({ deps: { recordAuditEntry } })).status).toBe(500);
    expect((await stored()).user).toBe(olga);
    expect(await roleOf(olga)).toBeUndefined();
  });
});

describe('who may not', () => {
  const kept = async () => {
    expect((await stored()).user).toBe(olga);
    expect(await roleOf(olga)).toBeUndefined();
    expect(audit.filter(({ outcome }) => outcome === 'success')).toEqual([]);
  };

  it.each([
    ['an editor', () => ({ by: eva }), 403, 'forbidden'],
    ['a stranger', () => ({ by: adam }), 404, 'not_found'],
    ['the owner to themself', () => ({ to: olga }), 400, 'self'],
    ['a manager to themself', () => ({ by: milo, managed: true }), 400, 'self'],
    ['to somebody who is no member', () => ({ to: adam }), 400, 'not_member'],
    [
      'a manager on the route for owners',
      () => ({ by: adam, deps: { hasCapability: async () => true } }),
      404,
      'not_found',
    ],
    [
      'a manager without the capability',
      () => ({ by: adam, managed: true, deps: { hasCapability: async () => false } }),
      404,
      'not_found',
    ],
  ] as Array<[string, () => Call, number, string]>)(
    'refuses %s',
    async (_name, input, status, code) => {
      expect(await handOver(input())).toMatchObject({ status, body: { code } });
      await kept();
    },
  );

  it('refuses a member who only comes in through a group, or whose grant ran out', async () => {
    const group = await mongoose.models.Group.create({
      name: 'Team',
      memberIds: [adam],
      source: 'local',
    });
    await letIn(String(group._id), AccessRoleIds.PROJECT_VIEWER, PrincipalType.GROUP);
    expect(await accessOf(adam)).toMatchObject({ ok: true });
    expect(await handOver({ to: adam })).toMatchObject({ body: { code: 'not_member' } });
    await grants().updateOne(
      { principalId: new mongoose.Types.ObjectId(milo) },
      { $set: { expiredAt: new Date(Date.now() - 1000) } },
    );
    expect(await handOver()).toMatchObject({ body: { code: 'not_member' } });
    await kept();
  });

  it('refuses to let an owner leave who would still get in through everyone', async () => {
    await methods.grantPermission(PrincipalType.PUBLIC, null, ResourceType.PROJECT, projectId, 1);
    expect(await handOver({ leave: true })).toMatchObject({
      status: 409,
      body: { code: 'shared_around' },
    });
    expect((await stored()).user).toBe(olga);
    expect(audit).toEqual([]);
    expect((await handOver()).status).toBe(200);
  });

  it('refuses somebody whose account is gone', async () => {
    await mongoose.models.User.deleteOne({ _id: milo });
    expect(await handOver()).toMatchObject({ body: { code: 'not_member' } });
    await kept();
  });

  it('refuses somebody whose role may not use projects', async () => {
    const getRoleByName = async () => ({ permissions: { PROJECTS: { USE: false } } });
    expect(await handOver({ deps: { getRoleByName } })).toMatchObject({
      status: 409,
      body: { code: 'no_projects' },
    });
    await kept();
  });

  it('refuses a new owner who has as many projects as they may, by their own limit', async () => {
    const getAppConfig = jest.fn(async () => ({ projects: { maxProjectsPerUser: 1 } }));
    await methods.createChatProject(milo, { name: 'His own' });
    expect(await handOver({ deps: { getAppConfig } })).toMatchObject({
      status: 409,
      body: { code: 'limit' },
    });
    expect(getAppConfig).toHaveBeenCalledWith(expect.objectContaining({ userId: milo }));
    await kept();
  });

  it('takes a free place of the new owner, whatever number the old owner had', async () => {
    const limits = { maxProjectsPerUser: 2 };
    await projects().updateOne({ _id: projectId }, { $set: { slot: 0 } });
    await methods.createChatProject(milo, { name: 'His own' }, limits);
    const getAppConfig = async () => ({ projects: limits });
    expect((await handOver({ deps: { getAppConfig } })).status).toBe(200);
    expect((await stored()).slot).toBe(1);
  });

  it('gives up the number of the old owner where nothing is limited', async () => {
    await projects().updateOne({ _id: projectId }, { $set: { slot: 0 } });
    await methods.createChatProject(milo, { name: 'His own' }, { maxProjectsPerUser: 2 });
    expect((await handOver()).status).toBe(200);
    expect((await stored()).slot).toBeUndefined();
  });
});

describe('managing projects', () => {
  it('hands a project of somebody else to a member, and the old owner stays', async () => {
    expect((await handOver({ by: adam, managed: true, leave: true })).status).toBe(200);
    expect((await stored()).user).toBe(milo);
    expect(await roleOf(olga)).toBe('editor');
    expect(await accessOf(adam)).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(audit[1]).toMatchObject({ actor: { id: adam }, metadata: { from: olga, to: milo } });
  });

  it('shows whose projects they are and how many share them, and nothing else', async () => {
    await projects().updateOne(
      { _id: projectId },
      { $set: { description: 'Hidden', instructions: 'Hidden', file_ids: ['f-1'] } },
    );
    await letIn(id(), AccessRoleIds.PROJECT_VIEWER, PrincipalType.GROUP);
    const { body } = await call('listOwned', { user: { id: adam }, query: { userId: olga } });
    expect(body).toEqual({
      total: 1,
      limit: 50,
      offset: 0,
      projects: [
        { id: projectId, name: 'Secret plan', createdAt: expect.any(String), people: 2, others: 1 },
      ],
    });
  });

  it('lists the members by name, without whoever asks', async () => {
    await letIn(adam);
    const { body } = await call(
      'listPeople',
      { user: { id: adam }, params: { projectId } },
      { hasCapability: async () => true },
    );
    expect(body).toEqual({
      people: [
        { id: eva, name: 'Eva' },
        { id: milo, name: 'Milo' },
      ],
    });
  });

  it('finds nothing in another tenant', async () => {
    const user = { id: adam, tenantId: 'other' };
    const deps = { hasCapability: async () => true };
    expect(await call('listPeople', { user, params: { projectId } }, deps)).toMatchObject({
      status: 404,
    });
    expect(await call('listOwned', { user, query: { userId: olga } })).toMatchObject({
      body: { projects: [], total: 0 },
    });
  });
});

describe('when it stops halfway', () => {
  const stop = async () => {
    throw new Error('stopped');
  };
  const finished = async () => {
    expect((await stored()).user).toBe(milo);
    expect(await roleOf(olga)).toBe('editor');
    expect(await methods.countChatProjectShares(projectId, milo)).toBe(2);
  };

  it('before the write: the old owner still owns it, sees nothing new, and repeats it', async () => {
    expect((await handOver({ deps: { moveChatProject: stop } })).status).toBe(500);
    expect((await stored()).user).toBe(olga);
    expect(await methods.countChatProjectShares(projectId, olga)).toBe(2);
    expect((await handOver()).status).toBe(200);
    await finished();
  });

  it('after the write: it is done, and what is left opens nothing', async () => {
    expect((await handOver({ deps: { dropChatProjectGrants: stop } })).status).toBe(200);
    expect(await roleOf(milo)).toBe('viewer');
    await finished();
    expect(await handOver()).toMatchObject({ status: 403 });
    /** The grant left behind must not let them back in once they leave. */
    await handOver({ by: milo, to: eva, leave: true });
    expect(await accessOf(milo)).toMatchObject({ ok: false });
  });

  it('right after the write: the old owner stays in, whether or not the answer arrived', async () => {
    const moveChatProject: typeof methods.moveChatProject = async (move) => {
      await methods.moveChatProject(move);
      return stop();
    };
    expect((await handOver({ deps: { moveChatProject } })).status).toBe(500);
    await finished();
  });

  it('after the write of somebody who leaves: their next project list moves the chats out', async () => {
    await addChat(olga, 'Mine');
    await handOver({ leave: true, deps: { releaseLostChats: stop } });
    expect(await chats().countDocuments({ user: olga, chatProjectId: projectId })).toBe(1);
    await methods.releaseLostChats(olga, { open: [] });
    expect(await chats().countDocuments({ user: olga, chatProjectId: projectId })).toBe(0);
  });

  it('takes the grant back when the write is refused', async () => {
    const moveChatProject = async () => ({ ok: false as const, error: { code: 'busy' as const } });
    expect(await handOver({ deps: { moveChatProject } })).toMatchObject({ status: 409 });
    expect(await roleOf(olga)).toBeUndefined();
  });
});

describe('in use while it is handed over', () => {
  const user = { id: olga, role: SystemRoles.USER };

  it('API runs and schedules of somebody who stays go on, and stop once they left', async () => {
    const read = projectReaderFor(user, methods);
    await handOver();
    expect(await read(olga, projectId)).toMatchObject({ name: 'Secret plan' });
    expect(await canOpenProject(user, projectId, methods)).toBe(true);
    await handOver({ by: milo, to: olga });
    await handOver({ leave: true });
    expect(await read(olga, projectId)).toBeNull();
    expect(await canOpenProject(user, projectId, methods)).toBe(false);
  });

  it.each([
    [true, undefined],
    [false, 'stays'],
  ])(
    'the last save of a running chat (leave: %s) keeps it where it now is',
    async (leave, kept) => {
      const { conversationId } = await addChat(olga, 'Running');
      await handOver({ leave });
      await methods.saveConvo(
        { userId: olga },
        { conversationId, endpoint: 'openAI', chatProjectId: projectId, title: 'Done' },
        { context: 'test' },
      );
      const chat = await chats().findOne({ conversationId }).lean();
      expect(chat).toMatchObject({ title: 'Done' });
      expect(chat?.chatProjectId ?? undefined).toBe(kept && projectId);
    },
  );
});

describe('an account that is being deleted', () => {
  const mark = (user: string) =>
    mongoose.models.User.updateOne(
      { _id: user },
      { $set: { agentTriggerDeletionStartedAt: new Date() } },
    );

  it('is no new owner', async () => {
    await mark(milo);
    expect(await handOver()).toMatchObject({ status: 400, body: { code: 'not_member' } });
    expect((await stored()).user).toBe(olga);
  });

  /** What deleting an account does, stopped where a project would be left without an owner. */
  it.each([
    ['its projects are gone', async () => undefined],
    ['the account is gone too', async () => mongoose.models.User.deleteOne({ _id: milo })],
  ])('gives the project back when it arrives after %s', async (_name, rest) => {
    await projects().updateOne({ _id: projectId }, { $set: { file_ids: ['of-olga'] } });
    const moveChatProject: typeof methods.moveChatProject = async (move) => {
      if (move.to === milo) {
        await mark(milo);
        await methods.deleteUserChatProjects(milo);
        await rest();
      }
      return methods.moveChatProject(move);
    };
    expect(await handOver({ deps: { moveChatProject } })).toMatchObject({
      status: 400,
      body: { code: 'not_member' },
    });
    const project = await stored();
    expect(project.user).toBe(olga);
    expect(projectFileRefs(project)).toEqual([{ file_id: 'of-olga', user: olga }]);
    expect(await roleOf(olga)).toBeUndefined();
    expect(audit.map(({ outcome }) => outcome)).toEqual(['pending', 'failure']);
  });

  it('gives the project back when nobody can tell, also at the second try', async () => {
    let reads = 0;
    let moves = 0;
    const getUserById: ProjectHandOverDeps['getUserById'] = async (...args) => {
      if (reads++ > 0) {
        throw new Error('database gone');
      }
      return methods.getUserById(...args);
    };
    const moveChatProject: typeof methods.moveChatProject = async (move) => {
      if (moves++ === 1) {
        throw new Error('database gone');
      }
      return methods.moveChatProject(move);
    };
    const answer = await handOver({ deps: { getUserById, moveChatProject } });
    expect(answer).toMatchObject({ status: 409, body: { code: 'busy' } });
    expect((await stored()).user).toBe(olga);
    expect(await grantsOf(olga)).toEqual([]);
    expect(audit.map(({ outcome }) => outcome)).toEqual(['pending', 'failure']);
  });

  it('hands it over when the account is found at the second try', async () => {
    let reads = 0;
    const getUserById: ProjectHandOverDeps['getUserById'] = async (...args) => {
      if (reads++ === 1) {
        throw new Error('database busy');
      }
      return methods.getUserById(...args);
    };
    expect((await handOver({ deps: { getUserById } })).status).toBe(200);
    expect(await grantsOf(olga)).toEqual([3]);
  });

  it('says that the project is gone when it went with the account', async () => {
    const moveChatProject: typeof methods.moveChatProject = async (move) => {
      const moved = await methods.moveChatProject(move);
      if (move.to === milo) {
        await mark(milo);
        await methods.deleteUserChatProjects(milo);
      }
      return moved;
    };
    expect(await handOver({ deps: { moveChatProject } })).toMatchObject({ status: 404 });
    expect(await stored()).toBeNull();
  });
});

describe('projects others would lose', () => {
  it('counts own projects that anybody else has access to', async () => {
    const count = async (user: string) => (await call('countShared', { user: { id: user } })).body;
    await methods.createChatProject(olga, { name: 'Private' });
    expect(await count(olga)).toEqual({ count: 1 });
    expect(await count(milo)).toEqual({ count: 0 });
    await handOver();
    expect(await count(olga)).toEqual({ count: 0 });
    expect(await count(milo)).toEqual({ count: 1 });
    await grants().updateMany({}, { $set: { expiredAt: new Date(Date.now() - 1000) } });
    expect(await count(milo)).toEqual({ count: 0 });
  });
});

describe('at the same moment', () => {
  /** Runs `other` once a hand-over has passed its checks, right before it changes anything. */
  const overtakenBy = (other: () => Promise<{ status: number }>): Partial<ProjectHandOverDeps> => {
    let ran = false;
    return {
      recordAuditEntry: async () => {
        if (!ran) {
          ran = true;
          expect((await other()).status).toBe(200);
        }
      },
    };
  };

  it('does not let the old owner back in when they left through another one', async () => {
    const deps = overtakenBy(() => handOver({ to: eva, leave: true }));
    expect(await handOver({ deps })).toMatchObject({ status: 404 });
    expect((await stored()).user).toBe(eva);
    expect(await accessOf(olga)).toMatchObject({ ok: false });
  });

  it.each([true, false])(
    'does not lock the old owner out when they stay through another one (leave: %s)',
    async (leave) => {
      const deps = overtakenBy(() => handOver({ to: eva }));
      expect(await handOver({ leave, deps })).toMatchObject({ status: 404 });
      expect(await grantsOf(olga)).toEqual([3]);
    },
  );

  it('keeps the old owner in when a slower request takes its own hold back', async () => {
    const holdChatProject: typeof methods.holdChatProject = async (hold) => {
      const held = await methods.holdChatProject(hold);
      expect((await handOver({ to: eva })).status).toBe(200);
      return held;
    };
    expect(await handOver({ deps: { holdChatProject } })).toMatchObject({ status: 404 });
    expect(await grantsOf(olga)).toEqual([3]);
  });

  it('two hand-overs leave one owner, and the old one keeps the place they were given', async () => {
    const results = await Promise.all([handOver({ to: milo }), handOver({ to: eva })]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, expect.any(Number)]);
    const lost = results.find(({ status }) => status !== 200);
    expect(['not_found', 'forbidden']).toContain((lost?.body as { code: string }).code);
    const { user } = await stored();
    expect([milo, eva]).toContain(user);
    expect(await roleOf(olga)).toBe('editor');
  });

  /** What others do once the project is written and before the request goes on. */
  const thenBy = (other: () => Promise<unknown>): Partial<ProjectHandOverDeps> => ({
    moveChatProject: async (move) => {
      const moved = await methods.moveChatProject(move);
      await other();
      return moved;
    },
  });

  it('leaves the new owner the access they kept when they handed it on already', async () => {
    const deps = thenBy(() => handOver({ by: milo, to: eva }));
    expect((await handOver({ deps })).status).toBe(200);
    expect((await stored()).user).toBe(eva);
    expect(await grantsOf(milo)).toEqual([3]);
    expect(await grantsOf(olga)).toEqual([3]);
  });

  it('does not let the new owner back in when they handed it on and left', async () => {
    const deps = thenBy(() => handOver({ by: milo, to: eva, leave: true }));
    expect((await handOver({ deps })).status).toBe(200);
    expect(await grantsOf(milo)).toEqual([]);
  });

  it('does not let the old owner back in when the new one removed them already', async () => {
    const remove = () =>
      methods.revokePermission({
        principalType: PrincipalType.USER,
        principalId: olga,
        resourceType: ResourceType.PROJECT,
        resourceId: projectId,
      });
    expect((await handOver({ deps: thenBy(remove) })).status).toBe(200);
    expect(await grantsOf(olga)).toEqual([]);
  });

  it('leaves an old owner who left the access the new one gave them again', async () => {
    await addChat(olga, 'Mine');
    await letIn(olga, AccessRoleIds.PROJECT_EDITOR);
    const deps = thenBy(() => letIn(olga));
    expect((await handOver({ leave: true, deps })).status).toBe(200);
    expect(await grantsOf(olga)).toEqual([1]);
    expect(await chats().countDocuments({ user: olga, chatProjectId: projectId })).toBe(1);
  });

  it('leaves no grant behind when the new owner deleted the project already', async () => {
    const deps = thenBy(() => methods.deleteChatProject(milo, projectId));
    expect((await handOver({ deps })).status).toBe(200);
    expect(await grants().countDocuments({})).toBe(0);
  });

  describe.each([
    ['the project', () => methods.deleteChatProject(olga, projectId)],
    ['the account of the old owner', () => methods.deleteUserChatProjects(olga)],
  ])('deleting %s', (_name, remove) => {
    /** Stops a deletion where it has started and nothing is cleared yet. */
    const pauseClearing = () => {
      const clear = grants().deleteMany.bind(grants());
      let reached = () => {};
      let go = () => {};
      const started = new Promise<void>((resolve) => (reached = resolve));
      const gate = new Promise<void>((resolve) => (go = resolve));
      const spy = jest.spyOn(grants(), 'deleteMany').mockImplementationOnce(((
        ...args: Parameters<typeof clear>
      ) => {
        reached();
        return gate.then(() => clear(...args));
      }) as never);
      return { started, go, restore: () => spy.mockRestore() };
    };

    it('goes through when it started first, and the hand-over is refused', async () => {
      const { started, go, restore } = pauseClearing();
      const removed = remove();
      await started;
      expect(await handOver()).toMatchObject({ status: 404, body: { code: 'not_found' } });
      expect((await stored()).user).toBe(olga);
      go();
      await removed;
      restore();
      expect(await stored()).toBeNull();
      expect(await grants().countDocuments({})).toBe(0);
    });

    it('touches nothing when the hand-over came first', async () => {
      const [theirs, mine] = [await addChat(milo, 'Theirs'), await addChat(olga, 'Mine')];
      await handOver();
      await remove();
      expect((await stored()).user).toBe(milo);
      expect(await grantsOf(olga)).toEqual([3]);
      expect(await grantsOf(eva)).toEqual([3]);
      for (const { conversationId } of [theirs, mine]) {
        expect((await chats().findOne({ conversationId }).lean())?.chatProjectId).toBe(projectId);
      }
    });

    it('can be repeated when it stopped after it started', async () => {
      const spy = jest.spyOn(grants(), 'deleteMany').mockRejectedValueOnce(new Error('stopped'));
      await expect(remove()).rejects.toThrow('stopped');
      spy.mockRestore();
      expect((await stored()).user).toBe(olga);
      await remove();
      expect(await stored()).toBeNull();
    });
  });

  it('keeps a file that is added between the read and the write', async () => {
    const update = projects().updateOne.bind(projects());
    const spy = jest.spyOn(projects(), 'updateOne').mockImplementationOnce((...args) => {
      const late = {
        $set: { file_ids: ['late'], contributed: [{ file_id: 'late', user: eva }] },
        $inc: { contextRevision: 1 },
      };
      return Promise.resolve(
        projects()
          .collection.updateOne({ _id: new mongoose.Types.ObjectId(projectId) }, late)
          .then(() => update(...args)),
      ) as never;
    });
    expect(await methods.moveChatProject({ projectId, from: olga, to: milo })).toEqual({
      ok: true,
    });
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    expect(projectFileRefs(await stored())).toEqual([{ file_id: 'late', user: eva }]);
  });

  it.each([false, true])(
    'preserves S3 picture access parity across /images, file download, and project routes after handover (leave=%s)',
    async (leave) => {
      const s3Env = { AWS_BUCKET_NAME: 'test-bucket', AWS_REGION: 'us-east-1' };
      const base = 'https://test-bucket.s3.us-east-1.amazonaws.com';
      const sig = '?X-Amz-Date=20250101T000000Z&X-Amz-Expires=120&X-Amz-Signature=expired';
      const olgaFile = 'olga-pic__photo.png';
      const evaFile = 'eva-pic__photo.png';
      const olgaKey = `images/${olga}/${olgaFile}`;
      const evaKey = `images/${eva}/${evaFile}`;

      const [olgaPic, evaPic] = await Promise.all([
        mongoose.models.File.create({
          file_id: 'olga-pic',
          user: olga,
          filename: 'olga-pic.png',
          filepath: `${base}/${olgaKey}${sig}`,
          storageKey: olgaKey,
          type: 'image/png',
          bytes: 14,
          embedded: true,
          source: FileSources.s3,
          context: FileContext.message_attachment,
        }),
        mongoose.models.File.create({
          file_id: 'eva-pic',
          user: eva,
          filename: 'eva-pic.png',
          filepath: `${base}/${evaKey}${sig}`,
          storageKey: evaKey,
          type: 'image/png',
          bytes: 14,
          embedded: true,
          source: FileSources.s3,
          context: FileContext.message_attachment,
        }),
      ]);

      await projects().updateOne(
        { _id: new mongoose.Types.ObjectId(projectId) },
        {
          $set: {
            file_ids: ['olga-pic', 'eva-pic'],
            contributed: [{ file_id: 'eva-pic', user: eva }],
          },
        },
      );

      const chat = await addChat(olga, 'Shared picture chat');
      await mongoose.models.Message.create({
        messageId: id(),
        conversationId: chat.conversationId,
        user: olga,
        text: 'Picture attached',
        isCreatedByUser: true,
        files: [
          {
            file_id: 'olga-pic',
            filepath: olgaPic.filepath,
            filename: 'olga-pic.png',
            type: 'image/png',
            source: FileSources.s3,
          },
        ],
      });
      const shared = await methods.shareProjectChat({
        author: olga,
        projectId,
        conversationId: chat.conversationId,
        files: true,
      });
      expect(shared.ok).toBe(true);
      if (!shared.ok) return;
      const sharedChatId = shared.value.chatId;

      expect((await handOver({ leave })).status).toBe(200);
      expect((await stored()).user).toBe(milo);

      const fileAccessDeps = {
        getAgents: methods.getAgents,
        getResourcePermissionsMap: async ({
          userId,
          role,
          resourceType,
          resourceIds,
        }: {
          userId: string;
          role?: string;
          resourceType: ResourceType;
          resourceIds: Array<string | { toString(): string }>;
        }) =>
          methods.getEffectivePermissionsForResources(
            await methods.getUserPrincipals({ userId, role }),
            resourceType,
            resourceIds.map(String),
          ),
      };

      const serveFile = createFileResponder({
        cleanFileName: (name) => name,
        getContentDisposition: (name, disposition) => `${disposition}; filename="${name}"`,
        getStrategyFunctions: () => ({
          getDownloadStream: async (_req, filepath) => Readable.from([`bytes:${filepath}`]),
        }),
      });
      const projectHandlers = createProjectHandlers({ ...methods, serveFile });
      const chatHandlers = createProjectChatHandlers({
        ...methods,
        getFiles: (filter: object) => methods.getFiles(filter, null, {}),
        getUserNames: async () => new Map(),
        getAppConfig: async () => undefined,
        continueChat: jest.fn(),
        serveFile,
      });

      const prevSecret = process.env.JWT_REFRESH_SECRET;
      const prev2fa = process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION;
      process.env.JWT_REFRESH_SECRET = 'handover-s3-secret';
      process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = 'false';

      try {
        const app = express();
        app.use(
          '/images',
          createImageAuthorizationMiddleware(
            { secureImageLinks: true },
            {
              getS3Images: createS3ImageResolver({ env: s3Env }),
              getS3Files: methods.getS3Files,
              canReadFile: (viewer, file) => canReadFile(viewer, file, fileAccessDeps),
              isTrashedImagePath: methods.isTrashedImagePath,
              parseCookies: (header) =>
                Object.fromEntries(header.split(';').map((part) => part.trim().split('=', 2))),
              isOpenIdReuseEnabled: () => false,
              isBanned: async () => false,
              getBasePath: () => '',
              findSession: async () => ({ _id: 'session' }),
              getUserById: methods.getUserById,
              getAgent: methods.getAgent,
              getImageConfig: async () => ({ secureImageLinks: true }),
              getUserPrincipals: methods.getUserPrincipals,
              hasCapabilityForPrincipals: methods.hasCapabilityForPrincipals,
              hasPermission: methods.hasPermission,
            },
          ),
          createS3ImageHandler({
            env: s3Env,
            getClient: () => ({
              send: async () => ({
                Body: Readable.from([Buffer.from('S3_IMAGE_BYTES')]),
                ContentLength: 14,
              }),
            }),
          }),
        );
        app.get('/projects/:projectId/files/:fileId', async (req, res) => {
          await projectHandlers.openProjectFile(
            Object.assign(req, {
              user: { id: String(req.headers.user), role: SystemRoles.USER },
            }) as never,
            res,
          );
        });
        app.get('/projects/:projectId/chats/:chatId/files/:fileId', async (req, res) => {
          await chatHandlers.openFile(
            Object.assign(req, {
              user: { id: String(req.headers.user), role: SystemRoles.USER },
            }) as never,
            res,
          );
        });

        const cookieFor = (userId: string) =>
          `refreshToken=${jwt.sign({ id: userId }, 'handover-s3-secret', { expiresIn: '1h' })}`;

        const expectedProjectStatus = (actor: string) => {
          if (actor === milo || actor === eva) return 200;
          if (actor === olga) return leave ? 404 : 200;
          return 404;
        };

        for (const actor of [olga, milo, eva, adam]) {
          const expected = expectedProjectStatus(actor);
          expect(
            (await request(app).get(`/projects/${projectId}/files/olga-pic`).set('user', actor))
              .status,
          ).toBe(expected);
          expect(
            (await request(app).get(`/projects/${projectId}/files/eva-pic`).set('user', actor))
              .status,
          ).toBe(expected);
          expect(
            (
              await request(app)
                .get(`/projects/${projectId}/chats/${sharedChatId}/files/olga-pic`)
                .set('user', actor)
            ).status,
          ).toBe(expected);

          for (const [ownerId, fileName, fileDoc] of [
            [olga, olgaFile, olgaPic],
            [eva, evaFile, evaPic],
          ] as const) {
            const downloadAllowed = await canReadFile(
              { id: actor, role: SystemRoles.USER },
              { file_id: fileDoc.file_id, user: ownerId },
              fileAccessDeps,
            );
            const imageRes = await request(app)
              .get(`/images/${ownerId}/${fileName}`)
              .set('Cookie', cookieFor(actor));
            expect(downloadAllowed).toBe(actor === ownerId);
            expect(imageRes.status).toBe(downloadAllowed ? 200 : 403);
          }
        }
      } finally {
        process.env.JWT_REFRESH_SECRET = prevSecret;
        process.env.ENFORCE_TWO_FACTOR_AUTHENTICATION = prev2fa;
      }
    },
  );
});
