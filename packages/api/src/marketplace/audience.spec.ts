import express from 'express';
import request from 'supertest';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import { Permissions, ResourceType, PrincipalType, PermissionTypes } from 'librechat-data-provider';
import type { ListingAudience, ListingKind } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type { MarketplaceRequest } from './http';
import type { MarketplaceDeps } from './router';
import { AccessControlService } from '~/acl/accessControlService';
import { createPromptKind, createKindRegistry } from './kinds';
import { createInstallerRegistry } from './install';
import { createMarketplaceRouter } from './router';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() },
}));

const TENANT = 'tenant-a';
const MODERATOR = new Types.ObjectId();
const READER = new Types.ObjectId();

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;
let acl: AccessControlService;
let author: Types.ObjectId;
let caller: Types.ObjectId;
/** The tenant requests come from; none in a deployment without tenants. */
let tenant: string | undefined;
let autoApprove: ListingKind[];
/** Whether the config the author gets has the marketplace on. */
let marketplaceOn: boolean;
/** Whether reading that config fails; only a strict read hears of it. */
let configDown: boolean;
/** Answers whether an account is banned. */
let isBanned: MarketplaceDeps['isBanned'];
/** Runs once the author's access was checked, right before the grant is written. */
let beforeGrant: (() => Promise<unknown>) | undefined;

const inTenant = <T>(run: () => Promise<T>) => tenantStorage.run({ tenantId: tenant }, run);

const checkPermission: MarketplaceDeps['checkPermission'] = async (params) =>
  methods.hasPermission(
    await methods.getUserPrincipals({ userId: params.userId, role: params.role }),
    params.resourceType as ResourceType,
    params.resourceId,
    params.requiredPermission,
  );

function app() {
  const api = express();
  api.use(express.json());
  api.use((req: Request, _res: Response, next: NextFunction) => {
    const marketplace = req as MarketplaceRequest;
    marketplace.user = { id: caller.toString(), role: 'MARKET', tenantId: tenant };
    marketplace.config = {
      config: { marketplace: { enabled: true, moderation: { autoApprove } } },
    };
    tenantStorage.run({ tenantId: tenant }, next);
  });
  api.use(
    '/api/marketplace',
    createMarketplaceRouter({
      ...methods,
      db: methods,
      hasCapability: async () => caller === MODERATOR,
      kinds: createKindRegistry([
        createPromptKind({ getPromptGroup: (filter) => methods.getPromptGroup(filter) }),
      ]),
      installers: createInstallerRegistry([]),
      checkPermission,
      grantPermission: async ({ accessRoleId, principalType, principalId, ...params }) => {
        const role = await methods.findRoleByIdentifier(accessRoleId);
        return methods.grantPermission(
          principalType as PrincipalType,
          principalId,
          params.resourceType as ResourceType,
          params.resourceId,
          role?.permBits ?? 0,
          params.grantedBy,
          undefined,
          role?._id,
        );
      },
      getAppConfig: async ({ failClosed }) => {
        if (configDown && failClosed) {
          throw new Error('database unavailable');
        }
        return { config: { marketplace: { enabled: marketplaceOn } } } as AppConfig;
      },
      isBanned: (id) => isBanned(id),
      updatePermissions: async (params) => {
        await beforeGrant?.();
        return acl.bulkUpdateResourcePermissions(params);
      },
      limiter: { limiterCache: () => undefined, removePorts: () => undefined },
    }),
  );
  return api;
}

const as = (user: Types.ObjectId) => {
  caller = user;
  return request(app());
};

const setRole = (marketplace: object, prompts: object) =>
  inTenant(async () => {
    await mongoose.models.Role.updateOne(
      { name: 'AUTHOR' },
      {
        $set: {
          [`permissions.${PermissionTypes.MARKETPLACE}`]: marketplace,
          [`permissions.${PermissionTypes.PROMPTS}`]: prompts,
        },
      },
      { upsert: true },
    );
  });
const CAN_PUBLISH = { [Permissions.USE]: true, [Permissions.PUBLISH]: true };
const CAN_SHARE = { [Permissions.USE]: true, [Permissions.SHARE_PUBLIC]: true };

