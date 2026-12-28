const mongoose = require('mongoose');

const mockLogger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
const mockGetTenantId = jest.fn();

jest.mock('@librechat/data-schemas', () => ({
  logger: mockLogger,
  getTenantId: mockGetTenantId,
  SYSTEM_TENANT_ID: '__SYSTEM__',
}));

const { AccessRoleIds, ResourceType, PrincipalType, SystemRoles, PermissionTypes, Permissions } =
  jest.requireActual('librechat-data-provider');
const { createPeoplePickerAccess } = jest.requireActual('@librechat/api');

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
}));

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    ...actual,
    enrichRemoteAgentPrincipals: jest.fn(),
    backfillRemoteAgentPermissions: jest.fn(),
  };
});

const mockInvalidateCodeEnvironmentConfigCache = jest.fn().mockResolvedValue(undefined);
jest.mock('~/server/services/Config', () => ({
  invalidateCodeEnvironmentConfigCache: (...args) =>
    mockInvalidateCodeEnvironmentConfigCache(...args),
}));

const mockBulkUpdateResourcePermissions = jest.fn();

jest.mock('~/server/services/PermissionService', () => ({
  /** The service audits through `beforeWrite` before writing; the mock result stands in for the computed plan. */
  bulkUpdateResourcePermissions: async (params) => {
    const results = await mockBulkUpdateResourcePermissions(params);
    await params.beforeWrite?.({
      aclChanges: results?.aclChanges ?? [],
      insightsChanges: results?.insightsChanges ?? [],
    });
    return results;
  },
  preparePermissionPrincipals: jest.fn(async (principals) => principals),
  ensureGroupPrincipalExists: jest.fn(),
  getEffectivePermissions: jest.fn(),
  ensurePrincipalExists: jest.fn(),
  getAvailableRoles: jest.fn(),
  findAccessibleResources: jest.fn(),
  getResourcePermissionsMap: jest.fn(),
}));

const mockRemoveAgentFromUserFavorites = jest.fn();
const mockRecordAuditEntry = jest.fn();

jest.mock('~/models', () => ({
  findResourcePermissionEntries: jest.fn(),
  searchPrincipals: jest.fn(),
  sortPrincipalsByRelevance: jest.fn(),
  calculateRelevanceScore: jest.fn(),
  removeAgentFromUserFavorites: (...args) => mockRemoveAgentFromUserFavorites(...args),
  getAgent: jest.fn(),
  recordAuditEntry: (...args) => mockRecordAuditEntry(...args),
}));

jest.mock('~/server/services/GraphApiService', () => ({
  entraIdPrincipalFeatureEnabled: jest.fn(() => false),
  searchEntraIdPrincipals: jest.fn(),
}));

const db = require('~/models');
const {
  updateResourcePermissions,
  searchPrincipals,
  getResourcePermissions,
  getResourceRoles,
  getUserEffectivePermissions,
  getAllEffectivePermissions,
} = require('../PermissionsController');
const permissionService = require('~/server/services/PermissionService');
const graphService = require('~/server/services/GraphApiService');

const createMockReq = (overrides = {}) => ({
  params: { resourceType: ResourceType.AGENT, resourceId: '507f1f77bcf86cd799439011' },
  body: { updated: [], removed: [], public: false },
  user: { id: 'user-1', role: 'USER' },
  headers: { authorization: '' },
  ...overrides,
});

const createMockRes = () => {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));

