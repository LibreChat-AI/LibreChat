import mongoose from 'mongoose';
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
  PermissionTypes,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig } from '@librechat/data-schemas';
import type {
  PublicLink,
  PublicLinks,
  OpenPublicLink,
  PublicLinkAudit,
  PublicLinkInput,
  PublicLinkOutcome,
} from './public';
import type { AdminAuditEvent } from '~/admin/audit';
import { createPublicAccess, createPublicLinks } from './public';
import { createArtifactAccess } from './access';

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
const check: ReturnType<typeof createArtifactAccess> = (...args) =>
  createArtifactAccess({
    db,
    hasCapability: async ({ id }, capability) =>
      capability === SystemCapabilities.MANAGE_ARTIFACTS && managers.has(id),
  })(...args);

beforeAll(async () => {
  logger.silent = true;
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  db = createMethods(mongoose);
  base = await AppService({ config: {} });
  links = createPublicLinks({ db, env, check, logger: { error: jest.fn() } });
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

  it.each(reasons)('is refused when %s', async (_reason, change) => {
    const shared = await share();
    expect(await openOn()(shared.link.linkId)).not.toBeNull();
    await change(shared);
    expect(await openOn()(shared.link.linkId)).toBeNull();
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

  it('lets a withdrawn link work for 30 seconds at most', async () => {
    const { id, link } = await share();
    passTime(0);
    await Promise.all([open(link.linkId), open(link.linkId)]);
    expect(lookups).toHaveBeenCalledTimes(1);
    await db.withdrawArtifactLink(id);
    passTime(29_000);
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
