import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { promises as fs } from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  logger,
  AppService,
  createModels,
  createMethods,
  tenantStorage,
  SystemCapabilities,
} from '@librechat/data-schemas';
import {
  PermissionBits,
  Permissions,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionTypes,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, IUser } from '@librechat/data-schemas';
import type { ArtifactVersionRef } from 'librechat-data-provider';
import type { GetAppConfigOptions } from '~/app/service';
import type { ChatArtifacts } from './chat';
import { createChatArtifacts, createChatArtifactHandlers } from './chat';
import { createArtifactAccess, createArtifactFilter } from './access';
import { createSharedLinkRules } from '~/shared-links/access';
import { createArtifactMount } from './origin/mount';
import { createViewLinks } from './origin';

const HOST = 'artifacts.example.net';
const ROLE = 'SHARER';
const keys = { CREDS_KEY: 'ab'.repeat(32), DOMAIN_CLIENT: 'https://chat.example.com' };
const limits = {
  fileSize: 1_000,
  versionSize: 10_000,
  files: 10,
  versions: 10,
  labelled: 5,
  uploads: 2,
};

let server: MongoMemoryServer;
let root: string;
let db: AllMethods;
let base: AppConfig;
let chats: ChatArtifacts;
let enabled: boolean;
let publicLinks: Record<string, unknown>;
const env: NodeJS.ProcessEnv = {};
const banned = new Set<string>();
const managers = new Set<string>();
const before = process.env.ALLOW_SHARED_LINKS_PUBLIC;

const configNow = (): AppConfig => ({
  ...base,
  paths: { dist: root, publicPath: root, uploads: root, imageOutput: root },
  exhibits: exhibitsConfigSchema.parse({
    enabled,
    publicLinks,
    origin: { url: `https://${HOST}` },
  }),
});
const getAppConfig = jest.fn(async (_options?: GetAppConfigOptions) => configNow());
const isBanned = async (id: string): Promise<boolean> => banned.has(id);
const check: ReturnType<typeof createArtifactAccess> = (...args) =>
  createArtifactAccess({
    db,
    hasCapability: async ({ id }, capability) =>
      capability === SystemCapabilities.MANAGE_ARTIFACTS && managers.has(id),
  })(...args);

const setRole = (rights: Partial<Record<Permissions, boolean>>) =>
  db.updateAccessPermissions(ROLE, {
    [PermissionTypes.ARTIFACTS]: {
      [Permissions.USE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
      ...rights,
    },
    [PermissionTypes.SHARED_LINKS]: { [Permissions.SHARE_PUBLIC]: true },
  });

async function seed(): Promise<void> {
  await db.seedDefaultRoles();
  await db.createRoleByName({ name: ROLE, permissions: {} });
  await setRole({});
}

beforeAll(async () => {
  logger.silent = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'exhibit-chat-'));
  await fs.mkdir(path.join(root, 'exhibit'));
  const bundle = { 'src/exhibit/reader/main.tsx': { file: 'main-1.js' } };
  await Promise.all([
    fs.writeFile(path.join(root, 'exhibit/manifest.json'), JSON.stringify(bundle)),
    fs.writeFile(path.join(root, 'exhibit/view.js'), ''),
    fs.writeFile(path.join(root, 'exhibit/shim.js'), ''),
    fs.writeFile(path.join(root, 'exhibit/mark.js'), ''),
    fs.writeFile(path.join(root, 'exhibit/check.js'), ''),
    fs.writeFile(path.join(root, 'exhibit/visual.js'), ''),
  ]);
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  base = await AppService({ config: {} });
});

afterAll(async () => {
  if (before === undefined) {
    delete process.env.ALLOW_SHARED_LINKS_PUBLIC;
  } else {
    process.env.ALLOW_SHARED_LINKS_PUBLIC = before;
  }
  await mongoose.disconnect();
  await server.stop();
  await fs.rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  enabled = true;
  publicLinks = { enabled: true };
  process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
  env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
  delete env.ALLOW_SHARED_LINKS;
  delete env.TENANT_ISOLATION_STRICT;
  banned.clear();
  managers.clear();
  jest.restoreAllMocks();
  getAppConfig.mockImplementation(async () => configNow());
  await mongoose.connection.dropDatabase();
  await seed();
  chats = createChatArtifacts({
    db,
    env,
    check,
    isBanned,
    getAppConfig,
    filter: createArtifactFilter({ db }),
    rules: createSharedLinkRules({ mongoose }),
  });
});

