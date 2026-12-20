const { initializeModel, Providers } = require('@librechat/agents');
const { logger } = require('@librechat/data-schemas');
const { SystemMessage, HumanMessage, AIMessage } = require('@librechat/agents/langchain/messages');
const {
  countTokens,
  checkAccess,
  checkBalance,
  createSafeUser,
  createSafeAgent,
  getBalanceConfig,
  getProviderConfig,
  validateAgentModel,
  resolveConfigHeaders,
  createUsageCollector,
  recordCollectedUsage,
  getSafeErrorMetadata,
  getTransactionsConfig,
  resolveRequestTenantId,
  prepareTitleClientOptions,
} = require('@librechat/api');
const {
  Constants,
  Permissions,
  ResourceType,
  PermissionBits,
  EModelEndpoint,
  ViolationTypes,
  PermissionTypes,
  isAgentsEndpoint,
  isRetiredEndpoint,
  isEphemeralAgentId,
  supportsBalanceCheck,
  normalizeEndpointName,
  resolveModelCatalogKey,
} = require('librechat-data-provider');
const {
  getModelsConfig,
  getEndpointModelsConfig,
} = require('~/server/controllers/ModelController');
const { checkPermission } = require('~/server/services/PermissionService');
const { getEndpointsConfig } = require('~/server/services/Config');
const { logViolation } = require('~/cache');
const db = require('~/models');

/** Same model-string rules the chat path applies before looking a model up */
const MAX_MODEL_STRING_LENGTH = 256;
const MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:/@+-]*$/;
/** Matches the integration query's own time budget: no analysis call outlives the query */
const INTEGRATION_LLM_TIMEOUT_MS = 120000;

class IntegrationModelError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const readString = (value) => (typeof value === 'string' && value.trim() ? value.trim() : '');

/** Reads a config entry only when the key is the object's own: request input never reaches its prototype */
const ownEntry = (object, key) =>
  object != null && Object.hasOwn(object, key) ? object[key] : undefined;

/**
 * Picks a model when the request names none: the first model-spec preset when specs are
 * enforced, otherwise the first enabled endpoint (by `order`, as a new conversation does)
 * that serves models without a user-provided key, with its first model.
 */
async function getDefaultSelection(req, endpointsConfig) {
  const specs = req.config?.modelSpecs;
  if (specs?.enforce && specs.list?.length) {
    const preset = specs.list[0].preset ?? {};
    return { endpoint: preset.endpoint, model: preset.model, agentId: preset.agent_id };
  }

  const modelsConfig = await getModelsConfig(req);
  const candidates = Object.keys(endpointsConfig ?? {})
    .filter(
      (key) =>
        endpointsConfig[key] &&
        !endpointsConfig[key].userProvide &&
        !isRetiredEndpoint(key) &&
        !isAgentsEndpoint(key),
    )
    .sort((a, b) => (endpointsConfig[a]?.order ?? 0) - (endpointsConfig[b]?.order ?? 0));

  for (const endpoint of candidates) {
    const models = modelsConfig?.[resolveModelCatalogKey(endpoint, modelsConfig)];
    if (Array.isArray(models) && models.length > 0) {
      return { endpoint, model: models[0] };
    }
  }
  return {};
}

/** With model specs enforced, only a pair named by one of the spec presets may run */
function isAllowedBySpecs(req, { endpoint, model, agentId }) {
  const specs = req.config?.modelSpecs;
  if (!specs?.enforce || !specs.list?.length) {
    return true;
  }
  return specs.list.some(({ preset = {} }) =>
    isAgentsEndpoint(endpoint)
      ? isAgentsEndpoint(preset.endpoint) && preset.agent_id === agentId
      : preset.endpoint === endpoint && preset.model === model,
  );
}

