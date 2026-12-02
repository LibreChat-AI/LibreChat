jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

import mongoose, { Types, Model } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import { PrincipalType, AccessRoleIds } from 'librechat-data-provider';
import type { IAclEntry, ISharedLink } from '@librechat/data-schemas';
import { AccessControlService } from '~/acl/accessControlService';
import {
  autoMigrateLegacyLink,
  grantCreationPermissions,
  ensureLinkPermissions,
  updateSharedLinkPermissionsExpiration,
  deleteSharedLinkWithCleanup,
  deleteConvoSharedLinksWithCleanup,
  deleteAllSharedLinksWithCleanup,
} from './service';

let mongoServer: MongoMemoryServer;
let AclEntry: Model<IAclEntry>;
let SharedLink: Model<ISharedLink>;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  createModels(mongoose);
  const methods = createMethods(mongoose);
  await methods.seedDefaultRoles();
  AclEntry = mongoose.models.AclEntry as Model<IAclEntry>;
  SharedLink = mongoose.models.SharedLink as Model<ISharedLink>;
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongoServer?.stop();
});

beforeEach(async () => {
  await AclEntry.deleteMany({});
  await SharedLink.deleteMany({});
});

const userId = new Types.ObjectId().toString();

async function createTestLink(overrides: Partial<ISharedLink> = {}) {
  return SharedLink.create({
    shareId: `share-${Date.now()}-${Math.random()}`,
    conversationId: 'convo1',
    user: userId,
    messages: [],
    ...overrides,
  });
}

async function createLegacyLink(isPublic: boolean) {
  const link = await createTestLink();
  await mongoose.connection
    .db!.collection('sharedlinks')
    .updateOne({ _id: link._id }, { $set: { isPublic } });
  return link;
}