const models = () => mongoose.models;

const join = async (name: string, tenantId?: string): Promise<IUser> =>
  models().User.create({
    name,
    role: ROLE,
    tenantId,
    email: `${name}@example.com`,
    provider: 'local',
  });

const sharer = ({ id, role = '', tenantId }: IUser) => ({
  id,
  role,
  tenantId,
  idOnTheSource: null,
});

async function grant(
  to: IUser | 'everyone',
  type: ResourceType,
  resource: string,
  as: AccessRoleIds,
): Promise<void> {
  const role = await db.findRoleByIdentifier(as);
  if (!role) {
    throw new Error(`${as} was not seeded`);
  }
  const who = to === 'everyone' ? null : to.id;
  const kind = who ? PrincipalType.USER : PrincipalType.PUBLIC;
  await db.grantPermission(kind, who, type, resource, role.permBits, who ?? resource);
}

const revoke = (resourceType: ResourceType, resourceId: string) =>
  db.deleteAclEntries({ resourceType, resourceId });

interface Made extends ArtifactVersionRef {
  resource: string;
}

/** An artifact with two versions. The chats here show version 1. */
async function make(owner: IUser, title = 'Report'): Promise<Made> {
  const made = await db.createArtifact(
    {
      title,
      kind: 'html',
      author: owner.id,
      description: 'Internal notes',
      files: [{ path: 'index.html', content: 'First' }],
    },
    limits,
  );
  if (!made.ok) {
    throw new Error(made.error.code);
  }
  const { artifactId, _id } = made.value.artifact;
  const files = [{ path: 'index.html', content: 'Second' }];
  await db.publishArtifact({ artifactId, baseVersion: 1, user: owner.id, files }, limits);
  await grant(owner, ResourceType.ARTIFACT, _id.toString(), AccessRoleIds.ARTIFACT_OWNER);
  return { artifactId, version: 1, resource: _id.toString() };
}

interface Shared {
  owner: IUser;
  made: Made;
  shareId: string;
  linkId: string;
}

async function share(to: IUser | 'everyone' = 'everyone', tenantId?: string): Promise<Shared> {
  const owner = await join('owner', tenantId);
  const made = await make(owner);
  const { artifactId, version } = made;
  const shareId = 'share_0123456789';
  const link = await models().SharedLink.create({
    shareId,
    conversationId: 'conversation_1',
    user: owner.id,
    artifacts: [{ artifactId, version }],
  });
  const linkId = link._id.toString();
  await grant(to, ResourceType.SHARED_LINK, linkId, AccessRoleIds.SHARED_LINK_VIEWER);
  return { owner, made, shareId, linkId };
}

/** A chat whose one message made these. */
const show = (owner: IUser, shown: ArtifactVersionRef[]) =>
  models().Message.create({
    messageId: 'message_1',
    conversationId: 'conversation_1',
    user: owner.id,
    content: shown.map(({ artifactId: artifact_id, version }) => ({
      type: 'tool_call',
      tool_call: {
        name: 'create_artifact',
        output: JSON.stringify({ artifact_id, version, kind: 'html', title: 'T' }),
      },
    })),
  });

/** A server with a memory of its own: what answers the chat, and what serves the artifact. */
async function start() {
  const config = configNow();
  const failed = jest.fn();
  const handlers = createChatArtifactHandlers({
    chats,
    logger: { error: failed },
    views: createViewLinks(keys),
  });
  const origin = express();
  const mount = createArtifactMount({
    db,
    check,
    isBanned,
    getAppConfig,
    env: keys,
    logger: { error: failed },
    store: { read: async () => Buffer.alloc(0) },
    loadConfig: async () => config,
    openPublicLink: async () => null,
    openChatArtifact: chats.open,
  });
  await mount(origin, config);

  const ask = async (
    { shareId, made }: Pick<Shared, 'shareId' | 'made'>,
    reader?: IUser,
    version: number | string = made.version,
  ): Promise<request.Response> => {
    const app = express();
    app.get('/:shareId/artifacts/:artifactId/versions/:version', (req, res, next) => {
      const user = reader && Object.assign(reader, { id: reader.id });
      handlers.view(Object.assign(req, { config, user }), res).catch(next);
    });
    return request(app).get(`/${shareId}/artifacts/${made.artifactId}/versions/${version}`);
  };
  const load = (url: string): request.Test =>
    request(origin)
      .get(new URL(url).pathname.replace(/view$/, 'files/index.html'))
      .set({ Host: HOST, 'Sec-Fetch-Dest': 'iframe' });
  return { ask, load, failed };
}