/** Loads an agent the user may use: role access to agents plus VIEW on the agent itself */
async function loadUsableAgent(req, agentId) {
  const canUseAgents = await checkAccess({
    req,
    user: req.user,
    permissionType: PermissionTypes.AGENTS,
    permissions: [Permissions.USE],
    getRoleByName: db.getRoleByName,
  });
  if (!canUseAgents) {
    throw new IntegrationModelError(403, 'AGENTS_NOT_ALLOWED', 'Agents are not enabled for you');
  }

  const agent = await db.getAgent({ id: agentId });
  if (!agent) {
    throw new IntegrationModelError(404, 'AGENT_NOT_FOUND', 'Agent not found');
  }

  const canView = await checkPermission({
    userId: req.user.id,
    role: req.user.role,
    resourceType: ResourceType.AGENT,
    resourceId: agent._id,
    requiredPermission: PermissionBits.VIEW,
  });
  if (!canView) {
    throw new IntegrationModelError(403, 'AGENT_NOT_ALLOWED', 'You cannot use this agent');
  }
  return agent;
}

/**
 * Resolves the endpoint and model an integration query analyzes with, and checks it the way the
 * chat path checks a new message. The model the user has selected (request params) wins; the
 * user's own conversation only fills fields the request leaves out, since integration turns are
 * not saved and the stored conversation can still name an earlier model. With nothing selected,
 * falls back to {@link getDefaultSelection}; an explicit selection that fails a check is rejected.
 * @param {Object} req - Express request (GET reads the query string, other methods the body)
 * @param {Object} res - Express response (for violation logging)
 * @returns {Promise<{ endpoint: string, model: string, agent?: Object, source: string }>}
 */
async function resolveIntegrationModel(req, res) {
  const params = (req.method === 'GET' ? req.query : req.body) ?? {};
  let endpoint = readString(params.endpoint);
  let model = readString(params.modelName) || readString(params.model);
  let agentId = readString(params.agent_id);
  const conversationId = readString(params.conversationId);
  let source = 'request';

  /** Only a conversation the user owns is used, for missing fields and for usage records */
  let confirmedConversationId;
  if (conversationId && conversationId !== Constants.NEW_CONVO) {
    const convo = await db.getConvo(req.user.id, conversationId, { omitMessages: true });
    if (convo) {
      confirmedConversationId = conversationId;
      const agentsSelected = isAgentsEndpoint(endpoint);
      const missingSelection = !endpoint || (agentsSelected ? !agentId : !model);
      if (missingSelection && (!endpoint || convo.endpoint === endpoint)) {
        endpoint = endpoint || readString(convo.endpoint);
        model = model || readString(convo.model);
        agentId = agentId || readString(convo.agent_id);
        source = 'conversation';
      }
    }
  }

  const endpointsConfig = await getEndpointsConfig(req);
  if (isAgentsEndpoint(endpoint) && (!agentId || isEphemeralAgentId(agentId))) {
    endpoint = '';
  }
  if (!endpoint) {
    ({ endpoint, model, agentId } = await getDefaultSelection(req, endpointsConfig));
    source = 'default';
    if (!endpoint) {
      throw new IntegrationModelError(503, 'NO_MODEL_AVAILABLE', 'No model is available');
    }
  }

  if (!ownEntry(endpointsConfig, endpoint) || isRetiredEndpoint(endpoint)) {
    throw new IntegrationModelError(403, 'ENDPOINT_NOT_AVAILABLE', 'Endpoint is not available');
  }

  let agent;
  let provider = endpoint;
  if (isAgentsEndpoint(endpoint)) {
    agent = await loadUsableAgent(req, agentId);
    /** Same served-name folding and `allowedProviders` rule as an agent chat run */
    provider = normalizeEndpointName(agent.provider);
    const allowedProviders = new Set(
      req.config?.endpoints?.[EModelEndpoint.agents]?.allowedProviders,
    );
    if (allowedProviders.size > 0 && !allowedProviders.has(provider)) {
      throw new IntegrationModelError(403, 'MODEL_NOT_ALLOWED', 'Model is not available');
    }
    if (!ownEntry(endpointsConfig, provider) || isRetiredEndpoint(provider)) {
      throw new IntegrationModelError(403, 'ENDPOINT_NOT_AVAILABLE', 'Endpoint is not available');
    }
    model = readString(agent.model) || readString(agent.model_parameters?.model);
    source = source === 'default' ? source : 'agent';
  } else if (!model) {
    const modelsConfig = await getEndpointModelsConfig(req, endpoint);
    model = modelsConfig?.[resolveModelCatalogKey(endpoint, modelsConfig)]?.[0] ?? '';
    source = 'default';
  }

  if (!model || model.length > MAX_MODEL_STRING_LENGTH || !MODEL_PATTERN.test(model)) {
    throw new IntegrationModelError(400, 'INVALID_MODEL', 'Invalid model identifier');
  }
  if (!isAllowedBySpecs(req, { endpoint, model, agentId })) {
    throw new IntegrationModelError(403, 'MODEL_NOT_ALLOWED', 'Model is not available');
  }

  const validation = await validateAgentModel({
    req,
    res,
    agent: { provider, model },
    getEndpointModels: (name) => getEndpointModelsConfig(req, name),
    logViolation,
  });
  if (!validation.isValid) {
    throw new IntegrationModelError(403, 'MODEL_NOT_ALLOWED', 'Model is not available');
  }

  const endpointType = readString(ownEntry(endpointsConfig, provider)?.type) || provider;
  return {
    endpoint: provider,
    endpointType,
    model,
    agent,
    source,
    conversationId: confirmedConversationId,
  };
}