const createPrompt = () =>
  inTenant(async () => {
    const groupId = new Types.ObjectId();
    const prompt = await mongoose.models.Prompt.create({
      groupId,
      author,
      /** Content a takedown removed goes back to a moderator, so every prompt has its own. */
      prompt: `Summarize the changes of ${groupId}.`,
      type: 'text',
    });
    await mongoose.models.PromptGroup.create({
      _id: groupId,
      name: 'Weekly helper',
      category: 'writing',
      author,
      authorName: 'Author',
      productionId: prompt._id,
    });
    await methods.grantPermission(
      PrincipalType.USER,
      author,
      ResourceType.PROMPTGROUP,
      groupId,
      15,
      author,
    );
    return groupId.toString();
  });

interface Submission {
  id: string;
  listingId: string;
  versionId: string;
  body: { reviewState: string; shared?: boolean };
}

/** Publishes a new prompt, or the next version of `previous`, the way the dialog does. */
async function submit(
  audience?: ListingAudience,
  previous?: Submission,
  changelog?: string,
): Promise<Submission> {
  const id = previous?.id ?? (await createPrompt());
  const path = `/api/marketplace/listings${previous ? `/${previous.listingId}/versions` : ''}`;
  const body = { changelog, ...(previous ? {} : { source: { type: 'promptGroup', id } }) };
  const preview = await as(author)
    .post(path)
    .send({ ...body, dryRun: true })
    .expect(200);
  const res = await as(author)
    .post(path)
    .send({ ...body, audience, previewDigest: preview.body.digest })
    .expect(201);
  return { id, listingId: res.body.listingId, versionId: res.body.versionId, body: res.body };
}

const approve = ({ versionId }: Submission) =>
  as(MODERATOR).post(`/api/marketplace/versions/${versionId}/approve`).send({});

const reject = ({ versionId }: Submission) =>
  as(MODERATOR)
    .post(`/api/marketplace/versions/${versionId}/reject`)
    .send({ notes: 'Not yet' })
    .expect(200);

const queued = async ({ versionId }: Submission) => {
  const res = await as(MODERATOR).get('/api/marketplace/review').expect(200);
  return res.body.items.find((item: { versionId: string }) => item.versionId === versionId);
};

/** Where the listing stands, and who holds a grant that reaches everyone. */
const outcome = ({ listingId }: Submission) =>
  inTenant(async () => {
    const [listing, everyone] = await Promise.all([
      mongoose.models.Listing.findById(listingId).lean<{ state: string; visibility: string }>(),
      mongoose.models.AclEntry.find({
        resourceId: listingId,
        principalType: PrincipalType.PUBLIC,
      }).lean<Array<{ permBits: number; grantedBy: Types.ObjectId }>>(),
    ]);
    return { state: listing?.state, visibility: listing?.visibility, everyone };
  });
const PRIVATE = { state: 'published', visibility: 'private', everyone: [] };

const reviews = async ({ listingId }: Submission) =>
  (await as(author).get(`/api/marketplace/listings/${listingId}/reviews`).expect(200)).body;

const reads = async (user: Types.ObjectId) =>
  (await as(user).get('/api/marketplace/listings').expect(200)).body.items.map(
    (item: { id: string }) => item.id,
  );

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  acl = new AccessControlService(mongoose, methods);
  tenant = undefined;
  await inTenant(() => methods.seedDefaultRoles());
  await mongoose.models.Role.create({
    name: 'AUTHOR',
    permissions: {
      [PermissionTypes.MARKETPLACE]: CAN_PUBLISH,
      [PermissionTypes.PROMPTS]: CAN_SHARE,
    },
  });
  tenant = TENANT;
  await inTenant(() => methods.seedDefaultRoles());
  await mongoose.models.Role.create(
    [TENANT, undefined].map((tenantId) => ({
      name: 'MARKET',
      tenantId,
      permissions: { [PermissionTypes.MARKETPLACE]: CAN_PUBLISH },
    })),
  );
  await Promise.all(
    ['AclEntry', 'Listing', 'ListingVersion', 'ResourceLock'].map((name) =>
      mongoose.models[name].init(),
    ),
  );
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  tenant = TENANT;
  autoApprove = [];
  marketplaceOn = true;
  configDown = false;
  isBanned = async () => false;
  beforeGrant = undefined;
  author = new Types.ObjectId();
  await setRole(CAN_PUBLISH, CAN_SHARE);
  await mongoose.models.User.create({
    _id: author,
    email: `${author}@example.com`,
    provider: 'local',
    role: 'AUTHOR',
    tenantId: TENANT,
  });
});