describe('autoMigrateLegacyLink', () => {
  async function createOwnerlessLegacyLink(isPublic: boolean) {
    const link = await SharedLink.create({
      shareId: `share-${Date.now()}-${Math.random()}`,
      conversationId: 'convo1',
      messages: [],
    });
    await mongoose.connection
      .db!.collection('sharedlinks')
      .updateOne({ _id: link._id }, { $set: { isPublic } });
    return link;
  }

  test('grants OWNER and PUBLIC VIEWER for public legacy link', async () => {
    const link = await createLegacyLink(true);
    await autoMigrateLegacyLink({
      _id: link._id,
      conversationId: link.conversationId,
      user: userId,
      shareId: link.shareId,
      isPublic: true,
    });

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    const hasOwner = entries.some((e) => e.principalType === PrincipalType.USER);
    const hasPublic = entries.some((e) => e.principalType === PrincipalType.PUBLIC);
    expect(hasOwner).toBe(true);
    expect(hasPublic).toBe(true);
  });

  test('grants OWNER only for private legacy link (isPublic: false)', async () => {
    const link = await createLegacyLink(false);
    await autoMigrateLegacyLink({
      _id: link._id,
      conversationId: link.conversationId,
      user: userId,
      shareId: link.shareId,
      isPublic: false,
    });

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    const hasOwner = entries.some((e) => e.principalType === PrincipalType.USER);
    const hasPublic = entries.some((e) => e.principalType === PrincipalType.PUBLIC);
    expect(hasOwner).toBe(true);
    expect(hasPublic).toBe(false);
  });

  test('grants PUBLIC VIEWER for ownerless public legacy link', async () => {
    const link = await createOwnerlessLegacyLink(true);
    await autoMigrateLegacyLink({
      _id: link._id,
      conversationId: link.conversationId,
      shareId: link.shareId,
      isPublic: true,
    });

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    const hasOwner = entries.some((e) => e.principalType === PrincipalType.USER);
    const hasPublic = entries.some((e) => e.principalType === PrincipalType.PUBLIC);
    expect(hasOwner).toBe(false);
    expect(hasPublic).toBe(true);
  });

  test('removes isPublic field from document', async () => {
    const link = await createLegacyLink(true);
    await autoMigrateLegacyLink({
      _id: link._id,
      conversationId: link.conversationId,
      user: userId,
      shareId: link.shareId,
      isPublic: true,
    });

    const rawDoc = await mongoose.connection
      .db!.collection('sharedlinks')
      .findOne({ _id: link._id });
    expect(rawDoc).not.toHaveProperty('isPublic');
  });

  test('preserves isPublic when grant fails, allowing retry on next access', async () => {
    const link = await createLegacyLink(true);
    const AccessRole = mongoose.models.AccessRole;
    await AccessRole.deleteOne({ accessRoleId: AccessRoleIds.SHARED_LINK_OWNER });

    try {
      await autoMigrateLegacyLink({
        _id: link._id,
        conversationId: link.conversationId,
        user: userId,
        shareId: link.shareId,
        isPublic: true,
      });

      const rawDoc = await mongoose.connection
        .db!.collection('sharedlinks')
        .findOne({ _id: link._id });
      expect(rawDoc).toHaveProperty('isPublic');
    } finally {
      const methods = createMethods(mongoose);
      await methods.seedDefaultRoles();
    }
  });

  test('is idempotent — does not duplicate ACL entries on repeated calls', async () => {
    const link = await createLegacyLink(true);
    const args = {
      _id: link._id,
      conversationId: link.conversationId,
      user: userId,
      shareId: link.shareId,
      isPublic: true,
    };
    await autoMigrateLegacyLink(args);
    await autoMigrateLegacyLink(args);

    const ownerEntries = await AclEntry.find({
      resourceId: link._id,
      principalType: PrincipalType.USER,
    }).lean();
    expect(ownerEntries).toHaveLength(1);
  });

  /**
   * The share page requests a link's config and its messages together, and both requests run the
   * migration. Each finds no grant, so each used to write its own.
   */
  test('grants each principal once when a legacy link is first viewed by concurrent requests', async () => {
    const links = await Promise.all(Array.from({ length: 40 }, () => createLegacyLink(true)));

    /** One link at a time keeps each link's requests overlapping instead of queueing for a socket. */
    for (const link of links) {
      await Promise.all(
        Array.from({ length: 8 }, () =>
          autoMigrateLegacyLink({
            _id: link._id,
            conversationId: link.conversationId,
            user: userId,
            shareId: link.shareId,
            isPublic: true,
          }),
        ),
      );
    }

    const entries = await AclEntry.find({
      resourceId: { $in: links.map((link) => link._id) },
    }).lean();
    const grants = new Map<string, number>();
    for (const entry of entries) {
      const grant = `${entry.resourceId.toString()}:${entry.principalType}`;
      grants.set(grant, (grants.get(grant) ?? 0) + 1);
    }
    expect(grants.size).toBe(links.length * 2);
    expect([...grants.values()].every((count) => count === 1)).toBe(true);
    const migrated = await mongoose.connection
      .db!.collection('sharedlinks')
      .countDocuments({ _id: { $in: links.map((link) => link._id) }, isPublic: { $exists: true } });
    expect(migrated).toBe(0);
  });
});

describe('grantCreationPermissions', () => {
  test.each([1, 2, 3])(
    'cleans up the unpublished link when history fence %i fails',
    async (failure) => {
      let calls = 0;
      const link = await createTestLink();
      const lost = new Error('history lease lost');
      await expect(
        grantCreationPermissions(link._id, userId, true, undefined, async () => {
          if (++calls === failure) throw lost;
        }),
      ).rejects.toBe(lost);
      expect(await SharedLink.findById(link._id)).toBeNull();
      expect(await AclEntry.countDocuments({ resourceId: link._id })).toBe(0);
    },
  );

  test('creates OWNER and PUBLIC VIEWER AclEntries', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, true);

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    expect(entries).toHaveLength(2);

    const owner = entries.find((e) => e.principalType === PrincipalType.USER);
    expect(owner).toBeDefined();
    expect(owner!.principalId!.toString()).toBe(userId);

    const pub = entries.find((e) => e.principalType === PrincipalType.PUBLIC);
    expect(pub).toBeDefined();
  });

  test('creates only OWNER when grantPublic is false', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, false);

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0].principalType).toBe(PrincipalType.USER);
  });

  test('propagates shared link expiration to created AclEntries', async () => {
    const expiredAt = new Date(Date.now() + 60 * 60 * 1000);
    const link = await createTestLink({ expiredAt });

    await grantCreationPermissions(link._id, userId, true, expiredAt);

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.expiredAt?.toISOString()).toBe(expiredAt.toISOString());
    }
  });

  test('deletes SharedLink when OWNER grant fails', async () => {
    const link = await createTestLink();

    try {
      const AccessRole = mongoose.models.AccessRole;
      await AccessRole.deleteOne({ accessRoleId: AccessRoleIds.SHARED_LINK_OWNER });

      await expect(grantCreationPermissions(link._id, userId, true)).rejects.toThrow();

      const linkAfter = await SharedLink.findById(link._id);
      expect(linkAfter).toBeNull();
    } finally {
      const methods = createMethods(mongoose);
      await methods.seedDefaultRoles();
    }
  });
});

