import { SystemCapabilities } from '@librechat/data-schemas';
import { Permissions, PermissionBits } from 'librechat-data-provider';
import type { ChatProjectGrant, IChatProject } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { ProjectOperation, ProjectsRole } from './access';
import {
  canOpenProject,
  canUseProjects,
  projectReaderFor,
  projectsAccessFor,
  checkProjectAccess,
  requestProjectReader,
  requireProjectsPermission,
} from './access';
import { asTurn } from '~/agents/chat/turn.helper';

const role = (permissions: Record<string, Record<string, boolean>>): ProjectsRole => ({
  permissions,
});

describe('canUseProjects', () => {
  it('reads the role and honors a stored refusal', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(role({ PROJECTS: { USE: false } }));

    await expect(
      canUseProjects({ id: 'u', role: 'USER' }, Permissions.USE, { getRoleByName }),
    ).resolves.toBe(false);
    expect(getRoleByName).toHaveBeenCalledWith('USER');
  });

  it('requires USE for CREATE', async () => {
    const getRoleByName = jest
      .fn()
      .mockResolvedValue(role({ PROJECTS: { USE: false, CREATE: true } }));

    await expect(
      canUseProjects({ role: 'USER' }, Permissions.CREATE, { getRoleByName }),
    ).resolves.toBe(false);
  });

  it('allows a role stored before the permission type existed', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(role({ BOOKMARKS: { USE: true } }));

    await expect(
      canUseProjects({ role: 'custom' }, Permissions.CREATE, { getRoleByName }),
    ).resolves.toBe(true);
  });

  it('refuses a user whose role no longer exists', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(null);

    await expect(
      canUseProjects({ role: 'deleted' }, Permissions.USE, { getRoleByName }),
    ).resolves.toBe(false);
  });

  it('refuses a user without a role', async () => {
    const getRoleByName = jest.fn();

    await expect(canUseProjects({ id: 'u' }, Permissions.USE, { getRoleByName })).resolves.toBe(
      false,
    );
    expect(getRoleByName).not.toHaveBeenCalled();
  });
});

describe('projectsAccessFor', () => {
  it('reads the role once per turn', async () => {
    const getRoleByName = jest.fn().mockResolvedValue(role({ PROJECTS: { USE: true } }));
    const check = projectsAccessFor({ role: 'USER' }, { getRoleByName });

    await expect(Promise.all([check(), check()])).resolves.toEqual([true, true]);
    expect(getRoleByName).toHaveBeenCalledTimes(1);
  });

  it('retries after a failed role read instead of caching the failure', async () => {
    const getRoleByName = jest
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(role({ PROJECTS: { USE: true } }));
    const check = projectsAccessFor({ role: 'USER' }, { getRoleByName });

    await expect(check()).rejects.toThrow('unavailable');
    await expect(check()).resolves.toBe(true);
  });
});