/**
 * Admits the query against the user's balance the way chat admits a message: when balance is
 * enabled, the prompt-token cost of the user's input is reserved up front, and the reservation
 * is held until the response closes (after usage has been recorded), then released.
 * @returns {Promise<void>} Rejects with an {@link IntegrationModelError} (402) when credits are short
 */
async function admitIntegrationBalance(req, res, selection) {
  const balanceConfig = getBalanceConfig(req.config);
  if (!balanceConfig?.enabled || !ownEntry(supportsBalanceCheck, selection.endpointType)) {
    return;
  }

  const params = (req.method === 'GET' ? req.query : req.body) ?? {};
  const promptTokens = await countTokens(readString(params.query));
  let reservation;
  try {
    reservation = await checkBalance(
      {
        req,
        res,
        txData: {
          user: req.user.id,
          tokenType: 'prompt',
          amount: promptTokens,
          endpoint: selection.endpoint,
          model: selection.model,
        },
      },
      {
        logViolation,
        getMultiplier: db.getMultiplier,
        reserveBalance: db.reserveBalance,
        renewBalanceReservation: db.renewBalanceReservation,
        releaseBalanceReservation: db.releaseBalanceReservation,
        balanceConfig,
      },
    );
  } catch (error) {
    let details;
    try {
      details = JSON.parse(error.message);
    } catch {
      throw error;
    }
    if (details?.type !== ViolationTypes.TOKEN_BALANCE) {
      throw error;
    }
    throw Object.assign(
      new IntegrationModelError(402, 'INSUFFICIENT_BALANCE', 'Insufficient balance'),
      { balance: details.balance, tokenCost: details.tokenCost },
    );
  }

  if (reservation) {
    res.once('close', () => reservation.release());
  }
}

/**
 * Express middleware for integration query routes: resolves and checks the analysis model
 * before anything runs, storing it on `req.integrationModel`, or rejects the request.
 */
async function requireIntegrationModel(req, res, next) {
  try {
    req.integrationModel = await resolveIntegrationModel(req, res);
    await admitIntegrationBalance(req, res, req.integrationModel);
    return next();
  } catch (error) {
    if (error instanceof IntegrationModelError) {
      logger.warn(`[Integrations] Rejected analysis model: ${error.code}`);
      return res.status(error.status).json({
        message: error.message,
        code: error.code,
        ...(error.code === 'INSUFFICIENT_BALANCE' && {
          balance: error.balance,
          tokenCost: error.tokenCost,
        }),
      });
    }
    logger.error('[Integrations] Error resolving analysis model', getSafeErrorMetadata(error));
    return res.status(500).json({ message: 'Failed to resolve model', code: 'MODEL_ERROR' });
  }
}

const toMessage = ({ role, content }) => {
  if (role === 'system') {
    return new SystemMessage(content);
  }
  if (role === 'assistant') {
    return new AIMessage(content);
  }
  return new HumanMessage(content);
};

const toText = (content) => {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
  }
  return '';
};