describe('ensureLinkPermissions', () => {
  test('creates OWNER AclEntry for legacy link with no entries', async () => {
    const link = await createTestLink();

    const beforeCount = await AclEntry.countDocuments({ resourceId: link._id });
    expect(beforeCount).toBe(0);

    await ensureLinkPermissions(link._id, userId);

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    expect(entries).toHaveLength(1);
    expect(entries[0].principalType).toBe(PrincipalType.USER);
  });

  test('is idempotent — does not duplicate on repeated calls', async () => {
    const link = await createTestLink();

    await ensureLinkPermissions(link._id, userId);
    await ensureLinkPermissions(link._id, userId);

    const entries = await AclEntry.find({ resourceId: link._id }).lean();
    expect(entries).toHaveLength(1);
  });

  test('does not write when the owner grant is already in place', async () => {
    const link = await createTestLink();
    await ensureLinkPermissions(link._id, userId);
    const [granted] = await AclEntry.find({ resourceId: link._id }).lean();

    await ensureLinkPermissions(link._id, userId);

    const [after] = await AclEntry.find({ resourceId: link._id }).lean();
    // Rendering the badge must not keep re-granting: `grantedAt` has to stand still.
    expect(after.grantedAt?.toISOString()).toBe(granted.grantedAt?.toISOString());
  });

  test('still runs the legacy migration when the owner grant already exists', async () => {
    const link = await createTestLink();
    await ensureLinkPermissions(link._id, userId);
    // A legacy row keeps its marker until every grant it needs exists.
    await SharedLink.updateOne({ _id: link._id }, { $set: { isPublic: true } });

    await ensureLinkPermissions(link._id, userId);

    const migrated = await SharedLink.findById(link._id).lean();
    expect((migrated as { isPublic?: boolean } | null)?.isPublic).toBeUndefined();
  });

  test('does not delete the SharedLink on failure', async () => {
    const link = await createTestLink();
    const AccessRole = mongoose.models.AccessRole;
    await AccessRole.deleteOne({ accessRoleId: AccessRoleIds.SHARED_LINK_OWNER });

    try {
      await ensureLinkPermissions(link._id, userId);

      const linkAfter = await SharedLink.findById(link._id);
      expect(linkAfter).not.toBeNull();
    } finally {
      const methods = createMethods(mongoose);
      await methods.seedDefaultRoles();
    }
  });
});

describe('updateSharedLinkPermissionsExpiration', () => {
  test('sets and clears expiration on shared-link AclEntries', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, true);

    const expiredAt = new Date(Date.now() + 60 * 60 * 1000);
    await updateSharedLinkPermissionsExpiration(link._id, expiredAt);

    const expiringEntries = await AclEntry.find({ resourceId: link._id }).lean();
    expect(expiringEntries).toHaveLength(2);
    for (const entry of expiringEntries) {
      expect(entry.expiredAt?.toISOString()).toBe(expiredAt.toISOString());
    }

    await updateSharedLinkPermissionsExpiration(link._id, null);

    const retainedEntries = await AclEntry.find({ resourceId: link._id }).lean();
    for (const entry of retainedEntries) {
      expect(entry).not.toHaveProperty('expiredAt');
    }
  });
});