describe('an artifact that was shared with a chat', () => {
  it('identifies an archived artifact that a public chat will show again', async () => {
    const shared = await share();
    const { artifactId } = shared.made;
    const { ask } = await start();
    await db.setArtifactArchived(artifactId, true);
    expect((await ask(shared)).status).toBe(404);
    const artifact = await db.getArtifact(artifactId);
    if (!artifact) {
      throw new Error('Missing archived artifact');
    }
    const other = await make(shared.owner, 'Other');
    await models().SharedLink.updateOne({ _id: shared.linkId }, { $push: { artifacts: other } });
    const waiting = await chats.waiting(artifact, configNow());
    await db.setArtifactArchived(artifactId, false);
    expect((await ask(shared)).status).toBe(200);
    expect(waiting).toBe('yes');
    await models().SharedLink.updateOne({ _id: shared.linkId }, { expiredAt: new Date(1) });
    expect(await chats.waiting(artifact, configNow())).toBe('no');
  });

  async function restore(shared: Shared, reader: IUser) {
    const { ask } = await start();
    const { artifactId } = shared.made;
    const artifact = await db.setArtifactArchived(artifactId, true);
    if (!artifact) {
      throw new Error('Missing archived artifact');
    }
    const archived = (await ask(shared, reader)).status;
    const waiting = await chats.waiting(artifact, configNow());
    await db.setArtifactArchived(artifactId, false);
    return { archived, waiting, restored: (await ask(shared, reader)).status };
  }

  it.each([PrincipalType.USER, PrincipalType.GROUP, PrincipalType.ROLE])(
    'asks before restoring a chat shared with a %s',
    async (kind) => {
      const reader = await join('reader');
      const shared = await share(reader);
      const { owner, linkId } = shared;
      await setRole({ [Permissions.SHARE_PUBLIC]: false });
      if (kind !== PrincipalType.USER) {
        await revoke(ResourceType.SHARED_LINK, linkId);
        const principal =
          kind === PrincipalType.GROUP
            ? (
                await db.createGroup({ name: 'Team', source: 'local', memberIds: [reader.id] })
              )._id.toString()
            : ROLE;
        await db.grantPermission(
          kind,
          principal,
          ResourceType.SHARED_LINK,
          linkId,
          PermissionBits.VIEW,
          owner.id,
        );
      }
      expect(await restore(shared, reader)).toEqual({
        archived: 404,
        waiting: 'yes',
        restored: 200,
      });
    },
  );

  it.each(['guest access', 'public artifact links'])(
    'counts signed-in readers of a public chat with %s off',
    async (setting) => {
      if (setting === 'guest access') {
        env.ALLOW_SHARED_LINKS_PUBLIC = process.env.ALLOW_SHARED_LINKS_PUBLIC = 'false';
      } else {
        publicLinks = { enabled: false };
      }
      const shared = await share();
      expect(await restore(shared, await join('reader', 'b'))).toEqual({
        archived: 404,
        waiting: 'yes',
        restored: 200,
      });
    },
  );

  it('uses the public share permission even when a public chat also names the reader', async () => {
    const shared = await share();
    const reader = await join('reader');
    await grant(reader, ResourceType.SHARED_LINK, shared.linkId, AccessRoleIds.SHARED_LINK_VIEWER);
    await setRole({ [Permissions.SHARE_PUBLIC]: false });
    expect(await restore(shared, reader)).toEqual({ archived: 404, waiting: 'no', restored: 404 });
  });

  it('ignores a chat only its owner can open', async () => {
    const shared = await share();
    await revoke(ResourceType.SHARED_LINK, shared.linkId);
    await grant(
      shared.owner,
      ResourceType.SHARED_LINK,
      shared.linkId,
      AccessRoleIds.SHARED_LINK_OWNER,
    );
    expect(await restore(shared, await join('reader'))).toEqual({
      archived: 404,
      waiting: 'no',
      restored: 404,
    });
  });

  it.each<Reason>([
    ['the sharer is banned', ({ owner }) => banned.add(owner.id)],
    ['the role loses sharing', () => setRole({ [Permissions.SHARE]: false })],
    ['the artifact grant is revoked', ({ made }) => revoke(ResourceType.ARTIFACT, made.resource)],
    [
      'the chat grant expires',
      ({ linkId }) =>
        models().AclEntry.updateMany({ resourceId: linkId }, { expiredAt: new Date(1) }),
    ],
    ['shared links are off', () => (env.ALLOW_SHARED_LINKS = 'false')],
    ['artifacts are off', () => (enabled = false)],
  ])('does not ask about a named reader when %s', async (_reason, change) => {
    const reader = await join('reader');
    const shared = await share(reader);
    await change(shared);
    expect(await restore(shared, reader)).toEqual({ archived: 404, waiting: 'no', restored: 404 });
  });

  it('reads recent restricted chat and publisher grants from the primary before restoring', async () => {
    const shared = await share(await join('reader'));
    const artifact = await db.setArtifactArchived(shared.made.artifactId, true);
    if (!artifact) {
      throw new Error('Missing archived artifact');
    }
    const acl = models().AclEntry.collection;
    const chatsRead = jest.spyOn(acl, 'distinct');
    const grantsRead = jest.spyOn(acl, 'find');
    const primary = expect.objectContaining({
      readPreference: expect.objectContaining({ mode: 'primary' }),
    });
    expect(await chats.waiting(artifact, configNow())).toBe('yes');
    expect(chatsRead).toHaveBeenCalledWith(
      'resourceId',
      expect.objectContaining({ resourceType: ResourceType.SHARED_LINK, $or: expect.any(Array) }),
      primary,
    );
    expect(grantsRead).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType: ResourceType.ARTIFACT }),
      primary,
    );
  });

  it('checks the artifact tenant when the restorer has no tenant context', async () => {
    const shared = await tenantStorage.run({ tenantId: 'a' }, async () => {
      await seed();
      return share('everyone', 'a');
    });
    expect(await restore(shared, await join('reader', 'b'))).toEqual({
      archived: 404,
      waiting: 'yes',
      restored: 200,
    });
  });

  it('excludes other tenants before counting chats or checking for legacy shares', async () => {
    const shared = await share();
    await models().SharedLink.collection.insertOne({
      user: shared.owner.id,
      shareId: 'foreign',
      conversationId: 'foreign',
      artifacts: [shared.made],
      tenantId: 'other',
      isPublic: true,
    });
    publicLinks = { enabled: true, maxRestoreChats: 1 };
    expect(await restore(shared, await join('reader'))).toEqual({
      archived: 404,
      waiting: 'yes',
      restored: 200,
    });
  });

  it('asks when the chat limit is exceeded or a legacy share needs migration', async () => {
    const { made, owner } = await share();
    const artifact = await db.setArtifactArchived(made.artifactId, true);
    if (!artifact) {
      throw new Error('Missing archived artifact');
    }
    await models().SharedLink.create({
      user: owner.id,
      shareId: 'another',
      conversationId: 'another',
      artifacts: [made],
    });
    publicLinks = { enabled: true, maxRestoreChats: 1 };
    expect(await chats.waiting(artifact, configNow())).toBe('maybe');
    publicLinks = { enabled: true };
    await models().SharedLink.collection.updateOne(
      { shareId: 'another' },
      { $set: { isPublic: true } },
    );
    expect(await chats.waiting(artifact, configNow())).toBe('maybe');
  });

  it.each<[string, (shared: Shared) => Promise<IUser | undefined>]>([
    ['a visitor without an account', async () => undefined],
    ['someone with an account', async () => join('reader')],
    ['someone of another tenant', async () => join('reader', 'b')],
    ['the owner', async ({ owner }) => owner],
  ])('opens for %s, who learns nothing else', async (_name, find) => {
    const shared = await share();
    const reader = await find(shared);
    const { ask, load } = await start();
    const answer = await ask(shared, reader);
    expect(answer.status).toBe(200);
    expect(answer.headers['cache-control']).toBe('private, no-store');
    expect(answer.body).toEqual({
      title: 'Report',
      kind: 'html',
      url: expect.stringMatching(/^https:\/\/artifacts\.example\.net\/exhibit\/.+\/view$/),
      expiresAt: expect.any(String),
    });
    const page = await load(answer.body.url);
    expect(page.status).toBe(200);
    expect(page.text).toContain('First');

    const { made, owner, shareId } = shared;
    const seen = [answer.text, page.text, JSON.stringify(page.headers)].join('\n');
    for (const secret of [made.artifactId, owner.id, shareId, reader?.id ?? owner.id]) {
      expect(seen).not.toContain(secret);
    }
  });

  it('opens in the tenant of the chat, and gives its reader no right on the artifact', async () => {
    const shared = await tenantStorage.run({ tenantId: 'a' }, async () => {
      await seed();
      return share('everyone', 'a');
    });
    const reader = await join('reader', 'b');
    const { ask, load } = await start();
    const answer = await ask(shared, reader);
    expect((await load(answer.body.url)).status).toBe(200);
    const access = await check(sharer(reader), shared.made.resource, 'content');
    expect(access).toEqual({ ok: false, error: { code: 'not_found' } });
  });

  /** Past the guard that keeps every other update from doing this. */
  const move = ({ _id }: IUser, tenantId: string) =>
    models().User.collection.updateOne({ _id }, { $set: { tenantId } });

  it('is closed when the person who shared belongs to another tenant than the chat', async () => {
    const shared = await tenantStorage.run({ tenantId: 'a' }, async () => {
      await seed();
      return share('everyone', 'a');
    });
    expect(await after(() => move(shared.owner, 'b'), shared)).toEqual(closed);
  });

  it('looks nothing up without a tenant where tenants are strict', async () => {
    const shared = await share();
    const { ask, load, failed } = await start();
    const { url } = (await ask(shared)).body;
    env.TENANT_ISOLATION_STRICT = 'true';
    const lookups = (['getUserById', 'getArtifacts', 'getRoleByName'] as const).map((name) =>
      jest.spyOn(db, name),
    );
    const reader = await join('reader');
    for (const answer of [await ask(shared), await ask(shared, reader), await load(url)]) {
      expect(answer.status).toBe(404);
    }
    expect(await chats.mayShow({ id: shared.owner.id }, { isSignedIn: true })).toBe(false);
    for (const lookup of lookups) {
      expect(lookup).not.toHaveBeenCalled();
    }
    expect(failed).not.toHaveBeenCalled();
  });

  it('opens where tenants are strict, for a chat and a reader that have one', async () => {
    env.TENANT_ISOLATION_STRICT = 'true';
    const shared = await tenantStorage.run({ tenantId: 'a' }, async () => {
      await seed();
      return share('everyone', 'a');
    });
    const { ask } = await start();
    expect((await ask(shared)).status).toBe(200);
    expect((await ask(shared, await join('reader', 'b'))).status).toBe(200);
    expect((await ask(shared, await join('stranger'))).status).toBe(404);
    const reader = await join('visitor', 'b');
    await tenantStorage.run({ tenantId: 'a' }, async () => {
      expect(await restore(shared, reader)).toEqual({
        archived: 404,
        waiting: 'yes',
        restored: 200,
      });
    });
  });

  /** Each of these alone closes an artifact for which everything else is in order. */
  type Reason = [string, (shared: Shared) => unknown];
  const reasons: Reason[] = [
    ['artifacts are switched off', () => (enabled = false)],
    ['shared links are switched off', () => (env.ALLOW_SHARED_LINKS = 'false')],
    ['the chat is no longer shared', ({ linkId }) => db.deleteSharedLinkById(linkId)],
    [
      'the link of the chat has ended',
      ({ linkId }) => models().SharedLink.updateOne({ _id: linkId }, { expiredAt: new Date(1) }),
    ],
    [
      'the link was updated without artifacts',
      ({ linkId }) => models().SharedLink.updateOne({ _id: linkId }, { $unset: { artifacts: 1 } }),
    ],
    [
      'the link includes only another version',
      ({ linkId }) =>
        models().SharedLink.updateOne({ _id: linkId }, { $set: { 'artifacts.0.version': 2 } }),
    ],
    ['the artifact is archived', ({ made }) => db.setArtifactArchived(made.artifactId, true)],
    ['the artifact is being deleted', ({ made }) => db.tombstoneArtifact(made.artifactId)],
    [
      'the version is gone',
      ({ made: { artifactId } }) => models().ArtifactVersion.deleteOne({ artifactId, number: 1 }),
    ],
    ['the person who shared is banned', ({ owner }) => banned.add(owner.id)],
    ['that person is gone', ({ owner }) => models().User.deleteOne({ _id: owner._id })],
    ['that person belongs to a tenant now, and the chat does not', ({ owner }) => move(owner, 'b')],
    [
      'the account of that person is being deleted',
      ({ owner }) =>
        models().User.updateOne(
          { _id: owner._id },
          { $set: { agentTriggerDeletionStartedAt: new Date() } },
        ),
    ],
    ['the role may not use artifacts', () => setRole({ [Permissions.USE]: false })],
    [
      'that person may only edit it now',
      ({ owner, made }) =>
        grant(owner, ResourceType.ARTIFACT, made.resource, AccessRoleIds.ARTIFACT_EDITOR),
    ],
    [
      'that person has lost the grant, and manages artifacts',
      ({ owner, made }) => {
        managers.add(owner.id);
        return revoke(ResourceType.ARTIFACT, made.resource);
      },
    ],
  ];
  const visitors: Reason[] = [
    ['the role may not share with everyone', () => setRole({ [Permissions.SHARE_PUBLIC]: false })],
    ['public links of artifacts are switched off', () => (publicLinks = { enabled: false })],
    ['chats need a sign-in', () => (process.env.ALLOW_SHARED_LINKS_PUBLIC = 'false')],
    ['the chat is for named people now', ({ linkId }) => revoke(ResourceType.SHARED_LINK, linkId)],
  ];
  const named: Reason[] = [
    ['the role may not share', () => setRole({ [Permissions.SHARE]: false })],
    ['the reader is not one of them', ({ linkId }) => revoke(ResourceType.SHARED_LINK, linkId)],
  ];

  /** How an artifact that was open answers after a change. */
  async function after(
    change: Reason[1],
    shared: Shared,
    reader?: IUser,
  ): Promise<{ old: number; asked: number; body: unknown }> {
    const { ask, load } = await start();
    const opened = await ask(shared, reader);
    if (opened.status !== 200) {
      throw new Error('It was not open before the change');
    }
    await change(shared);
    const old = await load(opened.body.url);
    const { status, body } = await ask(shared, reader);
    return { old: old.status, asked: status, body };
  }
  /** The address from before is refused like a new one, by a server that remembers nothing. */
  const closed = { old: 404, asked: 404, body: { error: { code: 'not_found' } } };

  it.each([...reasons, ...visitors])('is closed to a visitor when %s', async (_reason, change) => {
    expect(await after(change, await share())).toEqual(closed);
  });

  it.each([...reasons, ...named])(
    'is closed to people the chat was shared with when %s',
    async (_reason, change) => {
      const reader = await join('reader');
      expect(await after(change, await share(reader), reader)).toEqual(closed);
    },
  );

  it.each<[string, (reader: IUser) => unknown]>([
    ['is banned', (reader) => banned.add(reader.id)],
    ['is gone', (reader) => models().User.deleteOne({ _id: reader._id })],
    [
      'has a new password',
      (reader) =>
        models().User.updateOne({ _id: reader._id }, { credentialsChangedAt: new Date() }),
    ],
  ])('is closed at an address from before its reader %s', async (_reason, change) => {
    const reader = await join('reader');
    const shared = await share(reader);
    const { ask, load } = await start();
    const { url } = (await ask(shared, reader)).body;
    await change(reader);
    expect((await load(url)).status).toBe(404);
  });

  it('stays closed to people the chat was not shared with, and to visitors', async () => {
    const shared = await share(await join('reader'));
    const { ask } = await start();
    expect((await ask(shared, await join('stranger'))).status).toBe(404);
    expect((await ask(shared)).status).toBe(404);
  });

  it('opens for the people of a chat also where nothing may be shared with everyone', async () => {
    publicLinks = { enabled: false };
    await setRole({ [Permissions.SHARE_PUBLIC]: false });
    const reader = await join('reader');
    const { ask } = await start();
    expect((await ask(await share(reader), reader)).status).toBe(200);
  });

  it('closes within 30 seconds on a server that has just shown it', async () => {
    const shared = await share();
    const { ask, load } = await start();
    const { url } = (await ask(shared)).body;
    expect((await load(url)).status).toBe(200);
    await db.deleteSharedLinkById(shared.linkId);
    const later = Date.now() + 30_000;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    expect((await load(url)).status).toBe(404);
  });

  it('is refused without a lookup when the address makes no sense', async () => {
    const shared = await share();
    const open = jest.spyOn(chats, 'open');
    const { ask } = await start();
    for (const version of ['0', '-1', '1.5', 'live', '1e999']) {
      expect((await ask(shared, undefined, version)).status).toBe(404);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it('says that the server failed when a lookup fails, and opens after that', async () => {
    const shared = await share();
    const { ask, failed } = await start();
    getAppConfig.mockRejectedValueOnce(new Error('down'));
    const answer = await ask(shared);
    expect(answer.status).toBe(500);
    expect(answer.body).toEqual({ error: { code: 'server_error' } });
    expect(failed).toHaveBeenCalledTimes(1);
    expect((await ask(shared)).status).toBe(200);
  });
});

describe('choosing what a chat shares', () => {
  it('takes the artifacts that the person may share, at the versions the chat shows', async () => {
    const owner = await join('owner');
    const own = await make(owner, 'Own');
    const archived = await make(owner, 'Archived');
    const foreign = await make(await join('colleague'), 'Foreign');
    await db.setArtifactArchived(archived.artifactId, true);
    await grant(owner, ResourceType.ARTIFACT, foreign.resource, AccessRoleIds.ARTIFACT_EDITOR);
    const ref = ({ artifactId }: Pick<Made, 'artifactId'>, version = 1): ArtifactVersionRef => ({
      artifactId,
      version,
    });
    const gone = ref({ artifactId: 'artifact_gone' });
    const shown = [ref(own), ref(own, 2), ref(archived), ref(foreign), gone];
    expect(await chats.choose(sharer(owner))(shown)).toEqual([ref(own), ref(own, 2)]);
  });

  it('takes none when artifacts are off or the role does not allow it', async () => {
    const owner = await join('owner');
    const { artifactId, version } = await make(owner);
    const choose = () => chats.choose(sharer(owner))([{ artifactId, version }]);
    expect(await choose()).toHaveLength(1);
    enabled = false;
    expect(await choose()).toEqual([]);
    enabled = true;
    /** A new link is for everyone, as the role says. */
    await setRole({ [Permissions.SHARE_PUBLIC]: false });
    expect(await choose()).toEqual([]);
  });

  it('asks for the right to share with everyone only for a link that is for everyone', async () => {
    const { owner, made, linkId } = await share(await join('reader'));
    const { artifactId, version } = made;
    await setRole({ [Permissions.SHARE_PUBLIC]: false });
    const choose = () => chats.choose(sharer(owner), linkId)([{ artifactId, version }]);
    expect(await choose()).toHaveLength(1);
    await grant('everyone', ResourceType.SHARED_LINK, linkId, AccessRoleIds.SHARED_LINK_VIEWER);
    expect(await choose()).toEqual([]);
  });

  it('chooses again when a link for named people has become one for everyone', async () => {
    const reader = await join('reader');
    const { owner, made, linkId } = await share(reader);
    const { artifactId, version } = made;
    await show(owner, [{ artifactId, version }]);
    await setRole({ [Permissions.SHARE_PUBLIC]: false });
    const linkNow = () => models().SharedLink.findById(linkId).lean();
    const update = async () => {
      const { shareId } = await linkNow();
      const choose = chats.choose(sharer(owner), linkId);
      await db.updateSharedLink(
        owner.id,
        shareId,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        choose,
      );
      const { artifacts, ...link } = await linkNow();
      return { made, shareId: link.shareId, artifacts };
    };
    const { ask } = await start();
    const forPeople = await update();
    expect(forPeople.artifacts).toEqual([{ artifactId, version }]);
    expect((await ask(forPeople, reader)).status).toBe(200);

    await grant('everyone', ResourceType.SHARED_LINK, linkId, AccessRoleIds.SHARED_LINK_VIEWER);
    /** Closed at once, for the people from before too, and gone from the list at the next update. */
    expect((await ask(forPeople, reader)).status).toBe(404);
    expect((await ask(forPeople)).status).toBe(404);
    expect((await update()).artifacts ?? []).toEqual([]);

    await setRole({});
    const forEveryone = await update();
    expect(forEveryone.artifacts).toEqual([{ artifactId, version }]);
    expect((await ask(forEveryone)).status).toBe(200);
  });

  it('reads as often for fifty artifacts as for one', async () => {
    const owner = await join('owner');
    const made: Made[] = [];
    for (let count = 0; count < 50; count++) {
      made.push(await make(owner));
    }
    const readsOf = async (run: () => Promise<unknown>): Promise<string[]> => {
      const reads: string[] = [];
      mongoose.set('debug', (collection: string, method: string) => {
        if (method.startsWith('find')) {
          reads.push(`${collection}.${method}`);
        }
      });
      await run().finally(() => mongoose.set('debug', false));
      return reads.sort();
    };
    const choose = chats.choose(sharer(owner));
    const one = await readsOf(() => choose(made.slice(0, 1)));
    expect(await readsOf(() => choose(made))).toEqual(one);
    const once = ['aclentries.find', 'artifacts.find', 'groups.find'];
    /** The role is asked for both links and artifacts. It comes from a cache in the application. */
    expect(one).toEqual([...once, 'roles.findOne', 'roles.findOne']);

    await show(owner, made);
    const offer = () => chats.offer(sharer(owner), 'conversation_1');
    expect(await offer()).toEqual({ shown: 50, allowed: 50 });
    expect(await readsOf(offer)).toEqual([
      ...once,
      'messages.find',
      'roles.findOne',
      'roles.findOne',
      'sharedlinks.findOne',
    ]);
  });

  it('tells the owner of a chat how many there are, and nobody else', async () => {
    const owner = await join('owner');
    const { artifactId } = await make(owner);
    await show(owner, [
      { artifactId, version: 1 },
      { artifactId, version: 2 },
      { artifactId: 'artifact_gone', version: 1 },
    ]);
    const offer = (user: IUser) => chats.offer(sharer(user), 'conversation_1');
    expect(await offer(owner)).toEqual({ shown: 2, allowed: 1 });
    expect(await offer(await join('stranger'))).toEqual({ shown: 0, allowed: 0 });
  });

  it('shares nothing unless the request says exactly so', () => {
    const { chosen } = createChatArtifactHandlers({
      chats,
      views: () => null,
      logger: { error: jest.fn() },
    });
    const ask = (body: unknown) =>
      chosen({ body, user: { id: 'user_1', role: ROLE } } as Parameters<typeof chosen>[0]);
    expect(ask({ includeArtifacts: true })).toEqual(expect.any(Function));
    for (const body of [undefined, {}, { includeArtifacts: 'true' }, { includeArtifacts: 1 }]) {
      expect(ask(body)).toBeUndefined();
    }
  });
});

describe('whether a reader can open artifacts in shared chats', () => {
  it.each([
    [true, true, true, true],
    [true, true, false, true],
    [true, false, true, true],
    [true, false, false, false],
    [false, true, true, false],
  ])('artifacts %s, public links %s, signed in %s: %s', async (on, open, isSignedIn, expected) => {
    const { id } = await join('owner');
    enabled = on;
    publicLinks = { enabled: open };
    expect(await chats.mayShow({ id }, { isSignedIn })).toBe(expected);
  });

  it('follows the settings of the sharer, who may have artifacts by their role alone', async () => {
    const { id } = await join('owner', 'tenant_a');
    const off = configNow();
    off.exhibits = exhibitsConfigSchema.parse({});
    getAppConfig.mockImplementation(async (options?: GetAppConfigOptions) =>
      options?.role === ROLE && options.userId === id && options.tenantId === 'tenant_a'
        ? configNow()
        : off,
    );
    const mayShow = (tenantId?: string) =>
      tenantStorage.run({ tenantId: 'tenant_a' }, async () =>
        chats.mayShow({ id, tenantId }, { isSignedIn: true }),
      );
    expect(await mayShow('tenant_a')).toBe(true);
    expect(await mayShow()).toBe(false);
  });

  it('is no for a person who is gone or banned, and fails when the settings cannot be read', async () => {
    const { id } = await join('owner');
    const mayShow = (sharerId?: string) => chats.mayShow({ id: sharerId }, { isSignedIn: true });
    expect(await mayShow()).toBe(false);
    expect(await mayShow(new mongoose.Types.ObjectId().toString())).toBe(false);
    getAppConfig.mockRejectedValueOnce(new Error('down'));
    await expect(mayShow(id)).rejects.toThrow('down');
    banned.add(id);
    expect(await mayShow(id)).toBe(false);
  });
});
