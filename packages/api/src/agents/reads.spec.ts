import express from 'express';
import request from 'supertest';
import { Types } from 'mongoose';
import { SystemCapabilities } from '@librechat/data-schemas';
import {
  Permissions,
  PermissionBits,
  PermissionTypes,
  ResourceType,
} from 'librechat-data-provider';
import type { IRole, IUser } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { AgentManagementReadDeps } from './reads';
import { createAgentManagementReadHandlers } from './reads';
import { getAgentListAccess } from './listing';

jest.mock('@librechat/data-schemas', () => {
  const actual = jest.requireActual('@librechat/data-schemas');
  return {
    ...actual,
    logger: { warn: jest.fn(), error: jest.fn() },
  };
});

const tenantId = 'tenant-a';
const user = {
  id: new Types.ObjectId().toString(),
  tenantId,
  role: 'USER',
  idOnTheSource: 'external-user',
} as IUser;
const objectId = new Types.ObjectId();
const agent = {
  _id: objectId,
  id: 'agent-one',
  provider: 'openAI',
  model: 'gpt-5',
  name: 'Agent One',
  version: 2,
  createdAt: new Date('2026-09-01T10:00:00.000Z'),
  updatedAt: new Date('2026-09-02T10:00:00.000Z'),
};

function makeRequest(overrides: Partial<Request> = {}): Request {
  return { user, query: {}, params: {}, ...overrides } as Request;
}

function makeResponse(): Response {
  const response = {
    status: jest.fn(),
    json: jest.fn(),
  };
  response.status.mockReturnValue(response);
  response.json.mockReturnValue(response);
  return response as unknown as Response;
}

function makeDeps(overrides: Partial<AgentManagementReadDeps> = {}): AgentManagementReadDeps {
  return {
    getRoleByName: jest.fn().mockResolvedValue({
      permissions: { [PermissionTypes.AGENTS]: { [Permissions.USE]: true } },
    } as unknown as IRole),
    getAgentWithVersionCount: jest.fn().mockResolvedValue(agent),
    getAgentManagementListByAccess: jest.fn().mockResolvedValue({
      data: [agent],
      has_more: false,
      after: null,
    }),
    findAccessibleResources: jest.fn().mockResolvedValue([objectId]),
    checkPermission: jest.fn().mockResolvedValue(true),
    hasCapability: jest.fn().mockResolvedValue(false),
    ...overrides,
  };
}