function observeAclDeletion() {
  const deleteMany = AclEntry.collection.deleteMany.bind(AclEntry.collection);
  return new Promise<void>((resolve, reject) => {
    jest.spyOn(AclEntry.collection, 'deleteMany').mockImplementationOnce(async (...args) => {
      try {
        const result = await deleteMany(...args);
        resolve();
        return result;
      } catch (error) {
        reject(error);
        throw error;
      }
    });
  });
}

describe('deleteSharedLinkWithCleanup', () => {
  test('deletes link and triggers ACL cleanup', async () => {
    const link = await createTestLink();
    await grantCreationPermissions(link._id, userId, true);

    const cleanup = observeAclDeletion();
    const result = await deleteSharedLinkWithCleanup(userId, link.shareId!);

    expect(result).toMatchObject({ success: true, shareId: link.shareId! });
    expect(result!._id).toBe(link._id.toString());

    const linkAfter = await SharedLink.findById(link._id);
    expect(linkAfter).toBeNull();

    await cleanup;
    const aclAfter = await AclEntry.find({ resourceId: link._id }).lean();
    expect(aclAfter).toHaveLength(0);
  });

  test('returns null when link not found', async () => {
    const result = await deleteSharedLinkWithCleanup(userId, 'nonexistent');
    expect(result).toBeNull();
  });
});

describe('deleteConvoSharedLinksWithCleanup', () => {
  test('deletes all links for conversation and cleans up ACLs', async () => {
    const link1 = await createTestLink({ conversationId: 'convo-a' });
    const link2 = await createTestLink({ conversationId: 'convo-a' });
    await grantCreationPermissions(link1._id, userId, true);
    await grantCreationPermissions(link2._id, userId, false);

    const cleanup = observeAclDeletion();
    const result = await deleteConvoSharedLinksWithCleanup(userId, 'convo-a');

    expect(result.deletedCount).toBe(2);

    await cleanup;
    const aclAfter = await AclEntry.find({
      resourceId: { $in: [link1._id, link2._id] },
    }).lean();
    expect(aclAfter).toHaveLength(0);
  });
});

describe('deleteAllSharedLinksWithCleanup', () => {
  test('deletes all user links and cleans up ACLs', async () => {
    const link1 = await createTestLink({ conversationId: 'c1' });
    const link2 = await createTestLink({ conversationId: 'c2' });
    await grantCreationPermissions(link1._id, userId, true);
    await grantCreationPermissions(link2._id, userId, true);

    const cleanup = observeAclDeletion();
    const result = await deleteAllSharedLinksWithCleanup(userId);

    expect(result.deletedCount).toBe(2);

    await cleanup;
    const aclAfter = await AclEntry.find({
      resourceId: { $in: [link1._id, link2._id] },
    }).lean();
    expect(aclAfter).toHaveLength(0);
  });

  test('awaits ACL cleanup and keeps the links when it fails', async () => {
    const link = await createTestLink({ conversationId: 'c1' });
    await grantCreationPermissions(link._id, userId, true);
    const failure = jest.spyOn(AclEntry, 'deleteMany').mockRejectedValueOnce(new Error('acl down'));

    await expect(deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true })).rejects.toThrow(
      'acl down',
    );
    failure.mockRestore();

    expect(await SharedLink.countDocuments({ _id: link._id })).toBe(1);

    const result = await deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true });
    expect(result.deletedCount).toBe(1);
    expect(await AclEntry.countDocuments({ resourceId: link._id })).toBe(0);
  });
});

