import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import mongoose from 'mongoose';
import { promises as fs } from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import {
  AppService,
  createMethods,
  createModels,
  logger,
  tenantStorage,
} from '@librechat/data-schemas';
import {
  Permissions,
  ResourceType,
  AccessRoleIds,
  PrincipalType,
  PermissionTypes,
  exhibitsConfigSchema,
} from 'librechat-data-provider';
import type { AllMethods, AppConfig, ArtifactEmbed, IUser } from '@librechat/data-schemas';
import type { TArtifactCheckRequest, TArtifactSlot } from 'librechat-data-provider';
import type { LiveSession } from '../live/servers';
import type { SlotHandlers } from './handlers';
import type { CheckHandlers } from '../check';
import type { ViewGrant } from '../origin';
import { createAddressReader, createSlotLinks, createViewLinks } from '../origin';
import { createArtifactAccess, createArtifactFilter } from '../access';
import { createSlotHandlers, createSlotLimiter } from './handlers';
import { createCheckHandlers, createCheckLimiter } from '../check';
import { createPublicAccess, createPublicLinks } from '../public';
import { createSharedLinkRules } from '~/shared-links/access';
import { createServedVersions } from '../origin/versions';
import { createArtifactMount } from '../origin/mount';
import { createChatArtifacts } from '../chat';
import { createHiddenPlaces } from './hidden';

jest.setTimeout(30_000);

const HOST = 'artifacts.example.net';
const ROLE = 'MEMBER';
const SHARE_ID = 'share_0123456789';
const keys = { CREDS_KEY: 'ab'.repeat(32), DOMAIN_CLIENT: 'https://chat.example.com' };
const limits = {
  fileSize: 1_000,
  versionSize: 10_000,
  files: 10,
  versions: 10,
  labelled: 5,
  uploads: 2,
};
const NOTHING = { isShown: false };
const LIVE = { calls: '{"sales":{}}', links: ['https://example.com/a'] };

let server: MongoMemoryServer;
let root: string;
let db: AllMethods;
let base: AppConfig;
let embeds: Record<string, unknown>;
let publicLinks: Record<string, unknown>;
let originUrl: string;
/** For whom this is switched off, as for a role with settings of its own. */
let without: Set<string>;
let mayJoin: jest.Mock<Promise<boolean>, unknown[]>;
let failed: jest.Mock;
const banned = new Set<string>();

const configOf = (userId?: string): AppConfig => ({
  ...base,
  paths: { dist: root, publicPath: root, uploads: root, imageOutput: root },
  exhibits: exhibitsConfigSchema.parse({
    enabled: true,
    publicLinks,
    embeds: userId !== undefined && without.has(userId) ? { enabled: false } : embeds,
    origin: { url: originUrl },
  }),
});
const getAppConfig = async ({ userId }: { userId?: string } = {}) => configOf(userId);
const isBanned = async (id: string): Promise<boolean> => banned.has(id);
const check: ReturnType<typeof createArtifactAccess> = (...args) =>
  createArtifactAccess({ db, hasCapability: async () => false })(...args);

beforeAll(async () => {
  logger.silent = true;
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'exhibit-embed-'));
  await fs.mkdir(path.join(root, 'exhibit'));
  const bundle = { 'src/exhibit/reader/main.tsx': { file: 'main-1.js' } };
  await Promise.all([
    fs.writeFile(path.join(root, 'exhibit/manifest.json'), JSON.stringify(bundle)),
    ...['view', 'shim', 'mark', 'check', 'visual'].map((name) =>
      fs.writeFile(path.join(root, `exhibit/${name}.js`), ''),
    ),
  ]);
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri(), { autoIndex: false, autoCreate: false });
  createModels(mongoose);
  db = createMethods(mongoose);
  base = await AppService({ config: {} });
});

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  await fs.rm(root, { recursive: true, force: true });
});

async function seed(): Promise<void> {
  await db.seedDefaultRoles();
  await db.createRoleByName({ name: ROLE, permissions: {} });
  await db.updateAccessPermissions(ROLE, {
    [PermissionTypes.ARTIFACTS]: {
      [Permissions.USE]: true,
      [Permissions.SHARE]: true,
      [Permissions.SHARE_PUBLIC]: true,
    },
    [PermissionTypes.SHARED_LINKS]: { [Permissions.SHARE_PUBLIC]: true },
  });
}

const before = process.env.ALLOW_SHARED_LINKS_PUBLIC;
beforeEach(async () => {
  embeds = { enabled: true };
  publicLinks = { enabled: true };
  originUrl = `https://${HOST}`;
  without = new Set();
  mayJoin = jest.fn(async () => true);
  failed = jest.fn();
  banned.clear();
  process.env.ALLOW_SHARED_LINKS_PUBLIC = 'true';
  await mongoose.connection.dropDatabase();
  await seed();
});

afterEach(() => {
  jest.restoreAllMocks();
  if (before === undefined) {
    delete process.env.ALLOW_SHARED_LINKS_PUBLIC;
  } else {
    process.env.ALLOW_SHARED_LINKS_PUBLIC = before;
  }
});

const join = async (name: string, tenantId?: string): Promise<IUser> =>
  mongoose.models.User.create({
    name,
    tenantId,
    role: ROLE,
    provider: 'local',
    email: `${name}@example.com`,
  });

interface Made {
  id: string;
  resource: string;
}