describe('Agent list access', () => {
  it('rejects invalid permission masks before checking the manager bypass', async () => {
    const deps = makeDeps({ hasCapability: jest.fn().mockResolvedValue(true) });

    await expect(getAgentListAccess(user, 0 as PermissionBits, deps)).rejects.toThrow(
      'requiredPermissions must be a positive number',
    );
    expect(deps.hasCapability).not.toHaveBeenCalled();
    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
  });

  it('does not use speculative ACL results for a manager', async () => {
    const deps = makeDeps({ hasCapability: jest.fn().mockResolvedValue(true) });

    const access = await getAgentListAccess(user, PermissionBits.VIEW, deps);

    expect(deps.hasCapability).toHaveBeenCalledWith(user, SystemCapabilities.MANAGE_AGENTS);
    expect(deps.findAccessibleResources).toHaveBeenCalledTimes(2);
    expect(access).toEqual({ accessibleIds: null, editableIds: null });
  });

  it('uses the ACL for ordinary viewers and marks only editable agents', async () => {
    const editableId = new Types.ObjectId();
    const deps = makeDeps({
      findAccessibleResources: jest
        .fn()
        .mockImplementation(({ requiredPermissions }) =>
          Promise.resolve(
            requiredPermissions === PermissionBits.EDIT ? [editableId] : [objectId, editableId],
          ),
        ),
    });

    const access = await getAgentListAccess(user, PermissionBits.VIEW, deps);

    expect(access).toEqual({
      accessibleIds: [objectId.toString(), editableId.toString()],
      editableIds: [editableId.toString()],
    });
    expect(deps.findAccessibleResources).toHaveBeenCalledWith({
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
      resourceType: ResourceType.AGENT,
      requiredPermissions: PermissionBits.VIEW,
    });
    expect(deps.findAccessibleResources).toHaveBeenCalledWith(
      expect.objectContaining({ requiredPermissions: PermissionBits.EDIT }),
    );
  });

  it('falls back to the ACL rather than bypassing on capability-check failure', async () => {
    const deps = makeDeps({
      hasCapability: jest.fn().mockRejectedValue(new Error('lookup failed')),
    });

    const access = await getAgentListAccess(user, PermissionBits.VIEW, deps);

    expect(access).toEqual({
      accessibleIds: [objectId.toString()],
      editableIds: [objectId.toString()],
    });
    expect(deps.findAccessibleResources).toHaveBeenCalledTimes(2);
  });

  it('starts ACL queries while capability lookup is still pending', async () => {
    let resolveCapability!: (value: boolean) => void;
    const capability = new Promise<boolean>((resolve) => {
      resolveCapability = resolve;
    });
    const deps = makeDeps({ hasCapability: jest.fn().mockReturnValue(capability) });

    const accessPromise = getAgentListAccess(user, PermissionBits.VIEW, deps);
    expect(deps.findAccessibleResources).toHaveBeenCalledTimes(2);
    resolveCapability(false);
    await expect(accessPromise).resolves.toEqual({
      accessibleIds: [objectId.toString()],
      editableIds: [objectId.toString()],
    });
  });

  it('does not require the speculative ACL reads to succeed for a manager', async () => {
    const deps = makeDeps({
      hasCapability: jest.fn().mockResolvedValue(true),
      findAccessibleResources: jest.fn().mockRejectedValue(new Error('ACL unavailable')),
    });

    await expect(getAgentListAccess(user, PermissionBits.VIEW, deps)).resolves.toEqual({
      accessibleIds: null,
      editableIds: null,
    });
  });

  it('propagates ACL lookup errors for a user without management capability', async () => {
    const deps = makeDeps({
      findAccessibleResources: jest.fn().mockRejectedValue(new Error('ACL unavailable')),
    });

    await expect(getAgentListAccess(user, PermissionBits.VIEW, deps)).rejects.toThrow(
      'ACL unavailable',
    );
  });

  it('does not repeat the EDIT lookup for an EDIT-scoped list', async () => {
    const deps = makeDeps();

    const access = await getAgentListAccess(user, PermissionBits.EDIT, deps);

    expect(access).toEqual({ accessibleIds: [objectId.toString()], editableIds: null });
    expect(deps.findAccessibleResources).toHaveBeenCalledTimes(1);
  });

  it('skips the EDIT lookup when the caller does not need editable IDs', async () => {
    const deps = makeDeps();

    const access = await getAgentListAccess(user, PermissionBits.VIEW, deps, {
      includeEditable: false,
    });

    expect(access).toEqual({ accessibleIds: [objectId.toString()], editableIds: null });
    expect(deps.findAccessibleResources).toHaveBeenCalledTimes(1);
  });
});

