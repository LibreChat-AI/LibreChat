import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, runAsSystem } from '@librechat/data-schemas';
import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import { AccessControlService } from '~/acl/accessControlService';
import { createSharedLinkAccessMiddleware } from './access';

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn() },
}));

const author = new Types.ObjectId().toString();
const stranger = new Types.ObjectId().toString();
const shareId = 'never-sent-to-anyone';
const allowPublic = process.env.ALLOW_SHARED_LINKS_PUBLIC;
let server: MongoMemoryServer;

const links = () => mongoose.connection.db!.collection('sharedlinks');
const grants = () => mongoose.connection.db!.collection('aclentries');

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
});
afterAll(async () => {
  if (allowPublic === undefined) delete process.env.ALLOW_SHARED_LINKS_PUBLIC;
  else process.env.ALLOW_SHARED_LINKS_PUBLIC = allowPublic;
  await mongoose.disconnect();
  await server.stop();
});
beforeEach(() => Promise.all([links().deleteMany({}), grants().deleteMany({})]));

async function open(id: string, user?: { id: string; role: string; tenantId?: string }) {
  let outcome: number | 'opened' | undefined;
  const res = {
    status(code: number) {
      outcome = code;
      return res;
    },
    json: () => res,
    end: () => res,
  } as unknown as Response;
  const req = { params: { shareId: id }, user } as unknown as Request;
  await createSharedLinkAccessMiddleware({ mongoose })(req, res, () => {
    outcome = 'opened';
  });
  return outcome;
}

describe.each([undefined, 'tenant-a'])('a chat shared with a project, tenant %s', (tenantId) => {
  const tenant = tenantId ? { tenantId } : {};
  const insert = async (row: object) =>
    (await links().insertOne({ conversationId: 'c-1', messages: [], ...tenant, ...row }))
      .insertedId;

  it.each(['true', 'false'])('opens for nobody by address, anonymous links %s', async (allowed) => {
    process.env.ALLOW_SHARED_LINKS_PUBLIC = allowed;
    await insert({ projectId: 'p-1', author, shareId });
    expect(await open(shareId)).toBe(404);
    for (const [id, role] of [
      [stranger, 'USER'],
      [author, 'USER'],
      [stranger, 'ADMIN'],
    ]) {
      expect(await open(shareId, { id, role, ...tenant })).toBe(404);
    }
    expect(await grants().countDocuments()).toBe(0);

    const link = await insert({ user: author, shareId: 'a-real-link' });
    await grants().insertOne({
      principalType: PrincipalType.PUBLIC,
      resourceType: ResourceType.SHARED_LINK,
      resourceId: link,
      permBits: PermissionBits.VIEW,
      ...tenant,
    });
    expect(await open('a-real-link', { id: stranger, role: 'USER', ...tenant })).toBe('opened');
  });

  it('gives nobody the right to change its permissions', async () => {
    const id = await insert({ projectId: 'p-1', author, shareId });
    const acl = new AccessControlService(mongoose);
    for (const userId of [author, stranger]) {
      const granted = await runAsSystem(() =>
        acl.checkPermission({
          userId,
          role: 'USER',
          resourceType: ResourceType.SHARED_LINK,
          resourceId: id.toString(),
          requiredPermission: PermissionBits.SHARE,
        }),
      );
      expect(granted).toBe(false);
    }
  });
});