async function grant(to: IUser, { resource }: Made, as: AccessRoleIds): Promise<void> {
  const role = await db.findRoleByIdentifier(as);
  if (!role) {
    throw new Error(`${as} was not seeded`);
  }
  await db.grantPermission(
    PrincipalType.USER,
    to.id,
    ResourceType.ARTIFACT,
    resource,
    role.permBits,
    to.id,
  );
}
const letSee = (to: IUser, made: Made) => grant(to, made, AccessRoleIds.ARTIFACT_VIEWER);
const revoke = ({ resource }: Made) =>
  db.deleteAclEntries({ resourceType: ResourceType.ARTIFACT, resourceId: resource });

interface Content {
  embeds?: ArtifactEmbed[];
  live?: typeof LIVE;
  kind?: 'html' | 'document';
}

async function make(owner: IUser, title: string, content: Content = {}): Promise<Made> {
  const { kind = 'html', ...rest } = content;
  const file = kind === 'html' ? 'index.html' : 'index.md';
  const files = [{ path: file, content: `${title} 1` }];
  const made = await db.createArtifact({ title, kind, author: owner.id, files, ...rest }, limits);
  if (!made.ok) {
    throw new Error(made.error.code);
  }
  const { artifactId: id, _id } = made.value.artifact;
  const result = { id, resource: _id.toString() };
  await grant(owner, result, AccessRoleIds.ARTIFACT_OWNER);
  return result;
}

async function publish(owner: IUser, { id }: Made, title: string, baseVersion = 1) {
  const files = [{ path: 'index.html', content: `${title} ${baseVersion + 1}` }];
  const done = await db.publishArtifact(
    { artifactId: id, baseVersion, user: owner.id, files },
    limits,
  );
  expect(done.ok).toBe(true);
}

type Way = keyof SlotHandlers;

/** Another server: the same database, and memories of its own. */
async function start() {
  const env: NodeJS.ProcessEnv = {};
  const openPublicLink = createPublicAccess({ db, env, check, isBanned, getAppConfig });
  const chats = createChatArtifacts({
    db,
    env,
    check,
    isBanned,
    getAppConfig,
    filter: createArtifactFilter({ db }),
    rules: createSharedLinkRules({ mongoose }),
  });
  const deps = { db, check, isBanned, getAppConfig, openPublicLink, openChatArtifact: chats.open };
  const origin = express();
  await createArtifactMount({
    ...deps,
    env: keys,
    logger: { error: failed },
    store: { read: async () => Buffer.alloc(0) },
    loadConfig: async () => configOf(),
  })(origin, configOf());

  const handlers = createSlotHandlers({
    logger: { error: failed },
    live: { mayJoin },
    slots: createSlotLinks(keys),
    versions: createServedVersions(deps),
    openSession: jest.fn<LiveSession, []>(),
  });
  const signed = createViewLinks(keys);

  const load = (url: string): request.Test => {
    const { pathname, host } = new URL(url);
    return request(origin).get(pathname).set({ Host: host, 'Sec-Fetch-Dest': 'iframe' });
  };
  const addressOf = (outer: ViewGrant, file: string): string =>
    (signed(outer, configOf())?.url ?? '').replace(/view$/, file);
  const place = (outer: ViewGrant, name = 'sales') => load(addressOf(outer, `embed/${name}`));
  const ticketOf = async (outer: ViewGrant, name?: string): Promise<string> => {
    const ticket = /data-ticket="([^"]+)"/.exec((await place(outer, name)).text)?.[1];
    if (!ticket) {
      throw new Error('The page has no such place');
    }
    return ticket;
  };

  /** What the routes do: they find the person, and put the ids of the address into the request. */
  const exchange = (
    way: Way,
    ticket: unknown,
    { user, ...params }: { user?: IUser; linkId?: string; shareId?: string } = {},
  ): request.Test => {
    const app = express();
    app.use(express.json());
    app.post('/', (req, res, next) => {
      const found = { config: configOf(user?.id), user, params };
      handlers[way](Object.assign(req, found), res).catch(next);
    });
    return request(app).post('/').send({ ticket });
  };
  const checks = createCheckHandlers({
    versions: createServedVersions(deps),
    openLink: openPublicLink,
    read: createAddressReader(keys),
    logger: { error: failed },
  });
  /** What an open page asks about what it shows. */
  const ask = (
    way: keyof CheckHandlers,
    params: Record<string, string>,
    shown: TArtifactCheckRequest,
    user?: IUser,
  ): request.Test => {
    const app = express();
    app.use(express.json());
    app.post('/', (req, res, next) => {
      const found = { config: configOf(user?.id), user, params };
      checks[way](Object.assign(req, found), res).catch(next);
    });
    return request(app).post('/').send(shown);
  };
  return { load, place, exchange, ticketOf, addressOf, ask };
}
type Started = Awaited<ReturnType<typeof start>>;

const asPerson = (user: IUser, { id }: Made, version = 1): ViewGrant => ({
  userId: user.id,
  credentials: 0,
  artifactId: id,
  version,
  ...(user.tenantId && { tenantId: user.tenantId }),
});

/** Everything that a person's browser does for one place, up to the address in it. */
async function open(
  { ticketOf, exchange }: Started,
  user: IUser,
  page: Made,
  name?: string,
  version?: number,
): Promise<TArtifactSlot> {
  const ticket = await ticketOf(asPerson(user, page, version), name);
  const answer = await exchange('forPerson', ticket, { user });
  expect(answer.status).toBe(200);
  expect(answer.headers['cache-control']).toBe('no-store');
  return answer.body;
}

