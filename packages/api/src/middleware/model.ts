import { ErrorTypes, ViolationTypes, resolveModelCatalogKey } from 'librechat-data-provider';
import type { TEndpointsConfig, TModelsConfig } from 'librechat-data-provider';
import type { NextFunction, Response } from 'express';
import type { ServerRequest } from '~/types';
import { createBlockedAddressError, isEndpointBlocked } from '~/endpoints/address';
import { isEndpointWithheld } from '~/endpoints/config/availability';
import { handleError } from '~/utils/events';

const MAX_MODEL_STRING_LENGTH = 256;
const MODEL_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.:/@+-]*$/;

export interface ValidateModelDeps {
  getEndpointsConfig: (req: ServerRequest) => Promise<TEndpointsConfig>;
  getModelsConfig: (req: ServerRequest) => Promise<TModelsConfig | null | undefined>;
  logViolation: (
    req: ServerRequest,
    res: Response,
    type: string,
    errorMessage: Record<string, unknown>,
    score?: number | string,
  ) => Promise<void>;
}

/** Rejects a chat request whose model is malformed or not served by its endpoint. */
export function createValidateModel(
  deps: ValidateModelDeps,
): (req: ServerRequest, res: Response, next: NextFunction) => Promise<void> {
  return async function validateModel(req, res, next) {
    const body: { endpoint?: string; model?: unknown } = req.body ?? {};
    const { endpoint } = body;
    if (!body.model || typeof body.model !== 'string') {
      return handleError(res, { text: 'Model not provided' });
    }

    const model = body.model.trim();
    if (!model || model.length > MAX_MODEL_STRING_LENGTH || !MODEL_PATTERN.test(model)) {
      return handleError(res, { text: 'Invalid model identifier' });
    }
    req.body.model = model;

    const endpointsConfig = await deps.getEndpointsConfig(req);
    if (endpoint != null && endpointsConfig?.[endpoint]?.userProvide) {
      return next();
    }

    const modelsConfig = await deps.getModelsConfig(req);
    if (!modelsConfig) {
      return handleError(res, { text: 'Models not loaded' });
    }

    const catalogKey = resolveModelCatalogKey(endpoint, modelsConfig);
    const availableModels = modelsConfig[catalogKey];
    if (!availableModels) {
      return handleError(res, { text: 'Endpoint models not loaded' });
    }
    if (availableModels.includes(model)) {
      return next();
    }

    /** A filter-managed endpoint serving no models is unavailable, not being asked for an illegal
     *  model: a violation would penalize users whose stored conversations name it. */
    if (isEndpointWithheld(req.config, catalogKey, availableModels)) {
      const type = ErrorTypes.ENDPOINT_MODELS_NOT_LOADED;
      return handleError(res, { text: JSON.stringify({ type, info: endpoint }) });
    }

    /** Nor is one whose stored address the server refuses: it has no models to list. */
    if (await isEndpointBlocked(req.config, catalogKey)) {
      return handleError(res, { text: createBlockedAddressError().message });
    }

    const { ILLEGAL_MODEL_REQ_SCORE: score = 1 } = process.env ?? {};
    const type = ViolationTypes.ILLEGAL_MODEL_REQUEST;
    await deps.logViolation(req, res, type, { type }, score);
    return handleError(res, { text: 'Illegal model request' });
  };
}
