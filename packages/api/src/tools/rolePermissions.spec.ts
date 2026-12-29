import { logger } from '@librechat/data-schemas';
import { Tools, Permissions, EToolResources, PermissionTypes } from 'librechat-data-provider';
import type { Request as ServerRequest } from 'express';
import type { IRole } from '@librechat/data-schemas';
import {
  toolRolePermissions,
  checkToolRolePermission,
  resolveToolRolePermissions,
  resolveToolRoleGrants,
  checkToolResourceUploadPermission,
} from './rolePermissions';

const buildRole = (overrides: Record<string, unknown> = {}) =>
  ({
    name: 'USER',
    permissions: {
      [PermissionTypes.FILE_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.RUN_CODE]: { [Permissions.USE]: true },
      [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: true },
      [PermissionTypes.SKILLS]: { [Permissions.USE]: true },
      ...overrides,
    },
  }) as unknown as IRole;

const buildReq = () => ({ user: { id: 'user_1', role: 'USER' } }) as unknown as ServerRequest;

describe('tool role permission maps', () => {
  it('covers every role-gated agent tool', () => {
    expect(toolRolePermissions[Tools.file_search]).toBe(PermissionTypes.FILE_SEARCH);
    expect(toolRolePermissions[Tools.execute_code]).toBe(PermissionTypes.RUN_CODE);
    expect(toolRolePermissions[Tools.web_search]).toBe(PermissionTypes.WEB_SEARCH);
  });
});

describe('checkToolRolePermission', () => {
  it('grants when the role carries the permission', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());

    await expect(
      checkToolRolePermission({
        req: buildReq(),
        user: buildReq().user as never,
        permissionType: PermissionTypes.RUN_CODE,
        getRoleByName,
      }),
    ).resolves.toBe(true);
  });

  it('denies when the role withholds it', async () => {
    const getRoleByName = jest
      .fn()
      .mockResolvedValue(buildRole({ [PermissionTypes.RUN_CODE]: { [Permissions.USE]: false } }));

    await expect(
      checkToolRolePermission({
        req: buildReq(),
        user: buildReq().user as never,
        permissionType: PermissionTypes.RUN_CODE,
        getRoleByName,
      }),
    ).resolves.toBe(false);
  });

  /** Default: a denial blocks the operation, so an unreachable role store must
   *  deny rather than let the request through. */
  it('fails closed when the role lookup throws', async () => {
    const getRoleByName = jest.fn().mockRejectedValue(new Error('unreachable'));

    await expect(
      checkToolRolePermission({
        req: buildReq(),
        user: buildReq().user as never,
        permissionType: PermissionTypes.FILE_SEARCH,
        getRoleByName,
      }),
    ).resolves.toBe(false);
  });

  it('rethrows for callers that mutate rather than block', async () => {
    const getRoleByName = jest.fn().mockRejectedValue(new Error('unreachable'));

    await expect(
      checkToolRolePermission({
        req: buildReq(),
        user: buildReq().user as never,
        permissionType: PermissionTypes.FILE_SEARCH,
        getRoleByName,
        throwOnError: true,
      }),
    ).rejects.toThrow('unreachable');
  });

  it('fails closed without a user', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());

    await expect(
      checkToolRolePermission({
        permissionType: PermissionTypes.FILE_SEARCH,
        getRoleByName,
      }),
    ).resolves.toBe(false);
    expect(getRoleByName).not.toHaveBeenCalled();
  });
});

describe('resolveToolRolePermissions', () => {
  it('passes tools that carry no role permission', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());
    const canUse = await resolveToolRolePermissions({
      req: buildReq(),
      tools: ['calculator'],
      getRoleByName,
    });

    expect(canUse('calculator')).toBe(true);
    expect(getRoleByName).not.toHaveBeenCalled();
  });

  it('denies only the tool whose grant is missing', async () => {
    const getRoleByName = jest
      .fn()
      .mockResolvedValue(buildRole({ [PermissionTypes.RUN_CODE]: { [Permissions.USE]: false } }));
    const canUse = await resolveToolRolePermissions({
      req: buildReq(),
      tools: [Tools.file_search, Tools.execute_code],
      getRoleByName,
    });

    expect(canUse(Tools.file_search)).toBe(true);
    expect(canUse(Tools.execute_code)).toBe(false);
  });

  /** Two gated tools on one request must not cost two role reads. */
  it('reads the role once per request', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());
    await resolveToolRolePermissions({
      req: buildReq(),
      tools: [Tools.file_search, Tools.execute_code],
      getRoleByName,
    });

    expect(getRoleByName).toHaveBeenCalledTimes(1);
  });

  it('skips tools the caller marks ineligible', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());
    const canUse = await resolveToolRolePermissions({
      req: buildReq(),
      tools: [Tools.file_search],
      getRoleByName,
      isEligible: () => false,
    });

    expect(getRoleByName).not.toHaveBeenCalled();
    expect(canUse(Tools.file_search)).toBe(true);
  });

  it('logs the denial of a tool the agent requests', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const getRoleByName = jest
      .fn()
      .mockResolvedValue(buildRole({ [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: false } }));
    const canUse = await resolveToolRolePermissions({
      req: buildReq(),
      tools: [Tools.web_search],
      getRoleByName,
    });

    expect(canUse(Tools.web_search)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`[${PermissionTypes.WEB_SEARCH}] Forbidden`),
    );
    warn.mockRestore();
  });
});