/**
 * Builds the analysis client for an integration query on `req.integrationModel`, through the
 * same provider stack (and the user's own keys) a conversation title uses. Each call is a
 * single non-streaming completion whose token usage is recorded against the user. A call stops
 * at the query deadline or when the client goes away (the response closes, or `options.signal`).
 * @param {Object} req - Express request carrying `integrationModel`, `config` and `user`
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<{ endpoint: string, model: string, provider: string,
 *   chatCompletion: (params: { payload: Array<{ role: string, content: string }> }) => Promise<string> }>}
 */
async function createIntegrationLLMClient(req, options = {}) {
  const selection = req?.integrationModel;
  if (!selection) {
    throw new Error('No analysis model resolved for this request');
  }
  const { endpoint, model, agent, source, conversationId } = selection;

  const closed = new AbortController();
  const res = req.res;
  if (res?.destroyed) {
    closed.abort();
  } else {
    res?.once?.('close', () => closed.abort());
  }
  const stopSignals = [closed.signal, ...(options.signal ? [options.signal] : [])];
  const appConfig = req.config;
  const providerConfig = getProviderConfig({ provider: endpoint, appConfig });
  const llmOptions = await providerConfig.getOptions({
    req,
    endpoint,
    model_parameters: { model },
    db: { getUserKey: db.getUserKey, getUserKeyValues: db.getUserKeyValues },
  });

  let provider = llmOptions.provider ?? providerConfig.overrideProvider ?? endpoint;
  if (
    endpoint === EModelEndpoint.azureOpenAI &&
    llmOptions.llmConfig?.azureOpenAIApiInstanceName == null
  ) {
    provider = Providers.OPENAI;
  } else if (
    endpoint === EModelEndpoint.azureOpenAI &&
    llmOptions.llmConfig?.azureOpenAIApiInstanceName != null &&
    provider !== Providers.AZURE
  ) {
    provider = Providers.AZURE;
  }

  const clientOptions = prepareTitleClientOptions({
    llmConfig: llmOptions.llmConfig,
    configOptions: llmOptions.configOptions,
  });
  resolveConfigHeaders({
    llmConfig: clientOptions,
    user: createSafeUser(req.user),
    tenantId: resolveRequestTenantId(req),
    body: { conversationId },
    ...(agent && { agent: createSafeAgent(agent) }),
  });

  const deadline = Date.now() + INTEGRATION_LLM_TIMEOUT_MS;
  const chatModel = initializeModel({
    provider,
    clientOptions: { ...clientOptions, streaming: false },
  });
  logger.info(
    `[Integrations] Analysis model ${model} on ${endpoint} (provider ${provider}, ${source}${
      agent ? `, agent ${agent.id}` : ''
    })`,
  );

  const recordUsage = async (collectedUsage) => {
    try {
      await recordCollectedUsage(
        {
          spendTokens: db.spendTokens,
          spendStructuredTokens: db.spendStructuredTokens,
          pricing: { getMultiplier: db.getMultiplier, getCacheMultiplier: db.getCacheMultiplier },
          bulkWriteOps: { insertMany: db.bulkInsertTransactions, updateBalance: db.updateBalance },
        },
        {
          user: req.user.id,
          conversationId: conversationId || undefined,
          collectedUsage,
          model,
          context: 'integration',
          balance: getBalanceConfig(appConfig),
          transactions: getTransactionsConfig(appConfig),
          endpointTokenConfig: llmOptions.endpointTokenConfig,
        },
      );
    } catch (error) {
      logger.error('[Integrations] Error recording analysis usage', getSafeErrorMetadata(error));
    }
  };

  return {
    endpoint,
    model,
    provider,
    chatCompletion: async ({ payload }) => {
      const { handleLLMEnd, collected } = createUsageCollector(provider);
      try {
        const response = await chatModel.invoke(payload.map(toMessage), {
          signal: AbortSignal.any([
            ...stopSignals,
            AbortSignal.timeout(Math.max(1, deadline - Date.now())),
          ]),
          callbacks: [{ handleLLMEnd }],
        });
        return toText(response?.content);
      } finally {
        /** An aborted call reports no usage, so there is nothing known to record */
        if (collected.length > 0) {
          await recordUsage(collected);
        }
      }
    },
  };
}

module.exports = {
  IntegrationModelError,
  resolveIntegrationModel,
  requireIntegrationModel,
  createIntegrationLLMClient,
};