const urlOf = (slot: TArtifactSlot): string => (slot.isShown ? slot.url : '');
const at = ({ id }: Made, more: Partial<ArtifactEmbed> = {}): ArtifactEmbed => ({
  name: 'sales',
  artifactId: id,
  version: 1,
  ...more,
});
/** Later than an answer is used again. */
const passTime = (): void => {
  const now = Date.now() + 31_000;
  jest.spyOn(Date, 'now').mockReturnValue(now);
};

describe('an artifact in a page, for a signed-in person', () => {
  let owner: IUser;
  let reader: IUser;
  let inner: Made;
  let page: Made;
  beforeEach(async () => {
    [owner, reader] = [await join('owner'), await join('reader')];
    inner = await make(owner, 'Sales');
    page = await make(owner, 'Board', { embeds: [at(inner)] });
    await letSee(reader, page);
  });

  it('is shown to someone who may open it by itself', async () => {
    await letSee(reader, inner);
    const app = await start();
    const slot = await open(app, reader, page);
    expect(slot).toEqual({
      isShown: true,
      title: 'Sales',
      kind: 'html',
      artifactId: inner.id,
      version: 1,
      url: expect.stringMatching(/^https:\/\/artifacts\.example\.net\/exhibit\/.+\/index\.html$/),
      scope: urlOf(slot).replace('index.html', ''),
      expiresAt: expect.any(String),
    });
    const shown = await app.load(urlOf(slot));
    expect(shown.text).toContain('Sales 1');
    /** The page around it has no origin that could be named here. */
    expect(shown.headers['content-security-policy']).not.toContain('frame-ancestors');
    expect(shown.headers['content-security-policy']).toContain("frame-src 'none'");
    expect(failed).not.toHaveBeenCalled();
  });

  it('gives the same answer for one they may not open, one that is gone and a version that is gone', async () => {
    const app = await start();
    expect(await open(app, reader, page)).toEqual(NOTHING);
    await letSee(reader, inner);
    await mongoose.models.ArtifactVersion.deleteOne({ artifactId: inner.id, number: 1 });
    expect(await open(app, reader, page)).toEqual(NOTHING);
    await db.tombstoneArtifact(inner.id);
    expect(await open(app, reader, page)).toEqual(NOTHING);
    /** The place itself looks the same as well, so the page around it learns nothing. */
    const other = await make(owner, 'Other', {
      embeds: [at({ id: 'artifact_none', resource: '' })],
    });
    await letSee(reader, other);
    const [one, two] = [
      await app.place(asPerson(reader, page)),
      await app.place(asPerson(reader, other)),
    ];
    const withoutTicket = (text: string) => text.replace(/data-ticket="[^"]+"/, '');
    expect(withoutTicket(one.text)).toBe(withoutTicket(two.text));
    expect(one.text).not.toContain(inner.id);
  });

  it('ends within half a minute when access to it, or to the page around it, is taken away', async () => {
    for (const lost of [inner, page]) {
      jest.restoreAllMocks();
      await letSee(reader, inner);
      await letSee(reader, page);
      const app = await start();
      const url = urlOf(await open(app, reader, page));
      expect((await app.load(url)).status).toBe(200);
      await revoke(lost);
      passTime();
      expect((await app.load(url)).status).toBe(404);
    }
  });

  it('looks up the page around them once for all places that open together', async () => {
    await letSee(reader, inner);
    const names = ['a', 'b', 'c', 'd'];
    const board = await make(owner, 'Many', { embeds: names.map((name) => at(inner, { name })) });
    await letSee(reader, board);
    const count = async (places: string[]): Promise<number> => {
      const app = await start();
      const outer = asPerson(reader, board);
      const tickets = await Promise.all(places.map((name) => app.ticketOf(outer, name)));
      let reads = 0;
      mongoose.set('debug', (_collection: string, method: string) => {
        reads += method === 'createIndex' ? 0 : 1;
      });
      await Promise.all(
        tickets.map((ticket) => app.exchange('forPerson', ticket, { user: reader })),
      );
      mongoose.set('debug', false);
      return reads;
    };
    const [one, four] = [await count(['a']), await count(names)];
    expect(one).toBe(11);
    expect(four).toBe(one + 3 * 5);
  });

  it('ends with the version around it, and when this is switched off', async () => {
    await letSee(reader, inner);
    const app = await start();
    const url = urlOf(await open(app, reader, page));
    without.add(reader.id);
    expect(await open(app, reader, page)).toEqual(NOTHING);
    expect((await app.load(url)).status).toBe(404);
    without.clear();
    expect((await app.load(url)).status).toBe(200);
    await mongoose.models.ArtifactVersion.deleteOne({ artifactId: page.id, number: 1 });
    passTime();
    expect((await app.load(url)).status).toBe(404);
  });

  it('keeps showing one that was archived', async () => {
    await letSee(reader, inner);
    await db.setArtifactArchived(inner.id, true);
    const app = await start();
    expect((await app.load(urlOf(await open(app, reader, page)))).text).toContain('Sales 1');
  });

  it('stays at a version that was named, and otherwise follows the live one', async () => {
    await letSee(reader, inner);
    const { version: _newest, ...newest } = at(inner);
    const board = await make(owner, 'Following', { embeds: [newest] });
    await letSee(reader, board);
    const app = await start();
    const opened = urlOf(await open(app, reader, board));
    await publish(owner, inner, 'Sales');
    expect((await app.load(urlOf(await open(app, reader, page)))).text).toContain('Sales 1');
    expect((await app.load(urlOf(await open(app, reader, board)))).text).toContain('Sales 2');
    /** A page that is open does not lose what it shows. */
    expect((await app.load(opened)).text).toContain('Sales 1');
  });

  it('shows what a copy of the page had, each person by their own access', async () => {
    const source = await db.getArtifactVersion({ artifactId: page.id, currentVersion: 1 }, 1);
    const copy = await make(reader, 'Copy', { embeds: source?.embeds });
    const app = await start();
    expect(await open(app, reader, copy)).toEqual(NOTHING);
    await letSee(reader, inner);
    expect((await app.load(urlOf(await open(app, reader, copy)))).text).toContain('Sales 1');
  });

  it('ends after one level, also for two that show each other', async () => {
    const mutual = await make(owner, 'Mutual', { embeds: [at(page)] });
    const alone = await make(owner, 'Alone');
    await db.publishArtifact(
      {
        artifactId: alone.id,
        baseVersion: 1,
        user: owner.id,
        files: [],
        embeds: [at(alone, { version: 2 })],
      },
      limits,
    );
    const app = await start();
    for (const [outer, version] of [
      [mutual, 1],
      [alone, 2],
    ] as const) {
      const url = urlOf(await open(app, owner, outer, 'sales', version));
      const shown = await app.load(url);
      expect(shown.status).toBe(200);
      expect(shown.headers['content-security-policy']).toContain("frame-src 'none'");
      for (const file of ['embed/sales', 'view']) {
        const deeper = url.replace(/files\/.+$/, file);
        expect((await app.load(deeper)).status).toBe(404);
      }
    }
  });

  it('is found in no other tenant', async () => {
    const [far, away] = [await join('far', 'b'), await join('away', 'b')];
    const board = await tenantStorage.run({ tenantId: 'b' }, async () => {
      await seed();
      return make(far, 'Board', { embeds: [at(inner)] });
    });
    await tenantStorage.run({ tenantId: 'b' }, () => letSee(away, inner));
    const app = await start();
    expect(await open(app, far, board)).toEqual(NOTHING);
  });

  describe('the ticket', () => {
    let app: Started;
    let ticket: string;
    beforeEach(async () => {
      await letSee(reader, inner);
      app = await start();
      ticket = await app.ticketOf(asPerson(reader, page));
    });

    it('is worth nothing to anybody else, or by another way', async () => {
      const refused = [
        await app.exchange('forPerson', ticket, { user: owner }),
        await app.exchange('forPerson', ticket),
        await app.exchange('forVisitor', ticket, { user: reader, linkId: 'x' }),
        await app.exchange('forReader', ticket, { user: reader, shareId: SHARE_ID }),
      ];
      for (const { status, body } of refused) {
        expect({ status, body }).toEqual({ status: 404, body: { error: { code: 'not_found' } } });
      }
    });

    it('has to be the one that was given out', async () => {
      const address = new URL(app.addressOf(asPerson(reader, page), 'view'));
      const token = address.pathname.split('/')[2];
      for (const wrong of [undefined, 7, '', 'x', `${ticket}x`, token]) {
        expect((await app.exchange('forPerson', wrong, { user: reader })).status).toBe(404);
      }
      expect((await app.load(`https://${HOST}/exhibit/${ticket}/files/index.html`)).status).toBe(
        404,
      );
      jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 3_600_000);
      expect((await app.exchange('forPerson', ticket, { user: reader })).status).toBe(404);
    });

    it('exists only for a place that the version has', async () => {
      expect((await app.place(asPerson(reader, page), 'costs')).status).toBe(404);
      expect((await app.place(asPerson(reader, inner), 'sales')).status).toBe(404);
    });
  });

  it('may not be an address of ours for something else than the page names', async () => {
    const secret = await make(owner, 'Secret');
    await letSee(reader, inner);
    await letSee(reader, secret);
    const app = await start();
    const { address } = createSlotLinks(keys);
    const grantFor = (made: Made, version: number) =>
      address(
        {
          outer: asPerson(reader, page),
          slot: 'sales',
          expires: Date.now() + 60_000,
          artifactId: made.id,
          version,
        },
        { kind: 'html', entry: 'index.html' },
        configOf(),
      )?.url ?? '';
    await publish(owner, inner, 'Sales');
    expect((await app.load(grantFor(inner, 1))).status).toBe(200);
    expect((await app.load(grantFor(inner, 2))).status).toBe(404);
    expect((await app.load(grantFor(secret, 1))).status).toBe(404);
  });

  it('says that something failed, and not that there is nothing', async () => {
    const app = await start();
    const ticket = await app.ticketOf(asPerson(reader, page));
    jest.spyOn(db, 'getServedArtifact').mockRejectedValue(new Error(`no ${inner.id}`));
    const broken = await start();
    const answer = await broken.exchange('forPerson', ticket, { user: reader });
    expect(answer.status).toBe(500);
    expect(answer.body).toEqual({ error: { code: 'server_error' } });
    expect(JSON.stringify(failed.mock.calls)).not.toContain(inner.id);
  });
});