describe('persistence failures', () => {
  test.each([1, 2])(
    'compensates link and ACL after grant %s partially writes then fails',
    async (failingGrant) => {
      const link = await createTestLink();
      const original = AccessControlService.prototype.grantPermission;
      let calls = 0;
      const grant = jest
        .spyOn(AccessControlService.prototype, 'grantPermission')
        .mockImplementation(async function (this: AccessControlService, params) {
          const result = await original.call(this, params);
          if (++calls === failingGrant) {
            throw new Error('grant failed');
          }
          return result;
        });
      try {
        await expect(grantCreationPermissions(link._id, userId, true)).rejects.toThrow(
          'grant failed',
        );
        expect(await SharedLink.findById(link._id)).toBeNull();
        expect(await AclEntry.countDocuments({ resourceId: link._id })).toBe(0);
      } finally {
        grant.mockRestore();
      }
    },
  );

  test('expiration update failures reject instead of reporting success', async () => {
    const link = await createTestLink();
    const update = jest.spyOn(AclEntry, 'updateMany').mockRejectedValueOnce(new Error('acl down'));
    await expect(updateSharedLinkPermissionsExpiration(link._id, null)).rejects.toThrow('acl down');
    update.mockRestore();
  });

  test('ordinary deletion remains successful when ACL cleanup fails', async () => {
    const link = await createTestLink();
    const cleanup = jest.spyOn(AclEntry, 'deleteMany').mockRejectedValueOnce(new Error('acl down'));
    await expect(deleteSharedLinkWithCleanup(userId, link.shareId!)).resolves.toMatchObject({
      success: true,
    });
    expect(await SharedLink.findById(link._id)).toBeNull();
    cleanup.mockRestore();
  });
});

/**
 * A request grants on a link it read before a deletion removed the link and swept its entries.
 * Each writer below reads its link (the access middleware hands the migration a record it read)
 * and grants after the deletion it is given has run, as when the request and the deletion overlap.
 */
