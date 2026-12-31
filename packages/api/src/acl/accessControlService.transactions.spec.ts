import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { MongoMemoryServer, MongoMemoryReplSet } from 'mongodb-memory-server';
import { ResourceType, AccessRoleIds, PrincipalType } from 'librechat-data-provider';
import {
  cleanMongoUri,
  createModels,
  createMethods,
  supportsTransactions,
  tenantStorage,
  RoleBits,
} from '@librechat/data-schemas';
import { AccessControlService } from './accessControlService';

const backends = ['standalone', 'replica', ...(process.env.FERRETDB_URI ? ['ferret'] : [])];

describe.each(backends)('ACL updates on %s with secondaryPreferred defaults', (backend) => {
  const db = new mongoose.Mongoose();
  let server: MongoMemoryServer | MongoMemoryReplSet | undefined;
  let service: AccessControlService;
  const roleReads: Array<{ address: string; inTransaction: boolean }> = [];
  const resourceId = new mongoose.Types.ObjectId();
  const userId = new mongoose.Types.ObjectId();
  const grantedBy = new mongoose.Types.ObjectId();
  const request = {
    resourceType: ResourceType.AGENT,
    resourceId,
    grantedBy,
    updatedPrincipals: [
      {
        type: PrincipalType.USER,
        id: userId.toString(),
        accessRoleId: AccessRoleIds.AGENT_VIEWER,
      },
    ],
  };

  beforeAll(async () => {
    if (backend !== 'ferret') {
      server =
        backend === 'replica'
          ? await MongoMemoryReplSet.create({ replSet: { count: 2 } })
          : await MongoMemoryServer.create();
    }
    await db.connect(server?.getUri() ?? cleanMongoUri(process.env.FERRETDB_URI!), {
      dbName: `acl_transactions_${randomUUID().replaceAll('-', '')}`,
      readPreference: 'secondaryPreferred',
      autoIndex: false,
      monitorCommands: true,
    });
    createModels(db);
    await Promise.all(
      ['AclEntry', 'AccessRole', 'Role', 'ResourceLock'].map((name) =>
        db.model(name).createIndexes(),
      ),
    );
    await createMethods(db).seedDefaultRoles();
    service = new AccessControlService(db);
    db.connection.getClient().on('commandStarted', (event) => {
      if (
        event.commandName === 'find' &&
        event.command.find === db.model('AccessRole').collection.name
      ) {
        roleReads.push({
          address: event.address,
          inTransaction: event.command.autocommit === false,
        });
      }
    });
  }, 60000);

  beforeEach(async () => {
    await db.model('AclEntry').deleteMany({});
    await db.model('ResourceLock').deleteMany({});
    roleReads.length = 0;
  });

  afterAll(async () => {
    if (db.connection.readyState === 1) await db.connection.dropDatabase();
    await db.disconnect();
    await server?.stop();
  });

  it('detects the real capability and commits a permission update', async () => {
    await expect(supportsTransactions(db)).resolves.toBe(backend === 'replica');
    await service.bulkUpdateResourcePermissions(request);
    expect(
      await db
        .model('AclEntry')
        .countDocuments({ resourceId, principalId: userId })
        .read('primary'),
    ).toBe(1);
    if (backend === 'replica') {
      const hello = await db.connection
        .db!.admin()
        .command({ hello: 1 }, { readPreference: 'primary' });
      expect(roleReads).toEqual([{ address: hello.primary, inTransaction: true }]);
    }
  });

  it('keeps the existing permission when the audited write is refused', async () => {
    await service.bulkUpdateResourcePermissions(request);
    await expect(
      service.bulkUpdateResourcePermissions({
        resourceType: ResourceType.AGENT,
        resourceId,
        grantedBy,
        revokedPrincipals: [{ type: PrincipalType.USER, id: userId.toString() }],
        beforeWrite: async () => {
          throw new Error('audit unavailable');
        },
      }),
    ).rejects.toThrow('audit unavailable');
    expect(
      await db
        .model('AclEntry')
        .countDocuments({ resourceId, principalId: userId })
        .read('primary'),
    ).toBe(1);
  });

  describe('changes of one resource at the same moment', () => {
    const target = { resourceType: ResourceType.AGENT, resourceId, grantedBy };
    const busy = { statusCode: 409, code: 'RESOURCE_PERMISSIONS_BUSY' };
    const give = (id: mongoose.Types.ObjectId, accessRoleId: AccessRoleIds) => ({
      ...target,
      updatedPrincipals: [
        { type: PrincipalType.USER, id: id.toString(), accessRoleId, viewInsights: false },
      ],
    });
    const remove = {
      ...target,
      revokedPrincipals: [{ type: PrincipalType.USER, id: userId.toString() }],
    };
    const update = (request: Parameters<typeof service.bulkUpdateResourcePermissions>[0]) =>
      service.bulkUpdateResourcePermissions(request);
    const bitsOf = async (principalId = userId) =>
      (
        await db
          .model('AclEntry')
          .find({ resourceId, principalId })
          .read('primary')
          .lean<Array<{ permBits: number }>>()
      ).map(({ permBits }) => permBits);
    const locks = () => db.model('ResourceLock').countDocuments({}).read('primary');
    const expireLease = () =>
      db.model('ResourceLock').updateMany({}, { $set: { expiresAt: new Date(0) } });

    it.each(['raise', 'remove'])('saves a raise and a removal, %s first', async (first) => {
      for (let round = 0; round < 10; round++) {
        await update(give(userId, AccessRoleIds.AGENT_VIEWER));
        const changes = [
          () => update(give(userId, AccessRoleIds.AGENT_EDITOR)),
          () => update(remove),
        ];
        if (first === 'remove') changes.reverse();
        const results = await Promise.all(changes.map((change) => change()));

        const [raised, removed] = first === 'remove' ? results.reverse() : results;
        const before = {
          raise: raised.aclChanges[0].previous?.permBits,
          removal: removed.aclChanges[0].previous?.permBits,
        };
        /** The later change has read what the earlier one saved, and what it left is what stays. */
        expect([
          { before: { raise: RoleBits.VIEWER, removal: RoleBits.EDITOR }, left: [] },
          { before: { raise: undefined, removal: RoleBits.VIEWER }, left: [RoleBits.EDITOR] },
        ]).toContainEqual({ before, left: await bitsOf() });
      }
      expect(await locks()).toBe(0);
    });

    it('saves both people that are added', async () => {
      const other = new mongoose.Types.ObjectId();
      await Promise.all([
        update(give(userId, AccessRoleIds.AGENT_VIEWER)),
        update(give(other, AccessRoleIds.AGENT_EDITOR)),
      ]);
      expect([await bitsOf(), await bitsOf(other)]).toEqual([[RoleBits.VIEWER], [RoleBits.EDITOR]]);
    });

    it('saves one row when the same person is added twice', async () => {
      await Promise.all([
        update(give(userId, AccessRoleIds.AGENT_VIEWER)),
        update(give(userId, AccessRoleIds.AGENT_EDITOR)),
      ]);
      expect(await bitsOf()).toHaveLength(1);
    });

    it('refuses a change that outlived its lease and keeps the one made meanwhile', async () => {
      const other = new mongoose.Types.ObjectId();
      await expect(
        update({
          ...give(userId, AccessRoleIds.AGENT_EDITOR),
          beforeWrite: async () => {
            await expireLease();
            await update(give(other, AccessRoleIds.AGENT_VIEWER));
          },
        }),
      ).rejects.toMatchObject(busy);
      expect([await bitsOf(), await bitsOf(other)]).toEqual([[], [RoleBits.VIEWER]]);
    });

    it('releases the lease when the change fails', async () => {
      const failure = new Error('audit unavailable');
      await expect(
        update({
          ...give(userId, AccessRoleIds.AGENT_VIEWER),
          beforeWrite: () => Promise.reject(failure),
        }),
      ).rejects.toBe(failure);
      expect(await locks()).toBe(0);
    });

    it('answers busy while a server that stopped still holds the lease, then goes on', async () => {
      const lock = { key: `acl:${ResourceType.AGENT}:${resourceId}`, ownerId: 'stopped' };
      await createMethods(db).acquireResourceLock({ ...lock, ttlMs: 60_000 });
      const change = { ...give(userId, AccessRoleIds.AGENT_VIEWER), leaseWaitMs: 100 };
      await expect(update(change)).rejects.toMatchObject(busy);
      expect(await bitsOf()).toEqual([]);

      await expireLease();
      await update(change);
      expect(await bitsOf()).toEqual([RoleBits.VIEWER]);
    });

    if (backend === 'replica') {
      it('saves nothing when the lease runs out after the last write', async () => {
        const methods = service['_dbMethods'];
        const write = methods.bulkWriteAclEntries;
        const slow = jest
          .spyOn(methods, 'bulkWriteAclEntries')
          .mockImplementation(async (...args) => {
            const result = await write(...args);
            await expireLease();
            return result;
          });
        try {
          await expect(update(give(userId, AccessRoleIds.AGENT_EDITOR))).rejects.toMatchObject(
            busy,
          );
        } finally {
          slow.mockRestore();
        }
        expect(await bitsOf()).toEqual([]);
      });

      it('answers busy when a writer without the lease changed the same row', async () => {
        await update(give(userId, AccessRoleIds.AGENT_VIEWER));
        await expect(
          update({
            ...give(userId, AccessRoleIds.AGENT_EDITOR),
            beforeWrite: async () => {
              await db
                .model('AclEntry')
                .updateOne(
                  { resourceId, principalId: userId },
                  { $set: { grantedAt: new Date() } },
                );
            },
          }),
        ).rejects.toMatchObject(busy);
        expect(await bitsOf()).toEqual([RoleBits.VIEWER]);
      });
    }
  });

  if (backend === 'replica') {
    it('leaves a caller-owned transaction open for rollback', async () => {
      const session = await db.startSession();
      session.startTransaction({ readPreference: 'primary' });
      try {
        await service.bulkUpdateResourcePermissions({ ...request, session });
        expect(session.inTransaction()).toBe(true);
        expect(await db.model('ResourceLock').countDocuments({}).read('primary')).toBe(0);
        expect(await db.model('AclEntry').countDocuments({ resourceId }).read('primary')).toBe(0);
        await session.abortTransaction();
        expect(await db.model('AclEntry').countDocuments({ resourceId }).read('primary')).toBe(0);
      } finally {
        await session.endSession();
      }
    });
    it('resolves a tenant role override inside the caller-owned transaction', async () => {
      const tenantId = 'role-transaction';
      const session = await db.startSession();
      session.startTransaction({ readPreference: 'primary' });
      try {
        await tenantStorage.run({ tenantId }, async () => {
          await db.model('AccessRole').create(
            [
              {
                accessRoleId: AccessRoleIds.AGENT_VIEWER,
                name: 'Tenant viewer override',
                resourceType: ResourceType.AGENT,
                permBits: RoleBits.EDITOR,
                tenantId,
              },
            ],
            { session },
          );
          await service.bulkUpdateResourcePermissions({ ...request, session });
          const entry = await db
            .model('AclEntry')
            .findOne({ resourceId, principalId: userId })
            .session(session);
          expect(entry?.permBits).toBe(RoleBits.EDITOR);
          expect(session.inTransaction()).toBe(true);
        });
      } finally {
        await session.abortTransaction();
        await session.endSession();
      }
    });
  }
});
