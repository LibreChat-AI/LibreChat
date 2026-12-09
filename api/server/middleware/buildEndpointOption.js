const {
  handleError,
  loadChatEndpointConfig,
  applyModelSpecPreset,
  restoreAgentTriggerModelSpec,
  withRetiredEndpointGuard,
  resolveModelSpecForEndpoint,
  getReasoningCapabilities,
  applyRequestReasoningOverride,
} = require('@librechat/api');
const { logger } = require('@librechat/data-schemas');
const { parseCompactConvo, getDefaultParamsEndpoint } = require('librechat-data-provider');
const { getEndpointsConfig } = require('~/server/services/Config');
const agents = require('~/server/services/Endpoints/agents');
const { getBranchLinks } = require('~/models');

async function buildEndpointOption(req, res, next) {
  restoreAgentTriggerModelSpec(req);
  const { endpoint, endpointType } = req.body;
  const endpointsConfig = await loadChatEndpointConfig(req, endpoint, getEndpointsConfig);
  const defaultParamsEndpoint = getDefaultParamsEndpoint(endpointsConfig, endpoint);

  let parsedBody;
  try {
    parsedBody = parseCompactConvo({
      endpoint,
      endpointType,
      conversation: req.body,
      defaultParamsEndpoint,
    });
  } catch (error) {
    logger.error('Error parsing compact conversation', error);
    return handleError(res, { text: 'Error parsing conversation' });
  }

  const appConfig = req.config;
  let appliedModelSpecPrivateFields = new Set();
  let enforcedModelSpecFields = new Set();
  if (appConfig.modelSpecs?.list?.length && appConfig.modelSpecs?.enforce) {
    /** @type {{ list: TModelSpec[] }}*/
    const { list } = appConfig.modelSpecs;
    const rawSpec = req.body.spec;
    const spec = parsedBody.spec ?? (typeof rawSpec === 'string' ? rawSpec : undefined);
    const rawChatProjectId = req.body.chatProjectId;
    const parsedBodyForModelSpec =
      parsedBody.chatProjectId === undefined &&
      (typeof rawChatProjectId === 'string' || rawChatProjectId === null)
        ? { ...parsedBody, chatProjectId: rawChatProjectId }
        : parsedBody;

    if (!spec) {
      return handleError(res, { text: 'No model spec selected' });
    }

    const modelSpecResolution = resolveModelSpecForEndpoint({
      modelSpecs: { list },
      spec,
      endpoint,
    });
    if ('error' in modelSpecResolution) {
      return handleError(res, {
        text:
          modelSpecResolution.error === 'invalid-model-spec'
            ? 'Invalid model spec'
            : 'Model spec mismatch',
      });
    }
    const { modelSpec: currentModelSpec } = modelSpecResolution;

    try {
      const result = applyModelSpecPreset({
        modelSpec: currentModelSpec,
        parsedBody: parsedBodyForModelSpec,
        endpoint,
        endpointType,
        defaultParamsEndpoint,
        includePresetDefaults: true,
      });
      parsedBody = result.parsedBody;
      appliedModelSpecPrivateFields = result.appliedPrivateFields;
      enforcedModelSpecFields = result.enforcedFields;
    } catch (error) {
      logger.error('Error parsing model spec', error);
      return handleError(res, { text: 'Error parsing model spec' });
    }
  } else if (parsedBody.spec && appConfig.modelSpecs?.list) {
    const modelSpecResolution = resolveModelSpecForEndpoint({
      modelSpecs: appConfig.modelSpecs,
      spec: parsedBody.spec,
      endpoint,
    });
    if ('modelSpec' in modelSpecResolution) {
      const { modelSpec } = modelSpecResolution;

      try {
        const result = applyModelSpecPreset({
          modelSpec,
          parsedBody,
          endpoint,
          endpointType,
          defaultParamsEndpoint,
        });
        parsedBody = result.parsedBody;
        appliedModelSpecPrivateFields = result.appliedPrivateFields;
      } catch (error) {
        logger.error('Error parsing model spec', error);
        return handleError(res, { text: 'Error parsing model spec' });
      }
    } else if (modelSpecResolution.error === 'model-spec-mismatch') {
      return handleError(res, { text: 'Model spec mismatch' });
    }
  }

  try {
    req.body.endpointOption = await agents.buildOptions(req, endpoint, parsedBody, endpointType);

    const reasoningApplied = await applyRequestReasoningOverride(req, {
      reasoningOverride: req.body.reasoningOverride,
      endpoint,
      endpointType,
      parsedModel: parsedBody.model,
      isAgent: true,
      endpointsConfig,
      loadEndpointConfig: endpointsConfig
        ? (name) => loadChatEndpointConfig(req, name, getEndpointsConfig)
        : undefined,
      defaultParamsEndpoint,
      appliedModelSpecPrivateFields,
      enforcedModelSpecFields,
      loadReasoningCapabilities: (endpointName) =>
        getReasoningCapabilities(appConfig, endpointName),
      getBranchLinks,
    });
    if (!reasoningApplied) {
      return handleError(res, { text: 'Invalid reasoning override' });
    }

    next();
  } catch (error) {
    logger.error('Error building endpoint option', error);
    return handleError(res, { text: 'Error building endpoint option' });
  }
}

module.exports = withRetiredEndpointGuard(buildEndpointOption);