describe('grants written while their link is deleted', () => {
  type Link = Awaited<ReturnType<typeof createTestLink>>;
  type Write = (link: Link, during: () => Promise<unknown>) => Promise<void>;

  /** Runs a deletion to the end, including the ACL cleanup it does not await. */
  async function settled(remove: () => Promise<unknown>) {
    const cleanup = observeAclDeletion();
    await remove();
    await cleanup;
  }

  const deletions: Array<[string, (link: Link) => Promise<unknown>]> = [
    [
      'deleting the link',
      (link) => settled(() => deleteSharedLinkWithCleanup(userId, link.shareId!)),
    ],
    [
      'deleting its conversation',
      (link) => settled(() => deleteConvoSharedLinksWithCleanup(userId, link.conversationId)),
    ],
    ['clearing all chats', () => settled(() => deleteAllSharedLinksWithCleanup(userId))],
    ['erasing the account', () => deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true })],
  ];

  const migrate: Write = async (link, during) => {
    const record = {
      _id: link._id,
      conversationId: link.conversationId,
      user: userId,
      shareId: link.shareId,
      isPublic: true,
    };
    await during();
    await autoMigrateLegacyLink(record);
  };

  /** The owner's read finds its grant missing only once the deletion's cleanup has run. */
  const read: Write = async (link, during) => {
    const check = AccessControlService.prototype.checkPermission;
    jest
      .spyOn(AccessControlService.prototype, 'checkPermission')
      .mockImplementationOnce(async function (this: AccessControlService, params) {
        await during();
        return check.call(this, params);
      });
    await ensureLinkPermissions(link._id, userId);
  };

  const create: Write = async (link, during) => {
    await during();
    await grantCreationPermissions(link._id, userId, true);
  };

  const writers: Array<[string, () => Promise<Link>, Write]> = [
    ['the first view of a legacy link', () => createLegacyLink(true), migrate],
    [
      'the owner reading the link',
      async () => {
        const link = await createTestLink();
        await grantCreationPermissions(link._id, userId, true);
        return link;
      },
      read,
    ],
    ['creating the link', () => createTestLink(), create],
  ];

  describe.each(writers)('from %s', (_writer, setup, write) => {
    test.each(deletions)('leave nothing when written after %s', async (_deletion, remove) => {
      const link = await setup();

      await write(link, () => remove(link));

      expect(await SharedLink.countDocuments({ _id: link._id })).toBe(0);
      expect(await AclEntry.countDocuments({ resourceId: link._id })).toBe(0);
    });

    test('leave nothing when written between the erasure cleanup and the link delete', async () => {
      const link = await setup();
      const deleteLinks = SharedLink.collection.deleteMany.bind(SharedLink.collection);
      let granted = 0;
      jest.spyOn(SharedLink.collection, 'deleteMany').mockImplementationOnce(async (...args) => {
        await write(link, async () => undefined);
        granted = await AclEntry.countDocuments({ resourceId: link._id });
        return deleteLinks(...args);
      });

      await deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true });

      expect(granted).toBeGreaterThan(0);
      expect(await SharedLink.countDocuments({ _id: link._id })).toBe(0);
      expect(await AclEntry.countDocuments({ resourceId: link._id })).toBe(0);
    });
  });

  /** The rows that named the links are gone by then, so only the owner's grant can find them. */
  test('a retried erasure removes what its window left when the sweep after the delete failed', async () => {
    const links = [await createLegacyLink(true), await createLegacyLink(true)];
    const ids = links.map((link) => link._id);
    const deleteLinks = SharedLink.collection.deleteMany.bind(SharedLink.collection);
    jest.spyOn(SharedLink.collection, 'deleteMany').mockImplementationOnce(async (...args) => {
      for (const link of links) {
        await migrate(link, async () => undefined);
      }
      return deleteLinks(...args);
    });
    const sweep = AclEntry.deleteMany.bind(AclEntry);
    jest
      .spyOn(AclEntry, 'deleteMany')
      .mockImplementationOnce(sweep)
      .mockRejectedValueOnce(new Error('acl down'));

    await expect(deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true })).rejects.toThrow(
      'acl down',
    );
    expect(await AclEntry.countDocuments({ resourceId: { $in: ids } })).toBe(4);

    await deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true });

    expect(await SharedLink.countDocuments({ _id: { $in: ids } })).toBe(0);
    expect(await AclEntry.countDocuments({ resourceId: { $in: ids } })).toBe(0);
  });

  /** The erasure deletes the user's links by user, so it also removes one it never captured. */
  test('a link created between the erasure capturing the links and deleting them keeps no grant', async () => {
    await createTestLink();
    let created: Link | undefined;
    const cleanup = AclEntry.collection.deleteMany.bind(AclEntry.collection);
    jest.spyOn(AclEntry.collection, 'deleteMany').mockImplementationOnce(async (...args) => {
      created = await createTestLink();
      await grantCreationPermissions(created._id, userId, true);
      return cleanup(...args);
    });

    await deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true });

    expect(created).toBeDefined();
    expect(await SharedLink.countDocuments({ user: userId })).toBe(0);
    expect(await AclEntry.countDocuments({ resourceId: created?._id })).toBe(0);
  });

  /** A creation whose owner grant lands before the erasure's first cleanup and its public one after. */
  test('a retried erasure removes a grant made across its first cleanup when the last sweep failed', async () => {
    const link = await createTestLink();
    let ownerGranted!: () => void;
    const owner = new Promise<void>((resolve) => (ownerGranted = resolve));
    let grantPublic!: () => void;
    const publicGate = new Promise<void>((resolve) => (grantPublic = resolve));
    const grant = AccessControlService.prototype.grantPermission;
    jest
      .spyOn(AccessControlService.prototype, 'grantPermission')
      .mockImplementation(async function (this: AccessControlService, params) {
        if (params.principalType === PrincipalType.PUBLIC) {
          ownerGranted();
          await publicGate;
        }
        return grant.call(this, params);
      });
    const creating = grantCreationPermissions(link._id, userId, true);
    await owner;
    const deleteLinks = SharedLink.collection.deleteMany.bind(SharedLink.collection);
    jest.spyOn(SharedLink.collection, 'deleteMany').mockImplementationOnce(async (...args) => {
      grantPublic();
      await creating;
      return deleteLinks(...args);
    });
    const sweep = AclEntry.deleteMany.bind(AclEntry);
    jest
      .spyOn(AclEntry, 'deleteMany')
      .mockImplementationOnce(sweep)
      .mockRejectedValueOnce(new Error('acl down'));

    await expect(deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true })).rejects.toThrow(
      'acl down',
    );
    await deleteAllSharedLinksWithCleanup(userId, { awaitCleanup: true });

    expect(await SharedLink.countDocuments({ _id: link._id })).toBe(0);
    expect(await AclEntry.countDocuments({ resourceId: link._id })).toBe(0);
  });
});