describe('requireProjectsPermission', () => {
  const run = async (stored: ProjectsRole | Error) => {
    const getRoleByName = jest.fn();
    if (stored instanceof Error) {
      getRoleByName.mockRejectedValue(stored);
    } else {
      getRoleByName.mockResolvedValue(stored);
    }
    const json = jest.fn();
    const res = { status: jest.fn(() => ({ json })) } as unknown as Response;
    const next = jest.fn();
    const req = { user: { id: 'u', role: 'USER' }, method: 'POST', baseUrl: '/api/projects' };
    await requireProjectsPermission(Permissions.CREATE, { getRoleByName })(
      req as unknown as Request,
      res,
      next,
    );
    return { res, json, next };
  };

  it('passes an allowed request through', async () => {
    const { next, res } = await run(role({ PROJECTS: { USE: true, CREATE: true } }));
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it('answers 403 for a refused permission', async () => {
    const { next, res } = await run(role({ PROJECTS: { USE: true, CREATE: false } }));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('answers 500 without the error text when the role read fails', async () => {
    const { next, res, json } = await run(new Error('connection string mongodb://secret'));
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(500);
    expect(JSON.stringify(json.mock.calls)).not.toContain('secret');
  });
});

describe('checkProjectAccess', () => {
  const VIEWER = PermissionBits.VIEW;
  const EDITOR = PermissionBits.VIEW | PermissionBits.EDIT;
  const OWNER = EDITOR | PermissionBits.DELETE | PermissionBits.SHARE;
  const operations: ProjectOperation[] = ['metadata', 'content', 'edit', 'share', 'delete'];
  const user = { id: 'member', role: 'USER', tenantId: 'tenant-a', idOnTheSource: null };
  const project: IChatProject = {
    name: 'Shared',
    user: 'owner',
    tenantId: 'tenant-a',
    description: 'private',
    instructions: 'secret',
    file_ids: ['file-1'],
    conversationCount: 7,
    lastConversationAt: new Date(0),
    lastConversationId: 'owners-chat',
    slot: 2,
  };
  const granting = (permissions: number, owner = false) => ({
    getChatProjectGrant: jest.fn(
      async (): Promise<ChatProjectGrant | null> => ({ project, owner, permissions }),
    ),
  });
  const outcomes = async (
    deps: ReturnType<typeof granting>,
    hasCapability?: () => Promise<boolean>,
  ) => {
    const results = await Promise.all(
      operations.map((operation) =>
        checkProjectAccess(user, 'project-1', operation, { ...deps, hasCapability }),
      ),
    );
    return results.map((result) => (result.ok ? 'ok' : result.error.code));
  };

  it('opens to each role what it covers', async () => {
    await expect(outcomes(granting(OWNER, true))).resolves.toEqual(operations.map(() => 'ok'));
    await expect(outcomes(granting(EDITOR))).resolves.toEqual([
      'ok',
      'ok',
      'ok',
      'forbidden',
      'forbidden',
    ]);
    await expect(outcomes(granting(VIEWER))).resolves.toEqual([
      'ok',
      'ok',
      'forbidden',
      'forbidden',
      'forbidden',
    ]);
  });

  it('answers not found alike for a missing project and one never shared', async () => {
    const hidden = operations.map(() => 'not_found');
    await expect(outcomes(granting(0))).resolves.toEqual(hidden);
    await expect(
      outcomes({ getChatProjectGrant: jest.fn().mockResolvedValue(null) }),
    ).resolves.toEqual(hidden);
    await expect(outcomes(granting(PermissionBits.EDIT))).resolves.toEqual([
      'not_found',
      'not_found',
      'ok',
      'not_found',
      'not_found',
    ]);
  });

  it('lets a manager reach the record and the deletion, never content or members', async () => {
    const hasCapability = jest.fn().mockResolvedValue(true);
    await expect(outcomes(granting(0), hasCapability)).resolves.toEqual([
      'ok',
      'not_found',
      'not_found',
      'not_found',
      'ok',
    ]);
    expect(hasCapability).toHaveBeenCalledTimes(2);
    expect(hasCapability).toHaveBeenCalledWith(user, SystemCapabilities.MANAGE_PROJECTS);

    const access = await checkProjectAccess(user, 'project-1', 'metadata', {
      ...granting(0),
      hasCapability,
    });
    expect(access).toMatchObject({ ok: true, permissions: 0, project: { name: 'Shared' } });
    const shown = JSON.stringify(access);
    for (const secret of ['secret', 'private', 'file-1', 'owners-chat', 'conversationCount']) {
      expect(shown).not.toContain(secret);
    }
  });

  it('does not let a manager into a project of another tenant', async () => {
    await expect(
      outcomes(
        { getChatProjectGrant: jest.fn().mockResolvedValue(null) },
        jest.fn().mockResolvedValue(true),
      ),
    ).resolves.toEqual(operations.map(() => 'not_found'));
  });

  it('shows the owner chat statistics to the owner only', async () => {
    const own = await checkProjectAccess(user, 'project-1', 'content', granting(OWNER, true));
    expect(own).toMatchObject({ project: { conversationCount: 7 } });

    const shared = await checkProjectAccess(user, 'project-1', 'content', granting(VIEWER));
    expect(shared).toMatchObject({ ok: true, project: { instructions: 'secret' } });
    for (const field of ['conversationCount', 'lastConversationAt', 'lastConversationId', 'slot']) {
      expect(shared).not.toHaveProperty(`project.${field}`);
    }
  });

  it('throws on a failed lookup instead of refusing', async () => {
    const deps = { getChatProjectGrant: jest.fn().mockRejectedValue(new Error('down')) };
    await expect(checkProjectAccess(user, 'project-1', 'content', deps)).rejects.toThrow('down');
    await expect(canOpenProject(user, 'project-1', deps)).rejects.toThrow('down');
    await expect(projectReaderFor(user, deps)('member', 'project-1')).rejects.toThrow('down');
    await expect(
      checkProjectAccess(user, 'project-1', 'delete', {
        ...granting(0),
        hasCapability: jest.fn().mockRejectedValue(new Error('down')),
      }),
    ).rejects.toThrow('down');
  });

  it('reads projects for the bound user only', async () => {
    const deps = granting(VIEWER);
    const read = projectReaderFor(user, deps);
    await expect(read('member', 'project-1')).resolves.toMatchObject({ name: 'Shared' });
    expect(deps.getChatProjectGrant).toHaveBeenCalledWith(user, 'project-1');
    await expect(read('somebody-else', 'project-1')).rejects.toThrow('another user');
    expect(deps.getChatProjectGrant).toHaveBeenCalledTimes(1);
    await expect(projectReaderFor(user, granting(0))('member', 'project-1')).resolves.toBeNull();
  });

  it('reads in the tenant of the event binding for a bound child conversation', async () => {
    const deps = granting(VIEWER);
    const read = requestProjectReader(
      {
        user,
        ...asTurn({ eventBinding: { parentConversationId: 'parent', tenantId: 'tenant-binding' } }),
      },
      deps,
    );
    await read('member', 'project-1');
    expect(deps.getChatProjectGrant).toHaveBeenCalledWith(
      { ...user, tenantId: 'tenant-binding' },
      'project-1',
    );
  });
});
