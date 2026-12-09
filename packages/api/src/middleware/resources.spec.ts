import { PermissionBits, ResourceType } from 'librechat-data-provider';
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

  it.each([ResourceType.SLACK_BOT, 'unknown'])('answers 400 for %s', (resourceType) => {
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
  });
});

describe('createPermissionUpdateHook', () => {
  it('recomputes listing visibility inside the write step, even when the audit step fails', async () => {
    const syncListingVisibility = jest.fn().mockResolvedValue('tenant');
    const hook = createPermissionUpdateHook({ syncListingVisibility });
    const audit = jest.fn().mockRejectedValue(new Error('audit down'));

    const afterWrite = hook(ResourceType.LISTING, 'listing-1', audit);
    await expect(afterWrite?.()).rejects.toThrow('audit down');
    expect(syncListingVisibility).toHaveBeenCalledWith('listing-1');

    expect(hook(ResourceType.SKILL, 'skill-1', audit)).toBe(audit);
  });
});