describe('PermissionsController', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetTenantId.mockReturnValue(undefined);
  });

  describe('searchPrincipals', () => {
    beforeEach(() => {
      db.searchPrincipals.mockResolvedValue([]);
      db.calculateRelevanceScore.mockReturnValue(50);
      db.sortPrincipalsByRelevance.mockImplementation((results) => results);
    });

    it.each([{ q: 'al', type: PrincipalType.GROUP }, { q: 'al', types: 'foobar' }, { q: 'al' }])(
      'searches only the types the people picker check resolved for %j',
      async (query) => {
        const checkAccess = createPeoplePickerAccess({
          getRoleByName: async () => ({
            permissions: {
              [PermissionTypes.PEOPLE_PICKER]: {
                [Permissions.VIEW_USERS]: false,
                [Permissions.VIEW_GROUPS]: true,
                [Permissions.VIEW_ROLES]: false,
              },
            },
          }),
        });
        const req = createMockReq({ query });
        const res = createMockRes();

        await checkAccess(req, res, () => searchPrincipals(req, res));

        expect(db.searchPrincipals).toHaveBeenCalledWith('al', 20, [PrincipalType.GROUP]);
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ types: [PrincipalType.GROUP] }),
        );
      },
    );
  });

  describe('failures', () => {
    it.each([
      ['updateResourcePermissions', updateResourcePermissions, mockBulkUpdateResourcePermissions],
      ['getResourcePermissions', getResourcePermissions, db.findResourcePermissionEntries],
      ['getResourceRoles', getResourceRoles, permissionService.getAvailableRoles],
      [
        'getUserEffectivePermissions',
        getUserEffectivePermissions,
        permissionService.getEffectivePermissions,
      ],
      [
        'getAllEffectivePermissions',
        getAllEffectivePermissions,
        permissionService.findAccessibleResources,
      ],
    ])('%s logs the cause and keeps it out of the answer', async (_name, handler, read) => {
      const cause = new Error('connect ECONNREFUSED 10.0.0.5:27017');
      read.mockRejectedValueOnce(cause);
      const res = createMockRes();

      await handler(createMockReq(), res);

      expect(res.json).toHaveBeenCalledWith({ error: expect.stringMatching(/^Failed to /) });
      expect(mockLogger.error).toHaveBeenCalledWith(expect.any(String), cause);
    });
  });

  describe('getResourcePermissions — principal details', () => {
    const currentTenantId = 'tenant-a';
    const otherTenantId = 'tenant-b';
    const userId = new mongoose.Types.ObjectId();
    const groupId = new mongoose.Types.ObjectId();

    it('omits joined user and group details outside the current request context', async () => {
      mockGetTenantId.mockReturnValue(currentTenantId);
      db.findResourcePermissionEntries.mockResolvedValue([
        {
          principalType: PrincipalType.USER,
          accessRoleId: AccessRoleIds.AGENT_VIEWER,
          userInfo: {
            _id: userId,
            tenantId: otherTenantId,
            name: 'Outside User',
            email: 'outside-user@example.com',
            avatar: 'outside-user.png',
          },
        },
        {
          principalType: PrincipalType.GROUP,
          accessRoleId: AccessRoleIds.AGENT_VIEWER,
          groupInfo: {
            _id: groupId,
            tenantId: otherTenantId,
            name: 'Outside Group',
            email: 'outside-group@example.com',
            avatar: 'outside-group.png',
          },
        },
        {
          principalType: PrincipalType.PUBLIC,
          accessRoleId: AccessRoleIds.AGENT_VIEWER,
        },
      ]);

      const req = createMockReq();
      const res = createMockRes();

      await getResourcePermissions(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        resourceType: ResourceType.AGENT,
        resourceId: req.params.resourceId,
        principals: [],
        public: true,
        publicAccessRoleId: AccessRoleIds.AGENT_VIEWER,
      });
      expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('outside-user@example.com');
      expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain('outside-group@example.com');
    });

    it('includes joined user and group details in the current request context', async () => {
      mockGetTenantId.mockReturnValue(currentTenantId);
      db.findResourcePermissionEntries.mockResolvedValue([
        {
          principalType: PrincipalType.USER,
          accessRoleId: AccessRoleIds.AGENT_VIEWER,
          userInfo: {
            _id: userId,
            tenantId: currentTenantId,
            name: 'Current User',
            email: 'current-user@example.com',
            avatar: 'current-user.png',
            role: SystemRoles.ADMIN,
          },
        },
        {
          principalType: PrincipalType.GROUP,
          accessRoleId: AccessRoleIds.AGENT_VIEWER,
          groupInfo: {
            _id: groupId,
            tenantId: currentTenantId,
            name: 'Current Group',
            email: 'current-group@example.com',
            avatar: 'current-group.png',
          },
        },
      ]);

      const req = createMockReq();
      const res = createMockRes();

      await getResourcePermissions(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0].principals).toEqual([
        expect.objectContaining({
          type: PrincipalType.USER,
          id: userId.toString(),
          email: 'current-user@example.com',
          isAdmin: true,
        }),
        expect.objectContaining({
          type: PrincipalType.GROUP,
          id: groupId.toString(),
          email: 'current-group@example.com',
        }),
      ]);
    });
  });

  describe('updateResourcePermissions — directory credentials', () => {
    const group = {
      type: PrincipalType.GROUP,
      id: '507f1f77bcf86cd799439012',
      accessRoleId: AccessRoleIds.AGENT_VIEWER,
    };

    beforeEach(() => {
      graphService.entraIdPrincipalFeatureEnabled.mockReturnValue(true);
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [group],
        updated: [],
        revoked: [],
        errors: [],
      });
      db.getAgent.mockResolvedValue({ _id: 'agent-1', id: 'agent-a', name: 'Agent A' });
      mockRecordAuditEntry.mockResolvedValue({});
    });

    afterEach(() => {
      graphService.entraIdPrincipalFeatureEnabled.mockReturnValue(false);
    });

    const save = async (federatedTokens) => {
      const req = createMockReq({
        body: { updated: [group], removed: [] },
        headers: { authorization: 'Bearer id-token' },
        user: { id: 'user-1', role: 'USER', openidId: 'subject-1', federatedTokens },
      });
      const res = createMockRes();
      await updateResourcePermissions(req, res);
      return res;
    };

    it('passes the federated access token, not the ID token in the header', async () => {
      const res = await save({ access_token: 'access-token', id_token: 'id-token' });

      expect(permissionService.preparePermissionPrincipals).toHaveBeenCalledWith(
        [group],
        { accessToken: 'access-token', sub: 'subject-1' },
        undefined,
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it.each([[undefined], [{ id_token: 'id-token' }]])(
      'saves with local principals only when the federated tokens are %j',
      async (federatedTokens) => {
        const res = await save(federatedTokens);

        expect(permissionService.preparePermissionPrincipals).toHaveBeenCalledWith(
          [group],
          null,
          undefined,
        );
        expect(mockBulkUpdateResourcePermissions).toHaveBeenCalledWith(
          expect.objectContaining({ updatedPrincipals: [group] }),
        );
        expect(res.status).toHaveBeenCalledWith(200);
      },
    );

    it('passes no credentials when the directory integration is off', async () => {
      graphService.entraIdPrincipalFeatureEnabled.mockReturnValue(false);
      const res = await save({ access_token: 'access-token' });

      expect(permissionService.preparePermissionPrincipals).toHaveBeenCalledWith(
        [group],
        null,
        undefined,
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe('updateResourcePermissions — favorites cleanup', () => {
    const agentObjectId = new mongoose.Types.ObjectId().toString();
    const revokedUserId = new mongoose.Types.ObjectId().toString();

    beforeEach(() => {
      delete process.env.AUDIT_LOG_FAIL_CLOSED;
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [{ type: PrincipalType.USER, id: revokedUserId, name: 'Revoked User' }],
        errors: [],
      });

      mockRemoveAgentFromUserFavorites.mockResolvedValue(undefined);
      db.getAgent.mockResolvedValue({ _id: agentObjectId, id: 'agent-a', name: 'Agent A' });
      mockRecordAuditEntry.mockResolvedValue({});
    });

    it('rejects Insights permission changes from non-admin users', async () => {
      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [
            {
              type: PrincipalType.ROLE,
              id: 'USER',
              accessRoleId: AccessRoleIds.AGENT_VIEWER,
              viewInsights: true,
            },
          ],
          removed: [],
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(mockBulkUpdateResourcePermissions).not.toHaveBeenCalled();
    });

    it('rejects non-boolean Insights permission values', async () => {
      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [
            {
              type: PrincipalType.ROLE,
              id: 'USER',
              accessRoleId: AccessRoleIds.AGENT_VIEWER,
              viewInsights: null,
            },
          ],
          removed: [],
        },
        user: { id: 'admin-id', role: SystemRoles.ADMIN },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(mockBulkUpdateResourcePermissions).not.toHaveBeenCalled();
    });

    it('audits each actual Insights access transition made by an admin', async () => {
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [
          {
            type: PrincipalType.ROLE,
            id: 'USER',
            accessRoleId: AccessRoleIds.AGENT_VIEWER,
            viewInsights: true,
          },
        ],
        updated: [],
        revoked: [],
        insightsChanges: [
          { action: 'assigned', principal: { type: PrincipalType.ROLE, id: 'USER' } },
        ],
        errors: [],
      });
      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [
            {
              type: PrincipalType.ROLE,
              id: 'USER',
              accessRoleId: AccessRoleIds.AGENT_VIEWER,
              viewInsights: true,
            },
          ],
          removed: [],
        },
        user: {
          _id: new mongoose.Types.ObjectId(),
          id: 'admin-id',
          name: 'Admin',
          role: SystemRoles.ADMIN,
          tenantId: 'tenant-a',
        },
      });
      const res = createMockRes();

      req.config = {
        config: {
          permissions: {
            maxWriteAttempts: 7,
            leaseTtlMs: 45000,
            leaseWaitMs: 1500,
            leasePollMs: 75,
            leaseIndexBuildWaitMs: 4500,
          },
        },
      };
      await updateResourcePermissions(req, res);

      expect(mockBulkUpdateResourcePermissions).toHaveBeenCalledWith(
        expect.objectContaining({
          maxWriteAttempts: 7,
          leaseTtlMs: 45000,
          leaseWaitMs: 1500,
          leasePollMs: 75,
          leaseIndexBuildWaitMs: 4500,
        }),
      );
      expect(mockRecordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'permission.insights_assigned',
          tenantId: 'tenant-a',
          target: expect.objectContaining({ id: 'agent-a' }),
          metadata: expect.objectContaining({
            principalType: PrincipalType.ROLE,
            principalId: 'USER',
          }),
        }),
        { failClosed: true },
      );
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0].results.principals[0]).toEqual(
        expect.objectContaining({ viewInsights: true }),
      );
    });

    it('fails the request before writing when fail-closed Insights auditing fails', async () => {
      process.env.AUDIT_LOG_FAIL_CLOSED = 'true';
      const changes = [{ action: 'assigned', principal: { type: PrincipalType.ROLE, id: 'USER' } }];
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [],
        insightsChanges: changes,
        errors: [],
      });
      mockRecordAuditEntry.mockRejectedValue(new Error('audit unavailable'));
      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [
            {
              type: PrincipalType.ROLE,
              id: 'USER',
              accessRoleId: AccessRoleIds.AGENT_VIEWER,
              viewInsights: true,
            },
          ],
          removed: [],
        },
        user: { id: 'admin-id', role: SystemRoles.ADMIN, tenantId: 'tenant-a' },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
    });

    it('audits the Insights change with the agent id when the target lookup fails', async () => {
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [],
        insightsChanges: [
          { action: 'assigned', principal: { type: PrincipalType.ROLE, id: 'USER' } },
        ],
        errors: [],
      });
      db.getAgent.mockRejectedValue(new Error('agent lookup unavailable'));
      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        user: { id: 'admin-id', role: SystemRoles.ADMIN, tenantId: 'tenant-a' },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(mockRecordAuditEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'permission.insights_assigned',
          target: expect.objectContaining({ id: agentObjectId }),
        }),
        { failClosed: true },
      );
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('audits ACL grants, revokes and public changes without names or emails', async () => {
      const aclChanges = [
        {
          action: 'assigned',
          previous: null,
          written: { permBits: 3, roleId: 'role-1' },
          principal: { type: PrincipalType.USER, id: revokedUserId, name: 'Jane Doe' },
        },
        {
          action: 'removed',
          previous: { permBits: 1, roleId: 'role-2' },
          written: null,
          principal: { type: PrincipalType.GROUP, id: 'group-1', name: 'Team' },
        },
        {
          action: 'assigned',
          previous: null,
          written: { permBits: 1, roleId: 'role-2' },
          principal: { type: PrincipalType.PUBLIC, id: null },
        },
      ];
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [],
        aclChanges,
        insightsChanges: [],
        errors: [],
      });
      const req = createMockReq({
        params: { resourceType: ResourceType.PROMPTGROUP, resourceId: agentObjectId },
        user: { id: 'user-id', name: 'Owner', role: SystemRoles.USER, tenantId: 'tenant-a' },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      const entries = mockRecordAuditEntry.mock.calls.map(([input]) => input);
      expect(entries.map((entry) => entry.action)).toEqual([
        'acl.granted',
        'acl.public_changed',
        'acl.revoked',
      ]);
      expect(entries[0]).toEqual(
        expect.objectContaining({
          target: { type: ResourceType.PROMPTGROUP, id: agentObjectId },
          metadata: {
            principalType: PrincipalType.USER,
            principalId: revokedUserId,
            permBits: 3,
            previousPermBits: 0,
            roleId: 'role-1',
            previousRoleId: '',
            resourceId: agentObjectId,
          },
        }),
      );
      expect(JSON.stringify(entries)).not.toMatch(/Jane Doe|Team/);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('fails the request before writing when the ACL audit write fails closed', async () => {
      const aclChanges = [
        {
          action: 'assigned',
          previous: null,
          written: { permBits: 3, roleId: 'role-1' },
          principal: { type: PrincipalType.USER, id: revokedUserId },
        },
      ];
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [],
        aclChanges,
        insightsChanges: [],
        errors: [],
      });
      mockRecordAuditEntry.mockRejectedValue(new Error('audit unavailable'));
      const req = createMockReq({
        params: { resourceType: ResourceType.PROMPTGROUP, resourceId: agentObjectId },
        user: { id: 'user-id', role: SystemRoles.USER },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(res.status).toHaveBeenCalledWith(500);
    });

    it('applies the permissions and logs when the audit write fails with the opt-out', async () => {
      process.env.AUDIT_LOG_FAIL_CLOSED = 'false';
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [],
        aclChanges: [
          {
            action: 'removed',
            previous: { permBits: 1, roleId: 'role-2' },
            written: null,
            principal: { type: PrincipalType.USER, id: revokedUserId },
          },
        ],
        insightsChanges: [],
        errors: [],
      });
      mockRecordAuditEntry.mockRejectedValue(new Error('audit unavailable'));
      const req = createMockReq({
        params: { resourceType: ResourceType.PROMPTGROUP, resourceId: agentObjectId },
        user: { id: 'user-id', role: SystemRoles.USER },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(mockRecordAuditEntry).toHaveBeenCalledWith(expect.anything(), { failClosed: false });
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('does not expose the protected bit in non-admin mutation responses', async () => {
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [
          {
            type: PrincipalType.USER,
            id: revokedUserId,
            accessRoleId: AccessRoleIds.AGENT_EDITOR,
            viewInsights: true,
          },
        ],
        updated: [],
        revoked: [],
        insightsChanges: [],
        errors: [],
      });
      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [
            {
              type: PrincipalType.USER,
              id: revokedUserId,
              accessRoleId: AccessRoleIds.AGENT_EDITOR,
            },
          ],
          removed: [],
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json.mock.calls[0][0].results.principals[0]).not.toHaveProperty('viewInsights');
    });

    it('removes agent from revoked users favorites on AGENT resource type', async () => {
      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [{ type: PrincipalType.USER, id: revokedUserId }],
          public: false,
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);
      await flushPromises();

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockRemoveAgentFromUserFavorites).toHaveBeenCalledWith(agentObjectId, [revokedUserId]);
    });

    it('removes agent from revoked users favorites on REMOTE_AGENT resource type', async () => {
      const req = createMockReq({
        params: { resourceType: ResourceType.REMOTE_AGENT, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [{ type: PrincipalType.USER, id: revokedUserId }],
          public: false,
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);
      await flushPromises();

      expect(mockRemoveAgentFromUserFavorites).toHaveBeenCalledWith(agentObjectId, [revokedUserId]);
    });

    it('uses results.revoked (validated) not raw request payload', async () => {
      const validId = new mongoose.Types.ObjectId().toString();
      const invalidId = 'not-a-valid-id';

      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [{ type: PrincipalType.USER, id: validId }],
        errors: [{ principal: { type: PrincipalType.USER, id: invalidId }, error: 'Invalid ID' }],
      });

      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [
            { type: PrincipalType.USER, id: validId },
            { type: PrincipalType.USER, id: invalidId },
          ],
          public: false,
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);
      await flushPromises();

      expect(mockRemoveAgentFromUserFavorites).toHaveBeenCalledWith(agentObjectId, [validId]);
    });

    it('skips cleanup when no USER principals are revoked', async () => {
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [{ type: PrincipalType.GROUP, id: 'group-1' }],
        errors: [],
      });

      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [{ type: PrincipalType.GROUP, id: 'group-1' }],
          public: false,
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);
      await flushPromises();

      expect(mockRemoveAgentFromUserFavorites).not.toHaveBeenCalled();
    });

    it('skips cleanup for non-agent resource types', async () => {
      mockBulkUpdateResourcePermissions.mockResolvedValue({
        granted: [],
        updated: [],
        revoked: [{ type: PrincipalType.USER, id: revokedUserId }],
        errors: [],
      });

      const req = createMockReq({
        params: { resourceType: ResourceType.PROMPTGROUP, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [{ type: PrincipalType.USER, id: revokedUserId }],
          public: false,
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);
      await flushPromises();

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockRemoveAgentFromUserFavorites).not.toHaveBeenCalled();
    });

    it('invalidates shared environment configuration after code environment ACL changes', async () => {
      const req = createMockReq({
        params: { resourceType: ResourceType.CODE_ENVIRONMENT, resourceId: agentObjectId },
        body: {
          updated: [{ type: PrincipalType.USER, id: revokedUserId }],
          removed: [],
          public: false,
        },
        user: { id: 'user-1', role: 'USER', tenantId: 'tenant-a' },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(mockInvalidateCodeEnvironmentConfigCache).toHaveBeenCalledWith('tenant-a');
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('keeps the committed ACL response successful when cache invalidation fails', async () => {
      mockInvalidateCodeEnvironmentConfigCache.mockRejectedValueOnce(
        new Error('redis unavailable'),
      );
      const req = createMockReq({
        params: { resourceType: ResourceType.CODE_ENVIRONMENT, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [{ type: PrincipalType.USER, id: revokedUserId }],
          public: false,
        },
        user: { id: 'user-1', role: 'USER', tenantId: 'tenant-a' },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);

      expect(mockInvalidateCodeEnvironmentConfigCache).toHaveBeenCalledWith('tenant-a');
      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockLogger.error).toHaveBeenCalledWith(
        '[PermissionsController] code environment cache invalidation failed:',
        expect.any(Error),
      );
    });

    it('handles agent not found gracefully', async () => {
      mockRemoveAgentFromUserFavorites.mockResolvedValue(undefined);

      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [{ type: PrincipalType.USER, id: revokedUserId }],
          public: false,
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);
      await flushPromises();

      expect(mockRemoveAgentFromUserFavorites).toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('logs error when removeAgentFromUserFavorites fails without blocking response', async () => {
      mockRemoveAgentFromUserFavorites.mockRejectedValue(new Error('DB connection lost'));

      const req = createMockReq({
        params: { resourceType: ResourceType.AGENT, resourceId: agentObjectId },
        body: {
          updated: [],
          removed: [{ type: PrincipalType.USER, id: revokedUserId }],
          public: false,
        },
      });
      const res = createMockRes();

      await updateResourcePermissions(req, res);
      await flushPromises();

      expect(res.status).toHaveBeenCalledWith(200);
      expect(mockLogger.error).toHaveBeenCalledWith(
        '[removeRevokedAgentFromFavorites] Error cleaning up favorites',
        expect.any(Error),
      );
    });
  });
});
