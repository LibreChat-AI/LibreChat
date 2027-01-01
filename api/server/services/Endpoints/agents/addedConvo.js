const { logger } = require('@librechat/data-schemas');
const {
  ADDED_AGENT_ID,
  initializeAgent,
  validateAgentModel,
  resolveAgentScopedSkillIds,
  resolveModelSpecSkillIds,
  loadAddedAgent: loadAddedAgentFn,
  hasEntityEmbeddings,
} = require('@librechat/api');
const {
  isEphemeralAgentId,
  resolveSpecUserToggle,
  resolveSpecSkillsEnabled,
} = require('librechat-data-provider');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const { getMCPServerTools } = require('~/server/services/Config');
const { getAccessibleMcpServerNames, getAccessibleMCPServers } = require('~/server/services/MCP');
const { isFatalAgentInitializationError } = require('~/server/services/ToolService');
const {
  addAgentPlugins,
  getSkillToolDeps,
  getSkillDbMethods,
  canAuthorSkillFiles,
} = require('./skillDeps');
const db = require('~/models');

const loadAddedAgent = (params) =>
  loadAddedAgentFn(params, {
    getAgent: db.getAgentWithVersionCount,
    getMCPServerTools,
    getAccessibleMCPServers,
  });

/**
 * Process addedConvo for parallel agent execution.
 * Creates a parallel agent config from an added conversation.
 *
 * When an added agent has no incoming edges, it becomes a start node
 * and runs in parallel with the primary agent automatically.
 *
 * Edge cases handled:
 * - Primary agent has edges (handoffs): Added agent runs in parallel with primary,
 *   but doesn't participate in the primary's handoff graph
 * - Primary agent has agent_ids (legacy chain): Added agent runs in parallel with primary,
 *   but doesn't participate in the chain
 * - Primary agent has both: Added agent is independent, runs parallel from start
 *
 * @param {Object} params
 * @param {import('express').Request} params.req
 * @param {Object} params.endpointOption - The endpoint option containing addedConvo
 * @param {Function} params.getEndpointModels - Loads the model catalog entry for an endpoint
 * @param {import('@librechat/api').ReportViolation} [params.reportViolation] - Records a violation against the caller
 * @param {Function} params.loadTools - Function to load agent tools
 * @param {Array} params.requestFiles - Request files
 * @param {string} params.conversationId - The conversation ID
 * @param {string} [params.parentMessageId] - The parent message ID for thread filtering
 * @param {import('@librechat/api').MCPRuntimeRequestBody} [params.requestBody]
 * @param {Set} params.allowedProviders - Set of allowed providers
 * @param {Map} params.agentConfigs - Map of agent configs to add to
 * @param {string} params.primaryAgentId - The primary agent ID
 * @param {Object|undefined} params.userMCPAuthMap - User MCP auth map to merge into
 * @param {Array} [params.accessibleSkillIds] - Full VIEW-accessible skill IDs for the user
 * @param {string[]} [params.pluginServers] - Servers of the user's plugins, by name
 * @param {Array} [params.editableSkillIds] - Full EDIT-accessible skill IDs for the user
 * @param {boolean} [params.skillsCapabilityEnabled] - Whether endpoint Skills are enabled
 * @param {boolean} [params.ephemeralSkillsToggle] - Per-request ephemeral Skills badge state
 * @param {boolean} [params.skillCreateAllowed] - Whether the user can create Skills
 * @param {Record<string, boolean>} [params.skillStates] - Per-user Skill active overrides
 * @param {boolean} [params.defaultActiveOnShare] - Default active state for shared Skills
 * @param {boolean} [params.codeEnvAvailable] - `execute_code` capability flag;
 *   forwarded verbatim to the added agent's `initializeAgent`. @see
 *   InitializeAgentParams.codeEnvAvailable for full semantics.
 * @param {boolean} [params.fileSearchAvailable] - `file_search` capability AND
 *   the caller's `FILE_SEARCH` grant; forwarded verbatim alongside
 *   `codeEnvAvailable`. @see InitializeAgentParams.fileSearchAvailable.
 * @param {boolean} [params.statefulSessionsAvailable] - `stateful_code_sessions`
 *   capability flag; forwarded verbatim alongside `codeEnvAvailable`.
 * @param {import('@librechat/api').ResolveLinkedInstructions} [params.resolveLinkedInstructions] -
 *   Resolver for the added agent's own `instructionsPrompt` link, forwarded verbatim.
 * @param {boolean} [params.recordLinkedPromptUsage] - Forwarded to `initializeAgent`;
 *   defaults to `true` there when omitted.
 * @param {AbortSignal} [params.signal] - Owning run cancellation signal.
 * @returns {Promise<{userMCPAuthMap: Object|undefined}>} The updated userMCPAuthMap
 */