describe('checkToolResourceUploadPermission', () => {
  it('allows a resource that carries no role permission', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());

    await expect(
      checkToolResourceUploadPermission({
        req: buildReq(),
        toolResource: EToolResources.context,
        getRoleByName,
      }),
    ).resolves.toBe(true);
    expect(getRoleByName).not.toHaveBeenCalled();
  });

  it('allows an upload with no tool resource at all', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());

    await expect(
      checkToolResourceUploadPermission({ req: buildReq(), getRoleByName }),
    ).resolves.toBe(true);
  });
});

describe('resolveToolRoleGrants', () => {
  it('reports every grant from one role read', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());

    await expect(resolveToolRoleGrants({ req: buildReq(), getRoleByName })).resolves.toEqual({
      runCode: true,
      fileSearch: true,
      webSearch: true,
      skills: true,
    });
    expect(getRoleByName).toHaveBeenCalledTimes(1);
  });

  it('reports each grant independently', async () => {
    const getRoleByName = jest
      .fn()
      .mockResolvedValue(buildRole({ [PermissionTypes.RUN_CODE]: { [Permissions.USE]: false } }));

    await expect(resolveToolRoleGrants({ req: buildReq(), getRoleByName })).resolves.toEqual({
      runCode: false,
      fileSearch: true,
      webSearch: true,
      skills: true,
    });
  });

  it('denies web search independently of the other grants', async () => {
    const getRoleByName = jest
      .fn()
      .mockResolvedValue(buildRole({ [PermissionTypes.WEB_SEARCH]: { [Permissions.USE]: false } }));

    await expect(resolveToolRoleGrants({ req: buildReq(), getRoleByName })).resolves.toEqual({
      runCode: true,
      fileSearch: true,
      webSearch: false,
      skills: true,
    });
  });

  /** The grants are read on every agent request, whether or not the agent uses
   *  the tool, so a role without web search would log a denial per message. */
  it('resolves withheld grants without logging a denial', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const withheld = { [Permissions.USE]: false };
    const getRoleByName = jest.fn().mockResolvedValue(
      buildRole({
        [PermissionTypes.RUN_CODE]: withheld,
        [PermissionTypes.FILE_SEARCH]: withheld,
        [PermissionTypes.WEB_SEARCH]: withheld,
        [PermissionTypes.SKILLS]: withheld,
      }),
    );

    await expect(resolveToolRoleGrants({ req: buildReq(), getRoleByName })).resolves.toEqual({
      runCode: false,
      fileSearch: false,
      webSearch: false,
      skills: false,
    });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  /** The whole point of centralizing: several gates on one request must not
   *  each pay their own role lookup. */
  it('memoizes on the request across repeat callers', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(buildRole());
    const req = buildReq();

    const [first, second] = await Promise.all([
      resolveToolRoleGrants({ req, getRoleByName }),
      resolveToolRoleGrants({ req, getRoleByName }),
    ]);
    await resolveToolRoleGrants({ req, getRoleByName });

    expect(first).toBe(second);
    expect(getRoleByName).toHaveBeenCalledTimes(1);
  });

  it('fails every grant closed when the role lookup throws', async () => {
    const getRoleByName = jest.fn().mockRejectedValue(new Error('unreachable'));

    await expect(resolveToolRoleGrants({ req: buildReq(), getRoleByName })).resolves.toEqual({
      runCode: false,
      fileSearch: false,
      webSearch: false,
      skills: false,
    });
  });
});
