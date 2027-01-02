import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { promises as fs } from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  SystemCapabilities,
  tenantStorage,
  createMethods,
  createModels,
  AppService,
  logger,
} from '@librechat/data-schemas';
import {
  Permissions,
  SystemRoles,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionBits,
  PermissionTypes,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type { Store, IncrementResponse } from 'express-rate-limit';
import type {
  PublicLink,
  PublicLinks,
  OpenPublicLink,
  PublicLinkAudit,
  PublicLinkInput,
  PublicLinkOutcome,
} from './public';
import type { AdminAuditEvent } from '~/admin/audit';
import type { LinkHandlers } from './links';
import type { LinkGrant } from './origin';
import { createLinkHandlers, createLinkLimiters, createBaseConfigMiddleware } from './links';
import { createPublicAccess, createPublicLinks, publicLinkCapabilities } from './public';
import { createViewLinks, createViewTokens, createAddressReader } from './origin';
import { createArtifactAccess, createArtifactFilter } from './access';
import { createServedVersions } from './origin/versions';
import { createArtifactMount } from './origin/mount';
import { createCheckHandlers } from './check';

const DAY_MS = 86_400_000;
const ROLE = 'PUBLISHER';
const limits = {
  fileSize: 1_000,
  versionSize: 10_000,
  files: 10,
  versions: 10,
  labelled: 5,
  uploads: 2,
};

let server: MongoMemoryServer;
let db: AllMethods;
let base: AppConfig;
let links: PublicLinks;
let publicLinks: Record<string, unknown>;
let enabled: boolean;
const env: NodeJS.ProcessEnv = {};
const banned = new Set<string>();
const managers = new Set<string>();
const events: AdminAuditEvent[] = [];
let announce: jest.Mock<Promise<void>, [AdminAuditEvent]>;
let audit: PublicLinkAudit;

const configNow = (): AppConfig => ({
  ...base,
  exhibits: exhibitsConfigSchema.parse({ enabled, publicLinks }),
});
const getAppConfig = jest.fn(async () => configNow());

/** Another server: the same database, and a memory of its own. */
const openOn = (methods: AllMethods = db): OpenPublicLink =>
  createPublicAccess({
    env,
    getAppConfig,
    db: methods,
    check,
    isBanned: async (id) => banned.has(id),
  });
const manage = (methods: AllMethods = db): PublicLinks =>
  createPublicLinks({
    env,
    check,
    getAppConfig,
    db: methods,
    filter: createArtifactFilter({ db: methods }),
    isBanned: async (id) => banned.has(id),
    logger: { error: jest.fn() },
  });
const check: ReturnType<typeof createArtifactAccess> = (...args) =>
  createArtifactAccess({
    db,
    hasCapability: async ({ id }, capability) =>
      capability === SystemCapabilities.MANAGE_ARTIFACTS && managers.has(id),
  })(...args);

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  base = await AppService({ config: {} });
  links = manage();
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const setRole = (shares: boolean) =>
  db.updateAccessPermissions(ROLE, {
    [PermissionTypes.ARTIFACTS]: {
      [Permissions.USE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: shares,
    },
  });

beforeEach(async () => {
  enabled = true;
  publicLinks = { enabled: true };
  delete env.ALLOW_SHARED_LINKS;
  banned.clear();
  managers.clear();
  events.length = 0;
  announce = jest.fn(async (event) => void events.push(event));
  audit = { announce, settle: async (event) => void events.push(event) };
  jest.restoreAllMocks();
  getAppConfig.mockImplementation(async () => configNow());
  await mongoose.connection.dropDatabase();
  await db.seedDefaultRoles();
  await db.createRoleByName({ name: ROLE, permissions: {} });
  await setRole(true);
});

type Person = { id: string; role: string; tenantId?: string; idOnTheSource: null };

async function join(name: string, tenantId?: string): Promise<Person> {
  const user = await mongoose.models.User.create({
    name,
    role: ROLE,
    tenantId,
    email: `${name}@example.com`,
    provider: 'local',
  });
  return { id: user._id.toString(), role: ROLE, tenantId, idOnTheSource: null };
}

async function grant(person: Person, resource: string, as: AccessRoleIds): Promise<void> {
  const role = await db.findRoleByIdentifier(as);
  if (!role) {
    throw new Error(`${as} was not seeded`);
  }
  await db.grantPermission(
    PrincipalType.USER,
    person.id,
    ResourceType.ARTIFACT,
    resource,
    role.permBits,
    person.id,
  );
}

async function publish(artifactId: string, baseVersion: number, user: string): Promise<void> {
  const files = [{ path: 'index.html', content: `${baseVersion + 1}` }];
  const done = await db.publishArtifact({ artifactId, baseVersion, user, files }, limits);
  expect(done.ok).toBe(true);
}

/** An artifact with two versions. */
async function make(owner: Person): Promise<{ id: string; resource: string }> {
  const made = await db.createArtifact(
    {
      author: owner.id,
      title: 'Report',
      description: 'Internal notes',
      kind: 'html',
      files: [{ path: 'index.html', content: '1' }],
    },
    limits,
  );
  if (!made.ok) {
    throw new Error(made.error.code);
  }
  const { artifactId: id, _id } = made.value.artifact;
  await publish(id, 1, owner.id);
  await grant(owner, _id.toString(), AccessRoleIds.ARTIFACT_OWNER);
  return { id, resource: _id.toString() };
}

const save = (person: Person, id: string, input: Partial<PublicLinkInput> = {}) =>
  links.save(
    { user: person, config: configNow() },
    id,
    { seen: null, version: 1, ...input },
    audit,
  );

function unwrap<T>(result: PublicLinkOutcome<T>): T {
  if (!result.ok) {
    throw new Error(`Expected success, got ${result.error.code}`);
  }
  return result.value;
}

interface Shared {
  owner: Person;
  id: string;
  resource: string;
  link: PublicLink;
}

async function share(input: Partial<PublicLinkInput> = {}): Promise<Shared> {
  const owner = await join('owner');
  const { id, resource } = await make(owner);
  return { owner, id, resource, link: unwrap(await save(owner, id, input)) };
}

describe('opening a public link', () => {
  it('shows the version it names, and says nothing about people or other versions', async () => {
    const { id, link } = await share();
    expect(await openOn()(link.linkId)).toEqual({
      artifactId: id,
      tenantId: undefined,
      title: 'Report',
      kind: 'html',
      revision: link.revision,
      version: 1,
      newest: false,
      expiresAt: link.expiresAt,
    });
  });

  it('follows the live version only if that was chosen', async () => {
    const { owner, id, link } = await share({ version: null });
    expect(await openOn()(link.linkId)).toMatchObject({ version: 2, newest: true });
    await publish(id, 2, owner.id);
    expect(await openOn()(link.linkId)).toMatchObject({ version: 3, newest: true });
  });

  const artifacts = () => mongoose.models.Artifact;
  /** Asked about when a link is opened, and when an artifact is marked as public. */
  const aboutPerson: [string, (shared: Shared) => unknown][] = [
    ['the person is banned', ({ owner }) => banned.add(owner.id)],
    ['the person is gone', ({ owner }) => mongoose.models.User.deleteOne({ _id: owner.id })],
    [
      'the account of the person is being deleted',
      ({ owner }) =>
        mongoose.models.User.updateOne(
          { _id: owner.id },
          { $set: { agentTriggerDeletionStartedAt: new Date() } },
        ),
    ],
    [
      'the person is in another tenant',
      ({ owner }) =>
        /** Past the model, which does not let anybody change the tenant. */
        mongoose.models.User.collection.updateOne(
          { _id: new mongoose.Types.ObjectId(owner.id) },
          { $set: { tenantId: 'b' } },
        ),
    ],
    ['the role may not share with the public', () => setRole(false)],
    [
      'the person got a role that may not',
      ({ owner }) =>
        mongoose.models.User.updateOne({ _id: owner.id }, { $set: { role: SystemRoles.USER } }),
    ],
    [
      'the person may only edit it now',
      ({ owner, resource }) => grant(owner, resource, AccessRoleIds.ARTIFACT_EDITOR),
    ],
    ['the person lost the grant', () => db.deleteAclEntries({})],
  ];
  /** Each of these alone closes a link for which everything else is in order. */
  const reasons: [string, (shared: Shared) => unknown][] = [
    ['artifacts are switched off', () => (enabled = false)],
    ['public links are switched off', () => (publicLinks = { enabled: false })],
    ['shared links are switched off', () => (env.ALLOW_SHARED_LINKS = 'false')],
    ['the link was withdrawn', ({ id }) => db.withdrawArtifactLink(id)],
    ['the artifact is archived', ({ id }) => db.setArtifactArchived(id, true)],
    ['the artifact is being deleted', ({ id }) => db.tombstoneArtifact(id)],
    ['the artifact is gone', ({ id }) => artifacts().deleteOne({ artifactId: id })],
    [
      'the version is gone',
      ({ id }) => mongoose.models.ArtifactVersion.deleteOne({ artifactId: id, number: 1 }),
    ],
    ...aboutPerson,
  ];

  it.each(reasons)('is refused when %s', async (_reason, change) => {
    const shared = await share();
    expect(await openOn()(shared.link.linkId)).not.toBeNull();
    await change(shared);
    expect(await openOn()(shared.link.linkId)).toBeNull();
  });

  it.each(aboutPerson)('is not said to be public when %s', async (reason, change) => {
    const { id, resource, ...shared } = await share();
    const reader = await join('reader');
    await db.grantPermission(
      PrincipalType.USER,
      reader.id,
      ResourceType.ARTIFACT,
      resource,
      PermissionBits.VIEW | PermissionBits.SHARE,
      reader.id,
    );
    const artifact = { _id: new mongoose.Types.ObjectId(resource), artifactId: id };
    const isMarked = async () => (await links.among([artifact])).has(id);
    const seen = async () =>
      unwrap(await links.get({ user: reader, config: configNow() }, id))?.isBlocked;
    expect([await isMarked(), await seen()]).toEqual([true, undefined]);
    await change({ id, resource, ...shared });
    expect(await isMarked()).toBe(false);
    if (reason !== 'the person lost the grant') {
      expect(await seen()).toBe(true);
    }
  });

  it('is not saved by the right to manage artifacts', async () => {
    const { owner, link } = await share();
    managers.add(owner.id);
    await db.deleteAclEntries({});
    expect(await openOn()(link.linkId)).toBeNull();
  });

  it('ends at its end and at the limit of the deployment, also while it is remembered', async () => {
    const { link } = await share({ days: 2 });
    const open = openOn();
    expect(await open(link.linkId)).not.toBeNull();
    const later = Date.now() + 2 * DAY_MS;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    expect(await openOn()(link.linkId)).toBeNull();

    jest.restoreAllMocks();
    const owner = await join('second');
    const { id } = await make(owner);
    const endless = unwrap(await save(owner, id, { days: null }));
    expect(endless.expiresAt).toBeNull();
    publicLinks = { enabled: true, maxDays: 1 };
    expect((await openOn()(endless.linkId))?.expiresAt).toBeInstanceOf(Date);
    const shown = unwrap(await links.get({ user: owner, config: configNow() }, id));
    expect(shown?.expiresAt).toBeInstanceOf(Date);
    const tomorrow = Date.now() + DAY_MS + 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => tomorrow);
    expect(await openOn()(endless.linkId)).toBeNull();
  });

  it('fails when something cannot be looked up, and does not remember that', async () => {
    const { link } = await share();
    const open = openOn();
    getAppConfig.mockRejectedValueOnce(new Error('down'));
    await expect(open(link.linkId)).rejects.toThrow('down');
    expect(await open(link.linkId)).not.toBeNull();
    expect(getAppConfig).toHaveBeenLastCalledWith(expect.objectContaining({ failClosed: true }));
  });
});

describe('what a server remembers', () => {
  let now: number;
  let lookups: jest.Mock;
  let open: OpenPublicLink;

  beforeEach(() => {
    lookups = jest.fn((linkId: string) => db.findArtifactLinkTenant(linkId));
    open = openOn({ ...db, findArtifactLinkTenant: lookups });
    now = Date.now();
  });
  const passTime = (ms: number): void => {
    now += ms;
    const at = now;
    jest.spyOn(Date, 'now').mockImplementation(() => at);
  };
  const idOf = (number: number): string => `${number}`.padStart(32, '0');

  it('lets a withdrawn link work for 10 seconds at most', async () => {
    const { id, link } = await share();
    passTime(0);
    await Promise.all([open(link.linkId), open(link.linkId)]);
    expect(lookups).toHaveBeenCalledTimes(1);
    await db.withdrawArtifactLink(id);
    passTime(9_000);
    expect(await open(link.linkId)).not.toBeNull();
    passTime(1_000);
    expect(await open(link.linkId)).toBeNull();
    expect(lookups).toHaveBeenCalledTimes(2);
  });

  it('refuses again without a lookup for 5 seconds', async () => {
    const { id, link } = await share();
    await db.setArtifactArchived(id, true);
    passTime(0);
    expect(await open(link.linkId)).toBeNull();
    await db.setArtifactArchived(id, false);
    passTime(4_900);
    expect(await open(link.linkId)).toBeNull();
    expect(lookups).toHaveBeenCalledTimes(1);
    passTime(100);
    expect(await open(link.linkId)).not.toBeNull();
  });

  it('looks up nothing for an id of another form', async () => {
    for (const id of ['', 'short', `${idOf(1)}0`, `${idOf(1).slice(1)}$`, `${idOf(1)}\n`]) {
      expect(await open(id)).toBeNull();
    }
    expect(lookups).not.toHaveBeenCalled();
  });

  it('keeps real answers however many made-up ids are tried, and no more than 1,000 of those', async () => {
    const { link } = await share();
    passTime(0);
    await open(link.linkId);
    lookups.mockResolvedValue(null);
    for (let number = 0; number < 1_001; number++) {
      await open(idOf(number));
    }
    expect(lookups).toHaveBeenCalledTimes(1_002);
    expect(await open(link.linkId)).not.toBeNull();
    await open(idOf(1_000));
    expect(lookups).toHaveBeenCalledTimes(1_002);
    await open(idOf(0));
    expect(lookups).toHaveBeenCalledTimes(1_003);
  });
});

describe('managing a public link', () => {
  it('needs the setting, the role and the right to share this artifact', async () => {
    const [owner, editor] = [await join('owner'), await join('editor')];
    const { id, resource } = await make(owner);
    expect(await save(editor, id)).toEqual({ ok: false, error: { code: 'not_found' } });
    await grant(editor, resource, AccessRoleIds.ARTIFACT_EDITOR);
    expect(await save(editor, id)).toEqual({ ok: false, error: { code: 'forbidden' } });
    managers.add(editor.id);
    expect(await save(editor, id)).toEqual({ ok: false, error: { code: 'forbidden' } });
    const asEditor = { user: editor, config: configNow() };
    expect(await links.get(asEditor, id)).toEqual({ ok: false, error: { code: 'forbidden' } });

    await setRole(false);
    expect(await save(owner, id)).toEqual({ ok: false, error: { code: 'forbidden' } });
    await setRole(true);
    publicLinks = {};
    expect(await save(owner, id)).toEqual({ ok: false, error: { code: 'links_disabled' } });
    publicLinks = { enabled: true };
    env.ALLOW_SHARED_LINKS = 'false';
    expect(await save(owner, id)).toEqual({ ok: false, error: { code: 'links_disabled' } });
    expect(await db.getArtifactLink(id)).toBeNull();
    expect(events).toEqual([]);
  });

  it('checks archived links under the settings of the publisher', async () => {
    const { id, resource } = await share();
    await db.setArtifactArchived(id, true);
    const made = [{ artifactId: id, _id: new mongoose.Types.ObjectId(resource) }];
    expect(await links.among(made)).toEqual(new Set([id]));
  });

  it('is named among other artifacts until it ends or links are switched off', async () => {
    const { id, owner, resource } = await share();
    const plain = await make(owner);
    const among = () =>
      links.among(
        [{ id, resource }, plain].map((made) => ({
          artifactId: made.id,
          _id: new mongoose.Types.ObjectId(made.resource),
        })),
      );
    expect(await among()).toEqual(new Set([id]));
    /** The deployment shortens links that were made before. */
    publicLinks = { enabled: true, maxDays: 1 };
    await mongoose.models.ArtifactLink.updateOne(
      {},
      { $set: { endChosenAt: new Date(Date.now() - 2 * 86_400_000) } },
    );
    expect(await among()).toEqual(new Set());
    publicLinks = { enabled: true };
    expect((await among()).size).toBe(1);
    publicLinks = { enabled: false };
    expect((await among()).size).toBe(0);
  });

  it('is looked up for many artifacts with one read for each person', async () => {
    const people = [await join('first'), await join('second')];
    const made = [];
    for (const person of [...people, ...people, ...people]) {
      const { id, resource } = await make(person);
      unwrap(await save(person, id));
      made.push({ artifactId: id, _id: new mongoose.Types.ObjectId(resource) });
    }
    const reads = [
      jest.spyOn(db, 'listArtifactLinks'),
      jest.spyOn(db, 'listLinkPublishers'),
      jest.spyOn(db, 'getUserPrincipals'),
      jest.spyOn(db, 'getEffectivePermissionsForResources'),
    ];
    expect((await links.among(made)).size).toBe(6);
    expect(reads.map(({ mock }) => mock.calls.length)).toEqual([1, 1, 2, 2]);
  });

  it('can be ended by whoever manages artifacts, also while links are switched off', async () => {
    const { id, owner } = await share();
    const manager = await join('manager');
    const asManager = { user: manager, config: configNow() };
    expect(await links.withdraw(asManager, id, audit)).toMatchObject({ ok: false });
    managers.add(manager.id);
    publicLinks = {};
    expect(await links.withdraw(asManager, id, audit)).toEqual({
      ok: true,
      value: { withdrawn: true },
    });
    const asOwner = { user: owner, config: configNow() };
    expect(await links.get(asOwner, id)).toEqual({ ok: true, value: null });
    expect(unwrap(await links.withdraw(asOwner, id, audit))).toEqual({ withdrawn: false });
  });

  it('ends after 30 days unless something else is chosen, within the limit', async () => {
    const { owner, id, link } = await share();
    const days = (at: Date | null) => Math.round(((at?.getTime() ?? 0) - Date.now()) / DAY_MS);
    expect(days(link.expiresAt)).toBe(30);
    const kept = unwrap(await save(owner, id, { seen: link, version: 2 }));
    expect(kept.expiresAt).toEqual(link.expiresAt);
    publicLinks = { enabled: true, maxDays: 7 };
    for (const wrong of [null, 8, 0, -1, 1.5, Number.NaN]) {
      expect(await save(owner, id, { seen: kept, days: wrong })).toEqual({
        ok: false,
        error: { code: 'invalid_end', maxDays: 7 },
      });
    }
    expect(days(unwrap(await save(owner, id, { seen: kept, days: 7 })).expiresAt)).toBe(7);
    await db.withdrawArtifactLink(id);
    expect(days(unwrap(await save(owner, id)).expiresAt)).toBe(7);
  });

  it('does not last longer because its version or address is changed', async () => {
    const { owner, id, link } = await share({ days: null });
    publicLinks = { enabled: true, maxDays: 1 };
    const { updatedAt } = (await db.getArtifactLink(id)) ?? {};
    const end = new Date((updatedAt?.getTime() ?? 0) + DAY_MS);
    const changed = unwrap(await save(owner, id, { seen: link, version: 2, replace: true }));
    expect(Math.abs((changed.expiresAt?.getTime() ?? 0) - end.getTime())).toBeLessThan(5);

    const past = { $set: { endChosenAt: new Date(Date.now() - 2 * DAY_MS) } };
    await mongoose.models.ArtifactLink.updateOne({ artifactId: id }, past);
    const again = unwrap(await save(owner, id, { seen: changed, version: 1 }));
    expect(await openOn()(again.linkId)).toBeNull();
    const renewed = unwrap(await save(owner, id, { seen: again, days: 1 }));
    expect(await openOn()(renewed.linkId)).not.toBeNull();
  });

  it('rests on the one of two people whose change came first, and tells the other', async () => {
    const { owner, id, resource, link } = await share();
    const colleague = await join('colleague');
    await grant(colleague, resource, AccessRoleIds.ARTIFACT_OWNER);
    const people = [owner, colleague];
    const results = await Promise.all(
      people.map((person) => save(person, id, { seen: link, replace: true })),
    );
    const won = results.findIndex((result) => result.ok);
    const current = unwrap(results[won]);
    expect(results[1 - won]).toEqual({ ok: false, error: { code: 'link_conflict', current } });
    expect(await openOn()(link.linkId)).toBeNull();

    banned.add(people[1 - won].id);
    expect(await openOn()(current.linkId)).not.toBeNull();
    banned.add(people[won].id);
    expect(await openOn()(current.linkId)).toBeNull();
  });

  it('is written to the audit log, without the address', async () => {
    const { owner, id, link } = await share();
    const next = unwrap(await save(owner, id, { seen: link, version: null, days: null }));
    unwrap(await save(owner, id, { seen: next, replace: true }));
    await save(owner, id, { seen: next });
    await links.withdraw({ user: owner, config: configNow() }, id, audit);
    expect(events.map(({ action, outcome }) => `${action} ${outcome}`)).toEqual([
      'artifact_link.created pending',
      'artifact_link.created success',
      'artifact_link.updated pending',
      'artifact_link.updated success',
      'artifact_link.replaced pending',
      'artifact_link.replaced success',
      'artifact_link.updated pending',
      'artifact_link.updated failure',
      'artifact_link.withdrawn success',
    ]);
    expect(events[3]).toMatchObject({
      target: { type: 'artifact', id },
      metadata: { version: 'newest', expiresAt: null },
    });
    const text = JSON.stringify(events);
    expect(text).not.toContain(link.linkId);
    expect(text).not.toContain('Report');
  });

  it('changes nothing when the audit log is required and cannot be written', async () => {
    const owner = await join('owner');
    const { id } = await make(owner);
    announce.mockRejectedValueOnce(new Error('no log'));
    await expect(save(owner, id)).rejects.toThrow('no log');
    expect(await db.getArtifactLink(id)).toBeNull();
  });
});

describe('tenants', () => {
  const within = async <T>(tenantId: string, run: () => Promise<T>): Promise<T> =>
    tenantStorage.run({ tenantId }, run);

  it('decides everything in the tenant of the link, whoever looks', async () => {
    const link = await within('a', async () => {
      await db.seedDefaultRoles();
      await db.createRoleByName({ name: ROLE, permissions: {} });
      await setRole(true);
      const owner = await join('owner', 'a');
      const { id } = await make(owner);
      return unwrap(await save(owner, id));
    });
    const found = { tenantId: 'a', title: 'Report', version: 1 };
    expect(await openOn()(link.linkId)).toMatchObject(found);
    expect(getAppConfig).toHaveBeenLastCalledWith(expect.objectContaining({ tenantId: 'a' }));
    expect(await within('b', () => openOn()(link.linkId))).toMatchObject(found);

    await within('a', () => setRole(false));
    expect(await openOn()(link.linkId)).toBeNull();
  });

  it('opens a link without a tenant also for a visitor who has one', async () => {
    const { link } = await share();
    expect(await within('b', () => openOn()(link.linkId))).toMatchObject({ title: 'Report' });
  });
});

describe('the address a visitor loads an artifact from', () => {
  const HOST = 'artifacts.example.com';
  const keys = { DOMAIN_CLIENT: 'https://chat.example.com', CREDS_KEY: 'c3'.repeat(32) };
  const read = jest.fn();
  let root: string;
  let now: number;

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'exhibit-public-'));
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
  });
  afterAll(() => fs.rm(root, { recursive: true, force: true }));
  beforeEach(() => {
    now = Date.now();
  });

  const passTime = (ms: number): void => {
    now += ms;
    const at = now;
    jest.spyOn(Date, 'now').mockImplementation(() => at);
  };

  const originConfig = (): AppConfig => ({
    ...base,
    paths: { dist: root, publicPath: root, uploads: root, imageOutput: root },
    exhibits: exhibitsConfigSchema.parse({
      enabled,
      publicLinks,
      origin: { url: `https://${HOST}` },
    }),
  });

  /** A server with a memory of its own: what shows the page, and what serves its files. */
  async function start(methods: AllMethods = db) {
    const open = openOn(methods);
    const app = express();
    const config = originConfig();
    const mount = createArtifactMount({
      env: keys,
      check,
      getAppConfig,
      db: methods,
      store: { read },
      openPublicLink: open,
      openChatArtifact: async () => null,
      loadConfig: async () => config,
      isBanned: async (id) => banned.has(id),
      logger: { error: jest.fn() },
    });
    await mount(app, config);

    const versions = createServedVersions({
      db: methods,
      check,
      getAppConfig,
      openPublicLink: open,
      openChatArtifact: async () => null,
      isBanned: async (id) => banned.has(id),
    });
    const checks = createCheckHandlers({
      versions,
      openLink: open,
      read: createAddressReader(keys),
      logger: { error: jest.fn() },
    });
    app.post('/check/:linkId', express.json(), (req, res) =>
      checks.forVisitor(req as unknown as Parameters<typeof checks.forVisitor>[0], res),
    );
    /** What an open page is told about the address that it shows. */
    const ask = (linkId: string, address: string): request.Test =>
      request(app)
        .post(`/check/${linkId}`)
        .send({ page: `https://${HOST}${address}` });

    /** What a visitor is given when they open the link on this server. */
    const visit = async (linkId: string): Promise<string> => {
      const shown = await open(linkId);
      if (!shown) {
        throw new Error('The link does not work');
      }
      const { artifactId, tenantId, version, newest, revision } = shown;
      const grant = { linkId, artifactId, tenantId, version, newest, revision };
      return new URL(createViewLinks(keys)(grant, config)?.url ?? '').pathname;
    };
    const load = (address: string): request.Test =>
      request(app).get(address).set({ Host: HOST, 'Sec-Fetch-Dest': 'iframe' });
    /** The text of the page at an address, or the status it is refused with. */
    const page = async (address: string): Promise<string | number> => {
      const { status, text } = await load(address.replace(/view$/, 'files/index.html'));
      return status === 200 ? text.replace(/<script.*<\/script>/, '') : status;
    };
    return { visit, load, page, ask };
  }

  const change = async ({ owner, id }: Shared, input: Partial<PublicLinkInput>) => {
    const seen = await db.getArtifactLink(id);
    return unwrap(await save(owner, id, { seen, ...input }));
  };

  it('gives a visitor neither the artifact, nor its owner, nor its link, in any answer', async () => {
    const { owner, id, link } = await share();
    const { visit, load } = await start();
    const address = await visit(link.linkId);
    const answers = [
      await load(address.replace(/view$/, 'files/index.html')),
      await load(address),
      await load(`${address.slice(0, -10)}x/files/index.html`),
    ];
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 404]);
    for (const { text, headers } of answers) {
      const seen = [address, text ?? '', JSON.stringify(headers)].join('\n');
      for (const secret of [id, owner.id, link.linkId]) {
        expect(seen).not.toContain(secret);
      }
    }
  });

  it('opens the version that the link shows, under the same rules as for a person', async () => {
    const { owner, id, link } = await share();
    const { visit, load, page } = await start();
    const address = await visit(link.linkId);
    expect(await page(address)).toBe('1');

    const person = createViewTokens({ current: keys.CREDS_KEY })?.sign({
      userId: owner.id,
      credentials: 0,
      artifactId: id,
      version: 1,
    });
    const [visited, signedIn] = await Promise.all([
      load(address),
      load(`/exhibit/${person?.token}/view`),
    ]);
    /** The same page and the same policy, apart from the address and its length. */
    const plain = ({ text, headers }: request.Response): string => {
      const { date: _date, etag: _etag, 'content-length': _length, ...rest } = headers;
      return JSON.stringify([text, rest]).replace(/exhibit\/[\w-]+\.[\w-]{43}/g, 'exhibit/TOKEN');
    };
    expect(visited.status).toBe(200);
    expect(plain(visited)).toBe(plain(signedIn));
  });

  it.each<[string, number | null, number]>([
    ['from version 2 to version 1', 2, 1],
    ['from the newest version to version 1', null, 1],
  ])('closes within 10 seconds when a link is changed %s', async (_name, before, after) => {
    const shared = await share({ version: before });
    const { visit, page } = await start();
    passTime(0);
    const address = await visit(shared.link.linkId);
    expect(await page(address)).toBe('2');
    await change(shared, { version: after });
    passTime(9_000);
    expect(await page(address)).toBe('2');
    passTime(1_000);
    expect(await page(address)).toBe(404);
    expect(await page(await visit(shared.link.linkId))).toBe('1');
  });

  it('closes an address for a named version when the link follows another, newer one', async () => {
    const shared = await share({ version: 1 });
    const { visit, page } = await start();
    passTime(0);
    const address = await visit(shared.link.linkId);
    expect(await page(address)).toBe('1');
    await change(shared, { version: null });
    passTime(30_000);
    expect(await page(address)).toBe(404);
  });

  it('leaves a page open while the link follows the newest version, until the address ends', async () => {
    const shared = await share({ version: null });
    const { visit, page } = await start();
    passTime(0);
    const address = await visit(shared.link.linkId);
    expect(await page(address)).toBe('2');
    await publish(shared.id, 2, shared.owner.id);
    await change(shared, { version: null, days: 5 });
    passTime(60_000);
    expect(await page(address)).toBe('2');
    expect(await page(await visit(shared.link.linkId))).toBe('3');
    /** Pinned to the very version that is open, there is nothing to take back. */
    await change(shared, { version: 2 });
    passTime(60_000);
    expect(await page(address)).toBe('2');
    passTime(2 * 3_600_000);
    expect(await page(address)).toBe(404);
  });

  it.each<[string, (shared: Shared) => unknown]>([
    ['withdrawn', ({ id }) => db.withdrawArtifactLink(id)],
    ['replaced', (shared) => change(shared, { replace: true })],
    ['closed because its artifact is archived', ({ id }) => db.setArtifactArchived(id, true)],
    ['closed because its maker is banned', ({ owner }) => banned.add(owner.id)],
    ['closed because the setting is off', () => (publicLinks = { enabled: false })],
  ])('closes within 10 seconds once the link is %s', async (_name, act) => {
    const shared = await share();
    const { visit, page } = await start();
    passTime(0);
    const address = await visit(shared.link.linkId);
    expect(await page(address)).toBe('1');
    await act(shared);
    /** Kept busy all the time, so that nothing is remembered on top of something remembered. */
    for (let passed = 0; passed < 9_000; passed += 3_000) {
      passTime(3_000);
      expect(await page(address)).toBe('1');
    }
    passTime(1_000);
    expect(await page(address)).toBe(404);
  });

  it.each<[string, string, (shared: Shared) => unknown]>([
    ['the link is withdrawn', 'gone', ({ id }) => db.withdrawArtifactLink(id)],
    ['the link is replaced', 'gone', (shared) => change(shared, { replace: true })],
    ['the artifact is archived', 'gone', ({ id }) => db.setArtifactArchived(id, true)],
    ['the artifact is deleted', 'gone', ({ id }) => db.tombstoneArtifact(id)],
    ['its maker is banned', 'gone', ({ owner }) => banned.add(owner.id)],
    ['its maker has left', 'gone', ({ owner }) => db.deleteUserById(owner.id)],
    ['the role may no longer make artifacts public', 'gone', () => setRole(false)],
    ['public links are switched off', 'gone', () => (publicLinks = { enabled: false })],
    ['its end has come', 'gone', () => passTime(31 * DAY_MS)],
    ['the link is pinned to another version', 'replaced', (s) => change(s, { version: 1 })],
    ['the link is pinned to the version shown', 'shown', (s) => change(s, { version: 2 })],
    ['a newer version is published', 'shown', ({ id, owner }) => publish(id, 2, owner.id)],
    ['only the address has ended', 'shown', () => passTime(3 * 3_600_000)],
    [
      'a newer version was published and the address has ended',
      'replaced',
      async ({ id, owner }) => {
        await publish(id, 2, owner.id);
        passTime(3 * 3_600_000);
      },
    ],
  ])('tells an open page when %s: %s', async (_name, expected, act) => {
    const shared = await share({ version: null, days: 30 });
    const { visit, ask } = await start();
    passTime(0);
    const address = await visit(shared.link.linkId);
    const { linkId } = shared.link;
    expect((await ask(linkId, address)).body).toEqual({ page: 'shown', stale: [] });
    await act(shared);
    passTime(10_000);
    const answer = await ask(linkId, address);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({ page: expected, stale: [] });
  });

  it('gives an open page one answer for what never existed and what was withdrawn', async () => {
    const [live, ended] = [await share(), await share()];
    const { visit, ask } = await start();
    passTime(0);
    const address = await visit(live.link.linkId);
    const old = await visit(ended.link.linkId);
    await db.withdrawArtifactLink(ended.id);
    passTime(10_000);
    const made = '/exhibit/made-up/view';
    const nobody = 'x'.repeat(32);
    for (const [linkId, page] of [
      [nobody, made],
      [nobody, address],
      [live.link.linkId, made],
      [live.link.linkId, old],
      [ended.link.linkId, old],
    ]) {
      const { status, body } = await ask(linkId, page);
      expect([status, body]).toEqual([200, { page: 'gone', stale: [] }]);
    }
  });

  it('answers a failed lookup as neither shown nor gone', async () => {
    const { link } = await share();
    const lookups = jest.fn((linkId: string) => db.findArtifactLinkTenant(linkId));
    const { visit, ask } = await start({ ...db, findArtifactLinkTenant: lookups });
    passTime(0);
    const address = await visit(link.linkId);
    lookups.mockRejectedValue(new Error('unreachable'));
    passTime(10_000);
    const failed = await ask(link.linkId, address);
    expect(failed.status).toBe(500);
    expect(failed.body).toEqual({ error: { code: 'server_error' } });
  });

  it('closes on every server within 10 seconds of the withdrawal', async () => {
    const shared = await share();
    const [first, second] = await Promise.all([start(), start()]);
    passTime(0);
    const address = await first.visit(shared.link.linkId);
    expect(await first.page(address)).toBe('1');
    /** The second server learns of the link later, just before it is withdrawn. */
    passTime(7_000);
    expect(await second.page(address)).toBe('1');
    passTime(1_000);
    await db.withdrawArtifactLink(shared.id);
    /** Each keeps what it learned for 10 seconds from when it learned it, never longer. */
    passTime(2_500);
    expect(await Promise.all([first.page(address), second.page(address)])).toEqual([404, '1']);
    passTime(6_000);
    expect(await second.page(address)).toBe('1');
    passTime(500);
    expect(await Promise.all([first.page(address), second.page(address)])).toEqual([404, 404]);
  });

  it('opens at once on a server that remembers the link as it was before a change', async () => {
    const shared = await share({ version: 1 });
    const lookups = jest.fn((linkId: string) => db.findArtifactLinkTenant(linkId));
    const [first, second] = await Promise.all([
      start(),
      start({ ...db, findArtifactLinkTenant: lookups }),
    ]);
    passTime(0);
    const before = await first.visit(shared.link.linkId);
    expect(await second.page(before)).toBe('1');
    await change(shared, { version: 2 });
    const fresh = await start();
    const after = await fresh.visit(shared.link.linkId);
    expect(await Promise.all([1, 2, 3].map(() => second.page(after)))).toEqual(['2', '2', '2']);
    expect(lookups).toHaveBeenCalledTimes(2);
    /** An old address asks for nothing new, however often it is used. */
    expect(await second.page(before)).toBe(404);
    expect(await second.page(before)).toBe(404);
    expect(lookups).toHaveBeenCalledTimes(2);
  });

  it('looks up nothing for an address that was not signed here', async () => {
    const { id, link } = await share();
    const { load } = await start();
    const grant: LinkGrant = {
      linkId: link.linkId,
      artifactId: id,
      version: 2,
      revision: 1,
      newest: true,
    };
    const forged = createViewTokens({ current: 'd4'.repeat(32) })?.sign(grant);
    const queries: string[] = [];
    mongoose.set('debug', (collection: string) => queries.push(collection));
    try {
      expect((await load(`/exhibit/${forged?.token}/view`)).status).toBe(404);
      expect((await load(`/exhibit/${link.linkId}/view`)).status).toBe(404);
      expect(queries).toEqual([]);
    } finally {
      mongoose.set('debug', false);
    }
  });

  it('does not open another artifact, or one in another tenant, with the id of a link', async () => {
    const { owner, link, id } = await share();
    const other = await make(owner);
    const { page } = await start();
    const addressOf = (artifactId: string, tenantId?: string): string => {
      const grant = { linkId: link.linkId, version: 1, revision: 1, newest: false };
      const signed = createViewTokens({ current: keys.CREDS_KEY });
      return `/exhibit/${signed?.sign({ ...grant, artifactId, tenantId }).token}/view`;
    };
    expect(await page(addressOf(id))).toBe('1');
    expect(await page(addressOf(other.id))).toBe(404);
    expect(await page(addressOf(id, 'b'))).toBe(404);
  });

  describe('the public page of a link', () => {
    /** Counts that every server shares, as Redis does. One store per limiter, as there. */
    const counts = new Map<string, number>();
    const sharedStore = (namespace: string): Store => ({
      prefix: namespace,
      async increment(key): Promise<IncrementResponse> {
        const name = `${namespace}:${key}`;
        const totalHits = (counts.get(name) ?? 0) + 1;
        counts.set(name, totalHits);
        return { totalHits, resetTime: new Date(Date.now() + 60_000) };
      },
      async decrement(key) {
        const name = `${namespace}:${key}`;
        counts.set(name, (counts.get(name) ?? 1) - 1);
      },
      async resetKey(key) {
        counts.delete(`${namespace}:${key}`);
      },
    });
    const NOT_FOUND = { error: { code: 'not_found' } };
    const randomId = (): string =>
      Array.from(
        { length: 32 },
        () => 'abcdefghijklmnopqrstuvwxyz0123456789'[Math.floor(Math.random() * 36)],
      ).join('');

    beforeEach(() => counts.clear());

    async function waitFor(done: () => boolean): Promise<void> {
      const end = Date.now() + 5_000;
      while (!done()) {
        if (Date.now() > end) {
          throw new Error('Waited 5 seconds');
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    /** A server: the public route, and the routes of a signed-in person for links. */
    function serve(methods: AllMethods = db, person?: Person) {
      const app = express();
      app.set('trust proxy', true);
      app.use(express.json());
      const deps = { limiterCache: sharedStore, removePorts: (req: express.Request) => req.ip };
      const { opens, refusals, changes } = createLinkLimiters(deps);
      const handlers = createLinkHandlers({
        links: manage(methods),
        openLink: openOn(methods),
        findHidden: async (_caller, _id, number) => ({
          ok: true,
          value: [{ name: `version-${number ?? 'newest'}`, reason: 'no_link' }],
        }),
        views: createViewLinks(keys),
        audit: () => audit,
        logger: { error: jest.fn() },
      });
      const withConfig = createBaseConfigMiddleware(async () => originConfig(), {
        error: jest.fn(),
      });
      /** What the routes' sign-in does: a visitor has no account, a person has theirs. */
      const as =
        (
          run: LinkHandlers['open'],
          signedIn?: Person,
          limit?: express.RequestHandler,
        ): express.RequestHandler =>
        (req, res, next) =>
          void (async () => {
            if (!signedIn) {
              return run(Object.assign(req, { user: undefined }), res);
            }
            const found = await db.getUserById(signedIn.id);
            if (!found) {
              throw new Error(`No user ${signedIn.id}`);
            }
            /** A stored record has no `id`; the session's user does. */
            const user = Object.assign(found, { id: signedIn.id });
            const ready = Object.assign(req, { user, config: originConfig() });
            if (!limit) {
              return run(ready, res);
            }
            /** After sign-in, as on the server: the limit counts per person. */
            return limit(ready, res, () => void run(ready, res).catch(next));
          })().catch(next);
      app.get('/api/share/artifact/:linkId', withConfig, opens, refusals, as(handlers.open));
      app.get('/api/artifacts/:id/link', as(handlers.get, person));
      app.get('/api/artifacts/:id/versions/:number/embeds', as(handlers.hidden, person));
      app.put('/api/artifacts/:id/link', as(handlers.save, person, changes));
      app.delete('/api/artifacts/:id/link', as(handlers.withdraw, person));
      return app;
    }
    const visit = (app: express.Express, linkId: string, from = '203.0.113.1') =>
      request(app).get(`/api/share/artifact/${linkId}`).set('X-Forwarded-For', from);

    it('answers four fields, and nothing about the artifact, its owner, its tenant or the link', async () => {
      const { owner, id, resource, link } = await share();
      /** Somebody has kept notes on it. */
      await mongoose.models.Artifact.updateOne({ artifactId: id }, { notedAt: new Date() });
      const answer = await visit(serve(), link.linkId)
        .set('Cookie', 'refreshToken=abc; token_provider=librechat')
        .set('Authorization', `Bearer ${owner.id}`);
      expect(answer.status).toBe(200);
      expect(Object.keys(answer.body).sort()).toEqual(['expiresAt', 'kind', 'title', 'url']);
      expect(answer.body).toEqual({
        title: 'Report',
        kind: 'html',
        url: expect.stringMatching(new RegExp(`^https://${HOST}/exhibit/[\\w.-]+/view$`)),
        expiresAt: expect.any(String),
      });
      expect(answer.headers['set-cookie']).toBeUndefined();
      expect(answer.headers['cache-control']).toBe('no-store');
      expect(answer.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(answer.headers['referrer-policy']).toBe('no-referrer');
      const seen = [answer.text, JSON.stringify(answer.headers)].join('\n');
      for (const secret of [id, resource, owner.id, link.linkId, 'Internal notes']) {
        expect(seen).not.toContain(secret);
      }
    });

    it('tells who may share a page what visitors will not see in a version', async () => {
      const { owner, id } = await share();
      const app = serve(db, owner);
      const ask = (number: string) =>
        request(app).get(`/api/artifacts/${id}/versions/${number}/embeds`);
      const { body, headers } = await ask('2');
      expect(body).toEqual({ places: [{ name: 'version-2', reason: 'no_link' }] });
      expect(headers['cache-control']).toBe('no-store');
      expect((await ask('live')).body.places[0].name).toBe('version-newest');
      for (const number of ['0', '-1', '1.5', 'newest', '9'.repeat(12)]) {
        expect((await ask(number)).status).toBe(404);
      }
    });

    it('gives an address that shows the version on the artifact host', async () => {
      const { link } = await share();
      const { page } = await start();
      const { body } = await visit(serve(), link.linkId);
      expect(await page(new URL(body.url).pathname)).toBe('1');
    });

    /** Off by default, and each of these alone keeps it off. */
    const gates: [string, () => unknown][] = [
      ['public links are not switched on', () => (publicLinks = {})],
      ['shared links are switched off', () => (env.ALLOW_SHARED_LINKS = 'false')],
      ['the role may not share with the public', () => setRole(false)],
    ];

    it.each(gates)('neither opens nor makes a link while %s', async (_gate, close) => {
      const { owner, id, link } = await share();
      await close();
      const app = serve(db, owner);
      const answer = await visit(app, link.linkId);
      expect([answer.status, answer.body]).toEqual([404, NOT_FOUND]);
      const made = await request(app)
        .put(`/api/artifacts/${id}/link`)
        .send({ seen: { linkId: link.linkId, revision: link.revision }, version: 2 });
      expect(made.status).toBe(403);
    });

    it('is not offered to a person while public links are off, which is the default', () => {
      const config = (links: Record<string, unknown> | undefined): AppConfig => ({
        ...base,
        exhibits: exhibitsConfigSchema.parse({ enabled: true, publicLinks: links }),
      });
      expect(publicLinkCapabilities(config(undefined), {})).toEqual({ exhibitsPublicLinks: false });
      expect(publicLinkCapabilities(config({ enabled: true }), {})).toEqual({
        exhibitsPublicLinks: true,
      });
      expect(
        publicLinkCapabilities(config({ enabled: true }), { ALLOW_SHARED_LINKS: 'false' }),
      ).toEqual({ exhibitsPublicLinks: false });
    });

    it('answers the same for an unknown, a withdrawn and a malformed link', async () => {
      const { id, link } = await share();
      const app = serve();
      await db.withdrawArtifactLink(id);
      const answers = await Promise.all(
        [randomId(), link.linkId, 'short', `${randomId()}!`].map((linkId) =>
          visit(app, encodeURIComponent(linkId)),
        ),
      );
      for (const { status, body, headers } of answers) {
        expect([status, body, headers['cache-control']]).toEqual([404, NOT_FOUND, 'no-store']);
      }
    });

    it('stops looking up links for an address that tried too many, on every server', async () => {
      const { link } = await share();
      const [one, two] = [serve(), serve()];
      const tried = await Promise.all(
        Array.from({ length: 30 }, (_, index) => visit(index % 2 ? one : two, randomId())),
      );
      expect(tried.every(({ status }) => status === 404)).toBe(true);
      const lookups = jest.spyOn(db, 'findArtifactLinkTenant');
      /** Also a working link: the answer must not tell the limit from a link that is gone. */
      const limited = await visit(two, link.linkId);
      expect([limited.status, limited.body]).toEqual([404, NOT_FOUND]);
      expect(lookups).not.toHaveBeenCalled();
      expect((await visit(one, link.linkId, '203.0.113.2')).status).toBe(200);
    });

    it('does not count links that work towards the limit for those that do not', async () => {
      const { link } = await share();
      const app = serve();
      for (let index = 0; index < 40; index++) {
        expect((await visit(app, link.linkId)).status).toBe(200);
      }
      expect((await visit(app, randomId())).status).toBe(404);
      expect((await visit(app, link.linkId)).status).toBe(200);
    });

    it('counts only opens it let through towards the limit for links that do not work', async () => {
      const { link } = await share();
      publicLinks = { enabled: true, refusalsPerMinute: 2 };
      const app = serve();
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const lookup = db.findArtifactLinkTenant;
      jest.spyOn(db, 'findArtifactLinkTenant').mockImplementation(async (...args) => {
        await held;
        return lookup(...args);
      });
      const answered: number[] = [];
      const opens = Array.from({ length: 6 }, async () => {
        const { status } = await visit(app, link.linkId);
        answered.push(status);
      });
      await waitFor(() => answered.length === 4);
      expect(answered).toEqual([404, 404, 404, 404]);
      release();
      await Promise.all(opens);
      expect(answered.slice(4)).toEqual([200, 200]);
      expect((await visit(app, link.linkId)).status).toBe(200);

      /** Links that do not work still fill it, and asking again does not open it. */
      for (let index = 0; index < 5; index++) {
        expect((await visit(app, randomId())).status).toBe(404);
      }
      expect((await visit(app, link.linkId)).status).toBe(404);
    });

    it('limits how often one address opens links', async () => {
      const { link } = await share();
      publicLinks = { enabled: true, opensPerMinute: 3 };
      const app = serve();
      const statuses = [];
      for (let index = 0; index < 4; index++) {
        statuses.push((await visit(app, link.linkId)).status);
      }
      expect(statuses).toEqual([200, 200, 200, 404]);
    });

    it('lets the person see, change, replace and withdraw the link', async () => {
      const { owner, id, link } = await share();
      const app = serve(db, owner);
      const read = await request(app).get(`/api/artifacts/${id}/link`);
      expect(read.body).toEqual({
        link: {
          linkId: link.linkId,
          revision: link.revision,
          version: 1,
          expiresAt: expect.any(String),
          createdAt: expect.any(String),
        },
        ends: { usual: 30, most: 3_650, endless: true },
      });
      const seen = { linkId: link.linkId, revision: link.revision };
      const changed = await request(app)
        .put(`/api/artifacts/${id}/link`)
        .send({ seen, version: null, days: null });
      expect(changed.body).toMatchObject({ linkId: link.linkId, version: null, expiresAt: null });

      const late = await request(app).put(`/api/artifacts/${id}/link`).send({ seen, version: 2 });
      expect(late.status).toBe(409);
      expect(late.body.error).toMatchObject({ code: 'link_conflict', link: { version: null } });

      const replaced = await request(app)
        .put(`/api/artifacts/${id}/link`)
        .send({
          seen: { linkId: link.linkId, revision: changed.body.revision },
          version: 2,
          replace: true,
        });
      expect(replaced.body.linkId).not.toBe(link.linkId);
      expect((await visit(app, link.linkId)).status).toBe(404);

      expect((await request(app).delete(`/api/artifacts/${id}/link`)).body).toEqual({
        withdrawn: true,
      });
      expect((await request(app).get(`/api/artifacts/${id}/link`)).body).toMatchObject({
        link: null,
      });
    });

    it('refuses an end past the limit of the deployment, and says the limit', async () => {
      const { owner, id } = await share();
      publicLinks = { enabled: true, maxDays: 10 };
      const app = serve(db, owner);
      const seen = await db.getArtifactLink(id);
      const answer = await request(app)
        .put(`/api/artifacts/${id}/link`)
        .send({
          seen: seen && { linkId: seen.linkId, revision: seen.revision },
          version: 1,
          days: 11,
        });
      expect([answer.status, answer.body]).toEqual([
        400,
        { error: { code: 'invalid_end', maxDays: 10 } },
      ]);
    });

    it('says which ends to offer to whoever may make links, and takes exactly those', async () => {
      const { owner, id, link } = await share();
      publicLinks = { enabled: true, defaultDays: 90, maxDays: 60 };
      const app = serve(db, owner);
      const read = async () => (await request(app).get(`/api/artifacts/${id}/link`)).body;
      let { revision } = link;
      const choose = async (days: number | null) => {
        const seen = { linkId: link.linkId, revision };
        const answer = await request(app)
          .put(`/api/artifacts/${id}/link`)
          .send({ seen, version: 1, days });
        revision = answer.body.revision ?? revision;
        return answer.status;
      };

      expect((await read()).ends).toEqual({ usual: 60, most: 60, endless: false });
      expect([await choose(61), await choose(null), await choose(60)]).toEqual([400, 400, 200]);
      publicLinks = { enabled: true };
      expect((await read()).ends).toEqual({ usual: 30, most: 3_650, endless: true });
      expect([await choose(3_651), await choose(3_650), await choose(null)]).toEqual([
        400, 200, 200,
      ]);

      publicLinks = {};
      expect(await read()).not.toHaveProperty('ends');
      publicLinks = { enabled: true };
      await setRole(false);
      expect(await read()).not.toHaveProperty('ends');
    });

    it('limits how many links a person makes in a minute', async () => {
      const owner = await join('owner');
      publicLinks = { enabled: true, changesPerMinute: 2 };
      const app = serve(db, owner);
      const statuses = [];
      for (let index = 0; index < 3; index++) {
        const { id } = await make(owner);
        const made = await request(app)
          .put(`/api/artifacts/${id}/link`)
          .send({ seen: null, version: 1 });
        statuses.push(made.status);
      }
      expect(statuses).toEqual([200, 200, 429]);
    });

    it('answers nothing for a request that is not well formed', async () => {
      const { owner, id } = await share();
      const answer = await request(serve(db, owner))
        .put(`/api/artifacts/${id}/link`)
        .send({ seen: null, version: 1, owner: 'someone' });
      expect([answer.status, answer.body]).toEqual([400, { error: { code: 'invalid_request' } }]);
    });
  });
});