describe('the page of a place', () => {
  const connect = (headers: Record<string, string>) => headers['connection-allowlist'];

  it('may connect to the host of the artifact in it, and nothing else may', async () => {
    originUrl = 'https://{artifact}.example.net';
    const owner = await join('owner');
    const [sales, costs] = [await make(owner, 'Sales'), await make(owner, 'Costs')];
    const page = await make(owner, 'Board', {
      embeds: [at(sales), at(costs, { name: 'costs' })],
    });
    const app = await start();
    const outer = asPerson(owner, page);
    const hostOf = (made: Made) => new URL(app.addressOf(asPerson(owner, made), 'view')).origin;
    expect(new Set([page, sales, costs].map(hostOf)).size).toBe(3);

    const [one, two] = [await app.place(outer), await app.place(outer, 'costs')];
    expect(connect(one.headers)).toBe(`(response-origin "${hostOf(sales)}")`);
    expect(connect(two.headers)).toBe(`(response-origin "${hostOf(costs)}")`);
    expect(one.headers['content-security-policy']).toContain(
      `frame-src ${hostOf(sales)}/exhibit/;`,
    );

    /** The page around it names none of them, and so does what is shown in it. */
    const urls = [
      app.addressOf(outer, 'view'),
      app.addressOf(outer, 'files/index.html'),
      urlOf(await open(app, owner, page)),
    ];
    for (const url of urls) {
      const { status, headers } = await app.load(url);
      expect(status).toBe(200);
      expect(connect(headers)).toBe('(response-origin)');
    }
    const file = await app.load(app.addressOf(outer, 'files/index.html'));
    const policy = file.headers['content-security-policy'];
    expect(policy).toContain(`frame-src ${app.addressOf(outer, 'embed/')};`);
    expect(policy).not.toContain(new URL(hostOf(sales)).host);
    expect(policy).not.toContain(new URL(hostOf(costs)).host);
  });

  it('needs no other host when all artifacts have the same', async () => {
    const owner = await join('owner');
    const page = await make(owner, 'Board', { embeds: [at(await make(owner, 'Sales'))] });
    const app = await start();
    const answer = await app.place(asPerson(owner, page));
    expect(connect(answer.headers)).toBe('(response-origin)');
    expect(answer.headers['cache-control']).toContain('private, no-cache');
    expect(answer.headers['content-security-policy']).not.toContain('frame-ancestors');
    expect(answer.text).not.toContain('<iframe');
    const tab = await app.place(asPerson(owner, page)).set('Sec-Fetch-Dest', 'document');
    expect(tab.status).toBe(404);
  });
});

