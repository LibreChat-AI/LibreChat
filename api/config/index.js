const { EventSource } = require('eventsource');
const { Time } = require('librechat-data-provider');
const { encryptV2, decryptV2 } = require('@librechat/data-schemas');
const {
  mcpConfig,
  createSealer,
  MCPManager,
  FlowStateManager,
  createMCPFlowSeal,
  createActionFlowSeal,
  evalKeyvRedisScript,
  MCPServersRegistry,
  OAuthReconnectionManager,
} = require('@librechat/api');

global.EventSource = EventSource;

/** @type {FlowStateManager} */
let flowManager = null;
/** @type {FlowStateManager} */
let actionFlowManager = null;

/** Encrypts the credentials that processes share. The one that executes runs has no key for it. */
const getSealer = () =>
  createSealer({ key: process.env.CREDS_KEY, encrypt: encryptV2, decrypt: decryptV2 });

/**
 * Flow manager for MCP OAuth flows. Uses the longer MCP OAuth TTL so the auth
 * button and flow state outlive the user-completion window.
 * @param {Keyv} flowsCache
 * @returns {FlowStateManager}
 */
function getFlowStateManager(flowsCache) {
  if (!flowManager) {
    flowManager = new FlowStateManager(flowsCache, {
      ttl: mcpConfig.OAUTH_FLOW_TTL,
      monitorTimeout: mcpConfig.OAUTH_HANDLING_TIMEOUT,
      retainedFailureTypes: ['mcp_oauth'],
      redisScriptExecutor: evalKeyvRedisScript,
      seal: createMCPFlowSeal(getSealer()),
    });
  }
  return flowManager;
}

/**
 * Flow manager for Action (custom tool) OAuth flows. Kept on the shorter TTL so an
 * unclicked action login does not leave the tool call waiting for the MCP OAuth window.
 * @param {Keyv} flowsCache
 * @returns {FlowStateManager}
 */
function getActionFlowStateManager(flowsCache) {
  if (!actionFlowManager) {
    actionFlowManager = new FlowStateManager(flowsCache, {
      ttl: Time.ONE_MINUTE * 3,
      redisScriptExecutor: evalKeyvRedisScript,
      seal: createActionFlowSeal(getSealer()),
    });
  }
  return actionFlowManager;
}

/**
 * The registry of MCP servers. Inspected servers are shared, with their sign-in credentials sealed.
 * @param {Parameters<typeof MCPServersRegistry.createInstance>} args without the sealer
 */
function createMCPServersRegistry(
  mongoose,
  domains,
  addresses,
  resolver,
  apps,
  sealed,
  programs,
  findAddedServers,
) {
  return MCPServersRegistry.createInstance(
    mongoose,
    domains,
    addresses,
    resolver,
    apps,
    sealed,
    getSealer(),
    programs,
    findAddedServers,
  );
}

module.exports = {
  createMCPServersRegistry,
  getMCPServersRegistry: MCPServersRegistry.getInstance,
  createMCPManager: MCPManager.createInstance,
  getMCPManager: MCPManager.getInstance,
  getFlowStateManager,
  getActionFlowStateManager,
  createOAuthReconnectionManager: OAuthReconnectionManager.createInstance,
  getOAuthReconnectionManager: OAuthReconnectionManager.getInstance,
};
