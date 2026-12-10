import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PrincipalType, SystemRoles } from 'librechat-data-provider';
import { SystemCapabilities, createMethods, createModels } from '@librechat/data-schemas';
import type { NextFunction, Response } from 'express';
import { generateCapabilityCheck } from '~/middleware/capabilities';
import { createAdminSkillsSyncAccess } from './skills';

interface MockResponse {
  status: jest.Mock;
  json: jest.Mock;
}

function mockResponse(): Response & MockResponse {
  const res: MockResponse = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return res as Partial<Response> as Response & MockResponse;
}

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
});

afterAll(async () => {
  await mongoose.disconnect();
  await server?.stop();
});

beforeEach(async () => {
  await mongoose.models.SystemGrant.deleteMany({});
});

it('restricts platform credential read, sync run, and credential management to platform admins', async () => {
  await methods.grantCapability({
    principalType: PrincipalType.ROLE,
    principalId: SystemRoles.ADMIN,
    capability: SystemCapabilities.MANAGE_SKILLS,
  });
  await methods.grantCapability({
    principalType: PrincipalType.ROLE,
    principalId: SystemRoles.ADMIN,
    capability: SystemCapabilities.READ_SKILLS,
  });
  const { hasCapability } = generateCapabilityCheck({
    getUserPrincipals: methods.getUserPrincipals,
    hasCapabilityForPrincipals: methods.hasCapabilityForPrincipals,
  });
  const access = createAdminSkillsSyncAccess({
    getAppConfig: async () => undefined,
    hasCapability,
  });
  const gates = [
    access.attachCredentialReadAccess,
    access.requireSyncRunCapability,
    access.requirePlatformManageSkills,
  ];
  for (const tenantId of ['tenant-a', undefined]) {
    for (const [index, gate] of gates.entries()) {
      const req = {
        user: { id: new Types.ObjectId().toString(), role: SystemRoles.ADMIN, tenantId },
      };
      const res = mockResponse();
      const next: NextFunction = jest.fn();
      await gate(req as never, res, next);
      if (tenantId) {
        expect(next).toHaveBeenCalledTimes(index === 0 ? 1 : 0);
        if (index === 0) {
          expect(req).toMatchObject({
            skillSyncCanReadCredentials: false,
            skillSyncAllowServerCredentials: false,
          });
        } else {
          expect(res.status).toHaveBeenCalledWith(403);
        }
      } else {
        expect(next).toHaveBeenCalledTimes(1);
        if (index === 0) {
          expect(req).toMatchObject({ skillSyncCanReadCredentials: true });
        }
      }
    }
  }
});