describe('Agent Management read handlers', () => {
  it('accepts is_official=true on the Management list HTTP endpoint', async () => {
    const deps = makeDeps({
      getAgentManagementListByAccess: jest.fn().mockResolvedValue({
        data: [{ ...agent, is_official: true }],
        has_more: false,
        after: null,
      }),
    });
    const app = express();
    app.use((req, _res, next) => {
      req.user = user;
      next();
    });
    const list = createAgentManagementReadHandlers(deps).list;
    app.get('/agents', (req, res, next) => {
      void list(req, res).catch(next);
    });

    const response = await request(app).get('/agents?is_official=true');

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([expect.objectContaining({ is_official: true })]);
    expect(deps.getAgentManagementListByAccess).toHaveBeenCalledWith(
      expect.objectContaining({ isOfficial: true }),
    );
  });

  it('keeps legacy oversized approval options readable in GET and list responses', async () => {
    const legacy = {
      ...agent,
      tool_options: { ['q' + '_mcp_z'.repeat(4000)]: { approval_mode: 'ask' as const } },
    };
    const deps = makeDeps({
      getAgentWithVersionCount: jest.fn().mockResolvedValue(legacy),
      getAgentManagementListByAccess: jest
        .fn()
        .mockResolvedValue({ data: [legacy], has_more: false, after: null }),
    });
    const handlers = createAgentManagementReadHandlers(deps);
    const getResponse = makeResponse();
    await handlers.get(makeRequest({ params: { id: agent.id } }), getResponse);
    expect(getResponse.status).toHaveBeenCalledWith(200);
    expect(getResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({ tool_options: legacy.tool_options }),
    );
    const listResponse = makeResponse();
    await handlers.list(makeRequest(), listResponse);
    expect(listResponse.status).toHaveBeenCalledWith(200);
    expect(listResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ tool_options: legacy.tool_options })],
      }),
    );
  });

  it('lists only ACL-discovered records in the authenticated tenant', async () => {
    const deps = makeDeps();
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).list(
      makeRequest({ query: { limit: '10' } }),
      response,
    );

    expect(deps.findAccessibleResources).toHaveBeenCalledWith({
      userId: user.id,
      role: user.role,
      idOnTheSource: user.idOnTheSource,
      resourceType: ResourceType.AGENT,
      requiredPermissions: PermissionBits.EDIT,
    });
    expect(deps.getAgentManagementListByAccess).toHaveBeenCalledWith({
      accessibleIds: [objectId],
      tenantId,
      limit: 10,
      after: undefined,
    });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith(
      expect.objectContaining({
        object: 'list',
        data: [expect.objectContaining({ id: 'agent-one' })],
      }),
    );
  });

  it('accepts the official filter from an HTTP query and forwards it to persistence', async () => {
    const deps = makeDeps();
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).list(
      makeRequest({ query: { is_official: 'true' } }),
      response,
    );

    expect(deps.getAgentManagementListByAccess).toHaveBeenCalledWith(
      expect.objectContaining({ isOfficial: true }),
    );
    expect(response.status).toHaveBeenCalledWith(200);
  });

  it('treats a false official filter as no filtering and rejects invalid values', async () => {
    const deps = makeDeps();
    const handler = createAgentManagementReadHandlers(deps).list;
    const falseResponse = makeResponse();

    await handler(makeRequest({ query: { is_official: 'false' } }), falseResponse);

    expect(deps.getAgentManagementListByAccess).toHaveBeenCalledWith(
      expect.objectContaining({ isOfficial: false }),
    );
    const invalidResponse = makeResponse();

    await handler(makeRequest({ query: { is_official: 'yes' } }), invalidResponse);

    expect(invalidResponse.status).toHaveBeenCalledWith(400);
    expect(deps.getAgentManagementListByAccess).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed cursors before ACL or persistence work', async () => {
    const deps = makeDeps();
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).list(
      makeRequest({ query: { cursor: 'not-a-cursor' } }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(400);
    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
    expect(deps.getAgentManagementListByAccess).not.toHaveBeenCalled();
  });

  it('retrieves by public ID and authenticated tenant before applying EDIT access', async () => {
    const deps = makeDeps();
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).get(
      makeRequest({ params: { id: 'agent-one' } }),
      response,
    );

    expect(deps.getAgentWithVersionCount).toHaveBeenCalledWith({ id: 'agent-one', tenantId });
    expect(deps.checkPermission).toHaveBeenCalledWith({
      userId: user.id,
      role: user.role,
      resourceType: ResourceType.AGENT,
      resourceId: objectId,
      requiredPermission: PermissionBits.EDIT,
    });
    expect(response.status).toHaveBeenCalledWith(200);
    expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ id: 'agent-one' }));
  });

  it('returns not found when the tenant-scoped lookup cannot resolve the ID', async () => {
    const deps = makeDeps({ getAgentWithVersionCount: jest.fn().mockResolvedValue(null) });
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).get(
      makeRequest({ params: { id: 'agent-in-another-tenant' } }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(404);
    expect(deps.checkPermission).not.toHaveBeenCalled();
  });

  it('denies a known Agent when neither EDIT ACL nor the management capability is held', async () => {
    const deps = makeDeps({ checkPermission: jest.fn().mockResolvedValue(false) });
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).get(
      makeRequest({ params: { id: 'agent-one' } }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(403);
  });

  it('uses the existing manage-agents capability as the resource ACL bypass', async () => {
    const deps = makeDeps({ hasCapability: jest.fn().mockResolvedValue(true) });
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).get(
      makeRequest({ params: { id: 'agent-one' } }),
      response,
    );

    expect(deps.hasCapability).toHaveBeenCalledWith(user, SystemCapabilities.MANAGE_AGENTS);
    expect(deps.checkPermission).not.toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(200);
  });

  it('lists every Agent in the tenant for the existing manage-agents capability', async () => {
    const deps = makeDeps({ hasCapability: jest.fn().mockResolvedValue(true) });
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).list(makeRequest(), response);

    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
    expect(deps.getAgentManagementListByAccess).toHaveBeenCalledWith({
      accessibleIds: null,
      tenantId,
      limit: 20,
      after: undefined,
    });
    expect(response.status).toHaveBeenCalledWith(200);
  });

  it('requires the same AGENTS:USE role permission as browser reads', async () => {
    const deps = makeDeps({
      getRoleByName: jest.fn().mockResolvedValue({
        permissions: { [PermissionTypes.AGENTS]: { [Permissions.USE]: false } },
      } as never),
    });
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).list(makeRequest(), response);

    expect(response.status).toHaveBeenCalledWith(403);
    expect(deps.findAccessibleResources).not.toHaveBeenCalled();
  });

  it('denies GET without AGENTS:USE even when the ACL check fails', async () => {
    const unhandled = jest.fn();
    process.on('unhandledRejection', unhandled);
    const deps = makeDeps({
      getRoleByName: jest.fn().mockResolvedValue({
        permissions: { [PermissionTypes.AGENTS]: { [Permissions.USE]: false } },
      } as never),
      checkPermission: jest.fn().mockRejectedValue(new Error('ACL store unavailable')),
    });
    const response = makeResponse();

    try {
      await createAgentManagementReadHandlers(deps).get(
        makeRequest({ params: { id: 'agent-one' } }),
        response,
      );
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', unhandled);
    }

    expect(deps.checkPermission).toHaveBeenCalled();
    expect(response.status).toHaveBeenCalledWith(403);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'permission_denied', message: 'Permission denied' },
    });
    expect(unhandled).not.toHaveBeenCalled();
  });

  it('returns the safe internal error when the role lookup fails on GET', async () => {
    const deps = makeDeps({
      getRoleByName: jest.fn().mockRejectedValue(new Error('role store unavailable')),
    });
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).get(
      makeRequest({ params: { id: 'agent-one' } }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
  });

  it('returns the safe internal error when the ACL check fails for an AGENTS:USE holder', async () => {
    const deps = makeDeps({
      checkPermission: jest.fn().mockRejectedValue(new Error('ACL store unavailable')),
    });
    const response = makeResponse();

    await createAgentManagementReadHandlers(deps).get(
      makeRequest({ params: { id: 'agent-one' } }),
      response,
    );

    expect(response.status).toHaveBeenCalledWith(500);
    expect(response.json).toHaveBeenCalledWith({
      error: { code: 'internal_error', message: 'Internal server error' },
    });
  });
});