const processAddedConvo = async ({
  req,
  endpointOption,
  getEndpointModels,
  reportViolation,
  loadTools,
  requestFiles,
  conversationId,
  parentMessageId,
  requestBody,
  allowedProviders,
  agentConfigs,
  primaryAgentId,
  primaryAgent,
  userMCPAuthMap,
  accessibleSkillIds = [],
  editableSkillIds = [],
  pluginServers = [],
  skillsCapabilityEnabled = false,
  ephemeralSkillsToggle = false,
  skillCreateAllowed = false,
  skillStates,
  defaultActiveOnShare,
  codeEnvAvailable,
  fileSearchAvailable,
  resolveLinkedInstructions,
  recordLinkedPromptUsage,
  turnUsage,
  backgroundToolsAvailable,
  toolIntentsAvailable,
  visualsAvailable,
  customVisuals,
  statefulSessionsAvailable,
  memoryAvailable,
  signal,
}) => {
  const addedConvo = endpointOption.addedConvo;
  if (addedConvo == null) {
    return { userMCPAuthMap };
  }

  logger.debug('[processAddedConvo] Processing added conversation', {
    model: addedConvo.model,
    agentId: addedConvo.agent_id,
    endpoint: addedConvo.endpoint,
  });

  try {
    const skillDbMethods = getSkillDbMethods();
    const addedAgent = await loadAddedAgent({ req, conversation: addedConvo, primaryAgent });
    if (!addedAgent) {
      return { userMCPAuthMap };
    }

    const addedValidation = await validateAgentModel({
      config: req.config,
      role: req.user?.role,
      getEndpointModels,
      reportViolation,
      agent: addedAgent,
    });

    if (!addedValidation.isValid) {
      logger.warn(
        `[processAddedConvo] Added agent validation failed: ${addedValidation.error?.message}`,
      );
      return { userMCPAuthMap };
    }

    const selectedModelSpec =
      addedConvo.spec && Array.isArray(req.config?.modelSpecs?.list)
        ? req.config.modelSpecs.list.find((modelSpec) => modelSpec.name === addedConvo.spec)
        : null;

    if (
      addedAgent &&
      isEphemeralAgentId(addedAgent.id) &&
      selectedModelSpec &&
      Object.hasOwn(selectedModelSpec, 'skills')
    ) {
      /** Mirrors the primary agent: the spec's `skills` config is a default the
       *  added conversation's own toggle overrides (`false` stays a hard opt-out). */
      const specSkillsEnabled = resolveSpecSkillsEnabled(
        resolveSpecUserToggle(
          addedConvo.ephemeralAgent?.skills ?? req.body?.ephemeralAgent?.skills,
          selectedModelSpec,
          'skills',
        ),
        selectedModelSpec.skills,
      );
      if (!specSkillsEnabled) {
        addedAgent.skills_enabled = false;
        addedAgent.skills = [];
      } else if (Array.isArray(selectedModelSpec.skills)) {
        const resolvedSkillIds = await resolveModelSpecSkillIds({
          names: selectedModelSpec.skills,
          accessibleSkillIds,
          getSkillByName: skillDbMethods.getSkillByName,
          appConfig: req.config,
        });
        addedAgent.skills_enabled = true;
        addedAgent.skills = resolvedSkillIds.map((id) => id.toString());
      } else {
        addedAgent.skills_enabled = true;
        delete addedAgent.skills;
      }
    }

    const scopedSkillIds = resolveAgentScopedSkillIds({
      agent: addedAgent,
      accessibleSkillIds,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    });
    const scopedEditableSkillIds = resolveAgentScopedSkillIds({
      agent: addedAgent,
      accessibleSkillIds: editableSkillIds,
      skillsCapabilityEnabled,
      ephemeralSkillsToggle,
    });

    const addedConfig = await initializeAgent(
      {
        req,
        loadTools,
        requestFiles,
        conversationId,
        parentMessageId,
        requestBody,
        agent: addedAgent,
        endpointOption,
        modelSpec: selectedModelSpec,
        allowedProviders,
        accessibleSkillIds: scopedSkillIds,
        pluginServers: resolveAgentScopedSkillIds({
          agent: addedAgent,
          accessibleSkillIds: pluginServers,
          skillsCapabilityEnabled,
          ephemeralSkillsToggle,
        }),
        skillAuthoringAvailable: canAuthorSkillFiles({
          agent: addedAgent,
          scopedEditableSkillIds,
          skillCreateAllowed,
          skillsCapabilityEnabled,
          ephemeralSkillsToggle,
        }),
        codeEnvAvailable,
        fileSearchAvailable,
        resolveLinkedInstructions,
        recordLinkedPromptUsage,
        backgroundToolsAvailable,
        toolIntentsAvailable,
        visualsAvailable,
        customVisuals,
        statefulSessionsAvailable,
        memoryAvailable,
        skillStates,
        defaultActiveOnShare,
        signal,
      },
      {
        getProjectFiles: db.getProjectFiles,
        getFiles: db.getFiles,
        adoptLegacySearchEmbeddings: db.adoptLegacySearchEmbeddings,
        hasEntityEmbeddings,
        getUserKey: db.getUserKey,
        getMessages: db.getMessages,
        getConvoFiles: db.getConvoFiles,
        getConvoExcludedFiles: db.getConvoExcludedFiles,
        getAccessibleMcpServerNames,
        getAccessibleMCPServers,
        turnUsage,
        recordFilesUsage: db.recordFilesUsage,
        getUserCodeFiles: db.getUserCodeFiles,
        getUserKeyValues: db.getUserKeyValues,
        getToolFilesByIds: db.getToolFilesByIds,
        getCodeGeneratedFiles: db.getCodeGeneratedFiles,
        filterFilesByAgentAccess,
        uploadRegistry: getSkillToolDeps?.()?.uploadRegistry,
        listSkillsByAccess: skillDbMethods.listSkillsByAccess,
        listAlwaysApplySkills: skillDbMethods.listAlwaysApplySkills,
        getSkillByName: skillDbMethods.getSkillByName,
        addAgentPlugins,
        getRoleByName: db.getRoleByName,
      },
    );

    if (userMCPAuthMap != null) {
      Object.assign(userMCPAuthMap, addedConfig.userMCPAuthMap ?? {});
    } else {
      userMCPAuthMap = addedConfig.userMCPAuthMap;
    }

    const addedAgentId = addedConfig.id || ADDED_AGENT_ID;
    agentConfigs.set(addedAgentId, addedConfig);

    // No edges needed - agent without incoming edges becomes a start node
    // and runs in parallel with the primary agent automatically.
    // This is independent of any edges/agent_ids the primary agent has.

    logger.debug(
      `[processAddedConvo] Added parallel agent: ${addedAgentId} (primary: ${primaryAgentId}, ` +
        `primary has edges: ${!!endpointOption.edges}, primary has agent_ids: ${!!endpointOption.agent_ids})`,
    );

    return { userMCPAuthMap };
  } catch (err) {
    if (isFatalAgentInitializationError(err, { signal })) {
      throw err;
    }
    logger.error('[processAddedConvo] Error processing addedConvo for parallel agent', err);
    return { userMCPAuthMap };
  }
};

module.exports = {
  processAddedConvo,
  ADDED_AGENT_ID,
};
