import { PermissionBits, PrincipalType, ResourceType } from 'librechat-data-provider';
import type { NextFunction, Request, Response } from 'express';
import type { CanAccessResource } from './resources';
import { createPermissionUpdateHook, createResourcePermissionAccess } from './resources';

const response = () => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  return res as unknown as Response & typeof res;
};
const request = (resourceType: string) =>
  ({ params: { resourceType, resourceId: 'abc' } }) as unknown as Request;

describe('createResourcePermissionAccess', () => {
  const handler = jest.fn();
  const canAccessResource = jest.fn<ReturnType<CanAccessResource>, Parameters<CanAccessResource>>(
    () => handler,
  );
  const mcp = jest.fn();
  const skill = jest.fn();
  const check = createResourcePermissionAccess({
    canAccessResource,
    idResolvers: { [ResourceType.MCPSERVER]: mcp, [ResourceType.SKILL]: skill },
  })(PermissionBits.SHARE);

  beforeEach(() => jest.clearAllMocks());

  it.each([
    ResourceType.AGENT,
    ResourceType.REMOTE_AGENT,
    ResourceType.PROMPTGROUP,
    ResourceType.CODE_ENVIRONMENT,
    ResourceType.EVENT_CONNECTION,
    ResourceType.SHARED_LINK,
  ])('checks %s by the id the route names it by', (resourceType) => {
    const next: NextFunction = jest.fn();
    const req = request(resourceType);
    const res = response();
    check(req, res, next);
    expect(canAccessResource).toHaveBeenCalledWith({
      resourceType,
      requiredPermission: PermissionBits.SHARE,
      resourceIdParam: 'resourceId',
    });
    expect(handler).toHaveBeenCalledWith(req, res, next);
  });

  it.each([
    [ResourceType.MCPSERVER, mcp],
    [ResourceType.SKILL, skill],
  ])('resolves %s from its route id first', (resourceType, resolver) => {
    check(request(resourceType), response(), jest.fn());
    expect(canAccessResource).toHaveBeenCalledWith(
      expect.objectContaining({ resourceType, idResolver: resolver }),
    );
  });

  it('leaves a type with a guard of its own to that guard alone', () => {
    const guard = jest.fn();
    const guarded = createResourcePermissionAccess({
      canAccessResource,
      guards: { [ResourceType.PROJECT]: guard },
    })(PermissionBits.SHARE);
    const next: NextFunction = jest.fn();
    const req = request(ResourceType.PROJECT);
    const res = response();
    guarded(req, res, next);
    expect(guard).toHaveBeenCalledWith(req, res, next);
    expect(canAccessResource).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it.each([ResourceType.SLACK_BOT, ResourceType.PROJECT, 'unknown'])(
    'answers 400 for %s',
    (resourceType) => {
      const res = response();
      const next = jest.fn();
      check(request(resourceType), res, next);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        error: 'Bad Request',
        message: `Unsupported resource type: ${resourceType}`,
      });
      expect(canAccessResource).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    },
  );
});

describe('createPermissionUpdateHook', () => {
  it('recomputes listing visibility inside the write step, even when the audit step fails', async () => {
    const syncListingVisibility = jest.fn().mockResolvedValue('tenant');
    const step = createPermissionUpdateHook({
      syncListingVisibility,
      lowerListingVisibility: jest.fn(),
    })(ResourceType.LISTING, 'l-1');
    const audit = jest.fn().mockRejectedValue(new Error('audit down'));

    await expect(step.wrap(audit)?.()).rejects.toThrow('audit down');
    await step.settle();
    expect(syncListingVisibility).toHaveBeenCalledTimes(1);
  });

  it('retries a failed recompute after the write and fails the request when it fails again', async () => {
    const syncListingVisibility = jest.fn().mockRejectedValue(new Error('db down'));
    const step = createPermissionUpdateHook({
      syncListingVisibility,
      lowerListingVisibility: jest.fn(),
    })(ResourceType.LISTING, 'l-1');

    /** The update logs an afterWrite failure and carries on, as bulkUpdateResourcePermissions does. */
    await step
      .wrap()?.()
      .catch(() => undefined);
    await expect(step.settle()).rejects.toThrow('db down');
    expect(syncListingVisibility).toHaveBeenCalledTimes(2);
  });

  it('lowers tenant visibility before the write that revokes the PUBLIC grant', async () => {
    const order: string[] = [];
    const lowerListingVisibility = jest.fn(async () => {
      order.push('lower');
      return 'revocation';
    });
    const step = createPermissionUpdateHook({
      syncListingVisibility: jest.fn(),
      lowerListingVisibility,
    })(ResourceType.LISTING, 'l-1');
    const beforeWrite = jest.fn(async () => void order.push('write'));
    const change = (type: PrincipalType, action: 'assigned' | 'removed') =>
      ({ action, principal: { type }, previous: null, written: null }) as const;

    await step.before(beforeWrite)({
      aclChanges: [change(PrincipalType.GROUP, 'removed')],
      insightsChanges: [],
    });
    expect(lowerListingVisibility).not.toHaveBeenCalled();

    await step.before(beforeWrite)({
      aclChanges: [change(PrincipalType.PUBLIC, 'removed')],
      insightsChanges: [],
    });
    expect(order).toEqual(['write', 'write', 'lower']);
  });

  it('leaves visibility unlowered when the audit step throws', async () => {
    const lowerListingVisibility = jest.fn();
    const step = createPermissionUpdateHook({
      syncListingVisibility: jest.fn(),
      lowerListingVisibility,
    })(ResourceType.LISTING, 'l-1');
    const plan = {
      aclChanges: [
        {
          action: 'removed',
          principal: { type: PrincipalType.PUBLIC },
          previous: null,
          written: null,
        },
      ],
      insightsChanges: [],
    } as const;
    await expect(
      step.before(jest.fn().mockRejectedValue(new Error('audit down')))(plan as never),
    ).rejects.toThrow('audit down');
    expect(lowerListingVisibility).not.toHaveBeenCalled();
  });

  it('re-syncs visibility when the write fails after it was lowered', async () => {
    let visibility = 'tenant';
    const step = createPermissionUpdateHook({
      lowerListingVisibility: async () => {
        visibility = 'shared';
        return 'revocation';
      },
      syncListingVisibility: async (_id, _attempts, fence) => {
        if (fence === 'revocation') {
          visibility = 'tenant';
        }
      },
    })(ResourceType.LISTING, 'l-1');
    await expect(
      step.run(async () => {
        await step.before(async () => undefined)({
          aclChanges: [
            {
              action: 'removed',
              principal: { type: PrincipalType.PUBLIC },
              previous: null,
              written: null,
            },
          ],
          insightsChanges: [],
        });
        throw new Error('acl write failed');
      }),
    ).rejects.toThrow('acl write failed');
    expect(visibility).toBe('tenant');
  });

  it('leaves other resource types untouched', async () => {
    const audit = jest.fn();
    const step = createPermissionUpdateHook({
      syncListingVisibility: jest.fn(),
      lowerListingVisibility: jest.fn(),
    })(ResourceType.SKILL, 's-1');
    expect(step.wrap(audit)).toBe(audit);
  });
});