describe('the audience of a version a moderator approves', () => {
  it('reaches all users once approved, and approving again changes nothing', async () => {
    const version = await submit('tenant');
    expect(version.body.reviewState).toBe('pending');
    expect((await queued(version)).audience).toBe('tenant');
    expect((await outcome(version)).everyone).toEqual([]);

    const approved = await approve(version).expect(200);
    expect(approved.body).toEqual({ ok: true, shared: true });
    const after = await outcome(version);
    expect(after).toMatchObject({
      state: 'published',
      visibility: 'tenant',
      everyone: [{ permBits: 1, grantedBy: author }],
    });
    expect(await reads(READER)).toContain(version.listingId);
    expect((await reviews(version))[0].unshared).toBeUndefined();

    await approve(version).expect(409);
    expect(await outcome(version)).toEqual(after);
  });

  it.each([['private' as const], [undefined]])('stays private when it is %s', async (audience) => {
    const version = await submit(audience);
    expect((await queued(version)).audience).toBe('private');
    const approved = await approve(version).expect(200);
    expect(approved.body).toEqual({ ok: true });
    expect(await outcome(version)).toEqual(PRIVATE);
    expect((await reviews(version))[0].unshared).toBeUndefined();
  });

  it.each([[null], ['']])(
    'reaches all users of a deployment without tenants when the author is stored with %j',
    async (tenantId) => {
      tenant = undefined;
      await mongoose.connection
        .collection('users')
        .updateOne({ _id: author }, { $set: { tenantId } });
      const approved = await approve(await submit('tenant')).expect(200);
      expect(approved.body).toEqual({ ok: true, shared: true });
    },
  );

  it.each<[string, (version: Submission) => Promise<unknown>]>([
    ['lost the right to share publicly', () => setRole(CAN_PUBLISH, { [Permissions.USE]: true })],
    ['lost the right to publish', () => setRole({ [Permissions.USE]: true }, CAN_SHARE)],
    [
      'was moved to a role without either',
      () => mongoose.models.User.updateOne({ _id: author }, { $set: { role: 'USER' } }),
    ],
    [
      'moved to another tenant',
      () =>
        mongoose.connection
          .collection('users')
          .updateOne({ _id: author }, { $set: { tenantId: 'tenant-b' } }),
    ],
    ['lost the marketplace in their config', async () => (marketplaceOn = false)],
    ['has a config that cannot be read', async () => (configDown = true)],
    ['was banned', async () => (isBanned = async (id) => id === author.toString())],
    [
      'may be banned, but nobody can tell',
      async () => (isBanned = () => Promise.reject(new Error('store unavailable'))),
    ],
    [
      'is being deleted',
      () =>
        mongoose.models.User.updateOne(
          { _id: author },
          { $set: { agentTriggerDeletionStartedAt: new Date() } },
        ),
    ],
    ['was deleted', () => mongoose.models.User.deleteOne({ _id: author })],
    [
      'lost access to the listing',
      ({ listingId }) =>
        mongoose.models.AclEntry.updateOne({ resourceId: listingId }, { $set: { permBits: 3 } }),
    ],
    [
      'deleted the source',
      ({ id }) => methods.deletePromptGroup({ _id: id, author, role: 'AUTHOR' } as never),
    ],
  ])('approves without sharing when the author %s', async (_name, change) => {
    const version = await submit('tenant');
    await inTenant(async () => change(version));
    const approved = await approve(version).expect(200);
    expect(approved.body).toEqual({ ok: true, shared: false });
    expect(await outcome(version)).toEqual(PRIVATE);
    expect((await reviews(version))[0]).toMatchObject({ state: 'approved', unshared: true });
  });

  it('tells the author also when the listing is already shared with some', async () => {
    const first = await submit('private');
    await approve(first).expect(200);
    await inTenant(async () => {
      const { listingId } = first;
      await methods.grantPermission(
        PrincipalType.ROLE,
        'MARKET',
        ResourceType.LISTING,
        listingId,
        1,
        author,
      );
      await methods.syncListingVisibility(listingId);
    });
    const next = await submit('tenant', first, 'Shorter');
    await setRole(CAN_PUBLISH, { [Permissions.USE]: true });
    expect((await approve(next).expect(200)).body).toEqual({ ok: true, shared: false });
    expect((await outcome(next)).visibility).toBe('shared');
    expect((await reviews(next))[0]).toMatchObject({ state: 'approved', unshared: true });
  });

  it('checks the rights of a collaborator whose later choice counts', async () => {
    const version = await submit('tenant');
    const owner = author;
    const collaborator = new Types.ObjectId();
    await mongoose.models.User.create({
      _id: collaborator,
      email: `${collaborator}@example.com`,
      provider: 'local',
      role: 'USER',
      tenantId: TENANT,
    });
    await inTenant(async () => {
      const resources = [
        [ResourceType.LISTING, version.listingId],
        [ResourceType.PROMPTGROUP, version.id],
      ] as const;
      for (const [type, id] of resources) {
        await methods.grantPermission(PrincipalType.USER, collaborator, type, id, 15, owner);
      }
      await methods.syncListingVisibility(version.listingId);
    });
    author = collaborator;
    await submit('tenant', version, 'Shorter');
    author = owner;

    expect((await approve(version).expect(200)).body).toEqual({ ok: true, shared: false });
    expect((await outcome(version)).everyone).toEqual([]);
  });

  it('stops telling the author once they decided on the sharing themselves', async () => {
    await setRole(CAN_PUBLISH, { [Permissions.USE]: true });
    const version = await submit('tenant');
    await approve(version).expect(200);
    expect((await reviews(version))[0].unshared).toBe(true);
    await inTenant(() => methods.syncListingVisibility(version.listingId));
    expect((await reviews(version))[0].unshared).toBeUndefined();
  });

  it('tells the author when the grant itself failed', async () => {
    const version = await submit('tenant');
    beforeGrant = async () => {
      throw new Error('database unavailable');
    };
    const approved = await approve(version).expect(200);
    expect(approved.body).toEqual({ ok: true, shared: false });
    expect((await reviews(version))[0].unshared).toBe(true);
  });

  it('tells the author when the grants of two versions failed at the same time', async () => {
    const version = await submit('tenant');
    const next = await submit('tenant', version, 'Shorter');
    let waiting = 0;
    let release: () => void;
    const together = new Promise<void>((resolve) => (release = resolve));
    beforeGrant = async () => {
      if (++waiting === 2) {
        release();
      }
      await together;
      throw new Error('database unavailable');
    };
    const approved = await Promise.all([approve(version), approve(next)]);
    expect(approved.map(({ body }) => body)).toEqual([
      { ok: true, shared: false },
      { ok: true, shared: false },
    ]);
    expect((await reviews(version)).map((row: { unshared?: boolean }) => row.unshared)).toEqual([
      true,
      true,
    ]);
  });

  it('keeps a sharing decision the author made while the grant was failing', async () => {
    const version = await submit('tenant');
    const next = await submit('tenant', version, 'Shorter');
    beforeGrant = () => inTenant(() => methods.syncListingVisibility(version.listingId));
    const approved = await approve(version).expect(200);
    expect(approved.body).toEqual({ ok: true, shared: false });
    expect((await reviews(version)).some((row: { unshared?: boolean }) => row.unshared)).toBe(
      false,
    );

    beforeGrant = undefined;
    expect((await approve(next).expect(200)).body).toEqual({ ok: true });
    expect(await outcome(version)).toEqual(PRIVATE);
  });

  it('is known to an approval that lands as soon as the version is stored', async () => {
    const create = methods.createListingVersion;
    const stored = jest
      .spyOn(methods, 'createListingVersion')
      .mockImplementationOnce(async (input) => {
        const version = await create(input);
        const approved = await as(MODERATOR)
          .post(`/api/marketplace/versions/${version._id}/approve`)
          .send({});
        expect(approved.body).toEqual({ ok: true, shared: true });
        return version;
      });
    expect((await outcome(await submit('tenant'))).visibility).toBe('tenant');
    stored.mockRestore();
  });

  it('keeps the earlier choice when a later submission could not be stored', async () => {
    const version = await submit('tenant');
    const failure = jest
      .spyOn(methods, 'createListingVersion')
      .mockRejectedValueOnce(new Error('database unavailable'));
    await expect(submit('private', version, 'Shorter')).rejects.toThrow('500');
    failure.mockRestore();
    expect((await approve(version).expect(200)).body).toEqual({ ok: true, shared: true });
  });

  it('grants nothing on a listing taken down while the grant was prepared', async () => {
    const version = await submit('tenant');
    beforeGrant = () =>
      as(MODERATOR)
        .post(`/api/marketplace/listings/${version.listingId}/takedown`)
        .send({ reason: 'Unsafe' })
        .expect(200);
    const approved = await approve(version).expect(200);
    expect(approved.body.shared).toBe(false);
    expect(await outcome(version)).toMatchObject({ state: 'removed', everyone: [] });
  });

  it('follows the choice of the resubmission, not of the rejected version', async () => {
    const opened = await submit('private');
    await reject(opened);
    const wider = await submit('tenant', opened);
    await approve(wider).expect(200);
    expect((await outcome(opened)).visibility).toBe('tenant');

    const closed = await submit('tenant');
    await reject(closed);
    expect((await outcome(closed)).everyone).toEqual([]);
    const narrower = await submit('private', closed);
    await approve(narrower).expect(200);
    expect(await outcome(closed)).toEqual(PRIVATE);
  });

  it('applies the latest choice, also when it returns to an earlier pending version', async () => {
    const closed = await submit('private');
    const open = await submit('tenant', closed);
    const reclosed = await submit('private', closed);
    expect(open.versionId).not.toBe(closed.versionId);
    expect(reclosed.versionId).toBe(closed.versionId);
    const kept = await approve(open).expect(200);
    expect(kept.body).toEqual({ ok: true });
    expect(await outcome(closed)).toEqual(PRIVATE);
    expect((await reviews(closed)).some((row: { unshared?: boolean }) => row.unshared)).toBe(false);

    const wide = await submit('tenant');
    await submit('private', wide);
    const widened = await submit('tenant', wide);
    expect(widened.versionId).toBe(wide.versionId);
    await approve(wide).expect(200);
    expect((await outcome(wide)).visibility).toBe('tenant');
  });

  it('leaves the sharing the author changed after an earlier approval', async () => {
    const shared = await submit('tenant');
    const update = await submit('tenant', shared, 'Clearer wording');
    await approve(shared).expect(200);
    await inTenant(async () => {
      await mongoose.models.AclEntry.deleteMany({
        resourceId: shared.listingId,
        principalType: PrincipalType.PUBLIC,
      });
      await methods.syncListingVisibility(shared.listingId);
    });
    const approved = await approve(update).expect(200);
    expect(approved.body).toEqual({ ok: true });
    expect(await outcome(shared)).toEqual(PRIVATE);
    expect((await reviews(shared)).some((row: { unshared?: boolean }) => row.unshared)).toBe(false);
  });
});

describe('the audience of a version published at once', () => {
  beforeEach(() => {
    autoApprove = ['prompt'];
  });

  it('is applied by the server', async () => {
    const version = await submit('tenant');
    expect(version.body).toMatchObject({ reviewState: 'approved', shared: true });
    expect((await outcome(version)).visibility).toBe('tenant');
  });

  it('is refused to a role that may not share publicly', async () => {
    await setRole(CAN_PUBLISH, { [Permissions.USE]: true });
    const version = await submit('tenant');
    expect(version.body).toMatchObject({ reviewState: 'approved', shared: false });
    expect(await outcome(version)).toEqual(PRIVATE);
  });

  it('is only the author or all users: people are picked after approval', async () => {
    const id = await createPrompt();
    const res = await as(author)
      .post('/api/marketplace/listings')
      .send({ source: { type: 'promptGroup', id }, audience: 'shared' });
    expect(res.status).toBe(400);
  });
});