describe('with live data', () => {
  const policyOf = async (app: Started, slot: TArtifactSlot) =>
    (await app.load(urlOf(slot))).headers['content-security-policy'];
  let owner: IUser;
  beforeEach(async () => {
    owner = await join('owner');
  });

  it('shows a live artifact still in a page without live data', async () => {
    const inner = await make(owner, 'Sales', { live: LIVE });
    const page = await make(owner, 'Board', { embeds: [at(inner)] });
    const app = await start();
    const slot = await open(app, owner, page);
    expect(slot).toMatchObject({ isShown: true, links: LIVE.links });
    expect(slot).not.toHaveProperty('live');
    expect(mayJoin).not.toHaveBeenCalled();
    expect(await policyOf(app, slot)).not.toContain("'unsafe-inline' blob:");
  });

  it('serves a still artifact as strictly as a live one in a page with live data', async () => {
    const inner = await make(owner, 'Sales');
    const text = await make(owner, 'Notes', { kind: 'document' });
    const list = [at(inner), at(text, { name: 'notes' })];
    const still = await make(owner, 'Still', { embeds: list });
    const board = await make(owner, 'Board', { embeds: list, live: LIVE });
    const app = await start();
    const scripts = (policy: string) => /script-src ([^;]+)/.exec(policy)?.[1];
    expect(scripts(await policyOf(app, await open(app, owner, still)))).toContain(
      "'unsafe-inline'",
    );
    const slot = await open(app, owner, board);
    expect(scripts(await policyOf(app, slot))).not.toContain("'unsafe-inline'");
    expect(slot).toMatchObject({ isShown: true, links: [] });
    /** A document runs nothing of its own, so its links stay as they are. */
    expect(await open(app, owner, board, 'notes')).not.toHaveProperty('links');
  });

  it('lets one be live only where the page says so, and both may be together', async () => {
    const inner = await make(owner, 'Sales', { live: LIVE });
    const own = { calls: '{}', links: [] };
    const page = await make(owner, 'Board', {
      live: own,
      embeds: [at(inner, { live: true }), at(inner, { name: 'still' })],
    });
    const app = await start();
    expect(await open(app, owner, page)).toMatchObject({ live: { calls: { sales: {} } } });
    expect(mayJoin).toHaveBeenCalledWith(undefined, own, LIVE);
    expect(await open(app, owner, page, 'still')).not.toHaveProperty('live');
    mayJoin.mockResolvedValue(false);
    const refused = await open(app, owner, page);
    expect(refused).toMatchObject({ isShown: true });
    expect(refused).not.toHaveProperty('live');
  });
});

