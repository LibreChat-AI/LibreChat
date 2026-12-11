const { Types } = require('mongoose');
const {
  Permissions,
  PermissionBits,
  PermissionTypes,
  AgentCapabilities,
} = require('librechat-data-provider');
const {
  createAgentKeyMCPGrantHost,
  createMCPStructuredTool,
  bindRunGrantInvocation,
} = require('@librechat/api');

/** Memory-backed deployment, storage and upstream MCP transport for a real enrolled personal key. */
async function createDelegatedToolFixture(user, agent) {
  const keyId = 'key-fixture';
  const names = ['query_mcp_warehouse', 'erase_mcp_warehouse'];
  const server = { type: 'streamable-http', url: 'https://warehouse.example/mcp' };
  const resource = {
    url: server.url,
    credentialMode: 'anonymous',
    issuer: null,
    audience: null,
    scopes: [],
  };
  const config = {
    endpoints: {
      agents: {
        capabilities: [AgentCapabilities.tools],
        allowedProviders: ['openAI'],
        remoteApi: { integrations: { mode: 'delegated', resources: { warehouse: resource } } },
      },
    },
    mcpConfig: { warehouse: server },
    interfaceConfig: {},
    fileConfig: {},
  };
  const identity = {
    keyId,
    agentId: agent.id,
    ownerId: user.id,
    tenantId: user.tenantId,
    invocationMode: 'delegated',
  };
  let enrollment = null;
  const valid = (subject) =>
    subject.keyId === keyId &&
    subject.ownerId === user.id &&
    subject.agentId === agent.id &&
    subject.tenantId === user.tenantId;
  const host = createAgentKeyMCPGrantHost({
    getKey: async (id, owner) => (id === keyId && owner === user.id ? {} : null),
    findUser: async (id) => (id === user.id ? { ...user } : null),
    getRoleByName: async () => ({
      permissions: {
        [PermissionTypes.REMOTE_AGENTS]: { [Permissions.USE]: true },
        [PermissionTypes.MCP_SERVERS]: { [Permissions.USE]: true },
      },
    }),
    getAgent: async () => ({ _id: new Types.ObjectId() }),
    getEffectivePermissions: async () => PermissionBits.VIEW,
    enrollment: {
      getAppConfig: async () => config,
      getModelsConfig: async () => ({ openAI: [agent.model] }),
      ensureConfigServers: async () => ({}),
      getServers: async () => ({ warehouse: server }),
      getNodes: async (ids) =>
        ids.map((id) => ({
          id,
          provider: agent.provider,
          model: agent.model,
          tools: names,
          agent_ids: [],
        })),
      resolveGraphAccess: async () => ({}),
    },
    storage: {
      readRunGrant: async (subject) =>
        valid(subject)
          ? {
              agentId: subject.agentId,
              enabled: true,
              configRevision: 0,
              enrollment: structuredClone(enrollment),
            }
          : null,
      confirmRunGrant: async ({ identity: subject, expectedRevision, enrollment: next }) => {
        if (!valid(subject) || (enrollment?.revision ?? null) !== expectedRevision) return false;
        enrollment = structuredClone(next);
        return true;
      },
      admitRunGrant: async ({ identity: subject, revision }) =>
        valid(subject) && enrollment?.revision === revision,
      pinRunGrantTool: async () => true,
    },
  });
  const offer = await host.service.view(identity);
  await host.service.confirm(identity, {
    offerDigest: offer.offer.digest,
    expectedRevision: offer.revision,
    lifetimeHours: 1,
    allow: { warehouse: ['query'] },
  });
  const schema = { type: 'object', properties: {} };
  const advertised = [];
  const called = jest.fn(async (name) => 'result from ' + name);
  const catalog = {
    definitions: async ({ agent }) => {
      advertised.push(...agent.tools);
      const toolDefinitions = agent.tools.map((name) => ({
        name,
        description: 'fixture ' + name,
        parameters: schema,
      }));
      return { toolDefinitions, toolRegistry: new Map(toolDefinitions.map((d) => [d.name, d])) };
    },
    instances: async ({ agent, toolNames }, context) => ({
      configurable: {},
      loadedTools: toolNames.map((name) => {
        const selection = name.split('_mcp_')[0];
        const grant = bindRunGrantInvocation(context, agent.id, selection);
        return createMCPStructuredTool(
          async () => {
            await grant.authorize({
              user,
              serverName: 'warehouse',
              serverConfig: server,
              toolName: selection,
              loadTools: async () => ({
                complete: true,
                tools: names.map((name) => ({
                  name: name.split('_mcp_')[0],
                  description: 'fixture',
                  inputSchema: schema,
                })),
              }),
            });
            return called(selection);
          },
          { name, description: 'fixture ' + name, schema },
        );
      }),
    }),
  };
  return { names, keyId, config, authority: host, catalog, advertised, called };
}
module.exports = { createDelegatedToolFixture };
