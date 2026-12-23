jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

import {
  Permissions,
  AccessRoleIds,
  PermissionTypes,
  PrincipalType,
  ResourceType,
} from 'librechat-data-provider';
import type { NextFunction, Response } from 'express';
import type { IRole } from '@librechat/data-schemas';
import type { ServerRequest } from '~/types/http';
import type { SharePolicyDeps } from './share';
import type { FixedOwner } from '~/acl/owner';
import { createSharePolicyMiddleware } from './share';
import { refuseOwnerChange } from '~/acl/owner';

type ShareTestRequest = ServerRequest & {
  params: {
    resourceType?: string;
    resourceId?: string;
  };
  body: ServerRequest['body'] & {
    public?: boolean;
    publicAccessRoleId?: string;
    updated?: Array<{
      type?: string;
      id?: string;
      accessRoleId?: string;
    }>;
    removed?: Array<{
      type?: string;
      id?: string;
    }>;
  };
};

const createResponse = (): Response => {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn(),
  } as Partial<Response>;

  return res as Response;
};

const createRequest = (overrides: Partial<ShareTestRequest> = {}): ShareTestRequest =>
  ({
    user: { id: 'user123', role: 'USER' },
    params: { resourceType: ResourceType.SKILL },
    body: {},
    ...overrides,
  }) as ShareTestRequest;

const createRole = (permissions: IRole['permissions']): IRole =>
  ({
    permissions,
  }) as IRole;