describe('an artifact in a page that a public link shows', () => {
  let owner: IUser;
  let inner: Made;
  let page: Made;
  let linkId: string;
  const env: NodeJS.ProcessEnv = {};
  const save = async (person: IUser, { id }: Made, version: number | null = 1): Promise<string> => {
    const { id: userId, tenantId } = person;
    const links = createPublicLinks({
      db,
      env,
      check,
      filter: createArtifactFilter({ db }),
      isBanned,
      getAppConfig,
      logger: { error: failed },
    });
    const none = async () => undefined;
    const saved = await links.save(
      { user: { id: userId, role: ROLE, tenantId, idOnTheSource: null }, config: configOf() },
      id,
      { seen: null, version },
      { announce: none, settle: none },
    );
    if (!saved.ok) {
      throw new Error(saved.error.code);
    }
    return saved.value.linkId;
  };
  const visit = async (app: Started, made = page): Promise<request.Response> => {
    const link = await db.getArtifactLink(made.id);
    const revision = link?.revision ?? 0;
    const outer = { linkId, revision, newest: false, artifactId: made.id, version: 1 };
    return app.exchange('forVisitor', await app.ticketOf(outer), { linkId });
  };

  beforeEach(async () => {
    owner = await join('owner');
    inner = await make(owner, 'Sales');
    page = await make(owner, 'Board', { embeds: [at(inner)] });
    linkId = await save(owner, page);
  });

  it('needs a public link of its own, and says nothing about people or ids', async () => {
    const app = await start();
    expect((await visit(app)).body).toEqual(NOTHING);
    await save(owner, inner);
    passTime();
    const { body, status } = await visit(app);
    expect(status).toBe(200);
    expect(body).toMatchObject({ isShown: true, title: 'Sales' });
    expect((await app.load(body.url)).text).toContain('Sales 1');
    for (const field of ['artifactId', 'version', 'live']) {
      expect(body).not.toHaveProperty(field);
    }
    expect(JSON.stringify(body)).not.toContain(inner.id);
  });

  it('is shown only in the version that its link shows', async () => {
    await publish(owner, inner, 'Sales');
    await save(owner, inner, 2);
    const app = await start();
    expect((await visit(app)).body).toEqual(NOTHING);
    const { version: _newest, ...newest } = at(inner);
    page = await make(owner, 'Following', { embeds: [newest] });
    linkId = await save(owner, page);
    const { body } = await visit(app);
    expect((await app.load(body.url)).text).toContain('Sales 2');
  });

  it('is shown only if whoever made the page public may share it too', async () => {
    const other = await join('other');
    const theirs = await make(other, 'Theirs');
    await save(other, theirs);
    page = await make(owner, 'Mixed', { embeds: [at(theirs)] });
    linkId = await save(owner, page);
    await letSee(owner, theirs);
    expect((await visit(await start())).body).toEqual(NOTHING);
    await grant(owner, theirs, AccessRoleIds.ARTIFACT_OWNER);
    expect((await visit(await start())).body).toMatchObject({ isShown: true });
    without.add(owner.id);
    expect((await visit(await start())).body).toEqual(NOTHING);
  });

  it('is listed before the page is made public, with why, if visitors will not see it', async () => {
    const other = await join('other');
    const [newer, none, theirs, secret] = [
      await make(owner, 'Newer'),
      await make(owner, 'None'),
      await make(other, 'Theirs'),
      await make(other, 'Secret'),
    ];
    await publish(owner, newer, 'Newer');
    for (const [person, made, version] of [
      [owner, inner, 1],
      [owner, newer, 2],
      [other, theirs, 1],
      [other, secret, 1],
    ] as const) {
      await save(person, made, version);
    }
    await letSee(owner, theirs);
    const { version: _pinned, ...following } = at(newer, { name: 'following' });
    const places = [
      at(inner),
      following,
      at(newer, { name: 'newer' }),
      at(none, { name: 'none' }),
      at(theirs, { name: 'theirs' }),
      at(secret, { name: 'secret' }),
      { name: 'gone', artifactId: 'artifact_gone', version: 1 },
    ];
    page = await make(owner, 'Everything', { embeds: places });
    linkId = await save(owner, page);

    const openLink = createPublicAccess({ db, env, check, isBanned, getAppConfig });
    const find = createHiddenPlaces({ db, check, openLink });
    const callerOf = (person: IUser) => ({
      user: { id: person.id, role: ROLE, idOnTheSource: null },
      config: configOf(person.id),
    });
    const found = await find(callerOf(owner), page.id, 1);
    expect(found).toEqual({
      ok: true,
      value: [
        { name: 'newer', title: 'Newer', reason: 'other_version' },
        { name: 'none', title: 'None', reason: 'no_link' },
        { name: 'theirs', title: 'Theirs', reason: 'not_shared' },
        { name: 'secret', reason: 'not_shared' },
        { name: 'gone', reason: 'not_shared' },
      ],
    });

    /** It says the same as what visitors then get. */
    const app = await start();
    const outer = { linkId, revision: 0, newest: false, artifactId: page.id, version: 1 };
    const shown: string[] = [];
    for (const { name } of places) {
      const { body } = await app.exchange('forVisitor', await app.ticketOf(outer, name), {
        linkId,
      });
      shown.push(...(body.isShown ? [name] : []));
    }
    expect(shown).toEqual(['sales', 'following']);

    await letSee(other, page);
    expect(await find(callerOf(other), page.id)).toEqual({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await find(callerOf(await join('stranger')), page.id)).toEqual({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(await find(callerOf(owner), page.id, 9)).toEqual({
      ok: false,
      error: { code: 'version_not_found' },
    });
  });

  it('tells an open page which of its places it has to ask for again', async () => {
    await save(owner, inner);
    const app = await start();
    const revision = (await db.getArtifactLink(page.id))?.revision ?? 0;
    const outer = { linkId, revision, newest: false, artifactId: page.id, version: 1 };
    const { body } = await visit(app);
    const shown = {
      page: app.addressOf(outer, 'view'),
      places: [body.url, 'https://nowhere.example/'],
    };
    const told = async () => (await app.ask('forVisitor', { linkId }, shown)).body;
    expect(await told()).toEqual({ page: 'shown', stale: [1] });
    await db.withdrawArtifactLink(inner.id);
    passTime();
    expect(await told()).toEqual({ page: 'shown', stale: [0, 1] });
  });

  it('has an open page loaded anew when a place changes after its address ended', async () => {
    await save(owner, inner);
    const app = await start();
    const revision = (await db.getArtifactLink(page.id))?.revision ?? 0;
    const outer = { linkId, revision, newest: false, artifactId: page.id, version: 1 };
    const shown = { page: app.addressOf(outer, 'view'), places: [(await visit(app)).body.url] };
    const told = async () => (await app.ask('forVisitor', { linkId }, shown)).body;
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 3 * 3_600_000);
    expect(await told()).toEqual({ page: 'shown', stale: [] });
    await db.withdrawArtifactLink(inner.id);
    passTime();
    expect(await told()).toEqual({ page: 'replaced', stale: [] });
  });

  it('takes a place made for another version than the page for one to ask for again', async () => {
    await save(owner, inner);
    await db.withdrawArtifactLink(page.id);
    linkId = await save(owner, page, null);
    const app = await start();
    const outer = { linkId, revision: 1, newest: true, artifactId: page.id, version: 1 };
    const placed = await app.exchange('forVisitor', await app.ticketOf(outer), { linkId });
    const places = [urlOf(placed.body)];
    await publish(owner, page, 'Board');
    passTime();
    const shown = { page: app.addressOf({ ...outer, version: 2 }, 'view'), places };
    const { body } = await app.ask('forVisitor', { linkId }, shown);
    expect(body).toEqual({ page: 'shown', stale: [0] });
  });

  it('ends when one of the two links does', async () => {
    for (const lost of [inner, page]) {
      jest.restoreAllMocks();
      await db.withdrawArtifactLink(inner.id);
      await db.withdrawArtifactLink(page.id);
      linkId = await save(owner, page);
      await save(owner, inner);
      const app = await start();
      const { body } = await visit(app);
      expect((await app.load(body.url)).status).toBe(200);
      await db.withdrawArtifactLink(lost.id);
      passTime();
      expect((await app.load(body.url)).status).toBe(404);
    }
  });

  it('is never live, and refuses the ticket of another link', async () => {
    const live = await make(owner, 'Live', { live: LIVE });
    await save(owner, live);
    page = await make(owner, 'Board', {
      live: { calls: '{}', links: [] },
      embeds: [at(live, { live: true })],
    });
    const wrong = linkId;
    linkId = await save(owner, page);
    const app = await start();
    const { body } = await visit(app);
    expect(body).toMatchObject({ isShown: true });
    expect(body).not.toHaveProperty('live');
    expect(mayJoin).not.toHaveBeenCalled();
    const outer = { linkId, revision: 0, newest: false, artifactId: page.id, version: 1 };
    const ticket = await app.ticketOf(outer);
    expect((await app.exchange('forVisitor', ticket, { linkId: wrong })).status).toBe(404);
  });
});

describe('an artifact in a page of a shared chat', () => {
  let owner: IUser;
  let inner: Made;
  let page: Made;
  const share = async (included: [Made, number][], shareId = SHARE_ID): Promise<void> => {
    const link = await mongoose.models.SharedLink.create({
      shareId,
      conversationId: `conversation_${shareId}`,
      user: owner.id,
      artifacts: included.map(([{ id }, version]) => ({ artifactId: id, version })),
    });
    const role = await db.findRoleByIdentifier(AccessRoleIds.SHARED_LINK_VIEWER);
    const id = link._id.toString();
    const bits = role?.permBits ?? 0;
    await db.grantPermission(PrincipalType.PUBLIC, null, ResourceType.SHARED_LINK, id, bits, id);
  };
  const outerOf = (made: Made, reader?: IUser): ViewGrant => ({
    shareId: SHARE_ID,
    artifactId: made.id,
    version: 1,
    ...(reader && { reader: { userId: reader.id, credentials: 0 } }),
  });
  const read = async (app: Started, made = page, user?: IUser): Promise<TArtifactSlot> => {
    const ticket = await app.ticketOf(outerOf(made, user));
    const answer = await app.exchange('forReader', ticket, { user, shareId: SHARE_ID });
    expect(answer.status).toBe(200);
    return answer.body;
  };

  beforeEach(async () => {
    owner = await join('owner');
    inner = await make(owner, 'Sales');
    page = await make(owner, 'Board', { embeds: [at(inner)] });
  });

  it('is shown if exactly this version was shared too', async () => {
    await share([
      [page, 1],
      [inner, 1],
    ]);
    const app = await start();
    const slot = await read(app);
    expect((await app.load(urlOf(slot))).text).toContain('Sales 1');
    expect(slot).not.toHaveProperty('artifactId');
    expect(slot).not.toHaveProperty('version');
  });

  it('is not shown if it was not shared, or in another version, also not to its owner', async () => {
    await publish(owner, inner, 'Sales');
    await share([
      [page, 1],
      [inner, 2],
    ]);
    expect(await read(await start())).toEqual(NOTHING);
    expect(await read(await start(), page, owner)).toEqual(NOTHING);
    await mongoose.models.SharedLink.deleteMany({});
    await share([[page, 1]]);
    expect(await read(await start())).toEqual(NOTHING);
  });

  it('does not move on where the page follows the newest version', async () => {
    const { version: _newest, ...newest } = at(inner);
    const board = await make(owner, 'Following', { embeds: [newest] });
    await publish(owner, inner, 'Sales');
    await publish(owner, inner, 'Sales', 2);
    await share([
      [board, 1],
      [inner, 1],
      [inner, 2],
    ]);
    const app = await start();
    expect((await app.load(urlOf(await read(app, board)))).text).toContain('Sales 2');
  });

  it('is shown to somebody of a tenant when the chat has none', async () => {
    await share([
      [page, 1],
      [inner, 1],
    ]);
    const reader = await join('reader', 'b');
    const app = await start();
    const outer: ViewGrant = {
      ...outerOf(page),
      reader: { userId: reader.id, credentials: 0, tenantId: 'b' },
    };
    const ticket = await app.ticketOf(outer);
    const { body } = await tenantStorage.run({ tenantId: 'b' }, async () =>
      app.exchange('forReader', ticket, { user: reader, shareId: SHARE_ID }),
    );
    expect((await app.load(body.url)).text).toContain('Sales 1');
  });

  it('gives an open page one answer for what never existed, ended or is not theirs', async () => {
    await share([
      [page, 1],
      [inner, 1],
    ]);
    const [reader, other] = [await join('reader'), await join('other')];
    const app = await start();
    const address = app.addressOf(outerOf(page, reader), 'view');
    const places = [urlOf(await read(app, page, reader))];
    const own = { shareId: SHARE_ID, artifactId: page.id, version: '1' };
    const told = async (user?: IUser, params = own, shown = address) => {
      const { status, body } = await app.ask('forReader', params, { page: shown, places }, user);
      return [status, body];
    };
    const gone = [200, { page: 'gone', stale: [] }];
    expect(await told(reader)).toEqual([200, { page: 'shown', stale: [] }]);
    expect(await told(other)).toEqual(gone);
    expect(await told()).toEqual(gone);
    expect(await told(reader, { ...own, shareId: 'share_other' })).toEqual(gone);
    expect(await told(reader, own, 'https://nowhere.example/')).toEqual(gone);
    const signedOut = await app
      .ask('forReader', own, { page: address, places })
      .set('Authorization', 'Bearer ended');
    expect(signedOut.status).toBe(401);
    await mongoose.models.SharedLink.deleteMany({});
    passTime();
    expect(await told(reader)).toEqual(gone);
  });

  it('refuses the ticket of another reader or another chat, and ends with the chat', async () => {
    await share([
      [page, 1],
      [inner, 1],
    ]);
    const [reader, other] = [await join('reader'), await join('other')];
    const app = await start();
    const url = urlOf(await read(app, page, reader));
    expect((await app.load(url)).status).toBe(200);
    const ticket = await app.ticketOf(outerOf(page, reader));
    for (const who of [{ user: other }, {}, { user: reader, shareId: 'share_other' }]) {
      const answer = await app.exchange('forReader', ticket, { shareId: SHARE_ID, ...who });
      expect(answer.status).toBe(404);
    }
    without.add(owner.id);
    expect(await read(await start(), page, reader)).toEqual(NOTHING);
    without.clear();
    await mongoose.models.SharedLink.deleteMany({});
    passTime();
    expect((await app.load(url)).status).toBe(404);
  });
});

describe('createSlotLimiter', () => {
  const build = (user?: { id: string }) => {
    const app = express();
    app.use((req, _res, next) => next(void Object.assign(req, { user, config: configOf() })));
    app.use(createSlotLimiter({ limiterCache: () => undefined, removePorts: ({ ip }) => ip }));
    app.post('/', (_req, res) => void res.sendStatus(204));
    return app;
  };
  const statuses = async (app: express.Express, count: number): Promise<number[]> => {
    const found: number[] = [];
    for (let i = 0; i < count; i++) {
      found.push((await request(app).post('/')).status);
    }
    return found;
  };

  it('counts a person by themselves, and a visitor by address with room for whole pages', async () => {
    embeds = { enabled: true, opensPerMinute: 2, maxPerPage: 2 };
    publicLinks = { enabled: true, opensPerMinute: 2 };
    expect(await statuses(build({ id: 'one' }), 3)).toEqual([204, 204, 429]);
    expect(await statuses(build(), 5)).toEqual([204, 204, 204, 204, 429]);
    const answer = await request(build({ id: 'one' })).post('/');
    expect(answer.status).toBe(204);
  });
});

describe('createCheckLimiter', () => {
  it('lets ten open pages ask for every page that may be opened', async () => {
    publicLinks = { enabled: true, opensPerMinute: 1 };
    const app = express();
    app.use((req, _res, next) => next(void Object.assign(req, { config: configOf() })));
    app.use(createCheckLimiter({ limiterCache: () => undefined, removePorts: ({ ip }) => ip }));
    app.post('/', (_req, res) => void res.sendStatus(204));
    for (let asked = 0; asked < 10; asked++) {
      expect((await request(app).post('/')).status).toBe(204);
    }
    const over = await request(app).post('/');
    expect([over.status, over.body]).toEqual([429, { error: { code: 'too_many_checks' } }]);
    expect(over.headers['cache-control']).toBe('private, no-store');
  });
});