it.each([false, true])(
  'GET and list project graph-enabled=%s saved agents without response validation failures',
  async (graphsEnabled) => {
    const subagents = {
      enabled: false,
      graphsEnabled,
      shareFiles: true,
      allowSelf: false,
      agent_ids: [],
      graphs: [
        {
          type: 'review',
          name: 'Review',
          description: 'Review work',
          agent_ids: ['member'],
          edges: [],
          entry_agent_id: 'member',
          result_agent_id: 'member',
        },
      ],
    };
    const saved = { ...agent, subagents };
    const deps = makeDeps({
      getAgentWithVersionCount: jest.fn().mockResolvedValue(saved),
      getAgentManagementListByAccess: jest
        .fn()
        .mockResolvedValue({ data: [saved], has_more: false, after: null }),
    });
    const handlers = createAgentManagementReadHandlers(deps);
    const getResponse = makeResponse();
    await handlers.get(makeRequest({ params: { id: agent.id } }), getResponse);
    expect(getResponse.status).toHaveBeenCalledWith(200);
    expect(getResponse.status).not.toHaveBeenCalledWith(500);
    expect(getResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({ id: agent.id, subagents }),
    );
    const listResponse = makeResponse();
    await handlers.list(makeRequest(), listResponse);
    expect(listResponse.status).toHaveBeenCalledWith(200);
    expect(listResponse.status).not.toHaveBeenCalledWith(500);
    expect(listResponse.json).toHaveBeenCalledWith(
      expect.objectContaining({
        object: 'list',
        data: [expect.objectContaining({ id: agent.id, subagents })],
      }),
    );
  },
);