describe('createSharePolicyMiddleware', () => {
  let getRoleByName: jest.MockedFunction<SharePolicyDeps['getRoleByName']>;
  let hasCapability: jest.MockedFunction<SharePolicyDeps['hasCapability']>;
  let next: jest.MockedFunction<NextFunction>;

  beforeEach(() => {
    getRoleByName = jest.fn();
    hasCapability = jest.fn().mockResolvedValue(false);
    next = jest.fn();
  });

  it('skips public sharing checks when public is not true', async () => {
    const { checkSharePublicAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    const req = createRequest({ body: { public: false } });
    const res = createResponse();

    await checkSharePublicAccess(req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
    expect(getRoleByName).not.toHaveBeenCalled();
  });

  it('blocks non-public skill sharing when role SKILLS.SHARE is disabled', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockResolvedValue(
      createRole({
        [PermissionTypes.SKILLS]: {
          [Permissions.SHARE]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      }),
    );
    const req = createRequest();
    const res = createResponse();

    await checkShareAccess(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Forbidden',
      message: `You do not have permission to share ${ResourceType.SKILL} resources`,
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('allows non-public skill sharing when role SKILLS.SHARE is enabled', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockResolvedValue(
      createRole({
        [PermissionTypes.SKILLS]: {
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: false,
        },
      }),
    );
    const req = createRequest();
    const res = createResponse();

    await checkShareAccess(req, res, next);

    expect(hasCapability).toHaveBeenCalledWith(
      { id: 'user123', role: 'USER', tenantId: undefined },
      'manage:skills',
    );
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('checks each granted principal against its own sharing scope', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({ getRoleByName, hasCapability });
    getRoleByName.mockResolvedValue(
      createRole({
        [PermissionTypes.AGENTS]: {
          [Permissions.SHARE]: true,
          [Permissions.SHARE_GROUPS]: false,
          [Permissions.SHARE_PUBLIC]: false,
        },
      }),
    );
    const params = { resourceType: ResourceType.AGENT };
    const toUser = createResponse();
    const toGroup = createResponse();

    await checkShareAccess(
      createRequest({ params, body: { updated: [{ type: PrincipalType.USER }] } }),
      toUser,
      next,
    );
    await checkShareAccess(
      createRequest({ params, body: { updated: [{ type: PrincipalType.GROUP }] } }),
      toGroup,
      next,
    );

    expect(toUser.status).not.toHaveBeenCalled();
    expect(toGroup.status).toHaveBeenCalledWith(403);
  });

  it('lets a role that only shares with everyone make a public grant', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({ getRoleByName, hasCapability });
    getRoleByName.mockResolvedValue(
      createRole({
        [PermissionTypes.AGENTS]: {
          [Permissions.SHARE]: false,
          [Permissions.SHARE_GROUPS]: false,
          [Permissions.SHARE_PUBLIC]: true,
        },
      }),
    );
    const res = createResponse();

    await checkShareAccess(
      createRequest({ params: { resourceType: ResourceType.AGENT }, body: { public: true } }),
      res,
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('preserves resource management capability bypass for skills', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    hasCapability.mockResolvedValue(true);
    const req = createRequest();
    const res = createResponse();

    await checkShareAccess(req, res, next);

    expect(hasCapability).toHaveBeenCalledWith(
      { id: 'user123', role: 'USER', tenantId: undefined },
      'manage:skills',
    );
    expect(getRoleByName).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('lets whoever manages events share a connection with everyone, and nobody else', async () => {
    const { checkSharePublicAccess, checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockResolvedValue(createRole({}));
    const request = () =>
      createRequest({
        params: { resourceType: ResourceType.EVENT_CONNECTION },
        body: { public: true },
      });

    const denied = createResponse();
    await checkSharePublicAccess(request(), denied, next);
    expect(denied.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();

    hasCapability.mockResolvedValue(true);
    const allowed = createResponse();
    await checkSharePublicAccess(request(), allowed, next);
    await checkShareAccess(request(), allowed, next);
    expect(allowed.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(2);
  });

  it("lets a connection's owner share it with people, the ACL having checked them", async () => {
    const { checkShareAccess, checkSharePublicAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockResolvedValue(createRole({}));
    const people = createRequest({
      params: { resourceType: ResourceType.EVENT_CONNECTION },
      body: { updated: [{ type: PrincipalType.USER }] },
    });
    const res = createResponse();
    await checkShareAccess(people, res, next);
    await checkSharePublicAccess(people, res, next);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(2);

    // Sharing it with everyone still takes the management capability.
    const everyone = createResponse();
    await checkSharePublicAccess(
      createRequest({
        params: { resourceType: ResourceType.EVENT_CONNECTION },
        body: { public: true },
      }),
      everyone,
      next,
    );
    expect(everyone.status).toHaveBeenCalledWith(403);
  });

  it('keeps public sharing of other types to the role, whatever capability the user holds', async () => {
    const { checkSharePublicAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    hasCapability.mockResolvedValue(true);
    getRoleByName.mockResolvedValue(
      createRole({ [PermissionTypes.SKILLS]: { [Permissions.SHARE_PUBLIC]: false } }),
    );
    const res = createResponse();
    await checkSharePublicAccess(createRequest({ body: { public: true } }), res, next);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('still requires SHARE_PUBLIC when public sharing is enabled', async () => {
    const { checkSharePublicAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockResolvedValue(
      createRole({
        [PermissionTypes.SKILLS]: {
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: false,
        },
      }),
    );
    const req = createRequest({ body: { public: true } });
    const res = createResponse();

    await checkSharePublicAccess(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Forbidden',
      message: `You do not have permission to share ${ResourceType.SKILL} resources publicly`,
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('requires SHARE_PUBLIC when PUBLIC is granted through updated principals', async () => {
    const { checkSharePublicAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockResolvedValue(
      createRole({
        [PermissionTypes.SHARED_LINKS]: {
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: false,
        },
      }),
    );
    const req = createRequest({
      params: { resourceType: ResourceType.SHARED_LINK },
      body: {
        updated: [
          {
            type: PrincipalType.PUBLIC,
          },
        ],
      },
    });
    const res = createResponse();

    await checkSharePublicAccess(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Forbidden',
      message: `You do not have permission to share ${ResourceType.SHARED_LINK} resources publicly`,
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('reuses the role permission lookup for public sharing checks', async () => {
    const { checkShareAccess, checkSharePublicAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockResolvedValue(
      createRole({
        [PermissionTypes.SKILLS]: {
          [Permissions.SHARE]: true,
          [Permissions.SHARE_PUBLIC]: true,
        },
      }),
    );
    const req = createRequest({ body: { public: true } });
    const res = createResponse();

    await checkShareAccess(req, res, next);
    await checkSharePublicAccess(req, res, next);

    expect(getRoleByName).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('returns 401 when user is not authenticated', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    const req = createRequest({ user: undefined });
    const res = createResponse();

    await checkShareAccess(req, res, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Unauthorized',
      message: 'Authentication required',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it.each(['unsupported', ResourceType.SLACK_BOT])(
    'rejects generic sharing for %s',
    async (resourceType) => {
      const { checkShareAccess } = createSharePolicyMiddleware({
        getRoleByName,
        hasCapability,
      });
      const req = createRequest({ params: { resourceType } });
      const res = createResponse();

      await checkShareAccess(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Bad Request',
        message: `Unsupported resource type for sharing: ${resourceType}`,
      });
    },
  );

  it('returns 403 when role has no permissions object', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    const role = createRole({});
    Object.defineProperty(role, 'permissions', { value: null });
    getRoleByName.mockResolvedValue(role);
    const req = createRequest();
    const res = createResponse();

    await checkShareAccess(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('returns 500 when role lookup fails', async () => {
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
    });
    getRoleByName.mockRejectedValue(new Error('Database error'));
    const req = createRequest();
    const res = createResponse();

    await checkShareAccess(req, res, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Internal Server Error',
      message: 'Failed to check sharing permissions',
    });
  });
});

describe('listing share policy', () => {
  const listingId = '64b7f0c2a1b2c3d4e5f60718';
  let getRoleByName: jest.MockedFunction<SharePolicyDeps['getRoleByName']>;
  let hasCapability: jest.MockedFunction<SharePolicyDeps['hasCapability']>;
  let getListing: jest.MockedFunction<NonNullable<SharePolicyDeps['getListing']>>;
  let next: jest.MockedFunction<NextFunction>;

  const listingRequest = (body: ShareTestRequest['body']): ShareTestRequest =>
    createRequest({
      params: { resourceType: ResourceType.LISTING, resourceId: listingId },
      body,
    } as Partial<ShareTestRequest>);

  beforeEach(() => {
    getRoleByName = jest.fn().mockResolvedValue(
      createRole({
        [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true, [Permissions.PUBLISH]: true },
        [PermissionTypes.PROMPTS]: { [Permissions.SHARE]: true, [Permissions.SHARE_PUBLIC]: false },
        [PermissionTypes.SKILLS]: {
          [Permissions.SHARE]: true,
          [Permissions.SHARE_GROUPS]: false,
          [Permissions.SHARE_PUBLIC]: true,
        },
      }),
    );
    hasCapability = jest.fn().mockResolvedValue(false);
    getListing = jest.fn().mockResolvedValue({ kind: 'prompt', state: 'published' });
    next = jest.fn();
  });

  it('refuses a grant on a listing that is not published, but lets grants be revoked', async () => {
    getListing.mockResolvedValue({ kind: 'prompt', state: 'unlisted' });
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
    });
    const res = createResponse();
    await checkShareAccess(
      listingRequest({ updated: [{ type: PrincipalType.GROUP }], removed: [] }),
      res,
      next,
    );
    expect(res.status).toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();

    const stringPublic = createResponse();
    await checkShareAccess(
      listingRequest({ public: 'true' as unknown as boolean, updated: [] }),
      stringPublic,
      next,
    );
    expect(stringPublic.status).toHaveBeenCalledWith(409);

    await checkShareAccess(
      listingRequest({ updated: [], removed: [{ type: PrincipalType.GROUP }] }),
      createResponse(),
      next,
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('shares with people on the marketplace PUBLISH permission, and the kind scopes', async () => {
    getListing.mockResolvedValue({ kind: 'skill', state: 'published' });
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
    });
    await checkShareAccess(
      listingRequest({ updated: [{ type: PrincipalType.USER }] }),
      createResponse(),
      next,
    );
    expect(next).toHaveBeenCalled();
  });

  it('lets an owner whose role lost PUBLISH revoke grants but not add them', async () => {
    getRoleByName.mockResolvedValue(
      createRole({ [PermissionTypes.MARKETPLACE]: { [Permissions.USE]: true } }),
    );
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
    });
    await checkShareAccess(
      listingRequest({ updated: [], removed: [{ type: PrincipalType.USER }], public: false }),
      createResponse(),
      next,
    );
    expect(next).toHaveBeenCalledTimes(1);

    const denied = createResponse();
    await checkShareAccess(
      listingRequest({ updated: [{ type: PrincipalType.USER }] }),
      denied,
      next,
    );
    expect(denied.status).toHaveBeenCalledWith(403);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("holds grants to the sharing scopes of the listing's kind", async () => {
    getListing.mockResolvedValue({ kind: 'skill', state: 'published' });
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
    });
    const denied = createResponse();
    await checkShareAccess(
      listingRequest({ updated: [{ type: PrincipalType.GROUP }] }),
      denied,
      next,
    );
    expect(denied.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();

    await checkShareAccess(
      listingRequest({ updated: [], removed: [{ type: PrincipalType.GROUP }] }),
      createResponse(),
      next,
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("sharing with everyone in the tenant needs the listing kind's SHARE_PUBLIC", async () => {
    const { checkSharePublicAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
    });
    const denied = createResponse();
    await checkSharePublicAccess(listingRequest({ public: true }), denied, next);
    expect(denied.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();

    getListing.mockResolvedValue({ kind: 'skill', state: 'published' });
    await checkSharePublicAccess(listingRequest({ public: true }), createResponse(), next);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('keeps the owner row, limits everyone to viewing, and holds grants to the marketplace switch', async () => {
    const ownerId = '64b7f0c2a1b2c3d4e5f60999';
    getListing.mockResolvedValue({ kind: 'skill', state: 'published', ownerId });
    const loadConfig = jest.fn().mockResolvedValue({ config: { marketplace: { enabled: true } } });
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
      loadConfig,
    });
    const status = async (body: ShareTestRequest['body']) => {
      const res = createResponse();
      next.mockClear();
      await checkShareAccess(listingRequest(body), res, next);
      return next.mock.calls.length > 0 ? 200 : (res.status as jest.Mock).mock.calls[0]?.[0];
    };
    const owner = { type: PrincipalType.USER, id: ownerId };

    expect(await status({ removed: [owner] })).toBe(400);
    expect(await status({ removed: [{ ...owner, id: ownerId.toUpperCase() }] })).toBe(400);
    expect(
      await status({ updated: [{ ...owner, accessRoleId: AccessRoleIds.LISTING_VIEWER }] }),
    ).toBe(400);
    expect(
      await status({ updated: [{ ...owner, accessRoleId: AccessRoleIds.LISTING_OWNER }] }),
    ).toBe(200);
    expect(await status({ public: true, publicAccessRoleId: AccessRoleIds.LISTING_EDITOR })).toBe(
      400,
    );
    expect(await status({ public: true, publicAccessRoleId: AccessRoleIds.LISTING_VIEWER })).toBe(
      200,
    );

    loadConfig.mockResolvedValue({ config: { marketplace: { enabled: false } } });
    expect(await status({ updated: [{ type: PrincipalType.USER, id: 'someone' }] })).toBe(404);
    expect(await status({ removed: [{ type: PrincipalType.USER, id: 'someone' }] })).toBe(200);
  });

  it('passes the listing owner on for the check on resolved principals', async () => {
    const ownerId = '64b7f0c2a1b2c3d4e5f60999';
    getListing.mockResolvedValue({ kind: 'skill', state: 'published', ownerId });
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
    });
    const req = listingRequest({ updated: [{ type: PrincipalType.USER }] });
    await checkShareAccess(req, createResponse(), next);

    const resolved = (accessRoleId: AccessRoleIds) => {
      const res = createResponse();
      refuseOwnerChange(res, (req as { fixedOwner?: FixedOwner }).fixedOwner, [
        { type: PrincipalType.USER, id: ownerId, accessRoleId },
      ]);
      return res.status as jest.Mock;
    };
    expect(resolved(AccessRoleIds.LISTING_VIEWER)).toHaveBeenCalledWith(400);
    expect(resolved(AccessRoleIds.LISTING_OWNER)).not.toHaveBeenCalled();
  });

  it('answers 404 for a listing that does not exist', async () => {
    getListing.mockResolvedValue(null);
    const { checkShareAccess } = createSharePolicyMiddleware({
      getRoleByName,
      hasCapability,
      getListing,
    });
    const res = createResponse();
    await checkShareAccess(listingRequest({ updated: [] }), res, next);
    expect(res.status).toHaveBeenCalledWith(404);
  });
});
